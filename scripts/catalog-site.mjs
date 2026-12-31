// Offline, opt-in stable adaptor approval. Never execute a tool/key from the media.
import { createHash, createPublicKey, verify } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const encode = obj => Buffer.from(JSON.stringify(obj, null, 2) + '\n');
const stable = value => typeof value === 'string' && /^(?:0|[1-9]\d{0,8})(?:\.(?:0|[1-9]\d{0,8})){2}$/.test(value);
const siteIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const adaptorPattern = /^(?:pinta-[a-z0-9-]{1,64}|mcp-logger)$/;
const catalog = path.resolve(import.meta.dir, '../catalog');
const inside = (dir, root) => dir === root || dir.startsWith(root + path.sep);
const MiB = 1024 * 1024;
const approvalLimit = 128 * 1024;
const write = (file, bytes) => fs.writeFileSync(file, bytes, { flag: 'wx', mode: 0o600 });

class Refusal extends Error {}
function check(ok, reason) {
  if (!ok) throw new Refusal(reason);
}

function targetFrom(env) {
  const { PINTA_DEPLOYMENT_MODE: mode, PINTA_SITE_ID: siteId, PINTA_CATALOG_URL: catalogUrl,
    PINTA_CATALOG_MANAGER_VERSION: managerVersion, PINTA_CATALOG_REVISION: serial,
    PINTA_CATALOG_KEY_SHA256: keySha256 } = env;
  check((mode === 'onprem' || mode === 'airgap') && siteIdPattern.test(siteId) &&
    (env.PINTA_MANAGER_TARGET === undefined || env.PINTA_MANAGER_TARGET === 'site') &&
    (env.PINTA_CREDENTIAL_SITE_ID === undefined || env.PINTA_CREDENTIAL_SITE_ID === siteId),
    'Explicit, consistent site mode and ID required');
  check(stable(managerVersion) && /^[1-9]\d{0,14}$/.test(serial), 'Expected stable Manager version and positive revision');
  check(/^[a-f0-9]{64}$/.test(keySha256), 'Expected a separately approved public key fingerprint');

  // Match the site Manager's canonical HTTPS index, not an inferred host or channel.
  check(catalogUrl?.length <= 1024 && URL.canParse(catalogUrl), 'Invalid site index URL');
  const url = new URL(catalogUrl);
  const internal = url.hostname.length <= 253 && url.hostname.endsWith('.internal') &&
    url.hostname.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));
  const privateIp = /^(?:10\.|172\.(?:1[6-9]|2\d|3[01])\.|192\.168\.)/.test(url.hostname) &&
    /^\d+\.\d+\.\d+\.\d+$/.test(url.hostname);
  check((internal || privateIp) && url.protocol === 'https:' && url.port !== '0' &&
    catalogUrl === url.origin + url.pathname && /^\/(?:[a-zA-Z0-9._~-]+\/)*index\.json$/.test(url.pathname),
    'Expected a canonical internal HTTPS index');
  return { kind: 'pinta.site-adaptors/v1', channel: 'stable', mode, siteId, catalogUrl,
    managerVersion, revision: Number(serial), keySha256 };
}

function members(dir, expected) {
  check(fs.lstatSync(dir).isDirectory(), 'Expected a regular directory');
  const names = new Set(expected);
  check(names.size === expected.length, 'Duplicate catalog entries');
  const entries = fs.opendirSync(dir);
  try {
    for (let entry; (entry = entries.readSync());) {
      check(names.delete(entry.name), 'Unexpected catalog entry');
    }
    check(names.size === 0, 'Missing catalog entries');
  } finally {
    entries.closeSync();
  }
}

// Only derived paths are opened. Check and copy the same bounded bytes, never
// reopen a checked file by name, extract an archive or follow a media link.
function read(file, limit) {
  const before = fs.lstatSync(file);
  check(before.isFile() && before.nlink === 1, 'Expected a single regular file');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const st = fs.fstatSync(fd);
    check(st.dev === before.dev && st.ino === before.ino && st.isFile() && st.nlink === 1 &&
      st.size > 0 && st.size <= limit, 'Invalid file or size');
    const bytes = Buffer.alloc(st.size);
    let offset = 0;
    while (offset < bytes.length) {
      const n = fs.readSync(fd, bytes, offset, bytes.length - offset, null);
      check(n > 0, 'Short file');
      offset += n;
    }
    check(fs.fstatSync(fd).size === bytes.length, 'File changed during import');
    return bytes;
  } finally {
    fs.closeSync(fd);
  }
}

function publicKey(keyFile, fingerprint) {
  const der = read(keyFile, 44);
  check(der.length === 44 && digest(der) === fingerprint, 'Public key fingerprint mismatch');
  const key = createPublicKey({ key: der, format: 'der', type: 'spki' });
  check(key.asymmetricKeyType === 'ed25519' && key.export({ format: 'der', type: 'spki' }).equals(der),
    'Expected an Ed25519 public key');
  return key;
}

function approved(media, keyFile, target) {
  check(!inside(fs.realpathSync(keyFile), media), 'Use a key outside the transfer directory');
  const key = publicKey(keyFile, target.keySha256);
  const bytes = read(path.join(media, 'approval.json'), approvalLimit);
  const sig = read(path.join(media, 'approval.sig'), 64);
  return verifyApproval(key, target, bytes, sig);
}

export function verifyApproval(key, target, bytes, sig) {
  check(sig.length === 64 && verify(null, bytes, key, sig), 'Invalid catalog approval signature');
  const claims = JSON.parse(bytes.toString('utf8'));
  check(Object.entries(target).every(([key, value]) => claims[key] === value),
    'Signed site target or revision does not match');
  return { bytes, sig, claims };
}

function select(index, version) {
  const only = (value, keys) => Object.keys(value).every(k => keys.includes(k));
  const compatible = floor => floor === undefined || (stable(floor) && Bun.semver.order(floor, version) <= 0);
  check(only(index, ['schema_version', 'generated', 'minimumRequiredManagerVersion', 'adaptors']) &&
    index.schema_version === 1 && typeof index.generated === 'string' &&
    new Date(index.generated).toISOString() === index.generated && compatible(index.minimumRequiredManagerVersion) &&
    Array.isArray(index.adaptors) && index.adaptors.length > 0 && index.adaptors.length <= 64,
    'Incompatible or invalid site index');
  let count = 0;
  return index.adaptors.map(a => {
    check(only(a, ['id', 'latest', 'manifests']) && typeof a.id === 'string' && adaptorPattern.test(a.id) &&
      stable(a.latest) && Array.isArray(a.manifests), 'Invalid stable adaptor');
    let previous;
    for (const m of a.manifests) {
      check(++count <= 256 && only(m, ['version', 'url', 'sha256', 'minimumRequiredManagerVersion']) &&
        stable(m.version) && m.url === `${a.id}/${m.version}.yaml` &&
        (m.minimumRequiredManagerVersion === undefined || stable(m.minimumRequiredManagerVersion)) &&
        (!previous || Bun.semver.order(m.version, previous) < 0), 'Invalid stable manifest or order');
      previous = m.version;
    }
    const match = a.manifests.find(m => compatible(m.minimumRequiredManagerVersion));
    check(match && previous === a.latest, 'No compatible stable selection');
    return { id: a.id, version: match.version };
  });
}

export function mirrorIndex(indexBytes, target) {
  const index = JSON.parse(indexBytes.toString('utf8'));
  check(encode(index).equals(indexBytes), 'Non-canonical mirror index');
  const selected = select(index, target.managerVersion);
  return { index, selected };
}

export function mirrorArtifact(bytes, id, version, target) {
  const manifest = Bun.YAML.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  const { artifact } = manifest;
  check(manifest.schema_version === 1 && manifest.id === id && manifest.version === version &&
    manifest.runtime === 'node' && typeof manifest.name === 'string' && manifest.name.length &&
    manifest.ingest?.via === 'manager' && typeof manifest.ingest.type === 'string' && manifest.ingest.type &&
    Array.isArray(manifest.targets) && manifest.targets.length &&
    manifest.targets.every(t => typeof t.client === 'string' && t.client && typeof t.install?.type === 'string' && t.install.type) &&
    artifact?.type === 'npm-tarball' && artifact.url === new URL(`${id}/${version}.tgz`, target.catalogUrl).href &&
    typeof artifact.entrypoint === 'string' && /^package\/(?:[\w-][\w.-]*\/)*[\w-][\w.-]*$/.test(artifact.entrypoint),
    'Manifest or internal artifact target mismatch');
  return artifact;
}

function inspect(mirror, target, indexBytes, sums, output) {
  const { index, selected } = mirrorIndex(indexBytes, target);
  members(mirror, ['index.json', 'SHA256SUMS', ...selected.map(a => a.id)]);
  const expected = [];
  const sizes = { SHA256SUMS: sums.length };
  function record(name, bytes, hash) {
    sizes[name] = bytes.length;
    expected.push(`${hash}  ${name}\n`);
    if (output) write(path.join(output, name), bytes);
  }

  for (const { id, manifests } of index.adaptors) {
    const dir = path.join(mirror, id);
    members(dir, manifests.flatMap(m => [`${m.version}.yaml`, `${m.version}.tgz`]));
    if (output) fs.mkdirSync(path.join(output, id), { mode: 0o700 });
    for (const { version, url, sha256 } of manifests) {
      const bytes = read(path.join(mirror, url), 256 * 1024);
      check(digest(bytes) === sha256, 'Manifest differs from approved index');
      const artifact = mirrorArtifact(bytes, id, version, target);
      const file = `${id}/${version}.tgz`;
      const archive = read(path.join(mirror, file), 16 * MiB);
      check((artifact.size_bytes === undefined || artifact.size_bytes === archive.length) &&
        digest(archive) === artifact.sha256, 'Archive size or digest mismatch');
      record(file, archive, artifact.sha256);
      record(url, bytes, sha256);
    }
  }
  const indexSha256 = digest(indexBytes);
  record('index.json', indexBytes, indexSha256);
  check(Buffer.from(expected.join('')).equals(sums), 'Invalid mirror checksum inventory');
  const payload = encode({ ...target, indexSha256, checksumsSha256: digest(sums), selected, sizes });
  check(payload.length <= approvalLimit, 'Approval is too large');
  return payload;
}

function verifiedCandidate(media, keyFile, target, output) {
  members(media, ['mirror', 'approval.json', 'approval.sig']);
  const mirror = path.join(media, 'mirror');
  check(fs.lstatSync(mirror).isDirectory(), 'Invalid mirror directory');
  const approval = approved(media, keyFile, target);
  const index = read(path.join(mirror, 'index.json'), MiB);
  const sums = read(path.join(mirror, 'SHA256SUMS'), MiB);
  check(approval.claims.indexSha256 === digest(index) && approval.claims.checksumsSha256 === digest(sums),
    'Mirror does not match signed digests');
  const expected = inspect(mirror, target, index, sums, output);
  check(expected.equals(approval.bytes), 'Signed inventory, selection or format does not match');
  if (output) write(path.join(output, 'SHA256SUMS'), sums);
  return { ...approval, sums };
}

export { Refusal, approvalLimit, check, digest, encode, inside, members, publicKey, read, targetFrom, verifiedCandidate, write };

async function main(args) {
  const [action, folder, keyFile, destination] = args;
  const prepare = action === 'prepare';
  check(folder && (prepare ? args.length === 2 : action === 'import' && keyFile && destination && args.length === 4),
    'Usage: catalog:site prepare <media> | import <media> <trusted-key.der> <new-candidate>');
  const target = targetFrom(process.env);
  check(fs.constants.O_NOFOLLOW && fs.constants.O_NONBLOCK && process.getuid, 'Requires a POSIX filesystem');
  check(fs.lstatSync(path.resolve(folder)).isDirectory(), 'Invalid media directory');
  const media = fs.realpathSync(folder);
  check(!inside(media, catalog), 'Keep transfer files outside the source catalog');
  if (prepare) {
    members(media, ['mirror']);
    const mirror = path.join(media, 'mirror');
    check(fs.lstatSync(mirror).isDirectory(), 'Invalid mirror directory');
    const index = read(path.join(mirror, 'index.json'), MiB);
    const sums = read(path.join(mirror, 'SHA256SUMS'), MiB);
    const { reviewedSiteIndex } = await import('./catalog-build.mjs');
    const expected = reviewedSiteIndex(new URL('.', target.catalogUrl));
    check(Buffer.from(expected).equals(index), 'Mirror does not match the reviewed catalog and target URL');
    const bytes = inspect(mirror, target, index, sums);
    write(path.join(media, 'approval.json'), bytes);
    console.log(`Prepared for independent signing, not approved: SHA-256 ${digest(bytes)}`);
    return;
  }

  const parent = fs.realpathSync(path.dirname(path.resolve(destination)));
  const dest = path.join(parent, path.basename(path.resolve(destination)));
  const st = fs.statSync(parent);
  check(st.uid === process.getuid() && !(st.mode & 0o022) && !inside(parent, media) && !inside(parent, catalog) &&
    !fs.lstatSync(dest, { throwIfNoEntry: false }), 'Choose a new candidate in an owned directory outside the transfer and source catalog');
  const tmp = fs.mkdtempSync(path.join(parent, '.site-import-'));
  let reserved = false;
  let approval;
  try {
    approval = verifiedCandidate(media, keyFile, target, tmp);
    // mkdir is exclusive even if another import finishes while we verify.
    // Only the final rename exposes the mirror; keep approval metadata outside it.
    fs.mkdirSync(dest, { mode: 0o700 });
    reserved = true;
    write(path.join(dest, 'approval.json'), approval.bytes);
    write(path.join(dest, 'approval.sig'), approval.sig);
    fs.renameSync(tmp, path.join(dest, 'mirror'));
  } catch (error) {
    fs.rmSync(tmp, { recursive: true, force: true });
    if (reserved) {
      for (const file of ['approval.json', 'approval.sig']) fs.rmSync(path.join(dest, file), { force: true });
      fs.rmdirSync(dest);
    }
    throw error;
  }
  console.log(`Verified stable ${target.mode} candidate, revision ${target.revision}, approval SHA-256 ${digest(approval.bytes)}. Not activated.`);
}

if (import.meta.main) main(process.argv.slice(2)).catch(error => {
  console.error('Site catalog refused:', error instanceof Refusal ? error.message : 'Check files, permissions and catalog format');
  process.exitCode = 1;
});
