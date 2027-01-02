import { hasNonGuardCondition } from './preprocessor-branches';
import { locationKey } from './model';
import type { FlowExpression as Expr, FlowProgram, FlowStatement, Location, ReferenceRecord, SymbolRecord } from './model';
import type { RelationIndex } from './relations';

type Name = Extract<Expr, {kind:'name'}>;
type Frame = {location: Location; reason: string};
type Registration = {targetId: string; evidence: Frame[]};
type Term = {root: string; path: string[]; target?: boolean};
type Edge = {value: Term; frame: Frame};
type Site = {value: Term; source: ReferenceRecord};
const maxDepth = 12, maxVisits = 64, maxInputs = 32;
const parameter = (fn: string, n: number) => fn + ':argument:' + n;
const returned = (fn: string) => fn + ':return';

// A field name alone never identifies an object. A demand starts at a real
// indirect call and follows only explicit parameter stores and literal getters.
// Keep IDs and locations, never the decoded program bodies or source buffers.
export class RegistrationPaths {
  private readonly links = new Map<string, Edge[]>();
  private readonly blocked = new Set<string>();
  private readonly passedByAddress = new Map<string, Set<string>>();
  private readonly resets = new Map<string, Set<string>>();
  private readonly writers = new Map<string, string>();
  private readonly sites: Site[] = [];
  private readonly copies = new Map<string, Map<string, Registration>>();
  constructor(private index: RelationIndex, private functions: ReadonlySet<string>, private check: () => void,
      private macroAt: (location: Location) => boolean) {}

  unconditionalDefinition(symbol: SymbolRecord | undefined) {
    if (!symbol?.definition || symbol.scope || symbol.memberOf) return false;
    const guard = this.index.files.get(locationKey(symbol.location))?.guard;
    return !hasNonGuardCondition(guard,symbol.location.start,symbol.conditions);
  }

  private bind(name: Name) {
    if (name.localId || name.alternatives?.length || name.globalFallback || this.macroAt(name.location)) return;
    const [found, other] = this.index.resolveReference({id:'', kind:'reference', name:name.name,
      location:name.location, conditions:[]});
    if (!other && this.unconditionalDefinition(found)) return found;
  }

  scan(program: FlowProgram, callsite: (key: string) => ReferenceRecord | undefined) {
    const locals = new Map<string, Map<string, Registration>>();
    let unknownWrites = false;
    const owner = this.index.symbol(program.id);
    if (!this.unconditionalDefinition(owner)) return;
    const count = owner?.signature?.parameters?.length;
    // Unnamed formals do not have local IDs. Never shift their argument positions.
    const args = new Map(count !== undefined && count !== program.params.length ? [] :
      program.params.map((id,n) => [id,parameter(program.id,n)]));
    const identify = (expr: Expr): SymbolRecord | undefined =>
      expr.kind === 'name' && !expr.localId && this.functions.has(expr.name) ? this.bind(expr) : undefined;
    const valueOf = (expr: Expr): Term | undefined => {
      if (expr.kind === 'name') {
        if (expr.localId) {
          const root = args.get(expr.localId);
          return root && !expr.globalFallback && !expr.alternatives?.length ? {root,path:[]} : undefined;
        }
        const symbol = this.bind(expr);
        if (symbol?.kind === 'function' || symbol?.kind === 'variable')
          return {root:symbol.id,path:[],target:symbol.kind === 'function'};
      } else if (expr.kind === 'call' && !expr.args.length) {
        const fn = identify(expr.callee);
        if (fn?.kind === 'function' && !callsite(expr.key)?.macroIds?.length) return {root:returned(fn.id),path:[]};
      } else if (expr.kind === 'address' || expr.kind === 'dereference' || expr.kind === 'member') {
        const base = valueOf(expr.object);
        if (!base) return;
        if (expr.kind === 'member') {
          if (expr.arrow) base.path.push('*');
          base.path.push(expr.field);
        } else base.path.push(expr.kind === 'address' ? '&' : '*');
        return base;
      }
    };
    const link = (key: string, value: Term, location: Location, reason: string, unique = false) => {
      const list = this.links.get(key) ?? [];
      if (unique && list.length) { this.blocked.add(key); return; }
      // Retain bounded, individually witnessed inputs even at a busy setter.
      if (list.length >= maxInputs) return;
      list.push({value,frame:{location,reason}});
      this.links.set(key,list);
    };
    const body = program.body;
    if (body.length === 1 && body[0].kind === 'return') {
      const expr = body[0].value;
      if (expr.kind === 'address' && expr.object.kind === 'name' && !expr.object.localId) {
        const value = valueOf(expr);
        if (value) link(returned(program.id),value,expr.location,'Returned table address',true);
        return;
      }
    }
    const assignment = ({left,right,location,operator}: Extract<Expr,{kind:'assign'}>, linear: boolean) => {
      this.check();
      if (left.kind === 'member' && !left.arrow && left.object.kind === 'name' && left.object.localId) {
        const local = left.object.localId, target = identify(right.kind === 'address' ? right.object : right);
        const fields = locals.get(local) ?? new Map<string,Registration>();
        if (linear && operator === '=' && target?.kind === 'function') fields.set(left.field, {targetId:target.id,
          evidence:[{location,reason:'Local callback field ' + left.field}]});
        else fields.delete(left.field);
        locals.set(local,fields);
      }
      if (left.kind === 'name' && left.localId) locals.delete(left.localId);
      if (left.kind === 'dereference' || left.kind === 'index' || left.kind === 'member' && left.arrow) locals.clear();
      const dest = valueOf(left);
      if (!dest || dest.target) return;
      // A lifecycle function can clear a table before a separate registration.
      // Never bypass a clear in the writer itself or in the consumer.
      if (left.kind === 'member' && !left.arrow && left.object.kind === 'name' && !left.object.localId &&
          right.kind === 'number' && /^(?:0[uUlL]*|NULL)$/.test(right.value)) {
        const key = dest.root + '.' + left.field;
        const resets = this.resets.get(key) ?? new Set<string>();
        resets.add(program.id);
        this.resets.set(key,resets);
        return;
      }
      const parameterValue = right.kind === 'dereference' ? right.object : right;
      if (unknownWrites || operator !== '=' || left.kind !== 'name' || left.localId || parameterValue.kind !== 'name' ||
          !parameterValue.localId || !args.has(parameterValue.localId)) {
        this.blocked.add(dest.root); return;
      }
      const source = valueOf(right);
      this.writers.set(dest.root,program.id);
      if (source) link(dest.root,source,location,'Stored callback parameter in ' + left.name,true);
    };
    const call = (expr: Extract<Expr,{kind:'call'}>) => {
      this.check();
      const callee = expr.callee;
      const fn = identify(callee);
      const indirect = fn?.kind !== 'function' ? valueOf(callee.kind === 'dereference' ? callee.object : callee) : undefined;
      if (fn?.kind !== 'function' && (!indirect || indirect.target)) return;
      const site = callsite(expr.key);
      if (site?.conditions.length && hasNonGuardCondition(this.index.files.get(locationKey(site.location))?.guard,
          site.location.start,site.conditions)) return;
      // Another argument may mutate a local before it is copied.
      if (locals.size && expr.args.some(arg=>!['address','name','number','member'].includes(arg.kind))) locals.clear();
      if (fn?.kind === 'function') {
        expr.args.forEach((arg,n) => {
          let value: Term | undefined;
          if (arg.kind === 'address' && arg.object.kind === 'name' && arg.object.localId) {
            const fields = locals.get(arg.object.localId);
            if (fields?.size) {
              const root = expr.key + ':copy:' + n;
              this.copies.set(root,new Map(fields));
              value = {root,path:['&']};
            }
          } else value = valueOf(arg);
          if (!value) return;
          const formal = parameter(fn.id,n);
          if (arg.kind === 'address' && arg.object.kind === 'name' && !arg.object.localId && !value.target) {
            const consumers = this.passedByAddress.get(value.root) ?? new Set<string>();
            if (consumers.size >= maxInputs) this.blocked.add(value.root);
            else consumers.add(formal);
            this.passedByAddress.set(value.root,consumers);
          }
          link(formal,value,arg.location,'Argument ' + (n+1) + ' of ' + fn.name);
        });
        return true;
      } else {
        if (indirect && !unknownWrites && site && !site.expansion && !site.macroIds?.length)
          this.sites.push({value:indirect,source:site});
      }
    };
    const visit = (expr: Expr, linear = false) => {
      if (expr.kind === 'call') {
        // A macro can discard an argument or modify storage the caller
        // cannot see. Stop carrying state through it in this function.
        if (expr.callee.kind === 'name' && this.macroAt(expr.callee.location)) {
          locals.clear(); unknownWrites = true; return;
        }
        // Ordinary calls with no possible callback inputs or variable callee
        // need neither symbol resolution nor a decoded page of references.
        if (expr.callee.kind === 'name' && !expr.callee.localId &&
            !this.index.mayHaveVariable(expr.callee.name) && expr.args.every(arg=>arg.kind === 'number')) {
          locals.clear(); return;
        }
        const direct = call(expr);
        visit(expr.callee);
        for (const arg of expr.args) {
          // &ops is a valid input for a table parameter. By contrast a stored
          // pointer passed by address can be replaced in the callee.
          if (direct && arg.kind === 'address' && arg.object.kind === 'name' && !arg.object.localId) continue;
          visit(arg);
        }
        locals.clear();
      } else if (expr.kind === 'assign') {
        visit(expr.right);
        visit(expr.left);
        assignment(expr,linear);
      } else if (expr.kind === 'address') {
        if (expr.object.kind === 'name' && expr.object.localId) locals.delete(expr.object.localId);
        const exposed = valueOf(expr.object);
        if (exposed && !exposed.target) this.blocked.add(exposed.root);
      } else if (expr.kind === 'index') {
        visit(expr.object); visit(expr.index);
      } else if (expr.kind === 'member' || expr.kind === 'cast' || expr.kind === 'dereference') visit(expr.object);
      else if (expr.kind === 'initializer') for (const entry of expr.entries) visit(entry.value);
      else if (expr.kind === 'choice' || expr.kind === 'sequence') for (const part of expr.values) visit(part);
      else if (expr.kind === 'unknown') for (const child of expr.children ?? []) visit(child);
    };
    const statements = (items: FlowStatement[]): boolean => {
      for (const statement of items) {
        if (statement.kind === 'branch' || statement.kind === 'loop') {
          locals.clear();
          visit(statement.condition);
          // Keep independent alternatives separate. A conditional write
          // still permits a candidate along the path without that write.
          const before = unknownWrites;
          if (statement.kind === 'branch') {
            const dead = statement.condition.kind === 'number' && /^(0[uUlL]*|NULL)$/.test(statement.condition.value);
            const leftDone = dead || statements(statement.then);
            const afterThen = unknownWrites;
            locals.clear(); unknownWrites = before;
            const taken = statement.condition.kind === 'number' && /^1[uUlL]*$/.test(statement.condition.value);
            const rightDone = taken || statements(statement.otherwise);
            if (leftDone && rightDone) return true;
            unknownWrites = (leftDone || afterThen) && (rightDone || unknownWrites);
          } else if (!statement.zeroIterations) { statements(statement.body); unknownWrites = before; }
          locals.clear();
        } else {
          visit(statement.value,true);
          if (statement.kind === 'return') return true;
          if (statement.value.kind !== 'assign') locals.clear();
        }
      }
      return false;
    };
    statements(body);
  }

  finish(lookup: (root: string, path: string[]) => Registration[], emit: (source: ReferenceRecord, registration: Registration) => void) {
    for (const [id, consumers] of this.passedByAddress) {
      this.check();
      if (this.links.has(id) || [...consumers].some(formal => this.blocked.has(formal))) this.blocked.add(id);
    }
    for (const {source,value} of this.sites) {
      this.check();
      if (!this.links.has(value.root)) continue;
      let visits = 0;
      const seen = new Set<string>();
      const follow = (term: Term, fields: string[], chain: Frame[]) => {
        if (++visits > maxVisits || chain.length > maxDepth || this.blocked.has(term.root) || seen.has(term.root)) return;
        const path = [...term.path,...fields];
        while (path[0] === '&' && path[1] === '*') path.splice(0,2);
        const resets = path.length && this.resets.get(term.root + '.' + path[0]);
        const writer = this.writers.get(term.root);
        if (resets && (!writer || resets.has(source.functionId!) || resets.has(writer))) return;
        if (term.target) {
          if (!path.length || path.length===1 && path[0]==='&')
            emit(source,{targetId:term.root,evidence:chain});
          return;
        }
        const edges = this.links.get(term.root);
        if (edges) {
          seen.add(term.root);
          for (const edge of edges) {
            if (visits >= maxVisits) break;
            follow(edge.value,path,[edge.frame,...chain]);
          }
          seen.delete(term.root);
        } else if (!path.includes('&') && !path.includes('*')) {
          const copy = path.length===1 && this.copies.get(term.root)?.get(path[0]);
          for (const reg of copy ? [copy] : lookup(term.root,path))
            emit(source,{targetId:reg.targetId,evidence:[...reg.evidence,...chain]});
        }
      };
      follow(value,[],[]);
    }
  }
}
