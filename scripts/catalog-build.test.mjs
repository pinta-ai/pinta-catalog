import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const source = fileURLToPath(new URL('./catalog-build.mjs', import.meta.url));
const approved = '1.1.0-pta1010.1';
let root;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'pinta-stage-catalog-'));
  fs.mkdirSync(path.join(root, 'scripts'));
  fs.copyFileSync(source, path.join(root, 'scripts/catalog-build.mjs'));
  fs.mkdirSync(path.join(root, 'catalog/fixture'), { recursive: true });
  for (const version of ['1.0.0', approved, '9.0.0-rc.1']) {
    fs.writeFileSync(path.join(root, `catalog/fixture/${version}.yaml`), JSON.stringify({
      schema_version: 1, id: 'fixture', version,
      artifact: { url: 'https://example.invalid/fixture.tgz', sha256: 'a'.repeat(64) },
    }));
  }
});

afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function config(overrides = {}) {
  fs.writeFileSync(path.join(root, 'catalog.config.json'), JSON.stringify({
    expectedSchemaVersion: 1,
    oldestSupportedFloorBlind: null,
    manifestFloors: { fixture: { [approved]: '0.2.2', '9.0.0-rc.1': '0.2.2' } },
    stageVersions: { fixture: approved },
    ...overrides,
  }));
}

function run(...args) {
  return spawnSync(process.execPath, ['scripts/catalog-build.mjs', ...args], {
    cwd: root, encoding: 'utf8',
  });
}

function index() {
  return JSON.parse(fs.readFileSync(path.join(root, 'catalog/index.json'), 'utf8'));
}

describe('stable mirror export', () => {
  const digest = bytes => createHash('sha256').update(bytes).digest('hex');
  const base = 'https://mirror.example.test/pinta';
  const exportMirror = (url = base) => run('--export-stable', url, 'mirror');

  beforeEach(() => {
    config({ manifestFloors: { fixture: { [approved]: '0.2.2', '1.2.0': '0.3.0' } } });
    for (const version of ['0.9.0', '1.0.0', '1.2.0']) {
      fs.writeFileSync(path.join(root, `catalog/fixture/${version}.yaml`), JSON.stringify({
        schema_version: 1, id: 'fixture', version,
        artifact: { type: 'npm-tarball', url: `data:application/octet-stream,${version}`, sha256: digest(version) },
      }));
    }
    expect(run().status).toBe(0);
  });

  it('mirrors both stable choices with a new hash chain, preserving the source and the floor', () => {
    const before = index();
    const result = exportMirror();
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    const read = file => fs.readFileSync(path.join(root, 'mirror', file));
    const [entry] = JSON.parse(read('index.json')).adaptors;
    expect(entry.latest).toBe('1.0.0');
    expect(entry).not.toHaveProperty('stageVersion');
    expect(entry.manifests.map(m => m.version)).toEqual(['1.2.0', '1.0.0']);
    expect(entry.manifests[0].minimumRequiredManagerVersion).toBe('0.3.0');
    for (const m of entry.manifests) {
      const manifest = read(m.url);
      expect(digest(manifest)).toBe(m.sha256);
      const { artifact } = Bun.YAML.parse(manifest.toString());
      const file = `fixture/${m.version}.tgz`;
      expect(artifact.url).toBe(`${base}/${file}`);
      expect(digest(read(file))).toBe(artifact.sha256);
    }
    const sums = read('SHA256SUMS').toString().trim().split('\n');
    expect(sums).toHaveLength(5);
    for (const line of sums) {
      const [sum, file] = line.split('  ');
      expect(digest(read(file))).toBe(sum);
    }
    expect(index()).toEqual(before);
    expect(run('--check').status).toBe(0);
    expect(exportMirror().status).toBe(1);
  });

  it('refuses stale input and never exposes a partial directory on a late tarball mismatch', () => {
    const file = path.join(root, 'catalog/fixture/1.0.0.yaml');
    const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
    manifest.artifact.url = 'data:application/octet-stream,wrong';
    fs.writeFileSync(file, JSON.stringify(manifest));
    expect(exportMirror().stderr).toContain('out of sync');
    expect(run().status).toBe(0);
    expect(exportMirror().stderr).toContain('artifact.sha256 mismatch');
    expect(fs.existsSync(path.join(root, 'mirror'))).toBe(false);
    expect(fs.readdirSync(root).some(name => name.startsWith('.catalog-export-'))).toBe(false);
  });

  it('rejects credentials, non-local HTTP and output inside the source catalog', () => {
    expect(exportMirror('http://mirror.example.test').status).toBe(1);
    expect(exportMirror('https://user@mirror.example.test').status).toBe(1);
    expect(run('--export-stable', base, 'catalog/nested').status).toBe(1);
  });
});

describe('catalog-approved Stage versions', () => {
  it('generates an explicit approval without promoting prereleases to floor-blind latest', () => {
    config({ oldestSupportedFloorBlind: '0.3.0' });
    expect(run().status).toBe(0);
    expect(index().adaptors[0]).toMatchObject({ latest: '1.0.0', stageVersion: approved });
    expect(run('--check').status).toBe(0);
  });

  it('detects a stale approval and preserves the generation timestamp when unchanged', () => {
    config();
    expect(run().status).toBe(0);
    const first = index();
    expect(run().status).toBe(0);
    expect(index().generated).toBe(first.generated);
    config({ stageVersions: { fixture: '9.0.0-rc.1' } });
    expect(run('--check').status).toBe(1);
    expect(run().status).toBe(0);
    expect(index().adaptors[0].stageVersion).toBe('9.0.0-rc.1');
  });

  it('removes an approval without changing stable latest or manifest bytes', () => {
    config();
    expect(run().status).toBe(0);
    const before = fs.readFileSync(path.join(root, `catalog/fixture/${approved}.yaml`));
    config({ stageVersions: {} });
    expect(run().status).toBe(0);
    expect(index().adaptors[0].latest).toBe('1.0.0');
    expect(index().adaptors[0]).not.toHaveProperty('stageVersion');
    expect(fs.readFileSync(path.join(root, `catalog/fixture/${approved}.yaml`))).toEqual(before);
  });

  it.each([
    { stageVersions: { missing: approved } },
    { stageVersions: { fixture: '1.2.0-rc.1' } },
    { stageVersions: { fixture: 'not-a-version' } },
    { stageVersions: { fixture: '1.0.0' } },
    { manifestFloors: {} },
    { stageVersions: [] },
    { stageVersions: 'invalid' },
  ])('rejects an invalid Stage approval without writing an index', (override) => {
    config(override);
    expect(run().status).toBe(1);
    expect(fs.existsSync(path.join(root, 'catalog/index.json'))).toBe(false);
  });
});
