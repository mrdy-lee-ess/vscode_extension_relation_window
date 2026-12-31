const spelling = require('./header.cjs');
const { verify } = require('./verify.cjs');
const { create, role, previewFor } = require('./focus.cjs');
const { create: createGuard, match, concepts } = require('./guard.cjs');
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
  function initial(text) {
    const seed = engine.rank(text);
    for (const r of seed.preview) if (r.kind === 'include') checkInclude(a, r);
    // Only the presentation changes. Existing requests retain their source order and IDs.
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
    const preview = previewFor(text, seed, anchors, e.files);
    if (!seed.preview.length) seed.preview = preview;
    return { preview, seed };
  }
  function request(text, seed, previous) {
    const result = { rows: engine.expand(seed || engine.rank(text, previous.reply.terms)) };
    const merged = previous ? combine(previous, result) : result;
    if (previous && !merged.fresh) return null;
    const filled = extend(text, guard(text, merged.rows, seed?.preview || merged.rows.slice(0, 3)));
    const groups = groupsFor(filled.rows);
    for (const g of groups) for (const t of g[2]) t[0] = Number(t[0].slice(1));
    const data = { question: text, pass: previous ? 'final' : 'initial', groups };
    if (filled.guard.partialScopes.length) data.partialScopes = filled.guard.partialScopes;
    return { ...filled, data, fresh: previous ? filled.rows.length - previous.rows.length : undefined };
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
    const proof = require('./flow.cjs').review(p, normal, reply.answer);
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
