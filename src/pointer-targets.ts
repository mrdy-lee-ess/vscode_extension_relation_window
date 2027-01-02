import { singleTableCall } from './compiler-lines';
import { createHash } from 'node:crypto';
import { callbackGraph, callbackCandidate, callbackTargetLimit } from './callback-graph';
import { CallbackCoverage, callbackSampleLimit } from './callback-diagnostics';
import { localNames, persistentLocals, mayHaveCalls, reviseAnalysis, releaseFlowPages } from './worker-references';
import { CallbackAnalysisOptions, callbackPropagationLimit, orderedCallbackLimit, CallbackProgress, CallbackDiagnostic, FileAnalysis, FlowExpression as Expr, FlowLocal, FlowProgram, FlowStatement, Location, ReferenceRecord, SymbolRecord, fileKey, locationKey, omittedCallbackSamples, omittedProjectCallbackSample } from './model';
import { RelationIndex } from './relations';
import { FunctionArguments } from './function-arguments';

type Evidence = { location: Location; reason: string };
interface LoopInput { changing: boolean }
interface Value {
  readonly loopInputs?: ReadonlySet<LoopInput>;
  readonly excluded?: ReadonlySet<number>;
  readonly shared?: boolean;
  readonly omittedSupply?: boolean;
  readonly unbound?: boolean;
  readonly targets: ReadonlyMap<string, Evidence[]>; readonly objects: ReadonlySet<string>; readonly params: ReadonlySet<string>; readonly numbers: ReadonlySet<number>;
  readonly unknown: boolean; readonly nil: boolean; readonly aliasLimited?: boolean; readonly evidence: Evidence[]; readonly reasons: string[];
}
type ObjectAliases = Pick<Value, 'objects' | 'aliasLimited' | 'shared' | 'omittedSupply'> & { context?: Evidence };
interface Effect { value: Value; definite: boolean }
interface RegionEffect { definite: boolean; shallow: boolean }
interface OrderedChange { stamp: number; definite: boolean; definiteStamp?: number; exported?: boolean; shallow?: boolean; context?: string }
interface Summary { params: Value[]; returns: Value; effects: Map<string, Effect>; regions: Map<string, RegionEffect>; omittedRegions?: Set<string>; version: number; incomplete?: boolean; sharedWrite?: boolean }
interface State {
  memory: Map<string, Value>; effects: Map<string, boolean>; alive: boolean; incomplete?: boolean;
  regions?: Map<string, OrderedChange>; lastRegion?: number; lastWildcard?: number;
  writes?: Map<string, OrderedChange>; omittedRegions?: Map<string, boolean>;
}
interface Context { program: FlowProgram; locals: Map<string, FlowLocal>; exits: State[]; returned: Value; loopWrites?: Set<string>; escaped?: Set<string> }
interface MemberRead { fn: string; root: string; field: string; location: Location }
interface Observation { tableCopy?: boolean; cleared?: boolean; value: Value; expression: string; kind: 'variable' | 'unknown'; member?: MemberRead }
interface ArgumentObservation { call: Extract<Expr, { kind: 'call' }>; values: Map<number, Value> }
// A trailing @ denotes an address of one object/element, rather than an array
// value that decays to its first element. It is never part of a memory slot.
const physical = (object: string) => object.endsWith('@') ? object.slice(0, -1) : object;
function composeObject(object: string, suffix: string): string {
  if (!object.endsWith('@') || !suffix) return object + suffix;
  const base = physical(object), offset = /^\[(-?\d+|\*)\]/.exec(suffix);
  if (!offset) return base + suffix;
  const element = /\[(-?\d+|\*)\]$/.exec(base), tail = suffix.slice(offset[0].length);
  if (!element) return offset[1] === '0' ? base + tail : base + offset[0] + tail;
  const sum = element[1] === '*' || offset[1] === '*' ? '*' : Number(element[1]) + Number(offset[1]);
  return base.slice(0, element.index) + '[' + (Number.isSafeInteger(sum) ? sum : '*') + ']' + tail;
}
function coalesceObjects(objects: ReadonlySet<string>): ReadonlySet<string> {
  if (objects.size < 2) return objects;
  let wildcards: string[] | undefined;
  for (const object of objects) if (object.includes('[*]')) (wildcards ??= []).push(object);
  if (!wildcards) return objects;
  const patterns = wildcards.map(object => ({ object,
    pattern: new RegExp('^' + object.split('[*]').map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\[[^\\]]+\\]') + '$') }));
  return new Set([...objects].filter(object => !patterns.some(other => other.object !== object && other.pattern.test(object))));
}
const projectCache = new WeakMap<object, { inputs: FileAnalysis[]; results: FileAnalysis[]; analyzeCallbacks: boolean; storageLimit: number; memoryLimited?: boolean; progress?: CallbackProgress }>();
const callbackCancelled = 'Callback analysis cancelled; targets may be incomplete. Resume local analysis to retry.';
const callbackMemoryLimit = 'Callback analysis memory budget reached; targets may be incomplete. Narrow Include/Exclude scope.';
const fileCaches = new WeakMap<object, WeakMap<FileAnalysis, { fingerprint: string; result: FileAnalysis }>>();
// Paged references should not remain in the heap as duplicate JSON strings.
const fingerprintOf = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export function clearPointerCache(owner: object) { projectCache.delete(owner); fileCaches.delete(owner); }
const arrayIndices = new WeakMap<Map<string, Value>, Map<string, Set<string>>>();
const objectSlots = new WeakMap<Map<string, Value>, Map<string, Set<string>>>();
function registerObject(index: Map<string, Set<string>>, key: string) {
  for (let n = key.indexOf('#') + 1; n < key.length; n++) if (key[n] === '.' || key[n] === '[') {
    const root = key.slice(0, n), entries = index.get(root) ?? new Set<string>();
    entries.add(key); index.set(root, entries);
  }
}
function registerIndices(index: Map<string, Set<string>>, key: string) {
  if (!key.includes('[')) return;
  for (const match of key.matchAll(/\[[^\]]+\]/g)) {
    const root = key.slice(0, match.index), entries = index.get(root) ?? new Set<string>();
    entries.add(match[0]); index.set(root, entries);
  }
}
function memorySet(memory: Map<string, Value>, key: string, value: Value) {
  if (!memory.has(key)) {
    const arrays = arrayIndices.get(memory); if (arrays) registerIndices(arrays, key);
    const objects = objectSlots.get(memory); if (objects) registerObject(objects, key);
  }
  memory.set(key, value);
}
function children(memory: Map<string, Value>, root: string) {
  let index = objectSlots.get(memory);
  if (!index) { index = new Map(); for (const key of memory.keys()) registerObject(index, key); objectSlots.set(memory, index); }
  return index.get(root);
}
function descendants(memory: Map<string, Value>, root: string): string[] {
  const result = memory.has(root) ? [root] : [];
  const nested = children(memory, root);
  if (nested) for (const slot of nested) result.push(slot);
  return result;
}
function knownIndices(memory: Map<string, Value>, root: string): ReadonlySet<string> {
  let index = arrayIndices.get(memory);
  if (!index) { index = new Map(); for (const key of memory.keys()) registerIndices(index, key); arrayIndices.set(memory, index); }
  return index.get(root) ?? empty.objects;
}
// Values are immutable: empty containers and unchanged facts can be shared.
const empty: Value = { targets: new Map(), objects: new Set(), params: new Set(), numbers: new Set(), unknown: false, nil: false, evidence: [], reasons: [] };
const blank = (): Value => empty;
const unknown = (reason: string): Value => ({ ...blank(), unknown: true, reasons: [reason] });
const unboundParameter = (reason: string): Value => ({...unknown(reason), unbound:true});
const aliasWorkLimit = 'Callback alias work limit reached; targets may be incomplete';
const contextReason = 'Callback context may be forwarded by an unindexed implementation';
const unknownName = 'Unknown value: ';
const incompleteAlias: Value = { ...unknown(aliasWorkLimit), aliasLimited: true };
const missingWrite = 'Shared storage may have changed in a partially analyzed function';
const missingSupply: Value = { ...unknown('A partially analyzed caller may supply another value'), omittedSupply: true };
function withAliasUncertainty(value: Value, source: Pick<Value, 'aliasLimited' | 'shared' | 'omittedSupply'>): Value {
  if (source.omittedSupply && !value.omittedSupply) value = union(missingSupply, value);
  if (source.aliasLimited && !value.aliasLimited) value = union(incompleteAlias, value);
  return source.shared && !value.shared ? {...value, shared: true} : value;
}
const frames = (items: Evidence[]) => items.filter((item, i) => items.findIndex(other => other.location.uri === item.location.uri && other.location.start === item.location.start && other.reason === item.reason) === i).slice(-8);
function mergeLoopInputs(a: Value['loopInputs'], b: Value['loopInputs']) {
  if (!a || a === b) return b;
  if (!b) return a;
  const combined = new Set([...a, ...b]);
  return combined.size <= 64 ? combined : new Set([{changing:true}]);
}
// A field or element depends on which object or index was selected, even
// when the current contents of the selected slot are a definite null.
function selectedValue(value: Value, base: Value, index?: Value) {
  if (!base.loopInputs && !index?.loopInputs) return value;
  return {...value, loopInputs:mergeLoopInputs(value.loopInputs, mergeLoopInputs(base.loopInputs, index?.loopInputs))};
}
function union(...values: Value[]): Value {
  if (!values.length) return empty;
  const first = values[0];
  // Evidence/reasons are already normalized. Preserve the candidate cap for
  // freshly constructed object sets before reusing an immutable value.
  if (values.every(value => value === first) && first.targets.size <= 64 && first.objects.size <= 64 && first.params.size <= 64 && first.numbers.size <= 64) return first;
  let targets: Map<string, Evidence[]> | undefined, objects: Set<string> | undefined, params: Set<string> | undefined, numbers: Set<number> | undefined;
  let loopInputs: ReadonlySet<LoopInput> | undefined;
  let unknown = false, nil = false, aliasLimited = false, shared = false, omittedSupply = false, unbound = false;
  const evidence: Evidence[] = [], reasons: string[] = [];
  for (const value of values) {
    if (value.targets.size) targets ??= new Map();
    for (const [id, chain] of value.targets) {
      if (targets!.has(id) || targets!.size < 64) targets!.set(id, frames([...(targets!.get(id) ?? []), ...chain]));
      else { unknown = true; reasons.push('Target limit: 64 candidates'); }
    }
    if (value.objects.size) objects ??= new Set();
    if (value.params.size) params ??= new Set();
    if (value.numbers.size) numbers ??= new Set();
    for (const [target, source] of [[objects, value.objects], [params, value.params], [numbers, value.numbers]] as const) {
      for (const key of source) {
        if (target!.size < 64 || (target as Set<string | number>).has(key)) (target as Set<string | number>).add(key);
        else { unknown = true; if (target === objects) aliasLimited = true; reasons.push('Alias/value limit: 64 candidates'); }
      }
    }
    unknown ||= value.unknown; nil ||= value.nil;
    if (value.loopInputs) loopInputs = mergeLoopInputs(loopInputs, value.loopInputs);
    aliasLimited ||= value.aliasLimited === true;
    shared ||= value.shared === true;
    omittedSupply ||= value.omittedSupply === true;
    unbound ||= value.unbound === true;
    evidence.push(...value.evidence); reasons.push(...value.reasons);
  }
  return { targets: targets ?? empty.targets, objects: coalesceObjects(objects ?? empty.objects), params: params ?? empty.params, numbers: numbers ?? empty.numbers,
    unknown, nil, loopInputs, aliasLimited, shared, omittedSupply, unbound, evidence: frames(evidence), reasons: [...new Set(aliasLimited ? [aliasWorkLimit, ...reasons] : reasons)].slice(0, 8) };
}
function evidence(value: Value, frame: Evidence): Value {
  const out = union(value);
  const targets = out.targets.size ? new Map([...out.targets].map(([id, chain]) => [id, frames([...chain, frame])])) : empty.targets;
  return { ...out, targets, evidence: frames([...out.evidence, frame]) };
}
function withContext(value: Value, frame?: Evidence): Value {
  return frame ? evidence(union(unknown(contextReason), value), frame) : value;
}
// Compare the members directly. Keeping a sorted JSON signature for every
// live value duplicates long IDs across callers and propagation rounds.
function containsKeys<T>(a: ReadonlySet<T> | ReadonlyMap<T, unknown>, b: ReadonlySet<T> | ReadonlyMap<T, unknown>) {
  if (a === b) return true;
  if (a.size < b.size) return false;
  for (const key of b.keys()) if (!a.has(key)) return false;
  return true;
}
function containsCandidates(a: Value, b: Value) {
  return containsKeys(a.targets, b.targets) && containsKeys(a.objects, b.objects) &&
    containsKeys(a.params, b.params) && containsKeys(a.numbers, b.numbers);
}
// Convergence depends only on candidate membership and uncertainty.
function sameValue(a: Value, b: Value) {
  return a === b || (a.unknown === b.unknown && a.nil === b.nil && !!a.aliasLimited === !!b.aliasLimited && !!a.shared === !!b.shared && !!a.omittedSupply === !!b.omittedSupply && !!a.unbound === !!b.unbound &&
    a.targets.size === b.targets.size && a.objects.size === b.objects.size &&
    a.params.size === b.params.size && a.numbers.size === b.numbers.size && containsCandidates(a, b));
}
// The candidate keys already match. Retain a new value when the same target
// now has different evidence, an exclusion or a new uncertainty reason.
function sameAnnotations(a: Value, b: Value) {
  const sameItems = <T>(left: readonly T[], right: readonly T[]) =>
    left.length === right.length && left.every((item, i) => item === right[i]);
  if (a.excluded !== b.excluded || !sameItems(a.reasons, b.reasons) || !sameItems(a.evidence, b.evidence)) return false;
  for (const [id, chain] of a.targets) if (!sameItems(chain, b.targets.get(id)!)) return false;
  return true;
}
function covers(a: Value, b: Value) {
  return (!a.excluded || a.excluded === b.excluded) && (!b.unknown || a.unknown) && (!b.nil || a.nil) &&
    (!b.loopInputs || a.loopInputs && containsKeys(a.loopInputs, b.loopInputs)) &&
    (!b.unbound || a.unbound) && (!b.omittedSupply || a.omittedSupply) && (!b.shared || a.shared) && (!b.aliasLimited || a.aliasLimited) && containsCandidates(a, b);
}
const joined = (a: Value, b: Value): Value => a === b || covers(a, b) ? a : covers(b, a) ? b : union(a, b);
const clone = (s: State): State => ({ memory: new Map(s.memory), effects: new Map(s.effects), alive: s.alive, incomplete: s.incomplete,
  regions: s.regions && new Map(s.regions), lastRegion: s.lastRegion, lastWildcard: s.lastWildcard,
  writes: s.writes && new Map(s.writes), omittedRegions: s.omittedRegions && new Map(s.omittedRegions) });
function expressionText(expr: Expr): string {
  if (expr.kind === 'name') return expr.name;
  if (expr.kind === 'member') return expressionText(expr.object) + (expr.arrow ? '->' : '.') + expr.field;
  if (expr.kind === 'index') return expressionText(expr.object) + '[' + (expr.index.kind === 'number' ? expr.index.value : '…') + ']';
  if (expr.kind === 'dereference') return '*' + expressionText(expr.object);
  if (expr.kind === 'cast') return expressionText(expr.object);
  if (expr.kind === 'call') return expressionText(expr.callee) + '(…)';
  return 'indirect expression';
}
// Resolve variant-specific bindings first, then merge equivalent source calls.
function uniqueCalls(refs: ReferenceRecord[]): ReferenceRecord[] {
  const unique: ReferenceRecord[] = [], sites = new Map<string, number>();
  for (const ref of refs) {
    if (ref.kind !== 'call' || !ref.flowKey?.includes(':variant:')) { unique.push(ref); continue; }
    const key = JSON.stringify([ref.flowKey.replace(/:variant:\d+:/, ':'), ref.location.start, ref.targetId ?? ref.name, ref.callKind,
      ref.expansion?.chain.map(frame => frame.name + ':' + frame.location.start)]);
    const previous = sites.get(key);
    if (previous === undefined) { sites.set(key, unique.length); unique.push(ref); continue; }
    const old = unique[previous];
    unique[previous] = { ...old, conditions: [...new Set([...old.conditions, ...ref.conditions])], inference: old.inference && ref.inference ? {
      ...old.inference, incomplete: old.inference.incomplete || ref.inference.incomplete,
      evidence: frames([...old.inference.evidence, ...ref.inference.evidence]), reasons: [...new Set([...old.inference.reasons, ...ref.inference.reasons])]
    } : old.inference };
  }
  return unique.length === refs.length ? refs : unique;
}

// Static may-target propagation. Every produced edge is labelled as inferred.
export function inferPointerCalls(files: FileAnalysis[], memoryPressure?: () => boolean, owner: object = files[0], analyzeCallbacks = true, options: CallbackAnalysisOptions = {}): FileAnalysis[] {
  if (!files.length) { if (owner) clearPointerCache(owner); return files; }
  const storageLimit = options.storageLimit ?? 256;
  const now = options.now ?? (() => performance.now());
  // An explicit work limit must apply even when a previous pass finished.
  const cacheable = !options.preservePropagationLimit && (!options.workBudget || options.workBudget.selective);
  const cached = cacheable ? projectCache.get(owner) : undefined;
  if (cached && (cached.analyzeCallbacks !== analyzeCallbacks || cached.storageLimit !== storageLimit)) clearPointerCache(owner);
  if (cached && !['work','limited','cancelled'].includes(cached.progress?.outcome ?? '') && cached.analyzeCallbacks === analyzeCallbacks && cached.storageLimit === storageLimit && !options.shouldCancel?.() && cached.inputs.length === files.length && files.every((file, n) => file === cached.inputs[n]) &&
    (!cached.memoryLimited || memoryPressure?.())) {
    if (cached.progress) options.onProgress?.({ ...cached.progress, elapsedMs: 0, cached: true });
    return cached.results;
  }
  let fileCache = fileCaches.get(owner);
  if (!fileCache) fileCaches.set(owner, fileCache = new WeakMap());
  const index = new RelationIndex('bindings'); files.forEach(file => index.update(file));
  const outsideScope = new Set(files.filter(file => file.analysisPolicy?.propagateCallbacks === false).map(file => fileKey(file)));
  const budget = options.workBudget;
  const ids = new Set<string>(), localIdentifiers = new Set<string>();
  let weight = options.archivedFlowWeight ?? 0;
  if (analyzeCallbacks) for (const file of files) {
    if (file.analysisPolicy?.propagateCallbacks === false) continue;
    for (const program of file.programs ?? []) {
      ids.add(program.id);
      const locals = localNames(program);
      weight += 1 + locals.length;
      for (const name of locals) localIdentifiers.add(name);
    }
  }
  const functionsTotal = ids.size;
  ids.clear();
  function resolvesVariable(ref: ReferenceRecord) {
    // Member and ID lookups can return a symbol whose name differs from the call text.
    if (!ref.member && !ref.targetId && !ref.macroIds?.length && !index.mayHaveVariable(ref.name)) return false;
    return index.resolveReference(ref).some(symbol => symbol.kind === 'variable');
  }
  function hasIndirectSite() {
    // Reference pages are decoded on demand. Never pin every page for an existence check.
    return files.some(file => mayHaveCalls(file) && file.references.some(ref => ref.kind === 'call' && ref.flowKey &&
      (ref.indirect || localIdentifiers.has(ref.name) || resolvesVariable(ref))));
  }
  const memoryLimited = analyzeCallbacks && memoryPressure?.() === true;
  const directOnly = !analyzeCallbacks || memoryLimited || (!options.shouldCancel?.() && !hasIndirectSite());
  const sparse = !directOnly && budget?.progressive && weight > Math.min(budget.maximum.projectWork, budget.maximum.functionWork);
  const functionArguments = new FunctionArguments(files, index, sparse);
  if (directOnly) {
    const results = files.map(file => {
      options.onFileProgress?.();
      const references = uniqueCalls(file.references), argumentsFound = functionArguments.forFile(fileKey(file));
      const warnings = memoryLimited && file === files[0] ? [callbackMemoryLimit] : [];
      if (references === file.references && !argumentsFound.length && !warnings.length) return file;
      const fingerprint = fingerprintOf(['direct-sites', argumentsFound, warnings]);
      const previous = fileCache!.get(file); if (previous?.fingerprint === fingerprint) return previous.result;
      const result = reviseAnalysis(file, { references, issues: warnings.length ? [...file.issues, ...warnings] : file.issues,
        callbackDiagnostics: warnings.length ? [{ kind: 'memory' as const, stage: 'setup' as const, message: callbackMemoryLimit,
          elapsedMs: 0, scopeElapsedMs: 0, evaluations: 0, scopeEvaluations: 0 }] : undefined,
        functionArguments: argumentsFound.length ? argumentsFound : undefined });
      fileCache!.set(file, { fingerprint, result }); return result;
    });
    const progress: CallbackProgress = { stage: 'setup', elapsedMs: 0, round: 0, maxRounds: 12, functionsDone: 0,
      functionsTotal, evaluations: 0, scopeElapsedMs: 0, scopeEvaluations: 0, outcome: memoryLimited ? 'memory' : 'completed' };
    options.onProgress?.(progress);
    if (cacheable) projectCache.set(owner, { inputs: files, results, analyzeCallbacks, storageLimit, memoryLimited, progress });
    return results;
  }
  const heap = new Map<string, Value>(), summaries = new Map<string, Summary>();
  const started = now();
  let activeSymbol: SymbolRecord | undefined, currentLocation: Location | undefined;
  let stage: CallbackDiagnostic['stage'] = 'setup', evaluations = 0, functionStart = started, functionStartEvaluations = 0;
  let roundNumber = 0, functionsDone = 0, lastProgress = -Infinity;
  function progress(force = false, outcome?: CallbackProgress['outcome']) {
    const at = now();
    const value: CallbackProgress = { stage, elapsedMs: Math.max(0, Math.round(at - started)), round: roundNumber, maxRounds: 12,
      functionsDone, functionsTotal, evaluations, outcome, symbol: activeSymbol?.name,
      scopeElapsedMs: activeSymbol ? Math.max(0, Math.round(at - functionStart)) : 0,
      scopeEvaluations: activeSymbol ? evaluations - functionStartEvaluations : 0,
      callbackRecovery: options.workBudget?.callbackRecovery,
      workBatches: options.workBudget?.progressive ? options.workBudget.batches : undefined };
    if (force || at - lastProgress >= 500) { lastProgress = at; options.onProgress?.(value); }
    return value;
  }
  const details = new Map<string, CallbackDiagnostic>();
  const omitted = new Map<string | undefined, Set<string>>();
  const costs = new Map<string, NonNullable<CallbackDiagnostic['costs']>[number]>();
  const projectNotices = new Set<string>();
  // A truncated mutation may change the caller's view of shared storage.
  // Locally initialized values that never depend on it remain precise.
  const sharedUncertainty = new Set<string>();
  const localUncertainty = new Map<string, Set<string>>();
  function uncertainFunction(reason: string, id = graphScope) {
    if (!id) return;
    let reasons = localUncertainty.get(id);
    if (!reasons) localUncertainty.set(id, reasons = new Set());
    reasons.add(reason);
  }
  function uncertainStorage(reason: string) {
    sharedUncertainty.add(reason);
  }
  function sharedWrite(id: string) {
    const summary = summaries.get(id);
    if (summary && !summary.sharedWrite) { summary.sharedWrite = true; summary.version++; changed = true; }
  }
  let projectIncomplete = false;
  function omitDetail(source: string | undefined, message: string) {
    let messages = omitted.get(source);
    if (!messages) omitted.set(source, messages = new Set());
    messages.add(message);
  }
  function notice(message: string, slots?: number, scoped = false, storage?: () => NonNullable<CallbackDiagnostic['storage']>) {
    const first = !notices.has(message);
    notices.add(message);
    if (!scoped && graphScope && (message === aliasWorkLimit || message.startsWith('Callback region limit') || message.startsWith('Callback caller-context limit'))) {
      uncertainFunction(message);
      uncertainStorage(message);
      sharedWrite(graphScope);
    } else if (!scoped && stage !== 'candidates' && !message.includes('mutation limit')) {
      projectIncomplete = true;
      projectNotices.add(message);
    }
    const location = currentLocation ?? activeSymbol?.location;
    const source = location && locationKey(location);
    const key = `${message}:${stage}:${activeSymbol?.id ?? ''}:${source ?? ''}`;
    if (details.has(key)) return;
    if (first && details.size >= callbackSampleLimit) {
      // Keep an inspectable location and effective budget for each new cause.
      const seen = new Set<string>();
      for (const [oldKey, detail] of details) {
        if (seen.has(detail.message)) {
          omitDetail(detail.location && locationKey(detail.location), detail.message);
          details.delete(oldKey);
          break;
        }
        seen.add(detail.message);
      }
    }
    if (details.size >= callbackSampleLimit) return omitDetail(source, message);
    const at = now();
    const kind: CallbackDiagnostic['kind'] = message.includes('cancelled') ? 'cancelled' : message.includes('memory') ? 'memory' : message.startsWith('Callback analysis budget:') ? 'time'
      : message.includes('work limit') ? 'work' : message.includes('mutation') ? 'mutation' : message.includes('loop') ? 'loop'
      : message.includes('array') ? 'array' : 'propagation';
    details.set(key, { kind, stage, message, symbol: activeSymbol?.name,
      location,
      elapsedMs: Math.max(0, Math.round(at - started)), scopeElapsedMs: activeSymbol ? Math.max(0, Math.round(at - functionStart)) : 0,
      evaluations, scopeEvaluations: activeSymbol ? evaluations - functionStartEvaluations : 0, slots, storage: storage?.() });
    if (options.workBudget) details.get(key)!.work = {project: options.workBudget.usage(), scope: options.workBudget.usage(activeSymbol?.id ?? 'callback-setup'), limits: {...options.workBudget.maximum,
        functionWork: options.workBudget.callbackMaximum(activeSymbol?.id ?? 'callback-setup')},
      batches: options.workBudget.progressive ? options.workBudget.batches : undefined};
  }
  function storageDetail(operation: NonNullable<CallbackDiagnostic['storage']>['operation'], keys: Iterable<string>, omitted: string, retained: number) {
    const label = (slot: string) => {
      const part = formal(slot);
      if (part) return `${index.symbol(part.fn)?.name ?? part.fn}.parameter[${part.index + 1}]${part.suffix}`;
      const root = /^(.*?#\d+)(.*)$/.exec(slot), symbol = root && index.symbol(root[1]);
      return symbol ? `${symbol.location.uri.split('/').pop()}:${symbol.location.line + 1} ${symbol.name}${root![2]}` : slot;
    };
    const sample: string[] = [];
    for (const key of keys) { if (sample.length === 8) break; sample.push(label(key)); }
    return { operation, retained, omitted: label(omitted), sample };
  }
  // Large components need a graph that scales with reachable facts instead
  // of cloning the entire heap and every caller context on each pass.
  localIdentifiers.clear();
  const programs: FlowProgram[] = [], byFunction = new Map<string, FlowProgram[]>();
  if (!sparse) for (const file of files) {
    if (file.analysisPolicy?.propagateCallbacks === false) continue;
    for (const program of file.programs ?? []) {
      programs.push(program);
      const list = byFunction.get(program.id) ?? [];
      list.push(program); byFunction.set(program.id, list);
    }
  }
  const parameterLayouts = new Map<string, ReturnType<RelationIndex['layout']>[]>();
  const returnStorage = new Map<string, boolean>();
  if (!sparse) for (const [id, list] of byFunction) {
    // The locals getter may load a page shared by several programs.
    const locals = list[0].params.length ? list[0].locals : [];
    parameterLayouts.set(id, list[0].params.map(id => {
      const local = locals.find(local => local.id === id)!;
      return index.layout({ ...local, kind: 'variable', definition: true, storage: 'local', conditions: [], pointer: false, extent: local.location });
    }));
    const symbol = index.symbol(id), layouts = symbol ? index.layout(symbol) : [];
    returnStorage.set(id, layouts.some(layout => layout.layers.slice(1).length > 0 || layout.fields.length > 0));
  }
  const parameterInfo = new Map<string, { fn: string; index: number }>();
  const observations = new Map<string, Observation>(), notices = new Set<string>();
  const argumentObservations = new Map<string, ArgumentObservation>();
  let changed = false, steps = 0;
  let timedOut = false, checks = 0;
  function expired(force = false) {
    if (!timedOut && options.shouldCancel?.()) { timedOut = true; notice(callbackCancelled); }
    if (!timedOut && (force || (++checks & 255) === 0)) {
      if (memoryPressure?.()) { timedOut = true; notice(callbackMemoryLimit); }
      if (options.onProgress) progress();
    }
    return timedOut;
  }
  interface Dependencies { heap: Map<string, Value | undefined>; functions: Map<string, number>; shapes: Map<string, number>; regions: Map<string, number>; observations: Set<string>; arguments: Set<string> }
  // Many callers read exactly the same slots. Retain one immutable snapshot
  // per observed version, without a hash table or copied key per caller.
  function snapshots<T>() {
    const latest = new Map<string, [string, T]>();
    return (reads: Map<string, T>, exhausted?: boolean) => {
      const result: [string, T][] = [];
      if (!exhausted) for (const [key, value] of reads) {
        let pair = latest.get(key);
        if (!pair || pair[1] !== value) latest.set(key, pair = [key, value]);
        result.push(pair);
      }
      return result;
    };
  }
  const heapReads = snapshots<Value | undefined>(), regionReads = snapshots<number>();
  const shapeReads = snapshots<number>(), functionReads = snapshots<number>();
  function snapshot(reads: Dependencies, exhausted?: boolean) {
    return { heap: heapReads(reads.heap, exhausted), regions: regionReads(reads.regions, exhausted),
      shapes: shapeReads(reads.shapes, exhausted), functions: functionReads(reads.functions, exhausted) };
  }
  const completed = new Map<string, { dependencies: ReturnType<typeof snapshot>; observations: Map<string, Observation>; arguments: Map<string, ArgumentObservation> }>();
  let dependencies: Dependencies | undefined;
  // A function ID tracks its writes. Inputs and return values change
  // independently, so only consumers of those values subscribe to them.
  const valueVersions = new Map<string, number>();
  const dependencyVersion = (id: string) => summaries.get(id)?.version ?? valueVersions.get(id) ?? 0;
  const depend = (id: string) => {
    if (dependencies && !dependencies.functions.has(id)) dependencies.functions.set(id, dependencyVersion(id));
  };
  const heapValue = (key: string) => { const value = heap.get(key); if (dependencies && !dependencies.heap.has(key)) dependencies.heap.set(key, value); return value; };
  const heapShapes = new Map<string, number>();
  const heapShape = (root: string) => {
    if (!dependencies || dependencies.shapes.has(root)) return;
    // A shape version is only observed relative to a first read. Initializing
    // an array before any reads needs no version entry for each element.
    if (!heapShapes.has(root)) heapShapes.set(root, 0);
    dependencies.shapes.set(root, heapShapes.get(root)!);
  };
  const heapRegions = new Set<string>(), regionPatterns = new Map<string, RegExp>();
  interface RegionNode { root?: string; children: Map<string, RegionNode>; version?: number }
  interface RegionIndex extends RegionNode { matches: Map<string, {version: number; roots: string[]}> }
  const regionRoots = new WeakMap<object, RegionIndex>();
  const regionPaths = new Map<string, readonly string[]>();
  let stamp = 0;
  const opaqueReason = 'Call may modify this storage; callback bytes are not resolved';
  function storageRoot(slot: string) {
    const path = regionPaths.get(slot); if (path) return path[0];
    for (let n = slot.indexOf('#') + 1; n < slot.length; n++) if (slot[n] === '.' || slot[n] === '[') return slot.slice(0, n);
    return slot;
  }
  function regionPath(slot: string) {
    const previous = regionPaths.get(slot); if (previous) return previous;
    const root = storageRoot(slot);
    const path = [root, ...Array.from(slot.slice(root.length).matchAll(/\.[^.\[]+|\[[^\]]+\]/g), match => match[0])];
    // Keep only immutable path syntax, bounded and local to this analysis run.
    if (regionPaths.size >= 8192) regionPaths.clear();
    regionPaths.set(slot, path); return path;
  }
  function registerRegion(regions: object, root: string) {
    const index = regionRoots.get(regions); if (!index) return;
    let node: RegionNode = index;
    for (const part of regionPath(root)) {
      let child = node.children.get(part);
      if (!child) node.children.set(part, child = { children: new Map() });
      if (node === index) child.version = (child.version ?? 0) + 1;
      node = child;
    }
    node.root = root;
  }
  // A single expression can traverse a large cyclic graph. Charge the same
  // per-function budget for its inner work and stop at the function boundary.
  const graphLimit = {};
  let graphScope: string | undefined;
  let finalReads: number | undefined;
  const allowBatch = () => !expired(true);
  function chargeGraph(units: number) {
    const budget = options.workBudget;
    if (finalReads !== undefined && budget) {
      if (units > finalReads) throw graphLimit;
      finalReads -= units;
      budget.consumeProject(units, 'callbacks');
      return;
    }
    if (!units || !graphScope || !budget) return;
    if (budget.exhausted(graphScope)) throw graphLimit;
    const result = budget.consume(graphScope, units, 'callbacks', allowBatch);
    if (result === 'stopped') throw graphLimit;
    if (result === 'ok') return;
    if (result === 'project-limit') { timedOut = true; notice('Callback project work limit reached'); }
    else notice('Callback function work limit reached', undefined, true);
    throw graphLimit;
  }
  function matchingRegions(regions: Set<string> | Map<string, unknown>, slot: string): string[] {
    if (!regions.size) return [];
    // A root has no wildcard ancestors. A local map often has hundreds of
    // entries and is discarded after one branch, so avoid indexing it here.
    if (storageRoot(slot) === slot) return regions.has(slot) ? [slot] : [];
    let index = regionRoots.get(regions);
    if (!index) {
      regionRoots.set(regions, index = { children: new Map(), matches: new Map() });
      for (const root of regions.keys()) registerRegion(regions, root);
    }
    // Cache only the matching paths. A second write to the same region
    // changes its ordering stamp, which rawRead still observes on each read.
    const base = index.children.get(storageRoot(slot));
    if (!base) return [];
    const version = base.version!, cached = index.matches.get(slot);
    if (cached?.version === version) return cached.roots;
    const matches = base.root ? [base.root] : [];
    let nodes = [base];
    const path = regionPath(slot);
    for (let i = 1; i < path.length; i++) {
      const part = path[i];
      chargeGraph(nodes.length);
      const next: RegionNode[] = [];
      for (const node of nodes) {
        const exact = node.children.get(part), wildcard = part.startsWith('[') && part !== '[*]' ? node.children.get('[*]') : undefined;
        if (exact) next.push(exact);
        if (wildcard) next.push(wildcard);
      }
      for (const node of next) if (node.root) matches.push(node.root);
      nodes = next;
      if (!nodes.length) break;
    }
    if (index.matches.size >= 4096) index.matches.clear();
    index.matches.set(slot, {version, roots: matches});
    return matches;
  }
  function containsRegion(root: string, slot: string) {
    if (slot === root || ((slot[root.length] === '.' || slot[root.length] === '[') && slot.startsWith(root))) return true;
    if (!root.includes('[*]')) return false;
    let pattern = regionPatterns.get(root);
    if (!pattern) {
      pattern = new RegExp('^' + root.split('[*]').map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\[[^\\]]+\\]') + '(?:$|\\.|\\[)');
      regionPatterns.set(root, pattern);
    }
    return pattern.test(slot);
  }
  function localSlot(slot: string, locals: Context['locals']) {
    // Local declarations are keyed by their base ID, before any field or subscript.
    if (!locals.size) return false;
    const declaration = locals.get(storageRoot(slot));
    return !!declaration && !declaration.persistent;
  }
  // Values are immutable. Repeated uncertain reads of the same value can
  // share its candidate sets without caching the region or write ordering.
  const opaqueValues = new WeakMap<Value, Value>();
  const skippedWrites = new Set<string>();
  const skippedValues = new WeakMap<Value, Value>();
  function skippedWrite(root: string) {
    if (skippedWrites.has(root)) return;
    skippedWrites.add(root); registerRegion(skippedWrites, root);
  }
  // Remember provenance instead of re-running all callers on receipt of an
  // oversized write summary. Apply the uncertainty when publishing the edge.
  const sharedValues = new WeakMap<Value, Value>();
  function fromShared(value: Value) {
    if (value.shared) return value;
    let shared = sharedValues.get(value);
    if (!shared) { shared = {...value, shared: true}; sharedValues.set(value, shared); }
    return shared;
  }
  function possiblyModified(value: Value, skipped = false) {
    const cache = skipped ? skippedValues : opaqueValues;
    let result = cache.get(value);
    if (!result) {
      result = union(value, unknown(skipped ? missingWrite : opaqueReason));
      cache.set(value, result);
    }
    return result;
  }
  function rawRead(slot: string, state: State): Value | undefined {
    chargeGraph(1);
    const local = state.memory.get(slot);
    if (local && currentWrite(state, slot)) {
      // Before the first caller supplies its arguments, two writes to the
      // same field may alias. Do not publish a provisional target to the heap.
      const part = state.effects.size > 1 && formal(slot);
      if (part && part.suffix.startsWith('.') && !summaries.get(part.fn)?.params[part.index]) {
        depend(part.token);
        const count = parameterLayouts.get(part.fn)?.length ?? 0;
        for (let i=0; i<count; i++) if (i !== part.index && state.effects.has(paramRoot(part.fn,i)+part.suffix))
          return unboundParameter('Waiting for callback argument aliases');
      }
      return local;
    }
    const written = state.writes?.get(slot)?.stamp ?? 0;
    let uncertain = false;
    if (state.regions) for (const root of matchingRegions(state.regions, slot)) {
      const invalidated = state.regions.get(root)!;
      if (invalidated.stamp > written && containsRegion(root, slot)) {
        if ((invalidated.definiteStamp ?? 0) > written) return unknown(opaqueReason);
        uncertain = true;
      }
    }
    if (state.omittedRegions) for (const root of matchingRegions(state.omittedRegions, slot))
      if (containsRegion(root, slot)) uncertain = true;
    // Only an omitted write to this slot can justify a second pass.
    // Unrelated opaque calls must not bring back earlier assignments.
    const skipped = () => matchingRegions(skippedWrites, slot).some(root => containsRegion(root, slot));
    if (local) return uncertain ? possiblyModified(local, skipped()) : local;
    const matching = matchingRegions(heapRegions, slot);
    if (dependencies && !dependencies.regions.has(slot)) dependencies.regions.set(slot, matching.length);
    if (matching.some(root => containsRegion(root, slot))) uncertain = true;
    const value = heapValue(slot);
    return uncertain ? possiblyModified(value ?? defaultValue(slot), skipped()) : value && fromShared(value);
  }
  // Retain omitted effects as uncertainty only, without expanding the traversal
  // or ordered-region budgets. If this bounded record fills too, fall back to
  // project uncertainty rather than silently discarding an affected object.
  function omitRegion(root: string, state: State, exported = true) {
    state.omittedRegions ??= new Map();
    const previous = state.omittedRegions.has(root);
    if (!previous && state.omittedRegions.size >= storageLimit) { projectIncomplete = true; return; }
    state.omittedRegions.set(root, exported || state.omittedRegions.get(root) === true);
    if (!previous) registerRegion(state.omittedRegions, root);
  }
  // The context only accounts for traversal space. Keep full object paths as
  // keys, but let small supplies share the last of the 64 caller allowances.
  const pooled = '\0pooled';
  function accountingContext(counts: ReadonlyMap<string | undefined, unknown>, context?: string) {
    return context !== undefined && !counts.has(context) && counts.size >= 64 ? pooled : context;
  }
  const callerLimit = `Callback caller-context limit: ${storageLimit} pooled objects; targets may be incomplete`;
  const regionCounts = new WeakMap<Map<string, OrderedChange>, Map<string | undefined, number>>();
  const hiddenBases = new WeakMap<Map<string, OrderedChange>, Set<string>>();
  function canHideLinks(state: State, root: string) {
    const regions = state.regions;
    if (!regions?.size) return false;
    let hidden = hiddenBases.get(regions);
    if (!hidden) {
      hidden = new Set();
      for (const [slot, change] of regions) if (change.definiteStamp) hidden.add(storageRoot(slot));
      hiddenBases.set(regions, hidden);
    }
    return hidden.has(storageRoot(root));
  }
  function markRegion(root: string, state: State, definite: boolean, exported = true, shallow = false, context?: string) {
    state.regions ??= new Map(); state.writes ??= new Map();
    const previous = state.regions.get(root);
    exported ||= previous?.exported === true;
    context = exported ? undefined : previous?.context ?? context;
    let counts = regionCounts.get(state.regions);
    if (!counts) {
      counts = new Map([[undefined, 0]]);
      for (const change of state.regions.values()) counts.set(change.context, (counts.get(change.context) ?? 0) + 1);
      regionCounts.set(state.regions, counts);
    }
    context = accountingContext(counts, context);
    const adding = !previous || previous.context !== context;
    if (adding && (counts.get(context) ?? 0) >= storageLimit) {
      state.incomplete = true; omitRegion(root, state, exported);
      notice(context === pooled ? callerLimit : `Callback region limit: ${storageLimit} reachable objects; targets may be incomplete`, undefined, true,
        () => storageDetail('ordered-region', [...state.regions!].filter(([, change]) => change.context === context).map(([key]) => key), root, counts!.get(context) ?? 0)); return;
    }
    if (adding) {
      if (previous) {
        const remaining = counts.get(previous.context)! - 1;
        if (!remaining && previous.context !== undefined) counts.delete(previous.context);
        else counts.set(previous.context, remaining);
      }
      counts.set(context, (counts.get(context) ?? 0) + 1);
    }
    const latest = state.lastRegion = ++stamp;
    // A later possible write cannot restore values removed by an earlier definite write.
    const definiteStamp = definite ? latest : previous?.definiteStamp;
    if (definite) hiddenBases.get(state.regions)?.add(storageRoot(root));
    state.regions.set(root, { stamp: latest, definite: definiteStamp !== undefined, definiteStamp,
      exported, context, shallow: shallow && previous?.shallow !== false });
    if (!previous) registerRegion(state.regions, root);
  }
  // Only addresses can reach additional storage. Concrete and wildcard
  // elements can supply one another, so index the entire array field family.
  const arrayAddresses = new Set<string>(), wildcardAddresses = new Set<string>();
  function outgoing(key: string, value?: Value) {
    // Container initializers store their own slot as an address. Following
    // that address can never enqueue another object.
    const links = value?.objects;
    return !!links?.size && (links.size !== 1 || !links.has(key));
  }
  const arrayFamily = (slot: string) => slot.replace(/\[[^\]]+\]/g, '[*]');
  interface PointerFields { version: number; keys: string[]; links?: { roots: string[]; edges: number } }
  const pointerFields = new Map<string, PointerFields>();
  // Bound the extra adjacency lists across the whole derivation. Filling
  // the cache only disables reuse, never the underlying traversal.
  const maxCachedLinks = 65_536;
  let cachedLinks = 0;
  function reachableFields(memory: Map<string, Value>, root: string) {
    if (root.includes('[*]')) {
      // An address such as &rows[0].cells[i] can reach pointer fields
      // recorded only under concrete elements. Keep fixed indices and
      // member names intact, even when storage also has wildcard writes.
      const parent = root.slice(0, root.indexOf('[', root.indexOf('#') + 1));
      const candidates = descendants(memory, parent), pattern = regionPath(root);
      chargeGraph(Math.ceil(candidates.length / 32));
      const projected = new Set<string>();
      candidate: for (const key of candidates) {
        const links = memory.get(key)!.objects;
        if (!links.size || (links.size === 1 && links.has(key))) continue;
        const path = regionPath(key);
        if (path.length < pattern.length) continue;
        let parts: string[] | undefined;
        for (let i = 1; i < pattern.length; i++) {
          if (pattern[i] === path[i] || (pattern[i] === '[*]' && path[i].startsWith('['))) continue;
          if (path[i] !== '[*]' || !pattern[i].startsWith('[')) continue candidate;
          (parts ??= [...path])[i] = pattern[i];
        }
        projected.add(parts ? parts.join('') : key);
      }
      return [...projected];
    }
    const keys = descendants(memory, root);
    if (!/\[-?\d/.test(root)) return keys;
    // A wildcard assignment may be the sole record for an uninitialized
    // element. Read its field through the concrete path so a newer strong
    // write to that element can still mask the wildcard.
    const projected = new Set(keys);
    for (const pattern of wildcardPatterns(root)) for (const key of descendants(memory, pattern))
      if (memory.get(key)!.objects.size) projected.add(root + key.slice(pattern.length));
    return [...projected];
  }
  function heapPointerFields(root: string, overlay: boolean): PointerFields {
    const firstIndex = root.indexOf('[', root.indexOf('#') + 1);
    const parent = firstIndex < 0 ? root : root.slice(0, firstIndex);
    heapShape(parent);
    // A local write can provide an address to a shared element. Retain
    // wildcard reads whenever this part of storage has a local overlay.
    if (!dependencies || overlay)
      return {version: -1, keys: reachableFields(heap, root).filter(key => key.includes('[') || heap.get(key)!.objects.size)};
    const version = heapShapes.get(parent)!;
    const previous = pointerFields.get(root);
    if (previous?.version === version) return previous;
    const keys = reachableFields(heap, root).filter(key => {
      const value = heap.get(key);
      if (!key.includes('[')) return !!value?.objects.size;
      if (firstIndex >= 0) return !!value?.objects.size || arrayAddresses.has(arrayFamily(key));
      if (outgoing(key, value)) return true;
      // A concrete slot cannot borrow a sibling's address. Only a wildcard
      // can supply it, unless the slot itself is a wildcard projection.
      return (key.includes('[*]') ? arrayAddresses : wildcardAddresses).has(arrayFamily(key));
    });
    const entry = {version, keys};
    // A bounded traversal can throw before the replacement is ready.
    cachedLinks -= previous?.links?.roots.length ?? 0;
    pointerFields.set(root, entry);
    return entry;
  }
  function pointees(key: string, state: State) {
    if (key.includes('[')) return read(key, state).objects;
    const value = state.memory.get(key) ?? heapValue(key);
    if (!value?.objects.size) return empty.objects;
    // Possible writes only add uncertainty. A definite write after the
    // last assignment can actually hide the address.
    if (state.regions) {
      const written = state.writes?.get(key)?.stamp ?? 0;
      for (const root of matchingRegions(state.regions, key)) {
        if ((state.regions.get(root)!.definiteStamp ?? 0) > written && containsRegion(root, key)) return empty.objects;
      }
    }
    return value.objects;
  }
  // Immutable address sets can be reached through many different fields.
  // Strip the address marker once; the write order and scope remain per call.
  const destinations = new WeakMap<ReadonlySet<string>, ReadonlySet<string>>();
  function physicalObjects(addresses: ReadonlySet<string>) {
    if (!addresses.size) return addresses;
    let slots = destinations.get(addresses);
    if (!slots) {
      slots = addresses;
      for (const address of addresses) if (address.endsWith('@')) {
        const normalized = new Set<string>();
        for (const path of addresses) normalized.add(physical(path));
        slots = normalized;
        break;
      }
      destinations.set(addresses, slots);
    }
    return slots;
  }
  function invalidate(roots: Iterable<string>, state: State, ctx: Context, definite = true, shallow = false,
    exportedPaths = new Map<string, boolean>()) {
    const pending: { root: string; definite: boolean; exported: boolean; context?: string }[] = [];
    const seen = new Map<string | undefined, Set<string>>([[undefined, new Set()]]);
    const callerPaths = new Map<string, boolean>();
    function enqueue(root: string, definite: boolean, exported: boolean, context?: string, parent?: string) {
      const paths = exported ? exportedPaths : callerPaths;
      const earlier = paths.get(root);
      // A definite path can strengthen a possible one. Repeated paths of
      // equal strength must not fill the queue on a densely linked graph.
      if (earlier === true || (earlier === false && !definite) || ignoredStorage.has(root)) return;
      if (parent !== undefined && containsRegion(parent, root)) return;
      if (!exported) context ??= storageRoot(root);
      paths.set(root, definite);
      pending.push({ root, definite, exported, context });
    }
    for (const root of roots) enqueue(physical(root), definite, true);
    // Find pointees before invalidating the slots containing their addresses.
    let affected = 0;
    for (let n = 0; n < pending.length; n++) {
      if (expired()) { state.incomplete = true; return; }
      const { root, definite: pathDefinite, exported } = pending[n];
      const context = pending[n].context = accountingContext(seen, pending[n].context);
      let visited = seen.get(context);
      if (!visited) {
        visited = new Set(); seen.set(context, visited);
      }
      visited.add(root);
      if (visited.size > storageLimit) { state.incomplete = true; notice(context === pooled ? callerLimit : `Callback region limit: ${storageLimit} reachable objects; targets may be incomplete`, undefined, false,
        () => storageDetail('reachable-regions', pending.slice(0, affected).filter(item => item.context === context).map(item => item.root), root, visited!.size - 1)); break; }
      affected++;
      const aliases = shallow || root.startsWith('$arg:') ? objects(root) : undefined;
      if (aliases?.aliasLimited) notice(aliasWorkLimit);
      if (!shallow) {
        const base = storageRoot(root);
        const overlay = state.memory.has(base) || !!children(state.memory, base);
        const local = overlay ? reachableFields(state.memory, root) : undefined;
        const bracket = root.indexOf('[', root.indexOf('#') + 1);
        const shared = heapPointerFields(root, !!local?.length ||
          (overlay && bracket >= 0 && knownIndices(state.memory, root.slice(0, bracket)).size > 0));
        // Only direct outgoing links are reusable. Follow them in this
        // caller's order, applying its own strength, context and path limits.
        const reusable = budget?.selective && shared.version >= 0 &&
          shared.keys.length > 0 && !canHideLinks(state, root);
        if (reusable && shared.links) {
          // Charge full fan-out on first expansion. A second table can
          // already be covered in this walk, at equal or greater strength.
          const {roots, edges} = shared.links;
          const paths = exported ? exportedPaths : callerPaths;
          if (edges > roots.length && roots.every(slot => pathDefinite ? paths.get(slot) === true : paths.has(slot))) {
            chargeGraph(1 + roots.length);
          } else {
            chargeGraph(1 + edges);
            for (const object of roots) enqueue(object, pathDefinite, exported, context, root);
          }
        } else {
          const capacity = Math.min(storageLimit, maxCachedLinks - cachedLinks);
          let outgoing = reusable && capacity > 0 ? new Set<string>() : undefined;
          let edges = 0;
          chargeGraph(1 + (local?.length ?? 0) + shared.keys.length);
          for (const key of local?.length ? new Set([...local, ...shared.keys]) : shared.keys) {
            if (expired()) { state.incomplete = true; return; }
            const links = pointees(key, state);
            chargeGraph(links.size);
            edges += links.size;
            for (const object of physicalObjects(links)) if (object !== key) {
              outgoing?.add(object);
              if (outgoing && outgoing.size > capacity) outgoing = undefined;
              enqueue(object, pathDefinite, exported, context, root);
            }
          }
          if (outgoing) {
            shared.links = {roots: [...outgoing], edges};
            cachedLinks += outgoing.size;
          }
        }
      }
      if (aliases) {
        const actuals = shallow ? new Set([...aliases.objects].map(byteDestination)) : physicalObjects(aliases.objects);
        const actualDefinite = pathDefinite && !aliases.aliasLimited && actuals.size === 1;
        // Actual supplies help analyze this function without exporting changes to other callers' objects.
        for (const path of actuals) if (path !== root)
          enqueue(path, actualDefinite, false, context);
      }
    }
    for (let n = 0; n < affected; n++) {
      const { root, definite: pathDefinite, exported, context } = pending[n];
      markRegion(root, state, pathDefinite, exported, shallow, context);
      if (exported && !root.startsWith('$arg:') && !localSlot(root, ctx.locals) && !heapRegions.has(root)) {
        heapRegions.add(root); registerRegion(heapRegions, root); changed = true;
      }
    }
  }
  if (!sparse) for (const [id, list] of byFunction) {
    summaries.set(id, { params: [], returns: blank(), effects: new Map(), regions: new Map(), version: 0 });
    list[0].params.forEach((_, n) => parameterInfo.set(id + ':param:' + n, { fn: id, index: n }));
  }
  const paramRoot = (fn: string, n: number) => '$arg:' + fn + ':param:' + n;
  const defaultValue = (slot: string): Value => {
    const parameter = formal(slot);
    if (parameter) depend(parameter.token);
    if (parameter && !summaries.get(parameter.fn)?.params[parameter.index])
      return unboundParameter(`Argument ${parameter.index + 1} to ${index.symbol(parameter.fn)?.name ?? 'function'} has no indexed supply`);
    return unknown('Value is uninitialized or not known from indexed code');
  };
  function put(target: Map<string, Value>, key: string, value: Value) {
    const old = target.get(key); if (old && covers(old, value)) return;
    const next = old ? union(old, value) : value;
    if (!old || !sameValue(old, next)) changed = true;
    // Repeating an already omitted candidate can produce a fresh union with
    // exactly the same facts. Preserve its identity for dependency snapshots.
    else if (sameAnnotations(old, next)) return;
    const firstAddress = target === heap && !old?.objects.size && next.objects.size > 0;
    if (firstAddress && key.includes('[')) {
      arrayAddresses.add(arrayFamily(key));
      if (key.includes('[*]')) wildcardAddresses.add(arrayFamily(key));
    }
    if (target === heap && heapShapes.size && (!old || firstAddress ||
        (budget?.selective ? !containsKeys(old.objects, next.objects) || old.objects.size !== next.objects.size
          : outgoing(key, next) && !outgoing(key, old)))) {
      // A second pointer in an existing field also changes its outgoing
      // links. Invalidate only readers of this field or its ancestors.
      let root = '';
      for (const part of regionPath(key)) {
        root += part;
        const version = heapShapes.get(root);
        if (version !== undefined) {
          heapShapes.set(root, version + 1);
        }
      }
    }
    memorySet(target, key, next);
  }
  let parameterRevision = 0;
  const materialized = new WeakMap<Value, { revision: number; value: Value; supplies: Set<string> }>();
  function materialize(value: Value, reads?: Set<string>): Value {
    if (!value.params.size) return value;
    const previous = materialized.get(value);
    if (previous && (previous.revision === parameterRevision || unchangedSupplies(previous.supplies, previous.revision))) {
      previous.revision = parameterRevision;
      for (const token of previous.supplies) { depend(token); reads?.add(token); }
      return previous.value;
    }
    let result = { ...union(value), params: empty.params };
    const pending = [...value.params].map(token => ({ token, depth: 0 })), seen = new Set<string>(), supplies = new Set<string>();
    for (let n = 0; n < pending.length; n++) {
      const { token, depth } = pending[n];
      if (seen.has(token)) continue; seen.add(token);
      if (depth > 24 || seen.size > 256) { result = union(result, unknown('Callback propagation depth/work limit')); break; }
      const info = parameterInfo.get(token), arg = info && summaries.get(info.fn)?.params[info.index];
      if (info) { supplies.add(token); depend(token); reads?.add(token); }
      if (arg) {
        const part = { ...union(arg), params: empty.params }; result = union(result, part);
        for (const next of arg.params) if (!seen.has(next)) pending.push({ token: next, depth: depth + 1 });
      } else result = union(result, unboundParameter('No indexed caller supplies this callback'));
      if (info && index.symbol(info.fn)?.storage !== 'static') result = union(result, unknown('Other callers may supply a different argument'));
    }
    if (!result.targets.size && seen.size) result = union(result, unboundParameter('No concrete indexed callback target'));
    materialized.set(value, { revision: parameterRevision, value: result, supplies }); return result;
  }
  // Parameter paths are immutable within this analysis. Caller supplies are not.
  const formals = new Map<string, { fn: string; index: number; token: string; suffix: string }>();
  function formal(object: string) {
    if (!object.startsWith('$arg:')) return;
    const cached = formals.get(object);
    if (cached) return cached;
    const match = /^\$arg:(.*:param:\d+)(.*)$/.exec(object);
    const info = match && parameterInfo.get(match[1]);
    if (!match || !info) return;
    const part = { ...info, token: match[1], suffix: match[2] };
    if (formals.size >= 4096) formals.clear();
    formals.set(object, part);
    return part;
  }
  function instantiate(value: Value, fn: string, args: Value[]): Value {
    if (!value.params.size && !value.objects.size) return union(value);
    let result: Value = { ...union(value), params: new Set([...value.params].filter(token => parameterInfo.get(token)?.fn !== fn)) };
    for (const token of value.params) { const info = parameterInfo.get(token); if (info?.fn === fn) result = union(result, args[info.index] ?? unknown('Missing call argument')); }
    const objects = new Set<string>();
    for (const object of result.objects) {
      const part = formal(object);
      if (part?.fn === fn) {
        const arg = args[part.index];
        if (arg) {
          result = withAliasUncertainty(result, arg);
          for (const actual of arg.objects) objects.add(composeObject(actual, part.suffix));
        }
      } else objects.add(object);
    }
    return { ...result, objects: coalesceObjects(objects) };
  }
  function mutationRoots(root: string, fn: string, args: Value[]) {
    const part = formal(root);
    if (part?.fn !== fn) return { keys: [root], aliasLimited: false };
    const arg = args[part.index];
    if (arg?.aliasLimited) notice(aliasWorkLimit);
    return { keys: [...(arg?.objects ?? [])].map(actual => physical(composeObject(actual, part.suffix))), aliasLimited: !!arg?.aliasLimited };
  }
  // A whole traversal always starts with an empty active path. Its result,
  // including any truncation, is reusable until an observed supply changes.
  // Arbitrary values stay local to the current function pass.
  function unchangedSupplies(reads: Set<string>, revision: number) {
    for (const token of reads) if ((valueVersions.get(token) ?? 0) > revision) return false;
    return true;
  }
  interface AliasTraversal { result: ObjectAliases; work: number[]; hitLimit: boolean; reads: Set<string> }
  const aliasesByInput = new Map<Value | string, AliasTraversal>();
  const aliasesByRoot = new Map<string, AliasTraversal & { revision: number }>();
  const singleRoots = new Map<string, ObjectAliases>();
  function objects(value: Value | string): ObjectAliases {
    if (typeof value === 'string') {
      const part = formal(value);
      if (!part || !summaries.get(part.fn)?.params[part.index]) {
        // A supply can still arrive in a later round. Probe it before
        // reusing the singleton, and record the absent input as a read.
        if (part) depend(part.token);
        chargeGraph(1);
        let singleton = singleRoots.get(value);
        if (!singleton) {
          singleton = {objects: new Set([value])};
          if (singleRoots.size < 4096) singleRoots.set(value, singleton);
        }
        return singleton;
      }
    }
    if (typeof value !== 'string' && !value.params.size && value.objects.size <= 1 &&
        (!value.objects.size || !value.objects.values().next().value!.startsWith('$arg:'))) {
      chargeGraph(value.objects.size);
      return { objects: value.objects, aliasLimited: value.aliasLimited, omittedSupply: value.omittedSupply, shared: value.shared, context: value.evidence.find(frame => frame.reason === contextReason) };
    }
    let previous = aliasesByInput.get(value);
    if (!previous && typeof value === 'string' && graphScope) {
      const shared = aliasesByRoot.get(value);
      if (shared && (shared.revision === parameterRevision || unchangedSupplies(shared.reads, shared.revision))) {
        shared.revision = parameterRevision;
        shared.reads.forEach(depend);
        previous = shared;
      }
    }
    if (previous) {
      // Charge an actual lookup and dependency validation on the automatic
      // path. Explicit work limits still account for every logical traversal.
      if (budget?.selective) chargeGraph(1 + (typeof value === 'string' ? aliasesByRoot.get(value)?.reads.size ?? 0 : 0));
      else for (const units of previous.work) chargeGraph(units);
      if (previous.hitLimit) notice(aliasWorkLimit, undefined, true);
      return previous.result;
    }
    const reads = graphScope ? new Set<string>() : undefined;
    const work: number[] = [];
    const active = new Set<string>();
    const resolved = new Map<Value, ReadonlySet<string>>();
    let context: Evidence | undefined;
    let remaining = 4096, truncated = 0;
    let aliasLimited = false, hitLimit = false, shared = false, omittedSupply = false;
    function resolve(input: Value): ReadonlySet<string> {
      const cached = resolved.get(input);
      if (cached) return cached;
      const before = truncated;
      const output = new Set<string>();
      // A generic pointer can carry the same parameter as both a value
      // token and an object root. Walking both would count intermediate
      // parameters as destinations before their actual addresses are known.
      const viaObjects = input.params.size && [...input.params].every(token => input.objects.has('$arg:' + token));
      const material = viaObjects ? input : materialize(input, reads);
      context ??= material.evidence.find(frame => frame.reason === contextReason);
      aliasLimited ||= material.aliasLimited === true;
      shared ||= material.shared === true;
      omittedSupply ||= material.omittedSupply === true;
      chargeGraph(material.objects.size);
      if (material.objects.size) work.push(material.objects.size);
      for (const object of material.objects) {
        const part = formal(object), arg = part && summaries.get(part.fn)?.params[part.index];
        if (part) { depend(part.token); reads?.add(part.token); }
        if (part && arg && !active.has(part.token)) {
          if (expired()) { truncated++; break; }
          if (remaining === 0 || active.size >= 256) {
            hitLimit = true; truncated++; continue;
          }
          remaining--;
          active.add(part.token);
          for (const target of resolve(arg)) output.add(composeObject(target, part.suffix));
          active.delete(part.token);
        } else {
          if (part && arg) truncated++;
          output.add(object);
        }
        // The candidate cap is independent of the active path. A cycle or
        // depth/work stop below this node still prevents memoization.
        if (output.size > 64) {
          hitLimit = true;
          break;
        }
      }
      const result = coalesceObjects(output.size <= 64 ? output : new Set([...output].slice(0, 64)));
      // An expansion clipped by an active cycle or a limit can depend on the current path.
      if (truncated === before) resolved.set(input, result);
      return result;
    }
    const aliases = resolve(typeof value === 'string' ? { ...empty, objects: new Set([value]) } : value);
    if (hitLimit && finalReads === undefined) notice(aliasWorkLimit, undefined, true);
    const result = { objects: aliases, aliasLimited: aliasLimited || hitLimit, shared, omittedSupply, context };
    if (reads && !timedOut && work.length > 1) {
      const traversal = { result, work, hitLimit, reads };
      if (aliasesByInput.size < 128 && reads.size <= 256) aliasesByInput.set(value, traversal);
      if (typeof value === 'string' && reads.size <= 256 && (hitLimit || work.length >= 8)) {
        if (aliasesByRoot.size >= 128) aliasesByRoot.clear();
        aliasesByRoot.set(value, { ...traversal, revision: parameterRevision });
      }
    }
    return result;
  }
  // Compare the original call with the verified compiler spelling. Never
  // match a receiver by member name alone or across compilation contexts.
  type Receiver = { name: string; field: string; object: string };
  const receivers = new Map<string, Map<number, Receiver>>();
  for (const file of files) {
    const evidence = file.context?.prepared.tables;
    if (!evidence?.calls.length) continue;
    const lines = file.text.split('\n');
    const sites = new Map<number, Receiver>();
    for (const [line, object, field] of evidence.calls) {
      const site = singleTableCall(lines[line - 1] ?? '');
      if (site && site.field === field && site.name !== object) sites.set(line - 1, { ...site, object });
    }
    if (sites.size) receivers.set(fileKey(file), sites);
  }
  const names = new WeakMap<Expr, SymbolRecord[]>(), types = new WeakMap<Expr, SymbolRecord | undefined>();
  function globalSymbols(expr: Extract<Expr, { kind: 'name' }>) {
    let symbols = names.get(expr);
    if (!symbols) { symbols = index.resolveReference({ id: '', name: expr.name, location: expr.location, kind: 'reference', conditions: [], macroIds: [] }); names.set(expr, symbols); }
    return symbols;
  }
  const wildcardSlots = new Map<string, string[]>();
  function read(slot: string, state: State): Value {
    const exact = rawRead(slot, state);
    const wildcard = slot.indexOf('[*]');
    if (wildcard >= 0) {
      const root = slot.slice(0, wildcard); heapShape(root);
      const indices = new Set([...knownIndices(heap, root), ...knownIndices(state.memory, root)]);
      const concrete = [...indices].filter(index => index !== '[*]');
      if (concrete.length) {
        // For a single dimension each concrete element has precisely one
        // wildcard alternative, the slot we just read. Keep its ordering
        // relative to each concrete write without resolving it again.
        const suffix = slot.slice(wildcard + 3);
        const single = !root.includes('[') && !suffix.includes('[');
        const broad = single && exact && (state.memory.has(slot) || heapValue(slot) !== undefined);
        const wildcardStamp = state.writes?.get(slot)?.stamp ?? 0;
        const values = concrete.slice(0, 64).map(index => {
          const key = root + index + suffix;
          if (!single) return read(key, state);
          const value = rawRead(key, state) ?? defaultValue(key);
          const written = state.writes?.get(key);
          return broad && !(written?.definite && written.stamp > wildcardStamp) ? union(value, exact) : value;
        });
        if (exact) values.push(exact);
        if (concrete.length > 64) values.push(unknown('Callback array read limit: 64 elements'));
        return union(...values);
      }
    }
    if (!slot.includes('[') || dominatesWildcards(state, slot)) return exact ?? defaultValue(slot);
    const patterns = wildcardPatterns(slot);
    const written = state.writes?.get(slot);
    // Missing wildcard slots are dependencies too: a later function may add
    // one after this function's observations have been memoized.
    chargeGraph(patterns.length);
    const broad = patterns.filter(key => (state.memory.has(key) || heapValue(key) !== undefined) &&
      !(written?.definite && written.stamp > (state.writes?.get(key)?.stamp ?? 0)))
      .map(key => rawRead(key, state)).filter((value): value is Value => !!value);
    return broad.length ? union(exact ?? defaultValue(slot), ...broad) : exact ?? defaultValue(slot);
  }
  function wildcardPatterns(slot: string) {
    const previous = wildcardSlots.get(slot);
    if (previous) return previous;
    const start = slot.indexOf('#') + 1;
    let patterns = [slot.slice(0, start)];
    for (const part of slot.slice(start).split(/(\[[^\]]+\])/g)) {
      patterns = [...new Set(patterns.flatMap(prefix => part.startsWith('[') ? [prefix + part, prefix + '[*]'] : [prefix + part]))];
      if (patterns.length > 64) { patterns = patterns.slice(0, 64); notice('Callback array path limit: 64 wildcard combinations'); }
    }
    patterns = patterns.filter(key => key !== slot);
    wildcardSlots.set(slot, patterns);
    return patterns;
  }
  function recordWrite(state: State, key: string, definite: boolean) {
    if (!state.writes) return;
    state.writes.set(key, { stamp: ++stamp, definite });
    if (key.includes('[*]')) state.lastWildcard = stamp;
  }
  function dominatesWildcards(state: State, key: string) {
    const written = state.writes?.get(key);
    return written?.definite && written.stamp > (state.lastWildcard ?? 0);
  }
  function write(slot: string, value: Value, state: State, ctx: Context, definite = true, summarize = true) {
    if (expired()) { state.incomplete = true; return; }
    ctx.loopWrites?.add(slot);
    if(ctx.program.incomplete?.length)value=union(value,...ctx.program.incomplete.map(unknown));
    const weak = slot.includes('[*]') || !definite;
    memorySet(state.memory, slot, weak ? union(read(slot, state), value) : value);
    recordWrite(state, slot, !weak);
    // Writes stay symbolic in the summary, but reads in this invocation
    // resolve formal pointers to their callers' storage. Mirror a unique
    // destination locally so a second alias observes the replacement too.
    if (!weak && formal(slot)?.suffix.includes('.')) {
      const aliases = objects(slot);
      if (aliases.objects.size === 1 && !aliases.aliasLimited && !aliases.omittedSupply) {
        const actual = physical(aliases.objects.values().next().value!);
        if (!actual.startsWith('$') && !actual.includes('[*]')) {
          memorySet(state.memory, actual, value);
          recordWrite(state, actual, true);
        }
      }
    }
    if (!localSlot(slot, ctx.locals)) {
      // Global initializer effects are never consumed as a function summary.
      if (ctx.program.id !== 'global' && summarize) {
        if (state.effects.has(slot) || state.effects.size < storageLimit) state.effects.set(slot, !weak);
        else {
          state.incomplete = true; notice(`Callback mutation limit: ${storageLimit} slots per function; targets may be incomplete`, storageLimit, false, () => storageDetail('write', state.effects.keys(), slot, state.effects.size));
          value = union(value, unknown('Callback mutation limit omitted this storage effect'));
          memorySet(state.memory, slot, value);
          invalidate([slot], state, ctx, false);
        }
      }
      if (!slot.startsWith('$arg:')) put(heap, slot, value);
    }
  }
  function currentWrite(state: State, key: string) {
    return !state.omittedRegions?.size && (!state.lastRegion || (state.writes?.get(key)?.stamp ?? 0) > state.lastRegion);
  }
  function stateSize(state: State) {
    return state.memory.size + state.effects.size + (state.regions?.size ?? 0) + (state.writes?.size ?? 0) + (state.omittedRegions?.size ?? 0);
  }
  function joinStates(a: State, b: State): State {
    // Even unmodified entries pass through map copies and key unions. Charge
    // those bulk operations separately from individual graph lookups.
    chargeGraph(Math.ceil((stateSize(a) + stateSize(b)) / 32));
    const result: State = { memory: new Map(), effects: new Map(), alive: a.alive || b.alive, incomplete: a.incomplete || b.incomplete };
    // Visit common paths once, in the same left-to-right order as the
    // branch effects. No temporary union of the two region maps is needed.
    if (a.regions) for (const [key, left] of a.regions) {
      const right = b.regions?.get(key);
      markRegion(key, result, left.definite && !!right?.definite,
        left.exported === true || right?.exported === true, left.shallow !== false && right?.shallow !== false,
        left.context ?? right?.context);
    }
    if (b.regions) for (const [key, right] of b.regions) if (!a.regions?.has(key))
      markRegion(key, result, false, right.exported === true, right.shallow !== false, right.context);
    for (const source of [a, b]) for (const [root, exported] of source.omittedRegions ?? []) omitRegion(root, result, exported);
    for (const key of new Set([...a.memory.keys(), ...b.memory.keys()])) {
      const value = a.memory.get(key);
      // Branches share immutable values. Only invalidate this fast path when
      // a region could hide the slot or an array wildcard could supplement it.
      const unchanged = value && value === b.memory.get(key) && currentWrite(a, key) && currentWrite(b, key) &&
        (!key.includes('[') || (dominatesWildcards(a, key) && dominatesWildcards(b, key)));
      result.memory.set(key, unchanged ? value : joined(read(key, a), read(key, b)));
      recordWrite(result, key, true);
    }
    for (const key of new Set([...a.effects.keys(), ...b.effects.keys()])) {
      // Summaries read each final value at function exit. Until then only
      // the write's definiteness is needed, including through nested joins.
      if (result.effects.size < storageLimit) result.effects.set(key, !!a.effects.get(key) && !!b.effects.get(key));
      else {
        result.incomplete = true; notice(`Callback mutation limit: ${storageLimit} slots per function; targets may be incomplete`, storageLimit, false, () => storageDetail('branch-join', result.effects.keys(), key, result.effects.size));
        markRegion(key, result, false);
      }
    }
    return result;
  }
  function valueType(expr: Expr, ctx: Context): SymbolRecord | undefined {
    if (types.has(expr)) return types.get(expr);
    const value = computeType(expr, ctx); types.set(expr, value); return value;
  }
  function computeType(expr: Expr, ctx: Context): SymbolRecord | undefined {
    if (expr.kind === 'name') {
      const local = expr.localId && ctx.locals.get(expr.localId);
      return local ? { ...local, kind: 'variable', definition: true, storage: 'local', pointer: false, conditions: [], extent: local.location } : globalSymbols(expr).find(s => s.kind === 'variable' || s.kind === 'function');
    }
    if (expr.kind === 'cast') return valueType(expr.object, ctx);
    const base = expr.kind === 'member' || expr.kind === 'index' || expr.kind === 'dereference' ? valueType(expr.object, ctx) : expr.kind === 'call' ? valueType(expr.callee, ctx) : undefined;
    if (!base) return undefined;
    const layout = index.layout(base)[0]; if (!layout) return undefined;
    if (expr.kind === 'member') return layout.fields.find(field => field.name === expr.field);
    const drop = expr.kind === 'call' ? (layout.layers[0] === 'pointer' ? 2 : 1) : 1;
    // Preserve both the normalized base type and the declaration's scalar key.
    // Element writes must stay connected to reads of their array/pointer owner.
    return { ...base, type: { name: layout.name ?? '', tag: layout.tag, id: layout.id || undefined, layers: layout.layers.slice(drop) } };
  }
  // Follow scalar dependencies of selectors/guards/storage, rather than every
  // read (e.g. logging). Member keys preserve compatible declarations across
  // translation units without connecting unrelated aggregate names.
  const scalarReads = new Set<string>(), scalarDependencies = new Map<string, Set<string>>();
  const ignoredStorage = new Set<string>();
  const writeFootprints = new Map<string, { roots: Set<string>; calls: Set<string>; opaque: boolean }>();
  function footprint(ctx: Context) {
    let result=writeFootprints.get(ctx.program.id);
    if(!result){result={roots:new Set(),calls:new Set(),opaque:false};writeFootprints.set(ctx.program.id,result);}
    return result;
  }
  const trackedSupplies = new Set<string>();
  const indirectCalls = new Map<string, string>();
  const indirectSuppliers = new Set<string>();
  function scalarKey(record: SymbolRecord) {
    const owner = record.memberOf && index.symbol(record.memberOf);
    if (!owner) return record.id;
    return `${owner.scope ? owner.id : owner.aggregate + ':' + owner.name}:${record.name}`;
  }
  function linkScalar(targets: Iterable<string>, sources: Iterable<string>) {
    const values = [...sources];
    if (!values.length) return;
    for (const key of targets) {
      const dependencies = scalarDependencies.get(key) ?? new Set<string>();
      for (const source of values) dependencies.add(source);
      scalarDependencies.set(key, dependencies);
    }
  }
  function dependencyLayouts(expr: Expr, ctx: Context): ReturnType<RelationIndex['layout']> | undefined {
    if (expr.kind === 'name') {
      const local = expr.localId && valueType(expr, ctx);
      const records = expr.localId ? local ? [local] : [] : globalSymbols(expr);
      const layouts = records.map(record => index.layout(record));
      return layouts.length && layouts.every(values => values.length) ? layouts.flat() : undefined;
    }
    if (expr.kind !== 'member' && expr.kind !== 'index' && expr.kind !== 'dereference') return undefined;
    const bases = dependencyLayouts(expr.object, ctx);
    if (!bases?.length) return undefined;
    if (expr.kind === 'member') {
      const layouts: ReturnType<RelationIndex['layout']> = [];
      for (const base of bases) {
        const field = base.fields.find(field => field.name === expr.field);
        const values = field && index.layout(field);
        if (!values?.length) return undefined;
        layouts.push(...values);
      }
      return [...new Set(layouts)];
    }
    if (bases.some(base => base.layers[0] !== 'array' && base.layers[0] !== 'pointer')) return undefined;
    return bases.map(base => ({ ...base, layers: base.layers.slice(1) }));
  }
  function collectReads(expr: Expr, ctx: Context, needed = false): Set<string> {
    const reads = new Set<string>();
    if (expired()) return reads;
    const collect = (child: Expr, required = false) => {
      const keys = collectReads(child, ctx, required);
      for (const key of keys) reads.add(key);
      return keys;
    };
    if (expr.kind === 'name' || expr.kind === 'member') {
      const record = valueType(expr, ctx);
      reads.add(record ? scalarKey(record) : 'unknown:' + (expr.kind === 'name' ? expr.name : expr.field));
      if (expr.kind === 'member') collect(expr.object);
    } else if (expr.kind === 'assign') {
      const writes=footprint(ctx);
      if(expr.left.kind==='name') {
        if(expr.left.localId){if(ctx.locals.get(expr.left.localId)?.persistent)writes.roots.add(expr.left.localId);}
        else for(const symbol of globalSymbols(expr.left))if(symbol.kind==='variable')writes.roots.add(symbol.id);
      } else writes.opaque=true;
      if(writes.roots.size>storageLimit){writes.roots.clear();writes.opaque=true;}
      const left = collect(expr.left), right = collect(expr.right);
      const record = valueType(expr.left, ctx), layouts = record ? index.layout(record) : [];
      linkScalar(record && expr.left.kind !== 'dereference' ? [scalarKey(record)] : left, right);
      if (expr.right.kind === 'address') linkScalar(right, left);
      if (!layouts.length || layouts.some(layout => !layout.scalar)) for (const key of right) scalarReads.add(key);
    } else if (expr.kind === 'call') {
      const direct = expr.callee.kind === 'name' && !expr.callee.localId && globalSymbols(expr.callee).every(symbol => symbol.kind === 'function');
      if (!direct) {
        indirectCalls.set(expr.key, ctx.program.id);
        if (expr.args.length && budget?.selective) indirectSuppliers.add(expr.key);
      }
      const writes=footprint(ctx),callees=direct&&expr.callee.kind==='name'?globalSymbols(expr.callee):[];
      if(!callees.length||callees.some(symbol=>!byFunction.has(symbol.id)))writes.opaque=true;
      for(const callee of callees)if(writes.calls.size<256)writes.calls.add(callee.id);else writes.opaque=true;
      collect(expr.callee, !direct);
      const args = expr.args.map(arg => collect(arg));
      if (expr.callee.kind === 'name' && !expr.callee.localId) for (const fn of globalSymbols(expr.callee)) {
        for (const program of byFunction.get(fn.id) ?? []) program.params.forEach((param, n) => {
          const storage = parameterLayouts.get(fn.id)?.[n]?.some(layout => layout.layers.length || layout.fields.length);
          const data = storage && expr.args[n] ? addressReads(expr.args[n], ctx) : args[n] ?? [];
          linkScalar([param], data);
          // Link pointed-to storage in both directions, excluding the receiver
          // and offset values that merely selected that storage address.
          if (storage) linkScalar(data, [param]);
        });
      }
    } else if (expr.kind === 'index') {
      const layouts = dependencyLayouts(expr, ctx);
      const numeric = !!layouts?.length && layouts.every(layout => layout.scalar && layout.layers.every(layer => layer === 'array'));
      collect(expr.object); collect(expr.index, !numeric);
    }
    else if (expr.kind === 'address') for (const key of addressReads(expr.object, ctx)) reads.add(key);
    else if (expr.kind === 'dereference' || expr.kind === 'cast') collect(expr.object);
    else if (expr.kind === 'choice' || expr.kind === 'sequence') expr.values.forEach(value => collect(value));
    else if (expr.kind === 'initializer') expr.entries.forEach(entry => collect(entry.value));
    else if (expr.kind === 'unknown') expr.children?.forEach(child => collect(child));
    if (needed) {
      const record = valueType(expr, ctx), layouts = record ? index.layout(record) : [];
      const address = expr.kind === 'address' || (layouts.length > 0 && layouts.every(layout => layout.layers.length > 0));
      // Pointer values are already tracked. Testing a pointer for null does not
      // make its numeric pointee data a callback selector; dereferences do.
      if (!address) for (const key of reads) scalarReads.add(key);
    }
    return reads;
  }
  function addressReads(expr: Expr, ctx: Context): Set<string> {
    if (expr.kind === 'index') {
      // The offset chooses an address. It does not make the pointed-to numeric
      // buffer a callback selector through reverse argument dependencies.
      collectReads(expr.index, ctx, true);
      return addressReads(expr.object, ctx);
    }
    if (expr.kind === 'cast') return addressReads(expr.object, ctx);
    if (expr.kind === 'member') {
      addressReads(expr.object, ctx);
      const record = valueType(expr, ctx);
      return new Set([record ? scalarKey(record) : 'unknown:' + expr.field]);
    }
    return collectReads(expr, ctx);
  }
  function collectBodyReads(body: FlowStatement[], ctx: Context) {
    for (const statement of body) {
      if (statement.kind === 'expression' || statement.kind === 'return') {
        const reads = collectReads(statement.value, ctx);
        if (statement.kind === 'return') linkScalar([ctx.program.id], reads);
      }
      else if (statement.kind === 'loop' || statement.kind === 'branch') {
        // Both possible paths are joined; only condition side effects and actual
        // callback consumers need dependencies, not the numeric truth value.
        collectReads(statement.condition, ctx);
        if (statement.kind === 'loop') collectBodyReads(statement.body, ctx);
        else { collectBodyReads(statement.then, ctx); collectBodyReads(statement.otherwise, ctx); }
      }
    }
  }
  let globalStorage: string[] | undefined;
  function omittedWrites(id: string, opaque: boolean): Set<string> {
    const roots=new Set<string>(),pending=[id],seen=new Set<string>();
    while(pending.length&&!expired()) {
      const fn=pending.pop()!;if(seen.has(fn))continue;seen.add(fn);
      if(seen.size>256){opaque=true;break;}
      const writes=writeFootprints.get(fn);opaque ||= writes?.opaque??true;
      for(const root of writes?.roots??[])if(roots.size<storageLimit)roots.add(root);else opaque=true;
      for(const callee of writes?.calls??[])pending.push(callee);
    }
    if(opaque) {
      if (!globalStorage) {
        globalStorage = [];
        for (const symbol of index.symbolRecords()) {
          if (symbol.kind !== 'variable' || symbol.storage === 'local' || symbol.memberOf) continue;
          globalStorage.push(symbol.id);
          if (globalStorage.length > storageLimit) break;
        }
      }
      if (globalStorage.length <= storageLimit) for (const key of globalStorage) roots.add(key);
      if (globalStorage.length > storageLimit || roots.size > storageLimit) {
        // Keep one symbolic effect instead of attaching an oversized table
        // of globals to every affected function. Its caller applies it to
        // shared slots and locals whose address may have escaped.
        roots.clear();
        sharedWrite(id);
        uncertainStorage(missingWrite);
        return roots;
      }
      for(const [n,layouts] of (parameterLayouts.get(id)??[]).entries())
        if(layouts.some(layout=>layout.layers.length||layout.fields.length))roots.add(paramRoot(id,n));
    }
    return roots;
  }
  function summarize(record: SymbolRecord | undefined) {
    if (!record || scalarReads.has(scalarKey(record)) || scalarReads.has('unknown:' + record.name)) return true;
    if (record.memberOf && index.symbol(record.memberOf)?.aggregate === 'union') return true;
    const layouts = index.layout(record);
    return !layouts.length || !layouts.every(layout => layout.layers.every(layer => layer === 'array') && layout.scalar);
  }
  function trackedStorage(record: SymbolRecord | undefined, seen = new Set<string>()): boolean {
    if (!record || seen.has(record.id)) return true;
    const layouts = index.layout(record);
    return !layouts.length || layouts.some(layout => layout.layers.some(layer => layer !== 'array') || (layout.scalar ? summarize(record)
      : !layout.fields.length || layout.fields.some(field => trackedStorage(field, new Set(seen).add(record.id)))));
  }
  function rememberStorage(slot: string, record: SymbolRecord | undefined) {
    // The type and scalar dependency graph are fixed before initialization.
    // Retain the answer needed by byte writes, not a symbol copy per element.
    const tracked = trackedStorage(record);
    if (record) {
      if (tracked) trackedSupplies.add(slot);
      else trackedSupplies.delete(slot);
    }
    if (tracked) ignoredStorage.delete(slot);
    else ignoredStorage.add(slot);
  }
  function storedValue(expr: Expr, value: Value, state: State, ctx: Context): Value {
    if (!value.unknown || value.objects.size) return value;
    const record = valueType(expr, ctx), layout = record && index.layout(record)[0];
    if (record && layout?.layers[0] === 'pointer' && layout.layers[1] !== 'function')
      return { ...value, objects: new Set(['$unknown:' + record.id]) };
    if (layout && (layout.layers[0] === 'array' || (!layout.layers.length && layout.fields.length))) {
      const targets = slots(expr, state, ctx);
      return { ...withAliasUncertainty(value, targets), objects: new Set(targets.locations) };
    }
    return value;
  }
  function copyStorage(destination: string, sources: ObjectAliases, layout: ReturnType<RelationIndex['layout']>[number], state: State, ctx: Context, depth = 0, record?: SymbolRecord, definite = true) {
    const roots = new Set([...sources.objects].map(physical));
    if (depth >= 16) { write(destination, unknown('Aggregate copy depth limit'), state, ctx, definite); return; }
    // Container self-addresses describe storage shape, not mutations. Keep them
    // in memory; only copied leaf values belong in the callee effect summary.
    if (layout.layers[0] === 'array') {
      write(destination, withAliasUncertainty({ ...blank(), objects: new Set([destination]) }, sources), state, ctx, definite, false);
      const indices = new Set<string>();
      for (const root of roots) {
        heapShape(root);
        for (const suffix of [...knownIndices(heap, root), ...knownIndices(state.memory, root)]) indices.add(suffix);
      }
      for (const suffix of indices) copyStorage(destination + suffix, { ...sources, objects: new Set([...roots].map(root => root + suffix)) },
        { ...layout, layers: layout.layers.slice(1) }, state, ctx, depth + 1, record, definite);
    } else if (!layout.layers.length && layout.fields.length) {
      write(destination, withAliasUncertainty({ ...blank(), objects: new Set([destination]) }, sources), state, ctx, definite, false);
      for (const field of layout.fields) copyStorage(destination + '.' + field.name, { ...sources, objects: new Set([...roots].map(root => root + '.' + field.name)) },
        index.layout(field)[0] ?? { id: '', layers: [], conditions: [], fields: [] }, state, ctx, depth + 1, field, definite);
    } else write(destination, withAliasUncertainty(union(...[...roots].map(root => read(root, state))), sources), state, ctx, definite, summarize(record));
  }
  function publish(value: Value, state: State, ctx: Context) {
    for (const object of value.objects) {
      const root = physical(object);
      if (localSlot(root, ctx.locals)) (ctx.escaped ??= new Set()).add(storageRoot(root));
      for (const key of descendants(state.memory, root)) put(heap, key, read(key, state));
    }
  }
  function opaqueRoots(expr: Expr, value: Value, state: State, ctx: Context): ReadonlySet<string> {
    const record = valueType(expr, ctx), layouts = record ? index.layout(record) : [];
    const layout = layouts[0];
    if (layout?.layers[0] === 'function' || (layout?.layers[0] === 'pointer' && layout.layers[1] === 'function')) return empty.objects;
    if (value.aliasLimited && (!layout?.scalar || layout.layers.length)) notice(aliasWorkLimit);
    if (layout && !layout.layers.length && layout.fields.length) {
      const roots = new Set<string>();
      const visit = (base: ReadonlySet<string>, fields: SymbolRecord[], depth: number) => {
        if (depth > 8) return;
        for (const field of fields) {
          const type = index.layout(field)[0], slots = [...base].map(root => root + '.' + field.name);
          if (type?.layers[0] === 'pointer' && type.layers[1] !== 'function') {
            for (const slot of slots) for (const root of read(slot, state).objects) roots.add(root);
          } else if (type && !type.layers.length && type.fields.length) visit(new Set(slots), type.fields, depth + 1);
        }
      };
      visit(value.objects, layout.fields, 0); return roots;
    }
    return value.objects;
  }
  function indexSlots(base: ReadonlySet<string>, indices: Value, state: State, writing: boolean): string[] {
    const result = new Set<string>(), concrete = [...indices.numbers];
    for (const root of base) {
      // A pointer to a single object also accepts offset zero, possibly among unknown offsets.
      if ((!concrete.length || indices.unknown) && !indices.excluded?.has(0) && root.endsWith('@') && !root.endsWith(']@'))
        result.add(physical(root));
      if (concrete.length && !indices.unknown) for (const n of concrete) result.add(physical(composeObject(root, '[' + n + ']')));
      else if (writing) result.add(physical(composeObject(root, '[*]')));
      else {
        const array = root.endsWith('@') ? physical(root).replace(/\[[^\]]+\]$/, '') : root;
        heapShape(array);
        const suffixes = new Set([...knownIndices(heap, array), ...knownIndices(state.memory, array)]);
        for (const suffix of suffixes) {
          if (!root.endsWith('@') && indices.excluded?.has(Number(suffix.slice(1, -1)))) continue;
          result.add(array + suffix);
        }
        if (!suffixes.size) result.add(physical(composeObject(root, '[*]')));
      }
    }
    return [...result].slice(0, 64);
  }
  function slots(expr: Expr, state: State, ctx: Context, writing = false, address = false): { locations: string[]; aliasLimited?: boolean; context?: Evidence } {
    if (expr.kind === 'name') return { locations: [...(expr.localId ? [expr.localId, ...(expr.alternatives ?? [])] : []),
      ...(!expr.localId || expr.globalFallback ? globalSymbols(expr).filter(s => s.kind === 'variable').map(s => s.id) : [])] };
    if (expr.kind === 'cast') return slots(expr.object, state, ctx, writing, address);
    if (expr.kind === 'dereference' || expr.kind === 'member' || expr.kind === 'index') {
      const base = evaluate(expr.object, state, ctx);
      const aliases: ObjectAliases = writing ? base : objects(base);
      if (expr.kind === 'index') {
        const indices = evaluate(expr.index, state, ctx);
        return { locations: indexSlots(aliases.objects, indices, state, writing || address),
          aliasLimited: aliases.aliasLimited || indices.aliasLimited, context: aliases.context };
      }
      return { locations: [...aliases.objects].map(expr.kind === 'member' ? root => physical(root) + '.' + expr.field : physical),
        aliasLimited: aliases.aliasLimited, context: aliases.context };
    }
    return { locations: [] };
  }
  function initializer(slot: string, expr: Expr, layouts: ReturnType<RelationIndex['layout']>, state: State, ctx: Context, record?: SymbolRecord, definite = true) {
    rememberStorage(slot, record);
    if (layouts.length > 1) {
      const variants = layouts.map(layout => { const branch = clone(state); initializer(slot, expr, [layout], branch, ctx, record, definite); return branch; });
      Object.assign(state, variants.slice(1).reduce((a, b) => joinStates(a, b), variants[0])); return;
    }
    if (expr.kind === 'choice') {
      const variants = expr.values.map(value => { const branch = clone(state); initializer(slot, value, layouts, branch, ctx, record, definite); return branch; });
      if (variants.length) Object.assign(state, variants.slice(1).reduce((a, b) => joinStates(a, b), variants[0]));
      return;
    }
    if (expr.kind !== 'initializer') {
      const value = evaluate(expr, state, ctx);
      write(slot, layouts.length && layouts.every(layout => !layout.layers.length && layout.scalar) ? scalar(value) : value, state, ctx, definite, summarize(record)); return;
    }
    const layout = layouts[0] ?? { id: '', layers: [], conditions: [], fields: [] };
    // Explicit designators identify storage even when the aggregate definition
    // is outside the index. Never invent positional fields without its layout.
    const designatedOnly = !layout.layers.length && !layout.fields.length && !layout.scalar &&
      expr.entries.some(entry => entry.path.length > 0);
    if (!designatedOnly && layout.layers[0] !== 'array' && (layout.layers.length || !layout.fields.length)) {
      if (expr.entries[0]) initializer(slot, expr.entries[0].value, [], state, ctx, undefined, definite);
      return;
    }
    write(slot, { ...blank(), objects: new Set([slot]) }, state, ctx, definite, summarize(record));
    let next = 0;
    for (const entry of expr.entries) {
      if (designatedOnly && !entry.path.length) continue;
      const path = entry.path.length ? entry.path : [layout.layers[0] === 'array' ? next : layout.fields[next]?.name ?? String(next)];
      let target = slot, current = layout, member = record;
      for (const part of path) {
        if (typeof part === 'number' || part === '*') {
          target += '[' + part + ']'; current = { ...current, layers: current.layers.slice(1) };
          if (member) member = { ...member, type: { name: current.name ?? '', tag: current.tag, id: current.id || undefined, layers: current.layers } };
          if (typeof part === 'number') next = part;
        } else {
          target += '.' + part;
          const field = current.fields.find(s => s.name === part); member = field;
          if (field) { next = current.fields.indexOf(field); current = index.layout(field)[0] ?? { id: '', layers: [], conditions: [], fields: [] }; }
          else current = { id: '', layers: [], conditions: [], fields: [] };
        }
      }
      initializer(target, entry.value, [current], state, ctx, member, definite); next++;
    }
  }
  function scalar(value: Value): Value {
    if (!value.targets.size && !value.objects.size && !value.params.size) return value;
    return { ...blank(), numbers: value.numbers, nil: value.nil, unknown: true, reasons: ['Callback/storage addresses converted to scalar values are not tracked'] };
  }
  function supply(fn: string, n: number, arg: Value, location: Location, inferredContext = false) {
    const target = summaries.get(fn);
    if (!target || (!inferredContext && !(arg.objects.size && arg.reasons.includes(contextReason)) &&
        !parameterLayouts.get(fn)?.[n]?.some(layout => layout.layers.length || layout.fields.length))) return;
    const reason = inferredContext ? contextReason : 'Argument ' + (n + 1) + ' to ' + (index.symbol(fn)?.name ?? 'function');
    const value = evidence(inferredContext ? union(unknown(contextReason), arg) : arg, { location, reason }), old = target.params[n];
    target.params[n] = old ? joined(old, value) : value;
    if (target.params[n] === old) return;
    if (!old || !sameValue(old, target.params[n])) changed = true;
    // A call can change one of our own inputs, even via a forwarding
    // chain. Drop just those visits, including evidence-only changes.
    const token = fn + ':param:' + n;
    valueVersions.set(token, ++parameterRevision);
    if (dependencies?.functions.has(token)) {
      for (const [input, visit] of aliasesByInput) if (visit.reads.has(token)) aliasesByInput.delete(input);
    }
  }
  // An external dispatcher may forward the arguments immediately before its
  // callback. Require an explicit cast to the corresponding parameter type.
  function supplyCastedArguments(expr: Extract<Expr, { kind: 'call' }>, args: Value[]) {
    const callback = args.at(-1);
    if (callback?.targets.size !== 1 || callback.unknown) return;
    const fn = callback.targets.keys().next().value!;
    const program = byFunction.get(fn)?.[0];
    if (!program || program.params.length >= args.length) return;
    const start = args.length - 1 - program.params.length;
    program.params.forEach((param, n) => {
      const cast = expr.args[start + n], value = args[start + n];
      if (cast.kind !== 'cast' || !cast.typeName || !value.objects.size) return;
      const type = program.locals.find(local => local.id === param)?.type;
      if (type?.name === cast.typeName && !type.layers.length) supply(fn, n, value, expr.location, true);
    });
  }
  function namedParameters(declaration?: SymbolRecord) {
    if (!declaration?.type?.name || declaration.type.layers.length) return;
    const key = locationKey(declaration.location);
    const types = index.symbolsNamed(declaration.type.name).filter(s => s.kind === 'type' && s.signature &&
      locationKey(s.location) === key && s.location.start < declaration.location.start);
    if (types.length !== 1 || types[0].signature!.variadic) return;
    const { extent, signature } = types[0];
    const params = index.files.get(key)?.symbols.filter(s => s.kind === 'variable' && s.scope &&
      s.scope.start >= extent.start && s.scope.end <= extent.end);
    return params?.length === signature?.parameters?.length ? params : undefined;
  }
  const pendingContexts = new Map<string, { key: string; fn: string; to: number; arg: Value; location: Location; round: number }>();
  // A named void* shared by both function pointer prototypes is a possible
  // context only if the callback also restores the submitted structure type.
  function supplyNamedContext(expr: Extract<Expr, { kind: 'call' }>, args: Value[], ctx: Context) {
    if (expr.callee.kind !== 'member' || !args.some(arg => arg.targets.size)) return;
    const params = namedParameters(valueType(expr.callee, ctx));
    if (!params || params.length !== args.length) return;
    const voidPointer = (p: SymbolRecord | FlowLocal) => p.type?.name === 'void' && p.type.layers.join() === 'pointer';
    for (const [position, callback] of args.entries()) {
      if (callback.targets.size !== 1 || callback.unknown) continue;
      const fn = callback.targets.keys().next().value!, program = byFunction.get(fn)?.[0];
      const received = program && namedParameters(params[position]);
      if (!program || received?.length !== program.params.length) continue;
      for (const [n, arg] of args.entries()) {
        if (!arg.objects.size || !voidPointer(params[n])) continue;
        const to = received.findIndex(p => p.name === params[n].name && voidPointer(p));
        if (to < 0 || !program.locals.some(p => p.parameter === to && p.name === params[n].name && voidPointer(p))) continue;
        const type = valueType(expr.args[n], ctx)?.type;
        if (type?.tag !== 'struct' || type.layers.join() !== 'pointer') continue;
        const restored = program.body.some(statement => {
          if (statement.kind !== 'expression' || statement.value.kind !== 'assign') return false;
          const { left, right } = statement.value;
          if (left.kind !== 'name' || right.kind !== 'cast') return false;
          let source = right.object;
          while (source.kind === 'cast') source = source.object;
          const local = program.locals.find(p => p.id === left.localId)?.type;
          return source.kind === 'name' && source.localId === program.params[to] && local?.tag === 'struct' &&
            local.name === type.name && local.layers.join() === 'pointer';
        });
        if (restored) {
          const id = expr.key + ':' + fn + ':' + to, previous = pendingContexts.get(id);
          pendingContexts.set(id, { key: expr.key, fn, to, location: expr.location, round: roundNumber,
            arg: previous?.round === roundNumber ? joined(previous.arg, arg) : arg });
        }
      }
    }
  }
  function memoryBuiltin(expr: Extract<Expr, { kind: 'call' }>) {
    if (expr.args.length !== 3 || expr.callee.kind !== 'name' || expr.callee.localId ||
      !['memcpy', 'memmove', 'memset'].includes(expr.callee.name)) return false;
    // User definitions and same-named function-pointer variables keep their
    // ordinary call effects. Only the external C library contract is modeled.
    return globalSymbols(expr.callee).every(symbol => symbol.kind === 'function' && !byFunction.has(symbol.id));
  }
  function byteDestination(root: string) {
    root = physical(root);
    // Byte counts/layout offsets are not known. A range starting at an array
    // element may cover later elements; invalidate the containing array too.
    const start = root.indexOf('[', root.indexOf('#') + 1);
    return start < 0 ? root : root.slice(0, start);
  }
  function memoryWrite(expr: Extract<Expr, { kind: 'call' }>, args: Value[], state: State, ctx: Context) {
    const count = materialize(args[2]);
    if (!count.unknown && count.numbers.size === 1 && count.numbers.has(0)) return args[0];
    const argument = expr.args[0];
    let storage = argument.kind === 'address' ? argument.object : argument, array: Expr | undefined;
    for (let current = storage; current.kind === 'member' || current.kind === 'index' || current.kind === 'cast'; current = current.object)
      if (current.kind === 'index') array = current.object;
    storage = array ?? storage;
    const record = valueType(storage, ctx);
    const layouts = record ? index.layout(record) : [];
    const pointer = (argument.kind !== 'address' || !!array) && layouts[0]?.layers[0] === 'pointer';
    const destination = record && pointer ? { ...record, type: { name: layouts[0].name ?? '', tag: layouts[0].tag,
      id: layouts[0].id || undefined, layers: layouts[0].layers.slice(1) } } : record;
    const roots = [...args[0].objects].map(byteDestination);
    const aliases = objects(args[0]);
    if (aliases.aliasLimited) notice(aliasWorkLimit);
    const suppliedCallbackStorage = [...aliases.objects].some(root => trackedSupplies.has(byteDestination(root)));
    for (const root of roots) {
      if (suppliedCallbackStorage || aliases.aliasLimited) ignoredStorage.delete(root);
      else rememberStorage(root, destination);
    }
    // These functions write bytes in the destination object, never through a
    // pointer field inside it. Source objects are read-only. Unknown copied or
    // zero-filled bytes do not establish any callable function pointer value.
    invalidate(roots, state, ctx, !args[0].aliasLimited && roots.length === 1, true);
    return withAliasUncertainty(evidence(args[0], { location: expr.location, reason: 'Memory function returns its destination' }), aliases);
  }
  function effectFree(expr: Expr): boolean {
    if (expr.kind === 'call' || expr.kind === 'assign') return false;
    if (expr.kind === 'member' || expr.kind === 'address' || expr.kind === 'dereference' || expr.kind === 'cast') return effectFree(expr.object);
    if (expr.kind === 'index') return effectFree(expr.object) && effectFree(expr.index);
    if (expr.kind === 'choice' || expr.kind === 'sequence') return expr.values.every(effectFree);
    if (expr.kind === 'initializer') return expr.entries.every(entry => effectFree(entry.value));
    return expr.kind !== 'unknown' || (expr.children ?? []).every(effectFree);
  }

  const enumerators = new Map<string, {location: Location; value: number}[]>();
  for (const file of files) for (const {location, entries} of file.enumValues ?? []) {
    for (const [name, value] of entries) {
      const definitions = enumerators.get(name) ?? [];
      definitions.push({location, value});
      enumerators.set(name, definitions);
    }
  }
  function constant(expr: Expr): number | undefined {
    if (expr.kind === 'number') {
      const text = expr.value.replace(/[uUlL]+$/, '');
      return /^0[0-7]+$/.test(text) ? parseInt(text, 8) : Number(text);
    }
    if (expr.kind !== 'name' || expr.localId) return;
    const declarations = enumerators.get(expr.name);
    if (!declarations || globalSymbols(expr).length) return;
    const visible = index.includedBefore(declarations, locationKey(expr.location), expr.location.start);
    if (visible.length === 1) return visible[0].value;
  }
  const numericValues = new Map<number, Value>();
  function numeric(n: number): Value {
    const cached = numericValues.get(n);
    if (cached) return cached;
    const value = { ...blank(), numbers: new Set([n]), nil: n === 0 };
    if (numericValues.size < 4096) numericValues.set(n, value);
    return value;
  }
  // Keep the parameter identity, never a whole function state. A later
  // supply cannot replace a local rebind or an explicit field assignment.
  function memberRead(expr: Expr, state: State, ctx: Context): MemberRead | undefined {
    if (!budget?.selective || expr.kind !== 'member' || !expr.arrow || expr.object.kind !== 'name') return;
    const object = expr.object;
    if (!object.localId || object.alternatives?.length || object.globalFallback) return;
    const n = ctx.program.params.indexOf(object.localId);
    if (n < 0) return;
    const fn = ctx.program.id, root = paramRoot(fn, n), slot = root + '.' + expr.field;
    const receiver = state.memory.get(object.localId);
    if (receiver?.objects.size !== 1 || !receiver.objects.has(root) || state.memory.has(slot)) return;
    if (state.regions?.get(root)?.definiteStamp || state.regions?.get(slot)?.definiteStamp) return;
    return {fn, root, field: expr.field, location: expr.location};
  }
  function knownNull(value: Value) {
    return value.nil && !value.unknown && !value.params.size && !value.targets.size && !value.objects.size &&
      (!value.numbers.size || value.numbers.size === 1 && value.numbers.has(0));
  }
  function changingInput(value: Value) {
    if (value.loopInputs) for (const input of value.loopInputs) if (input.changing) return true;
    return false;
  }
  // Follow copies from inputs that changed in the last iteration.
  // Chains and cycles containing only zero assignments stay cleared, even
  // when the assignment to the source comes after a read in the same loop.
  function markChangingInputs(inputs: Map<string, LoopInput>, before: State, after: State) {
    const changing = new Set<LoopInput>(), copies = new Map<LoopInput, LoopInput[]>();
    for (const [slot, input] of inputs) {
      const value = after.memory.get(slot);
      if (!value || !sameValue(value, before.memory.get(slot)!) || changingInput(value)) changing.add(input);
      else for (const source of value.loopInputs ?? []) {
        const targets = copies.get(source);
        if (targets) targets.push(input);
        else copies.set(source, [input]);
      }
    }
    for (const input of changing) {
      input.changing = true;
      for (const target of copies.get(input) ?? []) changing.add(target);
    }
  }
  function evaluate(expr: Expr, state: State, ctx: Context, discarded = false): Value {
    currentLocation = expr.location; evaluations++;
    const work = options.workBudget?.consume(activeSymbol?.id ?? 'callback-setup', 1, 'callbacks', graphScope ? allowBatch : undefined);
    if (work === 'stopped') throw graphLimit;
    if(work && work !== 'ok') {
      const reason = work === 'project-limit' ? 'Callback project work limit reached' : 'Callback function work limit reached';
      notice(reason, undefined, work === 'function-limit'); state.incomplete = true;
      if(work === 'project-limit') timedOut = true;
      if (graphScope) throw graphLimit;
      return unknown(reason);
    }
    if (expired()) return unknown(notices.has(callbackMemoryLimit) ? callbackMemoryLimit : 'Callback analysis cancelled');
    if (++steps > 2_000_000) {
      if (!options.workBudget?.progressive) { notice('Callback analysis work limit reached'); return unknown('Callback analysis work limit'); }
      // A progressive project can span many batches. Never memoize the
      // remaining functions as empty when only the batch has ended.
      steps = 1;
      if (expired(true)) return unknown('Callback analysis stopped');
      progress(true);
    }
    if (expr.kind === 'number' || expr.kind === 'name') {
      const n = constant(expr);
      if (n !== undefined) return Number.isFinite(n) ? numeric(n) : unknown('Nonconstant numeric address');
    }
    if (expr.kind === 'name') {
      const values: Value[] = expr.localId ? [expr.localId, ...(expr.alternatives ?? [])].map(id => read(id, state)) : [];
      for (const symbol of !expr.localId || expr.globalFallback ? globalSymbols(expr) : []) {
        if (symbol.kind === 'function') {
          const partial=index.linkageUncertain(expr.location,symbol);
          values.push({ ...blank(), targets: new Map([[symbol.id, [{ location: expr.location, reason: 'Function address: ' + symbol.name }]]]),unknown:partial,reasons:partial?['Build link membership is not verified across translation units']:[] });
        } else if (symbol.kind === 'variable') values.push(index.linkageUncertain(expr.location,symbol)?union(read(symbol.id,state),unknown('Build link membership is not verified across translation units')):read(symbol.id, state));
      }
      return storedValue(expr, values.length ? union(...values) : unknown(unknownName + expr.name), state, ctx);
    }
    if (expr.kind === 'address') {
      if (expr.object.kind === 'name' && !expr.object.localId) {
        const symbols = globalSymbols(expr.object);
        if (symbols.length && symbols.every(s => s.kind === 'function')) return evaluate(expr.object, state, ctx);
      }
      if (expr.object.kind === 'dereference') {
        const pointer = evaluate(expr.object.object, state, ctx); if (pointer.targets.size) return pointer;
      }
      const targets = slots(expr.object, state, ctx, false, true);
      for (const target of targets.locations) rememberStorage(target, valueType(expr.object, ctx));
      publish({ ...blank(), objects: new Set(targets.locations) }, state, ctx);
      const value = withAliasUncertainty({ ...blank(), objects: new Set(targets.locations.map(target => target + '@')) }, targets);
      return withContext(value, targets.context);
    }
    if (expr.kind === 'cast') return evaluate(expr.object, state, ctx);
    if (expr.kind === 'dereference') {
      const pointer = evaluate(expr.object, state, ctx);
      if (pointer.targets.size) return pointer;
      const aliases = objects(pointer);
      const value = selectedValue(union(...[...aliases.objects].map(slot => read(physical(slot), state))), pointer);
      return storedValue(expr, withAliasUncertainty(withContext(value, aliases.context), aliases), state, ctx);
    }
    if (expr.kind === 'member' || expr.kind === 'index') {
      const base = evaluate(expr.object, state, ctx);
      const aliases = objects(base), indices = expr.kind === 'index' ? evaluate(expr.index, state, ctx) : blank();
      const locations = expr.kind === 'member' ? [...aliases.objects].map(root => physical(root) + '.' + expr.field)
        : indexSlots(aliases.objects, indices, state, false);
      let value = selectedValue(union(...locations.map(slot => read(slot, state))), base, indices);
      if (!locations.length || (value.unknown && !value.targets.size && !value.objects.size && !value.params.size)) {
        const reason = !locations.length ? 'Object connection unavailable: ' + expressionText(expr.object)
          : 'Member value unavailable: ' + expressionText(expr);
        value = union(value, unknown(reason));
        const record = valueType(expr.object, ctx), layout = record && index.layout(record)[0];
        if (expr.kind === 'member' && (!layout || (!layout.fields.length && !layout.scalar)))
          value = union(value, unknown('Structure layout unavailable: ' + expressionText(expr.object) + '; positional members cannot be resolved'));
      }
      // Keep the cause of a missing getter/assignment without treating the
      // receiver's own function address as the member's callback target.
      if (base.reasons.length) {
        const reasons = value.aliasLimited ? [...value.reasons, ...base.reasons] : [...base.reasons, ...value.reasons];
        value = { ...value, reasons: [...new Set(reasons)].slice(0, 8) };
      }
      return storedValue(expr, withAliasUncertainty(withContext(value, aliases.context), { aliasLimited: aliases.aliasLimited || indices.aliasLimited,
        shared: aliases.shared || indices.shared, omittedSupply: aliases.omittedSupply || indices.omittedSupply }), state, ctx);
    }
    if (expr.kind === 'choice') {
      const variants = expr.values.map(value => { const branch = clone(state); return { state: branch, value: evaluate(value, branch, ctx) }; });
      if (variants.length) Object.assign(state, variants.slice(1).reduce((a, b) => joinStates(a, b.state), variants[0].state));
      return union(...variants.map(variant => variant.value));
    }
    if (expr.kind === 'sequence') { let value = blank(); for (const child of expr.values) value = evaluate(child, state, ctx); return value; }
    if (expr.kind === 'assign') {
      const record = valueType(expr.left, ctx);
      // A discarded numeric result with no callback/storage consumers needs no
      // slot evaluation. Calls and nested assignments must still execute.
      if (discarded && record && !summarize(record) && effectFree(expr.left) && effectFree(expr.right)) return blank();
      const { locations: targets, aliasLimited } = slots(expr.left, state, ctx, true);
      if (aliasLimited) notice(aliasWorkLimit);
      const definite = !aliasLimited && targets.length === 1;
      const initializerValue = (value: Expr): boolean => value.kind === 'initializer' ||
        (value.kind === 'choice' && value.values.length > 0 && value.values.every(initializerValue));
      if (initializerValue(expr.right)) {
        // A compound literal replaces the whole pointee. Omitted fields
        // cannot inherit callback pointers from the previous structure.
        if (expr.left.kind === 'dereference' || expr.left.kind === 'index')
          invalidate(targets, state, ctx, definite, true);
        for (const target of targets) initializer(target, expr.right, record ? index.layout(record) : [], state, ctx, record, definite);
        return union(...targets.map(target => read(target, state)));
      }
      // Compound arithmetic has an unknown value, but its RHS may register a callback.
      const right = evaluate(expr.right, state, ctx);
      let value = expr.operator === '=' ? right : unknown('Compound pointer mutation');
      const layouts = record ? index.layout(record) : [];
      if (layouts.length && layouts.every(layout => !layout.layers.length && layout.scalar)) value = scalar(value);
      const pointer = layouts[0]?.layers[0] === 'pointer' && layouts[0].layers[1] !== 'function';
      if (expr.operator === '=' && pointer && value.unknown && !value.objects.size)
        value = { ...value, objects: new Set(['$object:' + locationKey(expr.right.location) + '#' + expr.right.location.start]) };
      value = evidence(value, { location: expr.location, reason: 'Assignment or initialization' });
      if (expr.operator === '=' && layouts[0] && !layouts[0].layers.length && layouts[0].fields.length) {
        const sources = objects(value);
        for (const target of targets) copyStorage(target, sources, layouts[0], state, ctx, 0, record, definite);
        return union(...targets.map(target => read(target, state)));
      }
      for (const target of targets) {
        rememberStorage(target, record);
        write(target, value, state, ctx, definite, summarize(record));
      }
      return value;
    }
    if (expr.kind === 'call') {
      let callee = evaluate(expr.callee, state, ctx);
      const member = expr.callee;
      if (receivers.size && !callee.targets.size && !callee.nil && member.kind === 'member' &&
          !member.arrow && member.object.kind === 'name' && !member.object.localId) {
        const object = member.object, location = object.location;
        const site = receivers.get(locationKey(location))?.get(location.line);
        if (site && site.field === member.field && site.name === object.name &&
            !ctx.program.locals.some(local => local.name === site.object)) {
          const matches = globalSymbols({ ...object, name: site.object });
          if (matches.length === 1 && matches[0].kind === 'variable' && matches[0].definition) {
            const value = read(matches[0].id + '.' + member.field, state);
            if (value.targets.size) callee = evidence(value, {
              location, reason: 'Compiler-selected table: ' + site.object + '.' + site.field
            });
          }
        }
      }
      const resolved = materialize(callee);
      const args = expr.args.map(arg => evaluate(arg, state, ctx));
      if (memoryBuiltin(expr)) return memoryWrite(expr, args, state, ctx);
      for (const [n, value] of args.entries()) {
        const cleared = budget?.selective && value.nil && (!value.unknown || changingInput(value)) && expr.args[n].kind !== 'number';
        if (!cleared && !value.targets.size && (!value.params.size || value.objects.size)) continue;
        dependencies?.arguments.add(expr.key);
        let observation = argumentObservations.get(expr.key);
        if (!observation) argumentObservations.set(expr.key, observation = { call: expr, values: new Map() });
        const old = observation.values.get(n);
        observation.values.set(n, old ? union(old, value) : value);
      }
      for (const arg of args) publish(arg, state, ctx);
      const direct = expr.callee.kind === 'name' && !expr.callee.localId && globalSymbols(expr.callee).every(s => s.kind === 'function');
      if (!direct) {
        dependencies?.observations.add(expr.key);
        const previous = observations.get(expr.key);
        const observed=ctx.program.incomplete?.length?union(resolved,...ctx.program.incomplete.map(unknown)):resolved;
        observations.set(expr.key, { value: previous ? union(previous.value, observed) : observed, expression: expressionText(expr.callee),
          cleared: (!previous || previous.cleared) && knownNull(observed),
          member: previous?.member ?? memberRead(expr.callee, state, ctx),
          kind: ['name', 'member', 'index', 'dereference'].includes(expr.callee.kind) ? 'variable' : 'unknown' });
      }
      const returns: Value[] = [], effects = new Map<string, { value: Value; count: number; definite: boolean }>();
      const regions = new Map<string, { count: number; definite: boolean; shallow: boolean }>();
      let opaque = resolved.unknown || resolved.nil || !resolved.targets.size;
      for (const fn of resolved.targets.keys()) {
        depend(fn);
        const target = summaries.get(fn);
        if (!target) { opaque = true; const symbol=index.symbol(fn); returns.push(unknown('Return value unavailable: ' + (symbol?.name ?? expressionText(expr.callee)) +
          (symbol?.definition && outsideScope.has(locationKey(symbol.location)) ? ' is outside the local callback analysis scope' : ' has no indexed body'))); continue; }
        // Budgeted omissions are represented by their affected regions. An
        // indexed helper's unused arguments are not opaque mutation roots.
        args.forEach((arg, n) => supply(fn, n, arg, expr.location));
        if (!discarded) {
          depend(fn + ':return');
          returns.push(instantiate(target.returns, fn, args));
        }
        if (target.sharedWrite) {
          sharedWrite(ctx.program.id);
          chargeGraph(Math.ceil(state.memory.size / 32));
          for (const [key, value] of state.memory) {
            if (!localSlot(key, ctx.locals) || ctx.escaped?.has(storageRoot(key)))
              memorySet(state.memory, key, possiblyModified(value));
          }
        }
        chargeGraph(target.effects.size + target.regions.size + (target.omittedRegions?.size ?? 0));
        const targetRegions = new Map<string, RegionEffect>();
        if (target.omittedRegions?.size) {
          // Reuse paths already followed for this call, preserving a separate
          // traversal allowance for each affected argument or global.
          const visited = new Map<string, boolean>();
          for (const root of target.omittedRegions)
            for (const key of mutationRoots(root, fn, args).keys) {
              if (skippedWrites.has(root)) skippedWrite(key);
              invalidate([key], state, ctx, false, false, visited);
            }
        }
        for (const [root, change] of target.regions) {
          const { keys, aliasLimited } = mutationRoots(root, fn, args);
          const definite = change.definite && !aliasLimited && keys.length === 1;
          for (const key of keys.map(key => change.shallow ? byteDestination(key) : key)) {
            const previous = targetRegions.get(key);
            targetRegions.set(key, { definite: definite || previous?.definite === true,
              shallow: change.shallow && previous?.shallow !== false });
          }
        }
        for (const [key, change] of targetRegions) {
          const old = regions.get(key);
          regions.set(key, { count: (old?.count ?? 0) + 1, definite: (old?.definite ?? true) && change.definite,
            shallow: (old?.shallow ?? true) && change.shallow });
        }
        for (const [key, effect] of target.effects) {
          const { keys: roots, aliasLimited } = mutationRoots(key, fn, args);
          const keys = [...coalesceObjects(new Set(roots))];
          const definite = effect.definite && !aliasLimited && keys.length === 1;
          for (const key of keys) {
            if (!effects.has(key) && effects.size >= storageLimit) {
              // Only this omitted storage effect is uncertain, not every argument.
              state.incomplete = true; notice(`Callback mutation limit: ${storageLimit} slots per function; targets may be incomplete`, storageLimit, false, () => storageDetail('call-effects', effects.keys(), key, effects.size));
              regions.set(key, { count: 0, definite: false, shallow: false }); continue;
            }
            const value = instantiate(effect.value, fn, args), old = effects.get(key);
            effects.set(key, { value: old ? union(old.value, value) : value, count: (old?.count ?? 0) + 1, definite: (old?.definite ?? true) && definite });
          }
        }
      }
      // Keep possible writes before definite ones, and skip empty traversals.
      if (regions.size) for (const shallow of [false, true]) {
        const possible: string[] = [], definite: string[] = [];
        for (const [root, change] of regions) if (change.shallow === shallow)
          (change.definite && change.count === resolved.targets.size ? definite : possible).push(root);
        if (possible.length) invalidate(possible, state, ctx, false, shallow);
        if (definite.length) invalidate(definite, state, ctx, true, shallow);
      }
      // Opaque calls retain their transitive pointee invalidation.
      if (opaque) {
        if ([...resolved.targets.keys()].every(id => !byFunction.has(id))) {
          if (direct) supplyCastedArguments(expr, args);
          else supplyNamedContext(expr, args, ctx);
        }
        const roots = new Set<string>();
        for (const [n, arg] of args.entries()) for (const root of opaqueRoots(expr.args[n], arg, state, ctx)) roots.add(root);
        invalidate(roots, state, ctx);
      }
      for (const [key, effect] of effects) write(key, effect.value, state, ctx, effect.definite && !opaque && effect.count === resolved.targets.size);
      if (discarded) return blank();
      const value = returns.length ? union(...returns) : unknown('Return value unavailable: ' + expressionText(expr.callee));
      return withAliasUncertainty(value, resolved);
    }
    if (expr.kind === 'initializer') return union(...expr.entries.map(entry => evaluate(entry.value, state, ctx)));
    if (expr.kind === 'unknown') for (const child of expr.children ?? []) evaluate(child, state, ctx);
    return unknown(expr.kind==='unknown'&&expr.reason?expr.reason:'Unsupported value expression');
  }
  function execute(body: FlowStatement[], state: State, ctx: Context): State {
    for (const statement of body) {
      if (!state.alive || timedOut || steps > 2_000_000) break;
      if (options.workBudget?.exhausted(ctx.program.id)) { state.incomplete = true; break; }
      if (statement.kind === 'expression') evaluate(statement.value, state, ctx, true);
      else if (statement.kind === 'return') {
        const evaluated = evaluate(statement.value, state, ctx);
        const value = returnStorage.get(ctx.program.id) ? evaluated : unknown('Scalar return is not a tracked callback/storage value'); publish(value, state, ctx);
        ctx.returned = union(ctx.returned, value); ctx.exits.push(clone(state)); state.alive = false;
      } else if (statement.kind === 'branch') {
        // The disabled preprocessor guard enters the shared body without
        // evaluating the prefix/condition. Pure conditions leave that state
        // identical to the enabled branch that also enters the body.
        const disabled = statement.optionalGuard && !effectFree(statement.condition) ? clone(state) : undefined;
        evaluate(statement.condition, state, ctx);
        const yes = clone(state), guard = statement.indexGuard;
        if (guard) {
          const values = guard.values.map(constant).filter((n): n is number => n !== undefined && Number.isSafeInteger(n));
          if (guard.exclude && values.length) {
            const before = read(guard.local, yes);
            const excluded = new Set([...(before.excluded ?? []), ...values]);
            yes.memory.set(guard.local, { ...before, excluded, numbers: new Set([...before.numbers].filter(n => !excluded.has(n))) });
          } else if (values.length) yes.memory.set(guard.local, numeric(values[0]));
        }
        // The true branch owns its clone. The incoming state is available
        // for the false branch, including when there is no else clause.
        const a = execute(statement.then, yes, ctx), b = execute(statement.otherwise, state, ctx);
        state = a.alive && b.alive ? joinStates(a, b) : a.alive ? a : b;
        if (disabled) {
          const through = execute(statement.then, disabled, ctx);
          state = state.alive && through.alive ? joinStates(state, through) : state.alive ? state : through;
        }
      } else if (statement.kind === 'loop') {
        const range = statement.copyRange, limit = range && constant(range.limit);
        if (range && limit && Number.isSafeInteger(limit) && limit > 0 && limit <= 64) {
          const copies = statement.body.slice(0, -1);
          for (let i = 0; i < limit; i++) {
            state.memory.set(range.local, numeric(i));
            state = execute(copies, state, ctx);
          }
          state.memory.set(range.local, numeric(limit));
          continue;
        }
        let combined = clone(state), stable = false;
        const outerWrites = ctx.loopWrites;
        const writes = ctx.loopWrites = new Set<string>();
        const passes = budget?.selective ? 12 : 4;
        for (let n = 0; n < passes; n++) {
          if (n >= 4 && expired(true)) break;
          const before = clone(combined);
          // Track the final iteration's inputs without replaying the body.
          // Copies preserve dependencies, while strong assignments replace them.
          let inputs: Map<string, LoopInput> | undefined;
          if (budget?.selective && n === passes - 1) for (const slot of writes) {
            const value = before.memory.get(slot);
            if (!value || (!value.objects.size && !value.numbers.size && !knownNull(value))) continue;
            const input = { changing:false };
            (inputs ??= new Map()).set(slot, input);
            before.memory.set(slot, {...value, loopInputs:new Set([input])});
          }
          evaluate(statement.condition, before, ctx);
          const after = execute(statement.body, before, ctx), next = joinStates(state, after);
          stable = [...next.memory].every(([key, value]) => combined.memory.has(key) && sameValue(value, combined.memory.get(key)!));
          if (inputs && !stable && !timedOut) markChangingInputs(inputs, combined, next);
          combined = next; if (stable) break;
        }
        ctx.loopWrites = outerWrites;
        if (outerWrites) writes.forEach(slot => outerWrites.add(slot));
        if (!stable && !timedOut && !budget?.exhausted(ctx.program.id)) {
          const reason = `Callback loop propagation limit: ${passes} passes; targets may be incomplete`;
          notice(reason, undefined, true);
          uncertainFunction(reason);
          // An earlier iteration can feed another slot in a later iteration.
          // Include assignments whose value has not changed *yet*.
          for (const slot of writes) {
            const value = read(slot, combined);
            if (budget?.selective && knownNull(value) && !changingInput(value)) continue;
            const widened = union(value, unknown(reason));
            memorySet(combined.memory, slot, widened);
            if (!slot.startsWith('$arg:') && !localSlot(slot, ctx.locals)) put(heap, slot, widened);
          }
        }
        state = combined;
      }
    }
    return state;
  }
  let converged = false;
  function propagateCandidates(args: FunctionArguments, output: Map<string, Observation>) {
    const base = evaluations;
    const done = new Set<string>();
    const evidence = new Map<string, Evidence[]>();
    let pagesReleased = false;
    const complete = callbackGraph(files, index, args, options, (force, total, id) => {
      if (total !== undefined) {
        evaluations = base + total;
        if (activeSymbol?.id !== id) activeSymbol = id ? index.symbol(id) : undefined;
      }
      return expired(force);
    }, (id, total) => {
      activeSymbol = undefined; evaluations = base + total; done.add(id); functionsDone = done.size;
      functionStart = now(); functionStartEvaluations = evaluations;
    }, (call, candidates, copySite) => {
      const reason = callbackCandidate;
      const targets = new Map<string, Evidence[]>();
      for (const [id, location] of candidates) {
        let chain = evidence.get(id);
        if (!chain) evidence.set(id, chain = [{location, reason}]);
        targets.set(id, copySite ? [...chain,{location:copySite,reason:'Indexed callback table copy'}] : chain);
      }
      output.set(call.key, { tableCopy:!!copySite, expression: expressionText(call.callee), kind: 'variable', value: {...unknown(reason), targets} });
    }, () => {
      // Joins also happen after the last function visit. That function is
      // not necessarily responsible for the limit.
      const previous = activeSymbol;
      activeSymbol = undefined;
      notice(callbackTargetLimit);
      activeSymbol = previous;
    }, sparse ? () => { releaseFlowPages(files[0]); pagesReleased = true; } : undefined,
    sparse ? undefined : (key, n) => {
      const value = argumentObservations.get(key)?.values.get(n);
      // A function-wide warning does not undo an observed overwrite or null.
      // Inside a truncated loop, later iterations can still supply new values.
      if (!value || value.params.size || value.objects.size || (!value.nil && !value.targets.size) ||
          value.reasons.some(reason => reason !== 'Callback function work limit reached' &&
            (changingInput(value) || !reason.startsWith('Callback loop propagation limit:')))) return;
      return value.targets.keys();
    }, !sparse && !converged);
    if (sparse && !pagesReleased) releaseFlowPages(files[0]);
    return complete;
  }
  if (sparse) {
    stage = 'propagation'; roundNumber = 1; progress(true);
    converged = propagateCandidates(functionArguments, observations);
  } else propagateOrdered();
  function propagateOrdered() {
  const globalProgram: FlowProgram = { id: 'global', locals: [], params: [], body: [] };
  const persistent = new Map(programs.flatMap(program => persistentLocals(program).map(local => [local.id, local] as const)));
  const globalContext: Context = { program: globalProgram, locals: persistent, exits: [], returned: blank() };
  progress(true);
  for (const program of programs) {
    if (expired()) break;
    collectBodyReads(program.body, { program, locals: new Map(program.locals.map(local => [local.id, local])), exits: [], returned: blank() });
  }
  for (const file of files) for (const init of file.initializers ?? []) {
    if (expired()) break;
    const reads = collectReads(init.value, globalContext);
    linkScalar([init.id], reads);
    if (init.value.kind === 'address') linkScalar(reads, [init.id]);
  }
  const requiredScalars = [...scalarReads];
  for (let n = 0; n < requiredScalars.length && !expired(); n++) for (const source of scalarDependencies.get(requiredScalars[n]) ?? []) {
    if (!scalarReads.has(source)) { scalarReads.add(source); requiredScalars.push(source); }
  }
  scalarDependencies.clear();
  expired(true);
  stage = 'initializers';
  progress(true);
  for (const file of files) for (const init of file.initializers ?? []) {
    if (timedOut) break;
    const local = persistent.get(init.id);
    const symbol = index.symbol(init.id) ?? (local && valueType({ kind: 'name', name: local.name, localId: local.id, location: local.location }, globalContext));
    activeSymbol = symbol; currentLocation = init.location; functionStart = now(); functionStartEvaluations = evaluations;
    if (symbol) {
      const layouts = index.layout(symbol);
      let value = init.value;
      const table = file.context?.prepared.tables?.layouts.find(([line, name, tag]) =>
        symbol.location.line + 1 === line && symbol.name === name && symbol.type?.name === tag);
      if (table && value.kind === 'initializer' && !layouts.some(layout => layout.fields.length)) {
        const [, , , order, slots] = table;
        // Compact flow can omit scalar entries. Preserve their original
        // positions, and leave already designated initializers untouched.
        const fill = (v: Expr, row: number): Expr => {
          if (v.kind !== 'initializer' || !slots[row] || v.entries.some(e => e.path.length)) return v;
          return { ...v, entries: v.entries.map((e, i) => {
            const pos = e.position ?? i, name = e.value.kind === 'address' ? e.value.object : e.value;
            return name.kind === 'name' && order[pos] && slots[row][pos] === name.name
              ? { ...e, path: [order[pos]] } : e;
          }) };
        };
        value = symbol.type?.layers[0] === 'array'
          ? { ...value, entries: value.entries.map((e, i) => e.path.length ? e : { ...e, value: fill(e.value, i) }) }
          : fill(value, 0);
      }
      initializer(init.id, value, layouts, { memory: new Map(), effects: new Map(), alive: true }, globalContext);
    }
  }
  activeSymbol = undefined; currentLocation = undefined;
  stage = 'propagation';
  let lastObservations = new Map<string, Observation>(), lastArguments = new Map<string, ArgumentObservation>();
  // A limited visit can end before an already observed call. Keep the
  // evidence from this same derivation and mark it incomplete below.
  function retainEarlier(calls: Map<string, Observation>, args: Map<string, ArgumentObservation>, reads?: Dependencies) {
    for (const [key, previous] of calls) {
      reads?.observations.add(key);
      const current = observations.get(key);
      observations.set(key, current ? { ...current, value: union(previous.value, current.value) } : {...previous});
    }
    for (const [key, previous] of args) {
      reads?.arguments.add(key);
      const current = argumentObservations.get(key);
      if (!current) argumentObservations.set(key, {...previous, values: new Map(previous.values)});
      else for (const [position, value] of previous.values) current.values.set(position, union(value, current.values.get(position) ?? blank()));
    }
  }
  for (let round = 0; round < 12; round++) {
    activeSymbol = undefined; currentLocation = undefined;
    roundNumber = round + 1; functionsDone = 0; progress(true);
    lastObservations = new Map(observations); lastArguments = new Map(argumentObservations);
    changed = false; observations.clear(); argumentObservations.clear(); steps = 0;
    for (const [id, list] of byFunction) {
      activeSymbol = index.symbol(id); currentLocation = activeSymbol?.location;
      functionStart = now(); functionStartEvaluations = evaluations;
      progress(true);
      if (expired()) break;
      const exits: State[] = [], target = summaries.get(id)!; let returned = blank();
      let cost = costs.get(id);
      if (!cost) { cost = { symbol: activeSymbol?.name ?? id, location: activeSymbol?.location, runs: 0, cacheHits: 0, evaluations: 0, elapsedMs: 0 }; costs.set(id, cost); }
      const previous = completed.get(id);
      if (previous && options.workBudget?.exhausted(id)) {
        previous.observations.forEach((value, key) => observations.set(key, {...value, value: union(value.value, unknown('Callback function work limit reached'))}));
        previous.arguments.forEach((value, key) => argumentObservations.set(key, {...value, values: new Map([...value.values].map(([n, observed]) => [n, union(observed, unknown('Callback function work limit reached'))]))}));
        functionsDone++; continue;
      }
      const changedInput = previous?.dependencies.functions.find(([key, version]) => dependencyVersion(key) !== version);
      const invalidation = !previous ? 'first-run'
        : previous.dependencies.heap.some(([key, value]) => heap.get(key) !== value) ? 'heap'
        : changedInput ? (parameterInfo.has(changedInput[0]) ? 'parameters' : 'callees')
        : previous.dependencies.regions.some(([slot, count]) => matchingRegions(heapRegions, slot).length !== count) ? 'regions'
        : previous.dependencies.shapes.some(([root, version]) => (heapShapes.get(root) ?? 0) !== version) ? 'shapes' : undefined;
      if (previous && !invalidation) {
        cost.cacheHits++;
        previous.observations.forEach((value, key) => observations.set(key, value));
        previous.arguments.forEach((value, key) => argumentObservations.set(key, value)); functionsDone++; continue;
      }
      cost.runs++;
      if (invalidation) { cost.invalidations ??= {}; cost.invalidations[invalidation] = (cost.invalidations[invalidation] ?? 0) + 1; }
      dependencies = { heap: new Map(), functions: new Map(), shapes: new Map(), regions: new Map(), observations: new Set(), arguments: new Set() };
      // Paged locals must not be decoded again for each exported region.
      const locals = list.map(program => new Map(program.locals.map(local => [local.id, local])));
      for (const [variant, program] of list.entries()) {
        if (expired()) break;
        const ctx: Context = { program, locals: locals[variant], exits: [], returned: blank() };
        const state: State = { memory: new Map(), effects: new Map(), alive: true };
        program.params.forEach((local, n) => {
          const layouts = parameterLayouts.get(id)?.[n] ?? [];
          const variants = (layouts.length ? layouts : [undefined]).map(layout => {
            const branch = layouts.length > 1 ? clone(state) : state;
            // Pointers stay symbolic until objects() or materialize() reads
            // them. By-value copies and forwarded contexts read at entry,
            // including when their first caller has not yet been visited.
            if (!layout?.layers.length) depend(id + ':param:' + n);
            if (layout && !layout.layers.length && layout.fields.length) {
              const supplied = target.params[n];
              copyStorage(local, supplied ? objects(supplied) : blank(), layout, branch, ctx);
            } else {
              const supplied = target.params[n];
              if (!layout?.layers.length && supplied?.objects.size && supplied.reasons.includes(contextReason)) {
                branch.memory.set(local, { ...unknown(contextReason), ...objects(supplied), evidence: supplied.evidence });
                return branch;
              }
              const pointer = layout?.layers[0] === 'array' || (layout?.layers[0] === 'pointer' && layout.layers[1] !== 'function');
              const callable = layout?.layers.includes('function');
              branch.memory.set(local, pointer || callable ? { ...blank(), params: new Set(callable || !layout?.id ? [id + ':param:' + n] : []), objects: new Set(pointer ? [paramRoot(id, n)] : []) } : unknown('Scalar argument/index is not propagated across functions'));
            }
            return branch;
          });
          if (variants.length > 1) Object.assign(state, variants.slice(1).reduce(joinStates, variants[0]));
        });
        graphScope = id;
        try {
          const end = execute(program.body, state, ctx);
          if (end.alive) ctx.exits.push(end);
        } catch (error) {
          if (error !== graphLimit) throw error;
          // Do not publish definite effects from a half-evaluated path.
          // The existing omitted-write pass marks the affected storage.
          exits.length = 0;
          break;
        } finally { graphScope = undefined; aliasesByInput.clear(); }
        exits.push(...ctx.exits); returned = union(returned, ctx.returned, ...(program.incomplete??[]).map(unknown));
      }
      const exhausted = options.workBudget?.exhausted(id);
      if (exhausted) {
        if (previous) retainEarlier(previous.observations, previous.arguments, dependencies);
        uncertainFunction('Callback function work limit reached', id);
        notice('Callback function work limit reached', undefined, true);
      }
      const uncertainty = localUncertainty.get(id);
      if (uncertainty) {
        const extra = Array.from(uncertainty, unknown);
        returned = union(returned, ...extra);
        // A stopped path can omit both later writes and later registrations.
        // Retain earlier candidates but do not treat them as the only values
        // supplied to a callback parameter, including in another function.
        const callees = new Set(writeFootprints.get(id)?.calls);
        for (const key of dependencies.functions.keys()) if (summaries.has(key)) callees.add(key);
        for (const callee of callees) {
          const layouts = parameterLayouts.get(callee);
          if (!layouts || !activeSymbol) continue;
          for (const [n, variants] of layouts.entries()) if (variants.some(layout => layout.layers.length || layout.fields.length)) {
            supply(callee, n, missingSupply, activeSymbol.location);
          }
        }
        for (const key of dependencies.observations) {
          const observation = observations.get(key)!;
          observation.value = union(observation.value, ...extra);
        }
        for (const key of dependencies.arguments) {
          const values = argumentObservations.get(key)!.values;
          for (const [n, value] of values) values.set(n, union(value, ...extra));
        }
      }
      const nextReturns = joined(target.returns, returned);
      if (!sameValue(nextReturns, target.returns)) {
        changed = true;
        const token = id + ':return';
        valueVersions.set(token, (valueVersions.get(token) ?? 0) + 1);
      }
      target.returns = nextReturns;
      const all = exits.length ? exits.slice(1).reduce((a, b) => joinStates(a, b), exits[0]) : undefined;
      if (all?.incomplete && !target.incomplete) { target.incomplete = true; target.version++; changed = true; }
      function omitSummaryRegion(root: string) {
        target.omittedRegions ??= new Set();
        if (target.omittedRegions.has(root)) return;
        if (target.omittedRegions.size >= storageLimit) { projectIncomplete = true; return; }
        target.omittedRegions.add(root); target.version++; changed = true;
      }
      if(uncertainty || list.some(program=>program.incomplete?.length)) {
        const limited = budget?.selective && uncertainty && Array.from(uncertainty).some(orderedCallbackLimit);
        for(const root of omittedWrites(id,list.some(program=>!!program.incomplete?.length))) {
          if (limited) skippedWrite(root);
          omitSummaryRegion(root);
          if(!root.startsWith('$arg:')&&!heapRegions.has(root)) {
            heapRegions.add(root);registerRegion(heapRegions,root);changed=true;
          }
        }
      }
      for (const [root, exported] of all?.omittedRegions ?? []) {
        if (exported && !locals.some(table => localSlot(root, table)))
          omitSummaryRegion(root);
      }
      for (const [root, change] of all?.regions ?? []) {
        if (!change.exported) continue;
        if (locals.some(table => localSlot(root, table))) continue;
        const previous = target.regions.get(root), shallow = change.shallow === true && previous?.shallow !== false;
        if (previous?.definite !== change.definite || previous?.shallow !== shallow) {
          if (!target.regions.has(root) && target.regions.size >= storageLimit) {
            omitSummaryRegion(root); notice(`Callback region limit: ${storageLimit} reachable objects; targets may be incomplete`, undefined, true,
              () => storageDetail('function-regions', target.regions.keys(), root, target.regions.size)); target.incomplete = true; continue;
          }
          target.regions.set(root, { definite: change.definite, shallow }); target.version++; changed = true;
        }
      }
      for (const [key, definite] of all?.effects ?? []) {
        if (!target.effects.has(key) && target.effects.size >= storageLimit) {
          if (!target.incomplete) { target.incomplete = true; target.version++; changed = true; }
          if (!target.regions.has(key)) {
            if (target.regions.size < storageLimit) { target.regions.set(key, { definite: false, shallow: false }); target.version++; changed = true; }
            else { omitSummaryRegion(key); notice(`Callback region limit: ${storageLimit} reachable objects; targets may be incomplete`, undefined, true,
              () => storageDetail('function-regions', target.regions.keys(), key, target.regions.size)); }
          }
          notice(`Callback mutation limit: ${storageLimit} slots per function; targets may be incomplete`, storageLimit, false, () => storageDetail('function-effects', target.effects.keys(), key, target.effects.size)); continue;
        }
        const old = target.effects.get(key), finalValue = read(key, all!), value = old ? joined(old.value, finalValue) : finalValue;
        const strong = definite && !uncertainty;
        if (!old || !sameValue(old.value, value) || old.definite !== strong) { changed = true; target.version++; }
        target.effects.set(key, { value, definite: strong });
      }
      if (uncertainty) {
        const extra = Array.from(uncertainty, unknown);
        for (const effect of target.effects.values()) {
          const value = union(effect.value, ...extra);
          if (effect.definite || !sameValue(value, effect.value)) { changed = true; target.version++; }
          effect.value = value;
          effect.definite = false;
        }
      }
      completed.set(id, { dependencies: snapshot(dependencies, exhausted), observations: new Map([...dependencies.observations].map(key => [key, observations.get(key)!])),
        arguments: new Map([...dependencies.arguments].map(key => [key, argumentObservations.get(key)!])) });
      cost.evaluations += evaluations - functionStartEvaluations;
      cost.elapsedMs += Math.max(0, now() - functionStart);
      functionsDone++;
      dependencies = undefined;
    }
    if (timedOut) break;
    // Indirect calls can gain an indexed implementation after their callers run.
    if (!changed && pendingContexts.size) {
      for (const { key, fn, to, arg, location } of pendingContexts.values()) {
        const value = observations.get(key)?.value;
        // A null or uninitialized dispatch slot alone cannot identify an external call.
        if (value && (value.targets.size || value.reasons.some(reason => reason.startsWith(unknownName))) &&
            [...value.targets.keys()].every(id => !byFunction.has(id)))
          supply(fn, to, arg, location, true);
      }
      pendingContexts.clear();
    }
    if (!changed) { converged = true; break; }
  }
  activeSymbol = undefined; currentLocation = undefined;
  if (timedOut) retainEarlier(lastObservations, lastArguments);
  if (!converged && !timedOut) notice(callbackPropagationLimit);
  }
  // Suppliers may have settled after a consumer exhausted its allowance.
  // Read only the observed parameter and field. Never match on a field name
  // alone, re-run statements, or turn a bounded result into a complete one.
  if (converged && !timedOut && budget?.selective) {
    const fields = new Map<string, Value>();
    finalReads = budget.maximum.functionWork;
    try {
      for (const observation of observations.values()) {
        const member = observation.member;
        if (!member || !budget.exhausted(member.fn)) continue;
        if (expired(true)) break;
        const key = member.root + '.' + member.field;
        let found = fields.get(key);
        if (!found) {
          const aliases = objects(member.root);
          chargeGraph(1 + aliases.objects.size);
          found = blank();
          for (const root of physicalObjects(aliases.objects)) {
            const stored = heap.get(root + '.' + member.field);
            if (stored) found = joined(found, materialize(stored));
          }
          fields.set(key, found);
        }
        if (!found.targets.size || containsKeys(observation.value.targets, found.targets)) continue;
        const frame = { location: member.location, reason: 'Member of an indexed caller argument after the function work limit' };
        observation.value = union(observation.value, evidence({...blank(), targets: found.targets, unknown: true}, frame));
      }
    } catch (error) {
      if (error !== graphLimit) throw error;
    } finally { finalReads = undefined; }
  }
  // Propagate each reachable (slot, target) pair once. Publish only after
  // convergence, so a stop or storage guard cannot certify coverage.
  let fallback: { calls: Map<string, Observation>; args: FunctionArguments } | undefined;
  const missingCallers = new Set<string>();
  function limitedFunction(id: string) {
    const reasons = localUncertainty.get(id);
    return reasons && Array.from(reasons).some(orderedCallbackLimit);
  }
  function affectedValue(value: Value) {
    return !!value.omittedSupply || value.reasons.some(reason => orderedCallbackLimit(reason) || reason === missingWrite);
  }
  // Small projects need a graph only for a skipped call or an affected,
  // unresolved read. The read can be in a different function from the limit.
  function hasCandidateGap() {
    for (const observation of argumentObservations.values()) {
      if (expired()) return false;
      for (const value of observation.values.values())
        if (changingInput(value) && !value.targets.size && affectedValue(value)) return true;
    }
    for (const [key, fn] of indirectCalls) {
      if (expired()) break;
      const observation = observations.get(key);
      if (!observation) {
        if (limitedFunction(fn)) return true;
      } else if ((!observation.cleared || changingInput(observation.value)) && !observation.value.targets.size && affectedValue(resultValue(observation.value))) return true;
    }
    return false;
  }
  // The independent candidate graph has its own fixed point. A pass
  // limit on the ordered analysis must not suppress unrelated local gaps.
  const passLimitOnly = !converged && projectNotices.size === 1 && projectNotices.has(callbackPropagationLimit);
  if (!sparse && !timedOut && ((converged && !projectIncomplete) || passLimitOnly) && budget?.selective &&
      [...notices].some(orderedCallbackLimit) && (budget.usage().callbacks >= budget.maximum.projectWork || hasCandidateGap())) {
    stage = 'candidates'; functionsDone = 0; progress(true);
    if (!expired(true)) {
      const calls = new Map<string, Observation>();
      const args = new FunctionArguments(files, index, true);
      if (propagateCandidates(args, calls) && !expired(true) && !notices.has(callbackTargetLimit)) {
        // A skipped indirect call has no direct callee in the write footprint.
        // Match the recovered destination before considering parameter reads.
        for (const key of indirectSuppliers) {
          if (observations.has(key) || !limitedFunction(indirectCalls.get(key)!)) continue;
          for (const target of calls.get(key)?.value.targets.keys() ?? []) missingCallers.add(target);
        }
        // Follow direct forwarding through wrappers once per reachable
        // function. Only reads missing an indexed supply can use this path.
        for (const fn of missingCallers) {
          if (expired()) break;
          for (const target of writeFootprints.get(fn)?.calls ?? []) missingCallers.add(target);
        }
        if (!timedOut) fallback = { calls, args };
      }
    }
  }
  // An isolated dispatch cannot establish convergence of the original project.
  if (options.preservePropagationLimit) {
    projectIncomplete = true;
    projectNotices.add(callbackPropagationLimit);
  }
  // Attach once, after all measured runs (including a stopped run) have finished.
  // These are cumulative propagation costs, not the location of the first limit.
  const firstDetail = details.values().next().value;
  if (firstDetail) firstDetail.costs = [...costs.values()].sort((a, b) => b.evaluations - a.evaluations).slice(0, 8)
    .map(cost => ({ ...cost, elapsedMs: Math.round(cost.elapsedMs) }));
  function resultValue(observed: Value) {
    const value = materialize(observed);
    return value.shared && sharedUncertainty.size ? union(value, ...Array.from(sharedUncertainty, unknown)) : value;
  }
  for (const observation of argumentObservations.values()) for (const [n, observed] of observation.values) {
    const value = resultValue(observed);
    functionArguments.add(observation.call, n, new Map([...value.targets].map(([id, chain]) => [id, frames([...chain, ...value.evidence])])),
      true, value.unknown || value.nil || !converged || projectIncomplete, [...new Set([...value.reasons, ...projectNotices])]);
  }
  const warningSource = files.find(file => mayHaveCalls(file) && file.references.some(ref => ref.kind === 'call')) ?? files[0];
  const warningFile = warningSource && fileKey(warningSource);
  let unmatched = false;
  function publishFile(file: FileAnalysis) {
    const coverage = fallback && new CallbackCoverage();
    let modified = false; const refs: ReferenceRecord[] = [];
    for (const ref of mayHaveCalls(file) ? file.references : []) {
      let observation = ref.kind === 'call' && ref.flowKey ? observations.get(ref.flowKey) : undefined;
      if (!observation && ref.kind === 'call' && ref.functionId && ref.flowKey) {
        const reasons = localUncertainty.get(ref.functionId);
        if (reasons && (ref.indirect || indirectCalls.has(ref.flowKey) || fallback?.calls.has(ref.flowKey) || resolvesVariable(ref)))
          observation = { expression: ref.name, kind: 'variable', value: union(...Array.from(reasons, unknown)) };
      }
      if (!observation) {
        if (!converged && (timedOut || projectIncomplete) && ref.kind === 'call' && ref.flowKey &&
          (ref.indirect || resolvesVariable(ref))) {
          modified = true;
          refs.push({ ...ref, inference: { expression: ref.name, evidence: [], incomplete: true,
            reasons: ['Callback call was not evaluated before analysis stopped; no target resolution is available.', ...projectNotices] } });
        } else refs.push(ref);
        continue;
      }
      modified = true;
      let value = resultValue(observation.value);
      if (fallback && ref.flowKey) {
        const missingCaller = value.unbound && ref.functionId && missingCallers.has(ref.functionId);
        const suggestion = fallback.calls.get(ref.flowKey);
        const affected = !!missingCaller || affectedValue(value) || !!suggestion?.tableCopy;
        const recovered = observation.cleared && !changingInput(value) ? empty.targets : suggestion?.value.targets;
        // Until ordered propagation settles, never join competing writers.
        const candidates = passLimitOnly && !suggestion?.tableCopy && recovered && recovered.size > 1 ? undefined : recovered;
        coverage!.record(ref, observation.expression, affected, value.targets, candidates);
        // Joining callers can include stale assignments. Fill only gaps,
        // preserving ordered overwrites and the unknown alternative.
        if (affected && !value.targets.size && candidates?.size)
          value = {...value, targets:candidates, unknown:true, reasons:[...value.reasons, callbackCandidate]};
      }
      const incomplete = value.unknown || value.nil || !value.targets.size || !converged || projectIncomplete;
      const inference = { expression: observation.expression, evidence: value.evidence, incomplete, reasons: [...new Set([...value.reasons, ...projectNotices, ...(value.nil ? ['Some paths have a null/non-callable value'] : [])])] };
      refs.push({ ...ref, kind: 'reference', indirect: ref.indirect || (observation.kind === 'variable' && index.resolveReference(ref).some(symbol => symbol.kind === 'function')) });
      for (const [targetId, chain] of value.targets) refs.push({
        ...ref, id: ref.id + ':target:' + targetId, name: index.symbol(targetId)?.name ?? ref.name, targetId, indirect: false, callKind: 'inferred',
        inference: { ...inference, evidence: frames([...chain, ...value.evidence]) }
      });
      if (incomplete) refs.push({ ...ref, id: ref.id + ':unknown', targetId: undefined, indirect: true, callKind: 'indirect', unresolvedKind: observation.kind, inference });
    }
    const unique = uniqueCalls(refs);
    const diagnostics = [...details.values()].filter(detail => detail.location ? locationKey(detail.location) === fileKey(file) : fileKey(file) === warningFile);
    const extra = omitted.get(fileKey(file));
    const messages = new Set(diagnostics.map(detail => detail.message));
    if (extra) for (const message of extra) messages.add(message);
    const warnings = Array.from(messages, message => extra?.has(message) ? message + omittedCallbackSamples : message);
    if (fileKey(file) === warningFile)
      for (const message of omitted.get(undefined) ?? []) warnings.push(message + omittedProjectCallbackSample);
    modified ||= unique.length !== refs.length;
    const argumentsFound = functionArguments.forFile(fileKey(file));
    const callbackFallback = coverage?.summary(warnings.some(orderedCallbackLimit));
    if (callbackFallback?.unmatched) unmatched = true;
    if (fallback && !passLimitOnly) {
      const known = new Set(argumentsFound.map(row => row.id));
      for (const row of fallback.args.forFile(fileKey(file))) {
        if (row.functionId && row.argument?.inferred && !known.has(row.id) && limitedFunction(row.functionId))
          argumentsFound.push(row);
      }
    }
    if (!modified && !warnings.length && !argumentsFound.length) return file;
    const fingerprint = fingerprintOf([unique.filter(ref => ref.inference).map(ref => [ref.id, ref.name, ref.targetId, ref.callKind, ref.inference]), warnings, argumentsFound, diagnostics, callbackFallback]);
    const previous = fileCache!.get(file);
    if (previous?.fingerprint === fingerprint) return previous.result;
    const result = reviseAnalysis(file, { ...(modified ? {references: unique} : {}), issues: [...file.issues, ...warnings], callbackFallback, callbackDiagnostics: diagnostics.length ? diagnostics : undefined, functionArguments: argumentsFound.length ? argumentsFound : undefined });
    fileCache!.set(file, { fingerprint, result }); return result;
  }
  const results: FileAnalysis[] = [];
  for (const file of files) {
    options.onFileProgress?.();
    if (fallback && expired(true)) break;
    results.push(publishFile(file));
  }
  if (fallback && expired(true)) {
    // A late stop must also reach the warning file, which may have been
    // published before the interruption. Reuse the ordered observations.
    fallback = undefined;
    results.length = 0;
    for (const file of files) results.push(publishFile(file));
  }
  const kinds = new Set([...details.values()].map(detail => detail.kind));
  // Diagnostic samples are capped, but the terminal reason must not be lost.
  const outcome: CallbackProgress['outcome'] = notices.has(callbackCancelled) ? 'cancelled' : kinds.has('time') ? 'time'
    : notices.has(callbackMemoryLimit) ? 'memory' : fallback && !unmatched && results.some(file => file.callbackFallback?.sites) && [...notices].every(orderedCallbackLimit) ? 'completed'
    : kinds.has('work') || [...notices].some(message => message.includes('work limit')) ? 'work' : notices.size ? 'limited' : 'completed';
  const finalProgress = progress(true, outcome);
  if (timedOut || [...notices].some(message => message.includes('work limit'))) projectCache.delete(owner);
  else if (cacheable) projectCache.set(owner, { inputs: files, results, analyzeCallbacks, storageLimit, progress: finalProgress });
  return results;
}
