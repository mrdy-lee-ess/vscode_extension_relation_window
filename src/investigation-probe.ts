import { inQuestionFolder } from './question-scope';
import type { Node, Parser, Tree } from 'web-tree-sitter';
import { sourceLine } from './code-investigation';
import { locationKey, type FileAnalysis, type Location, type ReferenceRecord, type RelationSite, type SymbolRecord } from './model';
import type { RelationIndex } from './relations';

export type ProbeRequest =
  | { op: 'search'; text: string; folder?: string; roots?:string[] }
  | { op: 'trace'|'body'|'callers'|'callees'|'reads'|'writes'|'branches'|'inputs'|'callbacks'; id: string; folder?: string; roots?:string[] };
export interface ProbeFact {
  kind: string; name: string; location: Location; source: string; scope: string; conditions: string[];
  candidate: boolean; origins?: string[]; symbolId?: string; relatedId?: string;
}
export interface ProbeResult { facts: ProbeFact[]; truncated: boolean }

type Kind = 'definition'|'declaration'|'caller'|'call'|'read'|'write'|'readwrite'|'address'|'elementWrite'|
  'statement'|'return'|'reference'|'input'|'branch'|'switch'|'argument'|'registration'|'indirect';
const limit = 16;
const expanded = (ref: ReferenceRecord) => !!ref.expansion || ref.callKind === 'expanded' ||
  ref.flowKey?.includes(':variant:') || ref.id.includes(':expanded:');

function enclosing(file: FileAnalysis, offset: number) {
  return file.symbols.find(s => s.kind === 'function' && s.definition && s.extent.start <= offset && offset < s.extent.end);
}

// Only follow the actual left operand. An index in array[index] is never the destination.
function assignment(node: Node | null) {
  if (!node) return;
  let element = false;
  for (let p = node.parent; p && !p.hasError; node = p, p = p.parent) {
    if (p.type === 'field_expression' && p.childForFieldName('field')?.id === node.id) continue;
    if (p.type === 'parenthesized_expression') continue;
    if (p.type === 'subscript_expression' && p.childForFieldName('argument')?.id === node.id) {
      element = true;
      continue;
    }
    if (p.type === 'init_declarator' && p.childForFieldName('declarator')?.id === node.id)
      return {element, value:p.childForFieldName('value')};
    if (p.type === 'assignment_expression' && p.childForFieldName('left')?.id === node.id)
      return {element, value:p.childForFieldName('right')};
    if (p.type === 'update_expression') return {element, value:null};
    return;
  }
}

function guards(node: Node | null) {
  const conditions: string[] = [];
  for (let n = node; n?.parent && n.type !== 'function_definition' && conditions.length < 6; n = n.parent) {
    const parent = n.parent;
    if (parent.type === 'case_statement') {
      const label = parent.childForFieldName('value');
      conditions.unshift(label ? 'case ' + label.text.slice(0,150) : 'default');
      continue;
    }
    // The initializer runs before the first test. Only the body and update are gated by it.
    if (parent.type === 'for_statement' && parent.childForFieldName('initializer')?.id === n.id) continue;
    const binary = parent.type === 'binary_expression';
    if (binary && parent.childForFieldName('right')?.id !== n.id) continue;
    const op = binary ? parent.childForFieldName('operator')?.text : undefined;
    if (binary && op !== '&&' && op !== '||') continue;
    const test = parent.childForFieldName(binary ? 'left' : 'condition');
    if (!test || test.id === n.id || test.hasError) continue;
    const alternative = parent.childForFieldName('alternative')?.id === n.id;
    const text = test.text.slice(0,150).replace(/\s+/g,' ');
    if (binary || parent.type === 'conditional_expression') {
      conditions.unshift(op === '||' || alternative ? 'if (!(' + text + '))' : 'if (' + text + ')');
    } else if (['if_statement','switch_statement','while_statement','for_statement'].includes(parent.type)) {
      conditions.unshift((alternative ? 'else of ' : '') + parent.type.split('_')[0] + ' ' + text);
    }
  }
  return conditions;
}

function callKind(site: RelationSite, target: SymbolRecord | undefined, incoming: boolean): Kind {
  if (site.argument) return 'argument';
  if (site.callKind === 'registered' && site.kind === 'reference') return 'registration';
  if (site.indirect || site.callKind === 'inferred' || site.callKind === 'indirect' ||
      site.callKind === 'registered' || target?.kind === 'variable') return 'indirect';
  if (site.kind !== 'call' || target?.kind === 'macro') return 'reference';
  return incoming ? 'caller' : 'call';
}

// A single known target with #if context is conditional. Only unsettled bindings are candidates.
function uncertain(site: RelationSite) {
  return site.candidates.length !== 1 || !!site.inference?.incomplete ||
    (site.ambiguous && !site.conditions.length);
}

export function probe(index: RelationIndex, request: ProbeRequest, directOnly = false, parser?: Parser): ProbeResult {
  const result: ProbeResult = {facts:[], truncated:false};
  const {op, folder} = request;
  const matches = inQuestionFolder(folder,request.roots);
  const allowed = (loc: Location) => matches(loc.uri);
  const seen = new Set<string>();
  const fileFor = (loc: Location) => index.files.get(locationKey(loc));
  const generatedCalls = new Map<FileAnalysis, Set<number>>();
  // FunctionArguments merges variants and drops the original call key.
  function generatedArgument(loc: Location) {
    const file = fileFor(loc);
    if (!file) return true;
    let calls = generatedCalls.get(file);
    if (!calls) {
      calls = new Set<number>();
      for (const row of file.references) if (expanded(row)) calls.add(row.location.start);
      generatedCalls.set(file,calls);
    }
    return calls.has(loc.start);
  }
  function omit(ref: ReferenceRecord) {
    if (ref.callKind === 'ai-candidate' || ref.callKind === 'user-confirmed') return true;
    // Expanded variants can inherit names and conditions from untracked headers,
    // even when a variant happens to spell the same identifier as the source.
    if (!expanded(ref) && !(ref.argument && generatedArgument(ref.argument.location))) return false;
    result.truncated = true;
    return true;
  }
  // Signature recovery maps generated tokens (including pasted names and
  // formal parameters) to the macro invocation without marking an expansion.
  // Only expose a symbol when the original indexed bytes spell its name.
  function literal(symbol?: Pick<SymbolRecord,'name'|'location'>) {
    if (!symbol) return true;
    const loc = symbol.location, file = fileFor(loc);
    if (allowed(loc) && file?.uri === loc.uri && file.text.slice(loc.start,loc.end) === symbol.name) return true;
    result.truncated = true;
    return false;
  }
  function add(root: SymbolRecord, kind: Kind, name: string, loc: Location, owner: SymbolRecord | undefined,
               candidate = false, ref?: ReferenceRecord, other?: SymbolRecord) {
    if (!allowed(loc)) return;
    // A dispatch and its target may both be in scope while the pointer
    // assignment that connects them lives in a different file.
    const evidence = ref?.inference?.evidence ?? [];
    if (evidence.some(frame=>!allowed(frame.location))) { result.truncated = true; return; }
    if (other && !allowed(other.location)) {
      if (ref?.inference) { result.truncated = true; return; }
      other = undefined;
      candidate = true;
    }
    if (!literal(root) || !literal(other) || !literal(owner)) return;
    const scope = owner?.kind === 'function' ? owner.name : '';
    const key = JSON.stringify([locationKey(loc),loc.start,kind,name,other?.id]);
    if (seen.has(key)) return;
    if (seen.size === limit) { result.truncated = true; return; }
    const file = fileFor(loc);
    if (!file || file.uri !== loc.uri || file.inactive?.some(r => r.start <= loc.start && loc.start < r.end)) return;
    const node = (ref || op === 'body') && parser ? syntax(file,loc) : null;
    const conditions = [...new Set([...root.conditions,...ref?.conditions ?? [],
      ...other?.conditions ?? [],...guards(node)])];
    const text = file.text, source = sourceLine(text,loc.start);
    const before = text.slice(loc.start-loc.column,loc.start).trimStart();
    // Statements and callback candidates can point at a different token
    // from their named symbol. Direct operations must also match at the site.
    const contextual = ['statement','return','branch','switch','argument','registration','indirect'].includes(kind)
      && (name === root.name || name === other?.name);
    if (!source || loc.endLine !== loc.line || before.length + (loc.end - loc.start) > source.length ||
        (!contextual && text.slice(loc.start,loc.end) !== name)) {
      result.truncated = true;
      return;
    }
    seen.add(key);
    const origins = new Set([root.location.uri,owner?.location.uri,other?.location.uri,...evidence.map(frame=>frame.location.uri)]);
    result.facts.push({kind,name,location:loc,scope,source,symbolId:root.id,relatedId:other?.id,
      origins:[...origins].filter((uri):uri is string=>!!uri && uri!==loc.uri),
      conditions:conditions.slice(0,6).map(c=>c.slice(0,160)),
      candidate:candidate || (!!ref && !node) || !!ref?.inference?.incomplete || !!ref?.macroUncertain});
  }
  function definition(s: SymbolRecord) {
    const file = fileFor(s.location);
    const owner = s.scope && file ? enclosing(file,s.location.start) : undefined;
    add(s,s.definition?'definition':'declaration',s.name,s.location,owner);
  }

  if (op === 'search') {
    const text = request.text.trim();
    if (!/^[\p{L}\p{N}_]{1,128}$/u.test(text)) return result;
    const excluded = folder ? [...index.files.values()].filter(f=>!matches(f.uri)).map(f=>f.uri) : undefined;
    for (const s of index.findSymbols(text,limit+1,excluded,true)) definition(s);
    return result;
  }
  const selected = index.symbol(request.id);
  if (!selected || !allowed(selected.location) || !literal(selected)) return result;
  const root = selected;
  const fn = root.kind === 'function';
  const relations = (mode: 'callers'|'callees'|'references') =>
    index.relations(root.id,mode,'all','source',true,mode === 'callees',{directOnly});
  const trees = new Map<FileAnalysis,Tree>();
  const references = new Map<FileAnalysis,ReferenceRecord[]>();
  let bytes = 0, visits = 0;
  function syntax(file: FileAnalysis, loc: Location) {
    let tree = trees.get(file);
    if (!tree) {
      if (!parser || trees.size >= 8 || file.text.length > 1024*1024 || (bytes += file.text.length) > 3*1024*1024) {
        result.truncated = true;
        return null;
      }
      const parsed = parser.parse(file.text);
      if (!parsed) { result.truncated = true; return null; }
      trees.set(file,tree = parsed);
    }
    return tree.rootNode.descendantForIndex(loc.start);
  }
  // Raw syntax is useful even when no expression has an indexed identifier.
  // Cite only complete physical lines contained in the selected definition.
  function body(file: FileAnalysis) {
    let fn = syntax(file,root.location);
    while (fn && fn.type !== 'function_definition') fn = fn.parent;
    const block = fn?.childForFieldName('body');
    if (!block || !fn || fn.startIndex < root.extent.start || fn.endIndex > root.extent.end) {
      result.truncated = true;
      return;
    }
    const text = file.text;
    const types = ['declaration','expression_statement','return_statement','call_expression','if_statement',
      'switch_statement','while_statement','for_statement','case_statement','break_statement','continue_statement','goto_statement'];
    let last = -1;
    for (const statement of block.descendantsOfType(types)) {
      if (done()) break;
      const {row:line,column} = statement.startPosition;
      const start = statement.startIndex;
      if (line === last || statement.isMissing || file.inactive?.some(r=>r.start <= start && start < r.end)) continue;
      last = line;
      const endOfLine = text.indexOf('\n',start);
      const end = endOfLine < 0 ? text.length : endOfLine;
      if (text.slice(start-column,Math.max(start-column,fn.startIndex)).trim() ||
          text.slice(Math.min(end,fn.endIndex),end).trim()) {
        result.truncated = true;
        continue;
      }
      const kind = statement.type === 'if_statement' ? 'branch' : statement.type === 'switch_statement' ? 'switch' :
        statement.type === 'return_statement' ? 'return' : 'statement';
      const loc = {...root.location,start,end:start+1,line,column,endLine:line,endColumn:column+1};
      add(root,kind,root.name,loc,root,true);
    }
  }
  function resolve(ref: ReferenceRecord) {
    const targets = index.resolveReference(ref,directOnly);
    return targets.length === 1 ? targets[0] : undefined;
  }
  function* within(file: FileAnalysis, span: Node) {
    // Accessing a paged file can decode all its references. Reuse those pages within this lookup.
    let rows = references.get(file);
    if (!rows) references.set(file,rows = file.references);
    if (span.endIndex - span.startIndex > 4096) { result.truncated = true; return; }
    for (const row of rows) {
      if (row.location.start < span.startIndex || row.location.end > span.endIndex || omit(row)) continue;
      const ref = directOnly ? index.directReference(row) : row;
      if (ref?.access && ref.access !== 'write' && !ref.inference) yield ref;
    }
  }
  function inputs(file: FileAnalysis, span: Node, owner?: SymbolRecord) {
    for (const input of within(file,span)) {
      add(root,'input',input.name,input.location,owner,true,input,resolve(input));
      if (seen.size >= limit && result.truncated) break;
    }
  }
  // Follow formal parameters by syntax position only through uniquely bound direct calls.
  function parameterInputs(file: FileAnalysis) {
    const owner = enclosing(file,root.location.start);
    if (!owner || !literal(owner)) return;
    let parameter = syntax(file,root.location);
    while (parameter && !['parameter_declaration','function_definition'].includes(parameter.type)) parameter = parameter.parent;
    const list = parameter?.parent;
    if (list?.type !== 'parameter_list' || list.hasError || list.parent?.parent?.type !== 'function_definition') return;
    const position = list.namedChildren.filter(n=>n.type==='parameter_declaration').findIndex(n=>n.id===parameter!.id);
    if (position < 0) return;
    for (const {symbol,sites} of index.relations(owner.id,'callers','all','source',false,true,{directOnly})) {
      for (const site of sites) {
        if (done()) return;
        if (!allowed(site.location) || omit(site) || uncertain(site) || callKind(site,owner,true)!=='caller' || !literal(site)) continue;
        const caller = fileFor(site.location);
        if (!caller) continue;
        const call = syntax(caller,site.location)?.parent;
        if (call?.type !== 'call_expression' || call.hasError) continue;
        const arg = call.childForFieldName('arguments')?.namedChildren.filter(n=>n.type!=='comment')[position];
        if (arg) inputs(caller,arg,symbol);
      }
    }
  }
  function branches(file: FileAnalysis, ref: ReferenceRecord, owner?: SymbolRecord) {
    for (let n = syntax(file,ref.location); n && n.type !== 'function_definition'; n = n.parent) {
      if (n.type !== 'if_statement' && n.type !== 'switch_statement') continue;
      const test = n.childForFieldName('condition');
      if (!test || test.hasError) continue;
      const other = [...within(file,test)].map(resolve).find(s=>s && s.id !== root.id);
      const kind = n.type === 'if_statement' ? 'branch' : 'switch';
      const {row:line,column} = n.startPosition, width = kind === 'branch' ? 2 : 6;
      const loc = {...ref.location,start:n.startIndex,end:n.startIndex+width,line,column,endLine:line,endColumn:column+width};
      add(root,kind,root.name,loc,owner,true,ref,other);
    }
  }

  function access(ref: ReferenceRecord, other?: SymbolRecord, uncertain = false) {
    if (!allowed(ref.location)) return;
    const file = fileFor(ref.location);
    if (!file) return;
    const owner = fn ? root : other;
    if (op === 'branches') { branches(file,ref,owner); return; }
    const name = fn ? ref.name : root.name;
    const kind = ref.access ?? 'reference';
    if (op === 'trace' || (op === 'reads' && (kind === 'read' || kind === 'readwrite')) ||
      (op === 'writes' && (kind === 'write' || kind === 'readwrite'))) {
      add(root,kind,name,ref.location,owner,uncertain || kind === 'reference',ref,other);
    }
    if (!['inputs','trace','writes'].includes(op) || !ref.access || ref.access === 'address') return;
    if (kind === 'read' && !/^\s*\[/.test(file.text.slice(ref.location.end,ref.location.end+80))) return;
    if (op === 'writes' && kind !== 'read') return;
    const target = assignment(syntax(file,ref.location));
    if (target?.element && op !== 'inputs') add(root,'elementWrite',name,ref.location,owner,true,ref,other);
    if (!target?.value || op === 'writes') return;
    inputs(file,target.value,owner);
  }
  function done() {
    if (++visits <= 512 && (seen.size < limit || !result.truncated)) return false;
    result.truncated = true;
    return true;
  }
  try {
    if (op === 'body') {
      const file = fileFor(root.location);
      if (fn && root.definition && file) body(file);
      return result;
    }
    if (op === 'trace') definition(root);
    if (fn && ['trace','callers','callees','callbacks'].includes(op)) {
      for (const mode of ['callers','callees'] as const) {
        if ((op === 'callers' || op === 'callees') && op !== mode) continue;
        const incoming = mode === 'callers';
        for (const {symbol,sites} of relations(mode)) for (const site of sites) {
          if (!allowed(site.location)) continue;
          if (done()) return result;
          if (omit(site)) continue;
          const target = incoming ? root : symbol;
          const kind = callKind(site,target,incoming);
          const direct = kind === 'call' || kind === 'caller';
          if ((op === 'callbacks' && (direct || kind === 'reference')) || ((op === 'callers' || op === 'callees') && !direct)) continue;
          const owner = incoming ? symbol : root;
          add(root,kind,target?.name ?? site.name,site.location,owner,!direct || uncertain(site) ||
            owner?.kind !== 'function' || target?.kind !== 'function' ||
            !!site.callKind && site.callKind !== 'direct',site,symbol);
        }
      }
    }
    if (fn && ['trace','reads','writes','branches','inputs'].includes(op)) {
      const file = fileFor(root.location);
      for (const row of file?.references ?? []) {
        if (row.functionId !== root.id || omit(row) || !row.access) continue;
        const ref = directOnly ? index.directReference(row) : row;
        if (!ref || (op !== 'branches' && ref.kind !== 'reference')) continue;
        if (done()) return result;
        const target = resolve(ref);
        if (op !== 'branches' && target?.kind === 'function') continue;
        access(ref,target,!target || index.linkageUncertain(ref.location,target));
      }
    } else if (!fn && !['callers','callees'].includes(op)) {
      const file = fileFor(root.location);
      if (op === 'inputs' && root.scope && file) parameterInputs(file);
      for (const {symbol,sites} of relations('references')) for (const site of sites) {
        if (!allowed(site.location)) continue;
        if (done()) return result;
        if (omit(site)) continue;
        if (op === 'callbacks') {
          if (site.flowKey || site.kind === 'call') add(root,'indirect',root.name,site.location,symbol,true,site,symbol);
          else if (site.access === 'write') {
            const source = fileFor(site.location);
            const value = source && assignment(syntax(source,site.location))?.value;
            if (!source || !value) continue;
            for (const ref of within(source,value)) {
              const target = resolve(ref);
              if (target?.kind === 'function' && ref.kind !== 'call')
                add(root,'registration',target.name,ref.location,symbol,true,ref,target);
            }
          }
        } else access(site,symbol,uncertain(site));
      }
    }
    return result;
  } finally {
    for (const tree of trees.values()) tree.delete();
  }
}
