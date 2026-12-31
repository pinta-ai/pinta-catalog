// Offline site operator tool. Only current/ is a web root.
import { verify } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  Refusal, check, digest, encode, inside, members, publicKey, read, targetFrom, verifiedCandidate, write,
} from './catalog-site.mjs';

const kind = 'pinta.site-adaptor-switch/v1';
const hex = s => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
const same = (a, b) => encode(a).equals(encode(b));
const mkdir = dir => fs.mkdirSync(dir, { mode: 0o700 });
const folder = head => `release-${head}`;
const pointer = head => `${folder(head)}/candidate/mirror`;
const planLimit = 256 * 1024;

function owned(dir) {
  const st = fs.lstatSync(path.resolve(dir));
  check(st.isDirectory() && st.uid === process.getuid() && !(st.mode & 0o077),
    'Use a private operator-owned directory');
  return fs.realpathSync(dir);
}

function settings(args, env) {
  const command = args.shift();
  const backup = command === 'check-backup';
  const inspecting = command === 'status' || backup;
  const action = inspecting ? null : args.shift();
  const [dir, admission, signing] = args.splice(0, 3);
  const candidate = action === 'activate' ? args.shift() : null;
  const applying = command === 'apply';
  check(dir && admission && signing && (inspecting ||
    ((applying || command === 'plan') && (action === 'rollback' || (action === 'activate' && candidate)))) &&
    (applying ? args.length === 3 && args[2] === '--confirm' : !args.length),
    'Expected status | check-backup | plan/apply activate/rollback, store, admission key, switch key, candidate (activate only), plan + signature + --confirm (apply only)');
  const target = targetFrom(env);
  const { PINTA_CATALOG_HEAD: head, PINTA_CATALOG_SWITCH_KEY_SHA256: switchKeySha256 } = env;
  check((head === 'empty' || hex(head)) && hex(switchKeySha256) && switchKeySha256 !== target.keySha256,
    'Supply the last registered head and a separate switch key fingerprint');
  check(process.getuid && fs.constants.O_DIRECTORY && fs.constants.O_NOFOLLOW && fs.constants.O_NONBLOCK,
    'Requires a local POSIX filesystem');
  const store = owned(dir);
  // Only a read-only backup check can use the original path pin from the register.
  const storeSha256 = backup ? env.PINTA_CATALOG_STORE_SHA256 : digest(store);
  if (backup) check(head !== 'empty' && hex(storeSha256) && storeSha256 !== digest(store),
    'Supply the original store fingerprint, a confirmed head and a separate backup');
  const source = candidate && owned(candidate);
  const checkout = fs.realpathSync(path.resolve(import.meta.dir, '..'));
  check(!inside(store, checkout) && !inside(checkout, store) &&
    (!source || (!inside(source, store) && !inside(store, source) && !inside(source, checkout))),
    'Keep the store, candidate and checkout separate');
  for (const file of [admission, signing, ...args.slice(0, 2)]) {
    const real = fs.realpathSync(file);
    check(!inside(real, store) && (!source || !inside(real, source)), 'Provide independent keys and approval files');
  }
  publicKey(admission, target.keySha256);
  const key = publicKey(signing, switchKeySha256);
  const { revision, ...site } = target;
  const identity = { site, switchKeySha256, storeSha256 };
  return { store, head, target, identity, key, admission, source, action, applying, backup, args };
}

function signed(file, signature, key) {
  const bytes = read(file, planLimit);
  const sig = read(signature, 64);
  check(sig.length === 64 && verify(null, bytes, key, sig), 'Invalid switch signature');
  return { bytes, sig, id: digest(bytes) };
}

function describe({ claims, bytes }) {
  const { revision, indexSha256, checksumsSha256, selected } = claims;
  return { revision, approvalSha256: digest(bytes), indexSha256, checksumsSha256, selected };
}

function inventory(sums) {
  const files = new Map([['SHA256SUMS', digest(sums)]]);
  for (const row of sums.toString().trimEnd().split('\n')) files.set(row.slice(66), row.slice(0, 64));
  return files;
}

function changes(before, after) {
  const paths = [...new Set([...before.keys(), ...after.keys()])].sort();
  return {
    added: paths.filter(p => !before.has(p)),
    removed: paths.filter(p => !after.has(p)),
    changed: paths.filter(p => before.has(p) && after.has(p) && before.get(p) !== after.get(p)),
  };
}

function checkPointer({ store, head }) {
  const live = path.join(store, 'current');
  const st = fs.lstatSync(live, { throwIfNoEntry: false });
  check(head === 'empty' ? !st : st?.isSymbolicLink() && fs.readlinkSync(live) === pointer(head),
    'Current release differs from the registered head');
}

// Check receipt continuity even after a rollback. Never reuse a versioned URL
// for different bytes, including versions absent from the current snapshot.
function history(ctx) {
  checkPointer(ctx);
  const expected = ctx.applying ? ['.switch'] : [];
  if (ctx.head !== 'empty') expected.push('current');
  const assets = new Map();
  const seen = new Set();
  let latest = null;
  let newer = null;
  let id = ctx.head;
  while (id !== 'empty') {
    check(hex(id) && !seen.has(id), 'Broken switch history');
    seen.add(id);
    expected.push(folder(id));
    const dir = owned(path.join(ctx.store, folder(id)));
    members(dir, ['operation.json', 'operation.sig', 'candidate']);
    const receipt = signed(path.join(dir, 'operation.json'), path.join(dir, 'operation.sig'), ctx.key);
    check(receipt.id === id, 'Wrong switch receipt');
    const plan = JSON.parse(receipt.bytes.toString('utf8'));
    check(plan.kind === kind && same(plan.identity, ctx.identity) &&
      (plan.action === 'activate' || plan.action === 'rollback') &&
      Number.isSafeInteger(plan.highWater) && plan.highWater >= plan.to.revision &&
      (!newer || (same(newer.from, plan.to) && (newer.action === 'activate'
        ? newer.highWater > plan.highWater : newer.highWater === plan.highWater))),
    'Inconsistent switch history or installation');
    const source = owned(path.join(dir, 'candidate'));
    const sums = read(path.join(owned(path.join(source, 'mirror')), 'SHA256SUMS'), 1024 * 1024);
    check(digest(sums) === plan.to.checksumsSha256, 'Stored inventory differs from its receipt');
    for (const [name, hash] of inventory(sums)) {
      if (!name.includes('/')) continue;
      check(!assets.has(name) || assets.get(name) === hash, 'A published asset was redefined');
      assets.set(name, hash);
    }
    if (!latest || ctx.backup) {
      const snapshot = verifiedCandidate(source, ctx.admission, { ...ctx.target, revision: plan.to.revision });
      check(same(describe(snapshot), plan.to), 'Snapshot approval differs from its switch');
      latest ??= { plan, files: inventory(snapshot.sums) };
    }
    newer = plan;
    id = plan.previous;
  }
  members(ctx.store, expected);
  return { latest, assets, snapshots: seen.size };
}

function review(ctx, output) {
  const { latest, assets, snapshots } = history(ctx);
  const current = latest?.plan;
  const from = current?.to ?? null;
  const highest = current?.highWater ?? 0;
  if (!ctx.action) {
    check(!from || ctx.target.revision === from.revision, 'Unexpected active revision');
    const status = { head: ctx.head, highWater: highest, active: from };
    if (ctx.backup) status.verifiedSnapshots = snapshots;
    return { bytes: encode(status) };
  }
  const rollback = ctx.action === 'rollback';
  if (rollback) {
    check(current?.action === 'activate' && current.previous !== 'empty' &&
      current.from?.revision === ctx.target.revision, 'Only the immediately preceding active release can be restored');
  } else {
    check(ctx.target.revision > highest, 'Activation requires a new admission revision');
  }
  const source = rollback ? path.join(ctx.store, folder(current.previous), 'candidate') : ctx.source;
  const candidate = verifiedCandidate(source, ctx.admission, ctx.target, output);
  const to = describe(candidate);
  if (rollback) check(same(to, current.from), 'Previous snapshot differs from the approved release');
  if (!rollback && from) {
    const versions = new Map(to.selected.map(a => [a.id, a.version]));
    check(to.indexSha256 !== from.indexSha256 && versions.size === from.selected.length &&
      from.selected.every(a => versions.has(a.id) && Bun.semver.order(versions.get(a.id), a.version) >= 0),
    'Expected a changed catalog without product changes or downgrades');
  }
  const files = inventory(candidate.sums);
  for (const [name, hash] of files) {
    check(!assets.has(name) || assets.get(name) === hash, 'Cannot replace a published asset');
  }
  const bytes = encode({
    kind, identity: ctx.identity, action: ctx.action, previous: ctx.head,
    highWater: Math.max(highest, to.revision), from, to, files: changes(latest?.files ?? new Map(), files),
  });
  check(bytes.length <= planLimit, 'Oversized switch plan');
  return { candidate, bytes };
}

function sync(name, directory = true) {
  const fd = fs.openSync(name, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW |
    (directory ? fs.constants.O_DIRECTORY : 0));
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function flushTree(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const child = path.join(dir, entry.name);
    if (entry.isDirectory()) flushTree(child);
    else {
      check(entry.isFile(), 'Unexpected file in prepared release');
      sync(child, false);
    }
  }
  sync(dir);
}

function publish(ctx, operation) {
  const lock = path.join(ctx.store, '.switch');
  const staged = path.join(lock, 'snapshot');
  const dest = path.join(staged, 'candidate');
  const mirror = path.join(dest, 'mirror');
  const next = path.join(ctx.store, folder(operation.id));
  const link = path.join(lock, 'next');
  mkdir(lock);
  try {
    mkdir(staged);
    mkdir(dest);
    mkdir(mirror);
    const { candidate, bytes } = review(ctx, mirror);
    check(operation.bytes.equals(bytes), 'Stale or mismatched switch approval');
    write(path.join(dest, 'approval.json'), candidate.bytes);
    write(path.join(dest, 'approval.sig'), candidate.sig);
    const file = path.join(staged, 'operation.json');
    const sig = path.join(staged, 'operation.sig');
    write(file, bytes);
    write(sig, operation.sig);
    flushTree(staged);
    check(signed(file, sig, ctx.key).id === operation.id &&
      verifiedCandidate(dest, ctx.admission, ctx.target).bytes.equals(candidate.bytes), 'Release readback failed');
    fs.symlinkSync(pointer(operation.id), link);
    check(!fs.lstatSync(next, { throwIfNoEntry: false }), 'Release already exists');
    fs.renameSync(staged, next);
    try {
      sync(lock);
      sync(ctx.store);
      checkPointer(ctx);
      fs.renameSync(link, path.join(ctx.store, 'current'));
      ctx.switched = true;
    } catch (error) {
      // Never remove a snapshot that could already be serving.
      checkPointer(ctx);
      fs.renameSync(next, staged);
      throw error;
    }
    sync(ctx.store);
    checkPointer({ ...ctx, head: operation.id });
  } finally {
    fs.rmSync(lock, { recursive: true });
    sync(ctx.store);
  }
}

let context;
try {
  context = settings(process.argv.slice(2), process.env);
  if (context.applying) {
    const operation = signed(context.args[0], context.args[1], context.key);
    publish(context, operation);
    console.log(JSON.stringify({ head: operation.id, revision: context.target.revision, action: context.action }));
  } else {
    const { bytes } = review(context);
    checkPointer(context);
    process.stdout.write(bytes);
  }
} catch (error) {
  if (context?.switched) {
    console.error('Switch outcome uncertain: check current and the signed receipt before any retry');
    process.exitCode = 2;
  } else {
    console.error('Site switch refused:', error instanceof Refusal ? error.message : 'Check files, store lock and permissions');
    process.exitCode = 1;
  }
}
