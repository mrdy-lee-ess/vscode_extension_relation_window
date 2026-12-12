import type { FlowExpression, FlowLocal, FlowProgram } from './model';

type Call = Extract<FlowExpression, { kind: 'call' }>;
type Name = Extract<FlowExpression, { kind: 'name' }>;
export function literalArguments(value: FlowExpression, accept: (value: Name, conditional: boolean) => void, conditional = false) {
  if (value.kind === 'address' || value.kind === 'cast') literalArguments(value.object, accept, conditional);
  else if (value.kind === 'choice') value.values.forEach(part => literalArguments(part, accept, true));
  else if (value.kind === 'sequence' && value.values.length) literalArguments(value.values.at(-1)!, accept, conditional);
  else if (value.kind === 'name' && (!value.localId || value.globalFallback)) accept(value, conditional);
}
export function visitArguments(value: unknown, call: (value: Call) => void, name?: (value: Name) => void) {
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) { for (const child of value) visitArguments(child, call, name); return; }
  const node = value as Record<string, unknown>;
  if (node.kind === 'name') { name?.(value as Name); return; }
  if (node.kind === 'call') call(value as Call);
  for (const field of Object.keys(node)) if (field !== 'location' && field !== 'type' && field !== 'path')
    visitArguments(node[field], call, name);
}
export function readFormal(program: FlowProgram, name: Name, read: number[]) {
  for (const id of [name.localId, ...(name.alternatives ?? [])]) {
    if (!id) continue;
    const n = program.params.indexOf(id);
    if (n >= 0 && !read.includes(n)) read.push(n);
  }
}
interface ProgramIndex {
  locals: string[];
  persistent: FlowLocal[];
  arguments?: string[];
  read: number[];
}
export const pagedFlow = new WeakMap<FlowProgram, ProgramIndex>();
const emptyNames: string[] = [], emptyLocals: FlowLocal[] = [], emptyReads: number[] = [];
// Scan live bodies before spilling them. Share recurring names and parameter
// lists within this page, and fall back to the body when the name filter fills.
export function indexFlowPage(programs: FlowProgram[]) {
  const strings = new Map<string, string>(), argumentNames = new Map<string, string[]>(), formals = new Map<string, number[]>();
  function intern(name: string) {
    const found = strings.get(name);
    if (found !== undefined) return found;
    strings.set(name, name); return name;
  }
  for (const program of programs) {
    const names = new Set<string>(), read: number[] = [];
    visitArguments(program.body, call => {
      for (const arg of call.args) if (names.size <= 16) literalArguments(arg, name => {
        if (names.size <= 16) names.add(intern(name.name));
      });
    }, program.params.length ? value => readFormal(program, value, read) : undefined);
    let args: string[] | undefined = emptyNames, used = emptyReads;
    if (names.size > 16) args = undefined;
    else if (names.size) {
      const list = [...names].sort(), key = JSON.stringify(list);
      args = argumentNames.get(key) ?? list;
      argumentNames.set(key, args);
    }
    if (read.length) {
      const key = read.join(',');
      used = formals.get(key) ?? read;
      formals.set(key, used);
    }
    const persistent = program.locals.filter(local => local.persistent);
    pagedFlow.set(program, { locals: program.locals.length ? program.locals.map(local => intern(local.name)) : emptyNames,
      persistent: persistent.length ? persistent : emptyLocals, arguments: args, read: used });
  }
}
