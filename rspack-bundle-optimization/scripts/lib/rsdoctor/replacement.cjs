const fs = require('node:fs');
const { types } = require('node:util');
const { digest } = require('./graph.cjs');

// Pass a reference, never stringified JS functions, through the session channel.
function reference(file) {
  file = fs.realpathSync(file);
  if (!/\.(cjs|json)$/.test(file)) throw Error('Expected a .cjs or .json splitChunks file');
  return { file, hash: digest(fs.readFileSync(file, 'utf8')) };
}

function checkReference(ref) {
  if (ref && reference(ref.file).hash !== ref.hash)
    throw Error('The splitChunks file changed. Submit a new candidate: ' + ref.file);
}

// Restore an exported JSON snapshot. Function source is for display only.
function revive(value, original) {
  if (!value || typeof value !== 'object') return value;
  switch (value.$type) {
    case 'RegExp': return new RegExp(value.source, value.flags);
    case 'Number': return Number(value.value);
    case 'Undefined': return undefined;
    case 'Function':
      if (typeof original !== 'function' || Function.prototype.toString.call(original) !== value.source)
        throw Error('Cannot restore this callback from JSON. Supply the original .cjs file.');
      return original;
  }
  if (Array.isArray(value)) return value.map((v, i) => revive(v, original?.[i]));
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, revive(v, original?.[k])]));
}

// Give factories a private copy of the host options. Keep closures callable.
function clone(value) {
  if (types.isRegExp(value)) return new RegExp(value.source, value.flags);
  if (Array.isArray(value)) return value.map(clone);
  if (value && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, clone(v)]));
  return value;
}

function replacement(compiler, settings) {
  const ref = settings.splitChunks;
  checkReference(ref);
  const { context, mode, optimization } = compiler.options;
  const original = optimization.splitChunks;
  let value;
  if (ref.file.endsWith('.json')) {
    const input = JSON.parse(fs.readFileSync(ref.file, 'utf8'));
    value = revive(input && Object.hasOwn(input, 'splitChunks') ? input.splitChunks : input, original);
  } else {
    // Load in the compiler process so tests, names and filters retain their closures.
    delete require.cache[ref.file];
    const provided = require(ref.file);
    value = typeof provided === 'function' ? provided(clone(original)) : provided;
  }
  if (value === false) {
    if (settings.minSize !== undefined) throw Error('Cannot set minSize when splitChunks is false');
    return false;
  }
  if (Object.prototype.toString.call(value) !== '[object Object]' || typeof value.then === 'function')
    throw Error('Expected a splitChunks object or false');
  if ('optimization' in value || 'splitChunks' in value)
    throw Error('Supply the splitChunks option itself, not a Rspack configuration');
  for (const group of [value, value.fallbackCacheGroup, ...Object.values(value.cacheGroups ?? {})]) {
    if (typeof group?.chunks === 'string' && !['initial', 'async', 'all'].includes(group.chunks))
      throw Error('Invalid splitChunks chunk selector: ' + group.chunks);
  }
  if (settings.minSize !== undefined) value = { ...value, minSize: settings.minSize };
  // Both paths run after the normal compiler defaults. Resolve the replacement
  // independently so omitted keys cannot inherit any application cache groups.
  const { config } = compiler.webpack;
  const normalized = config.getNormalizedRspackOptions({
    context, mode, target: 'web', optimization: { usedExports: optimization.usedExports, splitChunks: value },
  });
  config.applyRspackOptionsDefaults(normalized);
  return normalized.optimization.splitChunks;
}

module.exports = { reference, checkReference, replacement };
