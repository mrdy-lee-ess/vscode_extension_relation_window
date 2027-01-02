import { onlyScalarEffects } from './private-function-edit';
import { FileAnalysis, FlowProgram, ReferenceRecord, fileKey } from './model';
import { reviseAnalysis } from './worker-references';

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

function changedOwners(before: FileAnalysis, after: FileAnalysis): Set<string> | undefined {
  const owners = new Set<string>();
  if (!before.context || !after.context || fileKey(before) !== fileKey(after) ||
      before.context.configurationFingerprint !== after.context.configurationFingerprint ||
      before.text.length !== after.text.length || !same(before.symbols, after.symbols) ||
      !same(before.issues, after.issues) || !same(before.analysisPolicy, after.analysisPolicy) ||
      !same(before.enumValues, after.enumValues) || !same(before.statementConditions, after.statementConditions) ||
      !same(before.initializers, after.initializers) || !same(before.inactive, after.inactive) ||
      !same(before.context.prepared.resolvedIncludes, after.context.prepared.resolvedIncludes)) return;
  const left = before.programs ?? [], right = after.programs ?? [];
  if (left.length !== right.length) return;
  const leaves = new Set<string>(), symbols = new Map(before.symbols.map(s => [s.id, s]));
  for (const [i, program] of left.entries()) {
    if (program.id !== right[i].id) return;
    if (!same(program, right[i])) owners.add(program.id);
    else if (!program.params.length && !program.incomplete?.length && !program.locals.some(local => local.persistent) && onlyScalarEffects(program.body)) {
      const symbol = symbols.get(program.id);
      if (symbol?.storage === 'static' && symbol.signature?.result === 'void') leaves.add(symbol.name);
    }
  }
  for (const program of [...left, ...right]) if (owners.has(program.id) && !closed(program, leaves)) return;
  const outside = (ref: ReferenceRecord) => !ref.functionId || !owners.has(ref.functionId);
  if (!same(before.references.filter(outside), after.references.filter(outside))) return;
  return owners;
}

// Reuse the complete project facts outside proven local owners. Isolated
// analysis alone cannot reproduce arguments or targets supplied by other TUs.
export function localDispatch(previous: FileAnalysis[], expanded: FileAnalysis[], results: FileAnalysis[],
  files: FileAnalysis[], derive: (subset: FileAnalysis[]) => FileAnalysis[]): FileAnalysis[] | undefined {
  if (previous.length !== expanded.length) return;
  const updates = new Map<number, Set<string>>();
  for (const [i, file] of expanded.entries()) {
    if (previous[i] === file) continue;
    const owners = changedOwners(previous[i], file);
    if (!owners) return;
    updates.set(i, owners);
  }
  if (![...updates.values()].some(owners => owners.size)) return;
  const fresh = derive([...updates.keys()].map(i => files[i]));
  const output = results.slice();
  let n = 0;
  for (const [i, owners] of updates) {
    const old = results[i], next = fresh[n++];
    if (fileKey(next) !== fileKey(old)) return;
    const affected = new Set(old.symbols.filter(symbol => owners.has(symbol.id)).map(symbol => symbol.name));
    // Project-wide diagnostics stay with the original snapshot. Never accept
    // incomplete new work or obscure a warning attached to an edited owner.
    for (const file of [old, next]) {
      if (file.callbackDiagnostics?.some(d => !d.symbol || affected.has(d.symbol) ||
          ['memory', 'cancelled', 'time'].includes(d.kind))) return;
      if (file.issues.some(issue => /memory budget|cancelled|shared storage/i.test(issue))) return;
    }
    const inside = (r: ReferenceRecord) => owners.has(r.functionId ?? r.ownerId ?? '');
    const merge = (oldRefs: ReferenceRecord[], newRefs: ReferenceRecord[]) => {
      const kept = oldRefs.filter(r => !inside(r));
      const changed = newRefs.filter(inside);
      if (same(kept, newRefs.filter(r => !inside(r)))) return newRefs;
      if (changed.length === oldRefs.length - kept.length) {
        let offset = 0;
        return oldRefs.map(ref => inside(ref) ? changed[offset++] : ref);
      }
      return kept.concat(changed);
    };
    const patch: Partial<FileAnalysis> = { references: merge(old.references, next.references), issues: old.issues };
    if (old.callbackDiagnostics || next.callbackDiagnostics) patch.callbackDiagnostics = old.callbackDiagnostics;
    for (const key of ['callbackRegistrations', 'functionArguments'] as const) {
      if (old[key] || next[key]) patch[key] = merge(old[key] ?? [], next[key] ?? []);
    }
    output[i] = reviseAnalysis(next, patch);
  }
  return output;
}
