#!/usr/bin/env node
// Catalog index generator + validator.
//
//   bun scripts/catalog-build.mjs            # write mode: regenerate catalog/index.json from disk + config
//   bun scripts/catalog-build.mjs --check    # validate only, no write; exit 1 on any problem (CI)
//   bun scripts/catalog-build.mjs --export-stable <base-url> <new-directory>
//                                             # validate, then create a self-contained stable mirror
//   bun scripts/catalog-build.mjs --verify-artifacts [file.yaml ...]
//                                             # also fetch each manifest's npm tarball and check artifact.sha256
//                                             # (no files => all manifests). Network; scope it in CI.
//
// The index is DERIVED from the manifest YAML files on disk + catalog.config.json.
// Humans never hand-type sha256, the manifest list, or `latest`; this script does,
// so the whole class of hand-edit mistakes can't reach `main`. See PUBLISHING.md.
//
// Invariants enforced (all fail --check):
//   • every manifest YAML parses and matches its path (id == dir, version == filename, valid semver)
//   • manifests[].sha256 == sha256(the YAML file)               ← kills stale/wrong hashes
//   • artifact.sha256 is a 64-hex string (and, with --verify-artifacts, matches the real tarball)
//   • schema_version == config.expectedSchemaVersion            ← guards an accidental format bump
//   • floors are valid semver; `latest` is floor-blind-safe     ← §0.4/§2.2 traps
//   • committed index.json equals what this script would generate (ignoring `generated`)

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const parseYaml = Bun.YAML.parse;

// `Bun.semver` only ships { satisfies, order } — there is no `valid`, and neither
// primitive substitutes for one: `order("1.2", "1.2.3")` happily returns 1 and
// `satisfies("1.2.3.4", "1.2.3.4")` is true, though node-semver rejects both. So
// validity is its own strict check (the official semver.org regex), and ordering
// delegates to Bun.semver.order — which throws on input this regex would reject.
const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;
const isSemver = (v) => typeof v === 'string' && SEMVER_RE.test(v);
const lte = (a, b) => Bun.semver.order(a, b) <= 0;
const rcompare = (a, b) => Bun.semver.order(b, a); // newest first

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CATALOG_DIR = path.join(ROOT, 'catalog');
const INDEX_PATH = path.join(CATALOG_DIR, 'index.json');
const CONFIG_PATH = path.join(ROOT, 'catalog.config.json');
const HEX64 = /^[0-9a-f]{64}$/;

const errors = [];
const fail = (msg) => errors.push(msg);

function loadConfig() {
  const cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf-8'));
  const validStageMap = cfg.stageVersions !== null && typeof cfg.stageVersions === 'object' && !Array.isArray(cfg.stageVersions);
  if (cfg.stageVersions !== undefined && !validStageMap) fail('stageVersions must be an object keyed by adaptor id');
  const previews = cfg.stageOnlyAdaptors === undefined ? [] : cfg.stageOnlyAdaptors;
  if (!Array.isArray(previews) || previews.some(id => typeof id !== 'string') || new Set(previews).size !== previews.length) {
    fail('stageOnlyAdaptors must be a list of unique adaptor ids');
  }
  return {
    expectedSchemaVersion: cfg.expectedSchemaVersion ?? 1,
    oldestSupportedFloorBlind: cfg.oldestSupportedFloorBlind ?? null,
    indexMinimumRequiredManagerVersion: cfg.indexMinimumRequiredManagerVersion ?? null,
    manifestFloors: cfg.manifestFloors && typeof cfg.manifestFloors === 'object' ? cfg.manifestFloors : {},
    stageVersions: validStageMap ? cfg.stageVersions : {},
    stageOnlyAdaptors: new Set(Array.isArray(previews) ? previews : []),
  };
}

function sha256(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

// Every version this adaptor can be `latest` for a manager that does NOT understand
// floors (pre-v0.1.8: installs `latest` blindly). Floor-free is safe for everyone;
// a floored version is only latest-eligible when its floor <= the oldest cohort we
// still protect. null oldest => only floor-free versions qualify (safe default).
function latestEligible(floor, oldest) {
  if (!floor) return true;
  // A non-semver `oldest` was already collected as an error upstream; treat it as
  // "no floor-blind cohort to protect" so we never hand bad input to Bun.semver.order
  // (which would throw and mask the collected report). Same for an invalid floor,
  // which we never attach to an entry (see buildModel).
  if (oldest == null || !isSemver(oldest)) return false;
  return lte(floor, oldest);
}

// Build the expected index model from disk + config. Returns { model, adaptorOrder }.
function buildModel(config) {
  const floorCfg = config.manifestFloors;

  // Validate floor config values up front.
  for (const [id, byVer] of Object.entries(floorCfg)) {
    if (id.startsWith('//')) continue;
    for (const [ver, floor] of Object.entries(byVer)) {
      if (ver.startsWith('//')) continue;
      if (!isSemver(floor)) fail(`manifestFloors[${id}][${ver}] = "${floor}" is not valid semver`);
    }
  }
  if (config.indexMinimumRequiredManagerVersion != null && !isSemver(config.indexMinimumRequiredManagerVersion)) {
    fail(`indexMinimumRequiredManagerVersion = "${config.indexMinimumRequiredManagerVersion}" is not valid semver`);
  }
  // Guard before latestEligible() hands it to Bun.semver.order, which throws on bad input.
  if (config.oldestSupportedFloorBlind != null && !isSemver(config.oldestSupportedFloorBlind)) {
    fail(`oldestSupportedFloorBlind = "${config.oldestSupportedFloorBlind}" is not valid semver`);
  }

  const adaptorIds = fs
    .readdirSync(CATALOG_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();

  for (const [id, version] of Object.entries(config.stageVersions)) {
    if (id.startsWith('//')) continue;
    if (!adaptorIds.includes(id)) fail(`stageVersions[${id}] references an unknown adaptor`);
    if (!isSemver(version) || !version.includes('-')) {
      fail(`stageVersions[${id}] must be an explicit prerelease version`);
    }
  }
  for (const id of config.stageOnlyAdaptors) {
    if (!adaptorIds.includes(id)) fail(`stageOnlyAdaptors references an unknown adaptor: ${id}`);
  }

  const adaptors = [];
  const stageOnlyAdaptors = [];
  for (const id of adaptorIds) {
    const dir = path.join(CATALOG_DIR, id);
    const yamls = fs.readdirSync(dir).filter((f) => f.endsWith('.yaml'));
    if (yamls.length === 0) {
      fail(`adaptor "${id}" has no manifest YAML files`);
      continue;
    }

    const manifests = [];
    for (const file of yamls) {
      const version = file.replace(/\.yaml$/, '');
      const full = path.join(dir, file);
      let obj;
      try {
        obj = parseYaml(fs.readFileSync(full, 'utf-8'));
      } catch (e) {
        fail(`${id}/${file}: YAML parse error: ${e.message}`);
        continue;
      }
      if (!isSemver(version)) {
        // Skip it: the sort below feeds versions to Bun.semver.order, which throws
        // on invalid input and would mask this (and every other) error message.
        fail(`${id}/${file}: filename "${version}" is not valid semver`);
        continue;
      }
      if (obj?.schema_version !== config.expectedSchemaVersion) {
        fail(`${id}/${file}: schema_version ${obj?.schema_version} != expected ${config.expectedSchemaVersion}`);
      }
      if (obj?.id !== id) fail(`${id}/${file}: manifest id "${obj?.id}" != directory "${id}"`);
      if (obj?.version !== version) fail(`${id}/${file}: manifest version "${obj?.version}" != filename "${version}"`);
      const artSha = obj?.artifact?.sha256;
      if (!artSha || !HEX64.test(String(artSha))) {
        fail(`${id}/${file}: artifact.sha256 missing or not 64-hex`);
      }

      const floor = floorCfg[id]?.[version];
      const entry = { version, url: `${id}/${file}`, sha256: sha256(fs.readFileSync(full)) };
      // Only attach a VALID floor. An invalid one was already reported by the config
      // check above; attaching it here would feed Bun.semver.order (via latestEligible)
      // and throw, masking the whole collected error report. Mirror the invalid-filename
      // skip above — keep the entry floor-free so the report can still render.
      if (floor && isSemver(floor)) entry.minimumRequiredManagerVersion = floor;
      manifests.push(entry);
    }

    manifests.sort((a, b) => rcompare(a.version, b.version)); // newest first

    const stageVersion = config.stageVersions[id];
    if (stageVersion !== undefined) {
      const approved = manifests.find((manifest) => manifest.version === stageVersion);
      if (!approved) fail(`stageVersions[${id}] references a missing manifest: ${stageVersion}`);
      else if (!approved.minimumRequiredManagerVersion) fail(`stageVersions[${id}] requires a manifest compatibility floor`);
    }
    const approval = stageVersion === undefined ? {} : { stageVersion };
    // A floor-blind manager installs `latest`. Never put a first preview in its list.
    if (config.stageOnlyAdaptors.has(id)) {
      for (const m of manifests) {
        if (!m.version.includes('-') || m.version.includes('+') ||
            !m.minimumRequiredManagerVersion || m.minimumRequiredManagerVersion.includes('+')) {
          fail(`stageOnlyAdaptors[${id}] requires only prereleases with Manager floors: ${m.version}`);
        }
      }
      stageOnlyAdaptors.push({ id, ...approval, manifests });
      continue;
    }

    // latest = highest floor-blind-safe version.
    const eligible = manifests.filter((m) => !m.version.includes('-')
      && latestEligible(m.minimumRequiredManagerVersion, config.oldestSupportedFloorBlind));
    let latest;
    if (eligible.length === 0) {
      fail(
        `adaptor "${id}": no floor-blind-safe version to use as \`latest\` ` +
          `(every manifest has a floor > oldestSupportedFloorBlind=${config.oldestSupportedFloorBlind}). ` +
          `Add a floor-free build, or retire the old cohort and raise oldestSupportedFloorBlind.`,
      );
      latest = manifests[0]?.version; // best effort so the rest of the report still renders
    } else {
      latest = eligible.map((m) => m.version).sort(rcompare)[0];
    }

    adaptors.push({ id, latest, ...approval, manifests });
  }

  const model = { schema_version: config.expectedSchemaVersion };
  if (config.indexMinimumRequiredManagerVersion != null) {
    model.minimumRequiredManagerVersion = config.indexMinimumRequiredManagerVersion;
  }
  model.adaptors = adaptors;
  if (stageOnlyAdaptors.length) model.stageOnlyAdaptors = stageOnlyAdaptors;
  return model;
}

// Order-insensitive, `generated`-insensitive normalization for comparison.
function normalizeEntries(entries) {
  return [...entries]
    .map((a) => ({
      id: a.id,
      latest: a.latest,
      stageVersion: a.stageVersion ?? null,
      manifests: (a.manifests ?? []).map((m) => ({
        version: m.version,
        url: m.url,
        sha256: m.sha256,
        floor: m.minimumRequiredManagerVersion ?? null,
      })),
    }))
    .sort((a, b) => a.id.localeCompare(b.id));
}

function normalize(index) {
  return JSON.stringify({
    schema_version: index.schema_version,
    minimumRequiredManagerVersion: index.minimumRequiredManagerVersion ?? null,
    adaptors: normalizeEntries(index.adaptors ?? []),
    stageOnlyAdaptors: normalizeEntries(index.stageOnlyAdaptors ?? []),
  });
}

// Canonical on-disk form: preserve existing adaptor order (minimise churn), new ones appended.
function serialize(model, existing, generated) {
  const order = new Map((existing?.adaptors ?? []).map((a, i) => [a.id, i]));
  const adaptors = [...model.adaptors].sort((a, b) => {
    const ia = order.has(a.id) ? order.get(a.id) : Number.MAX_SAFE_INTEGER;
    const ib = order.has(b.id) ? order.get(b.id) : Number.MAX_SAFE_INTEGER;
    return ia !== ib ? ia - ib : a.id.localeCompare(b.id);
  });
  const out = { schema_version: model.schema_version };
  if (model.minimumRequiredManagerVersion != null) out.minimumRequiredManagerVersion = model.minimumRequiredManagerVersion;
  out.generated = generated;
  out.adaptors = adaptors;
  if (model.stageOnlyAdaptors?.length) out.stageOnlyAdaptors = model.stageOnlyAdaptors;
  return JSON.stringify(out, null, 2) + '\n';
}

async function verifiedTarball(ref, artifact) {
  const { url, sha256: expected } = artifact ?? {};
  if (!url) throw new Error(`${ref}: artifact.url missing`);
  let buf;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(60_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    buf = Buffer.from(await res.arrayBuffer());
  } catch (error) {
    throw new Error(`${ref}: artifact fetch ${url} failed: ${error.message}`);
  }
  const got = sha256(buf);
  if (got !== expected) throw new Error(`${ref}: artifact.sha256 mismatch — declared ${expected}, tarball ${got}`);
  console.log(`  ✓ artifact ${ref} sha256 ok`);
  return buf;
}

async function verifyArtifacts(model, files) {
  // Map url -> manifest yaml relative path to know which artifacts to check.
  const wanted = files && files.length ? new Set(files.map((f) => f.replace(/^catalog\//, ''))) : null;
  for (const a of [...model.adaptors, ...(model.stageOnlyAdaptors ?? [])]) {
    for (const m of a.manifests) {
      if (wanted && !wanted.has(m.url)) continue;
      const yamlPath = path.join(CATALOG_DIR, m.url);
      const obj = parseYaml(fs.readFileSync(yamlPath, 'utf-8'));
      try {
        await verifiedTarball(m.url, obj.artifact);
      } catch (e) {
        fail(e.message);
      }
    }
  }
}

// Export and signing must derive the same private URLs and bytes. Reproduce
// the manifest chain from the reviewed checkout without fetching any archive.
function stablePlan(index, base) {
  const snapshot = structuredClone(index);
  delete snapshot.stageOnlyAdaptors;
  const files = [];
  for (const a of snapshot.adaptors) {
    if (!/^[a-z0-9][a-z0-9._-]*$/i.test(a.id)) throw new Error(`Invalid mirror path for ${a.id}`);
    // Keep the floor-blind default AND every newer stable option for floor-aware managers.
    delete a.stageVersion;
    a.manifests = a.manifests.filter(m => !m.version.includes('-') && lte(a.latest, m.version));
    for (const m of a.manifests) {
      const bytes = fs.readFileSync(path.join(CATALOG_DIR, m.url));
      if (sha256(bytes) !== m.sha256) throw new Error(`${m.url}: manifest sha256 mismatch`);
      const manifest = parseYaml(bytes.toString('utf8'));
      const artifact = manifest.artifact;
      if (artifact.type !== 'npm-tarball') throw new Error(`${m.url}: expected an npm tarball`);
      const file = `${a.id}/${m.version}.tgz`;
      manifest.artifact = { ...artifact, url: new URL(file, base).href };
      const yaml = Bun.YAML.stringify(manifest, null, 2) + '\n';
      m.sha256 = sha256(yaml);
      files.push({ file, artifact, name: m.url, yaml });
    }
  }
  return { files, index: serialize(snapshot, index, index.generated) };
}

export function reviewedSiteIndex(base) {
  const index = JSON.parse(fs.readFileSync(INDEX_PATH, 'utf8'));
  const model = buildModel(loadConfig());
  if (errors.length || normalize(index) !== normalize(model)) throw new Error('Check the source catalog first');
  return stablePlan(index, base).index;
}

async function exportStable(index, baseUrl, destination) {
  const base = new URL(baseUrl);
  const loopback = base.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(base.hostname);
  if ((!loopback && base.protocol !== 'https:') || base.username || base.password || base.search || base.hash) {
    throw new Error('Use an HTTPS base URL without credentials, query or fragment (HTTP only on loopback).');
  }
  if (!base.pathname.endsWith('/')) base.pathname += '/';
  const dest = path.resolve(destination);
  const parent = fs.realpathSync(path.dirname(dest));
  if (parent === CATALOG_DIR || parent.startsWith(CATALOG_DIR + path.sep) || fs.existsSync(dest)) {
    throw new Error('Choose a new directory outside catalog/.');
  }

  const tmp = fs.mkdtempSync(path.join(parent, '.catalog-export-'));
  const sums = [];
  function write(file, bytes) {
    fs.writeFileSync(path.join(tmp, file), bytes, { flag: 'wx' });
    sums.push(`${sha256(bytes)}  ${file}\n`);
  }

  try {
    const plan = stablePlan(index, base);
    for (const { id } of index.adaptors) fs.mkdirSync(path.join(tmp, id));
    for (const { file, artifact, name, yaml } of plan.files) {
      write(file, await verifiedTarball(name, artifact));
      write(name, yaml);
    }
    write('index.json', plan.index);
    fs.writeFileSync(path.join(tmp, 'SHA256SUMS'), sums.join(''));
    fs.renameSync(tmp, dest);
    console.log(`Stable mirror ready at ${dest} for ${new URL('index.json', base).href}`);
  } catch (error) {
    fs.rmSync(tmp, { recursive: true, force: true });
    throw error;
  }
}

async function main() {
  const args = process.argv.slice(2);
  const exporting = args.includes('--export-stable');
  if (exporting && (args.length !== 3 || args[0] !== '--export-stable' || args.slice(1).some(a => a.startsWith('--')))) {
    throw new Error('Usage: bun run catalog:export <base-url> <new-directory>');
  }
  const check = args.includes('--check') || exporting;
  const verify = args.includes('--verify-artifacts');
  const verifyFiles = args.filter((a) => a.endsWith('.yaml'));

  const config = loadConfig();
  const existing = fs.existsSync(INDEX_PATH) ? JSON.parse(fs.readFileSync(INDEX_PATH, 'utf-8')) : null;
  const model = buildModel(config);

  if (verify) await verifyArtifacts(model, verifyFiles);

  if (check) {
    if (!existing) fail('catalog/index.json does not exist');
    else {
      if (typeof existing.generated !== 'string' || Number.isNaN(Date.parse(existing.generated))) {
        fail(`index.json "generated" is not a valid ISO-8601 timestamp: ${existing.generated}`);
      }
      if (normalize(existing) !== normalize(model)) {
        fail('catalog/index.json is out of sync with the manifests/config. Run `bun run catalog:build` and commit.');
      }
    }
    if (errors.length) {
      console.error(`✗ catalog check failed (${errors.length}):`);
      for (const e of errors) console.error(`  - ${e}`);
      process.exit(1);
    }
    console.log('✓ catalog/index.json is consistent with manifests + config.');
    if (exporting) await exportStable(existing, args[1], args[2]);
    return;
  }

  // write mode
  if (errors.length) {
    console.error(`✗ refusing to write — fix these first (${errors.length}):`);
    for (const e of errors) console.error(`  - ${e}`);
    process.exit(1);
  }
  // Preserve `generated` when nothing changed, else stamp now.
  const same = existing && normalize(existing) === normalize(model);
  const generated = same ? existing.generated : new Date().toISOString();
  // Atomic write: a killed build must never leave a truncated index.json on disk.
  // Write a sibling temp file, then rename (atomic on the same filesystem).
  const tmpPath = `${INDEX_PATH}.tmp`;
  fs.writeFileSync(tmpPath, serialize(model, existing, generated));
  fs.renameSync(tmpPath, INDEX_PATH);
  console.log(same ? 'catalog/index.json already up to date (no content change).' : `catalog/index.json regenerated (generated=${generated}).`);
}

if (import.meta.main) main().catch((e) => {
  console.error(e);
  process.exit(1);
});
