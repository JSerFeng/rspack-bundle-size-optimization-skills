const { createHash } = require('node:crypto');
const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const uniq = (values) => [...new Set(values)];
const web = (f) => /\.(?:[cm]?js|css)$/i.test(f);
function assetPath(url) {
  const p = new URL(url, 'https://local.invalid/').pathname;
  try {
    return decodeURI(p).replace(/^\/+/, '');
  } catch {
    return p.replace(/^\/+/, '');
  }
}
function key(g) {
  return digest([g.initial, g.name ?? null, g.origins.map((o) => JSON.stringify(o)).sort()]);
}
function union(groups) {
  return uniq(groups.flatMap((g) => g.files));
}
function index(groups) {
  const bins = new Map();
  for (const g of groups) {
    const k = key(g);
    if (!bins.has(k)) bins.set(k, []);
    bins.get(k).push(g);
  }
  return bins;
}
function match(requests, assets) {
  const names = new Set(assets);
  const files = new Set(),
    unknown = [];
  for (const row of requests) {
    const [url, status] = typeof row === 'string' ? [row, 200] : row;
    if (!((status >= 200 && status < 300) || status === 304)) continue;
    const path = assetPath(url);
    // Prefer the longest matching output path. Never fall back to a basename for a nested asset.
    const parts = path.split('/');
    const candidates = parts.map((_, i) => parts.slice(i).join('/')).filter((p) => names.has(p));
    if (candidates.length) files.add(candidates[0]);
    else if (web(path)) unknown.push(path);
  }
  return { files, unknown: uniq(unknown) };
}
function infer(graph, requests, entry) {
  const { files, unknown } = match(requests, union(graph.groups));
  const fits = (g) => g.files.length && g.files.every((f) => files.has(f));
  const entries = graph.groups.filter((g) => g.initial && (entry ? g.name === entry : fits(g)));
  if (entries.length !== 1 || !fits(entries[0]))
    throw Error('Expected one fully matched entry. Check build identity, entry, and page capture.');
  const possible = graph.groups.filter((g) => !g.initial && fits(g));
  const counts = new Map();
  for (const f of union([entries[0]])) counts.set(f, 1);
  for (const g of possible)
    for (const f of new Set(g.files)) counts.set(f, (counts.get(f) || 0) + 1);
  const certain = [entries[0]],
    ambiguous = [];
  for (const g of possible)
    (g.files.some((f) => counts.get(f) === 1) ? certain : ambiguous).push(g);
  const empty = graph.groups.filter((g) => !g.initial && !g.files.length);
  // Each observed file needs at least one explanation. Retain alternatives instead
  // of guessing which import fired when several groups share the same file.
  const alternatives = new Map();
  const mandatoryFiles = new Set(union(certain));
  for (const g of ambiguous) {
    const k = key(g);
    for (const f of g.files) {
      if (mandatoryFiles.has(f)) continue;
      if (!alternatives.has(f)) alternatives.set(f, []);
      alternatives.get(f).push(k);
    }
  }
  return {
    alternatives: [...alternatives.values()],
    entry: entries[0].name,
    files: [...files],
    unexplained: [...files].filter((f) => !counts.has(f)),
    unknown,
    required: certain.map(key),
    possible: ambiguous.map(key),
    empty: uniq(empty.map(key)),
  };
}
function project(graph, scenario) {
  const bins = index(graph.groups);
  const missing = [],
    collisions = [],
    activated = [];
  function resolve(k) {
    const list = bins.get(k);
    if (!list) {
      missing.push(k);
      return [];
    }
    if (list.length !== 1) collisions.push(k);
    return list;
  }
  const required = scenario.required.flatMap(resolve);
  const possible = scenario.possible.flatMap(resolve);
  const selected = uniq([...required, ...possible]);
  const known = new Set(union(selected));
  for (const k of scenario.empty)
    if (bins.get(k)?.some((g) => g.files.some((f) => !known.has(f)))) activated.push(k);
  const unresolved = uniq([...missing, ...collisions, ...activated]);
  const guaranteed = new Set(union(required));
  for (const keys of scenario.alternatives) {
    const options = keys.map((k) => bins.get(k));
    if (options.some((o) => o?.length !== 1)) continue;
    for (const f of options[0][0].files)
      if (options.every((o) => o[0].files.includes(f))) guaranteed.add(f);
  }
  const weak = [...known].filter((f) => !guaranteed.has(f));
  return {
    selected,
    files: [...known],
    missing: uniq(missing),
    collisions: uniq(collisions),
    activated,
    ambiguousFiles: weak,
    needsRecording: !!(unresolved.length || weak.length || scenario.unexplained.length),
  };
}
function score(graph, groups) {
  const copies = new Map(),
    labels = new Map();
  for (const id of uniq(groups.flatMap((g) => g.chunks))) {
    const c = graph.chunks[id];
    if (!c) throw Error('Missing chunk ' + id);
    for (const m of c) {
      copies.set(m, (copies.get(m) || 0) + 1);
      labels.set(m, graph.modules[m]);
    }
  }
  let unique = 0,
    duplicate = 0;
  const duplicates = [],
    review = [];
  for (const [m, n] of copies) {
    const item = labels.get(m);
    unique += item.size;
    duplicate += item.size * (n - 1);
    if (n > 1) duplicates.push({ file: item.file, copies: n, duplicateBytes: item.size * (n - 1) });
    if (item.noNamedUse)
      review.push({ file: item.file, bytes: item.size, importers: item.importers });
  }
  return {
    files: union(groups).length,
    modules: copies.size,
    sourceBytes: unique + duplicate,
    uniqueBytes: unique,
    duplicateBytes: duplicate,
    duplicates: duplicates.sort((a, b) => b.duplicateBytes - a.duplicateBytes).slice(0, 10),
    reviewSideEffects: review.sort((a, b) => b.bytes - a.bytes).slice(0, 10),
  };
}
module.exports = { digest, uniq, web, assetPath, key, union, match, infer, project, score };

// Resolve each known group once on the baseline. Never infer page demand from
// chunk.isInitial(), file names, or ephemeral chunk indices.
function knownGroups(graph, selectors, entry) {
  const selected = uniq(
    [...(entry ? [entry] : []), ...selectors].map((s) => {
      if (typeof s !== 'string' || !s) throw Error('Expected a non-empty group selector');
      const named = graph.groups.filter((g) => g.name === s || key(g) === s);
      const matches = named.length
        ? named
        : graph.groups.filter((g) => g.origins.some((o) => o[1] === s));
      if (matches.length !== 1)
        throw Error('Group selector ' + s + ' matched ' + matches.length + ' groups');
      return matches[0];
    }),
  );
  const entries = selected.filter((g) => g.initial);
  if (entries.length !== 1 || (entry && entries[0].name !== entry))
    throw Error('Include exactly one known page entry with --entry or --groups');
  return {
    entry: entries[0].name,
    required: selected.map(key),
    possible: [],
    empty: [],
    alternatives: [],
    unexplained: [],
    unknown: [],
  };
}
module.exports.knownGroups = knownGroups;
