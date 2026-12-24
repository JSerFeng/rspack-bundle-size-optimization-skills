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
