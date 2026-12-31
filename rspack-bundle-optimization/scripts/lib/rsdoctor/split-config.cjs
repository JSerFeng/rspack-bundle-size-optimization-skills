const { types } = require('node:util');

// JSON.stringify silently drops functions and turns RegExp into {} and Infinity into null.
// Keep the compiler's JS options, including disabled groups, before native normalization.
function snapshotSplitChunks(value) {
  if (types.isRegExp(value))
    return { $type: 'RegExp', source: value.source, flags: value.flags };
  if (typeof value === 'function')
    return { $type: 'Function', name: value.name, source: Function.prototype.toString.call(value) };
  if (typeof value === 'number' && !Number.isFinite(value))
    return { $type: 'Number', value: String(value) };
  if (value === undefined) return { $type: 'Undefined' };
  if (Array.isArray(value)) return value.map(snapshotSplitChunks);
  if (value && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, snapshotSplitChunks(v)]));
  return value;
}

// Use the original callback by path. Even valid function source cannot recreate a closure.
function renderSplitChunks(splitChunks, source) {
  const quote = JSON.stringify;
  let callbacks = false;
  function render(value, keys) {
    if (!value || typeof value !== 'object') return quote(value);
    switch (value.$type) {
      case 'RegExp':
        return `new RegExp(${quote(value.source)}, ${quote(value.flags)})`;
      case 'Number':
        return String(Number(value.value));
      case 'Undefined':
        return 'undefined';
      case 'Function':
        callbacks = true;
        return `callback(${quote(keys)})`;
    }
    if (Array.isArray(value))
      return '[' + value.map((v, i) => render(v, [...keys, i])).join(', ') + ']';
    const indent = '  '.repeat(keys.length + 1);
    const fields = Object.entries(value).map(([key, entry]) => {
      const name = key === '__proto__' ? '["__proto__"]' : quote(key);
      return `${indent}  ${name}: ${render(entry, [...keys, key])}`;
    });
    return fields.length ? `{\n${fields.join(',\n')}\n${indent}}` : '{}';
  }
  const body = render(splitChunks, []);
  const load = callbacks && source
    ? `  const input = require(${quote(source)});\n  original = typeof input === 'function' ? input(original) : input;\n`
    : '';
  const helper = callbacks
    ? `  function callback(keys) {
    const fn = keys.reduce((obj, key) => obj?.[key], original);
    if (typeof fn !== 'function') throw Error('Missing splitChunks callback ' + keys.join('.'));
    return fn;
  }
`
    : '';
  return `// Pass the original optimization.splitChunks to reuse callbacks and their closures.
module.exports = (original) => {
${load}${helper}  return ${body};
};
`;
}

module.exports = { snapshotSplitChunks, renderSplitChunks };
