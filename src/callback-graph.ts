import { CallbackAnalysisOptions, FileAnalysis, FlowExpression as Expr, FlowProgram, FlowStatement, Location, SymbolRecord } from './model';
import { CallbackFields, CallbackLinks, CallbackSlots, CallbackStack } from './callback-storage';
import { cIdentifierNames } from './c-tokens';
import { pagedFlow, visitArguments } from './flow-program-index';
import type { RelationIndex } from './relations';
import { argumentSite, type FunctionArguments } from './function-arguments';

export const callbackCandidate = 'Flow-insensitive callback candidate. Assignments and callers are joined.';
// An ordinary fan-in (including cycles with hundreds of distinct callers)
// should fit. Charge extra stored memberships, sharing identical prefixes
// while keeping graph facts and evaluation counts per slot.
export const callbackTargetStorageLimit = 1024 * 1024;
export const callbackTargetLimit = 'Callback target limit: shared storage for wide values exhausted. Some inferred targets may be missing.';
export const callbackQueueLimit = 'Callback queue work limit reached';
export function hasSharedCallbackLimit(file: Pick<FileAnalysis, 'issues'>) {
  // Only the queue project ceiling can leave later, independent files unvisited.
  // A full diagnostic list adds a suffix to either warning.
  return file.issues.some(issue => issue.startsWith(callbackTargetLimit) || issue.startsWith(callbackQueueLimit + ' (project,'));
}
type Call = Extract<Expr, {kind:'call'}>;
type Slot = number;
interface TableField { base: Slot; path: string; subscript?: string }
interface Site {
  table?: TableField;
  carriers?: (number | ReturnType<typeof argumentSite>)[]; args: Slot[]; result: Slot; callee?: Slot;
  call: Call | string; owner?: FlowProgram | FileAnalysis;
}
type Layout = ReturnType<RelationIndex['layout']>[number];

// Inclusion constraints for callback values. Object aliases share field slots,
// but assigning f to g only forwards targets from f to g. A loop or recursive
// call adds edges once. Each (slot, function) pair enters the worklist once.
export function callbackGraph(files: FileAnalysis[], index: RelationIndex, args: FunctionArguments,
  options: CallbackAnalysisOptions, check: (force?: boolean, evaluations?: number, program?: string) => boolean,
  visit: (id: string, evaluations: number) => void,
  observe: (call: Call, targets: Map<string, Location>, copySite?: Location) => void, onLimit: () => void, release?: () => void,
  orderedArgument?: (key: string, position: number) => Iterable<string> | undefined, orderedPassStopped = false) {
  const storage = new Map<string, Slot>(), functions = new Map<string, {params: Slot[]; result: Slot}>();
  const sites: Site[] = [], calls = new Map<Slot, Site[]>();
  const slots = new CallbackSlots(), queue = new CallbackStack();
  const uses = new CallbackLinks(), targets = new CallbackLinks(callbackTargetStorageLimit);
  const fields = new CallbackFields(slots);
  const targetIds = new Map<string, number>(), names = [''];
  function targetId(name: string) {
    const current = targetIds.get(name);
    if (current) return current;
    const id = names.push(name) - 1;
    targetIds.set(name, id);
    return id;
  }
  const slot = (id: string) => { let s = storage.get(id); if (!s) storage.set(id, s = slots.add()); return s; };
  let factsAdded = 0, limited = false;
  function seed(s: Slot, id: number) {
    if (slots.data(s)) return;
    const head = targets.add(slots.targets(s), id);
    if (head === undefined) {
      if (!limited) { limited = true; onLimit(); }
      return;
    }
    if (!head) return;
    slots.setTargets(s, head);
    factsAdded++;
    // A later edge copies existing targets immediately. Later indirect calls
    // are connected before propagation. Only live consumers need queue entries.
    if (slots.edges(s) || calls.has(s)) queue.push(s, id, targets.cursor(head));
  }
  function eachTarget(s: Slot, visit: (id: string) => void) {
    targets.each(slots.targets(s), id => visit(names[id]));
  }
  function edge(a: Slot, b: Slot) {
    if (a === b || slots.data(a) || slots.data(b)) return;
    const head = uses.add(slots.edges(a), b);
    if (!head) return;
    slots.setEdges(a, head);
    targets.each(slots.targets(a), id => seed(b, id));
  }
  function root(s: Slot) {
    for (;;) {
      const parent = slots.parent(s);
      if (!parent) return s;
      const grandparent = slots.parent(parent);
      if (!grandparent) return parent;
      slots.setParent(s, grandparent);
      s = grandparent;
    }
  }
  function field(s: Slot, key: string) { return fields.field(root(s), key); }
  function copy(a: Slot, b: Slot) {
    edge(a, b);
    // Unify pointed-to storage and corresponding fields iteratively, including
    // fields accessed before the call edge was discovered.
    const work = [a, b];
    while (work.length) {
      let x = root(work.pop()!), y = root(work.pop()!);
      if (x === y) continue;
      if (fields.size(x) < fields.size(y)) [x, y] = [y, x];
      slots.setParent(y, x);
      if (!slots.fields(y)) continue;
      fields.merge(x, y, (value, peer) => {
        edge(value, peer); edge(peer, value); work.push(value, peer);
      });
    }
  }
  function connect(site: Site, id: string) {
    const fn = functions.get(id);
    if (!fn) return;
    fn.params.forEach((p, i) => { if (slots.used(p) && site.args[i]) copy(site.args[i], p); });
    copy(fn.result, site.result);
  }
  const locals = new Map<string, SymbolRecord>();
  const now = options.now ?? (() => performance.now());
  const interrupted = {};
  let evaluations = 0, work = 0, nextCheck = now() + 500;
  let currentProgram: string | undefined;
  // A single initializer or function can spend minutes resolving names across
  // headers. Sample after completed lookups and bound fast work by node count.
  function checkpoint(lookup = false) {
    if (++work < 1024 && (!lookup || now() < nextCheck)) return;
    work = 0;
    nextCheck = now() + 500;
    if (check(true, evaluations, currentProgram)) throw interrupted;
  }
  function resolve(e: Extract<Expr, {kind:'name'}>) {
    const matches = index.resolveReference({id:'',name:e.name,location:e.location,kind:'reference',conditions:[],macroIds:[]});
    checkpoint(true);
    return matches;
  }
  function layouts(record: SymbolRecord) {
    const result = index.layout(record);
    checkpoint(true);
    return result;
  }
  function layout(e: Expr): Layout | undefined {
    if (e.kind === 'address') {
      const base = layout(e.object);
      return base && {...base,layers:['pointer',...base.layers]};
    }
    if (e.kind === 'name') {
      const record = e.localId ? locals.get(e.localId) : resolve(e)[0];
      return record && layouts(record)[0];
    }
    if (e.kind === 'member') {
      const record = layout(e.object)?.fields.find(f => f.name === e.field);
      return record && layouts(record)[0];
    }
    if (e.kind === 'index' || e.kind === 'dereference' || e.kind === 'call') {
      const base = layout(e.kind === 'call' ? e.callee : e.object);
      const n = e.kind === 'call' && base?.layers[0] === 'pointer' ? 2 : 1;
      return base && {...base,layers:base.layers.slice(n)};
    }
  }
  function callable(l: Layout) {
    return l.layers[0] === 'function' || l.layers[0] === 'pointer' && l.layers[1] === 'function';
  }
  function canCarry(e: Expr): boolean {
    if (e.kind === 'cast') return canCarry(e.object);
    if (e.kind === 'choice') return e.values.some(canCarry);
    if (e.kind === 'sequence') return !!e.values.length && canCarry(e.values.at(-1)!);
    if (e.kind === 'assign') return canCarry(e.right);
    if (e.kind === 'address') return e.object.kind === 'name' && !e.object.localId && resolve(e.object).some(s=>s.kind==='function');
    const type = layout(e);
    return !!type && callable(type);
  }
  function fieldKey(l: Layout | undefined, member: string) {
    return (l?.fields.length ? l.name || l.id : '') + '.' + member;
  }
  function initialize(dest: Slot, e: Expr, types: Layout[]) {
    checkpoint();
    if (e.kind === 'number') return;
    if (e.kind !== 'initializer') { copy(value(e), dest); return; }
    for (const layout of types.length ? types : [undefined]) {
      let next = 0;
      for (const entry of e.entries) {
        let target = dest, current = layout;
        const path = entry.path.length ? entry.path : [current?.layers[0] === 'array' ? next : current?.fields[next]?.name ?? next];
        for (const part of path) {
          if (typeof part === 'number' || part === '*') {
            if (typeof part === 'number') next = part;
            target = field(target, '*');
            if (current) current = {...current, layers:current.layers.slice(1)};
          } else {
            const member = current?.fields.find(f => f.name === part);
            if (member) next = current!.fields.indexOf(member);
            const key = fieldKey(current, part);
            target = field(target, key);
            current = member && layouts(member)[0];
          }
        }
        initialize(target, entry.value, current ? [current] : []);
        next++;
      }
    }
  }
  // Paged expressions can own entire subtrees. Keep the program and the
  // stable call key, then decode at most one owner at a time for reporting.
  let owner: FlowProgram | FileAnalysis | undefined;
  function retain(site: Site, call: Call) {
    if (owner && (call.args.length || call.callee.kind !== 'name')) {
      site.owner = owner;
      site.call = call.key;
    }
    sites.push(site);
  }
  let decoded: Site['owner'];
  const decodedCalls = new Map<string, Call>();
  function readSite(site: Site) {
    if (typeof site.call !== 'string') return site.call;
    if (decoded !== site.owner) {
      decoded = site.owner!;
      decodedCalls.clear();
      visitArguments('body' in decoded ? decoded.body : decoded.initializers, call => decodedCalls.set(call.key, call));
    }
    const call = decodedCalls.get(site.call);
    if (!call) throw new Error('Missing callback expression in the original flow page');
    return call;
  }
  // The joined slots keep all writes for aliases and late supplies. After an
  // ordered cutoff, a simple overwrite of a private local still constrains
  // its subsequent calls. Never replace the shared slot or assume a branch ran.
  const privateCallbacks = new Set<string>(), lastLiteral = new Map<string,Slot>();
  function localId(e: Expr) {
    return e.kind === 'name' && !e.alternatives?.length && !e.globalFallback ? e.localId : undefined;
  }
  function invalidate(e: Expr, escape = false): void {
    if (!privateCallbacks.size) return;
    if (e.kind === 'cast') return invalidate(e.object, escape);
    if (e.kind !== 'name') return;
    const forget = (id: string) => {
      lastLiteral.delete(id);
      if (escape) privateCallbacks.delete(id);
    };
    if (e.localId) forget(e.localId);
    e.alternatives?.forEach(forget);
  }
  function literal(e: Expr) {
    while (e.kind === 'cast') e = e.object;
    if (e.kind === 'number') return /^(?:0[xXbB])?0+[uUlL]*$/.test(e.value);
    if (e.kind === 'address') e = e.object;
    if (e.kind !== 'name' || e.localId) return false;
    const found = resolve(e);
    return found.length > 0 && found.every(s=>s.kind==='function');
  }
  function actual(e: Expr, joined: Slot) {
    if (!lastLiteral.size) return joined;
    while (e.kind === 'cast' || e.kind === 'dereference') e = e.object;
    const id = localId(e);
    return (id && lastLiteral.get(id)) || joined;
  }
  // A shared field slot can contain targets from sibling arrays. Retain
  // the original table read before unifying the destination with its peers.
  const cleared = new Set<Slot>(), otherWrites = new Set<Slot>();
  const writes: {field: TableField; source: Slot; location: Location}[] = [];
  function tableField(e: Expr): TableField | undefined {
    if (!orderedPassStopped || e.kind !== 'member' || e.arrow || e.object.kind !== 'index') return;
    const sub = e.object.index;
    let base = e.object.object, path = '[].' + e.field;
    if (base.kind !== 'member') return;
    for (;;) {
      const arrow = base.arrow;
      path = '.' + base.field + path;
      if (base.object.kind !== 'member') break;
      if (arrow) return;
      base = base.object;
    }
    const name = base.object;
    if (name.kind !== 'name' || name.alternatives?.length || name.globalFallback) return;
    const records = name.localId ? [locals.get(name.localId)] : resolve(name);
    const record = records.length === 1 && records[0];
    if (!record) return;
    const type = layouts(record)[0]?.name;
    if (!type) return;
    const object = slot(name.localId ?? record.id);
    return {base:base.arrow ? field(object,'*') : object, path:type+path,
      subscript:sub.kind === 'name' && !sub.alternatives?.length && !sub.globalFallback ? sub.localId : undefined};
  }
  let topLevel: Expr | undefined;
  function value(e: Expr): Slot {
    evaluations++;
    checkpoint();
    let out = 0;
    switch (e.kind) {
      case 'number': return slots.add();
      case 'name': {
        const ids = e.localId ? [e.localId, ...e.alternatives ?? []] : [];
        if (!e.localId || e.globalFallback) for (const s of resolve(e)) {
          if (s.kind === 'function') seed(out ||= slots.add(), targetId(s.id));
          if (s.kind === 'variable') {
            ids.push(s.id);
            const types = layouts(s);
            if (types.length && types.every(l => !callable(l) && (l.scalar || l.fields.length || l.layers.length))) slots.markData(slot(s.id));
          }
        }
        if (ids.length === 1 && !out) return slot(ids[0]);
        out ||= slots.add();
        for (const id of ids) { copy(slot(id), out); edge(out, slot(id)); }
        return out;
      }
      case 'cast': return value(e.object);
      case 'address': {
        invalidate(e.object, true);
        out = slots.add();
        const target = value(e.object), pointee = field(out, '*');
        copy(target, pointee); edge(pointee, target);
        if (e.object.kind === 'name' && !e.object.localId && resolve(e.object).some(s => s.kind === 'function')) edge(target, out);
        return out;
      }
      case 'dereference': {
        const p = value(e.object);
        return canCarry(e.object) ? p : field(p, '*');
      }
      case 'index': value(e.index); return field(value(e.object), '*');
      case 'member': {
        const base = value(e.object);
        return field(e.arrow ? field(base, '*') : base, fieldKey(layout(e.object), e.field));
      }
      case 'choice': out = slots.add(); for (const arm of e.values) copy(value(arm), out); return out;
      case 'sequence': { for (const part of e.values) out = value(part); return out || slots.add(); }
      case 'unknown': for (const part of e.children ?? []) value(part); return slots.add();
      case 'initializer': out = slots.add(); initialize(out, e, []); return out;
      case 'assign': {
        invalidate(e.left);
        const left = value(e.left);
        const table = tableField(e.left);
        if (orderedPassStopped) {
          if (!table && e.left.kind !== 'name' && !slots.data(left)) otherWrites.add(left);
          let rhs = e.right;
          while (rhs.kind === 'cast') rhs = rhs.object;
          if ((rhs.kind === 'number' && literal(rhs)) || (rhs.kind === 'name' && rhs.name === 'NULL')) cleared.add(left);
        }
        if (table) {
          const rhs = e.right;
          const matched = e.operator === '=' && table.subscript && rhs.kind === 'index' &&
            rhs.index.kind === 'name' && rhs.index.localId === table.subscript && !rhs.index.alternatives?.length && !rhs.index.globalFallback &&
            rhs.object.kind === 'name' && !rhs.object.localId && layout(rhs.object)?.layers[0] === 'array';
          const source = matched ? value(rhs) : 0;
          writes.push({field:table,source,location:e.location});
          if (source) { copy(source,left); return left; }
        }
        const id = localId(e.left);
        if (id && e === topLevel && e.operator === '=' && privateCallbacks.has(id) && literal(e.right)) {
          const source = value(e.right);
          copy(source, left);
          lastLiteral.set(id, source);
          return left;
        }
        const rec = e.left.kind === 'name' && e.right.kind === 'initializer' ?
          e.left.localId ? locals.get(e.left.localId) : resolve(e.left)[0] : undefined;
        initialize(left, e.right, rec ? layouts(rec) : []); return left;
      }
      case 'call': {
        out = slots.add();
        const site: Site = {call:e,args:e.args.map(value),result:out};
        // Paged calls reload by key. Preserve argument evidence for ordinary bodies while wiring them.
        e.args.forEach((arg, n) => {
          if (!canCarry(arg)) return;
          // Constrain the edge before connecting the receiver. Reassigning
          // this argument must not rewrite the shared variable slot.
          const known = orderedArgument?.(e.key, n);
          if (known) {
            const observed = site.args[n] = slots.add();
            for (const id of known) seed(observed, targetId(id));
          } else site.args[n] = actual(arg, site.args[n]);
          (site.carriers ??= []).push(owner ? n : argumentSite(e, n));
        });

        if (e.callee.kind === 'name' && !e.callee.localId) {
          const candidates = resolve(e.callee);
          if (candidates.every(s => s.kind === 'function')) {
            for (const fn of candidates) connect(site, fn.id);
            if (site.carriers) retain(site, e);
            if (['memcpy','memmove'].includes(e.callee.name) && site.args.length === 3 && !candidates.some(s => functions.has(s.id))) {
              copy(field(site.args[1], '*'), field(site.args[0], '*')); copy(site.args[0], out);
            }
            return out;
          }
        }
        const callee = actual(e.callee, value(e.callee));
        site.callee = callee;
        if (orderedPassStopped) site.table = tableField(e.callee);
        retain(site, e);
        const previous = calls.get(callee);
        if (previous) previous.push(site); else calls.set(callee, [site]);

        return out;
      }
    }
  }
  let loopDepth = 0;
  function statements(body: FlowStatement[], result: Slot, linear = false) {
    for (const stmt of body) {
      topLevel = linear && stmt.kind === 'expression' ? stmt.value : undefined;
      if (stmt.kind === 'loop') {
        // A later iteration may write a slot before a read in the next one.
        // Unrelated locals retain their reaching assignment.
        if (loopDepth++ === 0 && lastLiteral.size) visitArguments(stmt, () => checkpoint(), () => checkpoint(), undefined, invalidate);
        value(stmt.condition);
        statements(stmt.body, result);
        loopDepth--;
      } else if (stmt.kind === 'branch') { value(stmt.condition); statements(stmt.then, result); statements(stmt.otherwise, result); }
      else if (stmt.kind === 'return') copy(value(stmt.value), result);
      else value(stmt.value);
    }
  }
  // Read the formals before wiring calls. A common unused parameter must not
  // make otherwise unrelated caller objects alias one another.
  for (const file of files) {
    if (file.analysisPolicy?.propagateCallbacks === false) continue;
    for (const p of file.programs ?? []) {
      if (check()) return false;
      let fn = functions.get(p.id);
      if (!fn) functions.set(p.id, fn = {params: p.params.map(slot), result: slots.add()});
      else p.params.forEach((id, i) => copy(fn!.params[i] ??= slots.add(), slot(id)));
      for (const n of args.parametersRead(p)) slots.markUsed(fn.params[n]);
    }
  }
  function assemble(file: FileAnalysis) {
    owner = file;
    for (const init of file.initializers ?? []) {
      const symbol = index.symbol(init.id);
      initialize(slot(init.id), init.value, symbol ? layouts(symbol) : []);
    }
    const localIds: string[] = [];
    for (const p of file.programs ?? []) {
      if (check()) throw interrupted;
      currentProgram = p.id;
      for (const local of p.locals) locals.set(local.id,{...local,kind:'variable',definition:true,storage:'local',conditions:[],pointer:false,extent:local.location});
      for (const local of locals.values()) {
        localIds.push(local.id);
        const m = layouts(local);
        if (orderedArgument && m.length && m.every(callable)) privateCallbacks.add(local.id);
        if (m.length && m.every(l => !callable(l) && (l.scalar || l.fields.length || l.layers.length))) slots.markData(slot(local.id));
      }
      if (privateCallbacks.size) {
        for (const local of p.locals)
          if (local.persistent || local.conditions?.length) privateCallbacks.delete(local.id);
        // The compact statement tree does not model jumps between labels.
        const range = index.symbol(p.id)?.extent;
        if (!range || p.incomplete?.length) privateCallbacks.clear();
        else {
          const text = file.text.slice(range.start,range.end);
          if (/\b(?:goto|switch|setjmp|longjmp)\b|\\/.test(text)) {
            const words = cIdentifierNames(text);
            if (['goto','switch','setjmp','longjmp'].some(word => words.has(word))) privateCallbacks.clear();
          }
        }
      }
      owner = pagedFlow.has(p) ? p : undefined;
      statements(p.body, functions.get(p.id)!.result, true);
      topLevel = undefined;
      lastLiteral.clear();
      privateCallbacks.clear();
      locals.clear();
      visit(p.id, evaluations);
      currentProgram = undefined;
    }
    // Macro variants can share a static local within this file. Later files
    // reach its slot through graph edges and function parameters, never its ID.
    for (const id of localIds) storage.delete(id);
  }
  try {
    for (const file of files) {
      if (file.analysisPolicy?.propagateCallbacks === false) continue;
      if (check()) return false;
      assemble(file);
      options.onFileProgress?.();
    }
  } catch (error) {
    if (error !== interrupted) throw error;
    return false;
  }
  storage.clear(); targetIds.clear();
  let checked = 0;
  // These loops already batch checks. Avoid applying a second sampling
  // interval when forwarding them to the worker's memory guard.
  const stopped = () => (++checked & 1023) === 0 && check(true);
  for (const site of sites) {
    if (!site.callee) continue;
    if (stopped()) return false;
    eachTarget(site.callee, id => connect(site, id));
  }
  function forward(s: Slot, id: number) {
    uses.each(slots.edges(s), use => seed(use, id));
    calls.get(s)?.forEach(site => connect(site, names[id]));
  }
  while (queue.pop(forward)) {
    if (stopped()) return false;
  }
  // An address taken before a store can leave distinct slots for *p and
  // its pointee. Follow the existing value edges, including late aliases.
  for (const blocked of [cleared, otherWrites]) for (const s of blocked) {
    if (stopped()) return false;
    if (slots.targets(s)) uses.each(slots.edges(s), next => blocked.add(next));
  }
  const tableKey = (field: TableField) => root(field.base) + ':' + field.path;
  const copies = new Map<string, typeof writes[number] | undefined>();
  for (const write of writes) {
    if (stopped()) return false;
    const key = tableKey(write.field);
    copies.set(key, copies.has(key) || !write.source ? undefined : write);
  }
  functions.clear(); uses.clear(); fields.clear(); calls.clear(); queue.clear();
  release?.();
  const reason = callbackCandidate;
  for (const site of sites) {
    if (stopped()) return false;
    const callee = site.callee;
    if (callee) {
      const targets = new Map<string, Location>();
      if (!cleared.has(callee)) eachTarget(callee, id => targets.set(id, index.symbol(id)!.location));
      const write = site.table?.subscript && !otherWrites.has(callee) && copies.get(tableKey(site.table));
      if (site.table) {
        const selected = new Map<string, Location>();
        if (write && targets.size) eachTarget(write.source, id => {
          if (targets.has(id)) selected.set(id, targets.get(id)!);
        });
        observe(readSite(site), selected, write ? write.location : undefined);
      } else observe(readSite(site), targets);
    }
    site.carriers?.forEach(carrier => {
      const n = typeof carrier === 'number' ? carrier : carrier.n;
      const arg = site.args[n];
      if (!slots.targets(arg)) return;
      const evidence = new Map<string, { location: Location; reason: string }[]>();
      eachTarget(arg, id => evidence.set(id, [{ location: index.symbol(id)!.location, reason }]));
      const saved = typeof carrier === 'number' ? argumentSite(readSite(site), n) : carrier;
      args.addSite(saved,evidence,true,true,limited ? [reason, callbackTargetLimit] : [reason]);
    });
  }
  options.workBudget?.consumeProject(evaluations + factsAdded, 'callbacks');
  return true;
}
