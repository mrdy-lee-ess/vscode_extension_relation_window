// No path string or preselected symbol participates in ranking.
const uniq = (a) => [...new Set(a)];
const words = (s) =>
  uniq(
    s
      .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
      .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
      .toLowerCase()
      .match(/[a-z0-9]+/g) || []
  ).filter((w) => w.length >= 2);
const ids = (s) => s.match(/\b[A-Za-z_]\w{1,}\b/g) || [];
function scan(a, uri, structure = false) {
  const doc = a.index.fileAt(uri);
  if (!doc) return;
  const file = a.rel(uri),
    lines = doc.text.split('\n');
  const fns = doc.symbols
    .filter((s) => s.kind === 'function' && s.definition && s.extent)
    .sort((a, b) => a.extent.line - b.extent.line);
  const rows = [],
    stack = [],
    byLine = new Map();
  let p = 0,
    offset = 0,
    comment = false;
  function clean(s) {
    let out = '';
    for (let j = 0; j < s.length;) {
      if (comment) {
        let k = s.indexOf('*/', j);
        if (k < 0) break;
        comment = false;
        j = k + 2;
        continue;
      }
      if (s.startsWith('/*', j)) {
        comment = true;
        j += 2;
        out += ' ';
        continue;
      }
      if (s.startsWith('//', j)) break;
      let ch = s[j++];
      out += ch;
      if (ch === '"' || ch === "'")
        while (j < s.length) {
          let c = s[j++];
          out += c;
          if (c === ch) break;
          if (c === '\\' && j < s.length) out += s[j++];
        }
    }
    return out.trim();
  }
  for (let i = 0; i < lines.length; i++) {
    const line = i + 1,
      start = offset;
    let code = clean(lines[i]);
    offset += lines[i].length + 1;
    if (code.startsWith('#'))
      while (code.endsWith('\\') && i + 1 < lines.length) {
        code = code.slice(0, -1) + ' ' + clean(lines[++i]);
        offset += lines[i].length + 1;
      }
    if (!code || (!structure && /^[;{},]+$/.test(code))) continue;
    const kind = code.match(/^#\s*(\w+)/)?.[1];
    if (['if', 'ifdef', 'ifndef'].includes(kind)) {
      stack.push([{ line, end: i + 1, code }]);
      continue;
    }
    if (['elif', 'else'].includes(kind)) {
      if (stack.length) stack.at(-1).push({ line, end: i + 1, code });
      continue;
    }
    if (kind === 'endif') {
      stack.pop();
      continue;
    }
    if (kind && !['define', 'undef'].includes(kind)) continue;
    while (p < fns.length && fns[p].extent.endLine < line - 1) p++;
    let owner = fns[p];
    if (owner?.extent.line > line - 1) owner = null;
    if (!owner && !kind && !code.includes('=')) continue;
    const macro = kind ? code.match(/^#\s*(?:define|undef)\s+(\w+)/)?.[1] : undefined;
    const row = {
      doc,
      file,
      line,
      end: i + 1,
      start,
      stop: offset - 1,
      code,
      kind: kind || 'code',
      macro,
      owner,
      scope: owner?.name || 'file',
      pp: stack.flat(),
      ord: rows.length
    };
    row.near = rows;
    rows.push(row);
    for (let n = line; n <= i + 1; n++) byLine.set(n, row);
  }
  return { doc, rows, byLine };
}
function engine(a, uris) {
  const files = new Map(),
    index = new Map(),
    defs = new Map(),
    usages = new Map(),
    names = new Map();
  let total = 0,
    incomplete = false;
  const append = (m, k, v) => {
    if (!m.has(k)) m.set(k, []);
    m.get(k).push(v);
  };
  for (const uri of uris) {
    const f = scan(a, uri);
    if (!f) {
      incomplete = true;
      continue;
    }
    if (total + f.rows.length > 300000) return { limited: true };
    files.set(uri, f);
    for (const r of f.rows) {
      total++;
      if (r.macro) append(defs, r.macro, r);
      const lex = words(r.code + ' ' + r.pp.map((x) => x.code).join(' '));
      for (const t of lex) append(index, t, r);
      if (!r.macro) for (const id of uniq(ids(r.code))) if (/^[A-Z_][A-Z0-9_]{2,}$/.test(id)) append(usages, id, r);
      if (r.owner && !names.has(r.owner.id)) names.set(r.owner.id, words(r.owner.name));
    }
  }
  const summary = { total, terms: index.size, definitions: defs.size };
  function findDef(r) {
    const found = [];
    if (!r.owner) return found;
    const doc = r.doc;
    for (const x of doc.references) {
      const l = x.location;
      if (l.start < r.start || l.start >= r.stop || !['read', 'readwrite'].includes(x.access)) continue;
      const matches = a
        .nav({ kind: 'selection', uri: doc.uri, key: doc.uri, offset: l.start })
        .candidates.filter((v) => v.definition);
      if (matches.length !== 1) continue;
      const s = matches[0],
        f = files.get(s.location.context || s.location.uri);
      if (!f) continue;
      if (s.kind === 'variable' && s.storage === 'local') {
        const init = f.byLine.get(s.location.line + 1);
        if (init && !init.macro && init.owner === r.owner) found.push(init);
        const prev = doc.references
          .filter(
            (t) =>
              t.name === s.name &&
              t.location.start < l.start &&
              t.location.start >= s.location.start &&
              ['write', 'readwrite'].includes(t.access)
          )
          .sort((x, y) => y.location.start - x.location.start)[0];
        if (prev) {
          const row = f.byLine.get(prev.location.line + 1);
          if (row?.owner === r.owner && row !== r) found.push(row);
        }
      } else if (
        x.kind === 'call' &&
        s.kind === 'function' &&
        s.extent.endLine - s.extent.line <= 28 &&
        r.code.includes('=')
      ) {
        // Include small getters only on unambiguous source calls.
        for (const v of f.rows) if (v.owner?.id === s.id && /return\b|=|\bif\s*\(/.test(v.code)) found.push(v);
      }
    }
    return uniq(found);
  }
  return { summary, files, index, defs, usages, names, findDef, words, incomplete };
}
module.exports = { engine, scan };
