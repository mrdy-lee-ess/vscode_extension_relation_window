import { cIdentifierNames } from './c-tokens';
import { includeSuffix } from './include-path';
import { FileAnalysis } from './model';
import { hasSharedCallbackLimit } from './callback-graph';

// Store names rather than symbol objects or locations. Unresolved names are
// needed too: a newly added provider can change an already published call.
export interface SnapshotDependencies {
  types: string[]; names: string[]; uses: string[]; values: string[]; declarations: string[]; fields: string[];
  externs: string[]; runtime: boolean; pendingSignatures: boolean;
  includes: string[]; paste: string[]; macroNames: string[]; opaque: boolean;
  sharedCallbackLimit?: true;
}

export function snapshotDependencies(raw: FileAnalysis, derived?: FileAnalysis): SnapshotDependencies {
  const names = new Set<string>(), uses = new Set<string>(), values = new Set<string>(), declarations = new Set<string>(), fields = new Set<string>();
  const types = new Set<string>(), local = new Set<string>(), macroNames = new Set<string>(), paste = new Set<string>();
  const externs = new Set<string>();
  let runtime = false;
  for (const file of derived && derived !== raw ? [raw, derived] : [raw]) {
    for (const s of file.symbols) {
      if (s.type?.name) names.add(s.type.name);
      if (s.storage === 'local' || s.memberOf) { local.add(s.id); continue; }
      if (s.kind === 'macro') continue;
      if (s.kind === 'type') { types.add(s.name); continue; }
      if (!s.definition) {
        declarations.add(s.name);
        if (s.kind === 'variable') externs.add(s.name);
      } else {
        runtime = true;
        if (s.storage !== 'static' || !/\.c$/i.test(raw.uri)) values.add(s.name);
      }
      names.add(s.name);
    }
    for (const refs of [file.references, file.callbackRegistrations, file.functionArguments]) {
      for (const ref of refs ?? []) {
        if (ref.kind === 'declaration' || ref.targetId && local.has(ref.targetId)) continue;
        names.add(ref.name);
        if (ref.member) fields.add(ref.member.name);
        else uses.add(ref.name);
        if (ref.argument) names.add(ref.argument.callee);
      }
    }
  }
  for (const d of raw.preprocessor ?? []) {
    if (d.kind !== 'define') continue;
    const parameters = new Set(d.macro.parameters);
    if (d.macro.body.includes('##')) paste.add(d.macro.name);
    for (const name of cIdentifierNames(d.macro.body)) if (!parameters.has(name)) macroNames.add(name);
  }
  return { types: [...types], names: [...names], uses: [...uses], values: [...values], declarations: [...declarations], fields: [...fields],
    externs: [...externs], runtime, pendingSignatures: !!raw.pendingSignatures,
    includes: raw.includes.slice(), paste: [...paste], macroNames: [...macroNames],
    opaque: !!raw.context,
    ...(derived && hasSharedCallbackLimit(derived) && { sharedCallbackLimit: true }) };
}

export function affectedSources(saved: ReadonlyMap<string, SnapshotDependencies>,
  edits: ReadonlyMap<string, SnapshotDependencies | undefined>): Set<string> {
  const selected = new Set(edits.keys());
  if (!selected.size) return selected;
  const files = new Map<string, SnapshotDependencies[]>();
  for (const [uri, old] of saved) files.set(uri, [old]);
  for (const [uri, edit] of edits) if (edit) files.set(uri, [...files.get(uri) ?? [], edit]);
  const all = () => new Set([...files.keys(), ...selected]);
  const values = new Map<string, Set<string>>(), fields = new Map<string, Set<string>>();
  const types = new Map<string, Set<string>>(), pastes = new Set<string>();
  const declarations = new Map<string, Set<string>>(), byName = new Map<string, Set<string>>();
  const includedBy = new Map<string, Set<string>>(), runtime = new Set<string>();
  function add(index: Map<string, Set<string>>, key: string, uri: string) {
    let rows = index.get(key);
    if (!rows) index.set(key, rows = new Set());
    rows.add(uri);
  }
  // Use both snapshots so renames, removals and new resolutions invalidate
  // both the previous consumers and the new ones.
  for (const [uri, snapshots] of files) {
    add(byName, uri.split('/').pop()!, uri);
    for (const f of snapshots) {
      // An unrelated component can free candidate space for this one.
      // The warning lives on only one file, including after a deletion.
      if (f.opaque || f.sharedCallbackLimit) return all();
      if (f.runtime) runtime.add(uri);
      // In the absence of a definition, extern declarations still identify
      // shared storage. Join its users without joining all includers.
      for (const name of f.externs) if (!values.has(name)) values.set(name, new Set());
      for (const name of f.types) add(types, name, uri);
      for (const name of f.paste) pastes.add(name);
      for (const name of f.values) add(values, name, uri);
      for (const name of f.fields) add(fields, name, uri);
      for (const name of f.declarations) add(declarations, name, uri);
    }
  }
  const context = new Map<string, Set<string>>(), consumers = new Map<string, Set<string>>();
  function depend(uri: string, provider: string) {
    if (uri === provider) return;
    add(context, uri, provider); add(consumers, provider, uri);
  }
  function includeFile(uri: string, provider: string) {
    depend(uri, provider);
    add(includedBy, provider, uri);
  }
  let pasteUsed = false;
  for (const [uri, snapshots] of files) for (const f of snapshots) {
    for (const name of [...f.names, ...f.macroNames]) {
      for (const provider of types.get(name) ?? []) depend(uri, provider);
    }
    for (const name of [...f.uses, ...f.values, ...f.macroNames]) {
      for (const provider of declarations.get(name) ?? []) depend(uri, provider);
    }
    for (const name of f.macroNames) {
      for (const provider of values.get(name) ?? []) depend(uri, provider);
    }
    pasteUsed ||= f.uses.some(name => pastes.has(name)) || f.macroNames.some(name => pastes.has(name));
    for (const include of f.includes) {
      // Include the relative and all possible suffix matches. Adding a
      // closer quoted match can displace a previously selected system file.
      const relative = new URL(include, uri).href;
      if (files.has(relative)) includeFile(uri, relative);
      const suffix = includeSuffix(include);
      for (const candidate of byName.get(encodeURIComponent(suffix.split('/').pop()!)) ?? [])
        if (decodeURIComponent(candidate).endsWith('/' + suffix)) includeFile(uri, candidate);
    }
  }
  // Only now turn the provider index into the bidirectional runtime graph.
  for (const [uri, snapshots] of files) for (const f of snapshots) {
    for (const name of f.uses) values.get(name)?.add(uri);
    // Macro-generated writes can exist only in expanded flow programs.
    // Restored navigation references alone cannot identify their callers.
    for (const name of f.macroNames) {
      const storage = values.get(name), members = fields.get(name);
      if (!storage && !members) continue;
      storage?.add(uri); members?.add(uri);
      runtime.add(uri);
    }
  }
  // Code in a shared header can bind a different file-static target in
  // each translation unit, including through nested wrapper headers.
  for (const child of runtime) for (const parent of includedBy.get(child) ?? []) {
    add(context, child, parent);
    runtime.add(parent);
  }
  // A pasted identifier can be absent from both the source and the saved
  // references. A newly introduced provider may satisfy such a missing use.
  if (pasteUsed) for (const [uri, edit] of edits) {
    const old = saved.get(uri);
    if (!edit || !old || edit.values.length !== old.values.length || edit.declarations.length !== old.declarations.length ||
        edit.values.some((name, i) => name !== old.values[i]) || edit.declarations.some((name, i) => name !== old.declarations[i])) return all();
  }
  // A previously pasted write such as sl##ot = fn may have no published
  // reference to slot. A new reader still needs the original writer.
  const shared = pasteUsed ? new Set([...values.keys(), ...fields.keys()]) : undefined;
  // A changed header invalidates its users. Supplying an unchanged header
  // as context for an edited source must not invalidate its other users.
  for (const uri of selected) for (const user of consumers.get(uri) ?? []) selected.add(user);
  for (const uri of selected) {
    for (const provider of context.get(uri) ?? []) selected.add(provider);
    for (const f of files.get(uri) ?? []) {
      // A signature macro can create a provider only after expansion.
      if (f.pendingSignatures) return all();
      if (shared && (f.fields.length || [...f.uses, ...f.macroNames].some(name => shared.has(name)))) return all();
      if (f.uses.some(name => pastes.has(name)) || f.macroNames.some(name => pastes.has(name))) return all();
      for (const name of [...f.values, ...f.uses, ...f.macroNames]) {
        for (const user of values.get(name) ?? []) selected.add(user);
        values.delete(name);
      }
      for (const name of [...f.fields, ...f.macroNames]) {
        for (const user of fields.get(name) ?? []) selected.add(user);
        fields.delete(name);
      }
    }
  }
  return selected;
}
