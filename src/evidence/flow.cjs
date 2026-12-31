const { scan } = require('./rows.cjs');
const { inspect, concepts, entities, actions } = require('./guard.cjs');
const { extract, synonyms } = require('../code-question');
const vocabulary = {
  ...entities,
  ...actions,
  주기: 'periodic period interval',
  제출: 'submit',
  직후: 'after',
  직전: 'before',
  동기: 'sync synch synchronous',
  비동기: 'async asynchronous',
  문자: 'char character',
  정리: 'clear clean sanitize',
  대체: 'sanitize replace',
  소유: 'owner own',
  잠그: 'lock',
  대기없이: 'try immediate',
  재귀: 'recursive',
  다시: 'retry recursive',
  더하: 'add sum',
  더할: 'add sum',
  합산: 'add sum',
  빼기: 'sub',
  저장: 'store save',
  복원: 'restore',
  결과: 'result',
  목록: 'list',
  복사: 'copy',
  반환: 'return',
  제거: 'remove delete',
  중단: 'stop abort',
  만료: 'expire expired',
  경과: 'elapsed',
  처리: 'handle process',
  완료: 'done complete',
  전송: 'send transmit tx',
  보낼: 'send post',
  보내: 'send post',
  오류: 'error err',
  응답: 'reply response',
  요청: 'request req',
  로그: 'log logger',
  필터: 'filter',
  획득: 'acquire lock',
  현재: 'current',
  비우: 'clear flush',
  포인터: 'ptr',
  카운트: 'count cnt'
};
function rank(q, e, functions, rows) {
  const text = q.replace(/\s/g, '');
  const groups = concepts(text.replace(/비동기/g, 'async'), vocabulary);
  const modifiers = concepts(text.replace(/비동기/g, 'async'), {
    동기: 'sync synch synchronous',
    async: 'async asynchronous',
    대기없이: 'try',
    즉시: 'try immediate',
    주기: 'periodic',
    재귀: 'recursive',
    비차단: 'async nonblocking'
  });
  const literal = e.words(q).filter((t) => !/^(?:if|null|true|false|int|void|return|[0-9]+)$/.test(t));
  for (const t of extract(q))
    if (!/^(?:if|null|true|false)$/.test(t) && !groups.some((g) => g.includes(t)))
      groups.push([t, ...(Object.hasOwn(synonyms, t) ? synonyms[t] : [])]);
  const terms = new Set(groups.flat());
  const called = new Set(rows.flatMap((r) => [...r.code.matchAll(/\b(\w+)\s*\(/g)].map((m) => m[1])));
  const ranked = [];
  for (const fn of functions) {
    const words = e.names.get(fn.owner.id);
    const has = (g) => g.some((t) => words.includes(t));
    const matches = words.filter((t) => terms.has(t));
    if (matches.length < 2) continue;
    const specific = modifiers.some(has) || has(literal);
    if (matches.length < 3 && !modifiers.some(has) && !called.has(fn.owner.name)) continue;
    if (matches.length < 3 && literal.length && !specific) continue;
    const score =
      matches.length * 4 +
      (called.has(fn.owner.name) ? 2 : 0) +
      (specific ? 4 : 0) +
      Math.min(4, fn.effects) * 0.75 -
      Math.max(0, words.length - matches.length) * 0.2;
    ranked.push({ fn, score });
  }
  ranked.sort((a, b) => b.score - a.score);
  return ranked
    .filter((v) => v.score >= ranked[0].score - 1)
    .slice(0, 2)
    .map((v) => v.fn);
}
const key = (file, line) => file + '#' + line;
function create(a, e) {
  const functions = new Map();
  for (const [uri, f] of e.files)
    for (const { owner, code } of f.rows) {
      if (!owner) continue;
      if (!functions.has(owner.id)) functions.set(owner.id, { uri, owner, effects: 0 });
      if (/\b(if|switch|while|for|return)\b|\+\+|--|[^=!<>]=[^=]/.test(code)) functions.get(owner.id).effects++;
    }
  return function extend(q, prior) {
    const rows = prior.rows.slice(),
      seen = new Set(rows.map((r) => key(r.file, r.line)));
    const selected = rank(q, e, functions.values(), rows);
    const scopes = new Map(),
      docs = new Map(),
      needs = new Map(),
      controls = [],
      unknown = [],
      inspected = [];
    for (const fn of selected) scopes.set(fn, []);
    for (const r of rows) {
      const owner = e.files.get(a.file(r.file))?.byLine.get(r.line)?.owner;
      const fn = owner && functions.get(owner.id);
      if (!fn) continue;
      if (!scopes.has(fn)) scopes.set(fn, []);
      scopes.get(fn).push(r);
    }
    for (const [fn, group] of scopes) {
      const target = selected.includes(fn) && group.length < 3;
      if (!target && group.length < 2 && !group.some((r) => /\b(if|else|switch|while|for|return)\b|[=]/.test(r.code)))
        continue;
      if (!docs.has(fn.uri)) docs.set(fn.uri, scan(a, fn.uri, true));
      const f = docs.get(fn.uri),
        body = f.rows.filter((r) => r.owner === fn.owner);
      if (!body.length) continue;
      const file = body[0].file,
        scope = fn.owner.name,
        links = [];
      inspected.push(scope);
      const ok = inspect(
        a,
        { owner: fn.owner, f, rows: body },
        group.map((r) => r.line),
        (r, priority) => {
          if (!target && priority > 1) return;
          if (!target && priority === 0 && group.length === 1 && !/[{}]|\b(?:if|for|while|switch|else)\b/.test(r.code))
            return;
          if (!target && priority === 1 && !group.some((x) => Math.abs(x.line - r.line) <= 2)) return;
          const k = key(file, r.line);
          const write = /\+\+|--|[^=!<>]=[^=]/.test(r.code);
          const weight = target ? (write ? Math.min(priority, 1) : priority) : priority + 4;
          if (!seen.has(k) && (!needs.has(k) || needs.get(k).weight > weight)) needs.set(k, { r, weight });
        },
        (lo, hi, spans) => {
          const header = new Set();
          for (const [i, j] of spans)
            for (let n = i; n <= j; n++) {
              const r = f.byLine.get(n);
              if (r?.owner === fn.owner) header.add(r.line);
            }
          if (header.size) links.push({ file, scope, lo, hi, header: [...header] });
        }
      );
      if (ok) controls.push(...links);
      else unknown.push(scope);
    }
    let size = 0;
    const gaps = new Set(unknown);
    for (const { r } of [...needs.values()].sort((x, y) => x.weight - y.weight)) {
      const { file, line, end, code, scope, kind, pp, macro } = r;
      const n = code.length + 20 + pp.reduce((s, p) => s + p.code.length, 0);
      if (
        rows.length - prior.rows.length >= 24 ||
        size + n > 1800 ||
        code.length > 455 ||
        /\/Users\/|\/private\/|@\w+\.|password\s*=|api_key\s*=|https?:\/\//i.test(code + JSON.stringify(pp))
      ) {
        gaps.add(scope);
        continue;
      }
      rows.push({ file, line, end, code, scope, kind, pp, macro, id: 'R' + (rows.length + 1) });
      size += n;
    }
    const added = rows.length - prior.rows.length;
    const guard = {
      protected: prior.rows.length,
      added,
      missing: needs.size,
      unknown,
      pending: needs.size - added + unknown.length,
      scopes: inspected,
      selected: selected.map((fn) => fn.owner.name),
      partialScopes: [...new Set([...prior.guard.partialScopes, ...gaps])]
    };
    return { rows, guard, controls };
  };
}

// Only C syntax verified in the same function and already present in the packet can extend a citation.
function review(p, ids, answer = '') {
  const cited = p.rows.filter((r) => ids.includes(r.id)),
    extra = new Set();
  let missing = false;
  if (!cited.length) return { extra: [], missing: false };
  const symbols = new Set(answer.match(/\b[A-Z][A-Z0-9]*_[A-Z0-9_]+\b/g) || []);
  for (const name of symbols) {
    const mentions = (r) => r.code.split(/\W+/).includes(name) || r.pp.some((x) => x.code.split(/\W+/).includes(name));
    if (cited.some(mentions)) continue;
    const defs = p.rows.filter((r) => r.macro === name);
    if (defs.length === 1) extra.add(defs[0].id);
    else missing = true;
  }
  for (const c of p.controls) {
    if (!cited.some((r) => r.file === c.file && r.scope === c.scope && r.line >= c.lo && r.line <= c.hi)) continue;
    for (const n of c.header) {
      const row = p.rows.find((r) => r.file === c.file && r.scope === c.scope && r.line === n);
      if (!row) missing = true;
      else if (!ids.includes(row.id)) extra.add(row.id);
    }
  }
  return { extra: [...extra], missing };
}
module.exports = { create, review, rank };
