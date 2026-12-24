const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { snapshotSplitChunks } = require('../lib/rsdoctor/split-config.cjs');

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rspack-config-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const session = path.join(root, 'session');
  fs.mkdirSync(session, { mode: 0o700 });
  fs.mkdirSync(path.join(session, 'base'));
  const save = (name, data) => fs.writeFileSync(path.join(session, name), JSON.stringify(data));
  save('session.json', { job: { project: root } });
  save('base/base.result.json', { id: 'base', settings: { pure: [] } });
  save('base/exit.json', { status: 0 });
  const run = (...args) => spawnSync(
    process.execPath,
    [require.resolve('../bin/rsdoctor'), 'optimize', 'config', '--session', session, ...args],
    { cwd: root, encoding: 'utf8' },
  );
  const json = (...args) => {
    const result = run(...args);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  return { root, save, run, json };
}

test('rsdoctor optimize config reads the selected saved trial without an active compiler or a graph', (t) => {
  const { root, save, run, json } = setup(t);
  const prefix = 'vendor-';
  const original = {
    minSize: 30000,
    maxAsyncRequests: Infinity,
    minRemainingSize: undefined,
    defaultSizeTypes: ['javascript', 'css'],
    cacheGroups: {
      defaultVendors: false,
      ui: { minSize: 6000, test: /[/]ui[/]/i },
      vendor: { name: () => prefix + 'shared' },
    },
  };
  save('base/splitChunks.json', { compiler: 'client', splitChunks: snapshotSplitChunks(original) });
  const id = 'a'.repeat(20);
  save('base/' + id + '.result.json', { id, settings: { minSize: 0, pure: ['x.js'] } });
  const base = json();
  assert.equal(base.id, 'base');
  assert.equal(base.compiler, 'client');
  assert.equal(base.splitChunks.minSize, 30000);
  assert.equal(base.splitChunks.cacheGroups.defaultVendors, false);
  assert.equal(base.splitChunks.cacheGroups.ui.test.flags, 'i');
  assert.match(base.splitChunks.cacheGroups.vendor.name.source, /prefix/);
  const candidate = json('--id', id);
  assert.deepEqual(candidate, { ...base, id, splitChunks: { ...base.splitChunks, minSize: 0 } });
  assert.deepEqual(json(), base);

  const file = path.join(root, 'export.cjs');
  const written = json('--id', id, '--out', file);
  assert.equal(written.format, 'cjs');
  const restore = require(file);
  assert.deepEqual(restore(original), { ...original, minSize: 0 });
  assert.equal(restore(original).cacheGroups.vendor.name(), 'vendor-shared');
  assert.throws(() => restore({}), /Missing splitChunks callback/);
  assert.match(run('--out', file).stderr, /EEXIST/);
  assert.equal(json('--from', id).id, id);
  assert.match(run('--id', '../bad').stderr, /Invalid candidate/);
});

test('rsdoctor optimize config explains missing snapshots from older sessions', (t) => {
  const { run } = setup(t);
  const result = run();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /No splitChunks snapshot.*new session/);
});
