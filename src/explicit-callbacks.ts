import { mayHaveCalls, persistentLocals, reviseAnalysis } from './worker-references';
import { registrationField } from './registration-storage';
import { literalArguments, literalRegistrations, registrationInference } from './flow-program-index';
import { appendCallbackDiagnostic } from './callback-diagnostics';
import { callbackCandidate } from './callback-graph';
import { callbackPropagationLimit, CallbackAnalysisOptions, FileAnalysis, FlowExpression as Expr, FlowLocal, FlowStatement, ReferenceRecord, SymbolRecord, fileKey, locationKey } from './model';
import { RelationIndex } from './relations';
import { RegistrationPaths } from './registration-paths';
import { builtinTypeKeyword } from './c-tokens';
import { hasNonGuardCondition } from './preprocessor-branches';

type Evidence = NonNullable<ReferenceRecord['inference']>['evidence'];
interface Storage { root: string; path: (string | number)[]; evidence: Evidence; address: boolean }
interface Registration { targetId: string; evidence: Evidence; conditional?: boolean }
// C identifiers and integer indices contain neither a dot nor a NUL.
const storageKey = (storage: Pick<Storage, 'root' | 'path'>) => storage.root + '\0' + storage.path.join('.');
const maxAliasDepth = 16;
const projectionCache = new WeakMap<FileAnalysis, { signature: string; result: FileAnalysis }>();

// A written registration is useful evidence even when full pointer propagation is
// disabled or incomplete. This deliberately does not prove a runtime invocation.
export function suggestExplicitCallbacks(raw: FileAnalysis[], derived: FileAnalysis[], options: CallbackAnalysisOptions = {}, expanded: FileAnalysis[] = [], bindings?: RelationIndex, prepared?: FileAnalysis[]): FileAnalysis[] {
  const now = options.now ?? (() => performance.now()), started = now();
  const cancelled = {}, added = new Map<string, ReferenceRecord[]>(), registrations = new Map<string, Map<string, ReferenceRecord>>();
  const reused = !!prepared;
  let stopped = false, symbol: SymbolRecord | undefined, scopeStarted = started, operations = 0, scopeOperations = 0;
  let functionsDone = 0, functionsTotal = 0, lastProgress = -Infinity;
  const progress = (force = false, outcome?: 'completed' | 'cancelled') => {
    if (!options.onProgress) return;
    const at = now();
    if (force || at - lastProgress >= 500) {
      lastProgress = at;
      options.onProgress({ stage: 'registrations', ...(reused && {cached:true}), elapsedMs: Math.max(0, Math.round(at - started)),
        round: 0, maxRounds: 0, functionsDone, functionsTotal, evaluations: operations, symbol: symbol?.name,
        scopeElapsedMs: symbol ? Math.max(0, Math.round(at - scopeStarted)) : 0, scopeEvaluations: symbol ? operations - scopeOperations : 0, outcome });
    }
  };
  const check = () => {
    if (options.shouldCancel?.()) throw cancelled;
    if ((++operations & 255) === 0) progress();
  };
  const siteKey = (ref: ReferenceRecord) => `${locationKey(ref.location)}:${ref.location.start}:${ref.location.end}`;
  const provisional = new Set<string>();
  function withRegistrations(file: FileAnalysis, refs: ReferenceRecord[]) {
    if (!provisional.size) return [...file.references, ...refs];
    const supplied = new Set(refs.map(ref => siteKey(ref) + ':' + ref.targetId));
    return [...file.references.filter(ref => !provisional.has(ref.id) || !supplied.has(siteKey(ref) + ':' + ref.targetId)), ...refs];
  }
  function collectRegistrations() {
  check();
  functionsTotal = raw.reduce((count, file) => count + (file.packedRegistrations?.programCount ?? (file.registrationPrograms ?? file.programs)?.length ?? 0), 0);
  progress(true);
  const existing = new Set<string>(), complete = new Set<string>();
  const boundFiles = new Map((expanded.length ? expanded : raw).map(f=>[fileKey(f),f]));
  const macroSites = new Map<string, Set<number>>();
  for (const file of derived) {
    if (!mayHaveCalls(file, 'boundCalls')) continue;
    const key = fileKey(file);
    const starts = !prepared && file === boundFiles.get(key) ? new Set<number>() : undefined;
    if (starts) macroSites.set(key,starts);
    for (const ref of file.references) {
      check();
      if (ref.macroIds?.length || ref.macroUncertain) starts?.add(ref.location.start);
      if (ref.kind !== 'call' || !ref.access) continue;
      // A witnessed registration preserves the actual assignment path.
      // Prefer it over the same target from a non-converged graph fallback.
      if (ref.callKind === 'inferred' && ref.inference?.reasons.includes(callbackPropagationLimit) &&
          ref.inference.reasons.includes(callbackCandidate)) provisional.add(ref.id);
      else if (ref.targetId) existing.add(`${siteKey(ref)}:${ref.targetId}`);
      if (ref.callKind === 'inferred' && !ref.inference?.incomplete) complete.add(siteKey(ref));
    }
  }
  if (prepared) {
    // Reapply only witnessed calls. The new ordered pass may have identified
    // the same target or a different complete target.
    for (const file of prepared) {
      check();
      const key = fileKey(file);
      if (file.callbackRegistrations?.length) {
        const written = new Map<string,ReferenceRecord>();
        for (const ref of file.callbackRegistrations) { check(); written.set(ref.id,ref); }
        registrations.set(key,written);
      }
      if (!mayHaveCalls(file,'boundCalls')) continue;
      for (const ref of file.references) {
        check();
        if (ref.kind !== 'call' || ref.callKind !== 'registered' || !ref.targetId) continue;
        const site = siteKey(ref);
        if (complete.has(site) || existing.has(site + ':' + ref.targetId)) continue;
        existing.add(site + ':' + ref.targetId);
        const rows = added.get(key) ?? [];
        rows.push(ref);
        added.set(key,rows);
      }
    }
    functionsDone = functionsTotal;
    return;
  }
  const index = bindings ?? new RelationIndex('bindings');
  if (!bindings) raw.forEach(file => { check(); index.update(file); });
  function arrayAt(symbol: SymbolRecord | undefined, layer = 0) {
    if (!symbol?.type) return false;
    const direct = symbol.type.layers[layer];
    if (direct || symbol.type.tag || builtinTypeKeyword.test(symbol.type.name)) return direct === 'array';
    const [layout,other] = index.layout(symbol);
    return !other && layout?.layers[layer] === 'array';
  }
  const initial = new Map<string, Registration[]>();
  const pathsByRoot = new Map<string, Map<string, Storage['path']>>();
  const parents = new Set<string>();
  function keyFor(storage: Storage) {
    const key = storageKey(storage), paths = pathsByRoot.get(storage.root) ?? new Map<string, Storage['path']>();
    if (!paths.has(key)) for (let i = 1; i < storage.path.length; i++)
      parents.add(storageKey({root:storage.root, path:storage.path.slice(0,i)}));
    paths.set(key, storage.path); pathsByRoot.set(storage.root, paths); return key;
  }
  function discardObject(object: Storage, bindings: Map<string, Registration[]>) {
    const paths = pathsByRoot.get(object.root);
    if (!paths) return;
    if (object.path.length && !object.path.includes('*')) {
      const key = storageKey(object);
      if (!parents.has(key)) {
        if (paths.has(key)) bindings.set(key,[]);
        return;
      }
    }
    for (const [key, parts] of paths) {
      check();
      if (object.path.every((part, n) => part === '*' ? typeof parts[n] === 'number' : parts[n] === part)) bindings.set(key, []);
    }
  }
  const resolve = (value: Extract<Expr, { kind: 'name' }>) => index.resolveReference({
    id: '', kind: 'reference', name: value.name, location: value.location, conditions: []
  });
  const functionNames = index.functionIdentifiers();
  function macroAt(location: Expr['location']) {
    const key = locationKey(location);
    let starts = macroSites.get(key);
    if (!starts) {
      starts = new Set();
      for (const ref of boundFiles.get(key)?.references ?? []) {
        if (options.shouldCancel?.()) throw cancelled;
        if (ref.macroIds?.length || ref.macroUncertain) starts.add(ref.location.start);
      }
      macroSites.set(key,starts);
    }
    return starts.has(location.start);
  }
  const paths = new RegistrationPaths(index, functionNames, check, macroAt, location => {
    const key = locationKey(location);
    return hasNonGuardCondition(sourceFiles.get(key)?.guard,location.start,conditionsAt(key,location.start));
  },!!options.workBudget?.projectExhausted);
  function direct(value: Expr): Registration[] {
    check();
    if (value.kind === 'cast' || value.kind === 'address') return direct(value.object);
    if (value.kind !== 'name' || value.localId || !functionNames.has(value.name)) return [];
    const symbols = resolve(value);
    if (symbols.some(symbol => symbol.kind !== 'function')) return [];
    return symbols.map(symbol => ({ targetId: symbol.id,
      evidence: [{ location: value.location, reason: `Explicit function registration: ${value.name}` }] }));
  }
  function callbackValue(value: Expr) {
    // Tree-sitter can parse (CB)(flag ? a : b) as a call. Require one visible,
    // earlier callback typedef before treating the argument as the cast value.
    if (value.kind !== 'call' || value.args.length !== 1 || value.args[0].kind !== 'sequence' ||
      value.callee.kind !== 'name' || value.callee.localId || value.callee.location.start === value.location.start) return value;
    const [type, other] = index.symbolsNamed(value.callee.name);
    if (!other && type?.kind === 'type' && !type.scope && !type.conditions.length && type.type?.layers[0] === 'pointer' &&
      type.type.layers[1] === 'function' && locationKey(type.location) === locationKey(value.location) &&
      type.location.end <= value.location.start) return value.args[0];
    return value;
  }
  function expressionTargets(value: Expr, conditionalOnly = false) {
    const targets: Registration[] = [];
    literalArguments(callbackValue(value), (name, conditional) => {
      if (conditionalOnly && !conditional) return;
      const [found, other] = direct(name);
      if (!found || other || !paths.unconditionalDefinition(index.symbol(found.targetId)) || paths.nameMacro(name)) return;
      if (conditional) {
        found.conditional = true;
        found.evidence[0].reason = 'Conditional callback expression: ' + name.name;
      }
      targets.push(found);
    });
    return targets;
  }
  // Only alternatives without a write, call or pointer escape can leave the
  // surrounding straight-line bindings intact.
  function literalChoice(value: Expr): boolean {
    if (value.kind === 'number') return true;
    if (value.kind === 'name') return !value.localId && functionNames.has(value.name);
    if (value.kind === 'cast' || value.kind === 'address') return literalChoice(value.object);
    if (value.kind === 'choice') return value.values.every(literalChoice);
    if (value.kind === 'sequence' && value.values.length === 2) {
      const [condition, alternatives] = value.values;
      const pure = condition.kind === 'name' || condition.kind === 'number' || (condition.kind === 'unknown' && !condition.children?.length);
      return pure && alternatives.kind === 'choice' && literalChoice(alternatives);
    }
    return false;
  }
  const sourceFiles = new Map(raw.map(file => [fileKey(file), file]));
  const sourceConditions = new Map<string, Map<number, string[]>>();
  function conditionsAt(key: string, start: number) {
    let conditions = sourceConditions.get(key);
    if (!conditions) {
      conditions = new Map();
      for (const ref of sourceFiles.get(key)?.references ?? []) {
        // Loading file context precedes recording the first candidate. Check
        // cancellation here without counting each row as a function evaluation.
        if (options.shouldCancel?.()) throw cancelled;
        if (ref.kind === 'reference' && ref.conditions.length) conditions.set(ref.location.start, ref.conditions);
      }
      sourceConditions.set(key, conditions);
    }
    return conditions.get(start) ?? [];
  }
  function register(value: Expr, ownerId: string, functionId: string | undefined, expression: string, array: boolean) {
    literalRegistrations(callbackValue(value), expression, (name, span, path, uncertainty) => {
      for (const registration of direct(name)) {
        const key = locationKey(span.location);
        const conditions = conditionsAt(key, name.location.start);
        const refs = registrations.get(key) ?? new Map<string, ReferenceRecord>();
        const id = `${key}@${span.location.start}:registration:${registration.targetId}`;
        refs.set(id, { id, name: name.name, kind: 'reference', callKind: 'registered', targetId: registration.targetId,
          ownerId, functionId, location: span.location, conditions,
          inference: registrationInference(path, registration.evidence, uncertainty) });
        registrations.set(key, refs);
      }
    }, check, array);
  }
  function collect(value: Expr, functionId: string) {
    check();
    if (value.kind === 'assign') {
      if (value.operator === '=') {
        const { location } = value.left, key = locationKey(location);
        const array = value.right.kind === 'initializer' && arrayAt(index.symbol(`${key}#${location.start}`));
        register(value.right, functionId, functionId, index.files.get(key)!.text.slice(location.start, location.end), array);
      }
      collect(value.left, functionId); collect(value.right, functionId);
    } else if (value.kind === 'call') { collect(value.callee, functionId); value.args.forEach(arg => collect(arg, functionId)); }
    else if (value.kind === 'initializer') value.entries.forEach(entry => collect(entry.value, functionId));
    else if (value.kind === 'sequence' || value.kind === 'choice') value.values.forEach(part => collect(part, functionId));
    else if (value.kind === 'unknown') value.children?.forEach(part => collect(part, functionId));
    else if (value.kind === 'index') { collect(value.object, functionId); collect(value.index, functionId); }
    else if (value.kind === 'cast' || value.kind === 'address' || value.kind === 'dereference' || value.kind === 'member') collect(value.object, functionId);
  }
  function collectStatements(body: FlowStatement[], functionId: string) {
    for (const statement of body) {
      check();
      if (statement.kind === 'branch') {
        collect(statement.condition, functionId); collectStatements(statement.then, functionId); collectStatements(statement.otherwise, functionId);
      } else if (statement.kind === 'loop') { collect(statement.condition, functionId); collectStatements(statement.body, functionId); }
      else { collect(statement.value, functionId); if (statement.kind === 'return') break; }
    }
  }
  function initializer(storage: Storage, value: Expr, bindings: Map<string, Registration[]>, array?: 'full' | 'filtered') {
    check();
    if (value.kind === 'assign' && value.operator === '=') {
      initializer(storage, value.right, bindings, array);
      return;
    }
    if (value.kind === 'choice') {
      const variants = value.values.map(part => { const branch = new Map(bindings); initializer(storage, part, branch); return branch; });
      // Basic tracing keeps only bindings shared by every alternative. The
      // full callback pass handles targets that depend on the branch.
      for (const key of new Set(variants.flatMap(branch => [...branch.keys()]))) {
        check();
        bindings.set(key, (variants[0]?.get(key) ?? []).filter(registration => variants.every(branch =>
          (branch.get(key) ?? []).some(candidate => candidate.targetId === registration.targetId))));
      }
      return;
    }
    if (value.kind !== 'initializer') {
      const targets = expressionTargets(value);
      if (targets.length) bindings.set(keyFor(storage), targets);
      else if (pathsByRoot.has(storage.root)) {
        const key = storageKey(storage);
        if (bindings.has(key)) bindings.set(key, []);
      }
      return;
    }
    const flat = array && value.entries.every(entry => !entry.path.length && entry.value.kind !== 'initializer');
    const ambiguous = value.entries.some(entry => !entry.path.length || entry.path.includes('*'));
    const seen = !flat && value.entries.some(entry => entry.value.kind === 'initializer') ? new Set<string | number>() : undefined;
    for (const [i, entry] of value.entries.entries()) {
      check();
      const position = flat ? (array === 'filtered' ? entry.position : i) : undefined;
      if (ambiguous && entry.path.some(part => typeof part === 'number')) continue;
      if (entry.path.includes('*') || (!entry.path.length && (position === undefined || entry.value.kind === 'number'))) continue;
      const field = { ...storage, path: [...storage.path, ...(position === undefined ? entry.path : [position])] };
      if (entry.value.kind === 'initializer' && seen?.has(entry.path[0])) discardObject(field, bindings);
      seen?.add(entry.path[0]);
      initializer(field, entry.value, bindings);
    }
  }
  const persistentOwners = new Map<string, { functionId: string; name: string; array: boolean }>();
  for (const file of raw) for (const program of registrationField(file, 'registrationPrograms') ?? file.programs ?? []) for (const local of persistentLocals(program)) {
    check();
    persistentOwners.set(local.id, { functionId: program.id, name: local.name, array: local.type?.layers[0] === 'array' });
  }
  for (const file of raw) for (const init of registrationField(file, 'registrationInitializers') ?? file.initializers ?? []) {
    check();
    const symbol = index.symbol(init.id);
    const local = persistentOwners.get(init.id);
    if (symbol?.kind === 'variable' || local) {
      const array = local?.array ?? arrayAt(symbol);
      register(init.value, local?.functionId ?? init.id, local?.functionId, symbol?.name ?? local!.name, array);
      const object = { root: init.id, path: [], evidence: [], address: false };
      initializer(object, init.value, initial, array ? (file.programs ? 'full' : 'filtered') : undefined);
    }
  }
  // Reuse already-expanded bodies only for literal registration facts. Keep
  // local invocation inference on its existing source flow; no propagation runs.
  // Expanded programs can share identity with full flow programs. Packed literal-only
  // bodies are never inputs to macro expansion and need not be retained for this check.
  for (const [i, file] of expanded.entries()) {
    if (!file.programs?.length || file.programs === raw[i]?.programs) continue;
    const sourcePrograms = new Set(raw[i]?.programs);
    for (const program of file.programs) {
      if (sourcePrograms.has(program)) continue;
      check(); collectStatements(program.body, program.id);
    }
  }
  function addCandidate(source: ReferenceRecord, registration: Registration, reason: string, extra?: Evidence) {
    const site = siteKey(source), key = site + ':' + registration.targetId;
    if (complete.has(site) || existing.has(key)) return;
    const target = index.symbol(registration.targetId);
    if (!target) return;
    const uri = locationKey(source.location), file = index.files.get(uri)!;
    existing.add(key);
    const refs = added.get(uri) ?? [];
    refs.push({ ...source, id: source.id + ':registered:' + target.id, name: target.name, targetId: target.id,
      indirect: false, member: undefined, callKind: 'registered',
      inference: { expression: file.text.slice(source.location.start, source.location.end), incomplete: true,
        reasons: [reason], evidence: extra?.length ? [...registration.evidence,...extra] : registration.evidence } });
    added.set(uri, refs);
  }
  function* programsWithCallsites() {
    for (const file of raw) {
      check();
      const programs = registrationField(file, 'registrationPrograms') ?? file.programs;
      if (!programs?.length) continue;
      let sites: Map<string, ReferenceRecord> | undefined;
      function callsite(key: string) {
        if (!sites) {
          sites = new Map();
          for (const ref of file.references) {
            check();
            if (ref.kind === 'call' && ref.access && ref.flowKey) sites.set(ref.flowKey, ref);
          }
        }
        return sites.get(key);
      }
      for (const program of programs) yield { file, program, callsite };
    }
  }
  for (const { file, program, callsite } of programsWithCallsites()) {
    check(); symbol = index.symbol(program.id); scopeStarted = now(); scopeOperations = operations;
    // Keep small passes descriptive without queuing one IPC message per
    // function during whole-project registration scans.
    progress(functionsTotal <= 64 || functionsDone === 0);
    collectStatements(program.body, program.id);
    if (!boundFiles.get(fileKey(file))?.issues.some(issue => /^Macro (?:include|definition lookup).*limit/.test(issue)))
      paths.scan(program, callsite);
    const aliases = new Map<string, Storage>(), bindings = new Map<string, Registration[]>();
    let useInitial = true;
    const clear = () => { aliases.clear(); bindings.clear(); useInitial = false; };
    let locals: Map<string, FlowLocal> | undefined;
    function localAt(id: string) {
      locals ??= new Map(program.locals.map(local => [local.id, local]));
      return locals.get(id);
    }
    function storage(value: Expr): Storage | undefined {
      check();
      if (value.kind === 'cast') return storage(value.object);
      // visit() has already applied the assignment or pointer update. A moved
      // pointer still identifies its array when the expression itself escapes.
      if (value.kind === 'assign') return storage(value.left);
      if (value.kind === 'sequence' && value.values.length) return storage(value.values.at(-1)!);
      if (value.kind === 'address' || value.kind === 'dereference') {
        const object = value.kind === 'dereference' ? aliasTarget(value.object) : storage(value.object);
        // For an incoming pointer with unknown origin, *p and p[0] still
        // refer to the same slot within the current function.
        if (!object && value.kind === 'dereference' && value.object.kind === 'name' && value.object.localId &&
            localAt(value.object.localId)?.parameter !== undefined && !aliases.has(value.object.localId))
          return { root: value.object.localId, path: [0], evidence: [], address: false };
        // &p is the pointer variable's storage, not p's registered pointee.
        if (!object || object.address !== (value.kind === 'dereference')) return undefined;
        return { ...object, address: value.kind === 'address' };
      }
      if (value.kind === 'name') {
        if (value.localId) return aliases.get(value.localId) ?? { root: value.localId, path: [], evidence: [], address: false };
        if (!index.mayHaveVariable(value.name)) return undefined;
        const symbols = resolve(value);
        if (symbols.length === 1 && symbols[0].kind === 'variable') return { root: symbols[0].id, path: [], evidence: [], address: false };
      }
      if (value.kind === 'member') {
        const receiver = storage(value.object);
        const object = value.arrow ? decay(receiver) ?? receiver : receiver;
        // A direct p->field write can be tracked within this function even
        // when the pointee supplied to a local pointer/parameter is unknown.
        const localPointer = value.arrow && value.object.kind === 'name' && value.object.localId && !aliases.has(value.object.localId);
        if (object && (object.address === value.arrow || localPointer)) return { ...object, path: [...object.path, value.field], address: false };
      }
      if (value.kind === 'index') {
        const object = storage(value.object);
        if (!object) return;
        const text = value.index.kind === 'number' ? value.index.value.replace(/[uUlL]+$/, '') : undefined;
        const slot = text && /^0[0-7]+$/.test(text) ? parseInt(text, 8) : Number(text);
        const offset = object.address ? object.path.at(-1) : 0;
        if (object.address && typeof offset !== 'number' && offset !== '*')
          return slot === 0 ? { ...object, address: false } : undefined;
        const position = typeof offset === 'number' && slot >= 0 && Number.isSafeInteger(offset + slot) ? offset + slot : '*';
        const path = object.address ? object.path.slice(0, -1) : object.path;
        return { ...object, address: false, path: [...path, position] };
      }
      return undefined;
    }
    function aliasTarget(value: Expr): Storage | undefined {
      return decay(storage(value));
    }
    function decay(object?: Storage): Storage | undefined {
      if (!object || object.address) return object;
      // Array-to-pointer conversion yields a pointer to the first element,
      // including when the array is itself a field or row.
      const local = object.root.startsWith(program.id + ':') ? localAt(object.root) : undefined;
      let record = index.symbol(local ? `${locationKey(local.location)}#${local.location.start}` : object.root);
      let layer = 0;
      for (const part of object.path) {
        if (typeof part === 'number' || part === '*') { layer++; continue; }
        if (!record) return;
        const [layout, other] = index.layout(record);
        if (!layout || other) return;
        const fields = layout.fields.filter(field => field.name === part);
        if (fields.length !== 1 || hasNonGuardCondition(index.files.get(locationKey(fields[0].location))?.guard,
            fields[0].location.start, fields[0].conditions)) return;
        record = fields[0];
        layer = 0;
      }
      if (arrayAt(record,layer)) return { ...object, address: true, path: [...object.path, 0] };
    }
    function registeredAt(object: Storage) {
      if (object.address || object.path.includes('*')) return [];
      const key = storageKey(object);
      return bindings.get(key) ?? (useInitial ? initial.get(key) : undefined) ?? [];
    }
    function escape(object: Storage) {
      // A callee receiving an element address can index other elements too.
      discardObject(object.address && typeof object.path.at(-1) === 'number'
        ? { ...object, path: object.path.slice(0, -1) } : object, bindings);
    }
    function visit(value: Expr) {
      check();
      if (value.kind === 'assign') {
        if (value.operator !== 'update') visit(value.right);
        visit(value.left);
        if (value.left.kind === 'name' && value.left.localId) {
          const object = value.operator === '=' ? aliasTarget(value.right) : undefined;
          const own = { root: value.left.localId, path: [], evidence: [], address: false };
          discardObject(own, bindings);
          if (value.operator === '=') {
            const at = value.left.location;
            const array = value.right.kind === 'initializer' && arrayAt(index.symbol(`${locationKey(at)}#${at.start}`));
            initializer(own, value.right, bindings, array ? (file.programs ? 'full' : 'filtered') : undefined);
            if (value.right.kind === 'index' || value.right.kind === 'member') {
              const source = storage(value.right);
              if (source?.path.some(part => typeof part === 'number')) {
                const copied = registeredAt(source).filter(r => r.evidence.length + source.evidence.length <= maxAliasDepth);
                if (copied.length) bindings.set(keyFor(own), copied.map(r => ({ ...r, evidence: [...r.evidence, ...source.evidence,
                  { location: value.location, reason: 'Copied callback from a fixed array element' }] })));
              }
            }
          }
          const previous = aliases.get(value.left.localId);
          aliases.delete(value.left.localId);
          if (object && object.evidence.length < maxAliasDepth) aliases.set(value.left.localId, { ...object, evidence: [...object.evidence,
            { location: value.location, reason: `Local object alias: ${value.left.name}` }] });
          // Retain the affected array for a later write through a moved
          // pointer, but never resolve a read at its now unknown offset.
          else if (previous && value.operator !== '=' && (typeof previous.path.at(-1) === 'number' || previous.path.at(-1) === '*'))
            aliases.set(value.left.localId, { ...previous, path: [...previous.path.slice(0, -1), '*'] });
        } else {
          const exposed = aliasTarget(value.right);
          if (exposed) escape(exposed);
          const object = storage(value.left);
          if (object) {
            discardObject(object, bindings);
            if (value.operator === '=' && !object.path.includes('*')) {
              initializer(object, value.right, bindings);
            }
          }
        }
        return;
      }
      if (value.kind === 'call') {
        if (value.callee.kind === 'name' && paths.nameMacro(value.callee,true)) { clear(); return; }
        visit(value.callee);
        const object = storage(value.callee);
        const registrations = object ? registeredAt(object) :
          value.callee.kind === 'sequence' || value.callee.kind === 'cast' ? expressionTargets(value.callee, true) : [];
        const source = registrations.length ? callsite(value.key) : undefined;
        if (source && !object?.address) for (const registration of registrations) {
          addCandidate(source, registration, registration.conditional ? 'Conditional callback candidate; not proof of invocation.' :
            'Explicit registration candidate; not proof of invocation. Only direct registrations and straight-line local aliases were examined.',
            object?.evidence);
        }
        for (const arg of value.args) {
          visit(arg);
          const object = storage(arg);
          if (object) escape(object);
        }
        return;
      }
      if (value.kind === 'sequence') { if (!literalChoice(value)) value.values.forEach(visit); return; }
      if (value.kind === 'initializer') { value.entries.forEach(entry => visit(entry.value)); return; }
      if (value.kind === 'choice' || value.kind === 'unknown') { if (!literalChoice(value)) clear(); return; }
      // An unsupported pointer-to-pointer alias can later replace this pointer.
      if (value.kind === 'address' && value.object.kind === 'name' && value.object.localId) {
        const localId = value.object.localId;
        const previous = aliases.get(localId);
        if (previous?.path.some(part => typeof part === 'number' || part === '*')) escape(previous);
        aliases.delete(localId);
        const local = localAt(localId);
        const symbol = local && index.symbol(`${locationKey(local.location)}#${local.location.start}`);
        if (symbol && index.layout(symbol).some(layout => layout.layers[0] === 'pointer'))
          discardObject({ root: value.object.localId, path: [], evidence: [], address: false }, bindings);
      }
      if (value.kind === 'cast' || value.kind === 'address' || value.kind === 'dereference' || value.kind === 'member' || value.kind === 'index') visit(value.object);
      if (value.kind === 'index') visit(value.index);
    }
    function statements(body: FlowStatement[]) {
      for (const statement of body) {
        check();
        if (statement.kind === 'branch' || statement.kind === 'loop') clear();
        else { visit(statement.value); if (statement.kind === 'return') break; }
      }
    }
    statements(program.body);
    functionsDone++;
  }
  paths.finish((root, path) => initial.get(storageKey({root,path})) ?? [], (source, registration) =>
    addCandidate(source, registration,'Level 2 registration path. Execution order and later registrations are unknown.'));
  }
  try {
    collectRegistrations();
    check();
  } catch (error) {
    if (error !== cancelled) throw error;
    stopped = true;
  }
  let result = derived.map(file => {
    stopped ||= options.shouldCancel?.() === true;
    const refs = added.get(fileKey(file));
    const written = [...(registrations.get(fileKey(file))?.values() ?? [])];
    if (stopped) {
      if (!refs?.length && !written.length) return file;
      const retained = new Map((file.callbackRegistrations ?? []).map(ref => [ref.id, ref]));
      for (const ref of written) retained.set(ref.id, ref);
      return reviseAnalysis(file, { ...(refs?.length ? { references: withRegistrations(file, refs) } : {}),
        callbackRegistrations: retained.size ? [...retained.values()] : undefined });
    }
    const same = JSON.stringify(written) === JSON.stringify(file.callbackRegistrations ?? []);
    if (!refs?.length && same) return file;
    const signature = JSON.stringify([refs, written]), previous = projectionCache.get(file);
    if (!stopped && previous?.signature === signature) return previous.result;
    const result = reviseAnalysis(file, { ...(refs?.length ? { references: withRegistrations(file, refs) } : {}),
      callbackRegistrations: same ? file.callbackRegistrations : written.length ? written : undefined });
    if (!stopped) projectionCache.set(file, { signature, result });
    return result;
  });
  stopped ||= options.shouldCancel?.() === true;
  if (stopped && !result.some(file => file.callbackDiagnostics?.some(detail => detail.kind === 'cancelled')) && result.length) {
    const target = result.find(file => fileKey(file) === (symbol && locationKey(symbol.location))) ?? result[0];
    const message = 'Callback registration analysis cancelled; targets may be incomplete. Resume local analysis to retry.';
    result = appendCallbackDiagnostic(result, target, {
      kind:'cancelled', stage:'registrations', message, symbol:symbol?.name, location:symbol?.location,
      elapsedMs: Math.max(0, Math.round(now() - started)), scopeElapsedMs: symbol ? Math.max(0, Math.round(now() - scopeStarted)) : 0,
      evaluations: operations, scopeEvaluations: symbol ? operations - scopeOperations : 0
    });
  }
  symbol = undefined; progress(true, stopped ? 'cancelled' : 'completed');
  return result;
}
