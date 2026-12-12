import { Location } from './model';

export interface CToken {
  text: string; location: Location; space: boolean;
  chain?: { name: string; location: Location }[];
  invocation?: Location;
  hidden?: string[];
  unexpanded?: boolean;
  directive?: boolean;
}
export const identifier = /^[A-Za-z_][A-Za-z_0-9]*$/;
const cTokenPattern = /\s+|\/\*[\s\S]*?(?:\*\/|$)|\/\/[^\n]*|(?:u8|u|U|L)?"(?:\\[\s\S]|[^"\\])*"|(?:u|U|L)?'(?:\\[\s\S]|[^'\\])*'|[A-Za-z_][A-Za-z_0-9]*|(?:\d|\.\d)(?:[eEpP][+-]|[A-Za-z_0-9.])*|##|\.\.\.|<<=|>>=|->|\+\+|--|&&|\|\||==|!=|<=|>=|<<|>>|\+=|-=|\*=|\/=|%=|&=|\|=|\^=|[^\s]/gy;

export function cIdentifierNames(source: string): Set<string> {
  const names = new Set<string>();
  const text = source.replace(/\\\r?\n/g, '');
  for (const [value] of text.matchAll(cTokenPattern)) {
    if (identifier.test(value)) names.add(value);
  }
  return names;
}

// Translation-phase line splicing occurs before comments and tokenization.
export function tokenizeC(source: string, location: (start: number, end: number) => Location, preserveDirectives = false): CToken[] {
  const splices: { at: number; skipped: number }[] = [];
  let skipped = 0;
  const text = source.replace(/\\\r?\n/g, (match, offset: number) => {
    const at = offset - skipped;
    skipped += match.length;
    splices.push({ at, skipped });
    return '';
  });
  let next = 0, physicalOffset = 0;
  function original(index: number) {
    while (next < splices.length && splices[next].at <= index) physicalOffset = splices[next++].skipped;
    return index + physicalOffset;
  }
  const tokens: CToken[] = []; let space = false, firstOnLine = true, directive = false;
  for (const match of text.matchAll(cTokenPattern)) {
    if (/^\s|^\/[/\*]/.test(match[0])) {
      if (match[0].includes('\n')) { firstOnLine = true; directive = false; }
      space = true; continue;
    }
    if (firstOnLine && match[0] === '#') directive = true;
    tokens.push({ text: match[0], location: location(original(match.index), original(match.index + match[0].length - 1) + 1), space, ...(preserveDirectives && directive ? {directive:true} : {}) });
    firstOnLine = false;
    space = false;
  }
  return tokens;
}
export function joinTokens(tokens: CToken[]) {
  let directiveLine: number | undefined;
  return tokens.map((token, n) => {
    const line = token.location.line, directive = token.text === '#' && (!n || line !== tokens[n - 1].location.line);
    const separator = directive || (directiveLine !== undefined && line !== directiveLine) ? '\n' : ' ';
    if (directive) directiveLine = line; else if (line !== directiveLine) directiveLine = undefined;
    return (n ? separator : '') + token.text;
  }).join('');
}
export function locationIn(text: string, uri: string, base = 0) {
  const starts = [0]; for (let i = 0; i < text.length; i++) if (text[i] === '\n') starts.push(i + 1);
  const point = (offset: number) => {
    let low = 0, high = starts.length;
    while (low + 1 < high) { const mid = (low + high) >>> 1; if (starts[mid] <= offset) low = mid; else high = mid; }
    return { line: low, column: offset - starts[low] };
  };
  return (start: number, end: number): Location => {
    start += base; end += base;
    const a = point(start), b = point(end);
    return { uri, start, end, line: a.line, column: a.column, endLine: b.line, endColumn: b.column };
  };
}
