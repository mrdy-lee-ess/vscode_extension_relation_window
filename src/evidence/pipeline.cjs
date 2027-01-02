const spelling = require('./header.cjs');
const { verify } = require('./verify.cjs');
const { create, role, previewFor } = require('./focus.cjs');
const { operationPreview, guardedCalls } = require('./operation.cjs');
const { create: createGuard, match, concepts, entities, restricted } = require('./guard.cjs');
const { create: createFlow, rank } = require('./flow.cjs');
function reason(reply, p) {
  const invalid = !reply.ids?.length || reply.ids.some((id) => !p.rows.some((e) => e.id === id));
  if (reply.status !== 'supported') return reply.status;
  if (invalid) return 'missing-or-invalid-id';
  if (reply.needMore) return 'needs-evidence';
  return null;
}
function combine(before, after) {
  const keep = before.rows;
  let seen = new Set(),
    rows = [],
    fresh = 0,
    old = new Set(before.rows.map((r) => r.file + '#' + r.line));
  for (const r of [...keep, ...after.rows]) {
    const key = r.file + '#' + r.line;
    if (seen.has(key)) continue;
    seen.add(key);
    if (!old.has(key)) fresh++;
    rows.push({ ...r, id: 'R' + (rows.length + 1) });
  }
  return { rows, fresh };
}
function groupsFor(rows) {
  const out = new Map();
  for (const r of rows) {
    const k = r.file + '\0' + r.scope;
    if (!out.has(k)) out.set(k, [r.file.split('/').pop(), r.scope, []]);
    out.get(k)[2].push(r);
  }
  for (const g of out.values())
    g[2] = g[2]
      .sort((a, b) => a.line - b.line)
      .map((r) => [r.id, r.code, ...(r.pp.length ? [r.pp.map((p) => p.code)] : [])]);
  return [...out.values()];
}

const assert = require('node:assert/strict');
const checkInclude = (a, r) => {
  const l = a.index.fileAt(a.file(r.file)).text.split('\n')[r.line - 1];
  const m = l.match(/^\s*#\s*include\s*([<"])([^">]+)[">]/);
  assert(m && r.code === '#include ' + m[1] + spelling(m[2]) + (m[1] === '<' ? '>' : '"'));
};
function make(a, e) {
  const { guard, funcs } = createGuard(a, e);
  const extend = createFlow(a, e);
  const engine = create(e, a.rel);
  // A rare module prefix can occur in many callers but only a handful
  // of short definitions. Resolve it by symbol, never by folder or path.
  function candidates(text) {
    const terms = new Set(e.words(text).filter((t) => /^[a-z][a-z0-9]{3,}$/.test(t)));
    if (!terms.size) return [];
    const hits = [];
    for (const fn of funcs.values()) {
      if (!terms.has(fn.words[0])) continue;
      if (hits.length >= 6 || (hits.length && hits[0].uri !== fn.uri)) return [];
      hits.push(fn);
    }
    return hits.length < 2 ? [] : hits.sort((a, b) => b.effects - a.effects);
  }
  function initial(text) {
    const seed = engine.rank(text);
    const operation = operationPreview(text, e, a.parser);
    if (operation && !operation.fallback) {
      const {preview, partial} = operation;
      // Discard purely lexical alternatives when the operation pass
      // retained only partial evidence, e.g. a dispatch without an input.
      const choices = partial ? seed.choices.filter(({r}) =>
        preview.some(p => p.file === r.file && p.scope === r.scope)) : seed.choices;
      return {preview, partial, seed: {...seed, choices, preview, fallback: [], visible: preview}};
    }
    for (const r of seed.preview) if (r.kind === 'include') checkInclude(a, r);
    // Reranking can surface a function absent from the lexical search.
    const hints = concepts(text, {
      스택: 'stack',
      오버플로: 'overflow',
      언더플로: 'underflow',
      훅: 'hook',
      풀: 'pool',
      버퍼: 'buffer',
      메시지: 'message msg',
      보내: 'send',
      넣: 'put post',
      잠금: 'lock',
      해제: 'release',
      삭제: 'delete',
      플래그: 'flags flag',
      지우: 'clear',
      토글: 'toggle',
      할당: 'alloc',
      클럭: 'clock',
      초기화: 'setup'
    });
    const anchors = [...rank(text, e, funcs.values(), seed.preview), ...match(text, funcs.values(), hints)];
    const fallback = candidates(text);
    const ranked = previewFor(text, seed, anchors.length || seed.preview.length ? anchors : fallback, e.files);
    const preview = guardedCalls(operation?.fallback, ranked, e, a);
    if (!seed.preview.length) seed.preview = preview;
    return { preview, partial: !!operation?.fallback, seed: { ...seed, fallback, visible: preview.slice(0, 3) } };
  }
  // Append to the guarded packet. Re-ranking the original rows could evict
  // a previously verified branch or change its citation ID.
  function complete(text, packet, visible) {
    const rows = packet.rows.slice();
    const seen = new Set(rows.map((r) => r.file + '#' + r.line));
    let budget = 2400;
    function append(r, required = false) {
      const key = r.file + '#' + r.line;
      if (seen.has(key)) return;
      const { file, line, end, code, scope, kind, pp, macro } = r;
      const cost = code.length + 20 + pp.reduce((n, p) => n + p.code.length, 0);
      if (!required && (cost > budget || code.length > 455 || rows.length - packet.rows.length >= 32)) return;
      seen.add(key);
      rows.push({ file, line, end, code, scope, kind, pp, macro, id: 'R' + (rows.length + 1) });
      budget -= cost;
    }
    function body(f, fn, maxLines) {
      if (fn.extent.endLine - fn.extent.line > maxLines) return;
      for (let i = fn.extent.line + 1; i <= fn.extent.endLine + 1; i++) {
        const r = f.byLine.get(i);
        if (r?.owner === fn) append(r);
      }
    }
    for (const r of visible) append(r, true);
    for (const hit of visible) {
      const f = e.files.get(a.file(hit.file));
      const row = f?.byLine.get(hit.line);
      if (!row?.owner) continue;
      const near = row.near.slice(Math.max(0, row.ord - 4), row.ord + 5);
      for (const r of near) if (r.owner === row.owner && r.kind === 'code') append(r);
      // Follow one local call in a small forwarding function. Never guess
      // across translation units or expand recursively.
      if (row.owner.extent.endLine - row.owner.extent.line > 6) continue;
      const calls = f.doc.references.filter((r) => r.kind === 'call' &&
        r.location.start >= row.owner.extent.start && r.location.start < row.owner.extent.end);
      if (calls.length !== 1) continue;
      const { candidates } = a.nav({ key: f.doc.uri, offset: calls[0].location.start });
      const defs = candidates.filter((v) => v.definition);
      if (defs.length !== 1 || defs[0].kind !== 'function') continue;
      const target = f.doc.symbols.find((fn) => fn.id === defs[0].id);
      if (target) body(f, target, 28);
    }
    // Reuse the existing vocabulary for English queries as well. Require
    // a second matching term and never displace the original search results.
    const words = new Set(e.words(text));
    const aliases = Object.values(entities)
      .map((s) => s.split(' '))
      .filter((group) => group.length > 1 && group.some((w) => w.length >= 4 && words.has(w)));
    if (aliases.length) {
      for (const fn of match(text, funcs.values(), aliases)) {
        if (fn.words.some((w) => words.has(w)) && aliases.some((group) => group.some((w) => fn.words.includes(w) && !words.has(w))))
          body(e.files.get(fn.uri), fn.owner, 28);
      }
    }
    // Preserve the end of a short function when only its prologue was ranked.
    for (const hit of packet.rows) {
      const f = e.files.get(a.file(hit.file));
      const fn = f?.byLine.get(hit.line)?.owner;
      if (fn && fn.location.line + 1 === hit.line) body(f, fn, 12);
    }
    return rows.length === packet.rows.length ? packet : extend(text, { rows, guard: packet.guard });
  }
  // Finish the existing control pass before adding definitions, so no
  // existing row can be displaced or renumbered. Add a whole body or skip it.
  function fillMissing(text, packet, fallback) {
    if (!fallback.length || packet.rows.some((r) => fallback.some((fn) => fn.name === r.scope) &&
        /\b(if|switch|return)\b/.test(r.code))) return packet;
    const rows = packet.rows.slice();
    const seen = new Set(rows.map((r) => r.file + '#' + r.line));
    let budget = 2400;
    for (const { uri, owner } of fallback) {
      if (owner.extent.endLine - owner.extent.line > 28) continue;
      const f = e.files.get(uri);
      const extra = f.rows.filter((r) => r.owner === owner && !seen.has(r.file + '#' + r.line));
      if (rows.length + extra.length - packet.rows.length > 32 ||
          extra.some((r) => r.code.length > 455 || restricted.test(r.code + JSON.stringify(r.pp)))) continue;
      const cost = extra.reduce((sum, r) => sum + r.code.length + 20 + r.pp.reduce((n, p) => n + p.code.length, 0), 0);
      if (cost > budget) continue;
      budget -= cost;
      for (const { file, line, end, code, scope, kind, pp, macro } of extra)
        rows.push({ file, line, end, code, scope, kind, pp, macro, id: 'R' + (rows.length + 1) });
    }
    return rows.length === packet.rows.length ? packet : extend(text, { rows, guard: packet.guard });
  }
  // Ranges added by the control pass can introduce new constants.
  // Only take unambiguous preceding definitions from this compilation context.
  function definitions(rows) {
    const seen = new Set(rows.map((r) => r.file + '#' + r.line));
    const added = [];
    let budget = 1200;
    for (const use of rows) {
      if (use.kind !== 'code') continue;
      for (const name of use.code.match(/\b[A-Z_][A-Z0-9_]{2,}\b/g) || []) {
        const defs = e.defs.get(name);
        if (defs?.length !== 1) continue;
        const { file, line, end, code, scope, kind, pp, macro } = defs[0];
        if (kind !== 'define' || use.file !== file || line >= use.line || seen.has(file + '#' + line)) continue;
        if (!pp.every((p, i) => use.pp[i]?.line === p.line)) continue;
        if (pp.length && /^#\s*(?:else|elif)\b/.test(use.pp[pp.length]?.code)) continue;
        const size = code.length + 20 + pp.reduce((n, p) => n + p.code.length, 0);
        if (size > budget || code.length > 455 || restricted.test(code + JSON.stringify(pp))) continue;
        seen.add(file + '#' + line);
        added.push({ file, line, end, code, scope, kind, pp, macro, id: 'R' + (rows.length + added.length + 1) });
        budget -= size;
        if (added.length === 8) return added;
      }
    }
    return added;
  }
  function request(text, seed, previous) {
    const result = { rows: engine.expand(seed || engine.rank(text, previous.reply.terms)) };
    const merged = previous ? combine(previous, result) : result;
    if (previous && !merged.fresh) return null;
    const base = extend(text, guard(text, merged.rows, seed?.preview || merged.rows.slice(0, 3)));
    const filled = seed ? fillMissing(text, complete(text, base, seed.visible), seed.fallback) : base;
    if (previous) {
      // A larger search window alone does not justify a second paid turn.
      const terms = new Set(previous.reply.terms.map((s) => s.toLowerCase())
        .filter((s) => !/^(?:if|int|void|return|else|for|while|the|and|or)$/.test(s)));
      const fresh = filled.rows.slice(previous.rows.length);
      if (!fresh.some((r) => {
        const code = [r.scope, r.code, ...r.pp.map((p) => p.code)].join(' ');
        return [...e.words(code), ...code.toLowerCase().split(/\W+/)].some((t) => terms.has(t));
      })) return null;
    }
    filled.rows.push(...definitions(filled.rows));
    const groups = groupsFor(filled.rows);
    for (const g of groups) for (const t of g[2]) t[0] = Number(t[0].slice(1));
    const data = { question: text, pass: previous ? 'final' : 'initial', groups };
    const includes = filled.rows.filter((r) => r.kind === 'include');
    const direct = includes.filter((r) => /\.c$/i.test(r.file));
    if (direct.length && direct.length !== includes.length)
      data.sourceIncludes = direct.map((r) => Number(r.id.slice(1)));
    const updates = filled.controls.filter((c) => c.update);
    const inputs = filled.rows.filter((r) => updates.some((c) => c.file === r.file && c.header.includes(r.line)));
    if (inputs.length) data.conditionUpdates = inputs.map((r) => Number(r.id.slice(1)));
    if (filled.guard.partialScopes.length) data.partialScopes = filled.guard.partialScopes;
    return { ...filled, data, fresh: previous ? filled.rows.length - previous.rows.length : undefined };
  }
  // A restoration can cite only the last assignment. Show the opposite
  // write as context, never as proof that both paths ran.
  function flagContext(packet, ids) {
    const writes = [];
    const extra = new Set();
    for (const r of packet.rows) {
      const flag = /^([A-Za-z_]\w*)\s*=\s*(true|false|[01][uU]?)\s*;$/.exec(r.code);
      if (!flag || r.scope === 'file') continue;
      writes.push({ row: r, name: flag[1], value: /^(true|1)/.test(flag[2]) });
    }
    function binding({ row, name }) {
      const key = a.file(row.file);
      const f = e.files.get(key), src = f.byLine.get(row.line);
      if (!src || !src.owner) return;
      const offset = f.doc.text.indexOf(name, src.start);
      if (offset < 0 || offset >= src.stop) return;
      const defs = a.nav({ key, offset }).candidates.filter((v) => v.definition && v.kind === 'variable');
      if (defs.length === 1) return defs[0].id;
    }
    for (const w of writes) {
      if (!ids.includes(w.row.id)) continue;
      const prior = writes.filter((v) => v.name === w.name && v.row.file === w.row.file &&
        v.row.scope === w.row.scope && v.row.line < w.row.line).sort((a, b) => b.row.line - a.row.line)[0];
      if (!prior || prior.value === w.value || ids.includes(prior.row.id)) continue;
      const id = binding(w);
      if (id && id === binding(prior)) extra.add(prior.row.id);
    }
    return [...extra];
  }
  function check(p, reply) {
    const rows = p.data.groups.flatMap(([file, scope, lines]) => lines.map(([id, code]) => ['R' + id, file, scope, code]));
    const normal = [];
    for (const id of reply.ids) {
      const r = p.rows.find((x) => x.id === id);
      if (r?.kind === 'include') {
        checkInclude(a, r);
        assert(rows.some((z) => z[0] === id && z[3] === r.code));
      } else normal.push(id);
    }
    const context = flagContext(p, normal);
    const proof = require('./flow.cjs').review(p, [...normal, ...context], reply.answer);
    proof.extra.push(...context);
    if (p.data.sourceIncludes) {
      const cited = p.rows.filter((r) => r.kind === 'include' && reply.ids.includes(r.id));
      const files = new Set(cited.map((r) => r.file.split('/').pop()));
      if (files.size > 1 && [...files].some((file) => !reply.answer.includes(file))) proof.missing = true;
    }
    const c = verify(a, { rows }, p, { ...reply, ids: [...normal, ...proof.extra] });
    const shown = [...new Set(reply.ids)]
      .map((id) => p.rows.find((r) => r.id === id))
      .filter((r) => r && !c.errors.includes(r.id));
    const local = proof.extra.map((id) => p.rows.find((r) => r.id === id)).filter((r) => r && !c.errors.includes(r.id));
    return {
      shown: [...shown, ...local],
      proof,
      errors: c.errors,
      why: c.errors.length ? 'invalid' : proof.missing ? 'incomplete-control' : reason(reply, p)
    };
  }
  return { initial, request, check };
}
module.exports = { make, role };
