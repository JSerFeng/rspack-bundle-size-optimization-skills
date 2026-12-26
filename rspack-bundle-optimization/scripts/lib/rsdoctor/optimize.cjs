const fs = require('node:fs'),
  path = require('node:path'),
  os = require('node:os');
const zlib = require('node:zlib');
const { spawn } = require('node:child_process');
const { setTimeout: sleep } = require('node:timers/promises');
const { parseArgs } = require('node:util');
const { digest, uniq, knownGroups, infer, project, score, assetPath } = require('./graph.cjs');
const { renderSplitChunks } = require('./split-config.cjs');
const { publish, wait } = require('./channel.cjs');
const read = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const write = (f, data) =>
  fs.writeFileSync(f, JSON.stringify(data, null, 2), { flag: 'wx', mode: 0o600 });
const print = (o) => console.log(JSON.stringify(o, null, 2));

function exportConfig(dir, candidate, opt) {
  const snapshot = path.join(dir, 'splitChunks.json');
  if (!fs.existsSync(snapshot))
    throw Error('No splitChunks snapshot. Start a new session with the updated skill.');
  const { compiler, splitChunks } = read(snapshot);
  // The candidate stores cumulative overrides, including an inherited minSize of zero.
  if (candidate.settings.minSize !== undefined) splitChunks.minSize = candidate.settings.minSize;
  const format = opt.format ?? (opt.out?.endsWith('.cjs') ? 'cjs' : 'json');
  if (!['json', 'cjs'].includes(format)) throw Error('Expected --format json or cjs');
  const id = candidate.id;
  const content = format === 'cjs'
    ? renderSplitChunks(splitChunks)
    : JSON.stringify({ id, compiler, splitChunks }, null, 2) + '\n';
  if (opt.out === undefined) return process.stdout.write(content);
  const out = path.resolve(opt.out);
  fs.writeFileSync(out, content, { flag: 'wx', mode: 0o600 });
  print({ id, compiler, format, out });
}
function buildCommand(root, command, needsPreload) {
  if (command.length) return command;
  const pkg = read(path.join(root, 'package.json'));
  if (!pkg.scripts?.build) throw Error('No build script. Supply an explicit command after --');
  if (
    needsPreload && /\bNODE_OPTIONS\s*=/.test(pkg.scripts.build) &&
    !/\$(?:NODE_OPTIONS|\{NODE_OPTIONS\})/.test(pkg.scripts.build)
  ) {
    throw Error(
      `package.json "build" script overwrites NODE_OPTIONS (${pkg.scripts.build}), which drops the trial hook. Pass the underlying build command after -- and put memory flags in NODE_OPTIONS.`,
    );
  }
  const pm =
    pkg.packageManager?.split('@')[0] ||
    ['pnpm', 'yarn'].find((name) =>
      fs.existsSync(path.join(root, name === 'pnpm' ? 'pnpm-lock.yaml' : 'yarn.lock')),
    ) ||
    'npm';
  if (!['pnpm', 'npm', 'yarn', 'bun'].includes(pm))
    throw Error('Unknown package manager. Supply the build command.');
  return [pm, 'run', 'build'];
}
function launch(job, dir, settings, replay) {
  fs.mkdirSync(dir, { mode: 0o700 });
  const file = path.join(dir, 'job.json');
  write(file, { ...job, dir, settings, replay });
  const log = fs.openSync(path.join(dir, 'build.log'), 'wx', 0o600);
  try {
    const child = spawn(process.execPath, [require.resolve('./channel.cjs'), file], {
      detached: true,
      stdio: ['ignore', log, log],
    });
    child.unref();
  } finally {
    fs.closeSync(log);
  }
}
async function finish(dir) {
  const end = await wait(dir, path.join(dir, 'exit.json'));
  if (end.status !== 0 || !fs.existsSync(path.join(dir, 'graph.json')))
    throw Error('Build failed. Inspect ' + path.join(dir, 'build.log'));
  return read(path.join(dir, 'graph.json'));
}
async function close(dir) {
  if (!fs.existsSync(path.join(dir, 'exit.json')) && !fs.existsSync(path.join(dir, 'request.json')))
    publish(path.join(dir, 'request.json'), { id: 'close' });
  return finish(dir);
}
function demand(graph, opt) {
  const names = opt.groupFile ? read(opt.groupFile) : opt.groups?.split(',')?.map((x) => x.trim());
  if (!Array.isArray(names)) throw Error('Supply known loaded groups via --groups or --groupFile');
  if (opt.db) {
    const { bundleGroups } = require('./bundle.cjs');
    return bundleGroups(graph, path.resolve(opt.db), names, opt.entry);
  }
  return knownGroups(graph, names, opt.entry);
}
function measurements(dir, files) {
  let raw = 0,
    gzip = 0,
    br = 0;
  const root = fs.realpathSync(path.join(dir, 'dist'));
  for (const f of uniq(files)) {
    const abs = fs.realpathSync(path.resolve(root, f));
    if (!abs.startsWith(root + path.sep)) throw Error('Asset outside output');
    const data = fs.readFileSync(abs);
    raw += data.length;
    gzip += zlib.gzipSync(data, { level: 6 }).length;
    br += zlib.brotliCompressSync(data, {
      params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 6 },
    }).length;
  }
  return { files: uniq(files).length, raw, gzip, br };
}
function compare(a, b) {
  return Object.fromEntries(
    Object.keys(a)
      .filter((k) => typeof a[k] === 'number')
      .map((k) => [k, b[k] - a[k]]),
  );
}
async function capture(job, dir, baseline, opt) {
  const input = baseline ? opt.baseRequests : opt.requests;
  if (input) {
    const data = read(input);
    const rows = Array.isArray(data) ? data : data.requests;
    if (!Array.isArray(rows)) throw Error('Expected a request array');
    return {
      source: 'requests',
      requests: rows.map((r) => {
        const [url, status] = Array.isArray(r) ? r : [r, 200];
        if (typeof url !== 'string') throw Error('Request URL must be a string');
        return [assetPath(url), status];
      }),
    };
  }
  const { record, tab } = require('./browser.cjs');
  if (!baseline && opt.cdp) return tab(job, opt.cdp, opt.url);
  return record(job, dir);
}
function number(x) {
  const n = Number(x);
  if (!Number.isSafeInteger(n) || n < 0 || n > 4294967295 || x === '')
    throw Error('Invalid minSize');
  return n;
}
function guardInputs(dir) {
  const graph = read(path.join(dir, 'base.json'));
  for (const [file, size, time] of graph.inputs) {
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    if (!stat || stat.size !== size || stat.mtimeMs !== time)
      throw Error('Build input changed. Start a new session: ' + file);
  }
  return graph;
}
function checkedSession(dir) {
  const stat = fs.statSync(dir);
  if ((process.getuid && stat.uid !== process.getuid()) || stat.mode & 0o022)
    throw Error('Use a private session directory');
  return dir;
}
function isAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}
async function acquireLock(session) {
  const lock = path.join(session, 'busy');
  const ownerFile = path.join(lock, 'owner.json');
  const deadline = Date.now() + 120000;
  while (true) {
    try {
      fs.mkdirSync(lock, { mode: 0o700 });
      fs.writeFileSync(ownerFile, JSON.stringify({ pid: process.pid, time: Date.now() }), {
        mode: 0o600,
      });
      return () => {
        try {
          fs.rmSync(lock, { recursive: true, force: true });
        } catch {}
      };
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try {
        const stat = fs.statSync(lock);
        if (fs.existsSync(ownerFile)) {
          const owner = read(ownerFile);
          if (!isAlive(owner.pid)) {
            fs.rmSync(lock, { recursive: true, force: true });
            continue;
          }
        } else if (Date.now() - stat.mtimeMs > 5000) {
          fs.rmSync(lock, { recursive: true, force: true });
          continue;
        }
      } catch {}
      if (Date.now() >= deadline)
        throw Error('Timed out waiting for concurrent session operation to finish');
      await sleep(50);
    }
  }
}
function assess(graph, scenario) {
  const { selected, missing, collisions } = project(graph, scenario);
  if (missing.length || collisions.length)
    throw Error('Unscorable group mapping ' + JSON.stringify({ missing, collisions }));
  const { files, ...metrics } = score(graph, selected);
  return { chunks: uniq(selected.flatMap((g) => g.chunks)).length, ...metrics };
}
module.exports = async function optimize(argv) {
  const end = argv.indexOf('--');
  const command = end < 0 ? [] : argv.slice(end + 1);
  const args = end < 0 ? argv : argv.slice(0, end);
  const {
    values: opt,
    positionals: [action, ...extra],
  } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      ...Object.fromEntries(
        'session from id groups groupFile entry route ready compiler core minSize sizes db requests baseRequests cdp url format out'
          .split(' ')
          .map((k) => [k, { type: 'string' }]),
      ),
      help: { type: 'boolean', short: 'h' },
      'config-plugin': { type: 'boolean' },
      pure: { type: 'string', multiple: true },
      pureModule: { type: 'string', multiple: true },
    },
  });
  if (opt.help || !action) {
    console.log([
      'Usage: rsdoctor optimize <command> [options]',
      'Run in the project with a matching Rsdoctor optimization binding.',
      '',
      'start (--groups names | --groupFile file) [--db index.sqlite] [--entry name] [--ready selector] [--core path] [--compiler name] [--config-plugin] [-- build command]',
      'search --session dir --sizes 10000,30000 [--from id]',
      'fork --session dir [--from id] [--minSize bytes] [--pure path | --db index.sqlite --pureModule id]',
      'show --session dir [--id id]',
      'config --session dir [--id id] [--format json|cjs] [--out file] (default: base)',
      'replay --session dir --id id (--groups names | --groupFile file) [--db index.sqlite]',
      'verify --session dir --id id [--baseRequests file --requests file]',
      'close --session dir',
      'See references/rsdoctor.md for prerequisites and measurement boundaries.',
    ].join('\n'));
    return;
  }
  if (extra.length) throw Error('Unexpected argument: ' + extra[0]);
  if (opt['config-plugin'] && action !== 'start') throw Error('--config-plugin requires start');
  if (command.length && action !== 'start') throw Error('Only start accepts a build command after --');
  if (!['start', 'show', 'config', 'replay', 'fork', 'search', 'close', 'verify'].includes(action))
    throw Error('Expected start, show, config, replay, fork, search, close or verify');
  if (action !== 'config' && (opt.out !== undefined || opt.format !== undefined))
    throw Error('--out and --format require config');
  if (action !== 'verify' && (opt.requests || opt.cdp || opt.url || opt.baseRequests))
    throw Error('Page capture is only available during verify');
  if (opt.pureModule && (!opt.db || !['search', 'fork'].includes(action)))
    throw Error('--pureModule needs a fork or search with --db');
  if (action === 'start' && !opt.groups && !opt.groupFile)
    throw Error('Known --groups or --groupFile required before starting');
  if (action !== 'start' && !opt.session) throw Error('Missing --session');
  const session =
    action === 'start'
      ? fs.mkdtempSync(path.join(os.tmpdir(), 'rspack-page-'))
      : checkedSession(path.resolve(opt.session));
  const meta = path.join(session, 'session.json');
  const root = process.cwd();
  const dir = path.join(session, 'base');
  if (action === 'start') {
    const job = {
      project: root,
      cmd: buildCommand(root, command, !opt['config-plugin'] || !!opt.core),
      configPlugin: !!opt['config-plugin'],
      core: opt.core,
      compiler: opt.compiler,
      route: opt.route || '/',
      ready: opt.ready,
    };
    const settings = { pure: [] };
    const start = Date.now();
    launch(job, dir, settings, true);
    const graph = await wait(dir, path.join(dir, 'base.json'));
    try {
      const scenario = demand(graph, opt);
      const emitted = read(path.join(dir, 'graph.json'));
      const baseline = assess(graph, scenario);
      const actual = assess(emitted, scenario);
      const files = project(emitted, scenario).files;
      const result = {
        id: 'base',
        settings,
        startupMs: Date.now() - start,
        timingsMs: graph.timingsMs,
        graph: baseline,
        emitted: {
          outputPath: path.join(dir, 'dist'),
          measurement: measurements(dir, files),
          graphError: compare(baseline, actual),
        },
      };
      write(path.join(dir, 'base.result.json'), result);
      write(meta, { job, scenario });
      return print({
        session,
        command: job.cmd,
        source: opt.db ? 'bundle-index' : 'known-groups',
        inputBuild: scenario.inputBuild,
        groups: scenario.required.length,
        minSize: graph.minSize,
        ...result,
      });
    } catch (error) {
      publish(path.join(dir, 'request.json'), { id: 'close' });
      throw error;
    }
  }
  const { job, scenario } = read(meta);
  if (fs.realpathSync(job.project) !== fs.realpathSync(root))
    throw Error('Run in the original project directory');
  function lookup(id) {
    if (!/^(base|[0-9a-f]{20})$/.test(id)) throw Error('Invalid candidate');
    return read(path.join(dir, id + '.result.json'));
  }
  if (action === 'config') return exportConfig(dir, lookup(opt.id ?? opt.from ?? 'base'), opt);
  const baseline = lookup('base');
  const parent = lookup(opt.from || 'base');
  if (action === 'show') return print(lookup(opt.id || parent.id));
  const { indexBuild, pureFiles } = require('./bundle.cjs');
  const releaseLock = await acquireLock(session);
  try {
    if (action === 'close') {
      await close(dir);
      return print({ closed: true, bundle: indexBuild(dir) });
    }
    const graph = guardInputs(dir);
    if (action === 'replay') {
      const candidate = lookup(opt.id || parent.id);
      const other = demand(graph, opt);
      const first = assess(graph, other);
      const next = assess(read(path.join(dir, candidate.id + '.json')), other);
      return print({ id: candidate.id, reused: true, graph: next, delta: compare(first, next) });
    }
    if (action === 'verify') {
      const candidate = lookup(opt.id || parent.id);
      if (candidate.id === 'base') throw Error('Select a finalist with --id');
      if (Boolean(opt.baseRequests) !== Boolean(opt.requests || opt.cdp))
        throw Error('Supply both baseline and finalist captures or use local previews');
      const base = await close(dir);
      const run = fs.mkdtempSync(path.join(session, 'verify-'));
      const output = path.join(run, 'run');
      const start = Date.now();
      launch(job, output, candidate.settings, false);
      const finalGraph = await finish(output);
      const buildMs = Date.now() - start;
      const bundle = { before: indexBuild(dir), after: indexBuild(output) };
      const graphError = {
        before: compare(baseline.graph, assess(base, scenario)),
        after: compare(candidate.graph, assess(finalGraph, scenario)),
      };
      guardInputs(dir);
      async function measure(g, folder, first) {
        const trace = await capture(job, folder, first, opt);
        write(path.join(run, first ? 'baseline.json' : 'record.json'), trace);
        const observed = infer(g, trace.requests, scenario.entry);
        const predicted = project(g, scenario);
        const expected = new Set(predicted.files),
          actual = new Set(observed.files);
        const { requests, ...info } = trace;
        return {
          ...info,
          unmatched: observed.unknown,
          unexplained: observed.unexplained,
          missingGroups: predicted.missing,
          collisions: predicted.collisions,
          missingFromPage: [...expected].filter((f) => !actual.has(f)),
          extraOnPage: [...actual].filter((f) => !expected.has(f)),
          measurement: measurements(folder, observed.files),
        };
      }
      const before = await measure(base, dir, true);
      const after = await measure(finalGraph, output, false);
      const report = {
        id: candidate.id,
        dir: run,
        buildMs,
        bundle,
        graphError,
        before,
        after,
        delta: compare(before.measurement, after.measurement),
      };
      write(path.join(run, 'report.json'), report);
      return print(report);
    }
    const requestedFiles = opt.pureModule
      ? pureFiles(graph, path.resolve(opt.db), opt.pureModule)
      : [];
    const knownFiles = new Set(graph.modules.map((m) => m.file));
    async function fork(minSize) {
      const pure = uniq([...parent.settings.pure, ...(opt.pure || []), ...requestedFiles]).sort();
      for (const file of pure) {
        if (path.isAbsolute(file) || !knownFiles.has(file) || !/\.[cm]?[jt]sx?$/.test(file))
          throw Error('Expected an exact JS/TS module path from the baseline graph');
      }
      const settings = { ...parent.settings, pure };
      if (minSize !== undefined) settings.minSize = number(minSize);
      if (settings.minSize === graph.minSize) delete settings.minSize;
      if (settings.minSize !== undefined && !graph.canSplit)
        throw Error('Numeric minSize and untyped size overrides required');
      if (pure.length && !graph.canShake) throw Error('Side effects optimization disabled');
      const id =
        !pure.length && settings.minSize === undefined ? 'base' : digest(settings).slice(0, 20);
      const file = path.join(dir, id + '.result.json');
      const response = path.join(dir, id + '.json');
      const reused = fs.existsSync(response);
      if (!fs.existsSync(file)) {
        const start = performance.now();
        if (!reused) {
          if (fs.existsSync(path.join(dir, 'exit.json')))
            throw Error('Closed session. Start again for new trials.');
          publish(path.join(dir, 'request.json'), { id, settings });
        }
        const trial = await wait(dir, response);
        const metrics = assess(trial, scenario);
        write(file, {
          id,
          from: parent.id,
          settings,
          timingsMs: trial.timingsMs,
          roundTripMs: performance.now() - start,
          graph: metrics,
          delta: compare(baseline.graph, metrics),
        });
      }
      const result = lookup(id);
      return { ...result, from: parent.id, reused, vsParent: compare(parent.graph, result.graph) };
    }
    if (action === 'fork') return print(await fork(opt.minSize));
    const min = parent.settings.minSize ?? graph.minSize;
    if (!opt.sizes && typeof min !== 'number') throw Error('Expected numeric minSize');
    const results = [];
    for (const size of uniq(
      opt.sizes ? opt.sizes.split(',').map(number) : [Math.round(min * 0.5), Math.round(min * 2)],
    )) {
      // Keep the batch small. Full attribution is available with show --id.
      const { graph: metrics, ...row } = await fork(size);
      results.push({ ...row, delta: compare(baseline.graph, metrics) });
    }
    guardInputs(dir);
    print(results);
  } finally {
    releaseLock();
  }
};
