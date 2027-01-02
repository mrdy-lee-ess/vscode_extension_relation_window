import { createHash } from 'node:crypto';
import type { createAnalyzer } from './analyzer';
import { AnalysisWorkBudget, defaultWorkLimits } from './analysis-budget';
import { BuildProfile, BuildFileSystem, fingerprintBuildInput, canonicalBuildUri, canUseCompileOptions } from './build-context';
import { FileAnalysis, fileKey } from './model';
import { preparePreprocessorContext, type PreparedOccurrence } from './preprocessor-context';
import { cIdentifierNames } from './c-tokens';
import { AnalysisCache } from './analysis-cache';
import { largeSourceReservation } from './source-encoding';
import { reviseAnalysis, type WorkerReferences } from './worker-references';
import { packRegistrations } from './registration-storage';

interface PreparedUnit { unit: string; source: FileAnalysis; dependencies: Map<string, FileAnalysis | undefined>; files: FileAnalysis[] }

// A later include can change unit-wide warnings without changing the context
// of an earlier header. Its derived facts also depend on those warnings.
function sameBuildNotices(issues: string[], notices: string[]) {
  const previous = issues.filter(issue =>
    /^(?:Build preprocessing:|Build options are incomplete|Macro analysis: Conditional include alternative limit)/.test(issue));
  return previous.length === notices.length && previous.every((issue, i) => issue === notices[i]);
}

// The parent has already received every write. This occurrence only needs
// definitions reachable from its own tokens, in their original order. Retain
// inherited input for the AI context and unknown includes for uncertainty.
function localTimeline(occurrence: PreparedOccurrence) {
  const events = occurrence.timeline;
  if (events.length < 1024) return;
  const names = cIdentifierNames(occurrence.maskedText);
  const bodies = new Map<string, Set<string>>();
  for (const { value } of events) if (value.kind === 'define' && value.macro.body) {
    const { name, body } = value.macro;
    let set = bodies.get(name);
    if (!set) bodies.set(name, set = new Set());
    set.add(body);
  }
  for (const name of names) for (const body of bodies.get(name) ?? []) {
    // Pasting can manufacture an identifier that never occurs as a token.
    if (body.includes('##')) return;
    for (const referenced of cIdentifierNames(body)) names.add(referenced);
  }
  occurrence.timeline = events.filter(({ inherited, value }) => inherited || value.kind === 'include' ||
    names.has(value.kind === 'define' ? value.macro.name : value.name));
}

// Only identifiers are namespaced. Source URIs and source offsets stay navigable.
export function contextualizeFacts(file: FileAnalysis, context: NonNullable<FileAnalysis['context']>): FileAnalysis {
  const prefix = file.uri;
  const mapped = new Map<object, object>();
  function visit(value: unknown, field = ''): unknown {
    if (typeof value === 'string') return !['text', 'uri', 'body', 'name'].includes(field) && (value.startsWith(prefix + '#') || value.startsWith(prefix + '@')) ? context.key + value.slice(prefix.length) : value;
    if (!value || typeof value !== 'object') return value;
    const known = mapped.get(value);
    if (known) return known;
    if (Array.isArray(value)) {
      const items = value.map(item => visit(item, field));
      const output = items.every((item, i) => item === value[i]) ? value : items;
      mapped.set(value, output);
      return output;
    }
    const object = value as Record<string, unknown>, result: Record<string, unknown> = {};
    let changed = false;
    for (const [key, part] of Object.entries(object)) {
      result[key] = visit(part, key);
      changed ||= result[key] !== part;
    }
    if (object.uri === file.uri && typeof object.start === 'number' && typeof object.end === 'number') {
      result.context = context.key;
      changed = true;
    }
    const output = changed ? result : object;
    mapped.set(object, output);
    return output;
  }
  return { ...visit(file) as FileAnalysis, context };
}
export class BuildAnalysis {
  constructor(private store?: WorkerReferences) {}
  private cache = new Map<string, PreparedUnit>();
  private preparationScope?: string;
  private lengthProfile?: string;
  private recordedLengths = new Map<string, number>();
  reusedUnits = 0;
  private hashes = new WeakMap<FileAnalysis, string>();
  private disk?: AnalysisCache;
  private restored = new Map<string, { raw: FileAnalysis; derived: FileAnalysis }>();
  async setCache(directory: string, key: string) {
    this.disk = await AnalysisCache.open(directory, fingerprintBuildInput([key, 'conditional-includes-v6']));
    this.restored.clear();
  }
  cachedDerived(files: FileAnalysis[], restoreLimited = false) {
    // prepare() can reload limited facts from disk even during a manual retry.
    if (this.disk?.workLimited && !restoreLimited) return;
    return this.disk?.matches(files.map(fileKey)) && files.every(file => this.restored.get(fileKey(file))?.raw === file)
      ? files.map(file => this.restored.get(fileKey(file))!.derived) : undefined;
  }
  async save(raw: FileAnalysis[], derived: FileAnalysis[], checkpoint?: () => void, shouldCancel?: () => boolean) {
    if (!this.disk || raw.length !== derived.length) return;
    const records = raw.map((file, n) => ({ raw: file, derived: derived[n], skip: true, expandMacros: file.expandMacros !== false, rebuildContext: true }));
    const reusable = new Set(records.filter(record => {
      const previous = this.restored.get(fileKey(record.raw));
      return previous?.raw === record.raw && previous.derived === record.derived;
    }).map(record => fileKey(record.raw)));
    const checkCancellation = () => {
      if (shouldCancel?.()) throw new Error('Build cache save cancelled');
    };
    const result = await this.disk.save(records, reusable, () => {
      checkpoint?.();
      checkCancellation();
    }, checkCancellation);
    // A caller may have unchanged syntax but a different target after a
    // callee edit. Reuse and restoration must refer to the same generation.
    if (result.saved) this.restored = new Map(records.map(record =>
      [fileKey(record.raw), { raw: record.raw, derived: record.derived }]));
    return result;
  }
  async prepare(parser: Awaited<ReturnType<typeof createAnalyzer>>, files: FileAnalysis[], profile: BuildProfile, budget: AnalysisWorkBudget,
    shouldCancel?: () => boolean, eligibleHeader: (uri: string) => boolean = () => true, scopeKey = '', memoryPressure?: (reserve?: number) => boolean,
    independentUnits?: (changed: ReadonlySet<string>) => ReadonlySet<string> | undefined): Promise<FileAnalysis[]> {
    const checkMemory = (chars = 0) => {
      if (memoryPressure?.(largeSourceReservation(chars)))
        throw new Error('Build preprocessing memory budget reached; relationships are unavailable.');
    };
    const sources = new Map(files.map(file => [canonicalBuildUri(file.uri), file])), result: FileAnalysis[] = [], next = new Map<string, PreparedUnit>();
    // A single preparation has exactly one source text and policy per URI.
    // Reuse syntax only for identical masks without macro-dependent signatures.
    const headers = new Map<string, FileAnalysis>();
    let headerChars = 0;
    const retainOccurrence = this.store && ((occurrence: PreparedOccurrence) => {
      localTimeline(occurrence);
      this.store!.retainTimeline(occurrence);
    });
    // Compiler line evidence belongs to a translation unit. Without the
    // exact dependency snapshot, conservatively invalidate all of it.
    const recorded = profile.observed && profile.conditionInputs?.length ? profile.conditionInputs : undefined;
    // Preserve the worker's published identity for its normal progressive budget.
    // Other budgets must not restore its derived records, even with identical syntax.
    const limits = budget.maximum;
    const customBudget = profile.observed && (!budget.progressive ||
      limits.functionWork !== defaultWorkLimits.functionWork || limits.projectWork !== defaultWorkLimits.projectWork);
    const configurationFingerprint = fingerprintBuildInput([profile.fingerprint, scopeKey, !!recorded,
      ...(customBudget ? [limits, budget.progressive] : [])]);
    // Bound repeated SDK header expansions in passive automatic builds only.
    const headerCharacters = profile.observed ? Math.min(65536, Math.floor(2_000_000 / profile.units.length)) : undefined;
    // An observed profile also fingerprints unrelated commands and input hashes.
    // Keep its full identity on published facts, but invalidate preparation by unit.
    const preparationScope = profile.observed
      ? fingerprintBuildInput([profile.id, profile.observedTarget, scopeKey, !!recorded, headerCharacters, limits, budget.progressive])
      : configurationFingerprint;
    if (this.preparationScope !== preparationScope) {
      this.clear();
      this.preparationScope = preparationScope;
    }
    // Header lengths belong to one recorded build. A new recording may
    // still share units whose own commands and dependencies have not changed.
    if (this.lengthProfile !== configurationFingerprint) {
      this.recordedLengths.clear();
      this.lengthProfile = configurationFingerprint;
    }
    const changed = new Set<string>(), matching = new Set<string>();
    for (const [uri, hash] of recorded ?? []) {
      const key = canonicalBuildUri(uri), file = sources.get(key);
      if (!file) { changed.add(key); continue; }
      let digest = this.hashes.get(file);
      if (!digest) {
        digest = createHash('sha256').update(file.text).digest('hex');
        this.hashes.set(file, digest);
      }
      if (digest !== hash) changed.add(key);
      else {
        matching.add(key);
        if (!this.recordedLengths.has(key)) this.recordedLengths.set(key, file.text.length);
      }
    }
    const unaffected = changed.size ? independentUnits?.(changed) : undefined;
    const getSource = (uri: string) => sources.get(canonicalBuildUri(uri));
    const unavailable = new Set(profile.unresolvedArtifacts?.map(uri => canonicalBuildUri(uri)));
    const availableHeader = (uri: string) => {
      const key = canonicalBuildUri(uri);
      return unavailable.has(key) ? undefined : sources.get(key);
    };
    // Manual profiles already bind artifact availability in the profile fingerprint.
    // Keep canonical keys in each unit, including missing include candidates. Reused units
    // can check identities directly without parsing the same header URI for every inclusion.
    const getDependency = (key: string) => profile.observed && unavailable.has(key) ? undefined : sources.get(key);
    const fs: BuildFileSystem = { readText: async uri => availableHeader(uri)?.text, list: async () => [] };
    this.reusedUnits = 0;
    for (const unit of profile.units) {
      if(unit.membership!=='included')continue;
      if (shouldCancel?.()) break;
      checkMemory();
      const source = getSource(unit.sourceUri); if (!source) continue;
      const evidence = unit.macroConditions || unit.emitted;
      const verified = !!evidence && matching.has(canonicalBuildUri(unit.sourceUri)) &&
        (!changed.size || unaffected?.has(unit.id) === true);
      const useOptions = canUseCompileOptions(unit);
      const macroConditions = verified && useOptions ? unit.macroConditions : undefined;
      const emitted = verified && useOptions ? unit.emitted : undefined;
      const tables = verified && useOptions ? unit.tables : undefined;
      const signature = profile.observed
        ? fingerprintBuildInput([unit.fingerprint, unit.status, useOptions, macroConditions, emitted, ...(tables ? [tables] : [])])
        : unit.fingerprint;
      const previous = this.cache.get(unit.id);
      if (previous?.unit === signature && previous.source === source && [...previous.dependencies].every(([uri, file]) => getDependency(uri) === file)) {
        this.reusedUnits++;
        // Do not mutate a published generation or materialize paged syntax tables.
        const current = previous.files[0]?.context?.configurationFingerprint === configurationFingerprint ? previous :
          { ...previous, files: previous.files.map(file => {
            this.restored.delete(fileKey(file));
            return reviseAnalysis(file, { context: { ...file.context!, configurationFingerprint } });
          }) };
        result.push(...current.files); next.set(unit.id, current); continue;
      }
      const effective = useOptions ? unit : { ...unit, macroActions: [], includeSearch: [], forcedInputs: [] };
      const prepared = await preparePreprocessorContext(effective, fs, source.text, {
        headerCharacters, macroConditions, emitted,
        recordedHeaderLength: recorded && changed.size ? uri => this.recordedLengths.get(canonicalBuildUri(uri)) : undefined,
        matchesRecordedInput: verified ? uri => matching.has(canonicalBuildUri(uri)) : undefined,
        workBudget: budget, shouldCancel, eligibleHeader, checkMemory, onOccurrence: retainOccurrence
      });
      if(!prepared.occurrences.length && !shouldCancel?.())throw new Error(prepared.issues.map(issue=>issue.message).join('; ') || 'No build preprocessing facts available');
      const output: FileAnalysis[] = [];
      const notices = [...new Set(prepared.issues.map(issue => issue.code === 'include-alternatives'
        ? `Macro analysis: ${issue.message}` : `Build preprocessing: ${issue.message}`))];
      if (unit.status !== 'resolved') notices.push(useOptions
        ? 'Build options are incomplete. Using explicit options with unverified GCC driver specs and system headers.'
        : 'Build options are incomplete; relationships may be incomplete.');
      for (const occurrence of prepared.occurrences) {
        if(occurrence.macrosOnly)continue;
        if (tables && occurrence.uri === unit.sourceUri) occurrence.tables = tables;
        if (occurrence.inactive.length === 1 && !occurrence.inactive[0].start &&
            occurrence.inactive[0].end === occurrence.text.length && occurrence.uri !== unit.sourceUri) continue;
        const original = getSource(occurrence.uri); if (!original) continue;
        checkMemory(original.text.length);
        // The site key survives edits. Saved decisions still depend on the
        // included files, compiler evidence and macros visible at this site.
        const preprocessingFingerprint = fingerprintBuildInput([signature, prepared.fingerprint, occurrence.entryEnvironmentFingerprint]);
        const context = { profileId: profile.id, unitId: unit.id, key: occurrence.key, configurationFingerprint, preprocessingFingerprint, prepared: occurrence };
        const restored = await this.disk?.restore(context.key, original.text, true, original.expandMacros !== false,
          original.analysisPolicy?.propagateCallbacks !== false, context);
        const compatible = restored?.raw.context && sameBuildNotices(restored.raw.issues, notices) &&
          (restored.raw.context === context || fingerprintBuildInput(restored.raw.context) === fingerprintBuildInput(context)) &&
          fingerprintBuildInput(restored.raw.analysisPolicy ?? null) === fingerprintBuildInput(original.analysisPolicy ?? null);
        const reusable = /\.h$/i.test(original.uri);
        const key = reusable && (!occurrence.inactive.length && occurrence.maskedText === occurrence.text
          ? original.uri : fingerprintBuildInput([original.uri, occurrence.maskedText, occurrence.inactive]));
        const header = key && headers.get(key);
        const file = compatible ? restored.raw : header ? contextualizeFacts(header, context)
          : parser.analyze(original.uri, original.text, true, original.analysisPolicy, context, undefined,
            key ? syntax => {
              headers.set(key, syntax);
              headerChars += syntax.text.length;
              for (const [old, previous] of headers) {
                if (headerChars <= 2_000_000) break;
                headerChars -= previous.text.length;
                headers.delete(old);
              }
            } : undefined, original);
        if (compatible) {
          // JSON duplicates include timelines. Reuse the equivalent in-memory
          // context after validation so headers keep their shared macro events.
          if (restored.derived.context === restored.raw.context) restored.derived.context = context;
          restored.raw.context = context;
        } else this.restored.delete(context.key);
        file.issues = [...new Set([...file.issues, ...notices])];
        if(occurrence.uri!==unit.sourceUri&&!file.symbols.length&&!file.references.length&&!file.includes.length)continue;
        const retained = this.store ? this.store.retain(packRegistrations(file)) : file;
        if (compatible) {
          const derived = this.store ? this.store.retain(restored.derived) : restored.derived;
          this.restored.set(context.key, { raw: retained, derived });
        }
        output.push(retained);
      }
      const dependencies = new Map<string, FileAnalysis | undefined>();
      for (const dependency of prepared.dependencies) {
        const key = canonicalBuildUri(dependency.uri);
        dependencies.set(key, getDependency(key));
      }
      const entry = { unit: signature, source, dependencies, files: output };
      // The automatic cap is fixed for this profile. Even the first over-budget
      // header is a tracked dependency. Transient work limits still require a retry.
      const transient = prepared.issues.some(i => i.code !== 'automatic-header-limit' && /limit|cancelled/.test(i.code));
      if (!shouldCancel?.() && !transient) next.set(unit.id, entry);
      result.push(...output);
    }
    this.cache = next;
    const active=new Set(result.map(fileKey));for(const key of this.restored.keys())if(!active.has(key))this.restored.delete(key);
    return [...new Map(result.map(file => [fileKey(file), file])).values()];
  }
  clear() { this.cache.clear(); this.restored.clear(); this.recordedLengths.clear(); }
}
