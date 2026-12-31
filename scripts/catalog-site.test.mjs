import { afterEach, beforeEach, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const digest = data => createHash('sha256').update(data).digest('hex');
const base = 'https://packages.office.internal/pinta/';
const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const trusted = publicKey.export({ format: 'der', type: 'spki' });
const target = {
  PINTA_DEPLOYMENT_MODE: 'onprem',
  PINTA_SITE_ID: '5adccea6-63e8-4141-98f7-5ac72c3df329',
  PINTA_CATALOG_URL: base + 'index.json',
  PINTA_CATALOG_MANAGER_VERSION: '0.6.0',
  PINTA_CATALOG_REVISION: '41',
  PINTA_CATALOG_KEY_SHA256: digest(trusted),
};
let root;
const file = name => path.join(root, name);
const read = name => fs.readFileSync(file(name));
const write = (name, bytes) => fs.writeFileSync(file(name), bytes);
const run = (script, args, env = {}) => spawnSync(process.execPath, ['--no-env-file', `scripts/${script}.mjs`, ...args], {
  cwd: file('checkout'), encoding: 'utf8', env: { ...target, ...env },
});
const prepare = env => run('catalog-site', ['prepare', '../media'], env);
const admit = (env, dest = '../candidate') => run('catalog-site', ['import', '../media', '../trust.der', dest], env);

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'site-catalog-'));
  fs.mkdirSync(file('checkout/scripts'), { recursive: true });
  for (const name of ['catalog-build.mjs', 'catalog-site.mjs']) {
    fs.copyFileSync(new URL(name, import.meta.url), file(`checkout/scripts/${name}`));
  }
  fs.mkdirSync(file('checkout/catalog/pinta-sample'), { recursive: true });
  fs.mkdirSync(file('media'));
  write('trust.der', trusted);
  write('checkout/catalog.config.json', JSON.stringify({
    manifestFloors: {
      'pinta-sample': { '1.1.0': '0.5.0', '1.2.0-rc.1': '0.5.0' },
      'pinta-preview': { '1.0.0-rc.1': '0.5.0' },
    },
    stageOnlyAdaptors: ['pinta-preview'],
    stageVersions: { 'pinta-sample': '1.2.0-rc.1', 'pinta-preview': '1.0.0-rc.1' },
  }));
  fs.mkdirSync(file('checkout/catalog/pinta-preview'));
  write('checkout/catalog/pinta-preview/1.0.0-rc.1.yaml', JSON.stringify({
    schema_version: 1, id: 'pinta-preview', version: '1.0.0-rc.1',
    artifact: { type: 'npm-tarball', url: 'data:application/octet-stream,rc', sha256: digest('rc') },
  }));
  for (const version of ['1.0.0', '1.1.0', '1.2.0-rc.1']) {
    write(`checkout/catalog/pinta-sample/${version}.yaml`, JSON.stringify({
      schema_version: 1, id: 'pinta-sample', name: 'Sample', version, runtime: 'node',
      ingest: { via: 'manager', type: 'cc' },
      targets: [{ client: 'claude-code', install: { type: 'claude-code-plugin', plugin_root: 'package' } }],
      artifact: { type: 'npm-tarball', url: `data:application/octet-stream,${version}`,
        entrypoint: 'package/dist/index.js', sha256: digest(version) },
    }));
  }
  expect(run('catalog-build', []).status).toBe(0);
  expect(run('catalog-build', ['--export-stable', base, '../media/mirror']).status).toBe(0);
});

afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function approve(env) {
  const result = prepare(env);
  expect(result.stderr).toBe('');
  expect(result.status).toBe(0);
  const request = read('media/approval.json');
  write('media/approval.sig', sign(null, request, privateKey));
  return JSON.parse(request);
}

it.each([['onprem', '0.6.0', '1.1.0'], ['airgap', '0.4.0', '1.0.0']])(
  'admits one exact stable %s mirror and preserves the existing checkout and candidate',
  (mode, version, selected) => {
    const env = { PINTA_DEPLOYMENT_MODE: mode, PINTA_CATALOG_MANAGER_VERSION: version };
    const original = read('checkout/catalog/index.json');
    const request = approve(env);
    expect(request.selected).toEqual([{ id: 'pinta-sample', version: selected }]);
    expect(request.indexSha256).toBe(digest(read('media/mirror/index.json')));
    expect(request.checksumsSha256).toBe(digest(read('media/mirror/SHA256SUMS')));
    expect(prepare(env).status).toBe(1);
    fs.renameSync(file('checkout/catalog'), file('offline'));
    fs.unlinkSync(file('checkout/scripts/catalog-build.mjs'));
    const result = admit(env);
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    expect(read('candidate/approval.json')).toEqual(read('media/approval.json'));
    expect(read('candidate/approval.sig')).toEqual(read('media/approval.sig'));
    expect(fs.existsSync(file('candidate/trust.der'))).toBe(false);
    const sums = read('candidate/mirror/SHA256SUMS');
    expect(request.sizes.SHA256SUMS).toBe(sums.length);
    for (const line of sums.toString().trim().split('\n')) {
      const [hash, name] = line.split('  ');
      const bytes = read('candidate/mirror/' + name);
      expect(digest(bytes)).toBe(hash);
      expect(request.sizes[name]).toBe(bytes.length);
    }
    expect(read('candidate/mirror/index.json')).toEqual(read('media/mirror/index.json'));
    expect(read('candidate/mirror/index.json').toString()).not.toContain('stageVersion');
    expect(JSON.parse(original).stageOnlyAdaptors[0].id).toBe('pinta-preview');
    expect(JSON.parse(read('candidate/mirror/index.json'))).not.toHaveProperty('stageOnlyAdaptors');
    expect(fs.existsSync(file('candidate/mirror/pinta-preview'))).toBe(false);
    expect(admit(env).status).toBe(1);
    expect(read('candidate/mirror/index.json')).toEqual(read('media/mirror/index.json'));
    expect(read('offline/index.json')).toEqual(original);
  },
);

it('refuses a replacement even if the media has a consistent index, manifest and checksum list', () => {
  const tgz = 'pinta-sample/1.0.0.tgz';
  const yaml = 'pinta-sample/1.0.0.yaml';
  const replacement = 'other';
  const patch = (name, change) => {
    const old = read('media/mirror/' + name);
    const next = change(old.toString());
    write('media/mirror/' + name, next);
    write('media/mirror/SHA256SUMS', read('media/mirror/SHA256SUMS').toString().replace(digest(old), digest(next)));
    return text => text.replace(digest(old), digest(next));
  };
  const replaceArchive = patch(tgz, () => replacement);
  const replaceManifest = patch(yaml, replaceArchive);
  patch('index.json', replaceManifest);
  expect(prepare().status).toBe(1);
  expect(fs.existsSync(file('media/approval.json'))).toBe(false);
});

it('leaves an existing folder and an active mirror untouched, even after a late archive failure', () => {
  approve();
  fs.mkdirSync(file('reserved'));
  expect(admit({}, '../reserved').status).toBe(1);
  expect(fs.readdirSync(file('reserved'))).toEqual([]);
  expect(admit({}, '../active').status).toBe(0);
  const name = 'mirror/pinta-sample/1.0.0.tgz';
  const original = read('active/' + name);
  write('media/' + name, 'other');
  expect(admit().status).toBe(1);
  expect(read('active/' + name)).toEqual(original);
  expect(fs.readdirSync(root).sort()).toEqual(['active', 'checkout', 'media', 'reserved', 'trust.der']);
});

it('requires independent target settings, an exact revision and a valid signature from the pinned key', () => {
  for (const env of [
    { PINTA_DEPLOYMENT_MODE: undefined }, { PINTA_DEPLOYMENT_MODE: 'saas' },
    { PINTA_MANAGER_TARGET: 'saas' }, { PINTA_SITE_ID: 'not-a-site' },
    { PINTA_CATALOG_MANAGER_VERSION: '0.6.0-rc.1' }, { PINTA_CATALOG_REVISION: '041' },
    { PINTA_CATALOG_URL: 'https://packages.example.com/index.json' },
    { PINTA_CATALOG_URL: base + 'index.json?override' },
    { PINTA_CATALOG_URL: 'http://127.0.0.1:8080/index.json' },
  ]) expect(prepare(env).status).toBe(1);
  const request = approve();
  for (const env of [
    { PINTA_DEPLOYMENT_MODE: 'airgap' }, { PINTA_CATALOG_REVISION: '42' },
    { PINTA_SITE_ID: 'cea29f25-0278-422c-8b94-7a1bcdb99ff1' },
    { PINTA_CATALOG_MANAGER_VERSION: '0.6.1' }, { PINTA_CATALOG_URL: 'https://10.0.0.1/pinta/index.json' },
    { PINTA_CATALOG_KEY_SHA256: undefined },
  ]) expect(admit(env).status).toBe(1);
  const other = generateKeyPairSync('ed25519');
  const original = read('media/approval.json');
  write('media/approval.json', Buffer.concat([original, Buffer.from(' ')]));
  expect(admit().status).toBe(1);
  write('media/approval.json', JSON.stringify({ ...request, channel: 'stage' }, null, 2) + '\n');
  write('media/approval.sig', sign(null, read('media/approval.json'), privateKey));
  expect(admit().status).toBe(1);
  write('media/approval.json', original);
  fs.unlinkSync(file('media/approval.sig'));
  expect(admit().status).toBe(1);
  write('media/approval.sig', Buffer.alloc(63));
  expect(admit().status).toBe(1);
  write('media/approval.sig', sign(null, original, other.privateKey));
  expect(admit().status).toBe(1);
  write('trust.der', other.publicKey.export({ format: 'der', type: 'spki' }));
  expect(admit().status).toBe(1);
  expect(fs.existsSync(file('candidate'))).toBe(false);
});

it('rejects missing, additional, linked or changed files without publishing a partial candidate', () => {
  approve();
  const name = 'media/mirror/pinta-sample/1.0.0.yaml';
  fs.renameSync(file(name), file('saved'));
  expect(admit().status).toBe(1);
  fs.symlinkSync(file('saved'), file(name));
  expect(admit().status).toBe(1);
  fs.unlinkSync(file(name));
  fs.linkSync(file('saved'), file(name));
  expect(admit().status).toBe(1);
  fs.unlinkSync(file(name));
  fs.renameSync(file('saved'), file(name));
  write('media/mirror/pinta-sample/other.tgz', 'unlisted');
  expect(admit().status).toBe(1);
  fs.unlinkSync(file('media/mirror/pinta-sample/other.tgz'));
  write('media/approval.der', trusted);
  expect(admit().status).toBe(1);
  fs.unlinkSync(file('media/approval.der'));
  const sums = read('media/mirror/SHA256SUMS');
  write('media/mirror/SHA256SUMS', Buffer.concat([sums, sums]));
  expect(admit().status).toBe(1);
  write('media/mirror/SHA256SUMS', sums);
  write('media/mirror/index.json', '{}');
  expect(admit().status).toBe(1);
  expect(fs.existsSync(file('candidate'))).toBe(false);
  expect(fs.readdirSync(root).sort()).toEqual(['checkout', 'media', 'trust.der']);
});

it('reproduces the same approval bytes and enforces the whole-index compatibility floor', () => {
  const config = JSON.parse(read('checkout/catalog.config.json'));
  write('checkout/catalog.config.json', JSON.stringify({ ...config, indexMinimumRequiredManagerVersion: '0.6.0' }));
  expect(run('catalog-build', []).status).toBe(0);
  fs.renameSync(file('media/mirror'), file('previous'));
  expect(run('catalog-build', ['--export-stable', base, '../media/mirror']).status).toBe(0);
  expect(prepare({ PINTA_CATALOG_MANAGER_VERSION: '0.5.9' }).status).toBe(1);
  expect(prepare().status).toBe(0);
  const first = read('media/approval.json');
  fs.unlinkSync(file('media/approval.json'));
  approve();
  expect(read('media/approval.json')).toEqual(first);
  expect(admit().status).toBe(0);
});

it('rejects incompatible, ambiguous or non-stable metadata even with an authentic approval', () => {
  const request = approve();
  const original = read('media/mirror/index.json');
  const sums = read('media/mirror/SHA256SUMS').toString();
  for (const change of [
    index => { index.minimumRequiredManagerVersion = '0.7.0'; },
    index => { index.adaptors[0].stageVersion = '1.2.0-rc.1'; },
    index => { index.adaptors[0].manifests[0].version = '1.1.0-rc.1'; },
    index => { index.adaptors[0].manifests[0].url = 'https://other.internal/alternate.yaml'; },
    index => { index.adaptors.push(index.adaptors[0]); },
  ]) {
    const index = JSON.parse(original);
    change(index);
    const bytes = JSON.stringify(index, null, 2) + '\n';
    const checksums = sums.replace(digest(original), digest(bytes));
    const data = { ...request, indexSha256: digest(bytes), checksumsSha256: digest(checksums),
      sizes: { ...request.sizes, 'index.json': Buffer.byteLength(bytes) } };
    const approval = JSON.stringify(data, null, 2) + '\n';
    write('media/mirror/index.json', bytes);
    write('media/mirror/SHA256SUMS', checksums);
    write('media/approval.json', approval);
    write('media/approval.sig', sign(null, Buffer.from(approval), privateKey));
    const result = admit();
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/Incompatible|Invalid stable|Duplicate catalog/);
    expect(fs.existsSync(file('candidate'))).toBe(false);
  }
});
