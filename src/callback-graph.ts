import { CallbackAnalysisOptions, FileAnalysis, FlowExpression as Expr, FlowStatement, Location, SymbolRecord } from './model';
import type { RelationIndex } from './relations';
import { argumentSite, type FunctionArguments } from './function-arguments';

export const callbackCandidate = 'Flow-insensitive callback candidate. Assignments and callers are joined.';
export function expressionText(expr: Expr): string {
  if (expr.kind === 'name') return expr.name;
  if (expr.kind === 'member') return expressionText(expr.object) + (expr.arrow ? '->' : '.') + expr.field;
  if (expr.kind === 'index') return expressionText(expr.object) + '[' + (expr.index.kind === 'number' ? expr.index.value : '…') + ']';
  if (expr.kind === 'dereference') return '*' + expressionText(expr.object);
  if (expr.kind === 'cast') return expressionText(expr.object);
  if (expr.kind === 'call') return expressionText(expr.callee) + '(…)';
  return 'indirect expression';
}
// Deferred calls keep source evidence without pinning the decoded expression tree.
interface Site { carriers?: ReturnType<typeof argumentSite>[]; key: string; expression?: string; args: Slot[]; result: Slot }
interface Slot {
  used?: boolean; data?: boolean; parent?: Slot; fields?: Map<string, Slot>;
  use?: Slot; uses?: Set<Slot>; targets?: string | Set<string>; calls?: Site[];
}
type Layout = ReturnType<RelationIndex['layout']>[number];

// Inclusion constraints for callback values. Object aliases share field slots,
// but assigning f to g only forwards targets from f to g. A loop or recursive
// call adds edges once. Each (slot, function) pair enters the worklist once.
export function callbackGraph(files: FileAnalysis[], index: RelationIndex, args: FunctionArguments,
  options: CallbackAnalysisOptions, check: () => boolean, visit: (id: string, evaluations: number) => void,
  observe: (key: string, expression: string, targets: Map<string, Location>) => void, release?: () => void) {
  const storage = new Map<string, Slot>(), functions = new Map<string, {params: Slot[]; result: Slot}>();
  const sites: Site[] = [], indirect = new Map<Site, Slot>();
  const queue: Slot[] = [], facts: string[] = [];
  const slot = (id: string) => { let s = storage.get(id); if (!s) storage.set(id, s = {}); return s; };
  let factsAdded = 0;
  function seed(s: Slot, id: string) {
    const targets = s.targets;
    if (s.data || targets === id) return;
    if (targets === undefined) s.targets = id;
    else if (typeof targets === 'string') s.targets = new Set([targets, id]);
    else {
      if (targets.has(id)) return;
      targets.add(id);
    }
    queue.push(s); facts.push(id); factsAdded++;
  }
  function eachTarget(targets: Slot['targets'], visit: (id: string) => void) {
    if (typeof targets === 'string') visit(targets);
    else targets?.forEach(visit);
  }
  function edge(a: Slot, b: Slot) {
    if (a === b || b.data || a.data || a.use === b || a.uses?.has(b)) return;
    if (!a.use) a.use = b;
    else (a.uses ??= new Set()).add(b);
    eachTarget(a.targets, id => seed(b, id));
  }
  function root(s: Slot) {
    while (s.parent) { if (s.parent.parent) s.parent = s.parent.parent; s = s.parent; }
    return s;
  }
  function field(s: Slot, key: string) {
    const fields = root(s).fields ??= new Map();
    let f = fields.get(key); if (!f) fields.set(key, f = {}); return f;
  }
  function copy(a: Slot, b: Slot) {
    edge(a, b);
    // Unify pointed-to storage and corresponding fields iteratively, including
    // fields accessed before the call edge was discovered.
    const work = [a, b];
    while (work.length) {
      let x = root(work.pop()!), y = root(work.pop()!);
      if (x === y) continue;
      if ((x.fields?.size ?? 0) < (y.fields?.size ?? 0)) [x, y] = [y, x];
      y.parent = x;
      y.fields?.forEach((value, key) => {
        const peer = x.fields!.get(key);
        if (!peer) { x.fields!.set(key, value); return; }
        edge(value, peer); edge(peer, value); work.push(value, peer);
      });
      y.fields = undefined;
    }
  }
  function connect(site: Site, id: string) {
    const fn = functions.get(id);
    if (!fn) return;
    fn.params.forEach((p, i) => { if (p.used && site.args[i]) copy(site.args[i], p); });
    copy(fn.result, site.result);
  }
  const locals = new Map<string, SymbolRecord>();
  const resolve = (e: Extract<Expr, {kind:'name'}>) => index.resolveReference({id:'',name:e.name,location:e.location,kind:'reference',conditions:[],macroIds:[]});
  function layout(e: Expr): Layout | undefined {
    if (e.kind === 'address') {
      const base = layout(e.object);
      return base && {...base,layers:['pointer',...base.layers]};
    }
    if (e.kind === 'name') {
      const record = e.localId ? locals.get(e.localId) : resolve(e)[0];
      return record && index.layout(record)[0];
    }
    if (e.kind === 'member') {
      const record = layout(e.object)?.fields.find(f => f.name === e.field);
      return record && index.layout(record)[0];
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
  let evaluations = 0;
  function initialize(dest: Slot, e: Expr, layouts: Layout[]) {
    if (e.kind === 'number') return;
    if (e.kind !== 'initializer') { copy(value(e), dest); return; }
    for (const layout of layouts.length ? layouts : [undefined]) {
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
            current = member && index.layout(member)[0];
          }
        }
        initialize(target, entry.value, current ? [current] : []);
        next++;
      }
    }
  }
  function value(e: Expr): Slot {
    evaluations++;
    const out: Slot = {};
    switch (e.kind) {
      case 'number': return out;
      case 'name': {
        const ids = e.localId ? [e.localId, ...e.alternatives ?? []] : [];
        if (!e.localId || e.globalFallback) for (const s of resolve(e)) {
          if (s.kind === 'function') seed(out, s.id);
          if (s.kind === 'variable') {
            ids.push(s.id);
            const types = index.layout(s);
            if (types.length && types.every(l => !callable(l) && (l.scalar || l.fields.length || l.layers.length))) slot(s.id).data = true;
          }
        }
        if (ids.length === 1 && !out.targets) return slot(ids[0]);
        for (const id of ids) { copy(slot(id), out); edge(out, slot(id)); }
        return out;
      }
      case 'cast': return value(e.object);
      case 'address': {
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
      case 'choice': for (const arm of e.values) copy(value(arm), out); return out;
      case 'sequence': { let last = out; for (const part of e.values) last = value(part); return last; }
      case 'unknown': for (const part of e.children ?? []) value(part); return out;
      case 'initializer': initialize(out, e, []); return out;
      case 'assign': {
        const left = value(e.left);
        const rec = e.left.kind === 'name' && e.right.kind === 'initializer' ?
          e.left.localId ? locals.get(e.left.localId) : resolve(e.left)[0] : undefined;
        initialize(left, e.right, rec ? index.layout(rec) : []); return left;
      }
      case 'call': {
        const site: Site = {key:e.key,args:e.args.map(value),result:out};
        e.args.forEach((arg, n) => { if (canCarry(arg)) (site.carriers ??= []).push(argumentSite(e, n)); });

        if (e.callee.kind === 'name' && !e.callee.localId) {
          const candidates = resolve(e.callee);
          if (candidates.every(s => s.kind === 'function')) {
            for (const fn of candidates) connect(site, fn.id);
            if (site.carriers) sites.push(site);
            if (['memcpy','memmove'].includes(e.callee.name) && site.args.length === 3 && !candidates.some(s => functions.has(s.id))) {
              copy(field(site.args[1], '*'), field(site.args[0], '*')); copy(site.args[0], out);
            }
            return out;
          }
        }
        const callee = value(e.callee);
        site.expression = expressionText(e.callee);
        sites.push(site); indirect.set(site, callee); (callee.calls ??= []).push(site);

        return out;
      }
    }
  }
  function statements(body: FlowStatement[], result: Slot) {
    for (const stmt of body) {
      if (stmt.kind === 'loop') { value(stmt.condition); statements(stmt.body, result); }
      else if (stmt.kind === 'branch') { value(stmt.condition); statements(stmt.then, result); statements(stmt.otherwise, result); }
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
      if (!fn) functions.set(p.id, fn = {params: p.params.map(slot), result: {}});
      else p.params.forEach((id, i) => copy(fn!.params[i] ??= {}, slot(id)));
      for (const n of args.parametersRead(p)) fn.params[n].used = true;
    }
  }
  for (const file of files) {
    if (file.analysisPolicy?.propagateCallbacks === false) continue;
    if (check()) return false;
    const localIds: string[] = [];
    for (const init of file.initializers ?? []) {
      const symbol = index.symbol(init.id);
      initialize(slot(init.id), init.value, symbol ? index.layout(symbol) : []);
    }
    for (const p of file.programs ?? []) {
      if (check()) return false;
      locals.clear();
      for (const local of p.locals) {
        localIds.push(local.id);
        locals.set(local.id,{...local,kind:'variable',definition:true,storage:'local',conditions:[],pointer:false,extent:local.location});
      }
      for (const local of locals.values()) {
        const m = index.layout(local);
        if (m.length && m.every(l => !callable(l) && (l.scalar || l.fields.length || l.layers.length))) slot(local.id).data = true;
      }
      statements(p.body, functions.get(p.id)!.result);
      visit(p.id, evaluations);
    }
    // Macro variants share local storage within a file. Escaped addresses and
    // formal parameters stay connected through Slot edges after its last body.
    for (const id of localIds) storage.delete(id);
  }
  for (const [site, callee] of indirect) eachTarget(callee.targets, id => connect(site, id));
  storage.clear(); locals.clear();
  let checked = 0;
  while (queue.length) {
    if ((++checked & 1023) === 0 && check()) return false;
    const s = queue.pop()!, id = facts.pop()!;
    if (s.use) seed(s.use, id);
    s.uses?.forEach(use => seed(use, id));
    s.calls?.forEach(site => connect(site, id));
  }
  functions.clear();
  // Target sets are final. Release the slot graph and decoded pages before
  // looking up source references and materializing argument evidence.
  const resolved = sites.map(site => ({
    key: site.key, expression: site.expression, targets: indirect.get(site)?.targets,
    carriers: site.carriers?.map(carrier => ({ carrier, targets: site.args[carrier.n].targets }))
  }));
  sites.length = 0; indirect.clear();
  release?.();
  const reason = callbackCandidate;
  for (const site of resolved) {
    if ((++checked & 1023) === 0 && check()) return false;
    if (site.expression !== undefined) {
      const targets = new Map<string, Location>();
      eachTarget(site.targets, id => targets.set(id, index.symbol(id)!.location));
      observe(site.key, site.expression, targets);
    }
    site.carriers?.forEach(({ carrier, targets }) => {
      if (!targets) return;
      const evidence = new Map<string, { location: Location; reason: string }[]>();
      eachTarget(targets, id => evidence.set(id, [{ location: index.symbol(id)!.location, reason }]));
      args.addSite(carrier,evidence,true,true,[reason]);
    });
  }
  options.workBudget?.consumeProject(evaluations + factsAdded, 'callbacks');
  return true;
}
