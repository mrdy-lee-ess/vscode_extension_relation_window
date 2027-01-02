import { localDispatch } from './local-dispatch';
import { registrationField } from './registration-storage';
import { includeSuffix } from './include-path';
import { FileAnalysis, FlowExpression, ReferenceRecord, fileKey, locationKey, orderedCallbackLimit } from './model';
import { RelationIndex } from './relations';
import { cIdentifierNames, identifier, tokenizeC } from './c-tokens';
import { callbackQueueLimit, hasSharedCallbackLimit } from './callback-graph';
import { callbackSampleLimit, trimCallbackDiagnostics } from './callback-diagnostics';

interface MacroUse { name: string; uses: string[]; paste: boolean }
interface Facts { uses: Set<string>; macros?: MacroUse[]; runtime: boolean; hasFlow: boolean; flowNames: { name: string; location: ReferenceRecord['location'] }[]; globalFallback: Set<string>; fields: Set<string> }
interface Group { inputs: FileAnalysis[]; members: FileAnalysis[] }
interface Component extends Group { results: FileAnalysis[]; analyzeCallbacks: boolean; complete: boolean }

// A component is deliberately conservative: unbound names, compatible struct
// members and macro bodies matter as well as currently resolved call edges.
export class IncrementalAnalysis {
  private facts = new WeakMap<FileAnalysis, Facts>();
  private cached = new Map<string, Component>();
  private cold?: { files: FileAnalysis[]; dependencies?: FileAnalysis[]; results: FileAnalysis[]; callbacks: boolean };
  constructor(private checkpoint?: () => void) {}

  derive(files: FileAnalysis[], derive: (files: FileAnalysis[], preservePropagationLimit?: boolean) => FileAnalysis[], mode: boolean | 'basic' = true, dependencyFiles = files): FileAnalysis[] {
    const cold = this.cold;
    const analyzeCallbacks = mode === true, boundBasic = mode === 'basic';
    if (cold && cold.callbacks === analyzeCallbacks) {
      // The allowance is spent in project order. Even an independent edit
      // can free targets for a later file that carries no warning of its own.
      const sharedLimit = analyzeCallbacks && cold.results.some(hasSharedCallbackLimit);
      const sameInputs = cold.files.length === files.length && files.every((file, i) => file === cold.files[i]);
      // A validated disk snapshot has no prepared macro identities yet.
      if (sameInputs && sharedLimit && !cold.dependencies)
        cold.dependencies = dependencyFiles === files ? cold.files : dependencyFiles.slice();
      const previous = cold.dependencies ?? cold.results;
      if (sameInputs && (cold.files === previous) === (files === dependencyFiles) &&
          files.every((_, i) => dependencyFiles[i] === previous[i]) && !this.limited(cold.results)) return cold.results.slice();
      if (!sameInputs && (analyzeCallbacks || boundBasic) && !sharedLimit && !this.limited(cold.results, true) &&
          cold.dependencies && cold.dependencies !== cold.files &&
          dependencyFiles !== files && files.length === cold.files.length &&
          files.every((file, i) => (boundBasic || file.context) && fileKey(file) === fileKey(cold.files[i]))) {
        const updated = localDispatch(previous, dependencyFiles, cold.results, files, derive);
        if (updated) {
          this.cached.clear();
          this.cold = { files: files.slice(), dependencies: dependencyFiles.slice(), results: updated, callbacks: analyzeCallbacks };
          return updated.slice();
        }
      }
      if (sharedLimit) this.cached.clear();
      else if (!this.cached.size) this.seedComponents(cold.files, cold.results, previous, cold.callbacks);
    }
    this.cold = undefined;
    const remember = (results: FileAnalysis[]) => {
      this.clear();
      const inputs = files.slice();
      this.cold = { files: inputs, dependencies: dependencyFiles === files ? inputs : dependencyFiles.slice(), results, callbacks: analyzeCallbacks };
      return results.slice();
    };
    const deriveAll = () => {
      const fresh = new Map(derive(files.slice()).map(file => [fileKey(file), file]));
      return remember(files.map(file => fresh.get(fileKey(file))!));
    };
    // Only an incremental edit needs to partition the previous snapshot.
    if (!this.cached.size && files.length) return deriveAll();
    const groups = this.components(files, dependencyFiles, analyzeCallbacks), next = new Map<string, Component>();
    const unchanged = (key: string, group: Group) => {
      const previous = this.cached.get(key);
      return previous?.analyzeCallbacks === analyzeCallbacks && previous.inputs.length === group.inputs.length && group.inputs.every((file, n) => previous.inputs[n] === file);
    };
    const changed = groups.size !== this.cached.size || [...groups].some(([key, group]) => !unchanged(key, group));
    const results = new Map<string, FileAnalysis>(), dirty = new Set<FileAnalysis>();
    for (const [key, group] of groups) {
      const previous = this.cached.get(key);
      if (unchanged(key, group) && (previous!.complete || changed)) {
        next.set(key, previous!);
        previous!.results.forEach(file => results.set(fileKey(file), file));
      } else group.inputs.forEach(file => dirty.add(file));
    }
    // Keep dirty components in one batch so project work/convergence limits
    // are not multiplied by the number of components.
    if (dirty.size || !files.length) {
      const fresh = derive(files.filter(file => dirty.has(file)));
      const analyzed = new Map(fresh.map(file => [fileKey(file), file]));
      // Keep the current batch's stop reason. Reused components share its
      // remaining diagnostic slots, including when the snapshot is cached.
      let remaining = callbackSampleLimit - fresh.reduce((total, file) => total + (file.callbackDiagnostics?.length ?? 0), 0);
      if (remaining < callbackSampleLimit) for (const component of next.values()) {
        for (const [n, file] of component.results.entries()) {
          if (!file.callbackDiagnostics?.length) continue;
          const retained = trimCallbackDiagnostics(file, remaining);
          remaining -= retained.callbackDiagnostics?.length ?? 0;
          component.results[n] = retained;
          results.set(fileKey(file), retained);
        }
      }
      for (const [key, group] of groups) if (!next.has(key)) {
        const output = group.members.map(file => analyzed.get(fileKey(file))!);
        output.forEach(file => results.set(fileKey(file), file));
        next.set(key, { ...group, results: output, analyzeCallbacks, complete: !this.limited(group.inputs.map(file => analyzed.get(fileKey(file))!)) });
      }
      if (analyzeCallbacks && fresh.some(hasSharedCallbackLimit)) {
        const merged = files.map(file => results.get(fileKey(file))!);
        // The warning may belong to a context file whose previous output
        // was reused. Never publish a truncated snapshot without its marker.
        return merged.some(hasSharedCallbackLimit) ? remember(merged) : deriveAll();
      }
    }
    this.cached = next;
    const output = files.map(file => results.get(fileKey(file))!);
    // A wider edit can still be followed by a function-local edit. Keep
    // references to the last prepared inputs alongside the partition.
    if (boundBasic || analyzeCallbacks && files[0]?.context && dependencyFiles !== files)
      this.cold = { files: files.slice(), dependencies: dependencyFiles.slice(), results: output.slice(), callbacks: analyzeCallbacks };
    return output;
  }

  // Only call after the disk cache has validated the complete source/settings
  // snapshot. Raw IR identities become the inputs for the first subsequent edit.
  seed(rawFiles: FileAnalysis[], derivedFiles: FileAnalysis[], analyzeCallbacks = true): void {
    this.clear();
    if (rawFiles.length !== derivedFiles.length || rawFiles.some((file, n) => fileKey(file) !== fileKey(derivedFiles[n]))) return;
    this.cold = { files: rawFiles.slice(), results: derivedFiles.slice(), callbacks: analyzeCallbacks };
  }

  private seedComponents(rawFiles: FileAnalysis[], derivedFiles: FileAnalysis[], dependencies: FileAnalysis[], analyzeCallbacks: boolean) {
    const results = new Map(derivedFiles.map(file => [fileKey(file), file]));
    for (const [key, group] of this.components(rawFiles, dependencies, analyzeCallbacks)) {
      this.cached.set(key, { ...group, results: group.members.map(file => results.get(fileKey(file))!), analyzeCallbacks,
        complete: !this.limited(group.inputs.map(file => results.get(fileKey(file))!)) });
    }
  }

  clear(): void { this.cold = undefined; this.cached.clear(); this.facts = new WeakMap(); }

  private limited(files: FileAnalysis[], projectOnly = false): boolean {
    // Only the proven local dispatch path can retain unrelated function and queue warnings.
    // An exhausted project allowance can change results even outside the edited component.
    const relevant = (message: string) => !projectOnly || !(orderedCallbackLimit(message) ||
      message.startsWith(callbackQueueLimit) && /^ \((path|evidence|depth), project=0,/.test(message.slice(callbackQueueLimit.length)));
    return files.some(file => file.callbackDiagnostics?.some(diagnostic =>
      ['memory', 'time', 'cancelled'].includes(diagnostic.kind) || diagnostic.kind === 'work' && relevant(diagnostic.message)) ||
      file.issues.some(issue => /memory budget|analysis (?:time )?budget|work limit|analysis cancelled/i.test(issue) && relevant(issue)));
  }

  private dependencies(file: FileAnalysis, references: ReferenceRecord[]): Facts {
    const cached = this.facts.get(file); if (cached) return cached;
    const uses = cIdentifierNames(file.context?.prepared.maskedText ?? file.text);
    const known = new Set<string>(), flowNames: Facts['flowNames'] = [];
    const fields = new Set(file.symbols.filter(symbol => symbol.memberOf).map(symbol => symbol.name));
    for (const ref of references) {
      uses.add(ref.name);
      if (ref.kind === 'declaration') continue;
      known.add(`${ref.name}:${ref.location.start}`);
      if (ref.member) fields.add(ref.member.name);
    }
    const programs = file.programs, initializers = file.initializers;
    const pending: unknown[] = [programs, initializers, registrationField(file, 'registrationPrograms'), registrationField(file, 'registrationInitializers'), file.argumentPrograms], seen = new Set<object>(), globalFallback = new Set<string>();
    while (pending.length) {
      const value = pending.pop(); if (!value || typeof value !== 'object' || seen.has(value)) continue;
      seen.add(value);
      const expression = value as FlowExpression;
      if (expression.kind === 'member') fields.add(expression.field);
      if (expression.kind === 'initializer') for (const entry of expression.entries) for (const part of entry.path) if (typeof part === 'string') fields.add(part);
      if (expression.kind === 'name' && (!expression.localId || expression.globalFallback)) {
        uses.add(expression.name);
        if (expression.globalFallback) globalFallback.add(expression.name);
        const key = `${expression.name}:${expression.location.start}`;
        if (!known.has(key)) { known.add(key); flowNames.push({ name: expression.name, location: expression.location }); }
      }
      for (const [key, child] of Object.entries(value)) if (key !== 'location' && child && typeof child === 'object') pending.push(child);
    }
    const runtime = !!file.functions?.length || !!programs?.length || !!initializers?.length ||
      file.symbols.some(symbol => symbol.definition && (symbol.kind === 'function' ||
        symbol.kind === 'variable' && symbol.storage !== 'local' && !symbol.memberOf));
    const facts = { uses, runtime, hasFlow: !!programs || !!initializers, flowNames, globalFallback, fields };
    this.facts.set(file, facts); return facts;
  }

  private components(files: FileAnalysis[], dependencyFiles: FileAnalysis[], analyzeCallbacks: boolean): Map<string, Group> {
    const facts: Facts[] = [];
    const parents = files.map((_, i) => i);
    const root = (i: number): number => {
      while (parents[i] !== i) { parents[i] = parents[parents[i]]; i = parents[i]; }
      return i;
    };
    const join = (a: number, b: number) => { parents[root(a)] = root(b); };
    const context = files.map(() => new Set<number>()), contextual = new Map<string, number[]>(), values = new Map<string, number[]>();
    const uris = new Map<string, number>(), names = new Map<string, number[]>(), index = new RelationIndex('bindings');
    dependencyFiles.forEach(file => { this.checkpoint?.(); index.update(file); });
    files.forEach((file, i) => {
      uris.set(fileKey(file), i);
      const name = file.uri.split('/').pop()!, matches = names.get(name) ?? [];
      matches.push(i); names.set(name, matches);
      for (const symbol of dependencyFiles[i].symbols) {
        if (symbol.storage === 'local' || symbol.memberOf) continue;
        const providers = symbol.kind === 'type' || symbol.kind === 'macro' ? contextual : values;
        const owners = providers.get(symbol.name) ?? []; owners.push(i); providers.set(symbol.name, owners);
      }
    });
    const fieldOwners = new Map<string, number[]>(), unknownFields = new Set<string>();
    const uncertain = new Set<number>();
    dependencyFiles.forEach((file, i) => {
      this.checkpoint?.();
      const references = file.references, fact = this.dependencies(file, references);
      facts.push(fact);
      if (fact.runtime) for (const name of fact.fields) { const owners = fieldOwners.get(name) ?? []; owners.push(i); fieldOwners.set(name, owners); }
      for (const name of fact.uses) {
        const owners = contextual.get(name) ?? [];
        const headers = owners.filter(owner => /\.h$/i.test(files[owner].uri));
        const visible = file.context ? owners.filter(owner => file.context!.unitId === files[owner].context?.unitId)
          : owners.includes(i) ? [i] : headers.length ? headers : owners;
        for (const owner of visible) context[i].add(owner);
      }
      const bind = (ref: ReferenceRecord) => {
        const targets = index.resolveReference(ref);
        for (const symbol of targets) {
          const owner = uris.get(locationKey(symbol.location)); if (owner === undefined || symbol.storage === 'local') continue;
          if (fact.runtime && !symbol.memberOf && (symbol.kind === 'variable' || symbol.kind === 'function' && symbol.definition)) join(i, owner);
          else context[i].add(owner);
        }
        if (fact.runtime && ref.member) {
          // Unknown aggregate declarations still share sparse field effects.
          if (!targets.some(symbol => symbol.memberOf)) unknownFields.add(ref.member.name);
        }
      };
      for (const ref of references) if (ref.kind !== 'declaration') bind(ref);
      for (const { name, location } of fact.flowNames) bind({ id: '', name, location, kind: 'reference', conditions: [] });
      if (fact.runtime) for (const name of fact.globalFallback) for (const owner of values.get(name) ?? []) join(i, owner);
      // Disk snapshots omit flow programs. A macro assignment can be
      // absent from all navigation references even after a successful pass.
      if (analyzeCallbacks && fact.runtime && (dependencyFiles === files || !fact.hasFlow ||
          file.issues.some(issue => /^Macro.*(limit|cancelled|unavailable|opaque|budget)/i.test(issue)))) {
        uncertain.add(i);
      }
      if (file.context) { for (const include of file.context.prepared.resolvedIncludes) { const target = include.key ? uris.get(include.key) : undefined; if (target !== undefined) context[i].add(target); } return; }
      for (const include of file.includes) {
        const relative = uris.get(new URL(include, file.uri).href);
        if (!file.systemIncludes?.includes(include) && relative !== undefined) { context[i].add(relative); continue; }
        const suffix = includeSuffix(include);
        for (const candidate of names.get(encodeURIComponent(suffix.split('/').pop()!)) ?? []) {
          if (decodeURIComponent(files[candidate].uri).endsWith('/' + suffix)) context[i].add(candidate);
        }
      }
    });
    for (const name of unknownFields) { const owners = fieldOwners.get(name)!; owners.forEach(owner => join(owners[0], owner)); }
    // Prepared expansions already expose generated names in references and
    // flow. Only an unexpanded consumer can hide a dependency behind ##.
    // Follow wrappers across headers, including aliases and cycles.
    if (analyzeCallbacks && (dependencyFiles === files || uncertain.size)) {
      const definitions = new Map<string, MacroUse[]>();
      dependencyFiles.forEach((file, i) => {
        this.checkpoint?.();
        const macros = facts[i].macros ??= macroUses(file);
        for (const macro of macros) {
          if (dependencyFiles === files) for (const name of macro.uses) for (const owner of values.get(name) ?? []) context[i].add(owner);
          const entries = definitions.get(macro.name) ?? [];
          entries.push(macro); definitions.set(macro.name, entries);
        }
      });
      follow: for (const i of uncertain) {
        this.checkpoint?.();
        const pending = new Set(facts[i].uses);
        for (const name of pending) for (const macro of definitions.get(name) ?? []) {
          if (macro.paste) {
            files.forEach((_, i) => join(0, i));
            break follow;
          }
          for (const use of macro.uses) {
            pending.add(use);
            // Reconstruct possible writes missing from a restored snapshot.
            // Later deletion of the invocation must also invalidate readers.
            if (!facts[i].hasFlow) {
              for (const owner of values.get(use) ?? []) join(i, owner);
              for (const owner of fieldOwners.get(use) ?? []) join(i, owner);
            }
          }
        }
      }
    }
    const groups = new Map<number, number[]>();
    files.forEach((_, i) => { const key = root(i), group = groups.get(key) ?? []; group.push(i); groups.set(key, group); });
    return new Map([...groups.values()].map(members => {
      this.checkpoint?.();
      const needed = new Set(members), pending = [...members];
      for (let n = 0; n < pending.length; n++) for (const dependency of context[pending[n]]) if (!needed.has(dependency)) { needed.add(dependency); pending.push(dependency); }
      const output = members.map(i => files[i]);
      return [JSON.stringify(output.map(fileKey)), { members: output, inputs: files.filter((_, i) => needed.has(i)) }];
    }));
  }
}

function macroUses(file: FileAnalysis): MacroUse[] {
  const result: MacroUse[] = [];
  for (const event of file.preprocessor ?? []) {
    if (event.kind !== 'define') continue;
    const macro = event.macro, body = tokenizeC(macro.body, () => macro.location);
    const uses: string[] = [];
    let paste = false;
    for (const { text } of body) {
      if (text === '##') paste = true;
      else if (identifier.test(text) && text !== macro.variadic && !macro.parameters?.includes(text)) uses.push(text);
    }
    // A literal register constant cannot refer to a provider or another macro.
    if (paste || uses.length) result.push({ name: macro.name, uses, paste });
  }
  return result;
}
