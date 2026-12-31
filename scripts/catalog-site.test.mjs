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
const run = (script, args, env = {}, flags = []) => spawnSync(process.execPath, ['--no-env-file', ...flags, `scripts/${script}.mjs`, ...args], {
  cwd: file('checkout'), encoding: 'utf8', env: { ...target, ...env },
});
const prepare = env => run('catalog-site', ['prepare', '../media'], env);
const admit = (env, dest = '../candidate') => run('catalog-site', ['import', '../media', '../trust.der', dest], env);

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'site-catalog-'));
  fs.mkdirSync(file('checkout/scripts'), { recursive: true });
  for (const name of ['catalog-build.mjs', 'catalog-site.mjs', 'catalog-switch.mjs']) {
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

function approve(env, key = privateKey) {
  const result = prepare(env);
  expect(result.stderr).toBe('');
  expect(result.status).toBe(0);
  const request = read('media/approval.json');
  write('media/approval.sig', sign(null, request, key));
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

function switching(mode = 'onprem') {
  const signer = generateKeyPairSync('ed25519');
  const pub = signer.publicKey.export({ format: 'der', type: 'spki' });
  const env = {
    PINTA_DEPLOYMENT_MODE: mode, PINTA_CATALOG_HEAD: 'empty',
    PINTA_CATALOG_SWITCH_KEY_SHA256: digest(pub),
  };
  write('switch.der', pub);
  fs.mkdirSync(file('store'), { mode: 0o700 });
  approve(env);
  expect(admit(env).status).toBe(0);
  function invoke(command, action, revision, overrides = {}, store = '../store', options = {}) {
    return run('catalog-switch', [
      command, ...(action ? [action] : []), store, '../trust.der', '../switch.der',
      ...(action === 'activate' ? ['../candidate'] : []),
      ...(command === 'apply' ? ['../plan.json', '../plan.sig', ...(options.signatures ?? [])] : []),
      ...(command === 'backup' ? [options.root ?? '../backups'] : []),
      ...(options.window ?? []), ...(command === 'apply' || command === 'backup' ? ['--confirm'] : []),
    ], { ...env, PINTA_CATALOG_REVISION: String(revision), ...overrides }, options.flags);
  }
  function ok(...args) {
    const result = invoke(...args);
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    return JSON.parse(result.stdout);
  }
  function plan(action, revision) {
    const result = invoke('plan', action, revision);
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    write('plan.json', result.stdout);
    write('plan.sig', sign(null, read('plan.json'), signer.privateKey));
    return JSON.parse(result.stdout);
  }
  function apply(action, revision) {
    const result = ok('apply', action, revision);
    expect(result.head).toBe(digest(read('plan.json')));
    env.PINTA_CATALOG_HEAD = result.head;
    return result.head;
  }
  function next(revision, change, key) {
    fs.renameSync(file('candidate'), file(`before-${revision}`));
    fs.renameSync(file('media'), file(`media-before-${revision}`));
    fs.mkdirSync(file('media'));
    change();
    expect(run('catalog-build', []).status).toBe(0);
    expect(run('catalog-build', ['--export-stable', base, '../media/mirror']).status).toBe(0);
    const updated = { ...env, PINTA_CATALOG_REVISION: String(revision) };
    approve(updated, key);
    expect(admit(updated).status).toBe(0);
  }
  return { invoke, ok, plan, apply, next, env, signer };
}

function addStableRelease() {
  const src = 'checkout/catalog/pinta-sample/';
  write(src + '1.2.0.yaml', read(src + '1.2.0-rc.1.yaml').toString()
    .replaceAll('1.2.0-rc.1', '1.2.0').replace(digest('1.2.0-rc.1'), digest('1.2.0')));
  const config = JSON.parse(read('checkout/catalog.config.json'));
  config.manifestFloors['pinta-sample']['1.2.0'] = '0.5.0';
  write('checkout/catalog.config.json', JSON.stringify(config));
}

it.each(['onprem', 'airgap'])('publishes and independently restores the last %s snapshot without reopening old approvals', mode => {
  const { invoke, ok, plan, apply, next } = switching(mode);
  const initial = plan('activate', 41);
  expect(initial.from).toBeNull();
  expect(fs.readdirSync(file('store'))).toEqual([]);
  const first = apply('activate', 41);
  const original = read('store/current/index.json');
  expect(initial.to.selected[0].version).toBe('1.1.0');
  expect(invoke('plan', 'rollback', 41).status).toBe(1);
  next(42, addStableRelease);
  const upgrade = plan('activate', 42);
  expect(upgrade.previous).toBe(first);
  expect(upgrade.to.selected[0].version).toBe('1.2.0');
  expect(upgrade.files).toEqual({
    added: ['pinta-sample/1.2.0.tgz', 'pinta-sample/1.2.0.yaml'], removed: [], changed: ['SHA256SUMS', 'index.json'],
  });
  expect(read('store/current/index.json')).toEqual(original);
  const second = apply('activate', 42);
  expect(read('store/current/index.json')).toEqual(read('candidate/mirror/index.json'));
  expect(fs.readdirSync(file('store/current')).sort()).toEqual(['SHA256SUMS', 'index.json', 'pinta-sample']);
  expect(invoke('apply', 'rollback', 41).status).toBe(1);
  expect(invoke('apply', 'activate', 42, { PINTA_CATALOG_HEAD: first }).status).toBe(1);
  expect(invoke('plan', 'rollback', 42).status).toBe(1);
  const restore = plan('rollback', 41);
  expect(restore.previous).toBe(second);
  expect(restore.to).toEqual(initial.to);
  expect(restore.files.removed).toEqual(upgrade.files.added);
  write('before-42/mirror/index.json', 'no longer trusted');
  const third = apply('rollback', 41);
  expect(read('store/current/index.json')).toEqual(original);
  expect(ok('status', null, 41)).toEqual({ head: third, highWater: 42, active: initial.to });
  expect(invoke('plan', 'activate', 42).status).toBe(1);
  expect(invoke('plan', 'rollback', 42).status).toBe(1);
  expect(invoke('apply', 'rollback', 41).status).toBe(1);
  write(`store/release-${second}/operation.sig`, Buffer.alloc(64));
  expect(invoke('status', null, 41).status).toBe(1);
});

it.each(['onprem', 'airgap'])('checks every signed %s backup snapshot without the original store', mode => {
  const { invoke, ok, plan, apply, next } = switching(mode);
  const initial = plan('activate', 41);
  const pin = { PINTA_CATALOG_STORE_SHA256: initial.identity.storeSha256 };
  const first = apply('activate', 41);
  next(42, addStableRelease);
  plan('activate', 42);
  const second = apply('activate', 42);
  plan('rollback', 41);
  const head = apply('rollback', 41);
  expect(invoke('check-backup', null, 41, pin).status).toBe(1);

  fs.renameSync(file('store'), file('backup'));
  const pointer = fs.readlinkSync(file('backup/current'));
  const check = overrides => invoke('check-backup', null, 41, { ...pin, ...overrides }, '../backup');
  expect(invoke('status', null, 41, pin, '../backup').status).toBe(1);
  expect(ok('check-backup', null, 41, pin, '../backup')).toEqual({
    head, highWater: 42, active: initial.to, verifiedSnapshots: 3,
  });
  for (const overrides of [
    { PINTA_CATALOG_STORE_SHA256: undefined }, { PINTA_CATALOG_STORE_SHA256: digest('another store') },
    { PINTA_CATALOG_HEAD: first }, { PINTA_CATALOG_REVISION: '42' }, { PINTA_DEPLOYMENT_MODE: 'saas' },
  ]) expect(check(overrides).status).toBe(1);
  fs.mkdirSync(file('backup/.switch'));
  expect(check().status).toBe(1);
  fs.rmdirSync(file('backup/.switch'));
  const archive = `backup/release-${second}/candidate/mirror/pinta-sample/1.2.0.tgz`;
  write(archive, 'wrong');
  expect(check().stderr).toContain('Archive size or digest mismatch');
  expect(read(archive).toString()).toBe('wrong');
  write(archive, '1.2.0');
  fs.unlinkSync(file(`backup/release-${first}/candidate/approval.sig`));
  expect(check().status).toBe(1);
  expect(fs.readlinkSync(file('backup/current'))).toBe(pointer);
  expect(fs.existsSync(file('store'))).toBe(false);
});

function backupFixture() {
  const { invoke, plan, apply, next, env } = switching();
  const first = plan('activate', 41);
  const old = apply('activate', 41);
  next(42, addStableRelease);
  const latest = plan('activate', 42);
  const head = apply('activate', 42);
  const pin = { PINTA_CATALOG_STORE_SHA256: first.identity.storeSha256 };
  fs.mkdirSync(file('backups'), { mode: 0o700 });
  const dest = `backups/${head}`;
  function backup(overrides = {}, root, fixture) {
    if (fixture) write('io.mjs', `import fs from 'node:fs'; const dest = fs.realpathSync('../backups') + '/${head}';\n${fixture}`);
    return invoke('backup', null, 42, { ...pin, ...overrides }, '../store',
      { root, flags: fixture ? ['--preload', '../io.mjs'] : [] });
  }
  const verify = () => invoke('check-backup', null, 42, pin, `../${dest}`);
  return { old, head, dest, pin, env, backup, verify, active: latest.to };
}

it('backs up a confirmed store only after checking inactive files, space and a separate private root', () => {
  const { old, head, dest, pin, env, backup, verify, active } = backupFixture();
  const pointer = fs.readlinkSync(file('store/current'));
  const archive = `release-${old}/candidate/mirror/pinta-sample/1.1.0.tgz`;
  const original = read(`store/${archive}`);
  expect(run('catalog-switch', ['backup', '../store', '../trust.der', '../switch.der', '../backups'],
    { ...env, ...pin, PINTA_CATALOG_REVISION: '42' }).status).toBe(1);
  for (const overrides of [
    { PINTA_DEPLOYMENT_MODE: 'saas' }, { PINTA_DEPLOYMENT_MODE: undefined }, { PINTA_CATALOG_HEAD: old },
    { PINTA_CATALOG_REVISION: '41' }, { PINTA_CATALOG_STORE_SHA256: undefined }, { PINTA_CATALOG_STORE_SHA256: digest('elsewhere') },
  ]) expect(backup(overrides).status).toBe(1);
  fs.mkdirSync(file('shared'), { mode: 0o700 });
  fs.chmodSync(file('shared'), 0o755);
  fs.symlinkSync('backups', file('alias'));
  for (const dir of ['../store', '../store/current', '../candidate', '../shared', '../alias', '.', '..']) {
    expect(backup({}, dir).status).toBe(1);
  }
  fs.mkdirSync(file('store/.switch'));
  expect(backup().status).toBe(1);
  fs.rmdirSync(file('store/.switch'));
  write(`store/${archive}`, 'bad');
  expect(backup().stderr).toContain('Archive size or digest mismatch');
  write(`store/${archive}`, original);
  const low = backup({}, undefined, `
    let available = 990n;
    fs.statfsSync = () => {
      const bavail = available;
      available = 16n;
      return { bsize: 4096n, blocks: 1000n, bfree: 990n, bavail };
    };`);
  expect(low.status).toBe(1);
  expect(low.stderr).toContain('space');
  expect(fs.readdirSync(file('backups'))).toEqual([]);

  const result = backup();
  expect(result.stderr).toBe('');
  expect(result.status).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual({ head, highWater: 42, active, verifiedSnapshots: 2 });
  expect(fs.readlinkSync(file('store/current'))).toBe(pointer);
  expect(fs.readlinkSync(file(`${dest}/current`))).toBe(pointer);
  expect(fs.lstatSync(file(dest)).mode & 0o777).toBe(0o700);
  expect(fs.readdirSync(file(dest)).sort()).toEqual(fs.readdirSync(file('store')).sort());
  expect(backup().status).toBe(1);
  write(`store/${archive}`, 'source no longer available');
  fs.renameSync(file('store'), file('offline'));
  expect(read(`${dest}/${archive}`)).toEqual(original);
  expect(verify().stdout).toBe(result.stdout);
});

it('never replaces a competing directory or accepts an interrupted Catalog backup', () => {
  const { dest, backup, verify } = backupFixture();
  fs.mkdirSync(file('other'), { mode: 0o700 });
  const other = fs.statSync(file('other')).ino;
  const race = backup({}, undefined, `
    const mkdir = fs.mkdirSync;
    fs.mkdirSync = (name, options) => {
      if (name === dest) fs.renameSync('../other', name);
      return mkdir(name, options);
    };`);
  expect(race.status).toBe(1);
  expect(fs.statSync(file(dest)).ino).toBe(other);
  expect(fs.readdirSync(file(dest))).toEqual([]);
  fs.renameSync(file(dest), file('other'));
  const busy = backup({}, undefined, `
    const sync = fs.fsyncSync;
    fs.fsyncSync = fd => {
      sync(fd);
      if (fs.fstatSync(fd).isFile() && !fs.existsSync('../store/.switch')) fs.mkdirSync('../store/.switch');
    };`);
  expect(busy.status).toBe(1);
  expect(busy.stdout).toBe('');
  fs.rmdirSync(file('store/.switch'));
  expect(verify().status).toBe(1);
  fs.renameSync(file(dest), file('busy'));
  const damaged = backup({}, undefined, `
    const link = fs.symlinkSync;
    fs.symlinkSync = (value, name) => {
      link(value, name);
      fs.writeFileSync(dest + '/current/index.json', 'short copy');
    };`);
  expect(damaged.status).toBe(1);
  expect(damaged.stdout).toBe('');
  expect(fs.existsSync(file(`${dest}/.pending`))).toBe(true);
  fs.renameSync(file(dest), file('damaged'));
  const stop = backup({}, undefined, 'fs.rmdirSync = () => process.exit(72);');
  expect(stop.status).toBe(72);
  expect(fs.readlinkSync(file(`${dest}/current`))).toBe(fs.readlinkSync(file('store/current')));
  expect(verify().status).toBe(1);
  expect(backup().status).toBe(1);
  expect(backup({}, `../${dest}/.pending`).status).toBe(1);
  expect(fs.readdirSync(file(`${dest}/.pending`))).toEqual([]);
});

it('reconciles a lost Catalog backup confirmation without a second copy', () => {
  const { head, dest, backup, verify } = backupFixture();
  const late = backup({}, undefined, `
    const remove = fs.rmdirSync;
    fs.rmdirSync = name => { remove(name); throw new Error('confirmation lost'); };`);
  expect(late.status).toBe(2);
  expect(late.stderr).toContain('check-backup');
  expect(late.stdout).toBe('');
  const copy = fs.statSync(file(dest)).ino;
  expect(JSON.parse(verify().stdout).head).toBe(head);
  expect(backup().status).toBe(1);
  expect(fs.statSync(file(dest)).ino).toBe(copy);
  fs.renameSync(file(dest), file('verified'));
  const changed = backup({}, undefined, `
    const remove = fs.rmdirSync;
    fs.rmdirSync = name => { remove(name); fs.unlinkSync(dest + '/current/SHA256SUMS'); };`);
  expect(changed.status).toBe(2);
  expect(changed.stdout).toBe('');
  expect(verify().status).toBe(1);
});

const period = ['--apply-window', '2025-01-01T00:00:00Z', '2099-01-01T00:00:00Z'];

it('binds the switch period to the signed plan and distinguishes expiry before and after publication', () => {
  const { invoke, ok, signer, env } = switching();
  const request = (command, window, flags) => invoke(command, 'activate', 41, {}, '../store', { window, flags });
  for (const dates of [[period[2], period[1]], [period[1], period[1]], ['2026-02-29T12:00:00Z', period[2]]]) {
    expect(request('plan', ['--apply-window', ...dates]).status).toBe(1);
  }
  const result = request('plan', period);
  expect(result.status).toBe(0);
  write('plan.json', result.stdout);
  write('plan.sig', sign(null, read('plan.json'), signer.privateKey));
  expect(request('apply', []).status).toBe(1);
  expect(request('apply', [...period.slice(0, 2), '2099-02-01T00:00:00Z']).status).toBe(1);

  // Move only the child clock, using the visible store as a deterministic boundary.
  function at(clock) {
    write('clock.mjs', `import fs from 'node:fs';
      const start = Date.parse('${period[1]}'), end = Date.parse('${period[2]}');
      Date.now = () => ${clock};`);
    return request('apply', period, ['--preload', '../clock.mjs']);
  }
  expect(at('start - 1').status).toBe(1);
  expect(at('end').status).toBe(1);
  const head = digest(read('plan.json'));
  expect(at(`fs.existsSync('../store/release-${head}') ? end : start`).status).toBe(1);
  expect(fs.readdirSync(file('store'))).toEqual([]);
  const late = at("fs.existsSync('../store/current') ? end : start");
  expect(late.status).toBe(2);
  expect(late.stdout).toBe('');
  expect(late.stderr).toContain('outcome uncertain');
  env.PINTA_CATALOG_HEAD = head;
  const afterExpiry = { flags: ['--preload', '../clock.mjs'] };
  expect(ok('status', null, 41, {}, '../store', afterExpiry).active.revision).toBe(41);
  expect(request('apply', period).status).toBe(1);
});

it.each(['onprem', 'airgap'])('retains %s history and rollback across switch and admission key handovers', mode => {
  const { env, invoke, ok, plan, apply, next, signer } = switching(mode);
  const first = plan('activate', 41);
  const original = apply('activate', 41);
  next(42, addStableRelease);
  const upgrade = plan('activate', 42);
  apply('activate', 42);
  const oldApproval = read('candidate/approval.json');
  // A genuinely admitted but unused future release must not survive retirement.
  next(43, () => {});
  const oldSwitch = env.PINTA_CATALOG_SWITCH_KEY_SHA256;
  const oldAdmission = target.PINTA_CATALOG_KEY_SHA256;
  const pin = { PINTA_CATALOG_STORE_SHA256: first.identity.storeSha256 };
  const initial = {
    PINTA_CATALOG_INITIAL_KEY_SHA256: oldAdmission,
    PINTA_CATALOG_INITIAL_SWITCH_KEY_SHA256: oldSwitch,
    PINTA_CATALOG_KEY_ARCHIVE: '../keys',
  };
  fs.mkdirSync(file('keys'), { mode: 0o700 });
  write(`keys/${oldAdmission}.der`, trusted);
  write(`keys/${oldSwitch}.der`, read('switch.der'));
  function incoming() {
    const pair = generateKeyPairSync('ed25519');
    const key = pair.publicKey.export({ format: 'der', type: 'spki' });
    const hash = digest(key);
    write(`keys/${hash}.der`, key);
    return { hash, key, privateKey: pair.privateKey };
  }
  const signing = incoming();
  const admission = incoming();
  function request(command, action, revision, hash, signatures = []) {
    return invoke(command, action, revision, { PINTA_CATALOG_NEXT_KEY_SHA256: hash }, '../store',
      { window: period, signatures });
  }
  expect(request('plan', 'handover-switch', 42, signing.hash).status).toBe(1);
  Object.assign(env, initial);
  expect(invoke('plan', 'handover-switch', 42, { PINTA_CATALOG_NEXT_KEY_SHA256: signing.hash }).status).toBe(1);
  expect(request('plan', 'handover-switch', 42, oldAdmission).status).toBe(1);
  expect(request('plan', 'handover-admission', 41, admission.hash).status).toBe(1);
  function commit(action, revision, key, incomingKey) {
    const p = request('plan', action, revision, incomingKey?.hash);
    expect(p.stderr).toBe('');
    expect(p.status).toBe(0);
    write('plan.json', p.stdout);
    const bytes = read('plan.json');
    write('plan.sig', sign(null, bytes, key));
    const signatures = [];
    const submit = () => request('apply', action, revision, incomingKey?.hash, signatures);
    if (incomingKey) {
      expect(submit().status).toBe(1);
      signatures.push('../incoming.sig');
      write('incoming.sig', sign(null, bytes, incomingKey.privateKey));
      if (action === 'handover-admission') {
        expect(submit().status).toBe(1);
        signatures.push('../admission.sig');
        write('admission.sig', read('incoming.sig'));
        expect(submit().status).toBe(1);
        write('admission.sig', sign(null, bytes, privateKey));
      }
      const signature = read('incoming.sig');
      write('incoming.sig', read('plan.sig'));
      expect(submit().status).toBe(1);
      write('incoming.sig', signature);
    }
    const result = submit();
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    env.PINTA_CATALOG_HEAD = digest(bytes);
    expect(JSON.parse(result.stdout).head).toBe(env.PINTA_CATALOG_HEAD);
    return JSON.parse(p.stdout);
  }
  commit('handover-switch', 42, signer.privateKey, signing);
  expect(invoke('status', null, 42).status).toBe(1);
  write('switch.der', signing.key);
  env.PINTA_CATALOG_SWITCH_KEY_SHA256 = signing.hash;
  expect(ok('status', null, 42).active).toEqual(upgrade.to);
  expect(request('plan', 'handover-admission', 42, oldSwitch).status).toBe(1);
  commit('handover-admission', 42, signing.privateKey, admission);
  const handover = env.PINTA_CATALOG_HEAD;
  expect(invoke('status', null, 42).status).toBe(1);
  write('trust.der', admission.key);
  env.PINTA_CATALOG_KEY_SHA256 = admission.hash;
  expect(read(`store/release-${handover}/candidate/approval.json`)).toEqual(oldApproval);
  expect(ok('status', null, 42).active).toEqual(upgrade.to);
  expect(invoke('status', null, 42, { PINTA_CATALOG_INITIAL_KEY_SHA256: admission.hash }).status).toBe(1);
  expect(request('plan', 'handover-switch', 42, oldAdmission).status).toBe(1);
  expect(invoke('plan', 'rollback', 41).status).toBe(1);
  const restore = commit('rollback', 41, signing.privateKey);
  expect(restore.to).toEqual(first.to);
  expect(restore.activeKeySha256).toBe(oldAdmission);
  expect(ok('status', null, 41).highWater).toBe(42);
  expect(request('plan', 'rollback', 42).status).toBe(1);
  expect(request('plan', 'activate', 42).status).toBe(1);
  expect(request('plan', 'activate', 43).stderr).toContain('Invalid catalog approval signature');
  next(44, () => {}, admission.privateKey);
  const changed = commit('activate', 44, signing.privateKey);
  expect(changed.activeKeySha256).toBe(admission.hash);
  expect(changed.to.approvalSha256).toBe(digest(read('candidate/approval.json')));
  expect(commit('rollback', 41, signing.privateKey).to).toEqual(first.to);
  fs.mkdirSync(file('backups'), { mode: 0o700 });
  expect(invoke('backup', null, 41, pin, '../store', { root: '../keys' }).status).toBe(1);
  const saved = ok('backup', null, 41, pin);
  const copy = `backups/${env.PINTA_CATALOG_HEAD}`;
  fs.renameSync(file('store'), file('offline'));
  const verified = ok('check-backup', null, 41, pin, `../${copy}`);
  expect(verified).toEqual(saved);
  expect(verified.verifiedSnapshots).toBe(7);
  expect(verified.highWater).toBe(44);
  expect(verified.activeKeySha256).toBe(oldAdmission);
  expect(verified.active).toEqual(first.to);
  expect(read(`${copy}/release-${original}/operation.json`)).toEqual(Buffer.from(JSON.stringify(first, null, 2) + '\n'));
  write(`${copy}/release-${handover}/incoming.sig`, Buffer.alloc(64));
  expect(invoke('check-backup', null, 41, pin, `../${copy}`).status).toBe(1);
}, 15000);

it('requires separate switch authority for the exact site, store, candidate and operation', () => {
  const { invoke, plan, apply } = switching();
  plan('activate', 41);
  fs.mkdirSync(file('another'), { mode: 0o700 });
  expect(invoke('apply', 'activate', 41, {}, '../another').status).toBe(1);
  for (const overrides of [
    { PINTA_DEPLOYMENT_MODE: undefined }, { PINTA_DEPLOYMENT_MODE: 'saas' }, { PINTA_DEPLOYMENT_MODE: 'airgap' },
    { PINTA_SITE_ID: '87398f66-8f11-44ca-b55b-1d48df251a7f' }, { PINTA_CATALOG_HEAD: undefined },
    { PINTA_CATALOG_SWITCH_KEY_SHA256: target.PINTA_CATALOG_KEY_SHA256 },
    { PINTA_CATALOG_MANAGER_VERSION: '0.6.1' },
  ]) expect(invoke('apply', 'activate', 41, overrides).status).toBe(1);
  const signature = read('plan.sig');
  write('plan.sig', sign(null, read('plan.json'), privateKey));
  expect(invoke('apply', 'activate', 41).status).toBe(1);
  write('plan.sig', signature);
  const name = 'candidate/mirror/pinta-sample/1.1.0.tgz';
  const original = read(name);
  write(name, 'not reviewed');
  expect(invoke('apply', 'activate', 41).status).toBe(1);
  write(name, original);
  expect(fs.readdirSync(file('store'))).toEqual([]);
  fs.mkdirSync(file('store/.switch'));
  expect(invoke('apply', 'activate', 41).status).toBe(1);
  fs.rmdirSync(file('store/.switch'));
  apply('activate', 41);
  write(name, 'not the active copy');
  expect(read('store/current/pinta-sample/1.1.0.tgz')).toEqual(original);
  write('store/current/pinta-sample/1.1.0.tgz', 'changed in place');
  expect(invoke('status', null, 41).status).toBe(1);
});

it('refuses to replace a published version or downgrade under a newer admission number', () => {
  const { invoke, plan, apply, next } = switching();
  plan('activate', 41);
  apply('activate', 41);
  const original = read('store/current/index.json');
  const name = 'checkout/catalog/pinta-sample/1.1.0.yaml';
  next(42, () => write(name, read(name).toString().replace('Sample', 'Changed')));
  expect(invoke('plan', 'activate', 42).stderr).toContain('published asset');
  next(43, () => fs.unlinkSync(file(name)));
  expect(invoke('plan', 'activate', 43).stderr).toContain('downgrades');
  expect(read('store/current/index.json')).toEqual(original);
});
