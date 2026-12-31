// Offline site operator tool. Only current/ is a web root.
import { verify } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  Refusal, check, digest, encode, inside, members, publicKey, read, targetFrom, verifiedCandidate, write,
} from './catalog-site.mjs';

const handover = action => action === 'handover-switch' || action === 'handover-admission';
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

function windowFields({ notBefore, expiresAt }) {
  for (const value of [notBefore, expiresAt]) {
    check(typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(value) &&
      Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value.slice(0, -1) + '.000Z',
    'Use UTC dates with whole seconds');
  }
  check(notBefore < expiresAt, 'Invalid switch period');
  return { notBefore, expiresAt };
}

// A time limit constrains new decisions, not inspection of accepted receipts.
function checkPeriod(window) {
  if (!window) return;
  const now = Date.now();
  check(now >= Date.parse(window.notBefore) && now < Date.parse(window.expiresAt),
    'Outside the approved switch period');
}

function settings(args, env) {
  const command = args.shift();
  const backup = command === 'check-backup';
  const inspecting = command === 'status' || backup;
  const action = inspecting ? null : args.shift();
  const [dir, admission, signing] = args.splice(0, 3);
  const candidate = action === 'activate' ? args.shift() : null;
  const applying = command === 'apply';
  if (applying) check(args.pop() === '--confirm', 'Explicit switch confirmation required');
  let applyWindow;
  const index = args.indexOf('--apply-window');
  if (index !== -1) {
    check(!inspecting && index === args.length - 3, 'Expected --apply-window <start> <end>');
    const [, notBefore, expiresAt] = args.splice(index);
    applyWindow = windowFields({ notBefore, expiresAt });
  }
  const nextKeySha256 = env.PINTA_CATALOG_NEXT_KEY_SHA256;
  const extras = action === 'handover-admission' ? 2 : handover(action) ? 1 : 0;
  check(handover(action) ? applyWindow && hex(nextKeySha256) : nextKeySha256 === undefined,
    'Handover requires a period and an incoming key fingerprint; otherwise omit the incoming key');
  check(dir && admission && signing && (inspecting ||
    ((applying || command === 'plan') && (handover(action) || action === 'rollback' || (action === 'activate' && candidate)))) &&
    args.length === (applying ? 2 + extras : 0),
    'Expected status | check-backup | plan/apply activate/rollback/handover-switch/handover-admission, store, admission key, switch key, candidate (activate only), plan + signatures + --confirm (apply only)');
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
  for (const file of [admission, signing, ...args]) {
    const real = fs.realpathSync(file);
    check(!inside(real, store) && (!source || !inside(real, source)), 'Provide independent keys and approval files');
  }
  publicKey(admission, target.keySha256);
  publicKey(signing, switchKeySha256);
  const current = { admission: target.keySha256, signing: switchKeySha256 };
  const initial = {
    admission: env.PINTA_CATALOG_INITIAL_KEY_SHA256,
    signing: env.PINTA_CATALOG_INITIAL_SWITCH_KEY_SHA256,
  };
  let archive;
  if (handover(action) || env.PINTA_CATALOG_KEY_ARCHIVE !== undefined ||
      initial.admission !== undefined || initial.signing !== undefined) {
    check(hex(initial.admission) && hex(initial.signing) && initial.admission !== initial.signing &&
      env.PINTA_CATALOG_KEY_ARCHIVE, 'Supply both original key fingerprints and the independent key archive');
    archive = owned(env.PINTA_CATALOG_KEY_ARCHIVE);
    check(!inside(archive, store) && !inside(store, archive) && !inside(archive, checkout) && !inside(checkout, archive) &&
      (!source || (!inside(archive, source) && !inside(source, archive))), 'Keep the key archive separate');
  }
  function keyFile(pin) {
    check(hex(pin), 'Invalid public key fingerprint');
    if (archive) return path.join(archive, `${pin}.der`);
    check(pin === current.admission || pin === current.signing, 'Missing public key archive');
    return pin === current.admission ? admission : signing;
  }
  if (handover(action)) {
    for (const pin of [current.admission, current.signing, nextKeySha256]) publicKey(keyFile(pin), pin);
  }
  const { revision, ...site } = target;
  const identity = keys => ({
    site: { ...site, keySha256: keys.admission }, switchKeySha256: keys.signing, storeSha256,
  });
  return { store, head, target, identity, initial: archive ? initial : current, current, keyFile,
    source, action, applying, backup, args, applyWindow, nextKeySha256 };
}

function signed(ctx, keys, dir) {
  const bytes = read(dir ? path.join(dir, 'operation.json') : ctx.args[0], planLimit);
  const plan = JSON.parse(bytes.toString('utf8'));
  if (!dir) check(plan.action === ctx.action && plan.nextKeySha256 === ctx.nextKeySha256 &&
    same(plan.applyWindow, ctx.applyWindow), 'Wrong operation, period or incoming key');
  const required = [['operation.sig', keys.signing]];
  if (handover(plan.action)) required.push(['incoming.sig', plan.nextKeySha256]);
  if (plan.action === 'handover-admission') required.push(['admission.sig', keys.admission]);
  if (dir) members(dir, ['operation.json', 'candidate', ...required.map(([name]) => name)]);
  const signatures = required.map(([name, pin], i) => {
    const sig = read(dir ? path.join(dir, name) : ctx.args[i + 1], 64);
    check(sig.length === 64 && verify(null, bytes, publicKey(ctx.keyFile(pin), pin), sig),
      'Invalid switch or handover signature');
    return [name, sig];
  });
  return { bytes, plan, signatures, id: digest(bytes) };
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

function recorded(state, action, revision) {
  if (action === 'activate') {
    check(Number.isSafeInteger(revision) && revision > state.highWater,
      'Activation requires a new admission revision');
    return null;
  }
  check(handover(action) || action === 'rollback', 'Unknown switch operation');
  const saved = handover(action) ? state.active : state.rollback;
  check(saved && saved.to.revision === revision, handover(action)
    ? 'Key handover requires the active revision' : 'Only the immediately preceding active release can be restored');
  return saved;
}

// Reconstruct both new plans and historical receipts from the preceding decision.
function transition(ctx, state, request, to, sums) {
  const { action, nextKeySha256 } = request;
  const applyWindow = request.applyWindow === undefined ? undefined : windowFields(request.applyWindow);
  check(!state.windowed || applyWindow, 'A dated switch history requires an approval period');
  const from = state.active?.to ?? null;
  const saved = recorded(state, action, to.revision);
  if (handover(action)) {
    check(applyWindow && hex(nextKeySha256) && !state.used.has(nextKeySha256),
      'Handover requires a dated plan and a previously unused key');
  } else check(nextKeySha256 === undefined, 'Unexpected handover key');
  if (saved) {
    check(same(to, saved.to), 'Snapshot differs from the approved release');
  } else if (from) {
    const versions = new Map(to.selected.map(a => [a.id, a.version]));
    check(to.indexSha256 !== from.indexSha256 && versions.size === from.selected.length &&
      from.selected.every(a => versions.has(a.id) && Bun.semver.order(versions.get(a.id), a.version) >= 0),
    'Expected a changed catalog without product changes or downgrades');
  }
  check(digest(sums) === to.checksumsSha256, 'Stored inventory differs from its receipt');
  const files = inventory(sums);
  for (const [name, hash] of files) {
    if (!name.includes('/')) continue;
    check(!state.assets.has(name) || state.assets.get(name) === hash, 'Cannot replace a published asset');
    state.assets.set(name, hash);
  }
  // The active approval can outlive the authority allowed to sign new media.
  const admission = saved?.admission ?? state.keys.admission;
  const bytes = encode({
    kind: applyWindow ? 'pinta.site-adaptor-switch/v2' : 'pinta.site-adaptor-switch/v1',
    identity: ctx.identity(state.keys), action, previous: state.head,
    highWater: Math.max(state.highWater, to.revision), from, to, files: changes(state.files, files),
    applyWindow, activeKeySha256: applyWindow ? admission : undefined, nextKeySha256,
  });
  check(bytes.length <= planLimit, 'Oversized switch plan');
  return { bytes, files, admission };
}

function verifyCopy(ctx, dir, pin, revision, output) {
  return verifiedCandidate(dir, ctx.keyFile(pin), { ...ctx.target, revision, keySha256: pin }, output);
}

function history(ctx) {
  checkPointer(ctx);
  const expected = ctx.applying ? ['.switch'] : [];
  if (ctx.head !== 'empty') expected.push('current');
  const seen = new Set();
  let id = ctx.head;
  // Walk the registered hashes backwards, then verify forward from the
  // independent original keys. Retain only hashes, not every operation body.
  while (id !== 'empty') {
    check(hex(id) && !seen.has(id), 'Broken switch history');
    seen.add(id);
    expected.push(folder(id));
    const dir = owned(path.join(ctx.store, folder(id)));
    const bytes = read(path.join(dir, 'operation.json'), planLimit);
    check(digest(bytes) === id, 'Wrong switch receipt');
    id = JSON.parse(bytes.toString('utf8')).previous;
  }
  members(ctx.store, expected);
  const state = {
    keys: { ...ctx.initial }, used: new Set(Object.values(ctx.initial)), assets: new Map(), files: new Map(),
    head: 'empty', highWater: 0, active: null, rollback: null, windowed: false, snapshots: seen.size,
  };
  for (const id of [...seen].reverse()) {
    const dir = owned(path.join(ctx.store, folder(id)));
    const receipt = signed(ctx, state.keys, dir);
    check(receipt.id === id, 'Wrong switch receipt');
    const { plan } = receipt;
    const source = owned(path.join(dir, 'candidate'));
    const sums = read(path.join(owned(path.join(source, 'mirror')), 'SHA256SUMS'), 1024 * 1024);
    const step = transition(ctx, state, plan, plan.to, sums);
    check(step.bytes.equals(receipt.bytes), 'Inconsistent switch history or installation');
    if (id === ctx.head || ctx.backup) {
      const snapshot = verifyCopy(ctx, source, step.admission, plan.to.revision);
      check(same(describe(snapshot), plan.to), 'Snapshot approval differs from its switch');
    }
    if (handover(plan.action)) {
      state.keys[plan.action === 'handover-switch' ? 'signing' : 'admission'] = plan.nextKeySha256;
      state.used.add(plan.nextKeySha256);
    } else state.rollback = plan.action === 'activate' ? state.active : null;
    state.active = { source, to: plan.to, admission: step.admission };
    state.head = id;
    state.files = step.files;
    state.highWater = plan.highWater;
    state.windowed = !!plan.applyWindow;
  }
  check(same(state.keys, ctx.current), 'Registered keys differ from the confirmed switch history');
  return state;
}

function review(ctx, output) {
  const state = history(ctx);
  const from = state.active?.to ?? null;
  if (!ctx.action) {
    check(!from || ctx.target.revision === from.revision, 'Unexpected active revision');
    const status = { head: ctx.head, highWater: state.highWater, active: from };
    if (state.windowed) status.activeKeySha256 = state.active.admission;
    if (ctx.backup) status.verifiedSnapshots = state.snapshots;
    return { bytes: encode(status) };
  }
  const saved = recorded(state, ctx.action, ctx.target.revision);
  if (handover(ctx.action) && state.rollback) {
    const { source, admission, to } = state.rollback;
    check(same(describe(verifyCopy(ctx, source, admission, to.revision)), to),
      'Cannot verify the retained rollback target');
  }
  const pin = saved?.admission ?? state.keys.admission;
  const candidate = verifyCopy(ctx, saved?.source ?? ctx.source, pin, ctx.target.revision, output);
  const { bytes } = transition(ctx, state, ctx, describe(candidate), candidate.sums);
  return { candidate, bytes, pin };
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
    const { candidate, bytes, pin } = review(ctx, mirror);
    check(operation.bytes.equals(bytes), 'Stale or mismatched switch approval');
    write(path.join(dest, 'approval.json'), candidate.bytes);
    write(path.join(dest, 'approval.sig'), candidate.sig);
    write(path.join(staged, 'operation.json'), bytes);
    for (const [name, signature] of operation.signatures) write(path.join(staged, name), signature);
    flushTree(staged);
    check(signed(ctx, ctx.current, staged).id === operation.id &&
      verifyCopy(ctx, dest, pin, ctx.target.revision).bytes.equals(candidate.bytes), 'Release readback failed');
    fs.symlinkSync(pointer(operation.id), link);
    check(!fs.lstatSync(next, { throwIfNoEntry: false }), 'Release already exists');
    checkPeriod(ctx.applyWindow);
    fs.renameSync(staged, next);
    try {
      sync(lock);
      sync(ctx.store);
      checkPointer(ctx);
      checkPeriod(ctx.applyWindow);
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
    const operation = signed(context, context.current);
    checkPeriod(context.applyWindow);
    publish(context, operation);
    checkPeriod(context.applyWindow);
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
