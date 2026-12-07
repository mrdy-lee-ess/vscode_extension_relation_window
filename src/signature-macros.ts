import { Parser } from 'web-tree-sitter';
import { CToken, locationIn, tokenizeC } from './c-tokens';
import { MacroChoice, MacroExpander } from './macro-expansion';
import { declarator } from './type-info';

export interface Signature {
  start: number; end: number; text: string;
  origins: { offset: number; start: number; end: number }[];
}

// Expand only complete file-scope signatures. A name must designate a real
// source token so that the definition, body and navigation share a stable ID.
export function expandSignatures(parser: Parser, text: string, lookup: (name: string, offset: number) => MacroChoice[]) {
  const signatures: Signature[] = [];
  let header: CToken[] = [], depth = 0;
  for (const token of tokenizeC(text, locationIn(text, ''), true)) {
    if (token.directive) { header = []; continue; }
    if (token.text === '}') { depth = Math.max(0, depth - 1); header = []; continue; }
    if (depth) { if (token.text === '{') depth++; continue; }
    if (token.text !== '{' && token.text !== ';') { header.push(token); continue; }
    const input = header; header = [];
    if (token.text === '{') depth++;
    if (!input.some((t, i) => input[i + 1]?.text === '(' && lookup(t.text, t.location.start).some(c => c.macro?.parameters))) continue;
    const expander = new MacroExpander(lookup);
    const variants = expander.expand(input);
    if (variants.length !== 1 || !variants[0].changed || expander.issues.size) continue;
    const signature: Signature = { start: input[0].location.start, end: input.at(-1)!.location.end, text: '', origins: [] };
    for (const part of variants[0].tokens) {
      if (signature.text && !(part.text === ')' && signature.text.endsWith('('))) signature.text += ' ';
      signature.origins.push({ offset: signature.text.length, start: part.location.start, end: part.location.end });
      signature.text += part.text;
    }
    const probe = parser.parse(signature.text + (depth ? '{}' : ';'));
    if (!probe) continue;
    try {
      const root = probe.rootNode, node = root.namedChildren[0];
      if (root.hasError || root.namedChildCount !== 1 || node.type !== (depth ? 'function_definition' : 'declaration')) continue;
      const declarations = node.childrenForFieldName('declarator');
      if (declarations.length !== 1) continue;
      const { name, functionLike } = declarator(declarations[0]);
      const origin = signature.origins.find(t => t.offset === name?.startIndex);
      if (functionLike && name && origin && text.slice(origin.start, origin.end) === name.text) signatures.push(signature);
    } finally { probe.delete(); }
  }
  return signatures;
}

// Keep the spelling of each expanded token separate from its source range.
// Between signatures the source is copied verbatim, including line endings.
export function signatureSource(text: string, signatures: Signature[], base = 0) {
  let code = '', cursor = base;
  const spans: { offset: number; start: number; end?: number }[] = [{ offset: 0, start: base }];
  const starts = new Map<number, Signature>();
  for (const signature of signatures) {
    code += text.slice(cursor - base, signature.start - base);
    starts.set(code.length, signature);
    for (const token of signature.origins) spans.push({ ...token, offset: code.length + token.offset });
    code += signature.text;
    cursor = signature.end;
    spans.push({ offset: code.length, start: cursor });
  }
  code += text.slice(cursor - base);
  function point(offset: number, end: boolean) {
    let low = 0, high = spans.length;
    while (low + 1 < high) {
      const mid = (low + high) >>> 1;
      if (spans[mid].offset <= offset) low = mid; else high = mid;
    }
    const span = spans[low];
    return span.end === undefined ? span.start + offset - span.offset : end ? span.end - 1 : span.start;
  }
  function range(start: number, end: number) {
    const signature = starts.get(start);
    const first = signature && end >= start + signature.text.length ? signature.start : point(start, false);
    const last = end > start ? point(end - 1, true) + 1 : first;
    return { start: first, end: Math.max(first, last) };
  }
  return { code, range };
}
