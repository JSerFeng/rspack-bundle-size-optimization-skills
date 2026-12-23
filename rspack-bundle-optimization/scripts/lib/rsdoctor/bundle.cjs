const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { key, knownGroups } = require('./graph.cjs');

const { openIndex } = require('../common.cjs');

function withIndex(graph, file, read) {
  const { db, meta } = openIndex(file);
  try {
    if (
      fs.realpathSync(meta.context) !== graph.context ||
      (meta.compiler ?? null) !== graph.compiler
    )
      throw Error('Bundle index context or compiler differs from the current build');
    return read(db, meta);
  } finally {
    db.close();
  }
}

// A module ID is an explicit experiment request from the agent. Require a
// unique resource in both graphs because a real sideEffects rule targets paths.
function pureFiles(graph, file, ids) {
  return withIndex(graph, file, (db) => {
    const lookup = db.prepare('SELECT identifier,resource FROM modules WHERE id=?');
    const count = db.prepare('SELECT count(*) AS n FROM modules WHERE resource=?');
    return ids.map((id) => {
      const row = lookup.get(id);
      if (!row?.resource || count.get(row.resource).n !== 1)
        throw Error('Missing or ambiguous bundle module ' + id);
      const name = path.relative(graph.context, row.resource);
      const hits = graph.modules.filter((m) => m.file === name);
      if (hits.length !== 1 || hits[0].identifier !== row.identifier)
        throw Error('Module does not uniquely match this compilation: ' + id);
      return name;
    });
  });
}

// IDs from another build are local to its index. Translate through the name
// and the full set of import origins, never through numeric chunk IDs.
function bundleGroups(graph, file, names, entry) {
  return withIndex(graph, file, (db, meta) => {
    const byId = db.prepare('SELECT name,origins FROM chunk_groups WHERE id=?');
    const byName = db.prepare('SELECT name,origins FROM chunk_groups WHERE name=?');
    const module = db.prepare('SELECT resource,identifier FROM modules WHERE id=?');
    const keys = names.map((name) => {
      const row = byId.get(name);
      const matches = row ? [row] : byName.all(name);
      if (matches.length !== 1) throw Error('Missing or ambiguous bundle group ' + name);
      const group = matches[0];
      const origins = JSON.parse(group.origins).map((o) => {
        const m = o.moduleId == null ? null : module.get(o.moduleId);
        if (o.moduleId != null && !m) throw Error('Unknown origin in group ' + name);
        return [
          m ? path.relative(graph.context, m.resource || m.identifier) : null,
          o.request ?? null,
          o.location ?? null,
        ];
      });
      const possible = new Set(
        [false, true].map((initial) => key({ initial, name: group.name, origins })),
      );
      const hits = graph.groups.filter((g) => possible.has(key(g)));
      if (hits.length !== 1)
        throw Error('Bundle group ' + name + ' matched ' + hits.length + ' current groups');
      return key(hits[0]);
    });
    return { ...knownGroups(graph, keys, entry), inputBuild: meta.buildId };
  });
}

function indexBuild(dir) {
  const evidence = path.join(dir, 'evidence');
  const pointer = JSON.parse(fs.readFileSync(path.join(evidence, 'latest.json'), 'utf8'));
  const build = path.join(evidence, path.basename(pointer.file));
  const index = path.join(evidence, 'index.sqlite');
  if (!fs.existsSync(index))
    execFileSync(
      process.execPath,
      [
        path.resolve(__dirname, '../../query.cjs'),
        'index',
        '--build',
        build,
        '--out',
        index,
        '--format',
        'json',
      ],
      { stdio: ['ignore', 'ignore', 'inherit'] },
    );
  const { db, meta } = openIndex(index);
  try {
    if (meta.buildId !== pointer.buildHash) throw Error('Unexpected bundle index build');
    return {
      build,
      index,
      buildId: meta.buildId,
      exportUsageGraph: meta.graphAvailable,
      coverage: meta.coverageAvailable,
    };
  } finally {
    db.close();
  }
}
module.exports = { bundleGroups, indexBuild, pureFiles };
