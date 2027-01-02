import { hasNonGuardCondition } from './preprocessor-branches';
import { identifier, tokenizeC } from './c-tokens';
import { environment } from './project-analysis';
import { locationKey } from './model';
import type { FlowExpression as Expr, FlowProgram, FlowStatement, Location, ReferenceRecord, SymbolRecord } from './model';
import type { RelationIndex } from './relations';

type Name = Extract<Expr, {kind:'name'}>;
type Frame = {location: Location; reason: string};
type Registration = {targetId: string; evidence: Frame[]};
type Term = {root: string; path: string[]; target?: boolean; writes?: FieldWrite[]};
type FieldWrite = {formal: string; field?: string; edge?: Edge};
type Copy = {fields: Map<string, Edge>; formals: Set<string>};
type Edge = {value: Term; frame: Frame};
type Site = {value: Term; source: ReferenceRecord};
const maxDepth = 12, maxVisits = 64, maxInputs = 32;
const parameter = (fn: string, n: number) => fn + ':argument:' + n;
const returned = (fn: string) => fn + ':return';

function namedMember(expr: Expr, allowArrow: boolean) {
  while (expr.kind === 'member' && (!expr.arrow || allowArrow)) expr = expr.object;
  return expr.kind === 'name';
}

// A field name alone never identifies an object. A demand starts at a real
// indirect call and follows only explicit parameter stores and literal getters.
// Keep IDs and locations, never the decoded program bodies or source buffers.
export class RegistrationPaths {
  private readonly links = new Map<string, Edge[]>();
  private readonly blocked = new Set<string>();
  private readonly mutated = new Set<string>();
  private readonly passedByAddress = new Map<string, Set<string>>();
  private readonly resets = new Map<string, Set<string>>();
  private readonly writers = new Map<string, string>();
  private readonly sites: Site[] = [];
  private readonly copies = new Map<string, Copy>();
  private macroContext?: {key: string; lookup: ReturnType<typeof environment>; issues: Set<string>};
  constructor(private index: RelationIndex, private functions: ReadonlySet<string>, private check: () => void,
      private boundMacro: (location: Location) => boolean, private conditionalAt: (location: Location) => boolean,
      private missingBindings: boolean) {}

  unconditionalDefinition(symbol: SymbolRecord | undefined) {
    if (!symbol?.definition || symbol.scope || symbol.memberOf) return false;
    const guard = this.index.files.get(locationKey(symbol.location))?.guard;
    return !hasNonGuardCondition(guard,symbol.location.start,symbol.conditions);
  }

  private bind(name: Name) {
    if (name.localId || name.alternatives?.length || name.globalFallback || this.nameMacro(name)) return;
    const [found, other] = this.index.resolveReference({id:'', kind:'reference', name:name.name,
      location:name.location, conditions:[]});
    if (!other && this.unconditionalDefinition(found)) return found;
  }

  // Command-line definitions and a cutoff before name binding can leave a
  // rewritten identifier without a macro ID. Check only the names we follow.
  nameMacro(token: Name, invoked = false) {
    return this.boundMacro(token.location) || ((this.missingBindings || !!token.location.context) &&
      this.expands(token.name,token.location,invoked));
  }

  private expands(name: string, location: Location, invoked = false) {
    const key = locationKey(location), context = this.index.files.get(key)?.context;
    if (context) {
      // A header can inherit macros from the including unit. Keep only the
      // current occurrence's lookup so paged headers can be released.
      if (this.macroContext?.key !== key) {
        const issues = new Set<string>();
        this.macroContext = {key,issues,lookup:environment(context.prepared.timeline,issues,true)};
      }
      const choices = this.macroContext.lookup(name,location.start);
      return !!this.macroContext.issues.size || choices.some(({macro}) => macro && (invoked || !macro.parameters));
    }
    const ref = this.index.directReference({id:'',kind:'reference',name,location,conditions:[]});
    return ref?.macroUncertain || ref?.macroIds?.some(id => {
      if (invoked) return true;
      const at = this.index.symbol(id)?.location;
      // Function-like macros do not replace a bare field token.
      return !at || !this.index.files.get(locationKey(at))?.preprocessor?.some(event =>
        event.kind === 'define' && event.macro.location.start === at.start && event.macro.parameters !== undefined);
    });
  }

  private unionField(object: Name, name: string) {
    const location = object.location;
    const members = this.index.resolveReference({id:'',kind:'reference',name,location,conditions:[],
      member:{kind:'member',object:{kind:'identifier',name:object.name,location},name,arrow:false}});
    // A promoted field can share storage even if the outer object is a struct.
    return members.some(member => {
      let id = member.memberOf;
      for (let depth=0; id && depth<maxDepth; depth++) {
        const owner = this.index.symbol(id);
        if (owner?.aggregate === 'union') return true;
        id = owner?.anonymousMemberOf;
      }
      return !!id;
    });
  }

  // Only a direct, const-qualified object may escape through an extra local
  // field. A pointer to const, a comment or a prior declarator is insufficient.
  private constTable(symbol: SymbolRecord) {
    if (symbol.kind !== 'variable' || symbol.type?.layers.length !== 0 ||
        (symbol.type.tag ? symbol.type.tag === 'union' : this.index.layout(symbol).some(type=>type.tag === 'union'))) return false;
    const file = this.index.files.get(locationKey(symbol.location));
    if (!file) return false;
    const prefix = file.text.slice(symbol.extent.start,symbol.location.start);
    const words = tokenizeC(prefix, () => symbol.location);
    return words.every(token => identifier.test(token.text)) && words.some(token => token.text === 'const');
  }

  scan(program: FlowProgram, callsite: (key: string) => ReferenceRecord | undefined) {
    const locals = new Map<string, Map<string, Edge>>();
    let unknownWrites = false;
    const owner = this.index.symbol(program.id);
    if (!this.unconditionalDefinition(owner)) return;
    const count = owner?.signature?.parameters?.length;
    // Unnamed formals do not have local IDs. Never shift their argument positions.
    const args = new Map(count !== undefined && count !== program.params.length ? [] :
      program.params.map((id,n) => [id,parameter(program.id,n)]));
    const exposed = new Set<string>();
    // Local aliases retain the declaration ID, never just a spelling.
    const aliases = new Map<string,string>();
    const writes: FieldWrite[] = [];
    let lastStore: string | undefined;
    const localId = (name: Name) => name.localId && (aliases.get(name.localId) ?? name.localId);
    const endBlock = () => {
      for (const id of aliases.values()) if (args.has(id)) exposed.add(id);
      locals.clear(); aliases.clear(); lastStore = undefined;
    };
    const plain = (expr: Expr): expr is Name & {localId: string} => expr.kind === 'name' && !!expr.localId &&
      !expr.alternatives?.length && !expr.globalFallback && !this.nameMacro(expr);
    const expose = (expr: Expr) => {
      if (expr.kind === 'name') {
        const id = localId(expr);
        if (id && args.has(id)) exposed.add(id);
      }
      if (expr.kind === 'cast') expose(expr.object);
      if (expr.kind === 'choice' || expr.kind === 'sequence') expr.values.forEach(expose);
      if (expr.kind === 'initializer') for (const entry of expr.entries) expose(entry.value);
    };
    const identify = (expr: Expr): SymbolRecord | undefined =>
      expr.kind === 'name' && !expr.localId && this.functions.has(expr.name) ? this.bind(expr) : undefined;
    const valueOf = (expr: Expr, invoked = false): Term | undefined => {
      if (expr.kind === 'name') {
        if (expr.localId) {
          const root = args.get(localId(expr)!);
          return root && !expr.globalFallback && !expr.alternatives?.length && !this.nameMacro(expr) ? {root,path:[]} : undefined;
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
          if (this.expands(expr.field,expr.location,invoked)) return;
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
    const localField = ({left,right,location,operator}: Extract<Expr,{kind:'assign'}>): Edge | undefined => {
      if (operator !== '=' || left.kind !== 'member' || left.arrow || left.object.kind !== 'name' ||
          !left.object.localId || left.object.alternatives?.length || left.object.globalFallback ||
          this.nameMacro(left.object) || this.conditionalAt(left.location)) return;
      const edge = literal(right,left.field,location);
      if (edge && !this.expands(left.field,left.location) && !this.unionField(left.object,left.field)) return edge;
    };
    const literal = (right: Expr, field: string, location: Location): Edge | undefined => {
      const input = right.kind === 'address' ? right.object : right;
      if (input.kind !== 'name' || input.localId) return;
      const target = right.kind === 'address' ? this.bind(input) : identify(input);
      if (target?.kind === 'function') return {value:{root:target.id,path:[],target:true},
        frame:{location,reason:'Local callback field ' + field}};
      if (target && right.kind === 'address' && this.constTable(target))
        return {value:{root:target.id,path:['&']},frame:{location,reason:'Table address in field ' + field}};
    };
    const pointee = (expr: Expr) => expr.kind === 'dereference' ||
      expr.kind === 'index' && expr.index.kind === 'number' && /^0[uUlL]*$/.test(expr.index.value) ? expr.object : undefined;
    // Preserve order until the actual arguments tell us which formals alias.
    // A missing edge kills the previous field, including an omitted initializer.
    const replace = ({left,right,location,operator}: Extract<Expr,{kind:'assign'}>, linear: boolean) => {
      const base = left.kind === 'member' ? left.arrow ? left.object : pointee(left.object) : pointee(left);
      if (!base || !plain(base)) return false;
      const formal = args.get(localId(base)!);
      if (!formal) return false;
      this.check();
      locals.clear(); lastStore = undefined;
      this.mutated.add(formal);
      const fieldWrite = (field: string, value: Expr) => {
        if (writes.length >= maxInputs || this.expands(field,location)) unknownWrites = true;
        const edge = !unknownWrites ? literal(value,field,location) : undefined;
        if (!edge) visit(value);
        if (!unknownWrites) writes.push({formal,field,edge});
      };
      if (!linear || operator !== '=' || writes.length >= maxInputs || this.conditionalAt(left.location)) {
        unknownWrites = true;
        visit(right);
      } else if (left.kind === 'member') {
        fieldWrite(left.field,right);
      } else {
        writes.push({formal});
        if (right.kind === 'initializer') {
          for (const {path,value} of right.entries) {
            this.check();
            if (path.length === 1 && typeof path[0] === 'string') fieldWrite(path[0],value);
            else { unknownWrites = true; visit(value); }
          }
        } else visit(right);
      }
      expose(right);
      return true;
    };
    const pointerAlias = ({left,right,operator}: Extract<Expr,{kind:'assign'}>) => {
      if (operator !== '=' || left.kind !== 'name' || !left.localId || args.has(left.localId)) return;
      const input = right.kind === 'address' ? right.object : right;
      if (!plain(input)) return;
      const pointer = args.has(input.localId) || aliases.has(input.localId);
      if (pointer === (right.kind === 'address') || !plain(left) || this.conditionalAt(left.location)) return;
      return localId(input);
    };
    const assignment = ({left,right,location,operator}: Extract<Expr,{kind:'assign'}>, linear: boolean, field?: Edge) => {
      const previous = lastStore;
      lastStore = undefined;
      this.check();
      if (left.kind === 'member' && !left.arrow && left.object.kind === 'name' && left.object.localId) {
        const local = left.object.localId;
        if (field) {
          const fields = locals.get(local) ?? new Map<string,Edge>();
          fields.set(left.field,field);
          locals.set(local,fields);
        } else if (locals.size && this.nameMacro(left.object)) locals.clear();
        else if (locals.has(local) && this.expands(left.field,left.location)) locals.delete(local);
        else locals.get(local)?.delete(left.field);
      }
      if (left.kind === 'name' && left.localId) {
        locals.delete(left.localId);
        aliases.delete(left.localId);
      }
      if (left.kind === 'dereference' || left.kind === 'index' ||
          left.kind === 'member' && !namedMember(left,false)) locals.clear();

      // Writes invalidate the underlying object even if a macro rewrites a
      // field. Only a literal reset below needs the exact field name.
      let object = left;
      while (object.kind === 'member' || object.kind === 'dereference' || object.kind === 'index') object = object.object;
      const dest = valueOf(object);
      if (!dest || dest.target) return;
      // A lifecycle function can clear a table before a separate registration.
      // Never bypass a clear in the writer itself or in the consumer.
      if (left.kind === 'member' && !left.arrow && left.object.kind === 'name' && !left.object.localId &&
          right.kind === 'number' && /^(?:0[uUlL]*|NULL)$/.test(right.value) && !this.expands(left.field,left.location)) {
        const key = dest.root + '.' + left.field;
        const resets = this.resets.get(key) ?? new Set<string>();
        resets.add(program.id);
        this.resets.set(key,resets);
        return;
      }
      if (previous === dest.root && linear && operator === '=' && left.kind === 'name' &&
          !unknownWrites && !this.conditionalAt(left.location)) {
        const target = identify(right);
        if (target?.kind === 'function') {
          this.links.set(dest.root,[{value:{root:target.id,path:[],target:true},frame:{location,reason:'Replaced stored callback'}}]);
          return;
        }
      }
      let parameterValue = right;
      while (parameterValue.kind === 'member' || parameterValue.kind === 'dereference') parameterValue = parameterValue.object;
      const id = parameterValue.kind === 'name' && localId(parameterValue);
      if (unknownWrites || operator !== '=' || left.kind !== 'name' || left.localId || !id || !args.has(id) ||
          this.conditionalAt(left.location) || right.kind === 'member' && exposed.has(id)) {
        this.blocked.add(dest.root); return;
      }
      const source = valueOf(right);
      if (!source) { this.blocked.add(dest.root); return; }
      if (writes.length && source.path[0] === '*') source.writes = writes.slice().reverse();
      if (linear) lastStore = dest.root;
      this.writers.set(dest.root,program.id);
      link(dest.root,source,location,'Stored callback parameter in ' + left.name,true);
    };
    const call = (expr: Extract<Expr,{kind:'call'}>) => {
      this.check();
      const callee = expr.callee;
      const fn = identify(callee);
      // Parenthesized (table.field)() does not invoke a function-like macro named field.
      const invoked = callee.kind === 'member' && callee.location.start === expr.location.start;
      const indirect = fn?.kind !== 'function' ? valueOf(callee.kind === 'dereference' ? callee.object : callee,invoked) : undefined;
      if (fn?.kind !== 'function' && (!indirect || indirect.target)) return;
      const site = callsite(expr.key);
      if (site?.conditions.length && hasNonGuardCondition(this.index.files.get(locationKey(site.location))?.guard,
          site.location.start,site.conditions)) return;
      if (locals.size && expr.args.length > 1 && expr.args.some(arg =>
          !(arg.kind === 'address' && arg.object.kind === 'name') && arg.kind !== 'number' && !namedMember(arg,true)))
        locals.clear();
      if (fn?.kind === 'function') {
        const copied = locals.size ? new Map<string,string>() : undefined;
        expr.args.forEach((arg,n) => {
          const formal = parameter(fn.id,n);
          let value: Term | undefined;
          const input = arg.kind === 'address' ? arg.object :
            arg.kind === 'name' && arg.localId && aliases.has(arg.localId) ? arg : undefined;
          if (input?.kind === 'name' && input.localId) {
            if (!plain(input) || (this.links.get(formal)?.length ?? 0) >= maxInputs) return;
            const id = arg.kind === 'address' ? input.localId : localId(input)!;
            const fields = locals.get(id);
            if (copied && fields?.size) {
              const root = copied.get(id) ?? expr.key + ':copy:' + n;
              if (!copied.has(id)) {
                copied.set(id,root);
                this.copies.set(root,{fields:new Map(fields),formals:new Set()});
              }
              this.copies.get(root)!.formals.add(formal);
              value = {root,path:['&']};
            }
          } else value = valueOf(arg);
          if (!value) return;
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
        lastStore = undefined;
        // A macro can discard an argument or modify storage the caller
        // cannot see. Stop carrying state through it in this function.
        if (expr.callee.kind === 'name' && this.nameMacro(expr.callee,true)) {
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
          expose(arg);
          // &ops is a valid input for a table parameter. By contrast a stored
          // pointer passed by address can be replaced in the callee.
          if (direct && arg.kind === 'address' && arg.object.kind === 'name' && !arg.object.localId) continue;
          visit(arg);
        }
        locals.clear();
      } else if (expr.kind === 'assign') {
        const {left,right} = expr;
        if (replace(expr,linear)) return;
        const field = linear ? localField(expr) : undefined;
        const alias = linear ? pointerAlias(expr) : undefined;
        if (!field && !alias) visit(right,linear && right.kind === 'sequence');
        visit(left);
        assignment(expr,linear,field);
        if (alias && left.kind === 'name') aliases.set(left.localId!,alias);
        else expose(right);
      } else if (expr.kind === 'address') {
        if (expr.object.kind === 'name' && expr.object.localId) {
          expose(expr.object);
          aliases.delete(expr.object.localId);
          locals.delete(expr.object.localId);
        }
        const address = valueOf(expr.object);
        if (address && !address.target) this.blocked.add(address.root);
      } else if (expr.kind === 'index') {
        visit(expr.object); visit(expr.index);
      } else if (expr.kind === 'member' || expr.kind === 'cast' || expr.kind === 'dereference') visit(expr.object);
      else if (expr.kind === 'initializer') for (const entry of expr.entries) visit(entry.value);
      else if (expr.kind === 'choice' || expr.kind === 'sequence') for (const part of expr.values) visit(part,linear && expr.kind === 'sequence');
      else if (expr.kind === 'unknown') for (const child of expr.children ?? []) visit(child);
    };
    const statements = (items: FlowStatement[]): boolean => {
      for (const statement of items) {
        if (statement.kind === 'branch' || statement.kind === 'loop') {
          endBlock();
          visit(statement.condition);
          const checkpoint = writes.length;
          // Keep independent alternatives separate. A conditional write
          // still permits a candidate along the path without that write.
          const before = unknownWrites;
          if (statement.kind === 'branch') {
            const dead = statement.condition.kind === 'number' && /^(0[uUlL]*|NULL)$/.test(statement.condition.value);
            const leftDone = dead || statements(statement.then);
            const afterThen = unknownWrites, wroteThen = writes.length !== checkpoint;
            writes.length = checkpoint;
            endBlock(); unknownWrites = before;
            const taken = statement.condition.kind === 'number' && /^1[uUlL]*$/.test(statement.condition.value);
            const rightDone = taken || statements(statement.otherwise);
            if (leftDone && rightDone) return true;
            // Only fall-through writes can invalidate the value after the join.
            unknownWrites = (!leftDone && wroteThen) || (!rightDone && writes.length !== checkpoint) ||
              (leftDone || afterThen) && (rightDone || unknownWrites);
          } else if (!statement.zeroIterations) {
            statements(statement.body);
            unknownWrites = before || writes.length !== checkpoint;
          }
          writes.length = checkpoint;
          endBlock();
        } else {
          visit(statement.value,true);
          if (statement.kind === 'return') return true;
          if (statement.value.kind !== 'assign' && !(statement.value.kind === 'cast' && statement.value.object.kind === 'name')) {
            locals.clear(); lastStore = undefined;
          }
        }
      }
      return false;
    };
    statements(body);
  }

  finish(lookup: (root: string, path: string[]) => Registration[], emit: (source: ReferenceRecord, registration: Registration) => void) {
    for (const [id, consumers] of this.passedByAddress) {
      this.check();
      if (this.links.has(id) || [...consumers].some(formal => this.blocked.has(formal) || this.mutated.has(formal))) this.blocked.add(id);
    }
    for (const {source,value} of this.sites) {
      this.check();
      if (!this.links.has(value.root)) continue;
      let visits = 0;
      const seen = new Set<string>();
      const follow = (term: Term, fields: string[], chain: Frame[], writes?: FieldWrite[]) => {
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
        // A snapshot consumes one field. Its value can be a function or
        // another address, which must match the next dereference exactly.
        const fieldsAtCall = this.copies.get(term.root);
        if (fieldsAtCall) {
          const write = writes?.find(w => fieldsAtCall.formals.has(w.formal) && (!w.field || w.field === path[0]));
          const edge = write ? write.edge : fieldsAtCall.fields.get(path[0]);
          if (edge?.value.target && path.length === 1)
            emit(source,{targetId:edge.value.root,evidence:[edge.frame,...chain]});
          else if (edge && !edge.value.target) follow(edge.value,path.slice(1),[edge.frame,...chain]);
          return;
        }
        const edges = this.links.get(term.root);
        if (edges) {
          seen.add(term.root);
          for (const edge of edges) {
            if (visits >= maxVisits) break;
            if (term.writes && !this.copies.has(edge.value.root)) continue;
            follow(edge.value,path,[edge.frame,...chain],term.writes);
          }
          seen.delete(term.root);
        } else if (!path.includes('&') && !path.includes('*')) {
          for (const reg of lookup(term.root,path)) {
            const location = reg.evidence[0]?.location;
            if (location && (this.conditionalAt(location) || path.some(field=>this.expands(field,location)))) continue;
            emit(source,{targetId:reg.targetId,evidence:[...reg.evidence,...chain]});
          }
        }
      };
      follow(value,[],[]);
    }
  }
}
