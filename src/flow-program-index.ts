import type { FileAnalysis, FlowExpression, FlowLocal, FlowProgram, ReferenceRecord } from './model';

type Call = Extract<FlowExpression, { kind: 'call' }>;
type Name = Extract<FlowExpression, { kind: 'name' }>;
type Assign = Extract<FlowExpression, { kind: 'assign' }>;
export function literalArguments(value: FlowExpression, accept: (value: Name, conditional: boolean) => void, conditional = false) {
  if (value.kind === 'address' || value.kind === 'cast') literalArguments(value.object, accept, conditional);
  else if (value.kind === 'choice') value.values.forEach(part => literalArguments(part, accept, true));
  else if (value.kind === 'sequence' && value.values.length) literalArguments(value.values.at(-1)!, accept, conditional);
  else if (value.kind === 'name' && (!value.localId || value.globalFallback)) accept(value, conditional);
}

// Preserve the expression span for casts and address-of. Positional entries
// identify storage in a declared array, but cannot name a struct member.
export function literalRegistrations(value: FlowExpression, expression: string,
  accept: (name: Name, span: FlowExpression, expression: string, uncertainty?: string) => void,
  check?: () => void, array = false, uncertainty?: string) {
  check?.();
  let inner = value;
  while (inner.kind === 'cast' || inner.kind === 'address') inner = inner.object;
  if (inner.kind === 'name' && !inner.localId) accept(inner, value, expression, uncertainty);
  else if (inner.kind === 'sequence' && inner.values.length)
    literalRegistrations(inner.values.at(-1)!, expression, accept, check, array, uncertainty);
  else if (inner.kind === 'choice') {
    for (const part of inner.values) literalRegistrations(part, expression, accept, check, array, uncertainty ?? 'Conditional registration expression');
  } else if (inner.kind === 'initializer') {
    for (const entry of inner.entries) {
      if (entry.value.kind === 'number' || entry.value.kind === 'unknown') continue;
      if (!entry.path.length && (!array || entry.value.kind === 'initializer')) continue;
      const path = entry.path.map(part => typeof part === 'number' || part === '*' ? '[' + part + ']' : '.' + part).join('');
      const unknownSlot = !entry.path.length || entry.path.includes('*');
      literalRegistrations(entry.value, expression + path, accept, check, false,
        unknownSlot ? 'The exact aggregate field or index is unknown' : uncertainty);
    }
  }
}

export function registrationInference(expression: string, evidence: NonNullable<ReferenceRecord['inference']>['evidence'], uncertainty?: string) {
  const reasons = ['Explicit function registration; not proof of invocation.'];
  if (uncertainty) reasons.push(uncertainty);
  return { expression, evidence, incomplete: !!uncertainty, reasons };
}

export function visitArguments(value: unknown, call: (value: Call) => void, name?: (value: Name) => void, assign?: (value: Assign) => void,
  write?: (storage: FlowExpression, escape: boolean) => void) {
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) { for (const child of value) visitArguments(child, call, name, assign, write); return; }
  const node = value as Record<string, unknown>;
  if (node.kind === 'name') { name?.(value as Name); return; }
  if (node.kind === 'call') call(value as Call);
  if (write && node.kind === 'assign') write((value as Assign).left,false);
  if (write && node.kind === 'address') write(node.object as FlowExpression,true);
  if (node.kind === 'assign' && node.operator === '=') assign?.(value as Assign);
  for (const field of Object.keys(node)) if (field !== 'location' && field !== 'type' && field !== 'path')
    visitArguments(node[field], call, name, assign, write);
}

// Keep the written roles on source references before navigation drops the flow
// programs. No target IDs or propagated values are valid across file edits.
export function markWrittenRoles(file: FileAnalysis, derived?: FileAnalysis) {
  const roles = new Map<number, NonNullable<ReferenceRecord['written']>>();
  const text = file.text;
  // A retained slice of a long expression could pin a whole translation unit.
  const spelling = (value: FlowExpression) => value.kind === 'name' ? value.name :
    text.slice(value.location.start, value.location.end);
  function registration(name: Name, _span: FlowExpression, expression: string, uncertainty?: string) {
    roles.set(name.location.start, { registration: detachText(expression), uncertainty });
  }
  const programs = file.programs ?? file.registrationPrograms ?? [];
  const initializers = file.initializers ?? file.registrationInitializers ?? [];
  if (initializers.length) {
    const owners = new Map<string, Pick<FlowLocal, 'name' | 'type'>>();
    for (const symbol of file.symbols) if (symbol.kind === 'variable') owners.set(symbol.id, symbol);
    for (const program of programs) for (const local of program.locals) if (local.persistent) owners.set(local.id, local);
    for (const init of initializers) {
      const owner = owners.get(init.id);
      if (owner) literalRegistrations(init.value, owner.name, registration, undefined, owner.type?.layers[0] === 'array');
    }
  }
  const arrays = new Set<number>();
  for (const program of programs) {
    for (const local of program.locals) if (local.type?.layers[0] === 'array') arrays.add(local.location.start);
    visitArguments(program.body, call => {
      let callee: string | undefined;
      call.args.forEach((arg, n) => literalArguments(arg, (name, conditional) => {
        callee ??= detachText(spelling(call.callee));
        roles.set(name.location.start, { callee, position: n + 1, location: call.callee.location,
          conditional: conditional || name.globalFallback || undefined });
      }));
    }, undefined, ({left, right}) => literalRegistrations(right, spelling(left), registration, undefined, arrays.has(left.location.start)));
  }
  function mark(rows: ReferenceRecord[]) {
    for (const row of rows) {
      if (row.kind !== 'reference' || !row.access || row.expansion || row.member || row.flowKey || row.callKind) continue;
      const role = roles.get(row.location.start);
      if (role && text.slice(row.location.start, row.location.end) === row.name) row.written = role;
    }
  }
  if (roles.size) {
    mark(file.references);
    if (derived && derived.references !== file.references) mark(derived.references);
  }
}
export function readFormal(program: FlowProgram, name: Name, read: number[]) {
  for (const id of [name.localId, ...(name.alternatives ?? [])]) {
    if (!id) continue;
    const n = program.params.indexOf(id);
    if (n >= 0 && !read.includes(n)) read.push(n);
  }
}
export type FlowRow = Pick<FlowProgram, 'body' | 'locals'>;
interface ProgramIndex {
  locals: string[];
  persistent: FlowLocal[];
  arguments?: string[];
  read: number[];
  page?: () => FlowRow[];
  row: number;
}
export const pagedFlow = new WeakMap<FlowProgram, ProgramIndex>();
const emptyNames: string[] = [], emptyLocals: FlowLocal[] = [], emptyReads: number[] = [];
export function detachText(value: string) {
  return Buffer.from(value, 'utf16le').toString('utf16le');
}
// Scan live bodies before spilling them. Share recurring names and parameter
// lists within this page, and fall back to the body when the name filter fills.
export function indexFlowPage(programs: FlowProgram[], page?: () => FlowRow[]) {
  const strings = new Map<string, string>(), argumentNames = new Map<string, string[]>(), formals = new Map<string, number[]>();
  function intern(name: string) {
    const found = strings.get(name);
    if (found !== undefined) return found;
    // A sliced identifier can otherwise pin its entire translation unit.
    const owned = detachText(name);
    strings.set(owned, owned); return owned;
  }
  for (const [row, program] of programs.entries()) {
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
    // Local IDs start with the function ID, including the full source URI.
    // Share that prefix and keep only an independent copy of the suffix.
    if (page && program.params.length) program.params = program.params.map(id =>
      id.startsWith(program.id) ? program.id + detachText(id.slice(program.id.length)) : detachText(id));
    pagedFlow.set(program, { page, row, locals: program.locals.length ? program.locals.map(local => intern(local.name)) : emptyNames,
      persistent: persistent.length ? structuredClone(persistent) : emptyLocals, arguments: args, read: used });
  }
}
