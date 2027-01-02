// Select source operations, keeping the question's subject separate from
// the requested role. Fall back to lexical ranking for unsupported shapes.
const { operationQuery, hasTemporalClause } = require('../code-question');
const { cIdentifierNames } = require('../c-tokens');
const { plain } = require('./focus.cjs');
const { restricted } = require('./guard.cjs');

function visible(r) {
  return r?.owner && r.kind === 'code' && r.code.length <= 455 && !restricted.test(r.code);
}
function item(r, role) {
  return { ...plain(r), role };
}
function statements(code) {
  return code.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, ' ');
}

// Keep the selector and the compared value separate. Negative tests
// and compound predicates do not identify a positive dispatch arm.
function* branches(root) {
  for (const arm of root.descendantsOfType('case_statement')) {
    const label = arm.childForFieldName('value');
    const parent = arm.parent?.parent;
    const selector = parent?.childForFieldName('condition');
    if (label && selector && parent.type === 'switch_statement') yield {arm, body: arm, label, selector};
  }
  for (const arm of root.descendantsOfType('if_statement')) {
    const condition = arm.childForFieldName('condition')?.firstNamedChild;
    const body = arm.childForFieldName('consequence');
    if (!body || condition?.childForFieldName('operator')?.text !== '==') continue;
    const left = condition.childForFieldName('left'), right = condition.childForFieldName('right');
    if (!left || !right) continue;
    yield {arm, body, label: left, selector: right};
    yield {arm, body, label: right, selector: left};
  }
}

// An opcode may only be named at dispatch. Inspect both the switch and
// input expressions in a bounded set of related function bodies. Selector
// spelling helps rank the input, but is not proof of cross-file data flow.
function receive(op, files, words, parser) {
  if (!parser) return {preview: [], partial: true};
  const candidates = new Map(), inputs = [];
  for (const f of files) {
    for (const r of f.rows) {
      if (!visible(r)) continue;
      const code = statements(r.code);
      const parts = words(r.scope + ' ' + code);
      if (!op.topics.some(t => parts.includes(t))) continue;
      const rank = op.rank(r.scope);
      const test = /\bcase\b|==/.test(code) && op.labelMatches(words(code));
      const score = rank + op.coverage(parts) + (test ? 4 : 0) + (rank && code.includes('[') ? 2 : 0);
      if ((candidates.get(r.owner)?.score ?? 0) < score) candidates.set(r.owner, { f, rank, score });
    }
  }
  let branch, remaining = 256 * 1024;
  const ordered = [...candidates].sort((a, b) => b[1].score - a[1].score);
  for (const [owner, { f, rank }] of ordered.slice(0, 48)) {
    const { start, end, line } = owner.extent;
    if (end - start > Math.min(64000, remaining)) continue;
    remaining -= end - start;
    const tree = parser.parse(f.doc.text.slice(start, end));
    if (!tree) continue;
    const row = node => {
      const r = f.byLine.get(line + node.startPosition.row + 1);
      return r?.owner === owner ? r : undefined;
    };
    try {
      const root = tree.rootNode;
      for (const {arm, body, label, selector: condition} of branches(root)) {
        const selector = condition.text.replace(/[()\s]/g, '');
        const r = row(arm);
        const labelParts = words([...cIdentifierNames(label.text)].join(' '));
        if (!visible(r) || !op.labelMatches(labelParts) ||
            op.coverage([...labelParts, ...words(selector), ...words(owner.name)]) !== op.groups.length) continue;
        for (const call of body.descendantsOfType('call_expression')) {
          const callee = call.childForFieldName('function')?.text;
          const handler = row(call);
          if (!callee || !visible(handler) || /^(?:log|printf|print|trace|debug)$/.test(callee)) continue;
          const score = op.coverage(labelParts) + op.coverage(words(callee)) + Number(words(owner.name).includes('dispatch'));
          if (!branch || score > branch.score) branch = { r, handler, selector, score };
        }
      }
      const params = new Set(root.descendantsOfType('parameter_declaration').flatMap(p =>
        p.descendantsOfType('identifier').map(n => n.text)));
      for (const n of root.descendantsOfType(['assignment_expression', 'init_declarator', 'call_expression'])) {
        const call = n.type === 'call_expression';
        const source = n.childForFieldName(call ? 'arguments' : n.type === 'init_declarator' ? 'value' : 'right');
        const target = n.childForFieldName(call ? 'function' : n.type === 'init_declarator' ? 'declarator' : 'left');
        const r = row(n);
        if (!source || !target || !visible(r) || n.endIndex - n.startIndex > 1024) continue;
        const parts = words(owner.name + ' ' + [...cIdentifierNames(n.text)].join(' '));
        if (!op.topics.some(t => parts.includes(t))) continue;
        const input = call && words(target.text).some(t => ['recv','receive','decode','unpack'].includes(t));
        const access = source.descendantsOfType(['subscript_expression','field_expression','pointer_expression']);
        const unpack = access.some(expr =>
          (expr.type !== 'pointer_expression' || expr.text.startsWith('*')) &&
          params.has(expr.firstNamedChild?.text));
        if (!input && !unpack) continue;
        const coverage = op.coverage(parts);
        const score = coverage * 2 + rank + Number(input) + Number(parts.includes('write'));
        inputs.push({ r, score, coverage, rank, input, target: target.text });
      }
    } finally {
      tree.delete();
    }
  }
  let best;
  for (const candidate of inputs) {
    const selector = candidate.target === branch?.selector;
    // Equal local names in different functions are not a binding.
    // A cross-function candidate also needs its own input evidence.
    const sameOwner = candidate.r.owner === branch?.r.owner;
    if (sameOwner && candidate.r.line > branch.r.line) continue;
    if (!sameOwner && !candidate.rank && !candidate.input) continue;
    if (branch && !selector && !candidate.input) continue;
    if (!selector && candidate.coverage !== op.groups.length) continue;
    const score = candidate.score + (selector ? 10 : 0) + (sameOwner ? 5 : 0);
    if (!best || score > best.score) best = {r:candidate.r,score};
  }
  const rows = best ? [item(best.r,'수신 후보')] : [];
  if (branch) {
    rows.push(item(branch.r,'분기'));
    if (branch.handler !== branch.r) rows.push(item(branch.handler,'호출'));
  }
  // Even within one function this pass does not prove which value
  // reaches the branch. Keep quick explanations at partial confidence.
  return {preview: rows, partial: true};
}

// Inspect only the indexed write. A plus elsewhere in the statement
// does not imply that this destination is increased.
function increment(parser, r, ref) {
  if (!parser || r.stop - r.start > 1024) return false;
  const tree = parser.parse(r.doc.text.slice(r.start, r.stop));
  if (!tree) return false;
  try {
    let target = tree.rootNode.descendantForIndex(ref.location.start - r.start);
    if (target?.text !== ref.name) return false;
    if (target.parent?.childForFieldName('field')?.id === target.id) target = target.parent;
    const expr = target.parent;
    if (!expr || expr.hasError) return false;
    const operator = expr.childForFieldName('operator')?.text;
    if (expr.type === 'update_expression') return operator === '++';
    if (expr.type !== 'assignment_expression' || expr.childForFieldName('left')?.id !== target.id) return false;
    const unwrap = node => {
      while (node?.type === 'parenthesized_expression') node = node.firstNamedChild;
      return node;
    };
    const positive = node => node?.type === 'number_literal' && /^[1-9]\d*[ul]*$/i.test(node.text);
    const same = node => node?.type === target.type && node.text === target.text;
    const added = node => {
      const sum = unwrap(node);
      if (sum?.type !== 'binary_expression' || sum.childForFieldName('operator')?.text !== '+') return false;
      const left = unwrap(sum.childForFieldName('left')), right = unwrap(sum.childForFieldName('right'));
      return same(left) && positive(right) || positive(left) && same(right);
    };
    const value = unwrap(expr.childForFieldName('right'));
    if (operator === '+=') return positive(value);
    if (operator !== '=') return false;
    // A wrapping counter may increment on only one side of a conditional.
    return value?.type === 'conditional_expression'
      ? added(value.childForFieldName('consequence')) || added(value.childForFieldName('alternative'))
      : added(value);
  } finally {
    tree.delete();
  }
}

function operationPreview(q, e, parser) {
  const op = operationQuery(q);
  if (!op) return hasTemporalClause(q) ? {fallback:true} : undefined;
  // Descriptive qualifiers need not all occur in the identifier at a
  // single call or access. Keep the original ranked rows as candidates.
  // Explicit targets, missing discriminators and disallowed writes stay strict.
  const missing = !op.target && !op.scope && op.groups.length>1 &&
    ['call','read','write'].includes(op.kind) ? {fallback:op} : {preview:[]};
  const files = new Set();
  for (const t of op.topics) for (const r of e.index.get(t) || []) files.add(e.files.get(r.doc.uri));
  if (!files.size) return missing;
  if (op.kind === 'receive') return receive(op, files, e.words, parser);
  const hits = [];
  let updateBudget = 128;
  for (const f of files) {
    const refs = f.doc.references;
    // A read on a line that rewrites the same object is less useful
    // for a read-only question than an independent consumer.
    const written = new Set();
    if (op.kind === 'read') for (const ref of refs) {
      if (ref.access === 'write' || ref.access === 'readwrite') written.add(ref.location.line + ':' + ref.name);
    }
    for (const ref of refs) {
      if (ref.argument || ref.expansion || ref.callKind === 'ai-candidate' || ref.callKind === 'user-confirmed') continue;
      if (ref.kind !== 'call' && !['read','increase','write'].includes(op.kind)) continue;
      const r = f.byLine.get(ref.location.line + 1);
      if (!visible(r) || r.owner.id !== ref.functionId) continue;
      const name = ref.name;
      if ((op.scope && r.scope !== op.scope) || (op.target && name !== op.target)) continue;
      const words = e.words(name);
      const coverage = op.coverage(words);
      const hit = (score, role) => hits.push({ r, score, role, name });
      if (ref.kind === 'call') {
        if (op.kind === 'call' && (op.target || coverage === op.groups.length)) {
          const handler = /처리|\bhandler\b/i.test(q) &&
            words.some(t => ['process','handle','handler','dispatch','apply','act','action'].includes(t));
          hit(coverage + Number(handler), ref.indirect || ref.callKind === 'inferred' ? '간접 호출 후보' : '호출');
        }
        if (ref.indirect || (ref.callKind && ref.callKind !== 'direct') ||
            f.doc.text.slice(ref.location.start,ref.location.end) !== name) continue;
        if (op.kind === 'start' && op.rank(name)) {
          hit(op.rank(name)*2 - Number(!!op.rank(r.scope)), '호출');
        }
        if (op.kind === 'send' && words.some(t=>['send','tx','transmit','post'].includes(t))) {
          const n = op.coverage(e.words(r.scope+' '+statements(r.code)));
          if (n === op.groups.length) hit(n,'송신');
        }
        if (op.kind === 'read' && coverage && op.coverage(e.words(r.scope+' '+name)) === op.groups.length && words.some(t=>['get','load','read','fetch'].includes(t)))
          hit(coverage + op.coverage(e.words(r.scope)) + 2, '읽기');
      }
      if (ref.kind !== 'reference' || !coverage) continue;
      const write = ref.access === 'write' || ref.access === 'readwrite';
      if (op.kind === 'write' && write && coverage === op.groups.length) hit(coverage, '쓰기');
      if (op.kind === 'read' && ref.access === 'read' && coverage === op.groups.length)
        hit(coverage * 2 + Number(!written.has(ref.location.line + ':' + name)), '읽기');
      if (op.kind === 'increase' && write && coverage === op.groups.length &&
          updateBudget-- > 0 && increment(parser, r, ref)) hit(coverage, '증가');
    }
  }
  if (!hits.length) return op.kind === 'start' ? undefined : missing;
  hits.sort((a,b)=>b.score-a.score || a.name.length-b.name.length);
  const chosen = new Map(), seen = new Set();
  for (const {r, name, role} of hits) {
    if (seen.has(name) || chosen.has(r)) continue;
    seen.add(name);
    chosen.set(r, item(r, role));
    if (chosen.size === 3) break;
  }
  return {preview: [...chosen.values()]};
}
// A descriptive call question may rank the guard first. Include the call
// controlled by that guard only when the syntax and original reference agree.
function guardedCalls(op, preview, e, adapter) {
  if (op?.kind !== 'call' || !adapter.parser || preview.length >= 3) return preview;
  const result = [...preview];
  for (const hit of preview) {
    if (!/\bif\s*\(/.test(hit.code)) continue;
    const f = e.files.get(adapter.file(hit.file));
    const owner = f?.byLine.get(hit.line)?.owner;
    if (!owner || owner.extent.end - owner.extent.start > 64000) continue;
    const { start, end, line } = owner.extent;
    const tree = adapter.parser.parse(f.doc.text.slice(start,end));
    if (!tree) continue;
    try {
      const direct = new Map();
      for (const ref of f.doc.references) {
        if (ref.functionId === owner.id && ref.kind === 'call' && !ref.expansion && !ref.indirect &&
            (!ref.callKind || ref.callKind === 'direct')) direct.set(ref.location.start, ref.name);
      }
      if (!direct.size) continue;
      for (const branch of tree.rootNode.descendantsOfType('if_statement')) {
        if (branch.hasError || branch.startPosition.row + line + 1 !== hit.line) continue;
        const body = branch.childForFieldName('consequence');
        for (const call of body?.descendantsOfType('call_expression') ?? []) {
          const name = call.childForFieldName('function');
          const r = f.byLine.get(call.startPosition.row + line + 1);
          if (!visible(r) || r.owner !== owner || !name || !op.coverage(e.words(name.text)) ||
              result.some(x => x.file === r.file && x.line === r.line)) continue;
          if (direct.get(start + name.startIndex) !== name.text) continue;
          result.push(item(r, '조건부 호출 후보'));
          if (result.length === 3) return result;
        }
      }
    } finally { tree.delete(); }
  }
  return result;
}
module.exports = { operationPreview, guardedCalls };
