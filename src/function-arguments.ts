import { literalArguments, pagedFlow, readFormal, visitArguments } from './flow-program-index';
import { registrationField } from './registration-storage';
import { FileAnalysis, FlowExpression, FlowProgram, Location, ReferenceRecord, fileKey, locationKey } from './model';
import { RelationIndex } from './relations';

type Name = Extract<FlowExpression, { kind: 'name' }>;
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

export function argumentSite(call: Call, n: number) {
  return { key: call.key, file: locationKey(call.location), callee: expression(call.callee), n,
    location: call.args[n].location, expression: expression(call.args[n]) };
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
    const direct = (key: string, value: Name, call: Call, n: number, conditional: boolean) => {
      if (!names.has(value.name)) return;
      const source = this.callsIn(key).get(call.key);
      if (!source) return;
      const candidates = index.resolveReference({ id: '', name: value.name, location: value.location, kind: 'reference', conditions: [], macroIds: [] });
      const targets = candidates.filter(s => s.kind === 'function');
      if (!targets.length) return;
      const reasons = [...(conditional ? ['Conditional argument expression'] : []), ...(value.globalFallback ? ['Conditional symbol binding'] : [])];
      this.record(source, argumentSite(call, n), new Map(targets.map(s => [s.id, []])), false, conditional || !!value.globalFallback || candidates.length > 1, reasons);
    };
    for (const file of files) {
      const key = fileKey(file);
      const track = trackFormals && file.programs && file.analysisPolicy?.propagateCallbacks !== false;
      const scan = (program: FlowProgram, trackParameters: boolean) => {
        const page = pagedFlow.get(program);
        if (trackParameters && page?.read.length) this.formals!.set(program, page.read);
        if (page?.arguments && !page.arguments.some(name => names.has(name))) return;
        const read = !page && trackParameters && program.params.length ? [] as number[] : undefined;
        visitArguments(program.body, call => {
          call.args.forEach((arg, n) => literalArguments(arg, (value, conditional) => direct(key, value, call, n, conditional)));
        }, read ? value => readFormal(program, value, read) : undefined);
        if (read?.length) this.formals!.set(program, read);
      };
      for (const program of file.programs ?? registrationField(file, 'registrationPrograms') ?? []) scan(program, !!track);
      for (const program of file.argumentPrograms ?? []) scan(program, false);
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
    if (targets.size) this.addSite(argumentSite(call, n), targets, inferred, incomplete, reasons);
  }
  addSite(site: ReturnType<typeof argumentSite>, targets: Map<string, Evidence[]>, inferred: boolean, incomplete: boolean, reasons: string[]) {
    const source = this.callsIn(site.file).get(site.key);
    if (source) this.record(source, site, targets, inferred, incomplete, reasons);
  }
  private record(source: ReferenceRecord, site: ReturnType<typeof argumentSite>, targets: Map<string, Evidence[]>, inferred: boolean, incomplete: boolean, reasons: string[]) {
    if (!targets.size) return;
    incomplete ||= !!source.inference?.incomplete;
    reasons = [...reasons, ...(source.inference?.reasons ?? [])];
    const { location, callee, n } = site;
    let rows = this.records.get(locationKey(source.location));
    if (!rows) this.records.set(locationKey(source.location), rows = new Map());
    for (const [targetId, chain] of targets) {
      const target = this.index.symbol(targetId);
      if (target?.kind !== 'function') continue;
      const id = site.key.replace(/:variant:\d+:/, ':') + ':argument:' + callee + ':' + n + ':' + targetId;
      const previous = rows.get(id);
      const conditions = [...new Set([...(previous?.conditions ?? []), ...source.conditions])];
      if (previous && (!previous.argument?.inferred || inferred)) {
        previous.conditions = conditions;
        // A directly written function name remains known even if inference was partial.
        if (inferred && !previous.argument?.inferred) continue;
        if (previous.inference || incomplete) {
          const evidence = [...(previous.inference?.evidence ?? []), ...chain];
          previous.inference = { expression: site.expression, incomplete: incomplete || !!previous.inference?.incomplete,
            reasons: [...new Set([...(previous.inference?.reasons ?? []), ...reasons])],
            evidence: evidence.filter((frame, i) => evidence.findIndex(other => other.reason === frame.reason && other.location.uri === frame.location.uri && other.location.start === frame.location.start) === i).slice(-8) };
        }
        continue;
      }
      rows.set(id, { id, name: target.name, kind: 'reference', targetId, ownerId: source.functionId, functionId: source.functionId,
        location, conditions, expansion: source.expansion,
        argument: { callee, position: n + 1, location: source.location, inferred: inferred || undefined },
        inference: inferred || incomplete ? { expression: site.expression, evidence: chain.slice(-8), incomplete, reasons } : undefined });
    }
  }
  forFile(uri: string): ReferenceRecord[] { return [...(this.records.get(uri)?.values() ?? [])].sort((a, b) => a.location.start - b.location.start); }
}
