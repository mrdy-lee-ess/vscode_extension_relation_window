import { registrationField } from './registration-storage';
import { sourceRelocation } from './source-relocation';
import { builtinTypeKeyword } from './c-tokens';
import { onlyScalarEffects } from './private-function-edit';
import { FileAnalysis, FlowProgram, ReferenceRecord, callbackPropagationLimit, fileKey } from './model';
import { reviseAnalysis } from './worker-references';

// Index immutable results on the first relocation. A new snapshot must establish its own keys.
const relocationKeys = new WeakMap<FileAnalysis, ReadonlySet<string>>();

// Worker pages omit optional properties whose value is undefined.
const same = (a: unknown, b: unknown) => a === b || JSON.stringify(a) === JSON.stringify(b);

// A no-argument dispatch through an automatic local can change its callee
// without exporting any pointer state. Reject escaping values, static locals,
// arguments, shared stores and calls to functions with other effects.
function closed(program: FlowProgram, leaves: Set<string>) {
  if (program.incomplete?.length || program.params.length || program.locals.some(local => local.persistent)) return false;
  const bound = new Set<string>();
  return program.body.every(statement => {
    if (statement.kind !== 'expression') return false;
    const value = statement.value;
    if (value?.kind === 'assign' && value.operator === '=' && value.left.kind === 'name' && value.left.localId &&
        value.right.kind === 'name' && !value.right.localId && !value.right.alternatives?.length &&
        !value.right.globalFallback && leaves.has(value.right.name)) {
      bound.add(value.left.localId);
      return true;
    }
    return value?.kind === 'call' && !value.args.length && value.callee.kind === 'name' &&
      !value.callee.globalFallback && !value.callee.alternatives?.length &&
      (value.callee.localId ? bound.has(value.callee.localId) : leaves.has(value.callee.name));
  });
}

function changedOwners(before: FileAnalysis, after: FileAnalysis, move: <T>(value: T) => T): Set<string> | undefined {
  const owners = new Set<string>();
  if (!!before.context !== !!after.context || fileKey(before) !== fileKey(after) ||
      before.context?.configurationFingerprint !== after.context?.configurationFingerprint ||
      !same(before.includes, after.includes) || !same(before.systemIncludes, after.systemIncludes) ||
      !same(move(before.symbols), after.symbols) ||
      !same(move(before.issues), after.issues) || !same(before.analysisPolicy, after.analysisPolicy) ||
      !same(move(before.enumValues), after.enumValues) || !same(move(before.argumentPrograms), after.argumentPrograms) ||
      !same(move(before.initializers), after.initializers) || !same(move(before.inactive), after.inactive) ||
      !same(move(before.context?.prepared.resolvedIncludes), after.context?.prepared.resolvedIncludes)) return;
  for (const field of ['statementConditions', 'registrationPrograms', 'registrationInitializers'] as const)
    if (!same(move(registrationField(before, field)), registrationField(after, field))) return;
  const left = move(before.programs ?? []), right = after.programs ?? [];
  if (left.length !== right.length) return;
  const leaves = new Set<string>(), symbols = new Map(after.symbols.map(s => [s.id, s]));
  for (const [i, program] of left.entries()) {
    if (program.id !== right[i].id) return;
    if (!same(program, right[i])) owners.add(program.id);
    else if (!program.params.length && !program.incomplete?.length && program.locals.every(local =>
      !local.persistent || local.type && !local.type.layers.length && builtinTypeKeyword.test(local.type.name)) && onlyScalarEffects(program.body)) {
      const symbol = symbols.get(program.id);
      if (symbol?.storage === 'static' && symbol.signature?.result === 'void') leaves.add(symbol.name);
    }
  }
  for (const program of [...left, ...right]) if (owners.has(program.id) && !closed(program, leaves)) return;
  const outside = (ref: ReferenceRecord) => !ref.functionId || !owners.has(ref.functionId);
  if (!same(move(before.references).filter(outside), after.references.filter(outside))) return;
  return owners;
}

// Reuse the complete project facts outside proven local owners. Isolated
// analysis alone cannot reproduce arguments or targets supplied by other TUs.
export function localDispatch(previous: FileAnalysis[], expanded: FileAnalysis[], results: FileAnalysis[],
  files: FileAnalysis[], derive: (subset: FileAnalysis[], preservePropagationLimit?: boolean) => FileAnalysis[]): FileAnalysis[] | undefined {
  if (previous.length !== expanded.length) return;
  const relocation = sourceRelocation(previous, expanded);
  if (!relocation) return;
  const updates = new Map<number, Set<string>>(), output = results.slice();
  for (const [i, file] of expanded.entries()) {
    if (previous[i] === file) continue;
    const owners = changedOwners(previous[i], file, relocation.forFile(file));
    if (!owners) return;
    if (!owners.size && previous[i].text === file.text) {
      const before = previous[i];
      if (before.context === file.context) continue;
      // Rebuilding an include tree creates new contexts even for unaffected
      // callers. Keep the verified flow, but publish the new macro environment.
      if (file.context && before.projectScoped === file.projectScoped &&
          (file.projectScoped || file.references.every(ref => ref.kind === 'declaration')) &&
          before.context?.prepared.maskedText === file.context.prepared.maskedText) {
        output[i] = reviseAnalysis(results[i], { context: file.context });
        continue;
      }
    }
    updates.set(i, owners);
  }
  if (files[0]?.context && !relocation.onlyPositions && ![...updates.values()].some(owners => owners.size)) {
    // An edited macro can share a header with unchanged types and prototypes.
    if (!updates.size || [...updates.keys()].some(i => previous[i].text === expanded[i].text ||
        !expanded[i].preprocessor?.some(event => event.kind === 'define') ||
        expanded[i].functions?.length || expanded[i].initializers?.length)) return;
  }
  // The new parse supplies current declarations and context. The old project
  // evidence is complete, including targets only discoverable in other units.
  const reuse = relocation.onlyPositions && [...updates.values()].every(owners => !owners.size);
  // The warning is attached to one file, but applies to inferred calls in every unit.
  const preservePropagationLimit = !reuse && results.some(file =>
    file.issues.some(issue => issue.startsWith(callbackPropagationLimit)));
  const fresh = reuse ? undefined : derive([...updates.keys()].map(i => files[i]), preservePropagationLimit);
  let n = 0;
  for (const [i, owners] of updates) {
    const old = results[i], next = fresh ? fresh[n++] : expanded[i];
    if (fileKey(next) !== fileKey(old)) return;
    const move = relocation.forFile(next);
    const affected = new Set(next.symbols.filter(symbol => owners.has(symbol.id)).map(symbol => symbol.name));
    // Project-wide diagnostics stay with the original snapshot. Never accept
    // incomplete new work or obscure a warning attached to an edited owner.
    for (const file of [old, next]) {
      if (file.callbackDiagnostics?.some(d => {
        if (file === old && d.kind === 'propagation' && d.message === callbackPropagationLimit) return false;
        return !d.symbol || affected.has(d.symbol) || ['memory', 'cancelled', 'time'].includes(d.kind);
      })) return;
      if (file.issues.some(issue => /memory budget|cancelled|shared storage/i.test(issue))) return;
    }
    if (reuse) {
      const patch: Partial<FileAnalysis> = { references: move(old.references), issues: move(old.issues) };
      if ('projectScoped' in old) patch.projectScoped = old.projectScoped;
      if ('callbackDiagnostics' in old) patch.callbackDiagnostics = move(old.callbackDiagnostics);
      if ('callbackFallback' in old) patch.callbackFallback = old.callbackFallback;
      if ('callbackRegistrations' in old) patch.callbackRegistrations = move(old.callbackRegistrations);
      if ('functionArguments' in old) patch.functionArguments = move(old.functionArguments);
      output[i] = reviseAnalysis(next, patch);
      continue;
    }
    const inside = (r: ReferenceRecord) => owners.has(r.functionId ?? r.ownerId ?? '');
    if (owners.size && [old, next].some(file => file.references.some(r =>
      inside(r) && r.inference?.reasons.some(reason => /work limit|budget|cancelled/i.test(reason))))) return;
    const merge = (oldRefs: ReferenceRecord[], newRefs: ReferenceRecord[]) => {
      oldRefs = move(oldRefs);
      const kept = oldRefs.filter(r => !inside(r));
      const changed = newRefs.filter(inside);
      if (same(kept, newRefs.filter(r => !inside(r)))) return newRefs;
      if (changed.length === oldRefs.length - kept.length) {
        let offset = 0;
        return oldRefs.map(ref => inside(ref) ? changed[offset++] : ref);
      }
      return kept.concat(changed);
    };
    const patch: Partial<FileAnalysis> = { references: merge(old.references, next.references), issues: move(old.issues) };
    if (old.callbackDiagnostics || next.callbackDiagnostics) patch.callbackDiagnostics = move(old.callbackDiagnostics);
    if (old.callbackFallback || next.callbackFallback) patch.callbackFallback = old.callbackFallback;
    for (const key of ['callbackRegistrations', 'functionArguments'] as const) {
      if (old[key] || next[key]) patch[key] = merge(old[key] ?? [], next[key] ?? []);
    }
    output[i] = reviseAnalysis(next, patch);
  }
  if (relocation.moved) for (const [i, file] of output.entries()) {
    if (updates.has(i)) continue;
    const known = relocationKeys.get(file);
    if (known && !relocation.touches(known)) continue;
    const keys = known ? undefined : new Set<string>();
    const move = relocation.forFile(file, keys), patch: Partial<FileAnalysis> = {};
    for (const key of ['references', 'callbackRegistrations', 'functionArguments'] as const) {
      const rows = file[key];
      if (!rows) continue;
      let copy;
      for (let n = 0; n < rows.length; n++) {
        const row = rows[n];
        if (!row.targetId && !row.inference && !row.expansion && !row.macroIds?.length) continue;
        const updated = move(row);
        if (updated !== row) (copy ??= rows.slice())[n] = updated;
      }
      if (copy) patch[key] = copy;
    }
    const issues = move(file.issues);
    if (issues !== file.issues) patch.issues = issues;
    const diagnostics = file.callbackDiagnostics;
    if (diagnostics) {
      const updated = move(diagnostics);
      if (updated !== diagnostics) patch.callbackDiagnostics = updated;
    }
    if (Object.keys(patch).length) output[i] = reviseAnalysis(file, patch);
    else if (keys && keys.size <= 64) relocationKeys.set(file, keys);
  }
  return output;
}
