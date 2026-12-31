const path = require('node:path');
function formatTrials(rows, minSize) {
  const { from, settings } = rows[0];
  const parent = from !== 'base';
  const columns = ['minSize', 'ΔsourceB', 'ΔdupB', 'Δchunks', 'Δmodules'];
  const configs = !!settings.splitChunks;
  if (configs) columns.unshift('config');
  if (parent) columns.push('vsParentSourceB', 'vsParentDupB', 'vsParentChunks', 'vsParentModules');
  columns.push('roundTripMs', 'id');

  const lines = [
    'vs base pure=' + settings.pure.length + (parent ? ' parent=' + from : ''),
    columns.join(' '),
  ];
  const changes = (d) => [d.sourceBytes, d.duplicateBytes, d.chunks, d.modules]
    .map((n) => n > 0 ? '+' + n : n);
  for (const row of rows) {
    lines.push([
      ...(configs ? [JSON.stringify(path.basename(row.settings.splitChunks.file))] : []),
      row.settings.minSize ?? row.effectiveMinSize ?? minSize ?? 'default',
      ...changes(row.delta),
      ...(parent ? changes(row.vsParent) : []),
      row.reused ? 'cached' : Math.round(row.roundTripMs),
      row.id,
    ].join(' '));
  }
  return lines.join('\n');
}

module.exports = { formatTrials };
