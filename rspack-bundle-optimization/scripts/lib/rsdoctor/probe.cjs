// Loaded only inside the chosen build process. No runtime code is emitted.
const fs = require('node:fs');
const Module = require('node:module');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { web, uniq } = require('./graph.cjs');
const { publish, next } = require('./channel.cjs');
const { applyTrials } = require('./trials.cjs');
const { replacement } = require('./replacement.cjs');
const { snapshotSplitChunks } = require('./split-config.cjs');
const plugin = 'RspackPageExperiment';

function isolateCompilerOptions(options, newOutputPath) {
  const oldOutputPath = options.output?.path ? path.resolve(options.output.path) : process.cwd();
  options.output.path = newOutputPath;
  // Isolate persistent cache and incremental passes so trial sessions neither
  // corrupt workspace caches nor fail non-incremental Rsdoctor trial checks.
  options.incremental = false;
  if (options.cache && typeof options.cache === 'object') options.cache = false;
  if (options.experiments) {
    if (options.experiments.incremental) options.experiments.incremental = false;
    if (options.experiments.cache && typeof options.experiments.cache === 'object') {
      options.experiments.cache = false;
    }
  }
  for (const p of options.plugins || []) {
    const name = p?.constructor?.name;
    if (name === 'RegionWebpackPlugin' && p.options && typeof p.options === 'object') {
      const oldBase = path.resolve(p.options.dest || oldOutputPath);
      const oldGetFiles = p.options.getOutputFiles;
      const regionRoot = path.join(newOutputPath, '__region__');
      p.options = {
        ...p.options,
        dest: newOutputPath,
        output: (region) => path.join(regionRoot, String(region)),
        ...(typeof oldGetFiles === 'function'
          ? {
              getOutputFiles(stats) {
                const files = oldGetFiles.call(this, stats);
                return Array.isArray(files)
                  ? files.map((f) => path.relative(newOutputPath, path.resolve(oldBase, f)))
                  : files;
              },
            }
          : {}),
      };
    } else if (name === 'BundleStatsPlugin' && p.options && typeof p.options === 'object') {
      const statsRoot = path.join(newOutputPath, '__stats__');
      p.options = {
        ...p.options,
        ...(p.options.outputFile
          ? { outputFile: path.join(statsRoot, path.basename(p.options.outputFile)) }
          : {}),
        ...(p.options.finalOutputFile
          ? { finalOutputFile: path.join(statsRoot, path.basename(p.options.finalOutputFile)) }
          : {}),
      };
    }
  }
}

function capture(compiler, options, job) {
  const { minSize, pure } = job.settings;
  const matched = new Set();
  if (options.mode !== 'production') throw Error('Only production builds are comparable');
  if (job.settings.splitChunks) {
    options.optimization.splitChunks = replacement(compiler, job.settings);
  } else if (minSize != null) {
    if (!options.optimization.splitChunks) throw Error('splitChunks is disabled');
    options.optimization.splitChunks.minSize = minSize;
  }
  if (pure.length) {
    if (!options.optimization.sideEffects) throw Error('Side effects optimization is disabled');
    const paths = new Set(pure.map((f) => path.resolve(options.context, f)));
    options.module.rules.push({
      test: (r) => {
        if (!paths.has(r)) return false;
        matched.add(r);
        return true;
      },
      sideEffects: false,
    });
  }
  const output = path.join(job.dir, 'dist');
  isolateCompilerOptions(options, output);
  if (options.plugins?.some((p) => p?.constructor?.name === 'BundleEvidencePlugin'))
    throw Error('Disable the existing BundleEvidencePlugin for this build. The session installs it.');
  const { BundleEvidencePlugin } = require('../../capture-plugin.cjs');
  new BundleEvidencePlugin({ directory: path.join(job.dir, 'evidence') }).apply(compiler);
  const emittedGraphs = new WeakMap();
  const emitted = new WeakSet();
  const trials = new WeakMap();
  if (job.replay) {
    applyTrials(compiler, (compilation, timings) => trials.get(compilation)(timings));
  }
  compiler.hooks.thisCompilation.tap(plugin, (compilation) => {
    const cg = compilation.chunkGraph,
      mg = compilation.moduleGraph;
    // Snapshot splitChunks state before child compilers mutate parent optimization in place.
    const split = options.optimization.splitChunks;
    if (job.replay) {
      publish(path.join(job.dir, 'splitChunks.json'), {
        compiler: compiler.name ?? options.name ?? null,
        splitChunks: snapshotSplitChunks(split),
      });
    }
    const canSplit = !!split;
    const baseMinSize = typeof split?.minSize === 'number' ? split.minSize : null;
    const canShake = !!options.optimization.sideEffects;
    let request = job.replay ? { id: 'base', settings: job.settings } : null;
    const label = (m) => path.relative(options.context, m.nameForCondition() || m.identifier());
    function snapshot(identifiers = false) {
      const modules = [],
        moduleIds = new Map(),
        chunkIds = new Map(),
        chunks = [];
      const runtime = uniq([...compilation.chunks].flatMap((c) => [...c.runtime]));
      for (const chunk of compilation.chunks) {
        chunkIds.set(chunk, chunks.length);
        const members = [];
        for (const m of cg.getChunkModulesIterable(chunk)) {
          const id = m.identifier();
          if (!moduleIds.has(id)) {
            const file = label(m);
            const data = { file, size: m.size() };
            if (identifiers) data.identifier = id;
            if (m.type.startsWith('javascript') && /\.[cm]?[jt]sx?$/.test(file)) {
              const usage = mg.getUsedExports(m, runtime);
              if (Array.isArray(usage) && !usage.length && mg.getProvidedExports(m)?.length) {
                data.noNamedUse = true;
                data.importers = uniq(
                  mg
                    .getIncomingConnections(m)
                    .map((c) => c.originModule)
                    .filter(Boolean)
                    .map(label),
                ).slice(0, 4);
              }
            }
            moduleIds.set(id, modules.length);
            modules.push(data);
          }
          members.push(moduleIds.get(id));
        }
        chunks.push(members);
      }
      return { chunks, modules, chunkIds };
    }
    function collect({ chunks, modules, chunkIds }, emitted) {
      const groups = compilation.chunkGroups.map((g) => ({
        name: g.name ?? null,
        initial: g.isInitial(),
        origins: g.origins.map((o) => [
          o.module ? label(o.module) : null,
          o.request ?? null,
          o.loc ?? null,
        ]),
        chunks: g.chunks.map((c) => {
          if (!chunkIds.has(c)) throw Error('Chunk set changed after optimizeTree');
          return chunkIds.get(c);
        }),
        files: emitted ? uniq(g.getFiles().filter((f) => web(f) && compilation.getAsset(f))) : [],
      }));
      const inputs = [];
      if (emitted || request?.id === 'base')
        for (const file of compilation.fileDependencies) {
          if (
            !path.isAbsolute(file) ||
            file.includes(path.sep + 'node_modules' + path.sep) ||
            file.startsWith(output + path.sep)
          )
            continue;
          const stat = fs.statSync(file, { throwIfNoEntry: false });
          if (stat?.isFile()) inputs.push([file, stat.size, stat.mtimeMs]);
        }
      return {
        context: fs.realpathSync(options.context),
        compiler: compiler.name ?? options.name ?? null,
        canSplit,
        canShake,
        inputs,
        groups,
        chunks,
        modules,
        minSize: baseMinSize,
      };
    }
    let final;
    let replacementOptions;
    trials.set(compilation, async (timings) => {
      if (compilation.errors.length)
        throw Error('Failed graph trial: ' + compilation.errors[0].message);
      const start = performance.now();
      if (!emitted.has(compilation)) throw Error('Rsdoctor trial ran before baseline emit');
      const graph = collect(snapshot(request.id === 'base'), false);
      graph.timingsMs = { ...timings, extract: performance.now() - start };
      if (request.settings.splitChunks) {
        graph.canSplit = !!replacementOptions;
        graph.minSize = typeof replacementOptions?.minSize === 'number' ? replacementOptions.minSize : null;
        publish(path.join(job.dir, request.id + '.splitChunks.json'), {
          compiler: graph.compiler, splitChunks: snapshotSplitChunks(replacementOptions),
        });
        replacementOptions = undefined;
      } else if (request.settings.minSize !== undefined) {
        graph.minSize = request.settings.minSize;
      }
      publish(path.join(job.dir, request.id + '.json'), graph);
      while ((request = await next(job.dir))) {
        const { settings } = request;
        const pure = settings.pure.map((file) => path.resolve(options.context, file));
        if (!settings.splitChunks) return { minSize: settings.minSize, pure };
        try {
          replacementOptions = replacement(compiler, settings);
          return { splitChunks: replacementOptions, pure };
        } catch (err) {
          // A bad input file should not terminate the other experiments.
          publish(path.join(job.dir, request.id + '.json'), { trialError: String(err) });
        }
      }
    });
    compilation.hooks.optimizeTree.tap(plugin, () => {
      final = snapshot();
    });
    // Keep the pre-concatenation module membership. Resolve asset names from
    // the emitted host graph before Rust enters the temporary trial scope.
    emittedGraphs.set(compilation, () => {
      const graph = collect(final, true);
      final = undefined;
      return graph;
    });
  });
  compiler.hooks.afterEmit.tap(plugin, (compilation) => {
    if (compilation.errors.length) return;
    const graph = emittedGraphs.get(compilation)();
    emittedGraphs.delete(compilation);
    publish(path.join(job.dir, 'graph.json'), graph);
    emitted.add(compilation);
  });
  compiler.hooks.done.tap(plugin, (stats) => {
    if (stats.hasErrors()) return;
    for (const file of pure) {
      if (!matched.has(path.resolve(options.context, file)))
        throw Error('Pure override did not match a module: ' + file);
    }
    if (!emitted.has(stats.compilation)) throw Error('No assets were emitted');
  });
}

function resolveProjectCore(project, coreSpec) {
  const rootReq = Module.createRequire(path.join(project, 'package.json'));
  if (coreSpec && coreSpec !== '@rspack/core') {
    const entry = rootReq.resolve(coreSpec);
    let dir = path.dirname(entry);
    let pkg = null;
    for (let i = 0; i < 4; i++) {
      const candidate = path.join(dir, 'package.json');
      if (fs.existsSync(candidate)) {
        try {
          if (JSON.parse(fs.readFileSync(candidate, 'utf8')).name === '@rspack/core') {
            pkg = candidate;
            break;
          }
        } catch {}
      }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    const origResolve = Module._resolveFilename;
    Module._resolveFilename = function (request, parent, isMain, options) {
      if (request === '@rspack/core') return entry;
      if (pkg && request === '@rspack/core/package.json') return pkg;
      return origResolve.call(this, request, parent, isMain, options);
    };
    if (typeof Module.register === 'function') {
      Module.register(pathToFileURL(path.join(__dirname, 'core-loader.mjs')).href, {
        parentURL: pathToFileURL(__filename).href,
        data: {
          coreUrl: pathToFileURL(entry).href,
          pkgUrl: pkg ? pathToFileURL(pkg).href : null,
        },
      });
    }
    return rootReq(entry);
  }
  try {
    return rootReq('@rspack/core');
  } catch (err) {
    for (const host of ['@rsbuild/core', '@edenx/app-tools', '@modern-js/app-tools', '@rspack/cli']) {
      try {
        const hostPkg = rootReq.resolve(host + '/package.json');
        const hostReq = Module.createRequire(hostPkg);
        try {
          return hostReq('@rspack/core');
        } catch {
          const rsbuildPkg = hostReq.resolve('@rsbuild/core/package.json');
          return Module.createRequire(rsbuildPkg)('@rspack/core');
        }
      } catch {}
    }
    throw err;
  }
}

function configure(compiler, options, job) {
  if (job.compiler == null || job.compiler === options.name) {
    capture(compiler, options, job);
  } else {
    isolateCompilerOptions(options, fs.mkdtempSync(path.join(job.dir, 'other-')));
  }
}

// An agent can register this function in a temporary configuration and use
// --config-plugin. This path needs no compiler interception or global patch.
module.exports = function pageExperiment(compiler) {
  if (!process.env.RSPACK_PAGE_JOB) return;
  const job = JSON.parse(fs.readFileSync(process.env.RSPACK_PAGE_JOB, 'utf8'));
  if (!job.configPlugin) return;
  compiler.hooks.afterEnvironment.tap(plugin, () => configure(compiler, compiler.options, job));
};

function attach() {
  const job = JSON.parse(fs.readFileSync(process.env.RSPACK_PAGE_JOB, 'utf8'));
  if (job.configPlugin && !job.core) return;
  const core = resolveProjectCore(job.project, job.core);
  if (job.configPlugin) return;
  const proto = core.RspackOptionsApply.prototype;
  const original = proto.process;
  proto.process = function (options, compiler) {
    configure(compiler, options, job);
    return original.call(this, options, compiler);
  };
}
if (process.env.RSPACK_PAGE_JOB && require('node:worker_threads').isMainThread) attach();
