const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { applyTrials } = require('../lib/rsdoctor/trials.cjs');

// The pinned development dependency predates native replay. Exercise the
// configured Rspack build and its standard binding when supplied.
const core = process.env.RSPACK_CORE_PATH;

function fixture(t, options) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rspack-trials-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const files = {
    'index.js': "import './init'; globalThis.load = () => Promise.all([import('./a'), import('./b')]);",
    'a.js': "import shared from './shared'; export default shared.value;",
    'b.js': "import shared from './shared'; export default shared.value + 1;",
    'shared.js': 'export default { value: 1 };',
    'init.js': 'globalThis.initialized = true;',
  };
  for (const [name, code] of Object.entries(files)) fs.writeFileSync(path.join(root, name), code);
  return {
    context: root, mode: 'production', entry: './index.js', devtool: false,
    output: { path: path.join(root, 'dist') },
    optimization: {
      splitChunks: {
        chunks: 'all', minSize: 30000,
        cacheGroups: { shared: { test: /shared\.js$/, minChunks: 2 } },
      },
    },
    ...options,
  };
}

async function build(options) {
  const compiler = require(core).rspack(options);
  try {
    const stats = await new Promise((resolve, reject) => {
      compiler.run((err, result) => err ? reject(err) : resolve(result));
    });
    if (stats.hasErrors()) throw Error(stats.toString({ all: false, errors: true }));
  } finally {
    await new Promise((resolve, reject) => compiler.close((err) => err ? reject(err) : resolve()));
  }
}

test('trial graphs are temporary and reporting sees the original build once', { skip: !core }, async (t) => {
  const options = fixture(t);
  const init = path.join(options.context, 'init.js');
  const trials = [];
  const host = [];
  let reports = 0;
  function inspect(compilation) {
    const files = [...compilation.chunks].flatMap((chunk) =>
      compilation.chunkGraph.getChunkModules(chunk).map((m) => m.nameForCondition()));
    return [files.filter((f) => f?.endsWith('shared.js')).length, files.includes(init)];
  }
  const { RsdoctorPlugin } = require(core).rspack.experiments;
  options.plugins = [
    new RsdoctorPlugin({ moduleGraphFeatures: false, chunkGraphFeatures: ['graph'] }),
    (compiler) => {
      applyTrials(compiler, (compilation, timing) => {
        trials.push(inspect(compilation));
        if (trials.length === 2 || trials.length === 4) {
          assert.equal(timing.treeShaking, 0);
          assert.equal(timing.buildChunkGraph, 0);
        }
        return [
          { minSize: 1, pure: [] },
          { minSize: 1, pure: [init] },
          { minSize: 30000, pure: [init] },
          { minSize: 1, pure: [] },
          { minSize: 1, pure: [init] },
        ][trials.length - 1];
      });
      compiler.hooks.thisCompilation.tap('TrialTest', (compilation) => {
        compilation.hooks.optimizeTree.tap('TrialTest', () => { host.push(inspect(compilation)); });
        RsdoctorPlugin.getCompilationHooks(compilation).chunkGraph.tap('TrialTest', () => { reports++; });
      });
    },
  ];
  await build(options);
  assert.deepEqual(trials, [[2, true], [1, true], [1, false], [2, false], [1, true], [1, false]]);
  assert.deepEqual(host, [[2, true]]);
  assert.equal(reports, 1);
});

test('partial incremental builds stop before a trial can mutate chunks', { skip: !core }, async (t) => {
  let called = false;
  const options = fixture(t, {
    mode: 'development',
    incremental: { buildModuleGraph: false },
    plugins: [(compiler) => applyTrials(compiler, () => { called = true; })],
  });
  await assert.rejects(build(options), /requires a non-incremental compilation/);
  assert.equal(called, false);
});

function outputSnapshot(dir) {
  return fs.readdirSync(dir).sort().map((file) => [file, fs.readFileSync(path.join(dir, file))]);
}

function chunkSnapshot(compilation) {
  return [...compilation.chunks].map((chunk) => ({
    id: chunk.id,
    files: [...chunk.files],
    modules: compilation.chunkGraph.getChunkModules(chunk).map((m) => m.identifier()).sort(),
  }));
}

test('afterEmit trials preserve the output and the concatenated graph on rejection', { skip: !core }, async (t) => {
  const options = fixture(t);
  await build(options);
  const control = outputSnapshot(options.output.path);
  fs.rmSync(options.output.path, { recursive: true });
  let emitted, restored, count = 0;
  options.plugins = [(compiler) => {
    let host;
    compiler.hooks.afterEmit.tap('TrialTest', (compilation) => {
      host = compilation;
      emitted = chunkSnapshot(host);
    });
    compiler.hooks.failed.tap('TrialTest', () => {
      restored = chunkSnapshot(host);
    });
    applyTrials(compiler, async (compilation) => {
      assert.ok(emitted);
      assert.deepEqual(outputSnapshot(options.output.path), control);
      if (++count === 1) return { minSize: 1, pure: [path.join(options.context, 'init.js')] };
      assert.notDeepEqual(chunkSnapshot(compilation), emitted);
      throw Error('Rejected after emit');
    });
  }];
  await assert.rejects(build(options), /Rejected after emit/);
  assert.equal(count, 2);
  assert.deepEqual(restored, emitted);
  assert.deepEqual(outputSnapshot(options.output.path), control);
});

test('accessing the hook alone does not enable trials and suppressed emit skips the loop', { skip: !core }, async (t) => {
  const idle = fixture(t, {
    mode: 'development', incremental: true, optimization: { splitChunks: false },
    plugins: [(compiler) => { compiler.webpack.experiments.RsdoctorPlugin.getCompilerHooks(compiler); }],
  });
  await build(idle);
  let called = false;
  const skipped = fixture(t, {
    plugins: [(compiler) => {
      compiler.hooks.shouldEmit.tap('TrialTest', () => false);
      applyTrials(compiler, () => { called = true; });
    }],
  });
  await build(skipped);
  assert.equal(called, false);
  assert.equal(fs.existsSync(skipped.output.path), false);
});

function startSession(t, splitChunks) {
  const { execFileSync } = require('node:child_process');
  const { context } = fixture(t);
  const cli = require.resolve('../bin/rsdoctor');
  const output = (...args) => execFileSync(process.execPath, [cli, 'optimize', ...args], {
    cwd: context, encoding: 'utf8', timeout: 45000,
  });
  const run = (...args) => JSON.parse(output(...args));
  fs.writeFileSync(path.join(context, 'package.json'), '{}');
  fs.writeFileSync(path.join(context, 'build.cjs'), `
    const {rspack, RspackOptionsApply} = require(${JSON.stringify(core)});
    const original = RspackOptionsApply.prototype.process;
    const plugin = require(${JSON.stringify(require.resolve('../lib/rsdoctor/probe.cjs'))});
    if (RspackOptionsApply.prototype.process !== original) throw Error('Unexpected prototype patch');
    rspack({
      mode: 'production', entry: './index.js', devtool: false, plugins: [plugin],
      optimization: { splitChunks: ${splitChunks} },
    }, (error, stats) => {
      if (error) throw error;
      if (stats.hasErrors()) throw Error(stats.toString({ all: false, errors: true }));
    });
  `);
  const start = run('start', '--config-plugin', '--entry', 'main', '--groups', './a,./b',
    '--', process.execPath, 'build.cjs');
  const { session, emitted } = start;
  t.after(() => fs.rmSync(session, { recursive: true, force: true }));
  return { context, output, run, session, emitted };
}

test('start exposes measured files while fork is still available', { skip: !core }, (t) => {
  const { output, run, session, emitted } = startSession(t, "{ chunks: 'all', minSize: 30000 }");
  let files;
  try {
    assert.equal(fs.existsSync(path.join(session, 'base/exit.json')), false);
    files = outputSnapshot(emitted.outputPath);
    assert.equal(emitted.measurement.files, 3);
    assert.equal(emitted.measurement.raw, files.reduce((n, [, data]) => n + data.length, 0));
    assert.ok(emitted.measurement.gzip > 0 && emitted.measurement.br > 0);
    assert.ok(Object.values(emitted.graphError).every((value) => value === 0));
    const trial = run('fork', '--session', session, '--minSize', '1');
    assert.equal(trial.timingsMs.buildChunkGraph, 0);
    assert.equal(trial.reused, false);
    const search = ['search', '--session', session, '--sizes', '1,0,30000,1'];
    const lines = output(...search, '--format', 'text').trim().split('\n');
    assert.equal(lines.length, 5);
    assert.equal(lines[0], 'vs base pure=0');
    assert.equal(lines[1], 'minSize ΔsourceB ΔdupB Δchunks Δmodules roundTripMs id');
    assert.ok(lines[2].endsWith(' cached ' + trial.id));
    assert.match(lines[3], /^0 .* \d+ [a-f0-9]{20}$/);
    assert.equal(lines[4], '30000 0 0 0 0 cached base');
    const id = lines[3].split(' ').at(-1);
    const detail = run('show', '--session', session, '--id', id);
    assert.equal(detail.settings.minSize, 0);
    assert.ok(detail.graph && detail.timingsMs);
    assert.deepEqual(run(...search), run(...search, '--format', 'json'));
    const base = output('fork', '--session', session, '--format', 'text');
    assert.equal(base.trim().split('\n').at(-1), lines[4]);
    assert.deepEqual(outputSnapshot(emitted.outputPath), files);
  } finally {
    run('close', '--session', session);
  }
  assert.deepEqual(outputSnapshot(emitted.outputPath), files);
});

test('complete replacements work from a disabled baseline through search and verify', { skip: !core }, (t) => {
  const { context, output, run, session, emitted } = startSession(t, 'false');
  const write = (name, text) => fs.writeFileSync(path.join(context, name), text);
  const target = ['--session', session];
  try {
    write('shared.cjs', `
      const suffix = 'shared.js';
      module.exports = {
        chunks: (chunk) => !chunk.canBeInitial(),
        minSize: { javascript: 0 },
        cacheGroups: {
          default: false, defaultVendors: false,
          custom: {
            test: (mod) => mod.nameForCondition()?.endsWith(suffix) ?? false,
            name: (_module, _chunks, key) => 'trial-' + key,
            enforce: true, minChunks: 2
          }
        }
      };
    `);
    write('off.json', 'false');
    const search = ['search', ...target, '--splitChunks', 'shared.cjs', '--splitChunks', 'off.json'];
    const [shared, off] = run(...search);
    assert.ok(shared.delta.duplicateBytes < 0);
    assert.equal(shared.timingsMs.buildChunkGraph, 0);
    assert.equal(off.delta.duplicateBytes, 0);
    assert.equal(run('config', ...target, '--id', off.id).splitChunks, false);
    assert.equal(run('config', ...target).splitChunks, false);
    const text = output(...search, '--format', 'text');
    assert.match(text, /shared\.cjs" typed .*cached/);
    assert.match(text, /off\.json" off .*cached/);
    const config = run('config', ...target, '--id', shared.id).splitChunks;
    assert.deepEqual(config.minSize, { javascript: 0 });
    assert.equal(config.cacheGroups.custom.test.$type, 'Function');
    run('config', ...target, '--id', shared.id, '--out', 'copy.cjs');
    const copy = run('fork', ...target, '--splitChunks', 'copy.cjs');
    assert.deepEqual(copy.delta, shared.delta);
    write('defaults.json', '{}');
    const matrix = run('search', ...target, '--splitChunks', 'shared.cjs', '--splitChunks',
      'defaults.json', '--sizes', '0,30000');
    assert.equal(new Set(matrix.map((row) => row.id)).size, 4);
    assert.deepEqual(matrix.map(({ settings }) => [path.basename(settings.splitChunks.file), settings.minSize]),
      [['shared.cjs', 0], ['shared.cjs', 30000], ['defaults.json', 0], ['defaults.json', 30000]]);
    assert.ok(matrix[2].delta.duplicateBytes < 0);
    assert.equal(matrix[3].delta.duplicateBytes, 0);
    const defaults = run('config', ...target, '--id', matrix[2].id, '--out', 'defaults-copy.json');
    const again = run('fork', ...target, '--splitChunks', defaults.out);
    assert.deepEqual(again.delta, matrix[2].delta);
    const nested = run('fork', ...target, '--from', shared.id, '--minSize', '1', '--pure', 'init.js');
    assert.deepEqual(nested.settings.pure, ['init.js']);
    assert.equal(run('config', ...target, '--id', nested.id).splitChunks.minSize, 1);
    const next = run('fork', ...target, '--from', nested.id, '--splitChunks', 'off.json');
    assert.equal(next.settings.minSize, undefined);
    assert.deepEqual(next.settings.pure, ['init.js']);
    assert.equal(next.timingsMs.treeShaking, 0);
    assert.equal(next.timingsMs.buildChunkGraph, 0);
    write('off.json', '{}');
    assert.throws(() => run('verify', ...target, '--id', off.id), /file changed/);
    assert.notEqual(run('fork', ...target, '--splitChunks', 'off.json').id, off.id);
    write('bad.json', '{"chunks":"typo"}');
    assert.throws(() => run('fork', ...target, '--splitChunks', 'bad.json'), /Invalid splitChunks/);
    const baseFiles = fs.readdirSync(emitted.outputPath).map((name) => '/' + name);
    write('base.json', JSON.stringify(baseFiles));
    write('requests.json', JSON.stringify([...baseFiles, '/trial-custom.js']));
    const result = run('verify', ...target, '--id', shared.id, '--requests', 'requests.json',
      '--baseRequests', 'base.json');
    assert.deepEqual(result.before.missingFromPage, []);
    assert.deepEqual(result.after.missingFromPage, []);
    assert.ok(Object.values(result.graphError.after).every((n) => n === 0));
    assert.ok(fs.existsSync(path.join(result.dir, 'run/dist/trial-custom.js')));
    assert.equal(fs.existsSync(path.join(emitted.outputPath, 'trial-custom.js')), false);
  } finally {
    run('close', ...target);
  }
});
