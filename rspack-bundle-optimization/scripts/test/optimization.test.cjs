const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { resolvePreviewFile } = require('../lib/rsdoctor/browser.cjs');
const { formatTrials } = require('../lib/rsdoctor/trial-output.cjs');
const { knownGroups, project, score } = require('../lib/rsdoctor/graph.cjs');

const optimizeArgs = [require.resolve('../bin/rsdoctor'), 'optimize'];
const probePath = require.resolve('../lib/rsdoctor/probe.cjs');

function graph(shared) {
  return {
    groups: [
      { initial: true, name: 'main', origins: [], chunks: [0], files: [] },
      ...['alpha', 'beta'].map((name, i) => ({
        initial: false,
        origins: [['app.js', './' + name, null]],
        chunks: shared ? [i + 1, 3] : [i + 1],
        files: [],
      })),
    ],
    modules: [{ size: 10 }, { size: 3 }, { size: 4 }, { file: 'shared.js', size: 100 }],
    chunks: shared ? [[0], [1], [2], [3]] : [[0], [1, 3], [2, 3]],
  };
}

test('known group union counts a chunk once and duplicate module copies separately', () => {
  const base = graph(false);
  const trial = graph(true);
  const both = knownGroups(base, ['./alpha', './beta', './alpha'], 'main');
  const first = knownGroups(base, ['./alpha'], 'main');
  const measure = (g, s) => score(g, project(g, s).selected);
  assert.equal(measure(base, both).sourceBytes, 217);
  assert.equal(measure(base, both).duplicateBytes, 100);
  assert.equal(measure(trial, both).sourceBytes, 117);
  assert.equal(measure(base, first).sourceBytes, measure(trial, first).sourceBytes);
});

test('a known scenario requires one entry and detects ambiguous or missing origins', () => {
  const base = graph(false);
  assert.throws(() => knownGroups(base, ['./alpha']), /exactly one/);
  const scenario = knownGroups(base, ['./alpha'], 'main');
  base.groups.push({ ...base.groups[1] });
  assert.throws(() => knownGroups(base, ['./alpha'], 'main'), /matched 2/);
  assert.equal(project(base, scenario).collisions.length, 1);
  base.groups.length = 1;
  assert.equal(project(base, scenario).missing.length, 1);
});

test('rsdoctor optimize exposes the packaged command and config help', () => {
  const bin = require('../package.json').bin.rsdoctor;
  assert.equal(path.resolve(__dirname, '..', bin), optimizeArgs[0]);
  const result = process.platform === 'win32'
    ? spawnSync(process.execPath, [...optimizeArgs, '--help'], { encoding: 'utf8' })
    : spawnSync('rsdoctor', ['optimize', '--help'], {
        env: { ...process.env, PATH: path.dirname(optimizeArgs[0]) + path.delimiter + process.env.PATH },
        encoding: 'utf8',
      });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Usage: rsdoctor optimize/);
  assert.match(result.stdout, /config --session/);
});

test('trial text shows signed deltas against base and parent without repeating paths', () => {
  const parent = 'a'.repeat(20);
  const id = 'b'.repeat(20);
  const row = {
    id, from: parent, settings: { minSize: 0, pure: ['init.js'] },
    delta: { sourceBytes: -300, duplicateBytes: -210, chunks: 2, modules: -1 },
    vsParent: { sourceBytes: 13, duplicateBytes: 0, chunks: -1, modules: 1 },
    roundTripMs: 123.6,
  };
  assert.equal(formatTrials([row], 10000), [
    'vs base pure=1 parent=' + parent,
    'minSize ΔsourceB ΔdupB Δchunks Δmodules vsParentSourceB vsParentDupB vsParentChunks vsParentModules roundTripMs id',
    '0 -300 -210 +2 -1 +13 0 -1 +1 124 ' + id,
  ].join('\n'));
});

test('trial formats are validated before opening any session', () => {
  for (const [args, message] of [
    [['search', '--format', 'cjs'], /text or json/],
    [['fork', '--format', 'xml'], /text or json/],
    [['show', '--format', 'text'], /requires config, search or fork/],
    [['search', '--out', 'unused'], /--out requires config/],
  ]) {
    const result = spawnSync(process.execPath, [...optimizeArgs, ...args], { encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.match(result.stderr, message);
  }
});

test('rsdoctor rejects unknown commands before opening a session', () => {
  for (const args of [['config'], ['optimize', 'unknown'], ['optimize', 'config', 'extra']]) {
    const result = spawnSync(process.execPath, [optimizeArgs[0], ...args], { encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Unknown command|Expected start|Unexpected argument/);
  }
});

test('local preview falls back to the SPA shell only for extensionless page routes', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rspack-preview-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const shell = path.join(root, 'index.html');
  fs.writeFileSync(shell, '<main>SPA</main>');
  assert.equal(resolvePreviewFile(root, 'chat', true), shell);
  assert.equal(resolvePreviewFile(root, 'chat/42/', true), shell);
  assert.equal(resolvePreviewFile(root, 'chat', false), undefined);
  assert.equal(resolvePreviewFile(root, 'missing.js', false), undefined);
  assert.equal(resolvePreviewFile(root, 'missing.css', false), undefined);
  assert.equal(resolvePreviewFile(root, 'missing.html', true), undefined);
  assert.equal(resolvePreviewFile(root, '../outside', true), undefined);

  fs.mkdirSync(path.join(root, 'chat'));
  const index = path.join(root, 'chat/index.html');
  fs.writeFileSync(index, '<main>Chat</main>');
  assert.equal(resolvePreviewFile(root, 'chat', true), index);
  assert.equal(resolvePreviewFile(root, 'chat/index.html', true), index);
});

test('local preview rejects a linked page or SPA shell outside dist', { skip: process.platform === 'win32' }, (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rspack-preview-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'dist');
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(dir, 'outside.html'), 'outside');
  fs.symlinkSync('../outside.html', path.join(root, 'index.html'));
  assert.equal(resolvePreviewFile(root, 'chat', true), undefined);
  fs.symlinkSync('../outside.html', path.join(root, 'chat'));
  assert.equal(resolvePreviewFile(root, 'chat', true), undefined);
});

test('no implicit page capture or build with unknown demand', () => {
  for (const [args, message] of [
    [['start'], /Known --groups/],
    [['search', '--requests', 'fake.json'], /only available during verify/],
    [['fork', '--pureModule', 'mod_unknown'], /--db/],
  ]) {
    const result = spawnSync(process.execPath, [...optimizeArgs, ...args], { encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.match(result.stderr, message);
  }
});

test('detects package.json build script overwriting NODE_OPTIONS before launching', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rspack-opt-pkg-'));
  try {
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ scripts: { build: 'NODE_OPTIONS=--max-old-space-size=8192 rspack build' } }),
    );
    const res = spawnSync(process.execPath, [...optimizeArgs, 'start', '--groups', 'main'], {
      cwd: dir,
      encoding: 'utf8',
    });
    assert.equal(res.status, 1);
    assert.match(res.stderr, /overwrites NODE_OPTIONS/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('allows monorepo ../ baseline graph paths for --pure while rejecting unlisted paths and recovers stale busy locks', async () => {
  const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rspack-opt-proj-'));
  const session = fs.mkdtempSync(path.join(os.tmpdir(), 'rspack-page-test-'));
  fs.chmodSync(session, 0o700);
  try {
    const baseDir = path.join(session, 'base');
    fs.mkdirSync(baseDir, { mode: 0o700 });
    const baseGraph = {
      context: projectDir,
      compiler: 'client',
      canSplit: true,
      canShake: true,
      minSize: 30000,
      inputs: [],
      groups: [{ initial: true, name: 'main', origins: [], chunks: [0], files: [] }],
      chunks: [[0, 1]],
      modules: [
        { file: '../src/app.tsx', size: 50 },
        { file: '../../node_modules/.pnpm/pkg@1.0.0/node_modules/pkg/index.js', size: 120 },
      ],
    };
    const scenario = knownGroups(baseGraph, ['main'], 'main');
    fs.writeFileSync(path.join(baseDir, 'base.json'), JSON.stringify(baseGraph), { mode: 0o600 });
    fs.writeFileSync(
      path.join(baseDir, 'base.result.json'),
      JSON.stringify({
        id: 'base',
        settings: { pure: [] },
        graph: { chunks: 1, ...score(baseGraph, [baseGraph.groups[0]]) },
      }),
      { mode: 0o600 },
    );
    fs.writeFileSync(
      path.join(session, 'session.json'),
      JSON.stringify({ job: { project: projectDir }, scenario }),
      { mode: 0o600 },
    );

    // Plant a stale busy lock owned by a non-existent PID
    const busy = path.join(session, 'busy');
    fs.mkdirSync(busy, { mode: 0o700 });
    fs.writeFileSync(path.join(busy, 'owner.json'), JSON.stringify({ pid: 99999999, time: 0 }));

    // Unlisted ../ path must still be rejected
    const bad = spawnSync(
      process.execPath,
      [...optimizeArgs, 'fork', '--session', session, '--pure', '../../evil.js'],
      { cwd: projectDir, encoding: 'utf8' },
    );
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /Expected an exact JS\/TS module path/);

    // Listed ../src and ../../node_modules paths must pass validation and request trial
    const child = spawn(
      process.execPath,
      [
        ...optimizeArgs,
        'fork',
        '--session',
        session,
        '--pure',
        '../src/app.tsx',
        '--pure',
        '../../node_modules/.pnpm/pkg@1.0.0/node_modules/pkg/index.js',
      ],
      { cwd: projectDir, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));

    const reqFile = path.join(baseDir, 'request.json');
    while (!fs.existsSync(reqFile)) {
      await new Promise((r) => setTimeout(r, 15));
    }
    const req = JSON.parse(fs.readFileSync(reqFile, 'utf8'));
    fs.unlinkSync(reqFile);
    assert.deepEqual(req.settings.pure, [
      '../../node_modules/.pnpm/pkg@1.0.0/node_modules/pkg/index.js',
      '../src/app.tsx',
    ]);
    fs.writeFileSync(
      path.join(baseDir, req.id + '.json'),
      JSON.stringify({ ...baseGraph, timingsMs: { restore: 1 } }),
      { mode: 0o600 },
    );

    const code = await new Promise((resolve) => child.on('close', resolve));
    assert.equal(code, 0, stderr);
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.id, req.id);
  } finally {
    fs.rmSync(projectDir, { recursive: true, force: true });
    fs.rmSync(session, { recursive: true, force: true });
  }
});

test('probe --core override redirects both CJS require and ESM import of @rspack/core', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rspack-probe-core-'));
  try {
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'app' }));
    const fakeCoreDir = path.join(dir, 'custom-rspack');
    fs.mkdirSync(fakeCoreDir);
    fs.writeFileSync(
      path.join(fakeCoreDir, 'package.json'),
      JSON.stringify({ name: '@rspack/core', version: '9.9.9-test', main: 'index.js' }),
    );
    fs.writeFileSync(
      path.join(fakeCoreDir, 'index.js'),
      'function RspackOptionsApply() {}\nRspackOptionsApply.prototype.process = function() {};\nexports.rspackVersion = "9.9.9-test";\nexports.RspackOptionsApply = RspackOptionsApply;\n',
    );
    const jobFile = path.join(dir, 'job.json');
    fs.writeFileSync(
      jobFile,
      JSON.stringify({
        project: dir,
        core: path.join(fakeCoreDir, 'index.js'),
        dir,
        settings: { pure: [] },
        replay: false,
      }),
    );
    const res = spawnSync(
      process.execPath,
      [
        '--require',
        probePath,
        '--input-type=module',
        '-e',
        'import { createRequire } from "node:module"; import * as esmCore from "@rspack/core"; const cjsCore = createRequire(import.meta.url)("@rspack/core"); console.log(JSON.stringify({ esm: esmCore.rspackVersion, cjs: cjsCore.rspackVersion, sameProto: esmCore.RspackOptionsApply.prototype === cjsCore.RspackOptionsApply.prototype }));',
      ],
      { cwd: dir, env: { ...process.env, RSPACK_PAGE_JOB: jobFile }, encoding: 'utf8' },
    );
    assert.equal(res.status, 0, res.stderr);
    assert.deepEqual(JSON.parse(res.stdout.trim()), {
      esm: '9.9.9-test',
      cjs: '9.9.9-test',
      sameProto: true,
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
