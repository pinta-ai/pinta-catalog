// Connected operator only. A transfer never selects a mirror for Manager.
import { verify, X509Certificate } from 'node:crypto';
import fs from 'node:fs';
import { isIPv4 } from 'node:net';
import { hostname } from 'node:os';
import path from 'node:path';
import {
  Refusal, approvalLimit, check, digest, encode, inside, members, mirrorArtifact, mirrorIndex,
  publicKey, read, targetFrom, verifiedCandidate, verifyApproval, write,
} from './catalog-site.mjs';
import { capacity, checkPeriod, directoryId, hex, sync, windowFields } from './catalog-switch.mjs';

const ambient = /^(?:(?:https?|all)_proxy|(?:node|bun)_options|node_(?:extra_ca_certs|use_env_proxy|tls_reject_unauthorized)|ssl_cert_(?:dir|file))$/i;
const exists = file => fs.lstatSync(file, { throwIfNoEntry: false });
const MiB = 1024 * 1024;
let published = false;

function protectedPath(dir) {
  for (let parent = path.dirname(dir); parent !== '/'; parent = path.dirname(parent)) {
    const st = fs.lstatSync(parent);
    check(st.isDirectory() && (st.uid === process.getuid() || st.uid === 0) &&
      (!(st.mode & 0o022) || (st.uid === 0 && st.mode & 0o1000)), 'Protect the parent directories');
  }
}

function source(role, release, env) {
  const origin = new URL(env.PINTA_CATALOG_SYNC_ORIGIN);
  const address = env.PINTA_CATALOG_SYNC_ADDRESS;
  check(origin.protocol === 'https:' && origin.origin === env.PINTA_CATALOG_SYNC_ORIGIN &&
    origin.port !== '0' && origin.hostname.length <= 253 &&
    /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+internal$/.test(origin.hostname) &&
    isIPv4(address) && (address === '127.0.0.1' || /^(?:10|192\.168|172\.(?:1[6-9]|2\d|3[01]))\./.test(address)),
    'Expected a fixed internal HTTPS source and private IPv4 address');
  const prefix = role === 'publish' ? `/catalog-inbox/${release}/` : `/catalog-releases/${release}/media/`;
  const caFile = env.PINTA_CATALOG_SYNC_CA_FILE;
  const caSha256 = env.PINTA_CATALOG_SYNC_CA_SHA256;
  function root() {
    const bytes = read(caFile, 65536);
    check(digest(bytes) === caSha256, 'Incorrect transfer CA');
    return bytes.toString('latin1').replaceAll('\r\n', '\n').trim();
  }
  const ca = root();
  const cert = new X509Certificate(ca);
  check(cert.ca && cert.toString().trim() === ca && cert.checkIssued(cert) && cert.verify(cert.publicKey),
    'Expected a single approved root certificate');
  function beforeRequest() {
    root();
    const now = Date.now();
    check(Date.parse(cert.validFrom) <= now && now < Date.parse(cert.validTo), 'Transfer CA outside its validity period');
  }
  const fingerprint = digest(encode([origin.origin + prefix, address]));
  return { origin, address, prefix, fingerprint, ca, caSha256, root, beforeRequest };
}

function destination(role, store, release) {
  const tree = role === 'publish' ? 'published' : 'candidates';
  const parent = path.join(store, tree);
  const objects = path.join(store, 'objects');
  const object = path.join(objects, `${role}-${release}`);
  const media = path.join(object, 'media');
  const link = path.join(parent, release);
  const pointer = path.relative(parent, object);
  function identity() {
    protectedPath(store);
    members(store, ['objects', tree]);
    return digest(encode([hostname(), process.getuid(), store, ...[store, objects, parent].map(directoryId)]));
  }
  const fingerprint = identity();
  function confirm() {
    check(identity() === fingerprint, 'Transfer destination changed');
  }
  return { parent, objects, object, media, link, pointer, fingerprint, confirm, result: `${tree}/${release}/media\n` };
}

function request(args, env) {
  const [command, role, store, admission, signing, ...rest] = args;
  const target = targetFrom(env);
  check(target.mode === 'onprem' && process.getuid?.() > 0 && process.getuid() === process.geteuid() &&
    fs.constants.O_NOFOLLOW && fs.constants.O_NONBLOCK && fs.constants.O_DIRECTORY &&
    !Object.keys(env).some(k => ambient.test(k)), 'Use an unprivileged, clean onprem environment');
  check(['publish', 'receive'].includes(role) && ['plan', 'apply', 'check'].includes(command) &&
    store && admission && signing, 'Expected plan, apply or check; role, store and two public keys');
  if (command === 'apply') check(rest.pop() === '--confirm', 'Explicit transfer confirmation required');
  const files = command === 'plan' ? [] : rest.splice(0, 2);
  check(rest.length === 3 && rest[0] === '--apply-window', 'Transfer period required');
  const applyWindow = windowFields({ notBefore: rest[1], expiresAt: rest[2] });
  const approvalSha256 = env.PINTA_CATALOG_APPROVAL_SHA256;
  const transferKeySha256 = env.PINTA_CATALOG_SYNC_KEY_SHA256;
  const switchKeySha256 = env.PINTA_CATALOG_SWITCH_KEY_SHA256;
  check(hex(approvalSha256) && hex(transferKeySha256) && hex(switchKeySha256) &&
    new Set([target.keySha256, transferKeySha256, switchKeySha256]).size === 3,
    'Register the approved catalog and separate admission, transfer and switch authorities');
  const checkout = fs.realpathSync(path.resolve(import.meta.dir, '..'));
  check(path.isAbsolute(store) && fs.realpathSync(store) === store && !inside(store, checkout) && !inside(checkout, store),
    'Use a separate absolute transfer store');
  for (const file of [admission, signing, env.PINTA_CATALOG_SYNC_CA_FILE, ...files]) {
    const real = fs.realpathSync(file);
    check(!inside(real, store), 'Keep keys and approval inputs separate from transfers');
    protectedPath(real);
  }
  const key = publicKey(admission, target.keySha256);
  const authority = publicKey(signing, transferKeySha256);
  const remote = source(role, approvalSha256, env);
  const local = destination(role, store, approvalSha256);
  const plan = encode({
    kind: 'pinta.site-adaptor-transfer/v1', role, target, approvalSha256, transferKeySha256, switchKeySha256,
    source: remote.fingerprint, caSha256: remote.caSha256, destination: local.fingerprint, applyWindow,
  });
  if (command === 'plan') return { command, plan };
  const signature = read(files[1], 64);
  check(read(files[0], plan.length).equals(plan) && signature.length === 64 && verify(null, plan, authority, signature),
    'Expected a signed transfer for this role, source, destination and period');
  return { command, plan, signature, remote, local, target, approvalSha256, admission, key, applyWindow };
}

async function download(remote, name, limit, authorize) {
  const { origin, address, prefix, ca } = remote;
  remote.beforeRequest();
  authorize();
  // Connect only to the registered address. The internal name is for SNI,
  // certificate verification and the Host header, never for resolution.
  const response = await fetch(`https://${address}:${origin.port || 443}${prefix}${name}`, {
    headers: { Host: origin.host, 'Accept-Encoding': 'identity', 'Cache-Control': 'no-store' },
    tls: { ca, serverName: origin.hostname, rejectUnauthorized: true },
    redirect: 'manual', decompress: false, keepalive: false, signal: AbortSignal.timeout(60_000),
  });
  const reader = response.body.getReader();
  try {
    const h = response.headers;
    const length = Number(h.get('content-length'));
    check(response.status === 200 && !h.has('content-encoding') && !h.has('content-range') &&
      !h.has('transfer-encoding') && String(length) === h.get('content-length') &&
      Number.isSafeInteger(length) && length > 0 && (name === 'approval.json' ? length <= limit : length === limit),
      'Expected one complete file of the approved size');
    const bytes = Buffer.alloc(length);
    let offset = 0;
    for (;;) {
      const { done, value } = await reader.read();
      authorize();
      if (done) break;
      check(offset + value.length <= length, 'Oversized response');
      bytes.set(value, offset);
      offset += value.length;
    }
    check(offset === length, 'Incomplete response');
    return bytes;
  } finally {
    await reader.cancel();
  }
}

function checkSpace(dir, { sizes, selected }, extra) {
  const { bsize, bavail } = capacity(dir);
  const entries = Object.entries(sizes);
  check(Array.isArray(selected) && selected.length && selected.length <= 64 &&
    entries.length <= 514 && sizes['index.json'] && sizes.SHA256SUMS, 'Missing or oversized inventory');
  let blocks = 2n + BigInt(selected.length);
  for (const [name, size] of entries) {
    const limit = name.endsWith('.tgz') ? 16 * MiB : name.endsWith('.yaml') ? 256 * 1024 : MiB;
    check(Number.isSafeInteger(size) && size > 0 && size <= limit, 'Invalid transfer size');
  }
  for (const n of [...extra, ...Object.values(sizes)]) blocks += (BigInt(n) + bsize - 1n) / bsize;
  check(blocks <= bavail, 'Insufficient space for a fresh candidate');
}

function inspect(ctx) {
  const { local, plan, signature, admission, target, approvalSha256 } = ctx;
  local.confirm();
  const id = directoryId(local.object);
  directoryId(local.media);
  members(local.object, ['transfer.json', 'transfer.sig', 'media']);
  check(read(path.join(local.object, 'transfer.json'), plan.length).equals(plan) &&
    read(path.join(local.object, 'transfer.sig'), 64).equals(signature), 'Saved transfer differs from approval');
  const copy = verifiedCandidate(local.media, admission, target);
  check(digest(copy.bytes) === approvalSha256 && directoryId(local.object) === id, 'Unexpected saved catalog');
  local.confirm();
  ctx.remote.root();
}

async function transfer(ctx) {
  const { plan, signature, remote, local, target, key, approvalSha256, applyWindow } = ctx;
  // Claim before the first request. A failed or interrupted attempt blocks
  // scheduled re-downloads until an operator has reconciled the private copy.
  checkPeriod(applyWindow);
  check(!exists(local.object), 'Transfer already attempted; reconcile before retry');
  fs.mkdirSync(local.object, { mode: 0o700 });
  const reserved = directoryId(local.object);
  sync(local.objects);
  function authorize() {
    local.confirm();
    check(!exists(local.link) && directoryId(local.object) === reserved, 'Destination busy or reservation changed');
    checkPeriod(applyWindow);
  }
  const get = (name, size) => download(remote, name, size, authorize);
  const mkdir = dir => { authorize(); fs.mkdirSync(dir, { mode: 0o700 }); };
  function put(file, bytes) {
    authorize();
    write(file, bytes);
    sync(file, false);
  }
  const bytes = await get('approval.json', approvalLimit);
  check(digest(bytes) === approvalSha256, 'Wrong admission digest');
  const sig = await get('approval.sig', 64);
  const { claims } = verifyApproval(key, target, bytes, sig);
  const { sizes } = claims;
  checkSpace(local.object, claims, [bytes.length, sig.length, plan.length, signature.length]);
  const mirror = path.join(local.media, 'mirror');
  mkdir(local.media);
  mkdir(mirror);
  put(path.join(local.object, 'transfer.json'), plan);
  put(path.join(local.object, 'transfer.sig'), signature);
  put(path.join(local.media, 'approval.json'), bytes);
  put(path.join(local.media, 'approval.sig'), sig);
  async function save(name, expected) {
    check(hex(expected) && Object.hasOwn(sizes, name), 'Missing approved file');
    const content = await get(`mirror/${name}`, sizes[name]);
    check(digest(content) === expected, 'Catalog file differs from admission');
    put(path.join(mirror, name), content);
    return content;
  }
  const indexBytes = await save('index.json', claims.indexSha256);
  const { index, selected } = mirrorIndex(indexBytes, target);
  check(encode(selected).equals(encode(claims.selected)), 'Incompatible catalog selection');
  const names = index.adaptors.flatMap(a =>
    a.manifests.flatMap(m => [`${a.id}/${m.version}.tgz`, m.url]));
  names.push('index.json');
  check(encode(['SHA256SUMS', ...names]).equals(encode(Object.keys(sizes))), 'Signed file list differs from index');
  const sums = await save('SHA256SUMS', claims.checksumsSha256);
  const lines = sums.toString().split('\n');
  check(lines.pop() === '' && lines.length === names.length, 'Invalid transfer inventory');
  const hashes = new Map(names.map((name, i) => {
    const hash = lines[i].slice(0, 64);
    check(hex(hash) && lines[i] === `${hash}  ${name}`, 'Unexpected transfer inventory entry');
    return [name, hash];
  }));
  check(hashes.get('index.json') === claims.indexSha256, 'Inconsistent index digest');
  // Paths come exclusively from the validated stable index. No URL from
  // downloaded data is used for a network request.
  for (const { id, manifests } of index.adaptors) {
    mkdir(path.join(mirror, id));
    for (const { version, url, sha256 } of manifests) {
      check(hashes.get(url) === sha256, 'Manifest differs from inventory');
      const manifest = await save(url, sha256);
      const artifact = mirrorArtifact(manifest, id, version, target);
      const name = `${id}/${version}.tgz`;
      check(hashes.get(name) === artifact.sha256 &&
        (artifact.size_bytes === undefined || artifact.size_bytes === sizes[name]), 'Archive differs from inventory');
      await save(name, artifact.sha256);
    }
    sync(path.join(mirror, id));
  }
  for (const dir of [mirror, local.media, local.object]) sync(dir);
  inspect(ctx);
  authorize();
  fs.symlinkSync(local.pointer, local.link);
  published = true;
  sync(local.parent);
}

async function main(ctx) {
  if (ctx.command === 'plan') return ctx.plan;
  const { local, command, applyWindow } = ctx;
  if (command === 'apply') {
    checkPeriod(applyWindow);
    if (!exists(local.link)) await transfer(ctx);
  }
  const linked = () => check(exists(local.link)?.isSymbolicLink() && fs.readlinkSync(local.link) === local.pointer,
    'No matching completed transfer');
  linked();
  inspect(ctx);
  linked();
  if (command === 'apply') checkPeriod(applyWindow);
  return Buffer.from(local.result);
}

try {
  const out = await main(request(process.argv.slice(2), process.env));
  check(fs.writeSync(1, out) === out.length, 'Incomplete response');
} catch (error) {
  if (published) {
    console.error('Transfer unconfirmed: run check before any retry');
    process.exitCode = 2;
  } else {
    console.error('Transfer refused:', error instanceof Refusal ? error.message : 'Check inputs, private store and HTTPS source');
    process.exitCode = 1;
  }
}
