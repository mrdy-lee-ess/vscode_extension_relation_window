import { Parser } from 'web-tree-sitter';
import { CToken, identifier, locationIn, tokenizeC } from './c-tokens';
import { MacroChoice, MacroExpander } from './macro-expansion';
import { declarator } from './type-info';

export interface Signature {
  start: number; end: number; text: string;
  origins: { offset: number; start: number; end: number }[];
}

// For a file-scope storage macro the declarator may be unambiguous even when
// the alignment and array bound have too many expansions. Never infer a size.
function storageArray(input: CToken[], lookup: (name: string, offset: number) => MacroChoice[]) {
  if (input[0]?.text !== 'static' || input[2]?.text !== '(' || input.at(-1)?.text !== ')') return;
  const expander = new MacroExpander((name, offset) => lookup(name, offset).map(choice => {
    const macro = choice.macro;
    if (!macro?.parameters || !/\[[^\[\];{}]+\]\s*$/.test(macro.body)) return choice;
    return { ...choice, macro: { ...macro, body: macro.body.replace(/\[[^\[\];{}]+\]\s*$/, '[]') } };
  }));
  const variants = expander.expand(input);
  if (expander.issues.size || !variants.length) return;
  const [type, name] = variants[0].tokens.slice(-4);
  if (!type || !name || !identifier.test(type.text) || !input.some(t => t.location.start === name.location.start && t.text === name.text)) return;
  for (const {tokens} of variants) {
    if (tokens.at(-4)?.text !== type.text || tokens.at(-3)?.text !== name.text ||
        tokens.at(-3)?.location.start !== name.location.start || tokens.at(-2)?.text !== '[' || tokens.at(-1)?.text !== ']') return;
    const prefix = tokens.slice(1, -4).map(t => t.text).join('');
    if (prefix && !/^\w+\([\w(),]+\)$/.test(prefix)) return;
  }
  return [input[0], ...variants[0].tokens.slice(-4)];
}

// A unique token-pasted function has no literal name in the file. Its macro
// invocation supplies the stable location for navigation and body references.
export function expandSignatures(parser: Parser, text: string, lookup: (name: string, offset: number) => MacroChoice[],
    compiled?: [number, string][]) {
  const signatures: Signature[] = [];
  let header: CToken[] = [], depth = 0;
  for (const token of tokenizeC(text, locationIn(text, ''), true)) {
    if (token.directive) { header = []; continue; }
    if (token.text === '}') { depth = Math.max(0, depth - 1); header = []; continue; }
    if (depth) { if (token.text === '{') depth++; continue; }
    if (token.text !== '{' && token.text !== ';') { header.push(token); continue; }
    const input = header; header = [];
    if (token.text === '{') depth++;
    // The declaration macro may live beyond the observed header budget. Only
    // accept a single top-level invocation and re-parse the compiler's signature.
    const known = input.some((t, i) => input[i + 1]?.text === '(' && lookup(t.text, t.location.start).some(c => c.macro?.parameters));
    const declaration = !known && depth && compiled?.length && input[1]?.text === '(' && input.at(-1)?.text === ')' &&
      identifier.test(input[0].text) && input[0].location.line === input.at(-1)!.location.line &&
      compiled.find(([line]) => line === input[0].location.line + 1)?.[1];
    const recovered = declaration ? tokenizeC(declaration, locationIn(declaration, '')).map(part => ({
      ...part, pasted: true, location: (input.find(t => t.text === part.text) ?? input[0]).location
    })) : undefined;
    if (!recovered && !known) continue;
    const array = !depth ? storageArray(input, lookup) : undefined;
    const replacement = recovered ?? array;
    const expander = new MacroExpander(lookup);
    const variants = replacement ? [{ tokens: replacement, changed: true }] : expander.expand(input);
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
      if ((!functionLike && !array) || !name || !origin) continue;
      const part = variants[0].tokens[signature.origins.indexOf(origin)];
      if (text.slice(origin.start, origin.end) === name.text || part.pasted) signatures.push(signature);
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
