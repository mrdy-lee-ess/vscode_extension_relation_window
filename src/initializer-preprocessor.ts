import { Node, Parser, Tree } from 'web-tree-sitter';
import { locationIn, tokenizeC } from './c-tokens';

interface Range { start: number; end: number }
interface Choice { start: number; condition: string; value: boolean }
export interface InitializerRecovery {
  directives: Range[];
  inactive: Range[];
  contexts: (Range & { conditions: string[]; choices: Choice[] })[];
  separators: number[];
  definitions?: { tree: Tree; nodes: Map<number, Node> };
}

export function undefName(node: Node) {
  if (node.type !== 'preproc_call' || !/^#\s*undef$/.test(node.childForFieldName('directive')?.text ?? '')) return;
  const tokens = tokenizeC(node.text, locationIn(node.text, ''));
  if (tokens.length === 3 && /^[a-z_]\w*$/i.test(tokens[2].text)) return tokens[2].text;
}

// The grammar may parse the body of a #define inside a list as more
// elements. Parse those directives separately at their original offsets.
// A comment in the C tree marks each definition's position and branch.
export function recoverListDefinitions(parser: Parser, text: string) {
  if (!/^[ \t]*#[ \t]*(?:define|undef)\b/m.test(text) || !/(?:=\s*|enum\s*(?:\w+\s*)?)\{/.test(text)) return;
  // A directive before the first element can prevent the grammar from
  // producing a list node at all. Ignore braces in macro bodies and literals.
  const tokens = tokenizeC(text, locationIn(text, ''), true);
  const ranges: Range[] = [];
  let depth = 0, previous = '', before = '', until = 0;
  for (const token of tokens) {
    if (!token.directive) {
      if (token.text === '{' && (depth || previous === '=' || previous === 'enum' || before === 'enum')) depth++;
      if (token.text === '}' && depth) depth--;
      before = previous; previous = token.text;
      continue;
    }
    const start = token.location.start;
    if (!depth || start < until || token.text !== '#') continue;
    let end = text.indexOf('\n', start);
    while (end >= 0 && /\\\r?$/.test(text.slice(end - 2, end))) end = text.indexOf('\n', end + 1);
    if (end < 0) break;
    until = end + 1;
    const directive = text.slice(start, until);
    if (/^#[ \t]*(define|undef)\b/.test(directive)) ranges.push({ start, end: until });
    else if (!/^#[ \t]*(if|ifdef|ifndef|elif|else|endif)\b/.test(directive)) return;
  }
  if (!ranges.length) return;
  const blank = (start: number, end: number) => text.slice(start, end).replace(/[^\r\n]+/g, s => ' '.repeat(s.length));
  let directives = '', masked = '', cursor = 0;
  for (const { start, end } of ranges) {
    directives += blank(cursor, start) + text.slice(start, end);
    masked += text.slice(cursor, start) + '/**/' + blank(start + 4, end);
    cursor = end;
  }
  const tree = parser.parse(directives);
  if (!tree) return;
  const nodes = new Map<number, Node>();
  for (const node of tree.rootNode.namedChildren)
    if (node.type === 'preproc_def' || node.type === 'preproc_function_def' ||
      undefName(node)) nodes.set(node.startIndex, node);
  if (tree.rootNode.hasError || ranges.some(r => !nodes.has(r.start))) { tree.delete(); return; }
  return { masked: masked + text.slice(cursor), tree, nodes };
}

// The C grammar supports directives in declarations, but not initializer lists.
// Recover only balanced conditional groups fully contained in an initializer.
export function initializerPreprocessor(root: Node, text: string, skipInactive: boolean, validCondition: (condition: string) => boolean, definitions?: ReadonlyMap<number, Node>): InitializerRecovery {
  const result: InitializerRecovery = { directives: [], inactive: [], contexts: [], separators: [] };
  if (!/#[\t ]*endif\b/.test(text)) return result;
  const lists: Range[] = [], protectedRanges: Range[] = [], pending = [root];
  while (pending.length) {
    const node = pending.pop()!;
    if (node.type === 'initializer_list' && node.hasError || node.type === 'enumerator_list' && definitions &&
      node.descendantsOfType('comment').some(comment => definitions.has(comment.startIndex)))
      lists.push({ start: node.startIndex, end: node.endIndex });
    else if (['preproc_def', 'preproc_function_def', 'preproc_include', 'preproc_call'].includes(node.type)) protectedRanges.push({ start: node.startIndex, end: node.endIndex });
    else pending.push(...node.namedChildren);
  }
  const tokens = tokenizeC(text, locationIn(text, ''));
  const hashes = new Set(tokens.filter(token => token.text === '#').map(token => token.location.start));
  // Positional initializers can be damaged so badly that the grammar loses
  // the list node altogether. Balanced braces after '=' still delimit it.
  for (let i = 1; i < tokens.length; i++) {
    if (tokens[i - 1].text !== '=' || tokens[i].text !== '{') continue;
    if (protectedRanges.some(range => tokens[i].location.start >= range.start && tokens[i].location.start < range.end)) continue;
    let depth = 1, end = i + 1;
    for (; end < tokens.length; end++) {
      if (tokens[end].text === '{') depth++;
      if (tokens[end].text === '}' && --depth === 0) break;
    }
    if (end < tokens.length) lists.push({ start: tokens[i].location.start, end: tokens[end].location.end });
  }
  lists.sort((a, b) => a.start - b.start || b.end - a.end);
  let covered = -1;
  for (const list of lists) {
    if (list.start < covered) continue;
    covered = list.end;
    const local: InitializerRecovery = { directives: [], inactive: [], contexts: [], separators: [] };
    const stack: { start: number; excluded: boolean; choices: Choice[]; previous: Choice[]; possible: boolean; seenElse: boolean }[] = [];
    let cursor = list.start, valid = true, lastActiveToken: typeof tokens[number] | undefined;
    let tokenCursor = tokens.findIndex(token => token.location.start >= list.start);
    const segment = (end: number) => {
      if (stack.some(frame => frame.excluded)) local.inactive.push({ start: cursor, end });
      else if (stack.length) {
        const choices = stack.flatMap(frame => frame.choices);
        local.contexts.push({ start: cursor, end, conditions: choices.map(item => item.condition), choices });
      }
    };
    for (const match of text.slice(list.start, list.end).matchAll(/^[\t ]*#[\t ]*(\w+)((?:[^\n]*\\\r?\n)*[^\n]*(?:\n|$))/gm)) {
      const start = list.start + match.index, hash = start + match[0].indexOf('#');
      if (!hashes.has(hash)) continue;
      const end = start + match[0].length, directive = match[1];
      const tokenStart = tokenCursor;
      while (tokenCursor < tokens.length && tokens[tokenCursor].location.start < start) tokenCursor++;
      const content = tokens.slice(tokenStart, tokenCursor);
      while (tokenCursor < tokens.length && tokens[tokenCursor].location.start < end) tokenCursor++;
      // Directives inside a scalar expression need expression-level variants;
      // flattening those into initializer entries changes their meaning.
      if (content.filter(token => token.text === '(').length !== content.filter(token => token.text === ')').length ||
        content.filter(token => token.text === '[').length !== content.filter(token => token.text === ']').length) { valid = false; break; }
      if (content.length && !stack.some(frame => frame.excluded)) lastActiveToken = content.at(-1);
      segment(start);
      const condition = tokenizeC(match[2], locationIn(match[2], '')).map(token => token.text).join(' ');
      const label = `#${directive}${condition ? ' ' + condition : ''}`;
      if ((['if', 'elif'].includes(directive) && !validCondition(condition)) ||
        (['ifdef', 'ifndef'].includes(directive) && !/^[A-Za-z_]\w*$/.test(condition))) { valid = false; break; }
      let literal = condition.replace(/\s/g, '');
      while (literal.startsWith('(') && literal.endsWith(')')) literal = literal.slice(1, -1);
      const value = skipInactive && ['if', 'elif'].includes(directive) ? /^0[uUlL]*$/.test(literal) ? false : /^1[uUlL]*$/.test(literal) ? true : undefined : undefined;
      if (['if', 'ifdef', 'ifndef'].includes(directive) && condition) {
        stack.push({ start, excluded: value === false, choices: value === undefined ? [{ start: hash, condition: label, value: true }] : [],
          previous: value === undefined ? [{ start: hash, condition: 'else of ' + label, value: false }] : [], possible: value !== true, seenElse: false });
      } else if (['else', 'elif'].includes(directive)) {
        const frame = stack.at(-1);
        if (!frame || frame.seenElse || (directive === 'else' ? !!condition : !condition)) { valid = false; break; }
        frame.excluded = !frame.possible || value === false;
        frame.choices = [...frame.previous];
        if (value === undefined && directive === 'elif') {
          frame.choices.push({ start: hash, condition: label, value: true });
          frame.previous.push({ start: hash, condition: 'else of ' + label, value: false });
        }
        if (value === true) frame.possible = false;
        if (directive === 'else') frame.seenElse = true;
      } else if (directive === 'endif' && !condition && stack.length) stack.pop();
      else { valid = false; break; }
      // Alternative final entries may legally omit their trailing comma. A
      // separator prevents `.cb=a` and `.cb=b` becoming `.cb=a.cb=b`.
      // Empty segments after a nested #endif or a disabled #elif do not
      // replace the end of the last entry that survived preprocessing.
      if (['else', 'elif'].includes(directive) && !stack.some(frame => frame.excluded) &&
        lastActiveToken && lastActiveToken.location.start > stack.at(-1)!.start &&
        (/^(?:[A-Za-z_0-9'"]|\.\d)/.test(lastActiveToken.text) || [')', ']', '}', '++', '--'].includes(lastActiveToken.text))) {
        local.separators.push(start);
        lastActiveToken = undefined;
      }
      local.directives.push({ start, end }); cursor = end;
    }
    if (!valid || stack.length || !local.directives.length) continue;
    segment(list.end);
    // Bound the whole-initializer alternatives to the same 32 variants used
    // by macro expansion. Larger cases retain their original diagnostics.
    const conditions = new Set(local.contexts.flatMap(range => range.conditions.map(label => label.replace(/^else of /, ''))));
    if (conditions.size > 5) continue;
    result.directives.push(...local.directives); result.inactive.push(...local.inactive); result.contexts.push(...local.contexts); result.separators.push(...local.separators);
  }
  return result;
}
