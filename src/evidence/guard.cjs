// This stage runs only after ranking. Its input has stable IDs and is never trimmed.
const { scan } = require('./rows.cjs');
const { extract, synonyms } = require('../code-question');
const restricted = /\/Users\/|\/private\/|@\w+\.|password\s*=|api_key\s*=|https?:\/\//i;
const entities = {
  세마포어: 'sem semaphore',
  메일박스: 'mb mbox mailbox',
  뮤텍스: 'mtx mutex',
  큐: 'queue',
  스레드: 'thread thd',
  이벤트: 'event evt',
  프로세스: 'process proc',
  타이머: 'timer',
  인터럽트: 'isr irq interrupt',
  워치독: 'watchdog wdt',
  버퍼: 'buffer buf',
  클럭: 'clock clk',
  태스크: 'task',
  카운터: 'count counter cnt',
  시리얼: 'uart usart serial'
};
const actions = {
  초기: 'init setup',
  처음: 'init create',
  만들: 'create init',
  준비: 'ready',
  재설정: 'reset',
  신호: 'signal',
  대기: 'wait',
  기다: 'wait',
  즉시: 'immediate timeout',
  바로: 'immediate timeout',
  읽: 'read fetch get',
  쓰: 'write post put',
  깨우: 'wake resume signal',
  깨워: 'wake resume signal',
  경과: 'elapsed',
  흐른: 'elapsed',
  남은: 'remaining left',
  중지: 'stop',
  종료: 'exit stop',
  등록: 'register add',
  시작: 'start',
  삭제: 'remove delete',
  갱신: 'update',
  할당: 'alloc',
  설정: 'set setup config',
  송신: 'send tx',
  수신: 'recv receive rx',
  잠금: 'lock',
  해제: 'unlock release'
};
function concepts(q, dict) {
  return Object.entries(dict)
    .filter(([k]) => q.includes(k))
    .map(([, s]) => s.split(' '));
}
function match(q, functions, hints = []) {
  const text = q.replace(/\s/g, ''),
    main = /메인|\bmain\b/i.test(q);
  const subjects = concepts(text, entities);
  if (/초단위/.test(text)) subjects.unshift(['stimer', 'seconds', 'sec']);
  if (main) subjects.unshift(['main']);
  const terms = [...concepts(text, actions), ...hints];
  const literals = extract(q).filter((t) => new RegExp('\\b' + t + '\\b', 'i').test(q));
  for (const t of extract(q))
    if (!subjects.concat(terms).some((v) => v.includes(t)))
      terms.push([t, ...(Object.hasOwn(synonyms, t) ? synonyms[t] : [])]);
  const options = [];
  for (const fn of functions) {
    const has = (choices) => choices.some((t) => fn.words.includes(t));
    const subject = subjects.filter(has).length,
      verbs = terms.filter(has).length;
    const exact = main && fn.name === 'main';
    if (!exact && !(subject && verbs) && verbs < 2) continue;
    const irq = /인터럽트/.test(q) && /(?:I|ISR|_isr|_irq)$/.test(fn.name);
    const score =
      (exact ? 12 : 0) +
      hints.filter(has).length * 3 +
      subject * 3 +
      verbs * 2 +
      (irq ? 3 : 0) +
      literals.filter((t) => fn.words.includes(t)).length * 3 +
      Math.min(3, fn.effects) +
      (subjects.length && has(subjects[0]) ? 2 : 0);
    options.push({ fn, score });
  }
  options.sort((x, y) => y.score - x.score);
  const best = options
    .filter((x) => x.score >= options[0].score - 1)
    .slice(0, 2)
    .map((x) => x.fn);
  // If both match and one calls the other, inspect the implementation first.
  if (best.length === 2 && best[0].owner !== best[1].owner && best[0].callees.has(best[1].name)) best.reverse();
  return best;
}

// Inspect function slices with Dynsight's C parser. Only the original source rows are sent.
function inspect(a, fn, selected, want, control) {
  const { f, owner } = fn,
    start = owner.extent.line,
    end = owner.extent.endLine;
  const text = f.doc.text
    .split('\n')
    .slice(start, end + 1)
    .join('\n');
  if (!a.parser || text.length > 64000) return false;
  const tree = a.parser.parse(text);
  if (!tree) return false;
  try {
    const root = tree.rootNode;
    const first = (n) => start + n.startPosition.row + 1,
      last = (n) => start + n.endPosition.row + 1;
    const rows = fn.rows,
      lo = selected.length ? Math.min(...selected) : start + 1,
      hi = selected.length ? Math.max(...selected) : end + 1;
    function span(i, j, priority) {
      for (let line = i; line <= j; line++) {
        const r = f.byLine.get(line);
        if (r && r.owner === owner) want(r, priority);
      }
    }
    // Only an adjacent write in the same block can supply this condition.
    // Compare syntax nodes so other->flags never matches dev->flags.
    function precedingWrite(n, cond) {
      if (!cond || n.type !== 'if_statement' || n.parent?.type !== 'compound_statement') return;
      let prev = n.previousNamedSibling;
      while (prev?.type === 'comment') prev = prev.previousNamedSibling;
      if (prev?.type !== 'expression_statement') return;
      const expr = prev.firstNamedChild;
      if (expr?.type !== 'assignment_expression') return;
      const left = expr.childForFieldName('left');
      if (!left || !['identifier', 'field_expression'].includes(left.type)) return;
      const name = left.text.replace(/\s+/g, '');
      if (!/^\w+(?:(?:->|\.)\w+)*$/.test(name)) return;
      if (cond.descendantsOfType(left.type).some((node) => node.text.replace(/\s+/g, '') === name))
        return [first(prev), last(prev)];
    }
    function visit(n) {
      if (first(n) > hi + 1 || last(n) < lo - 3) return;
      const type = n.type;
      if (/^(if|while|switch|for|do)_statement$/.test(type)) {
        const body = n.childForFieldName('consequence') || n.childForFieldName('body');
        if (body) {
          span(first(n), first(body), 0);
          span(last(body), last(body), 0);
          if (type === 'do') span(last(body), last(n), 0);
          const alt = n.childForFieldName('alternative');
          if (control) {
            const cond = n.childForFieldName('condition');
            const head =
              type === 'do' ? [last(body), last(n)] : [first(n), cond ? last(cond) : Math.max(first(n), first(body) - 1)];
            const write = precedingWrite(n, cond);
            if (write) {
              span(...write, 0);
              control(first(n), last(n), [write], true);
            }
            control(first(body), last(body), [head]);
            if (alt) control(first(alt), last(alt), [head, [first(alt), first(alt)]]);
          }
          if (alt) {
            span(first(alt), first(alt), 0);
            span(last(alt), last(alt), 0);
          }
        }
      }
      if (type === 'case_statement') span(first(n), first(n), 0);
      if (/^(return|break|continue|goto)_statement$/.test(type)) span(first(n), last(n), 1);
      for (const child of n.namedChildren) visit(child);
    }
    visit(root);
    const short = rows.length <= 24;
    for (const r of rows) {
      if (r.line >= lo && r.line <= hi) want(r, 2);
      else if (short || (r.line >= lo - 2 && r.line <= hi + 2)) want(r, 3);
    }
    return !root.hasError;
  } finally {
    tree.delete();
  }
}

function create(a, e) {
  const funcs = new Map();
  for (const f of e.files.values())
    for (const { owner, doc, code } of f.rows) {
      if (owner && !funcs.has(owner.id))
        funcs.set(owner.id, {
          owner,
          uri: doc.uri,
          name: owner.name,
          words: e.names.get(owner.id),
          effects: 0,
          callees: new Set()
        });
      if (owner && code.includes('(')) for (const m of code.matchAll(/\b(\w+)\s*\(/g)) funcs.get(owner.id).callees.add(m[1]);
      if (owner && /\+\+|--|[^!=<>]=[^=]|\b(?:if|switch|while|for)\b/.test(code)) funcs.get(owner.id).effects++;
    }
  function guard(question, protectedRows, preview) {
    const rows = protectedRows.slice(),
      byFile = new Map(),
      need = new Map();
    const key = (r) => r.file + '#' + r.line,
      seen = new Set(rows.map(key));
    const anchors = match(question, funcs.values());
    for (const r of preview) {
      const owner = e.files.get(a.file(r.file))?.byLine.get(r.line)?.owner;
      if (owner && funcs.has(owner.id)) {
        if (!anchors.includes(funcs.get(owner.id))) anchors.push(funcs.get(owner.id));
        break;
      }
    }
    const scopes = [],
      unknown = [];
    for (const fn of anchors.slice(0, 3)) {
      if (!byFile.has(fn.uri)) byFile.set(fn.uri, scan(a, fn.uri, true));
      const f = byFile.get(fn.uri),
        body = f.rows.filter((r) => r.owner === fn.owner);
      if (!body.length) continue;
      const selected = body.filter((r) => seen.has(key(r))).map((r) => r.line);
      const group = scopes.length;
      scopes.push(fn.name);
      const ok = inspect(a, { ...fn, f, rows: body }, selected, (r, priority) => {
        const k = key(r),
          weight = 4 * group + priority;
        if (!seen.has(k) && (!need.has(k) || need.get(k).weight > weight)) need.set(k, { r, weight });
      });
      if (!ok) unknown.push(fn.name);
    }
    let size = 0;
    for (const { r } of [...need.values()].sort((x, y) => x.weight - y.weight || x.r.line - y.r.line)) {
      const { file, line, end, code, scope, kind, pp, macro } = r;
      const n = code.length + 20 + pp.reduce((s, p) => s + p.code.length, 0);
      if (
        rows.length - protectedRows.length >= 32 ||
        size + n > 2100 ||
        code.length > 455 ||
        restricted.test(code + JSON.stringify(pp))
      )
        continue;
      rows.push({ file, line, end, code, scope, kind, pp, macro, id: 'R' + (rows.length + 1) });
      seen.add(key(r));
      size += n;
    }
    const missing = [...need.values()].filter(({ r }) => !seen.has(key(r)));
    const partialScopes = [...new Set([...unknown, ...missing.map(({ r }) => r.scope)])];
    const pending = missing.length + unknown.length;
    return {
      rows,
      guard: {
        protected: protectedRows.length,
        scopes,
        unknown,
        partialScopes,
        missing: need.size,
        added: rows.length - protectedRows.length,
        pending
      }
    };
  }
  return { guard, funcs };
}
module.exports = { create, match, inspect, entities, actions, concepts, restricted };
