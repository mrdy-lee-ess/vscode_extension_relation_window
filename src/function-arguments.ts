import { registrationField } from './registration-storage';
import { FileAnalysis, FlowExpression, FlowProgram, Location, ReferenceRecord, fileKey, locationKey } from './model';
import { RelationIndex } from './relations';

type Call = Extract<FlowExpression, { kind: 'call' }>;
type Evidence = { location: Location; reason: string };
function expression(expr: FlowExpression): string {
  if (expr.kind === 'name') return expr.name;
  if (expr.kind === 'member') return expression(expr.object) + (expr.arrow ? '->' : '.') + expr.field;
  if (expr.kind === 'index') return expression(expr.object) + '[…]';
  if (expr.kind === 'cast') return expression(expr.object);
  if (expr.kind === 'address' || expr.kind === 'dereference') return (expr.kind === 'address' ? '&' : '*') + expression(expr.object);
  if (expr.kind === 'call') return expression(expr.callee) + '(…)';
  if (expr.kind === 'choice') return expr.values.map(expression).join(' | ');
  if (expr.kind === 'sequence') return expr.values.length ? expression(expr.values[expr.values.length - 1]) : 'expression';
  return 'expression';
}

// Passing a function is a separate fact from calling it. Keep ordinary refs intact.
export class FunctionArguments {
  private files = new Map<string, FileAnalysis>();
  private current?: { key: string; calls: Map<string, ReferenceRecord> };
  private records = new Map<string, Map<string, ReferenceRecord>>();
  private formals?: WeakMap<FlowProgram, number[]>;
  constructor(files: FileAnalysis[], private index: RelationIndex, trackFormals = false) {
    if (trackFormals) this.formals = new WeakMap();
    for (const file of files) this.files.set(fileKey(file), file);
    const names = index.functionIdentifiers();
    const direct = (source: ReferenceRecord, value: FlowExpression, call: Call, n: number, conditional = false) => {
      if (value.kind === 'address' || value.kind === 'cast') { direct(source, value.object, call, n, conditional); return; }
      if (value.kind === 'choice') { value.values.forEach(part => direct(source, part, call, n, true)); return; }
      if (value.kind === 'sequence') { if (value.values.length) direct(source, value.values[value.values.length - 1], call, n, conditional); return; }
      if (value.kind !== 'name' || (value.localId && !value.globalFallback) || !names.has(value.name)) return;
      const candidates = index.resolveReference({ id: '', name: value.name, location: value.location, kind: 'reference', conditions: [], macroIds: [] });
      const targets = candidates.filter(s => s.kind === 'function');
      const reasons = [...(conditional ? ['Conditional argument expression'] : []), ...(value.globalFallback ? ['Conditional symbol binding'] : [])];
      this.record(source, call, n, new Map(targets.map(s => [s.id, []])), false, conditional || !!value.globalFallback || candidates.length > 1, reasons);
    };
    const visit = (value: unknown, key: string, program?: FlowProgram) => {
      if (!value || typeof value !== 'object') return;
      if (Array.isArray(value)) { for (const part of value) visit(part, key, program); return; }
      const node = value as Record<string, unknown>;
      // The sparse graph needs parameter use before wiring calls. Record it
      // during this scan so a spilled program need not be decoded again.
      if (program && node.kind === 'name') {
        for (const id of [node.localId, ...(node.alternatives as string[] ?? [])]) {
          const n = program.params.indexOf(id as string);
          if (n < 0) continue;
          let used = this.formals!.get(program);
          if (!used) this.formals!.set(program, used = []);
          if (!used.includes(n)) used.push(n);
        }
        return;
      }
      if (node.kind === 'call') {
        const call = value as Call, source = this.callsIn(key).get(call.key);
        if (source) call.args.forEach((arg, n) => direct(source, arg, call, n));
      }
      for (const field of Object.keys(node)) if (field !== 'location' && field !== 'type' && field !== 'path') visit(node[field], key, program);
    };
    for (const file of files) {
      const key = fileKey(file);
      const track = trackFormals && file.programs && file.analysisPolicy?.propagateCallbacks !== false;
      for (const program of file.programs ?? registrationField(file, 'registrationPrograms') ?? [])
        visit(program.body, key, track && program.params.length ? program : undefined);
      for (const program of file.argumentPrograms ?? []) visit(program.body, key);
    }
  }
  parametersRead(program: FlowProgram) { return this.formals?.get(program) ?? []; }
  private callsIn(key: string) {
    if (this.current?.key === key) return this.current.calls;
    const calls = new Map<string, ReferenceRecord>();
    for (const ref of this.files.get(key)?.references ?? []) {
      if (ref.kind === 'call' && ref.flowKey && ref.functionId && ref.access) calls.set(ref.flowKey, ref);
    }
    this.current = { key, calls };
    return calls;
  }
  add(call: Call, n: number, targets: Map<string, Evidence[]>, inferred: boolean, incomplete: boolean, reasons: string[] = []) {
    if (!targets.size) return;
    const source = this.callsIn(locationKey(call.location)).get(call.key);
    if (source) this.record(source, call, n, targets, inferred, incomplete, reasons);
  }
  private record(source: ReferenceRecord, call: Call, n: number, targets: Map<string, Evidence[]>, inferred: boolean, incomplete: boolean, reasons: string[]) {
    if (!targets.size) return;
    incomplete ||= !!source.inference?.incomplete;
    reasons = [...reasons, ...(source.inference?.reasons ?? [])];
    const location = call.args[n].location, callee = expression(call.callee);
    let rows = this.records.get(locationKey(source.location));
    if (!rows) this.records.set(locationKey(source.location), rows = new Map());
    for (const [targetId, chain] of targets) {
      const target = this.index.symbol(targetId);
      if (target?.kind !== 'function') continue;
      const id = call.key.replace(/:variant:\d+:/, ':') + ':argument:' + callee + ':' + n + ':' + targetId;
      const previous = rows.get(id);
      const conditions = [...new Set([...(previous?.conditions ?? []), ...source.conditions])];
      if (previous && (!previous.argument?.inferred || inferred)) {
        previous.conditions = conditions;
        // A directly written function name remains known even if inference was partial.
        if (inferred && !previous.argument?.inferred) continue;
        if (previous.inference || incomplete) {
          const evidence = [...(previous.inference?.evidence ?? []), ...chain];
          previous.inference = { expression: expression(call.args[n]), incomplete: incomplete || !!previous.inference?.incomplete,
            reasons: [...new Set([...(previous.inference?.reasons ?? []), ...reasons])],
            evidence: evidence.filter((frame, i) => evidence.findIndex(other => other.reason === frame.reason && other.location.uri === frame.location.uri && other.location.start === frame.location.start) === i).slice(-8) };
        }
        continue;
      }
      rows.set(id, { id, name: target.name, kind: 'reference', targetId, ownerId: source.functionId, functionId: source.functionId,
        location, conditions, expansion: source.expansion,
        argument: { callee, position: n + 1, location: source.location, inferred: inferred || undefined },
        inference: inferred || incomplete ? { expression: expression(call.args[n]), evidence: chain.slice(-8), incomplete, reasons } : undefined });
    }
  }
  forFile(uri: string): ReferenceRecord[] { return [...(this.records.get(uri)?.values() ?? [])].sort((a, b) => a.location.start - b.location.start); }
}
