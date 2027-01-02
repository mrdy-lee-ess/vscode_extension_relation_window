import { AccessFilter, CallbackTargets, CalleeSort, CType, FileAnalysis, GraphData, GraphLinks, GraphNode, ReferenceRecord, RelationGroup, RelationMode, SymbolRecord, fileKey, locationKey, symbolNameRank } from './model';
import { SearchStore, SearchView } from './search-store';
import { MemberResolver } from './member-resolver';
import { includeSuffix } from './include-path';
import { hasNonGuardCondition } from './preprocessor-branches';
import { NavigationPages, Stored, encodeNavigation, isNavigationPacket, navigationUndefs, removalKeys, selectionStart } from './navigation-pages';
import { locationIn, tokenizeC } from './c-tokens';
import { BindingSymbols } from './binding-symbols';
import { registrationInference } from './flow-program-index';
import { hasWorkerSymbolPages } from './worker-references';

const maxPrefixEntries = 4_096;
const maxPagedTypeEntries = 4_096;
type DeclarationLimits = Map<string, { end: number; conditional: boolean }>;

const callsiteKey = (ref: ReferenceRecord) => `${locationKey(ref.location)}:${ref.location.start}:${ref.location.end}`;
const callbackTargetKey = (ref: ReferenceRecord) => `${callsiteKey(ref)}:${ref.targetId}`;

// Keep the first symbol as the navigation anchor and retain every branch.
function groupCallers(groups: RelationGroup[]) {
  const rows = new Map<string, RelationGroup>();
  return groups.filter(group => {
    const symbol = group.symbol;
    if (symbol?.kind !== 'function' || !symbol.definition) return true;
    const key = symbol.name;
    const row = rows.get(key);
    if (!row) { rows.set(key, group); return true; }
    (row.definitionCandidates ??= [row.symbol!]).push(symbol);
    for (const site of group.sites) row.sites.push(site);
    return false;
  });
}

// Derived references have one ID per target, even when they share a source site.
function siteKey(ref: ReferenceRecord) {
  if (ref.argument) return JSON.stringify([callsiteKey(ref), ref.argument.callee, ref.argument.position]);
  if (ref.callKind === 'registered') return 'registered:' + ref.kind + ':' + callsiteKey(ref);
  return ref.callKind === 'inferred' ? ref.flowKey ?? callsiteKey(ref) : ref.id;
}
function uniqueSites(sites: RelationGroup['sites']) {
  const seen = new Map<string, RelationGroup['sites'][number]>();
  return sites.filter(site => {
    const key = siteKey(site), existing = seen.get(key);
    if (!existing) { seen.set(key, site); return true; }
    if (existing.id === site.id) return false;
    existing.targetId = undefined;
    existing.ambiguous = true;
    const a = existing.inference, b = site.inference;
    if (b) existing.inference = a ? { expression:a.expression, incomplete:a.incomplete || b.incomplete,
      reasons:[...new Set([...a.reasons,...b.reasons])],
      evidence:[...new Map([...a.evidence,...b.evidence].map(frame => [JSON.stringify(frame),frame])).values()] } : b;
    return false;
  });
}
function groupCallees(groups: RelationGroup[], acrossParents = false) {
  // One invocation can share only some targets with the next one. Join overlapping
  // sets before emitting rows so a later shared target can connect two earlier sets.
  const parent = groups.map((_,i) => i), first = new Map<string, number>();
  function root(i: number) {
    while (i !== parent[i]) i = parent[i] = parent[parent[i]];
    return i;
  }
  groups.forEach(({ symbol, sites, callKind }, i) => {
    if (symbol?.kind !== 'function') return;
    const prefix = symbol.name + ':' + symbol.definition + ':';
    const alternatives = acrossParents && (!callKind || callKind === 'direct' || callKind === 'expanded');
    for (const site of sites) {
      if (!alternatives && site.candidates.length < 2 && !site.argument && site.callKind !== 'inferred' && site.callKind !== 'registered') continue;
      const key = alternatives ? prefix : prefix + siteKey(site);
      const previous = first.get(key);
      if (previous === undefined) first.set(key, i);
      else {
        const a = root(previous), b = root(i);
        parent[Math.max(a,b)] = Math.min(a,b);
      }
      if (alternatives) break;
    }
  });
  const rows = groups.filter((group,i) => {
    const row = groups[root(i)];
    if (row === group) return true;
    (row.definitionCandidates ??= [row.symbol!]).push(group.symbol!);
    for (const site of group.sites) row.sites.push(site);
    return false;
  });
  for (const row of rows) if (row.symbol?.kind === 'function' && row.definitionCandidates) {
    row.sites = uniqueSites(row.sites);
    if (!acrossParents) row.sites.sort((a,b) => a.location.start - b.location.start);
  }
  return rows;
}

// This binding is scoped to one graph or Code Guide call query. Raw index, reference and callback
// lookups must still see all source definitions, even across build changes.
function graphBindings(links: GraphLinks, lookup: (name: string) => { definitions: SymbolRecord[]; inheritedRoots: Map<string, Set<string>> }) {
  const sources = new Set(links.sources), symbols = new Map(links.symbols);
  const cache = new Map<string, string | undefined>(), internal = new Set<string>();
  function linked(name: string) {
    const uri = symbols.get(name);
    if (!uri || !sources.has(uri)) return;
    if (!cache.has(name)) {
      const { definitions, inheritedRoots } = lookup(name);
      for (const id of inheritedRoots.keys()) internal.add(id);
      const matches = definitions.filter(s => s.location.uri === uri && s.kind === 'function' && !internal.has(s.id));
      cache.set(name, matches.length === 1 ? matches[0].id : undefined);
    }
    return cache.get(name);
  }
  return (ref: ReferenceRecord, candidates: SymbolRecord[], owner?: SymbolRecord) => {
    if (!ref.location.uri.startsWith(links.root + '/') || !candidates.length || ref.indirect || ref.macroUncertain ||
        (ref.kind !== 'call' && !ref.argument && ref.callKind !== 'registered') ||
        ref.callKind === 'user-confirmed' || ref.callKind === 'ai-candidate') return;
    // A unique caller is useful even if the callee was inlined or is still ambiguous.
    if (owner?.kind === 'function' && owner.storage === 'global') {
      const actual = linked(owner.name);
      if (actual && actual !== owner.id && !internal.has(owner.id)) return null;
    }
    if (!sources.has(ref.location.uri) ||
        !candidates.every(s => s.kind === 'function' && s.definition && s.storage === 'global' && s.name === ref.name)) return;
    const id = linked(ref.name);
    if (!id || candidates.some(s => internal.has(s.id))) return;
    // Derived callbacks and arguments produce one record per target. Match only
    // the linked definition of that name, preserving the original inference.
    if (ref.targetId && ref.targetId !== id) return null;
    return candidates.find(s => s.id === id);
  };
}
type GraphBinding = ReturnType<typeof graphBindings>;
interface RelationOptions { bind?: GraphBinding; directOnly?: boolean }

// Keep each file's contribution separate so edits never rebuild unrelated files.
class FileBuckets<T extends SymbolRecord | ReferenceRecord> {
  private paged = false;
  constructor(private load: (row: Stored<T>) => T) {}
  private names = new Map<string, { uri: string; row: Stored<T> } | Map<string, Stored<T> | Stored<T>[]>>();
  private cache = new Map<string, Stored<T>[]>();
  clear() { this.names.clear(); this.cache.clear(); this.paged = false; }
  add(uri: string, keys: { name: string }[], records: T[], first?: number) {
    this.paged ||= first !== undefined;
    for (const [i, record] of keys.entries()) {
      const row = first === undefined ? records[i] : first + i;
      const existing = this.names.get(record.name);
      if (!existing) { this.names.set(record.name, { uri, row }); continue; }
      const files = existing instanceof Map ? existing : new Map<string, Stored<T> | Stored<T>[]>([[existing.uri, existing.row]]);
      if (files !== existing) this.names.set(record.name, files);
      const bucket = files.get(uri);
      if (Array.isArray(bucket)) bucket.push(row);
      else files.set(uri, bucket === undefined ? row : [bucket, row]);
      this.cache.delete(record.name);
    }
  }
  remove(uri: string, names: Iterable<string>) {
    for (const name of names) {
      const files = this.names.get(name);
      if (files instanceof Map) {
        files.delete(uri);
        if (!files.size) this.names.delete(name);
      } else if (files?.uri === uri) this.names.delete(name);
      this.cache.delete(name);
    }
  }
  get(name: string, order: Map<string, number>): T[] {
    const files = this.names.get(name);
    if (!files) return [];
    if (!(files instanceof Map)) return [this.load(files.row)];
    let records = this.cache.get(name);
    if (!records) {
      records = [...files]
        .sort(([a], [b]) => order.get(a)! - order.get(b)!).flatMap(([, values]) => values);
      this.cache.set(name, records);
    }
    return this.paged ? records.map(this.load) : records as T[];
  }
  inFile(name: string, uri: string): T[] {
    const files = this.names.get(name);
    if (!(files instanceof Map)) return files?.uri === uri ? [this.load(files.row)] : [];
    const rows = files.get(uri);
    if (rows === undefined) return [];
    if (!Array.isArray(rows)) return [this.load(rows)];
    return this.paged ? rows.map(this.load) : rows as T[];
  }
}

// A common header can be reachable from thousands of translation units.
// Retain one bit per file instead of clearing the entire cache mid-lookup.
const visibilityBudget = 24 * 1024 ** 2;
class VisibleFiles {
  constructor(private order: ReadonlyMap<string, number>, private bits: Uint32Array) {}
  has(key: string) {
    const id = this.order.get(key);
    return id !== undefined && !!(this.bits[id >>> 5] & (1 << (id & 31)));
  }
}

export class RelationIndex {
  files = new Map<string, FileAnalysis>();
  private pages?: NavigationPages;
  private projected = new WeakSet<FileAnalysis>();
  hasCallbackHints(file: FileAnalysis) { return this.projected.has(file); }
  private search?: SearchView;
  private generation = 0;
  private inputGeneration = 0;
  private observedVersion = -1;
  get version() { return this.generation; }
  // Publishing AI and manual targets changes navigation, but does not
  // create new source or local-analysis input for the next AI pass.
  get analysisVersion() { return this.inputGeneration; }
  get navigationView() { return this.search?.navigationView; }
  callbackSnapshot(file: FileAnalysis) { return this.pages!.callbackSnapshot(file); }
  constructor(private mode?: 'paged' | 'bindings', private store?: SearchStore, private observedView?: string) {
    if (mode === 'paged') this.pages = new NavigationPages();
    if (store) this.search = store.newView(this.load, observedView);
  }
  useStore(store: SearchStore) {
    if (this.store === store) return;
    if (this.files.size) throw new Error('Cannot switch search store with active files');
    this.store = store; this.search = store.newView(this.load);
  }
  private bindings?: BindingSymbols;
  private cachedTargets = 0;
  private cachedFields = 0;
  private cachedVisibility = 0;
  get symbolCount() { return this.search?.symbolCount ?? this.bindings?.count ?? this.byId.size; }
  private load = <T extends SymbolRecord | ReferenceRecord>(row: Stored<T>): T =>
    typeof row === 'number' ? this.pages!.get<T>(row) : row;
  dispose(prune = true) { this.clear(prune); this.pages?.dispose(); }
  get scratchMissing() { return this.pages?.scratchMissing; }
  discardStore() {
    this.search = undefined;
    this.store = undefined;
    this.dispose();
  }
  private byName = new FileBuckets<SymbolRecord>(this.load);
  private functionNames = new Map<string, string>();
  private byId = new Map<string, Stored<SymbolRecord>>();
  private references = new FileBuckets<ReferenceRecord>(this.load);
  private outgoing = new Map<string, Stored<ReferenceRecord>[]>();
  private functionArguments = new FileBuckets<ReferenceRecord>(this.load);
  private callbackRegistrations = new FileBuckets<ReferenceRecord>(this.load);
  private outgoingArguments = new Map<string, Stored<ReferenceRecord>[]>();
  private members = new Map<string, Map<string, Stored<SymbolRecord>[]>>();
  private anonymousMembers = new Map<string, Stored<SymbolRecord>[]>();
  private filesByName = new Map<string, Set<string>>();
  private visibility = new Map<string, Pick<Set<string>, 'has'>>();
  private includeEdges = new Map<string, { key: string; start: number; conditional?: boolean }[]>();
  private macroNames = new Map<string, SymbolRecord[]>();
  private includers?: Map<string, Set<string>>;
  private prefix?: { root: string; key: string; lower: number; upper: number; limits: DeclarationLimits };
  private pagedTypes = new Map<string, SymbolRecord[]>();
  private cachedTypeEntries = 0;
  private clearResolutionCaches() {
    this.includers = undefined; this.includeEdges.clear(); this.macroNames.clear();
    this.visibility.clear(); this.cachedVisibility = 0;
    this.prefix = undefined;
    this.pagedTypes.clear(); this.cachedTypeEntries = 0;
    this.cachedTargets = this.cachedFields = 0;
    this.targets.clear();
    this.layoutFields.clear();
    this.layouts = new WeakMap();
  }
  // A flow page's temporary locals must not outlive the decoded program.
  private layouts = new WeakMap<SymbolRecord, { type: SymbolRecord['type']; value: ReturnType<MemberResolver['layout']> }>();
  private layoutFields = new Map<string, SymbolRecord[]>();
  private fieldsFor(id: string, name?: string) {
    if (this.search) return this.search.members(id, name);
    if (name !== undefined) return this.bindings?.fields(id, name) ?? (this.members.get(id)?.get(name) ?? []).map(this.load);
    const previous = this.layoutFields.get(id);
    if (previous) return previous;
    const fields = this.members.get(id);
    const rows = this.bindings?.fields(id) ?? (fields ? [...fields.values()].flat().map(this.load) : []);
    if (this.bindings && this.cachedFields + rows.length > 8192) {
      this.layoutFields.clear(); this.cachedFields = 0;
    }
    if (this.mode === 'bindings' && rows.length && (!this.bindings || rows.length <= 8192)) {
      this.layoutFields.set(id, rows); this.cachedFields += rows.length;
    }
    return rows;
  }
  private typeCandidates(name: string) {
    if (!this.pages) return this.symbolsNamed(name);
    const cached = this.pagedTypes.get(name);
    if (cached) return cached;
    // A common tag can share its spelling with hundreds of parameters on
    // different pages. Only reuse declarations. Visibility and shadowing
    // still depend on the particular reference and translation unit.
    const types = this.symbolsNamed(name).filter(symbol => symbol.kind === 'type' && !symbol.memberOf);
    const cost = 1 + types.length;
    if (cost <= maxPagedTypeEntries) {
      if (this.cachedTypeEntries + cost > maxPagedTypeEntries) {
        this.pagedTypes.clear(); this.cachedTypeEntries = 0;
      }
      this.pagedTypes.set(name, types); this.cachedTypeEntries += cost;
    }
    return types;
  }
  private memberResolver = new MemberResolver({
    symbols: (name, declaration, root) =>
      this.bindings?.typesNamed(name, declaration, root, () => this.visibleFiles(root)) ?? this.typeCandidates(name),
    symbol: id => this.symbol(id),
    fields: (id, name) => this.fieldsFor(id, name),
    anonymous: id => this.search ? this.search.anonymous(id) : this.bindings?.fields(id, undefined, true) ?? (this.anonymousMembers.get(id) ?? []).map(this.load),
    visibleFiles: uri => this.visibleFiles(uri),
    includedBefore: (symbols, at) => this.includedBefore(symbols, locationKey(at), at.start),
    unconditional: symbol => this.unconditional(symbol),
    identifier: (name, location) => this.resolve({ id: '', name, location, kind: 'reference', conditions: [] })
  });
  private fileOrder = new Map<string, number>();
  private nextOrder = 0;
  private targets = new Map<string, { definitions: SymbolRecord[]; statics: SymbolRecord[]; declarations: SymbolRecord[];
    inheritedRoots: Map<string, Set<string>> }>();
  clear(prune = true) {
    this.search?.clear(prune);
    this.bindings = undefined;
    this.inputGeneration = ++this.generation;
    if (this.pages) for (const file of this.files.values()) this.pages.release(file);
    this.files.clear(); this.byName.clear(); this.byId.clear(); this.references.clear();
    this.functionNames.clear(); this.fileOrder.clear(); this.nextOrder = 0; this.outgoing.clear();
    this.functionArguments.clear(); this.outgoingArguments.clear();
    this.callbackRegistrations.clear();
    this.members.clear(); this.anonymousMembers.clear(); this.filesByName.clear();
    this.clearResolutionCaches();
  }
  updateRelations(current: FileAnalysis, patch: Partial<Omit<FileAnalysis, 'text'>>) {
    const descriptors = { ...Object.getOwnPropertyDescriptors(current), ...Object.getOwnPropertyDescriptors(patch) };
    if (this.pages?.sourceFor(current)) descriptors.text = { value: '', enumerable: true };
    this.update(Object.defineProperties({}, descriptors) as FileAnalysis, undefined, current);
  }
  update(file: FileAnalysis, decodedSymbols?: SymbolRecord[], sourceFrom?: FileAnalysis) {
    this.replace(file, false, decodedSymbols, sourceFrom);
  }
  updateCallbackHints(file: FileAnalysis) { this.replace(file, true); }
  private replace(file: FileAnalysis, projection: boolean, decodedSymbols?: SymbolRecord[], sourceFrom?: FileAnalysis) {
    if (isNavigationPacket(file) && file.navigation.search && this.search?.inFile(fileKey(file)) === file.navigation.search.id) {
      this.store!.accepted(file); return;
    }
    const key = fileKey(file);
    const packet = this.pages && this.store && !isNavigationPacket(file) ? encodeNavigation(file, this.store) : file;
    const staged = packet !== file && isNavigationPacket(packet) ? packet.navigation.search : undefined;
    let packed: ReturnType<NavigationPages['pack']>;
    try {
      packed = this.pages?.pack(packet, this.store, false, sourceFrom);
      if (this.search && packed?.search)
        this.search.attach(key, packed.search.id, packed.view, packed.starts, this.fileOrder.get(key) ?? this.nextOrder, packed.published);
    } catch (error) {
      if (packed) this.pages!.release(packed.view);
      if (staged) {
        try { this.store!.drop(staged.id); }
        catch { this.store!.track(packet, staged.id); }
      }
      throw error;
    }
    if (this.search && packed?.search) this.store!.accepted(file);
    const starts = packed?.starts, current = packed?.view ?? file;
    if (!this.files.has(key)) this.fileOrder.set(key, this.nextOrder++);
    this.projected.delete(current);
    this.remember(key, current);
    this.generation++;
    if (!projection) this.inputGeneration = this.generation;
    const keys = packed?.keys ?? file;
    if (this.search && packed?.search) {
      if (packed.search.hints) this.projected.add(current);
      return;
    }
    // CallbackContextBuilder already holds decoded navigation symbols. Its
    // getter reopens the whole table, whereas worker pages support row reads.
    if (this.mode === 'bindings' && (this.bindings ||
        (decodedSymbols ? hasWorkerSymbolPages(file) : Object.getOwnPropertyDescriptor(file, 'symbols')?.get))) {
      if (!this.bindings) {
        // Small files may precede the first paged table. Move their entries
        // too, so all lookups use one consistent order and one index.
        this.byName.clear(); this.byId.clear(); this.members.clear();
        this.anonymousMembers.clear(); this.functionNames.clear();
        this.bindings = new BindingSymbols(this.fileOrder);
        for (const entry of this.files.values()) this.bindings.add(entry, entry === file ? decodedSymbols : undefined);
      } else this.bindings.add(file, decodedSymbols);
      return;
    }
    const symbols = decodedSymbols ?? file.symbols, symbolKeys = packed?.keys?.symbols ?? symbols;
    const first = starts?.symbols;
    for (const [i, symbol] of symbolKeys.entries()) {
      const row = first === undefined ? symbols[i] : first + i;
      this.byId.set(symbol.id, row);
      if (symbol.kind === 'function' && (symbol.definition || this.mode === 'bindings')) this.functionNames.set(symbol.id, symbol.name);
      if (symbol.anonymousMemberOf) {
        const members = this.anonymousMembers.get(symbol.anonymousMemberOf) ?? [];
        members.push(row); this.anonymousMembers.set(symbol.anonymousMemberOf, members);
      }
      if (symbol.memberOf) {
        let fields = this.members.get(symbol.memberOf);
        if (!fields) this.members.set(symbol.memberOf, fields = new Map());
        const named = fields.get(symbol.name) ?? [];
        named.push(row); fields.set(symbol.name, named);
      }
    }
    this.byName.add(fileKey(file), symbolKeys, symbols, first);
    if (this.mode === 'bindings') return;
    this.references.add(fileKey(file), keys.references, file.references, starts?.references);
    this.functionArguments.add(fileKey(file), keys.functionArguments ?? [], file.functionArguments ?? [], starts?.functionArguments);
    this.callbackRegistrations.add(fileKey(file), keys.callbackRegistrations ?? [], file.callbackRegistrations ?? [], starts?.callbackRegistrations);
    for (const [i, ref] of (keys.functionArguments ?? []).entries()) {
      if (!ref.functionId) continue;
      let argumentsFound = this.outgoingArguments.get(ref.functionId);
      if (!argumentsFound) this.outgoingArguments.set(ref.functionId, argumentsFound = []);
      argumentsFound.push(starts?.functionArguments === undefined ? file.functionArguments![i] : starts.functionArguments + i);
    }
    for (const field of ['references', 'callbackRegistrations'] as const) for (const [i, ref] of (keys[field] ?? []).entries()) {
      if (field === 'references' && (ref.callKind === 'ai-candidate' || ref.callKind === 'user-confirmed')) this.projected.add(current);
      // The analyzer leaves access unset inside unevaluated sizeof/alignof expressions.
      if (!ref.functionId || (ref.callKind !== 'registered' && (ref.kind !== 'call' || !ref.access))) continue;
      let calls = this.outgoing.get(ref.functionId);
      if (!calls) this.outgoing.set(ref.functionId, calls = []);
      const first = starts?.[field];
      calls.push(first === undefined ? file[field]![i] : first + i);
    }
  }
  remove(uri: string) {
    const previous = this.files.get(uri);
    if (!previous) return;
    this.search?.remove(uri);
    this.unindex(previous); this.files.delete(uri); this.fileOrder.delete(uri);
    this.inputGeneration = ++this.generation;
  }
  private remember(key: string, current: FileAnalysis) {
    const previous = this.files.get(key);
    if (previous) this.unindex(previous);
    else this.clearResolutionCaches();
    this.files.set(key, current);
    const basename = current.uri.split('/').pop()!;
    let paths = this.filesByName.get(basename);
    if (!paths) this.filesByName.set(basename, paths = new Set());
    paths.add(key);
  }
  // Runs in the engine's read transaction. Load descriptors only for changed files.
  observeNavigation(version: number) {
    const search = this.search!;
    if (this.observedVersion === version) return;
    if (!this.observedView) throw new Error('Expected an engine navigation view');
    const current = new Map<string, FileAnalysis>();
    for (const { key, rev } of search.entries()) {
      if (search.inFile(key) !== rev) {
        const packed = this.pages!.pack(JSON.parse(search.packet(rev)!), this.store, true)!;
        this.remember(key, packed.view);
        search.observe(key, rev, packed.view, packed.starts);
      }
      current.set(key, this.files.get(key)!);
    }
    for (const [key, file] of this.files) if (!current.has(key)) { this.unindex(file); search.forget(key); }
    this.files = current;
    this.observedVersion = version;
  }
  private unindex(file: FileAnalysis) {
    this.clearResolutionCaches();
    const basename = file.uri.split('/').pop()!;
    const paths = this.filesByName.get(basename);
    paths?.delete(fileKey(file));
    if (!paths?.size) this.filesByName.delete(basename);
    if (this.search) {
      this.pages?.release(file); return;
    }
    if (this.bindings) {
      this.bindings = this.bindings.remove(file);
      return;
    }
    const keys = this.pages?.removalKeys(file);
    const ids = keys?.ids ?? file.symbols.map(s => s.id);
    for (const id of ids) {
      this.byId.delete(id); this.functionNames.delete(id); this.outgoing.delete(id); this.outgoingArguments.delete(id);
      this.members.delete(id); this.anonymousMembers.delete(id);
    }
    const names = keys?.symbols ?? new Set(file.symbols.map(s => s.name));
    this.byName.remove(fileKey(file), names);
    if (this.mode === 'bindings') return;
    const entries = keys ?? removalKeys(file);
    this.references.remove(fileKey(file), entries.references);
    this.functionArguments.remove(fileKey(file), entries.arguments);
    this.callbackRegistrations.remove(fileKey(file), entries.registrations);
    this.pages?.release(file);
  }
  symbols(): SymbolRecord[] {
    return Array.from(this.symbolRecords());
  }
  *symbolRecords() {
    if (this.search) { yield* this.search.symbols(); return; }
    if (this.bindings) { yield* this.bindings.records(); return; }
    for (const row of this.byId.values()) yield this.load(row);
  }
  functionIdentifiers() {
    if (this.bindings) return this.bindings.functionIdentifiers();
    if (this.mode === 'bindings') return new Set(this.functionNames.values());
    const names = new Set<string>();
    for (const symbol of this.symbolRecords()) if (symbol.kind === 'function') names.add(symbol.name);
    return names;
  }
  mayHaveVariable(name: string) { return this.bindings?.mayHaveVariable(name) ?? true; }
  symbolsNamed(name: string) {
    if (this.bindings) return this.bindings.named(name);
    return this.search ? this.search.symbolsNamed(name) : this.byName.get(name, this.fileOrder);
  }
  findFunctions(text: string, limit: number) {
    const results: SymbolRecord[] = [];
    if (this.mode === 'bindings') return results;
    if (this.search) return this.search.functions(text, Math.max(0, Math.min(2147483647, Math.ceil(limit) || 0)));
    for (const [id, name] of this.functionNames) {
      if (results.length >= limit) break;
      if (name.toLowerCase().includes(text)) results.push(this.symbol(id)!);
    }
    return results;
  }
  findSymbols(text: string, limit: number, excludeUris?: string[], includeMacros = false) {
    text = text.trim();
    if (!text || limit <= 0) return [];
    const folded = text.toLowerCase(), ranked = this.search?.matchingSymbols(text, folded);
    const excluded = excludeUris && new Set(excludeUris);
    const groups: SymbolRecord[][] = [[], [], [], []];
    const seen = new Set<string>();
    for (const symbol of ranked ?? this.symbolRecords()) {
      if (symbol.kind !== 'function' && symbol.kind !== 'variable' && !(includeMacros && symbol.kind === 'macro')) continue;
      if (seen.has(symbol.id) || excluded?.has(symbol.location.uri)) continue;
      const rank = symbolNameRank(symbol.name, text, folded);
      if (rank < 0) continue;
      const group = groups[rank];
      if (group.length >= limit) continue;
      seen.add(symbol.id);
      group.push(symbol);
      if ((ranked && seen.size === limit) || groups[0].length === limit) break;
    }
    return groups.flat().slice(0, limit);
  }
  symbol(id: string) {
    if (this.bindings) return this.bindings.symbol(id);
    if (this.search) return this.search.symbol(id);
    const row = this.byId.get(id); return row === undefined ? undefined : this.load(row); }
  linkageUncertain(location: import('./model').Location, target: SymbolRecord) {
    const source=this.files.get(locationKey(location))?.context,other=this.files.get(locationKey(target.location))?.context;
    return !!source&&!!other&&source.unitId!==other.unitId;
  }
  // An unchanged file may still contain targets inferred from an earlier revision
  // of another file. Keep source occurrences and discard their old bindings.
  directReference(ref: ReferenceRecord): ReferenceRecord | undefined {
    if (ref.expansion || ref.argument || (ref.callKind && ref.callKind !== 'direct')) return;
    // Expansion and callback resolution keep the original invocation as a
    // reference with its call key. It can now resolve to a different symbol.
    const kind = ref.kind === 'reference' && ref.flowKey && ref.access ? 'call' : ref.kind;
    if (kind === 'call' && ref.flowKey?.includes(':variant:')) {
      // Re-parsing an expanded body also emits its ordinary calls. Even when
      // the identifier was literal, a macro may have supplied the parentheses.
      const { start, end } = ref.location;
      const text = this.files.get(locationKey(ref.location))?.text;
      if (!text || text.slice(start, end) !== ref.name) return;
      const tail = text.slice(end, end + 256);
      if (!/^\s*\(/.test(tail) && tokenizeC(tail, locationIn(tail, '')).find(t => t.text !== ')')?.text !== '(') return;
    }
    const current = this.directMacros(ref);
    if (!current && kind === ref.kind && !ref.macroIds && !ref.macroUncertain && !ref.inference && !ref.analysis) return ref;
    return { ...ref, kind, macroIds: current?.macroIds, macroUncertain: current?.macroUncertain, inference: undefined, analysis: undefined };
  }
  resolveReference(ref: ReferenceRecord, directOnly = false) { return this.resolve(ref, undefined, directOnly); }
  layout(symbol: SymbolRecord) {
    const previous = this.layouts.get(symbol);
    if (previous && previous.type === symbol.type) return previous.value;
    const value = this.memberResolver.layout(symbol);
    this.layouts.set(symbol, { type: symbol.type, value }); return value;
  }
  private includesOf(key: string) {
    const cached = this.includeEdges.get(key);
    if (cached) return cached;
    const edges = this.resolveIncludes(key);
    this.includeEdges.set(key, edges);
    return edges;
  }
  navigationPrefix<K extends 'symbols' | 'references' | 'callbackRegistrations'>(file: FileAnalysis, field: K,
      count: number): NonNullable<FileAnalysis[K]> {
    return this.pages?.prefix(file, field, count) ?? (file[field]?.slice(0, count) ?? []) as NonNullable<FileAnalysis[K]>;
  }
  // Keep the same build occurrence and fallback ambiguity as normal navigation.
  directIncludes(key: string): readonly { key: string; start: number; conditional?: boolean }[] {
    return this.includesOf(key);
  }
  private resolveIncludes(key: string): { key: string; start: number; conditional?: boolean }[] {
    const file = this.files.get(key);
    if (!file) return [];
    if (file.context) return file.context.prepared.resolvedIncludes.flatMap(include =>
      include.key ? [{ key: include.key, start: include.start }] : []);
    return file.includes.flatMap((include, i) => {
      const relative = new URL(include, key).href, suffix = includeSuffix(include);
      const site = file.includeSites?.[i];
      const matches = !(site?.system ?? file.systemIncludes?.includes(include)) && this.files.has(relative) ? [relative]
        : [...(this.filesByName.get(encodeURIComponent(suffix.split('/').pop()!)) ?? [])]
          .filter(candidate => decodeURIComponent(candidate).endsWith('/' + suffix));
      return matches.map(key => ({ key, start: site?.start ?? -1, conditional: site?.conditional || matches.length > 1 }));
    });
  }
  private visibleFiles(uri: string): Pick<Set<string>, 'has'> {
    const cached = this.visibility.get(uri);
    if (cached) return cached;
    const visible = new Set([uri]), queue = [uri];
    for (let i = 0; i < queue.length; i++) {
      for (const { key } of this.includesOf(queue[i])) if (!visible.has(key)) { visible.add(key); queue.push(key); }
    }
    if (this.bindings) {
      const words = Math.ceil(this.nextOrder / 32);
      if (this.cachedVisibility + words * 4 > visibilityBudget) return visible;
      const bits = new Uint32Array(words);
      for (const key of visible) {
        const id = this.fileOrder.get(key);
        // A build context can reference a file outside this index.
        if (id === undefined) return visible;
        bits[id >>> 5] |= 1 << (id & 31);
      }
      const packed = new VisibleFiles(this.fileOrder, bits);
      this.cachedVisibility += bits.byteLength;
      this.visibility.set(uri, packed);
      return packed;
    }
    this.visibility.set(uri, visible);
    return visible;
  }
  private translationRoots(key: string) {
    // Test harnesses can include implementation files directly.
    if (!this.includers) {
      this.includers = new Map();
      for (const parent of this.files.keys()) for (const child of this.includesOf(parent)) {
        let parents = this.includers.get(child.key);
        if (!parents) this.includers.set(child.key, parents = new Set());
        parents.add(parent);
      }
    }
    const seen = new Set([key]), roots: string[] = [];
    for (const file of seen) {
      const parents = this.includers.get(file);
      const source = this.files.get(file);
      // Without compile commands an included .c may also be compiled on its own.
      if (!parents || (source && !source.context && /\.c$/i.test(source.uri))) roots.push(file);
      if (parents) for (const parent of parents) seen.add(parent);
    }
    return roots.length ? roots : [key];
  }
  // Follow textual include order up to the reference. A later implementation can
  // satisfy a visible static prototype, but cannot introduce visibility by itself.
  private declarationLimits(root: string, key: string, offset: number) {
    const cached = this.prefix;
    if (cached?.root === root && cached.key === key && offset > cached.lower && offset <= cached.upper) {
      // Both callers consume the limits synchronously. Between include
      // directives only the reference file's own declaration cutoff moves.
      cached.limits.get(key)!.end = offset;
      return cached.limits;
    }
    const limits: DeclarationLimits = new Map();
    let lower = -Infinity;
    const stack = [{ key: root, includes: this.includesOf(root), next: 0 }];
    limits.set(root, { end: Infinity, conditional: false });
    while (stack.length) {
      const file = stack[stack.length - 1], child = file.includes[file.next++];
      const limit = limits.get(file.key)!;
      if (file.key === key && (!child || child.start >= offset)) {
        limit.end = offset;
        if (this.mode === 'bindings' && limits.size <= maxPrefixEntries) {
          this.prefix = { root, key, lower, upper: child?.start ?? Infinity, limits };
        }
        break;
      }
      if (file.key === key && child) lower = Math.max(lower, child.start);
      if (!child) { limit.end = Infinity; stack.pop(); continue; }
      if (limits.has(child.key)) continue;
      limit.end = child.start;
      limits.set(child.key, { end: Infinity, conditional: limit.conditional || !!child.conditional });
      stack.push({ key: child.key, includes: this.includesOf(child.key), next: 0 });
    }
    return limits;
  }
  private unconditional(symbol: SymbolRecord) {
    const guard = this.files.get(locationKey(symbol.location))?.guard;
    return !hasNonGuardCondition(guard, symbol.location.start, symbol.conditions);
  }
  private directMacros(ref: ReferenceRecord) {
    if (ref.indirect || ref.member || ref.targetId || ref.kind === 'declaration') return;
    let macros = this.macroNames.get(ref.name);
    if (!macros) {
      macros = this.symbolsNamed(ref.name).filter(s => s.kind === 'macro');
      if (this.macroNames.size >= maxPrefixEntries) this.macroNames.clear();
      if (macros.length <= 128) this.macroNames.set(ref.name, macros);
    }
    if (!macros.length) return;
    const root = locationKey(ref.location);
    const candidates = macros.filter(s => this.visibleFiles(root).has(locationKey(s.location)));
    if (!candidates.length) return;
    // Apply only writes to the requested name, in textual include order.
    // Conditional writes join the previous alternatives, as in basic binding.
    type Event = { start: number; conditional?: boolean; key?: string; id?: string; undef?: string };
    const possible = new Set<string | undefined>([undefined]), stack = new Set<string>();
    // A guard suppresses the guarded prefix even when reached by another
    // include path. A conditional inclusion only makes the guard possible.
    const guards = new Map<string, 'defined' | 'possible'>();
    let visits = 0, limited = false;
    const visit = (key: string, before: number, conditional: boolean) => {
      if (limited || stack.has(key)) return;
      const file = this.files.get(key);
      if (!file) return;
      const guard = file.guard, prior = guard && guards.get(guard.name);
      if (prior === 'defined' && guard?.end === undefined) return;
      if (++visits > 1024 || stack.size >= 64) { limited = true; return; }
      if (guard && prior !== 'defined') guards.set(guard.name, conditional ? 'possible' : 'defined');
      const undefs = navigationUndefs(file);
      if (!undefs) { limited = true; return; }
      const events: Event[] = [...this.includesOf(key)];
      for (const macro of candidates) if (locationKey(macro.location) === key)
        events.push({ start: macro.location.start, conditional: !this.unconditional(macro), id: macro.id });
      for (const [undef, start, conditional] of undefs) events.push({ start, conditional, undef });
      stack.add(key);
      for (const event of events.sort((a,b) => a.start - b.start)) {
        if (event.start >= before || limited) break;
        const inGuard = event.start < (guard?.end ?? Infinity);
        if (inGuard && prior === 'defined') continue;
        const uncertain = conditional || !!event.conditional || (inGuard && prior === 'possible');
        if (event.key) { visit(event.key, Infinity, uncertain); continue; }
        if (event.undef) {
          if (!uncertain) guards.delete(event.undef);
          else if (guards.has(event.undef)) guards.set(event.undef, 'possible');
          if (event.undef !== ref.name) continue;
        }
        if (!uncertain) possible.clear();
        possible.add(event.id);
      }
      stack.delete(key);
    };
    visit(root, ref.location.start, false);
    const macroIds = limited ? candidates.map(s => s.id) : [...possible].filter((id): id is string => !!id);
    return { macroIds, macroUncertain: limited || (macroIds.length > 0 && possible.has(undefined)) };
  }
  private targetsFor(name: string, includeMacros: boolean, cache = this.pages ? undefined : this.targets) {
    const cacheKey = this.bindings && !includeMacros ? '\0' + name : name;
    let targets = cache?.get(cacheKey);
    if (!targets) {
      const all = this.bindings?.targetsNamed(name, includeMacros) ?? this.symbolsNamed(name).filter(s => !s.memberOf);
      const statics = all.filter(s => s.storage === 'static' && !s.scope);
      const prototypes = statics.filter(s => !s.definition && s.kind === 'function' && this.unconditional(s));
      const inheritedRoots = new Map<string, Set<string>>();
      // C function definitions without a storage specifier inherit the linkage
      // of an earlier prototype in each translation unit that includes them.
      const definitions = all.filter(s => {
        if (s.storage !== 'global' || !s.definition || s.kind === 'type') return false;
        if (s.kind !== 'function' || !prototypes.length) return true;
        const key = locationKey(s.location);
        const hasPrivatePrototype = (root: string) => {
          const visible = this.visibleFiles(root);
          if (!prototypes.some(p => visible.has(locationKey(p.location)))) return false;
          const limits = this.declarationLimits(root, key, s.location.start);
          return prototypes.some(p => {
            const limit = limits.get(locationKey(p.location));
            return limit && !limit.conditional && p.location.start < limit.end;
          });
        };
        const roots = this.translationRoots(key);
        const privateRoots = hasPrivatePrototype(key) ? roots : roots.filter(hasPrivatePrototype);
        if (privateRoots.length) {
          inheritedRoots.set(s.id, new Set(privateRoots));
          statics.push(s);
        }
        return privateRoots.length < roots.length;
      });
      targets = { definitions, statics, inheritedRoots,
        declarations: this.bindings ? (definitions.length ? [] : this.bindings.declarationsNamed(name))
          : all.filter(s => (s.kind === 'function' || s.kind === 'variable') && !s.definition && !s.scope)
      };
      if (this.bindings && cache === this.targets) {
        let size = definitions.length + statics.length + targets.declarations.length;
        for (const roots of inheritedRoots.values()) size += roots.size;
        if (this.cachedTargets + size > 16384 || cache.size >= 8192) {
          cache.clear(); this.cachedTargets = 0;
        }
        if (size && size <= 16384) { cache.set(cacheKey, targets); this.cachedTargets += size; }
      } else if (cache !== this.targets || all.length) cache?.set(cacheKey, targets);
    }
    return targets;
  }
  private resolve(ref: ReferenceRecord, targetsCache?: RelationIndex['targets'], directOnly = false): SymbolRecord[] {
    if (ref.indirect) return [];
    if (ref.member) return this.memberResolver.members(ref.member);
    if (ref.targetId) {
      const target = this.symbol(ref.targetId);
      return target ? [target] : [];
    }
    if (ref.macroIds?.length) return [...ref.macroIds.map(id => this.symbol(id)).filter((symbol): symbol is SymbolRecord => !!symbol),
      ...(ref.macroUncertain ? this.resolve({ ...ref, macroIds: [], macroUncertain: false }, targetsCache) : [])];
    const key = locationKey(ref.location);
    const macroIds = ref.macroIds ?? (directOnly || this.files.get(key)?.projectScoped ? [] : undefined);
    const active = (symbol: SymbolRecord) => symbol.kind !== 'macro' || !macroIds || macroIds.includes(symbol.id);
    const here = (this.bindings ? this.bindings.inFile(ref.name, key) : this.search ? this.search.symbolsNamed(ref.name, key)
      : this.byName.inFile(ref.name, key)).filter(s => !s.memberOf && s.kind !== 'type' && active(s));
    const locals = here.filter(s => s.scope && s.scope.start <= ref.location.start && s.scope.end > ref.location.start && s.location.start <= ref.location.start);
    let localTargets: SymbolRecord[] = [], externDeclarations: SymbolRecord[] = [];
    const widths = [...new Set(locals.map(s => s.scope!.end - s.scope!.start))].sort((a, b) => a - b);
    for (const width of widths) {
      const nearest = locals.filter(s => s.scope!.end - s.scope!.start === width);
      const externs = nearest.filter(s => !s.definition && (s.storage === 'global' || s.kind === 'function'));
      externDeclarations.push(...externs);
      localTargets.push(...nearest.filter(s => !externs.includes(s)));
      // Conditional shadows may be absent, so keep searching enclosing scopes.
      if (nearest.some(s => s.conditions.length === 0)) {
        if (!externDeclarations.length) return localTargets;
        // Block extern declarations also need the linked file/global candidates.
        break;
      }
    }
    const statics = here.filter(s => s.storage === 'static' && s.definition);
    // A conditional definition may be absent; retain lower-priority candidates.
    if (statics.some(s => s.conditions.length === 0)) return [...localTargets, ...statics];
    const sameFile = here.filter(s => s.storage === 'global' && s.definition && s.kind !== 'type');
    if (sameFile.some(s => s.conditions.length === 0)) return [...localTargets, ...statics, ...sameFile];
    const targets = this.targetsFor(ref.name, !macroIds, targetsCache);
    const definitions = targets.definitions.filter(active), { declarations } = targets;
    const local = new Map(statics.map(s => [s.id, s]));
    let external = true;
    if (targets.statics.length) {
      external = false;
      for (const root of this.translationRoots(key)) {
        const visible = this.visibleFiles(root);
        const candidates = targets.statics.filter(s =>
          targets.inheritedRoots.get(s.id)?.has(root) ?? visible.has(locationKey(s.location)));
        if (!candidates.length) { external = true; continue; }
        const limits = this.declarationLimits(root, key, ref.location.start);
        const declared = candidates.filter(s => s.location.start <= (limits.get(locationKey(s.location))?.end ?? -1));
        if (!declared.some(s => this.unconditional(s) && !limits.get(locationKey(s.location))!.conditional)) external = true;
        if (!declared.length) continue;
        const implementations = candidates.filter(s => s.definition);
        for (const s of implementations.length ? implementations : declared) local.set(s.id, s);
      }
    }
    if (external && !definitions.length) localTargets.push(...externDeclarations, ...declarations.filter(s => s.storage !== 'static'));
    return [...localTargets, ...local.values(), ...(external ? definitions.filter(s => !local.has(s.id)) : [])];
  }
  fileAt(uri: string, context?: string) { return this.files.get(context ?? uri) ?? [...this.files.values()].find(file => file.uri === uri && (!context || file.context?.unitId === context)); }
  contextsAt(uri: string) { return [...this.files.values()].filter(file => file.uri === uri); }
  resolveAt(uri: string, offset: number): SymbolRecord[] {
    return this.selectionAt(uri, offset).candidates;
  }
  // A header may use types from earlier includes in any translation unit that reads it.
  includedBefore<T extends Pick<SymbolRecord, 'location'>>(symbols: T[], key: string, offset: number) {
    if (!symbols.length) return [];
    const visible = new Set<T>();
    for (const root of this.translationRoots(key)) {
      const limits = this.declarationLimits(root, key, offset);
      for (const s of symbols) if (s.location.start < (limits.get(locationKey(s.location))?.end ?? -1)) visible.add(s);
      if (visible.size === symbols.length) break;
    }
    return [...visible];
  }
  private typedefDefinitions(key: string, offset: number, name: string) {
    // Typedefs share the ordinary identifier namespace with variables and parameters.
    const names = this.symbolsNamed(name).filter(s => !s.memberOf && !s.aggregate && s.kind !== 'macro');
    const locals = names.filter(s => s.scope && locationKey(s.location) === key && s.scope.start <= offset &&
      offset < s.scope.end && s.location.start < offset);
    const shadow = locals.reduce((start, s) => this.unconditional(s) ? Math.max(start, s.scope!.start) : start, -1);
    const selected = locals.filter(s => s.kind === 'type' && s.scope!.start >= shadow);
    if (shadow >= 0) return selected.length ? selected : undefined;

    const globals = names.filter(s => !s.scope && s.kind === 'type' && s.definition);
    if (globals.every(s => locationKey(s.location) === key))
      return [...selected, ...globals.filter(s => s.location.start < offset)];
    return [...selected, ...this.includedBefore(globals, key, offset)];
  }
  selectionAt(uri: string, offset: number, directOnly = false): { candidates: SymbolRecord[]; selectedType?: Pick<CType, 'name' | 'tag'> } {
    const file = this.files.get(uri);
    if (!file) {
      const choices = this.contextsAt(uri).map(context => this.selectionAt(fileKey(context), offset, directOnly));
      if (choices.length === 1) return choices[0];
      const candidates = choices.flatMap(choice => choice.candidates);
      return candidates.length ? { candidates } : choices.find(choice => choice.selectedType) ?? { candidates };
    }
    const contains = (s: { location: { start: number; end: number } }) => s.location.start <= offset && offset < s.location.end;
    const symbols = this.pages?.candidates(file, 'symbols', offset) ?? file.symbols;
    const symbol = symbols.find(contains);
    if (symbol?.definition) return { candidates: [symbol] };
    const references = this.pages?.candidates(file, 'references', offset) ?? file.references;
    for (const row of references) {
      if (row.indirect || !contains(row)) continue;
      const ref = directOnly ? this.directReference(row) : row;
      if (ref && !['inferred', 'ai-candidate', 'user-confirmed', 'registered'].includes(ref.callKind ?? ''))
        return { candidates: this.resolveReference(ref, directOnly) };
    }
    if (symbol) return { candidates: [symbol] };
    // In a comma-separated declaration a nested parameter starts closer to the click.
    let declaration: SymbolRecord | undefined;
    for (const s of symbols) {
      if (offset < s.location.start && selectionStart(s) <= offset &&
        (!declaration || s.extent.start > declaration.extent.start)) declaration = s;
    }
    if (declaration?.type) {
      const start = declaration.extent.start, prefix = file.text.slice(start, declaration.location.start);
      // Skip attribute arguments and comments, even if they repeat the tag name.
      let depth = 0;
      for (const token of tokenizeC(prefix, locationIn(prefix, file.uri))) {
        if (token.text === '(') depth++;
        if (token.text === ')') depth--;
        if (depth || token.text !== declaration.type.name) continue;
        if (token.location.start <= offset - start && offset - start < token.location.end) {
          const tag = declaration.type.tag;
          const candidates = tag ? this.memberResolver.tagDefinitions(declaration)
            : this.typedefDefinitions(uri, start + token.location.start, token.text);
          if (candidates) return { candidates, selectedType: { name: token.text, tag } };
        }
        break;
      }
    }
    return { candidates: [] };
  }
  callbackAt(uri: string, offset: number): CallbackTargets | undefined {
    if (!this.files.has(uri)) {
      const choices = this.contextsAt(uri).flatMap(file => {const value = this.callbackAt(fileKey(file), offset); return value ? [value] : [];});
      if (!choices.length) return;
      return {...choices[0], localTargetIds: [...new Set(choices.flatMap(value => value.localTargetIds))], targets:[...new Map(choices.flatMap(value => value.targets).map(target => [target.id,target])).values()], incomplete:choices.some(value => value.incomplete), reasons:[...new Set(choices.flatMap(value => value.reasons))]};
    }
    const file = this.files.get(uri);
    if (!file) return;
    const references = this.pages?.candidates(file, 'references', offset) ?? file.references;
    const calls = references.filter(ref => ref.kind === 'call' && ref.access && !ref.expansion &&
      ref.location.start <= offset && offset < ref.location.end &&
      (['inferred', 'ai-candidate', 'user-confirmed', 'registered'].includes(ref.callKind ?? '') || ref.indirect || this.resolve(ref).some(s => s.kind === 'variable')));
    const first = calls.sort((a, b) => (a.location.end - a.location.start) - (b.location.end - b.location.start))[0];
    if (!first) return;
    // In factory()(), selecting factory belongs to the inner direct call.
    if (references.some(ref => ref.kind !== 'declaration' && !ref.indirect && !['inferred', 'ai-candidate', 'user-confirmed', 'registered'].includes(ref.callKind ?? '') &&
      ref.location.start <= offset && offset < ref.location.end &&
      ref.location.end - ref.location.start <= first.location.end - first.location.start &&
      this.resolve(ref).some(symbol => symbol.kind === 'function'))) return;
    const text = file.text.slice(first.location.start, first.location.end);
    // Trace the callee token, while objects and array indices keep normal navigation.
    let brackets = 0, token: { start: number; end: number } | undefined;
    for (const match of text.matchAll(/[A-Za-z_]\w*|\[|\]/g)) {
      if (match[0] === '[') brackets++;
      else if (match[0] === ']') brackets--;
      else if (!brackets) token = { start: first.location.start + match.index, end: first.location.start + match.index + match[0].length };
    }
    if (!token || offset < token.start || offset >= token.end) return;
    const sites = calls.filter(ref => ref.location.start === first.location.start && ref.location.end === first.location.end);
    const targets = new Map<string, SymbolRecord>();
    const localTargetIds = new Set<string>();
    for (const site of sites) {
      const symbols = site.targetId ? [this.symbol(site.targetId)] : this.resolve(site);
      for (const symbol of symbols) if (symbol?.kind === 'function') {
        targets.set(symbol.id, symbol);
        if (site.callKind !== 'ai-candidate') localTargetIds.add(symbol.id);
      }
    }
    return { location: first.location, expression: first.inference?.expression ?? text, localTargetIds: [...localTargetIds],
      targets: [...targets.values()], incomplete: !targets.size || sites.some(ref => ref.callKind !== 'inferred' || ref.inference?.incomplete),
      reasons: [...new Set(sites.flatMap(ref => ref.inference?.reasons ?? []))] };
  }
  private aiReplacements(references: ReferenceRecord[]) {
    const sites = new Set<string>(), targets = new Set<string>();
    for (const ref of references) if (['ai-candidate','user-confirmed'].includes(ref.callKind??'') && this.symbol(ref.targetId ?? '')?.kind === 'function') {
      sites.add(callsiteKey(ref)); targets.add(callbackTargetKey(ref));
    }
    return { sites, targets };
  }
  // Only the spelling in the source survives a revision change. Resolve it
  // below in the current scope, never through a previous callback target.
  private directRelation(row: ReferenceRecord, includeFunctionArguments: boolean) {
    const ref = this.directReference(row);
    const role = ref?.written;
    if (!ref || !role || ref.kind !== 'reference' || ref.targetId || ref.macroIds?.length) return ref;
    const ownerId = ref.functionId ?? ref.ownerId;
    if ('registration' in role) {
      return { ...ref, ownerId, callKind: 'registered' as const,
        inference: registrationInference(role.registration,
          [{ location: ref.location, reason: 'Explicit function registration: ' + ref.name }], role.uncertainty) };
    }
    if (!includeFunctionArguments || !ref.functionId) return ref;
    const { callee, position, location, conditional } = role;
    if (this.directMacros({ ...ref, name: callee, location })?.macroIds.length) return ref;
    return { ...ref, ownerId, argument: { callee, position, location },
      inference: conditional ? { expression: ref.name, evidence: [], incomplete: true, reasons: ['Conditional argument expression'] } : undefined };
  }
  private directCalls(target: SymbolRecord, includeFunctionArguments: boolean) {
    // The outgoing table contains effective calls. Recover source invocations
    // that became references by reading only pages overlapping this function.
    const file = this.files.get(locationKey(target.location));
    if (!file) return [];
    const rows = this.pages?.candidates(file, 'references', target.extent.start, target.extent.end) ?? file.references;
    const calls: ReferenceRecord[] = [];
    for (const row of rows) {
      if (row.functionId !== target.id || !row.access || (row.kind !== 'call' && !row.flowKey && !row.written)) continue;
      const ref = this.directRelation(row, includeFunctionArguments);
      if (ref && (ref.kind === 'call' || ref.argument || ref.callKind === 'registered')) calls.push(ref);
    }
    return calls;
  }
  private callees(target: SymbolRecord, sort: CalleeSort, includeFunctionArguments: boolean, localOnly: boolean, { bind, directOnly }: RelationOptions): RelationGroup[] {
    if (target.kind !== 'function') return [];
    const groups = new Map<string, RelationGroup>();
    const outgoing = directOnly ? this.directCalls(target, includeFunctionArguments) : this.search ? this.search.outgoing(target.id, includeFunctionArguments)
      : [...(this.outgoing.get(target.id) ?? []), ...(includeFunctionArguments ? this.outgoingArguments.get(target.id) ?? [] : [])].map(this.load);
    const calls = localOnly ? outgoing.filter(ref => ref.callKind !== 'ai-candidate') : outgoing;
    calls.sort((a, b) => a.location.start - b.location.start);
    const ai = directOnly ? undefined : this.aiReplacements(calls);
    const targetsCache: RelationIndex['targets'] | undefined = this.pages ? new Map() : undefined;
    for (const ref of calls) {
      if (!ref.argument && ref.kind === 'call' && (ref.callKind === 'inferred' || ref.callKind === 'registered') && ai?.targets.has(callbackTargetKey(ref))) continue;
      const resolved = this.resolve(ref, targetsCache, directOnly);
      if (directOnly && ref.kind === 'reference' && (!resolved.length || resolved.some(s => s.kind !== 'function'))) continue;
      const linked = bind?.(ref, resolved, target);
      if (linked === null) continue;
      const candidates = linked ? [linked] : resolved;
      // Replace only this invocation's unresolved/indirect presentation. Keep raw
      // references for cursor tracing, variable uses, AI context and hint removal.
      const replaced = !ref.argument && ref.kind === 'call' && ai?.sites.has(callsiteKey(ref));
      if (replaced && !candidates.length) continue;
      const candidateIds = candidates.map(s => s.id);
      const linkage=!linked && candidates.some(symbol=>this.linkageUncertain(ref.location,symbol));
      const site=linkage?{...ref,inference:{expression:ref.inference?.expression??ref.name,evidence:ref.inference?.evidence??[],incomplete:true,reasons:[...new Set([...(ref.inference?.reasons??[]),'Build link membership is not verified across translation units'])]}}:ref;
      const ambiguous = linkage || ref.callKind === 'inferred' || !!ref.argument?.inferred || !!ref.inference?.incomplete || !!ref.macroUncertain || candidates.length > 1 || candidates.some(s => s.conditions.length > 0) || ref.conditions.length > 0;
      if (candidates.length > 1 && candidates.every(symbol => symbol.kind === 'macro')) {
        const key = `macro:${ref.name}:${[...candidateIds].sort().join('|')}`;
        const group = groups.get(key) ?? { key, name: ref.name, kind: 'macro' as const, callKind: 'macro' as const, sites: [], definitionCandidates: candidates };
        group.sites.push({ ...site, access: undefined, candidates: candidateIds, ambiguous }); groups.set(key, group); continue;
      }
      for (const symbol of candidates.length ? candidates : [undefined]) {
        if (replaced && symbol?.kind === 'variable') continue;
        const callKind = ref.argument ? undefined : ref.indirect || symbol?.kind === 'variable' ? 'indirect'
          : symbol?.kind === 'function' ? ref.callKind ?? 'direct' : symbol?.kind === 'macro' ? 'macro' : 'unresolved';
        const key = symbol?.id ?? `${callKind}:${ref.name}`;
        const group: RelationGroup = groups.get(key) ?? { key, symbol, name: symbol?.name ?? ref.name,
          kind: symbol?.kind ?? ref.unresolvedKind ?? 'unknown', sites: [], callKind };
        group.callKind ??= callKind;
        if (group.callKind === 'registered' && ref.kind === 'call') group.callKind = callKind;
        group.sites.push({ ...site, access: undefined, candidates: candidateIds, ambiguous });
        groups.set(key, group);
      }
    }
    const result = [...groups.values()];
    return sort === 'source' ? result : result.sort((a, b) => a.name.localeCompare(b.name));
  }
  private incoming(field: 'references' | 'functionArguments' | 'callbackRegistrations', name: string) {
    return this.search ? this.search.incoming(field, name) : this[field].get(name, this.fileOrder);
  }
  private sameHeaderMember(target: SymbolRecord, candidate: SymbolRecord) {
    if (!target.memberOf || !candidate.memberOf || target.scope || candidate.scope ||
        target.location.uri !== candidate.location.uri || target.location.start !== candidate.location.start ||
        target.name !== candidate.name || target.extent.start !== candidate.extent.start ||
        target.type?.name !== candidate.type?.name || target.type?.tag !== candidate.type?.tag ||
        target.type?.layers.join() !== candidate.type?.layers.join()) return false;
    const a = this.files.get(locationKey(target.location))?.context;
    const b = this.files.get(locationKey(candidate.location))?.context;
    // contextualizeFacts prefixes aggregate IDs with the include context. Keep the
    // owner offset so different conditional aggregates cannot share a field.
    return !!a && !!b && a.unitId !== b.unitId && a.profileId === b.profileId &&
      a.configurationFingerprint === b.configurationFingerprint &&
      target.memberOf.slice(a.key.length) === candidate.memberOf.slice(b.key.length);
  }
  relations(id: string, mode: RelationMode, filter: AccessFilter = 'all', sort: CalleeSort = 'name', includeFunctionArguments = false, localOnly = false, options: RelationOptions = {}): RelationGroup[] {
    const target = this.symbol(id);
    if (!target) return [];
    if (!target.definition && (target.kind === 'function' || target.kind === 'variable')) {
      const candidates = this.resolve({ id: '', name: target.name, kind: 'declaration', location: target.location, conditions: target.conditions, macroIds: [] });
      if (candidates.length === 1 && candidates[0].definition && candidates[0].kind === target.kind)
        return this.relations(candidates[0].id, mode, filter, sort, includeFunctionArguments, localOnly, options);
    }
    if (mode === 'callees' && target.kind !== 'variable') return this.callees(target, sort, includeFunctionArguments, localOnly, options);
    return this.incomingRelations(target, mode, filter, includeFunctionArguments, undefined, localOnly, options);
  }
  guideRelations(id: string, mode: 'callers' | 'callees' | 'references', filter: AccessFilter, sort: CalleeSort, links?: GraphLinks, directOnly = false) {
    const bind = links && mode !== 'references' ? graphBindings(links, name => this.targetsFor(name, false)) : undefined;
    return this.relations(id, mode, filter, sort, false, true, { bind, directOnly });
  }
  private incomingRelations(target: SymbolRecord, mode: RelationMode, filter: AccessFilter, includeFunctionArguments: boolean, ids: Set<string> | undefined, localOnly: boolean, { bind, directOnly }: RelationOptions): RelationGroup[] {
    const groups = new Map<string, RelationGroup>();
    const callers = target.kind === 'function' && (mode === 'callers' || mode === 'both');
    const argumentsFound = !directOnly && includeFunctionArguments && callers
      ? this.incoming('functionArguments', target.name) : [];
    const references = directOnly ? this.incoming('references', target.name)
      : localOnly ? this.incoming('references', target.name).filter(ref => ref.callKind !== 'ai-candidate')
      : [...this.incoming('references', target.name),
      ...(callers ? this.incoming('callbackRegistrations', target.name) : [])];
    const ai = !directOnly && target.kind === 'function' ? this.aiReplacements(references).targets : undefined;
    const targetsCache: RelationIndex['targets'] | undefined = this.pages ? new Map() : undefined;
    for (const row of argumentsFound.length ? [...references, ...argumentsFound] : references) {
      const ref = !directOnly ? row : callers ? this.directRelation(row, includeFunctionArguments) : this.directReference(row);
      if (!ref) continue;
      if (!ref.argument && ref.kind === 'call' && (ref.callKind === 'inferred' || ref.callKind === 'registered') && ai?.has(callbackTargetKey(ref))) continue;
      const variable = target.kind === 'variable';
      if (variable) {
        if (!ref.access || (filter !== 'all' && ref.access !== filter &&
          !(ref.access === 'readwrite' && (filter === 'read' || filter === 'write')))) continue;
      } else {
        if ((mode === 'callers' || mode === 'both') && (((ref.kind !== 'call' || !ref.access) && !ref.argument && ref.callKind !== 'registered') || target.kind !== 'function')) continue;
        if (ref.location.start === target.location.start && ref.location.uri === target.location.uri) continue;
      }
      const resolved = this.resolve(ref, targetsCache, directOnly);
      if (directOnly && callers && ref.kind === 'reference' && resolved.some(s => s.kind !== 'function')) continue;
      const matches = (s: SymbolRecord) => ids ? ids.has(s.id) : s.id === target.id || this.sameHeaderMember(target, s);
      const match = resolved.find(matches);
      if (!match) continue;
      const ownerId = variable ? ref.functionId ?? ref.ownerId : ref.ownerId;
      const owner = ownerId ? this.symbol(ownerId) : undefined;
      const linked = bind?.(ref, resolved, owner);
      if (linked === null || (linked && !matches(linked))) continue;
      const candidates = linked ? [linked] : resolved;
      const key = owner?.id ?? ref.id;
      const group = groups.get(key) ?? { key, symbol: owner, name: owner?.name ?? `${ref.name} (${ref.kind})`, kind: owner?.kind ?? target.kind, sites: [] };
      const conditional = candidates.some(s => s.conditions.length > 0);
      const headerStatic = candidates.some(s => s.storage === 'static' && s.location.uri !== ref.location.uri);
      const linkage=!linked && this.linkageUncertain(ref.location,match);
      const site=linkage?{...ref,inference:{expression:ref.inference?.expression??ref.name,evidence:ref.inference?.evidence??[],incomplete:true,reasons:[...new Set([...(ref.inference?.reasons??[]),'Build link membership is not verified across translation units'])]}}:ref;
      const relation = { ...site, access: variable ? ref.access : undefined,
        ambiguous: linkage || ref.callKind === 'inferred' || !!ref.argument?.inferred || !!ref.inference?.incomplete || !!ref.macroUncertain || ((!!ref.argument || ref.kind === 'call') && ref.conditions.length > 0) || candidates.length > 1 || conditional || headerStatic, candidates: candidates.map(s => s.id) };
      if (mode === 'references' && ref.kind === 'call') {
        // Only the original access distinguishes an unevaluated call expression from a call.
        if (!ref.access) relation.kind = 'reference';
        else if (target.kind === 'macro') relation.callKind = 'macro';
      }
      group.sites.push(relation);
      groups.set(key, group);
    }
    return [...groups.values()].sort((a, b) => a.name.localeCompare(b.name));
  }
  graph(id: string, mode: RelationMode, depth: number, expanded: Record<string, number> = {}, filter: AccessFilter = 'all', sort: CalleeSort = 'name', includeFunctionArguments = false, links?: GraphLinks, directOnly = false): GraphData | undefined {
    const rootSymbol = this.symbol(id);
    if (!rootSymbol) return undefined;
    if (rootSymbol.kind === 'variable' && (mode === 'callees' || mode === 'both')) mode = 'callers';
    const both = mode === 'both';
    const bind = links && rootSymbol.kind === 'function' && mode !== 'references'
      ? graphBindings(links, name => this.targetsFor(name, false)) : undefined;
    const options = { bind, directOnly };
    type Direction = Exclude<RelationMode, 'both'>;
    const pending: { node: GraphNode; levels: number; path: Set<string>; direction: Direction }[] = [];
    const make = (symbol: SymbolRecord | undefined, group: RelationGroup | undefined, key: string, remaining: number, path: Set<string>, direction: Direction): GraphNode => {
      const cycle = !!symbol && path.has(symbol.id) && !group?.definitionCandidates?.some(s => !path.has(s.id));
      const node: GraphNode = { key, symbolId: symbol?.id, name: symbol?.memberOf ? `${symbol.containerName}.${symbol.name}` : symbol?.name ?? group!.name,
        kind: symbol?.kind ?? group!.kind, location: symbol?.location ?? group!.sites[0].location,
        definition: symbol?.definition ?? (group?.sites.every(site => site.kind === 'declaration') ? false : undefined),
        callKind: group?.callKind,
        direction: both && key !== 'root' ? direction as 'callers' | 'callees' : undefined,
        containerName: symbol?.containerName,
        definitionCandidates: group?.definitionCandidates?.map(({ id, location, conditions, definition }) =>
          ({ id, location, conditions, definition, cycle: path.has(id) || undefined })),
        // Candidate IDs are resolver metadata; the view only needs ambiguity and actual sites.
        conditions: symbol?.conditions ?? [], sites: group?.sites.map(({ candidates, ...site }) => site) ?? [], children: [], cycle,
        expanded: false, ambiguous: group?.sites.some(s => s.ambiguous) ?? false };
      const levels = key in expanded ? expanded[key] : remaining;
      if (symbol && levels > 0 && !cycle && (direction !== 'callees' || symbol.kind === 'function')) {
        node.expanded = true;
        const nextPath = new Set(path).add(symbol.id);
        if (symbol.kind === 'function') for (const member of node.definitionCandidates ?? []) nextPath.add(member.id);
        pending.push({ node, levels, path: nextPath, direction });
      }
      return node;
    };
    const levels = Math.max(0, Math.min(8, depth));
    const root = make(rootSymbol, undefined, 'root', levels, new Set(), mode === 'both' ? 'callees' : mode);
    const callers: GraphNode[] | undefined = both ? [] : undefined;
    const graph: GraphData = { root, callers, truncated: false };
    let remaining = 299;
    // Fill each level before expanding its children. Share the root budget only
    // when both directions actually need it.
    for (let i = 0; i < pending.length; i++) {
      const { node, direction, levels, path } = pending[i];
      const children = (side: Direction) => {
        if (node.kind !== 'function')
          return this.relations(node.symbolId!, side, node === root ? filter : 'all', sort, includeFunctionArguments, false, { directOnly });
        const members = node.definitionCandidates?.filter(candidate => !candidate.cycle);
        if (side === 'callees') {
          const outgoing = (id: string) => this.relations(id, side, 'all', sort, includeFunctionArguments, false, options);
          if (!members) return groupCallees(outgoing(node.symbolId!));
          const targets = new Map<string, RelationGroup>();
          for (const member of members) for (const group of outgoing(member.id)) {
            const row = targets.get(group.key);
            if (!row) targets.set(group.key, group);
            else for (const site of group.sites) row.sites.push(site);
          }
          const groups = [...targets.values()];
          if (sort === 'name') groups.sort((a,b) => a.name.localeCompare(b.name));
          return groupCallees(groups, true);
        }
        // All members share a name. Scan incoming references once, including
        // sites that resolve only to a non-first file or build context.
        const groups = members
          ? this.incomingRelations(this.symbol(members[0].id)!, side, 'all', includeFunctionArguments, new Set(members.map(s => s.id)), false, options)
          : this.relations(node.symbolId!, side, 'all', sort, includeFunctionArguments, false, options);
        if (members && side === 'callers') {
          for (const group of groups) group.sites = uniqueSites(group.sites);
        }
        return groupCallers(groups);
      };
      const groups = children(direction);
      const incoming = node === root && callers ? children('callers') : [];
      const add = (items: RelationGroup[], output: GraphNode[], side: Direction, limit: number) => {
        const count = Math.min(items.length, limit);
        for (let n = 0; n < count; n++) {
          const child = items[n], key = both && node === root ? `${side}:${child.key}` : child.key;
          output.push(make(child.symbol, child, `${node.key}/${encodeURIComponent(key)}`, levels - 1, path, side));
        }
        remaining -= count;
        return items.length - count;
      };
      const omitted = add(groups, node.children, direction, remaining - Math.min(incoming.length, 149));
      const omittedCallers = callers ? add(incoming, callers, 'callers', remaining) : 0;
      if (omitted || omittedCallers) {
        graph.truncated = true;
        if (node === root) graph.omittedDirect = both ? { callers: omittedCallers, callees: omitted } : { [direction]: omitted };
        break;
      }
    }
    return graph;
  }
}
