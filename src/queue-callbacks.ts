import { CallbackAnalysisOptions, CallbackDiagnostic, FileAnalysis, FlowExpression as Expr, FlowProgram, FlowStatement, Location, QueueAnalysisSummary, ReferenceRecord, SymbolRecord, fileKey, locationKey, omittedCallbackSamples } from './model';
import { callbackCandidate, callbackQueueLimit } from './callback-graph';
import { callbackSampleLimit, callbackSite, trimCallbackDiagnostics } from './callback-diagnostics';
import { AnalysisWorkBudget } from './analysis-budget';
import { RelationIndex } from './relations';
import { mayHaveCalls, reviseAnalysis } from './worker-references';

type Call = Extract<Expr, {kind: 'call'}>;
type Name = Extract<Expr, {kind: 'name'}>;
type Step = { location: Location; reason: string; order: number };
interface Value { pointer?: string; global?: string; target?: SymbolRecord; steps?: Step[]; received?: string }
interface Channel { key: string; taskContext?: boolean }
interface Message { channel: string; fields: [string, Value][] }
const sends = /^(?:MPU_)?xQueue(?:GenericSend|Send(?:ToBack|ToFront)?|Overwrite)(?:FromISR)?$/;
const receives = /^(?:MPU_)?xQueueReceive(?:FromISR)?$/;
const limitPriority = {depth:1,evidence:2,path:3,project:4};
type QueueLimit = keyof typeof limitPriority;
interface QueueSample {
  cause: QueueLimit; counts: Record<QueueLimit,number>;
  symbol?: string; location: Location; scopeEvaluations: number; scopeElapsedMs: number;
}

// Unchanged files can outlive an edit to any other queue. Preserve one warning
// per source even when the project has no room for another detailed example.
function queueWarnings(files: FileAnalysis[], samples: Map<string, QueueSample>, primary: QueueSample,
  evaluations: number, elapsedMs: number): FileAnalysis[] {
  // A replay can receive an earlier result. Replace that file's prior queue
  // warning before reserving slots, or each replay displaces another sample.
  let remaining = 0;
  const base = files.map(file => {
    if (samples.has(fileKey(file)) && file.issues.some(issue=>issue.startsWith(callbackQueueLimit)))
      file = reviseAnalysis(file,{issues:file.issues.filter(issue=>!issue.startsWith(callbackQueueLimit)),
        callbackDiagnostics:file.callbackDiagnostics?.filter(detail=>!detail.message.startsWith(callbackQueueLimit))});
    remaining += file.callbackDiagnostics?.length ?? 0;
    return file;
  });
  remaining = Math.min(remaining,callbackSampleLimit-1);
  let extras = callbackSampleLimit-remaining-1; // Reserve the highest priority stop.
  return base.map(original => {
    const file = trimCallbackDiagnostics(original,remaining);
    const diagnostics = file.callbackDiagnostics ?? [];
    remaining -= diagnostics.length;
    const sample = samples.get(fileKey(file));
    if (!sample) return file;
    const {cause,counts:{project,path,evidence,depth},location,symbol,scopeElapsedMs,scopeEvaluations} = sample;
    const message = `${callbackQueueLimit} (${cause}, project=${project}, path=${path}, evidence=${evidence}, depth=${depth}). Some targets may be missing.`;
    if (sample !== primary) {
      if (!extras) return reviseAnalysis(file,{issues:[...file.issues,message + omittedCallbackSamples]});
      extras--;
    }
    const detail: CallbackDiagnostic = {kind:'work',stage:'queue',message,location,symbol,
      evaluations,elapsedMs,scopeElapsedMs,scopeEvaluations};
    return reviseAnalysis(file,{issues:[...file.issues,message],callbackDiagnostics:[...diagnostics,detail]});
  });
}

// Each receiver starts with a fresh store. The channel and callback fields
// determine its calls, and the evidence lengths determine the path limits.
// A shorter proof can succeed after a long one was cut off.
function sameDelivery(a: Message, b: Message) {
  return a.channel === b.channel && a.fields.length === b.fields.length &&
    a.fields.every(([path,data],i) => {
      const [otherPath,other] = b.fields[i];
      return path === otherPath && data.target?.id === other.target?.id && data.steps?.length === other.steps?.length;
    });
}

function uncast(expr: Expr): Expr {
  while (expr.kind === 'cast') expr = expr.object;
  return expr;
}
function display(expr: Expr): string {
  if (expr.kind === 'member') return display(expr.object) + (expr.arrow ? '->' : '.') + expr.field;
  if (expr.kind === 'cast') return display(expr.object);
  if (expr.kind === 'dereference') return '*' + display(expr.object);
  return expr.kind === 'name' ? expr.name : expr.kind;
}

// Follow one concrete callback registration at a time. The RTOS copies a
// message (often a pointer) at send time. Joining field slots across calls
// would let an unrelated dispatcher invoke another request's callback.
export function suggestQueueCallbacks(expanded: FileAnalysis[], derived: FileAnalysis[],
  options: CallbackAnalysisOptions = {}, memoryPressure?: () => boolean): FileAnalysis[] {
  const budget = options.workBudget ?? new AnalysisWorkBudget(options.workLimits, options.workLimits === undefined);
  const queueLimit = budget.maximum.projectWork;
  const summary: QueueAnalysisSummary = {checks:0,runs:0,added:0,limited:0,outcome:'completed'};
  const now = options.now ?? (() => performance.now()), started = now();
  const samples = new Map<string,QueueSample>();
  let primary: QueueSample | undefined;
  function finish(result = derived) {
    if (primary && summary.outcome === 'work')
      result = queueWarnings(result,samples,primary,summary.checks,Math.max(0,Math.round(now()-started)));
    options.onQueue?.(summary);
    return result;
  }
  function stopped() {
    if (options.shouldCancel?.()) summary.outcome = 'cancelled';
    else if (memoryPressure?.()) summary.outcome = 'memory';
    else if (budget.projectExhausted) summary.outcome = 'work';
    else return false;
    return true;
  }
  const senders = new Set<string>(), receivers = new Set<string>(), hosts = new Set<FileAnalysis>();
  const active: FileAnalysis[] = [];
  for (const file of expanded) {
    if (stopped()) return finish();
    if (!file.programs?.length || file.analysisPolicy?.propagateCallbacks === false || !mayHaveCalls(file)) continue;
    active.push(file);
    for (const ref of file.references) {
      if (ref.kind !== 'call' || !ref.access || ref.indirect || !ref.functionId) continue;
      if (sends.test(ref.name)) senders.add(ref.functionId);
      else if (receives.test(ref.name)) receivers.add(ref.functionId);
      else continue;
      hosts.add(file);
    }
  }
  if (!senders.size || !receivers.size) {
    summary.outcome = 'skipped';
    return finish();
  }
  options.onQueueStart?.();
  const index = new RelationIndex('bindings');
  for (const file of expanded) {
    if (stopped()) return finish();
    index.update(file);
  }
  function resolve(expr: Name) {
    if (expr.localId || expr.alternatives?.length || expr.globalFallback) return;
    const found = index.resolveReference({id:'', kind:'reference', name:expr.name, location:expr.location, conditions:[], macroIds:[]});
    return found.length === 1 && found[0].definition ? found[0] : undefined;
  }
  const programs = new Map<string, FlowProgram>();
  const callers = new Map<string, Set<string>>();
  const queueNames = new Set([...senders,...receivers].map(id => index.symbol(id)?.name));
  for (const file of active) {
    if (stopped()) return finish();
    // A caller in a different file can supply the concrete queue object.
    // Outside the transport files retain only those direct callers.
    const host = hosts.has(file), selected = new Set<string>();
    for (const ref of file.references) {
      if (ref.kind !== 'call' || !ref.functionId || !ref.access || ref.indirect ||
          (!host && !queueNames.has(ref.name)) || sends.test(ref.name) || receives.test(ref.name)) continue;
      const [fn, other] = index.resolveReference(ref, true);
      if (!fn?.definition || fn.kind !== 'function' || other || (!host && !senders.has(fn.id) && !receivers.has(fn.id))) continue;
      const users = callers.get(fn.id) ?? new Set();
      users.add(ref.functionId); callers.set(fn.id, users);
      if (!host) selected.add(ref.functionId);
    }
    // Expanded alternatives precede the unexpanded fallback. Never combine
    // assignments from distinct macro variants of one function.
    for (const program of file.programs!)
      if ((host || selected.has(program.id)) && !programs.has(program.id)) programs.set(program.id, program);
  }
  // Walk backwards from actual send sites to narrow the set of entry points.
  const entry = new Set(senders), receiverRoots = new Set(receivers);
  for (const id of entry) for (const caller of callers.get(id) ?? []) entry.add(caller);
  const boundReceivers = new Set<string>();
  for (const id of receivers) {
    for (const caller of callers.get(id) ?? []) {
      receiverRoots.add(caller); boundReceivers.add(id);
    }
  }
  const byChannel = new Map<string, Set<string>>();
  const survey: Message = {channel: '', fields: []};
  const names = new Set([...entry].map(id => index.symbol(id)?.name));
  const output = new Map<string, Map<string, ReferenceRecord>>();
  const localCalls = new Set<string>();
  const queueReason = 'Queue delivery and callback execution depend on runtime control flow.';
  const derivedByKey = new Map(derived.map(file => [fileKey(file), file]));
  let current: {key:string; sites: Map<string,ReferenceRecord>} | undefined;
  function publish(call: Call, target: SymbolRecord, steps: Step[]) {
    const file = locationKey(call.location);
    if (current?.key !== file) {
      const sites = new Map<string,ReferenceRecord>();
      for (const ref of derivedByKey.get(file)?.references ?? [])
        if (ref.kind === 'call' && ref.flowKey && ref.access && !ref.targetId)
          sites.set(ref.flowKey, ref);
      current = {key:file,sites};
    }
    const ref = current.sites.get(call.key);
    if (!ref) return;
    const additions = output.get(file) ?? new Map();
    const id = ref.id + ':queue:' + target.id;
    const key = callbackSite(ref, display(call.callee)) + ':' + target.id;
    if (additions.has(key)) return;
    // Pointer propagation may stop before classifying a plain local call.
    // Replay has the actual received value. Preserve both its variable use
    // and an unresolved indirect call, just as the general solver does.
    if (!ref.indirect && !ref.inference?.incomplete) {
      const fn = uncast(call.callee);
      if (fn.kind !== 'name' || !fn.localId || fn.alternatives?.length || fn.globalFallback) return;
      localCalls.add(ref.id);
      additions.set(ref.id, {...ref, id:ref.id + ':unknown', indirect:true, callKind:'indirect', unresolvedKind:'variable',
        inference:{expression:fn.name,evidence:[],incomplete:true,reasons:[queueReason]}});
    }
    const evidence = [...new Set(steps)].sort((a,b) => a.order-b.order).map(({location,reason}) => ({location,reason}));
    additions.set(key, {...ref, id, targetId:target.id, name:target.name, callKind:'inferred', indirect:false, unresolvedKind:undefined,
      inference:{expression:display(call.callee), evidence, incomplete:true, reasons:[queueReason,...(ref.inference?.reasons ?? [])]}});
    output.set(file, additions);
  }
  const interrupted = {}, overLimit = {}, projectLimit = {};
  let order = 0, lastDelivery: Message | undefined;
  function step(location: Location, reason: string) { return {location,reason,order:order++}; }
  function run(root: string, argumentsAtSite: Value[], message?: Message) {
    summary.runs++;
    // The store contains only callback cells and aliases of this invocation.
    // No project-wide heap, queued values or function summaries are retained.
    let memory = new Map<string, Value>(), work = 0, serial = 0;
    const stack = new Set<string>();
    function execute(id: string, args: Value[], dispatch: Step[] = [], payload?: string) {
      const program = programs.get(id);
      if (!program) return;
      const entered = now(), previous = summary.checks;
      function noteLimit(cause: QueueLimit, at?: Location) {
        const limits = summary.limits ??= {};
        limits[cause] = (limits[cause] ?? 0) + 1;
        summary.limited++;
        summary.outcome = 'work';
        if (!budget.selective) return;
        const symbol = index.symbol(id), location = at ?? symbol?.location;
        if (!location) return;
        const key = locationKey(location), prior = samples.get(key);
        const counts = prior?.counts ?? {project:0,path:0,evidence:0,depth:0};
        counts[cause]++;
        if (prior && limitPriority[cause] <= limitPriority[prior.cause]) return;
        const sample = {cause,counts,location,symbol:symbol?.name,scopeEvaluations:summary.checks-previous,
          scopeElapsedMs:Math.max(0,Math.round(now()-entered))};
        samples.set(key,sample);
        if (!primary || limitPriority[cause] > limitPriority[primary.cause]) primary = sample;
      }
      if (!budget.selective && budget.exhausted(id)) return noteLimit('path');
      // Record the call that could not be followed, then resume its caller.
      function invoke(next: string, at: Location, actual: Value[], route: Step[], received?: string) {
        if (stack.size >= 10 || stack.has(next)) {
          if (programs.has(next)) noteLimit('depth',at);
          return;
        }
        execute(next,actual,route,received);
      }
      function withStep(value: Value, frame: Step, route: Step[] = []) {
        if (!value.target) return value;
        if (value.steps!.length + route.length > 48) {
          noteLimit('evidence',frame.location);
          throw overLimit;
        }
        return {...value, steps:[...route,...value.steps!,frame]};
      }
      function check(expr: Expr) {
        if ((summary.checks & 127) === 0 && stopped()) throw interrupted;
        if (budget.progressive && summary.checks >= queueLimit) {
          noteLimit('project',expr.location);
          throw projectLimit;
        }
        // The automatic replay has a separate bounded allowance, including
        // functions whose general pointer propagation has already stopped.
        const result = budget.selective ? budget.consumeProject(1,'callbacks') : budget.consume(id,1,'callbacks');
        summary.checks++;
        if (result !== 'ok') {
          noteLimit(result === 'project-limit' ? 'project' : 'path',expr.location);
          throw projectLimit;
        }
        if (++work > 4096 || memory.size > 256) {
          noteLimit('path',expr.location);
          throw overLimit;
        }
      }
      stack.add(id);
      const prefix = ++serial + '/';
      const locals = new Map(program.locals.map(local => [local.id,local]));
      program.params.forEach((param, n) => {
        if (args[n]) memory.set(prefix + param, args[n]);
      });
      function slot(expr: Expr): string | undefined {
        if (expr.kind === 'cast') return slot(expr.object);
        if (expr.kind === 'name') return expr.localId && !expr.alternatives?.length && !expr.globalFallback ? prefix + expr.localId : undefined;
        if (expr.kind === 'dereference') return value(expr.object).pointer;
        if (expr.kind === 'member') {
          const base = expr.arrow ? value(expr.object).pointer : slot(expr.object);
          if (base) return base + '.' + expr.field;
        }
      }
      function value(expr: Expr): Value {
        expr = uncast(expr);
        if (expr.kind === 'address') {
          const pointer = slot(expr.object);
          if (pointer) return {pointer};
          expr = uncast(expr.object);
        }
        if (expr.kind === 'name' && !expr.localId) {
          const symbol = resolve(expr);
          if (symbol?.kind === 'function') return {target:symbol,steps:[]};
          if (symbol?.kind === 'variable') return {global:symbol.id};
        }
        const at = slot(expr);
        if (!at) return {};
        return memory.get(at) ?? {pointer:'*' + at};
      }
      const members = (base: string) => [...memory].filter(([key]) => key.startsWith(base + '.'));
      function reset(base: string) {
        memory.delete(base);
        for (const [key] of members(base)) memory.delete(key);
      }
      function assign(at: string, rhs: Expr, write: Step) {
        if (rhs.kind === 'initializer') {
          reset(at);
          for (const {path,value} of rhs.entries) {
            check(value);
            if (path.length && path.every(p => typeof p === 'string' && p !== '*'))
              assign(at + '.' + path.join('.'),value,write);
          }
          return;
        }
        const source = slot(rhs), fields = source && members(source);
        const data = value(rhs);
        reset(at);
        // The address of an unknown allocation is still distinct per local.
        if (data.pointer || data.target || data.global) memory.set(at,withStep(data,write,dispatch));
        else if (locals.get(at.slice(prefix.length))?.type?.layers[0] === 'pointer')
          memory.set(at,{pointer:'*' + ++serial});
        if (fields && source) for (const [key,field] of fields)
          memory.set(at + key.slice(source.length),withStep(field,write));
      }
      function layout(expr: Expr) {
        if (expr.kind !== 'name' || !expr.localId) return;
        const local = locals.get(expr.localId);
        if (!local?.type) return;
        const types = index.layout({...local,kind:'variable',storage:'local',conditions:[],extent:local.location,definition:true,pointer:false})
          .filter(type => type.id && type.fields.length);
        if (types.length === 1) return types[0];
      }
      function channel(expr: Expr): Channel | undefined {
        expr = uncast(expr);
        if (expr.kind === 'name') {
          const key = value(expr).global;
          return key ? {key} : undefined;
        }
        if (expr.kind !== 'member') return;
        const object = uncast(expr.object);
        if (object.kind !== 'name') return;
        const actual = value(object);
        if (actual.global) return {key:actual.global + '.' + expr.field};
        if (!object.localId || boundReceivers.has(id)) return;
        // A task may receive its context through a void* entry parameter.
        // Restrict such channels to a declared field of that exact context
        // type and translation unit. Distinct global objects never join here.
        const type = layout(object);
        if (type && type.fields.some(field => field.name === expr.field) &&
            (locals.get(object.localId)?.parameter !== undefined ||
              program!.params.some(param => actual.pointer === '*' + prefix + param)))
          return {key:JSON.stringify([locationKey(expr.location),type.id,expr.field]),taskContext:true};
      }
      function transport(call: Call, name: string) {
        if (call.args.length < 2) return;
        const buffer = uncast(call.args[1]);
        // Even an untyped buffer alias can overwrite a known payload.
        // A fresh candidate still requires an exact layout and queue below.
        const at = value(buffer).pointer;
        if (!at) return;
        if (receives.test(name)) reset(at);
        if (buffer.kind !== 'address') return;
        const item = uncast(buffer.object), type = layout(item);
        if (!type || type.layers.length > 1 || type.layers.length && type.layers[0] !== 'pointer') return;
        const queue = channel(call.args[0]);
        const key = JSON.stringify([queue?.key,type.id,type.layers]);
        const frame = step(call.location,name + ' on ' + display(call.args[0]));
        if (receives.test(name)) {
          if (queue && message === survey) {
            const roots = byChannel.get(key) ?? new Set();
            roots.add(root); byChannel.set(key,roots);
          }
          if (!queue || !message || key !== message.channel) return;
          const base = type.layers.length ? '*' + ++serial : at;
          if (base !== at) memory.set(at,{pointer:base});
          for (const [field,data] of message.fields)
            memory.set(base + field, {...withStep(data,frame),received:base});
          return;
        }
        if (!queue || message) return;
        const base = type.layers.length ? value(item).pointer : at;
        if (!base) return;
        const fields: Message['fields'] = [];
        for (const [path,data] of members(base))
          if (data.target) fields.push([path.slice(base.length), withStep(data,frame,dispatch)]);
        if (!fields.length) return;
        const roots = byChannel.get(key);
        if (!roots || (queue.taskContext && roots.size !== 1)) return;
        // Keep one message so replay storage is independent of project size.
        const delivery = {channel:key,fields};
        if (budget.selective && lastDelivery && sameDelivery(lastDelivery,delivery)) return;
        for (const receiver of roots) run(receiver,[],delivery);
        lastDelivery = delivery;
      }
      function visit(expr: Expr) {
        check(expr);
        if (expr.kind === 'assign') {
          visit(expr.right);
          const at = slot(expr.left);
          if (!at) return;
          if (expr.operator === '=') assign(at,expr.right,step(expr.location,'Write ' + display(expr.left) + ' from ' + display(expr.right)));
          else reset(at);
        } else if (expr.kind === 'cast') visit(expr.object);
        else if (expr.kind === 'sequence') expr.values.forEach(visit);
        else if (expr.kind === 'unknown') expr.children?.forEach(visit);
        else if (expr.kind === 'call') {
          const fn = uncast(expr.callee);
          if (fn.kind === 'name' && !fn.localId && (sends.test(fn.name) || receives.test(fn.name))) {
            transport(expr,fn.name); return;
          }
          const callee = value(fn);
          if (!callee.target) {
            if (fn.kind === 'name' && !fn.localId && !callee.global && expr.args.length === 3 &&
                ['memset','memcpy','memmove'].includes(fn.name)) {
              const destination = value(expr.args[0]).pointer, size = uncast(expr.args[2]);
              if (destination && !(size.kind === 'number' && /^0+[uUlL]*$/.test(size.value))) reset(destination);
            }
            return;
          }
          const route = !message && (entry.has(callee.target.id) || callee.steps?.length)
            ? [...dispatch,...(callee.steps ?? []),step(expr.location,'Forward to ' + callee.target.name)] : dispatch;
          const actual = expr.args.map((arg,n) => {
            check(arg);
            return withStep(value(arg),step(arg.location,'Argument ' + (n+1) + ' to ' + callee.target!.name));
          });
          if (callee.received) {
            // A dispatcher may accept several message arguments. Only the
            // one that supplied this dispatcher can extend its evidence.
            if (payload && payload !== callee.received) return;
            const chain = [...dispatch,...callee.steps!,step(expr.location,'Invoke ' + display(expr.callee))];
            publish(expr,callee.target,chain);
            if (actual.some(arg => arg.pointer === callee.received))
              invoke(callee.target.id,expr.location,actual,chain,callee.received);
          } else if (entry.has(callee.target.id) || receivers.has(callee.target.id) || actual.some(arg => arg.pointer || arg.target)) {
            invoke(callee.target.id,expr.location,actual,route,payload);
          }
        }
      }
      function scan(body: FlowStatement[]): boolean {
        for (const statement of body) {
          check(statement.kind === 'branch' || statement.kind === 'loop' ? statement.condition : statement.value);
          if (statement.kind === 'branch') {
            visit(statement.condition);
            const before = new Map(memory);
            const returned = scan(statement.then);
            if (returned) {
              memory = before;
              if (scan(statement.otherwise)) return true;
            } else if (statement.otherwise.length) {
              const positive = memory;
              memory = before;
              if (scan(statement.otherwise)) memory = positive;
              else for (const [key,data] of memory) if (positive.get(key) !== data) memory.delete(key);
            }
          } else if (statement.kind === 'loop') {
            visit(statement.condition); scan(statement.body);
          } else {
            visit(statement.value);
            if (statement.kind === 'return') return true;
          }
        }
        return false;
      }
      scan(program.body);
      stack.delete(id);
    }
    try { execute(root,argumentsAtSite); }
    catch (error) {
      if (error !== overLimit) throw error;
    }
  }
  try {
    // Index matching receive sites first. Replaying every consumer against
    // every send is quadratic even for completely independent queues.
    for (const receiver of receiverRoots) run(receiver,[],survey);
    if (stopped() || !byChannel.size) return finish();
    for (const id of entry) run(id,[]);
    for (const file of derived) {
      if (stopped()) return finish();
      if (file.analysisPolicy?.propagateCallbacks === false) continue;
      const supplies = new Map<string,{id:string; args:Value[]}>();
      for (const ref of file.functionArguments ?? []) {
        const arg = ref.argument;
        if (!arg || arg.inferred || !ref.targetId || !names.has(arg.callee) || ref.inference?.incomplete) continue;
        const fn = resolve({kind:'name',name:arg.callee,location:arg.location});
        const target = index.symbol(ref.targetId);
        if (!fn || !entry.has(fn.id) || target?.kind !== 'function') continue;
        const key = fn.id + ':' + arg.location.start;
        const supply = supplies.get(key) ?? {id:fn.id,args:[]};
        supply.args[arg.position-1] = {target,steps:[step(ref.location,'Argument ' + arg.position + ' to ' + fn.name)]};
        supplies.set(key,supply);
      }
      for (const supply of supplies.values()) run(supply.id,supply.args);
    }
  } catch (error) {
    if (error === interrupted) return finish();
    if (error !== projectLimit) throw error;
    // Only automatic replay can retain already witnessed indirect calls.
    // Explicit hard limits still reject the entire pass.
    if (!budget.selective) return finish();
  }
  if (stopped() || !output.size) return finish();
  const result = derived.map(file => {
    const additions = output.get(fileKey(file));
    if (!additions) return file;
    // A traced send/receive chain is more specific than a join across
    // assignments. Never let the latter displace queue evidence.
    const superseded = new Set<string>();
    const targetKey = (ref: ReferenceRecord) => callbackSite(ref, ref.inference?.expression ?? ref.name) + ':' + ref.targetId;
    const refs = !file.callbackFallback ? file.references : file.references.filter(ref => {
      if (ref.callKind !== 'inferred' || !ref.targetId || !ref.inference?.reasons.includes(callbackCandidate)) return true;
      const key = targetKey(ref);
      if (!additions.has(key)) return true;
      superseded.add(key);
      return false;
    });
    for (const ref of refs) if (ref.kind === 'call' && ref.targetId) additions.delete(targetKey(ref));
    if (!additions.size) return file;
    for (const ref of additions.values()) if (ref.targetId) summary.added++;
    const retained = localCalls.size ? refs.map(ref => localCalls.has(ref.id) ? {...ref, kind:'reference' as const} : ref) : refs;
    const pass = file.callbackFallback;
    const callbackFallback = pass && superseded.size ? {...pass, added:Math.max(0, pass.added - superseded.size)} : pass;
    return reviseAnalysis(file, {references:[...retained,...additions.values()], callbackFallback});
  });
  return finish(result);
}
