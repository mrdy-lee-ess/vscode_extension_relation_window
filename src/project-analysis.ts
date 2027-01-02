import { hasWorkerSymbolPages, retainReparsedAnalysis, reviseAnalysis, workerSymbolPageSize } from './worker-references';
import { registrationField } from './registration-storage';
import { normalizeGuardedBraces } from './split-statements';
import { AnalysisWorkBudget } from './analysis-budget';
import { FileAnalysis, FlowExpression, FlowProgram, GlobalInitializer, Location, MacroBranch, MacroDefinition, PreprocessorEvent, ReferenceRecord, SymbolRecord, fileKey, locationKey, symbolRevision } from './model';
import { identifier, joinTokens, locationIn, tokenizeC } from './c-tokens';
import { fitsInitializer, MacroChoice, MacroExpander, macroMemoryLimit } from './macro-expansion';
import { combineBranches, guardAt, hasNonGuardCondition, outsideBranches } from './preprocessor-branches';
import { signatureSource } from './signature-macros';
import { includeSuffix } from './include-path';

type Analyze = (uri: string, text: string, skip?: boolean) => FileAnalysis;
interface Event {
  offset: number; value: PreprocessorEvent; lookup?: (name: string) => PreprocessorEvent[];
  block?: { file: FileAnalysis; start: number; end: number };
}
interface IndexedDirective { file: FileAnalysis; position: number; directive: PreprocessorEvent }
// Keep an index into a paged header. Holding each directive would retain
// its decoded macro body and branch metadata for the entire project pass.
class HeaderDirective implements IndexedDirective {
  constructor(readonly file: FileAnalysis, readonly position: number) {}
  get directive() { return this.file.preprocessor![this.position]; }
}
interface IncludeSummary {
  files: Map<FileAnalysis, number>; mayUndef: Map<string, boolean>; missing: IndexedDirective[]; opaque?: boolean;
}
interface Cached { raw: FileAnalysis; paths: string; dependencies: Set<FileAnalysis>; result: FileAnalysis; analyzeCallbacks: boolean }
const caches = new WeakMap<Analyze, Map<string, Cached>>();
const bindingCaches = new WeakMap<Analyze, Map<string, { raw: FileAnalysis; names: string; paths: string; dependencies: Set<FileAnalysis>; fallbacks?: Map<string, string[]>; result: FileAnalysis }>>();
// A build pass over a few contextualized files must not evict the basic
// index of the same workspace. Release both with the analyzer's other caches.
const buildBindings: typeof bindingCaches = new WeakMap();
export function clearMacroCache(analyze: Analyze) { caches.delete(analyze); bindingCaches.delete(analyze); buildBindings.delete(analyze); }
const includeLimit = 'Macro include traversal limit reached; call relationships may be incomplete';
const eventLimit = 'Macro include/event limit reached';
const candidateLimit = 'Macro definition candidate limit reached (40,000 events per name)';
const maxMacroEvents = 40_000;
const macroCancelled = 'Macro analysis cancelled; call relationships may be incomplete.';
const macroWorkLimit = 'Macro analysis work limit reached; some calls remain unexpanded';
const unknownInclude = 'Macro definition lookup includes unavailable or opaque headers';
function includeLookup(files: Map<string, FileAnalysis>) {
  const once = new Set<FileAnalysis>();
  const byName = new Map<string, string[]>(), guards = new Set<string>();
  for (const [uri, file] of files) {
    const name = uri.split('/').pop()!, paths = byName.get(name) ?? [];
    paths.push(uri); byName.set(name, paths);
    if (file.guard) guards.add(file.guard.name);
    if (file.text.includes('pragma')) {
      const trivia = /\s+|\/\/[^\n]*|\/\*[\s\S]*?\*\//y;
      let start = 0;
      while (trivia.test(file.text)) start = trivia.lastIndex;
      if (/^#[ \t]*pragma[ \t]+once\b/.test(file.text.slice(start))) once.add(file);
    }
  }
  // Stable candidate order keeps branch labels and macro origins reproducible.
  for (const paths of byName.values()) if (paths.length > 1) paths.sort();
  // This lookup belongs to one file set. Consumers of a shared header
  // resolve the same directive against the same source URI.
  const resolved = new WeakMap<PreprocessorEvent, { uri: string; paths: string[] }>();
  function includeMatches(current: FileAnalysis, event: Extract<PreprocessorEvent,{kind:'include'}>) {
    const cached = resolved.get(event);
    if (cached?.uri === current.uri) return cached.paths;
    const relative = new URL(event.path, current.uri).href;
    const suffix = includeSuffix(event.path);
    const paths = !event.system && files.has(relative) ? [relative] : (byName.get(encodeURIComponent(suffix.split('/').pop()!)) ?? []).filter(uri => decodeURIComponent(uri).endsWith('/' + suffix));
    resolved.set(event, { uri: current.uri, paths });
    return paths;
  }
  const opaqueFiles = new Map<FileAnalysis, boolean>();
  function isOpaque(file: FileAnalysis) {
    let opaque = opaqueFiles.get(file);
    if (opaque === undefined) {
      opaque = /^[\t ]*#[\t ]*(?:pragma[\t ]+(?:push_macro|pop_macro)|include_next)\b/m.test(file.text);
      opaqueFiles.set(file, opaque);
    }
    return opaque;
  }
  // Different include paths can reach the same large platform headers.
  // Index each header once. Each path only needs its own traversal order.
  const directives = new Map<string, IndexedDirective[]>();
  const headers = new Map<FileAnalysis, { targets: Set<string>; mayUndef: Map<string, boolean>; missing: IndexedDirective[]; opaque: boolean; tableStart: number }>();
  function indexHeader(file: FileAnalysis) {
    const cached = headers.get(file);
    if (cached) return cached;
    const targets = new Set<string>(), mayUndef = new Map<string, boolean>(), missing: IndexedDirective[] = [];
    let tableStart = 0;
    const paged = Object.getOwnPropertyDescriptor(file, 'preprocessor')?.get;
    for (const [position, directive] of (file.preprocessor ?? []).entries()) {
      if (directive.kind === 'include') {
        tableStart = position + 1;
        const matches = includeMatches(file, directive);
        if (!matches.length) missing.push({ file, position, directive });
        for (const uri of matches) targets.add(uri);
      } else {
        const name = directive.kind === 'define' ? directive.macro.name : directive.name;
        if (guards.has(name)) {
          tableStart = position + 1;
          mayUndef.set(name, directive.kind === 'undef' || !!mayUndef.get(name));
        }
        const entries = directives.get(name) ?? [];
        entries.push(paged ? new HeaderDirective(file, position) : { file, position, directive });
        directives.set(name, entries);
      }
    }
    const result = { targets, mayUndef, missing, opaque: isOpaque(file), tableStart };
    headers.set(file, result);
    return result;
  }
  const closures = new Map<string, IncludeSummary>();
  function closure(matches: string[], stop: () => boolean) {
    const key = matches.join('\n'), cached = closures.get(key);
    if (cached) return cached;
    const summary: IncludeSummary = { files: new Map(), mayUndef: new Map(), missing: [] };
    const pending = new Set(matches);
    for (const uri of pending) {
      if (stop()) return;
      const header = files.get(uri)!;
      summary.files.set(header, summary.files.size);
      const info = indexHeader(header);
      for (const target of info.targets) pending.add(target);
      for (const [name, reset] of info.mayUndef) summary.mayUndef.set(name, reset || !!summary.mayUndef.get(name));
      for (const item of info.missing) summary.missing.push(item);
      summary.opaque ||= info.opaque;
    }
    closures.set(key, summary);
    return summary;
  }
  return { files, includeMatches, guards, indexHeader, directives, closure, once, isOpaque };
}
// Conditional expressions need transitive dependencies only for names they
// actually read. Most definitions in a device header never affect a branch.
interface BranchBinding {
  version: number;
  pending?: MacroDefinition[];
  dependencies?: Set<string>;
  opaque?: boolean;
}
function resolveBranchBinding(binding: BranchBinding) {
  if (!binding.pending) return;
  for (const macro of binding.pending) {
    const tokens = tokenizeC(macro.body, () => macro.location);
    if (tokens.some(token => token.text === '#' || token.text === '##')) {
      binding.opaque = true;
      break;
    }
    for (const { text } of tokens) if (identifier.test(text) && !macro.parameters?.includes(text) && text !== macro.variadic)
      (binding.dependencies ??= new Set()).add(text);
  }
  binding.pending = undefined;
}
function timeline(file: FileAnalysis, includes: ReturnType<typeof includeLookup>, issues: Set<string>, dependencies: Set<FileAnalysis>, memoryPressure?: () => boolean, shouldCancel?: () => boolean, referenceNames?: Set<string>, joinCandidates = false): Event[] {
  if (file.context) { dependencies.add(file); return file.context.prepared.timeline; }
  const { files, includeMatches, guards, indexHeader, directives, closure, once, isOpaque } = includes;
  let expandedCandidates = false;
  const result: Event[] = [];
  const visitedOnce = new Map<FileAnalysis, MacroBranch[][]>();
  // Keep at most one proof per guard. An empty path holds everywhere,
  // undefined means it may be defined but no specific path is known.
  const guardPaths = new Map<string, MacroBranch[] | undefined>();
  function guardedOn(name: string, path: MacroBranch[]) {
    return guardPaths.get(name)?.every(old => path.some(b => b.key === old.key && b.value === old.value));
  }
  function joinGuards(summary: IncludeSummary) {
    // A possible #define cannot undo an earlier definition. Any possible
    // #undef in a candidate or its transitive includes invalidates the proof.
    for (const [name, reset] of summary.mayUndef)
      if (reset || !guardPaths.has(name)) guardPaths.set(name, undefined);
  }
  const bindings = new Map<string, BranchBinding>(), equivalent = new Map<string, string>();
  let bindingVersion = 0, branchId = 0, opaqueEnvironment = false;
  function identity(branch: MacroBranch, identities: Map<string, string>) {
    const previous = identities.get(branch.key);
    if (previous) return previous;
    const local = () => `branch:${++branchId}`;
    if (opaqueEnvironment || referenceNames) { const key = local(); identities.set(branch.key, key); return key; }
    const text = branch.condition.replace(/^else of /, '').replace(/^#\s*elif/, '#if');
    const tokens = tokenizeC(text, locationIn(text, '')), names = [...new Set(tokens.slice(2).filter(token => identifier.test(token.text)).map(token => token.text))];
    // Repeated alias conditions share a choice only while every transitive
    // definition is unchanged. Pasting and dynamic builtins remain opaque.
    const dependencies = new Set(names);
    let opaque = false;
    for (const name of dependencies) {
      const binding = bindings.get(name);
      if (binding) resolveBranchBinding(binding);
      if (dependencies.size > 256 || name.startsWith('__') || binding?.opaque) { opaque = true; break; }
      for (const dependency of binding?.dependencies ?? []) {
        dependencies.add(dependency);
        if (dependencies.size > 256) { opaque = true; break; }
      }
      if (opaque) break;
    }
    const signature = opaque ? undefined : JSON.stringify([tokens.map(token => token.text), [...dependencies].sort().map(name => [name, bindings.get(name)?.version ?? 0])]);
    const key = signature === undefined ? local() : equivalent.get(signature) ?? local();
    if (signature !== undefined) equivalent.set(signature, key);
    identities.set(branch.key, key); return key;
  }
  let visits = 0;
  let definitionRevision = 0;
  const lastDefinitions = new Map<string, string>(), completedIncludes = new Map<string, number>();
  // At the depth boundary a chain of empty forwarding headers can still
  // preserve earlier definitions. Track the entire proof for invalidation.
  function canSkipTail(first: FileAnalysis) {
    const pending = new Set([first]);
    for (const header of pending) {
      dependencies.add(header);
      if (++visits > 40_000 || shouldCancel?.() || isOpaque(header)) return false;
      for (const event of header.preprocessor ?? []) {
        if (event.kind !== 'include' || ++visits > 40_000) return false;
        const targets = includeMatches(header, event);
        if (targets.length !== 1) return false;
        pending.add(files.get(targets[0])!);
      }
    }
    return true;
  }
  function visit(current: FileAnalysis, offset: number | undefined, stack: Set<string>, inherited: string[], inheritedBranches: MacroBranch[] = []) {
    if (shouldCancel?.()) { issues.add(macroCancelled); return; }
    if (issues.has(macroMemoryLimit) || issues.has(eventLimit)) return;
    if ((visits & 255) === 0 && memoryPressure?.()) { issues.add(macroMemoryLimit); return; }
    if (visits > 40_000) return;
    dependencies.add(current);
    if (once.has(current)) {
      const paths = visitedOnce.get(current) ?? [];
      if (paths.some(path => path.every(old => inheritedBranches.some(b => b.key === old.key && b.value === old.value)))) return;
      paths.push(inheritedBranches); visitedOnce.set(current, paths);
    }
    const includeKey = referenceNames ? current.uri + '\n' + inherited.join('\n') : undefined;
    // Basic binding needs definition identities, not repeated token streams.
    // Reuse an include only in the same conditional context and while tracked
    // definitions/guards have not changed. Full expansion keeps its own walk.
    if (includeKey && completedIncludes.get(includeKey) === definitionRevision) return;
    if (++visits > 40_000) { issues.add(includeLimit); return; }
    const visitId = String(visits), identities = new Map<string, string>();
    const guarded = current.guard && guardedOn(current.guard.name, inheritedBranches);
    if (guarded && current.guard!.end === undefined) return;
    const optionalGuard = current.guard && guardPaths.has(current.guard.name) ? current.guard : undefined;
    if (stack.has(current.uri)) return;
    if (stack.size >= 64) {
      issues.add(canSkipTail(current) ? 'Macro include/event limit reached (include depth)' : includeLimit);
      return;
    }
    if (result.length >= maxMacroEvents) { issues.add(eventLimit); return; }
    if (isOpaque(current)) { opaqueEnvironment = true; if (referenceNames) issues.add(unknownInclude); }
    const next = new Set(stack).add(current.uri);
    // Adjacent definitions in a conditional arm share parser arrays. The
    // inherited path and branch identity namespace are local to this visit.
    function scope(event: PreprocessorEvent, guard: FileAnalysis['guard'], key: (branch: MacroBranch) => string) {
      const optional = guard && optionalGuard;
      const conditions = [...inherited, ...(optional ? [optional.condition] : []),
        ...event.conditions.filter((condition, i) => i > 0 || condition !== guard?.condition)];
      const branches = combineBranches(inheritedBranches, [
        ...(optional ? [{key:`${visitId}:guard`,value:true,condition:optional.condition}] : []),
        ...(event.branches ?? []).filter((branch, i) => i > 0 || branch.condition !== guard?.condition)
          .map(branch => ({...branch, key: key(branch)}))]);
      return { event, guard, conditions, branches };
    }
    const branchKey = (branch: MacroBranch) => identity(branch, identities);
    let arm: ReturnType<typeof scope> | undefined;
    const stream = current.preprocessor ?? [];
    if (!referenceNames && offset !== undefined && stream.length >= 1024 && !guarded &&
        !current.guard && !inheritedBranches.length && stream.every(d => d.kind !== 'include' && !d.branches?.length)) {
      const info = indexHeader(current);
      // One very long write stream for a single name is not a compact
      // register block. Keep the per-lookup replay bound in that case.
      if (stream.length > maxMacroEvents) {
        const counts = new Map<string, number>();
        for (const d of stream) {
          if (d.kind === 'include') continue;
          const name = d.kind === 'define' ? d.macro.name : d.name;
          const count = (counts.get(name) ?? 0) + 1;
          if (count > maxMacroEvents) { issues.add(eventLimit); return; }
          counts.set(name, count);
        }
      }
      for (const name of info.mayUndef.keys()) {
        const last = directives.get(name)!.filter(item => item.file === current).at(-1)!;
        if (last.directive.kind === 'define') guardPaths.set(name, []); else guardPaths.delete(name);
      }
      opaqueEnvironment = true;
      result.push({ offset, value: stream[0], block: { file: current, start: 0, end: stream.length }, lookup: name =>
        (directives.get(name) ?? []).filter(item => item.file === current).map(item => item.directive) });
      return;
    }
    // Keep a range for adjacent directives under one condition. Index lookup
    // happens after token pasting, so generated names remain discoverable.
    let range: { file: FileAnalysis; start: number; end: number; scope: object } | undefined;
    const indexed = !referenceNames && offset !== undefined && stream.length >= 64 ? indexHeader(current) : undefined;
    for (const [position, event] of stream.entries()) {
      if (guarded && event.location.start < current.guard!.end!) continue;
      if (shouldCancel?.()) { issues.add(macroCancelled); break; }
      if (issues.has(macroMemoryLimit) || issues.has(eventLimit)) break;
      if ((result.length & 255) === 0 && memoryPressure?.()) { issues.add(macroMemoryLimit); break; }
      if (visits > 40_000) break;
      if (result.length >= maxMacroEvents) { issues.add(eventLimit); break; }
      // In an opaque environment branch identities are local to this visit.
      // Only defer the tail after all includes and guard writes have run.
      // Reuse prefix branch identities and apply the guard per directive:
      // a postlude outside the guard still runs on subsequent inclusions.
      if (indexed && opaqueEnvironment && position === indexed.tableStart &&
          stream.length - position >= 64 && stream.length <= maxMacroEvents) {
        const block = { file: current, start: position, end: stream.length };
        const tableKey = (branch: MacroBranch) => identities.get(branch.key) ?? `${visitId}:table:${branch.key}`;
        result.push({ offset: offset!, value: event, block, lookup: name => (directives.get(name) ?? [])
          .filter(item => item.file === current && item.position >= block.start)
          .flatMap<PreprocessorEvent>(({directive}) => {
            const { conditions, branches } = scope(directive, guardAt(current.guard, directive.location.start), tableKey);
            if (!branches) return [];
            return directive.kind === 'define' ? {...directive, conditions, branches,
              macro: {...directive.macro, conditions, branches}} : {...directive, conditions, branches};
          }) });
        break;
      }
      const name = event.kind === 'define' ? event.macro.name : event.kind === 'undef' ? event.name : undefined;
      if (referenceNames && name && !referenceNames.has(name) && !guards!.has(name)) continue;
      const eventGuard = guardAt(current.guard, event.location.start);
      if (!arm || arm.guard !== eventGuard || arm.event.conditions !== event.conditions || arm.event.branches !== event.branches) {
        arm = scope(event, eventGuard, branchKey);
      }
      const { conditions, branches } = arm;
      if (!branches) continue;
      if (event.kind !== 'include') {
        if (referenceNames) {
          const identity = `${current.uri}:${event.location.start}:${event.kind}:${conditions.join('|')}`;
          if (lastDefinitions.get(name!) !== identity) { lastDefinitions.set(name!, identity); definitionRevision++; }
        }
        if (!opaqueEnvironment && !referenceNames) {
          const name = event.kind === 'define' ? event.macro.name : event.name;
          // Conditional writes join the previous definitions. Only a definite
          // overwrite or undef can discard them, including pending bodies.
          const binding: BranchBinding = (branches.length ? bindings.get(name) : undefined) ?? { version: 0 };
          binding.version = ++bindingVersion;
          if (event.kind === 'define' && !binding.opaque) (binding.pending ??= []).push(event.macro);
          bindings.set(name, binding);
        }
        if (guards.has(name!)) {
          if (event.kind === 'undef') {
            if (!conditions.length) guardPaths.delete(name!);
            else if (guardPaths.has(name!)) guardPaths.set(name!, undefined);
          } else if (!guardedOn(name!, branches)) {
            // A direct definition in its own #ifndef also proves the guard
            // on the skipped path, where it was already defined.
            const ownGuard = eventGuard?.name === name && event.conditions.length === 1;
            guardPaths.set(name!, ownGuard ? inheritedBranches : branches);
          }
        }
        if (referenceNames && !referenceNames.has(name!)) continue;
        if (indexed) {
          if (range && range.end === position && range.scope === arm) { range.end++; continue; }
          const block = range = { file: current, start: position, end: position + 1, scope: arm };
          result.push({offset: offset!, value:event, block, lookup: name => (directives.get(name) ?? [])
            .filter(item => item.file === current && item.position >= block.start && item.position < block.end)
            .map(({directive}) => directive.kind === 'define' ? {...directive, conditions, branches,
              macro:{...directive.macro, conditions, branches}} : {...directive,conditions,branches})});
          continue;
        }
        result.push({ offset: offset ?? event.location.start, value: event.kind === 'define'
          ? { ...event, conditions, branches, macro: { ...event.macro, conditions, branches } } : { ...event, conditions, branches } });
        continue;
      }
      const matches = includeMatches(current, event);
      if (!matches.length) {
        opaqueEnvironment = true;
        if (referenceNames) {
          for (const name of referenceNames) if (lastDefinitions.get(name) !== 'unknown') { lastDefinitions.set(name, 'unknown'); definitionRevision++; }
          result.push({offset:offset??event.location.start,value:{...event,conditions,branches:[...branches,{key:`${visitId}:missing:${event.location.start}`,value:true,condition:`Unknown header: ${event.path}`} ]}});
        }
      }
      if (matches.length > 1) {
        const summary = closure(matches, () => {
          if (shouldCancel?.()) { issues.add(macroCancelled); return true; }
          if (memoryPressure?.()) { issues.add(macroMemoryLimit); return true; }
          return false;
        });
        if (!summary) break;
        const order = summary.files;
        const byTraversal = (a: IndexedDirective, b: IndexedDirective) => order.get(a.file)! - order.get(b.file)! || a.position - b.position;
        // A joined include cannot represent a skipped guard body followed by
        // active directives. Keep the exact walk for such paths on retry.
        const joinOnRetry = joinCandidates && order.size <= 32 && ![...order.keys()].some(header =>
          visitedOnce.has(header) || header.guard && guardedOn(header.guard.name, branches));
        if (!referenceNames && (joinOnRetry || order.size > 32 || [...order.keys()].some(header => (header.preprocessor?.length ?? 0) > 1024))) {
          // Without a selected build, nested candidate headers may form an
          // exponential number of paths. Join possible writes by name. Keep
          // local updates ordered, including undef after the include.
          for (const header of order.keys()) dependencies.add(header);
          joinGuards(summary);
          opaqueEnvironment = true;
          result.push({ offset: offset ?? event.location.start, value: event, lookup: name =>
            (directives.get(name) ?? []).filter(item => order.has(item.file)).sort(byTraversal).map(item => item.directive) });
          continue;
        }
        if (referenceNames) {
          for (const header of order.keys()) dependencies.add(header);
          if (summary.opaque) issues.add(unknownInclude);
          joinGuards(summary);
          // Filter before replay, preserving the original breadth-first order
          // of possible definitions, undefinitions and missing headers.
          // Every candidate write is conditional. One missing directive keeps
          // the same unknown binding as the full stream of missing headers.
          const relevant = summary.missing.slice(-1);
          for (const name of referenceNames) for (const item of directives.get(name) ?? []) {
            if (!order.has(item.file)) continue;
            if (result.length + relevant.length >= maxMacroEvents) { issues.add(eventLimit); return; }
            relevant.push(item);
          }
          relevant.sort(byTraversal);
          for (const { directive } of relevant) {
            const condition=`Header candidates for ${event.path}`;
            const selected=[...branches,{key:`${visitId}:candidates:${event.location.start}`,value:true,condition}];
            const conditionsWithHeader=[...conditions,condition,...directive.conditions];
            result.push({offset:offset??event.location.start,value:directive.kind==='define'
              ? {...directive,conditions:conditionsWithHeader,branches:selected,macro:{...directive.macro,conditions:conditionsWithHeader,branches:selected}}
              : {...directive,conditions:conditionsWithHeader,branches:directive.kind==='include'?[...selected,{key:`${visitId}:unknown:${directive.location.uri}:${directive.location.start}`,value:true,condition:`Unknown header: ${directive.path}`}]:selected}});
          }
          definitionRevision++; continue;
        }
        expandedCandidates = true;
      }
      for (const [candidate, uri] of matches.entries()) {
        const selected = [...branches];
        // A balanced choice tree keeps one exclusive header path logarithmic
        // even when a source folder contains many platform implementations.
        for (let start = 0, end = matches.length; end - start > 1;) {
          const middle = (start + end) >>> 1, value = candidate < middle;
          selected.push({key: `${visitId}:include:${event.location.start}:${start}:${end}`, value,
            condition: `Header candidates for ${event.path}: ${value ? start + 1 : middle + 1}..${value ? middle : end}`});
          if (value) end = middle; else start = middle;
        }
        visit(files.get(uri)!, offset ?? event.location.start, next, matches.length > 1 ? [...conditions, `Header candidate: ${uri}`] : conditions, selected);
      }
    }
    if (includeKey) completedIncludes.set(includeKey, definitionRevision);
  }
  visit(file, undefined, new Set(), []);
  // Many individually small candidate sets can exhaust the event budget
  // together. Replay once with the same conservative join as large sets so a
  // later local #undef or redefinition still takes effect.
  if (!joinCandidates && expandedCandidates && result.length >= maxMacroEvents && issues.size === 1 && issues.has(eventLimit)) {
    issues.delete(eventLimit);
    result.length = 0;
    return timeline(file, includes, issues, dependencies, memoryPressure, shouldCancel, undefined, true);
  }
  return result;
}
export function environment(events: Event[], issues: Set<string>, bindingsOnly = false, indexedNames?: { has(name: string): boolean; get?(name: string): IndexedDirective[] | undefined }) {
  if (events.some(e => e.lookup)) {
    const local = new Map<string, number[]>(), shared: number[] = [], blocks = new Map<FileAnalysis, number[]>();
    const unknown = events.some(event => !event.lookup && event.value.kind === 'include');
    for (const [pos, item] of events.entries()) {
      const d = item.value;
      if (item.block && indexedNames?.get) {
        const positions = blocks.get(item.block.file);
        if (positions) positions.push(pos); else blocks.set(item.block.file, [pos]);
        continue;
      }
      if (item.lookup || d.kind === 'include') { shared.push(pos); continue; }
      const name = d.kind === 'define' ? d.macro.name : d.name;
      const list = local.get(name) ?? []; list.push(pos); local.set(name, list);
    }
    const byName = new Map<string, (name: string, offset: number) => MacroChoice[]>();
    return (name: string, offset: number): MacroChoice[] => {
      if (issues.has(candidateLimit)) return [];
      if (indexedNames && !unknown && !local.has(name) && !indexedNames.has(name)) return [];
      let found = byName.get(name);
      if (!found) {
        const relevant: Event[] = [];
        const positions = [...(local.get(name) ?? []), ...shared];
        if (blocks.size) {
          // indexHeader appends one contiguous, source-ordered run per file.
          // Find the first write in each range without scanning an entire
          // repeated table for every inclusion before the replay limit.
          const writes = indexedNames!.get!(name) ?? [];
          for (let first = 0; first < writes.length;) {
            const file = writes[first].file;
            let end = first + 1;
            while (end < writes.length && writes[end].file === file) end++;
            for (const pos of blocks.get(file) ?? []) {
              const block = events[pos].block!;
              let low = first, high = end;
              while (low < high) {
                const mid = (low + high) >>> 1;
                if (writes[mid].position < block.start) low = mid + 1; else high = mid;
              }
              if (low < end && writes[low].position < block.end) positions.push(pos);
            }
            first = end;
          }
        }
        for (const pos of positions.sort((a, b) => a - b)) {
          const item = events[pos];
          const writes = item.lookup?.(name);
          // A single joined include can replay many writes. Bound the
          // expanded stream before cloning any of the overflowing block.
          if (relevant.length + (writes?.length ?? 1) > maxMacroEvents) {
            issues.add(candidateLimit);
            return [];
          }
          if (!writes) { relevant.push(item); continue; }
          for (const d of writes) {
            const value = item.value.kind === 'include' ? { ...d, branches: [{key: 'header:' + pos, value: true, condition: 'Header candidate: ' + d.location.uri}] } : d;
            relevant.push({offset: item.offset, value});
          }
        }
        found = environment(relevant, issues); byName.set(name, found);
      }
      return found(name, offset);
    };
  }
  const definitions = new Map<string, { events: number[]; choices: MacroChoice[]; applied: number; unknownApplied: number }>();
  const unknown: number[] = [];
  const empty = () => ({ events: [] as number[], choices: [] as MacroChoice[], applied: 0, unknownApplied: 0 });
  for (const [i, event] of events.entries()) {
    if (event.value.kind === 'include') { unknown.push(i); continue; }
    const name = event.value.kind === 'define' ? event.value.macro.name : event.value.name;
    let entry = definitions.get(name);
    if (!entry) definitions.set(name, entry = empty());
    entry.events.push(i);
  }
  // Each conditional missing header replaces the same "unknown" choice
  // until the next local definition. Full expansion needs every branch.
  const skipUnknown = bindingsOnly && unknown.every(i => events[i].value.branches?.length);
  return (name: string, offset: number) => {
    let entry = definitions.get(name);
    if (!entry) { if (!unknown.length) return []; definitions.set(name, entry = empty()); }
    // A lookup can move backwards during argument prescan. Replay both streams
    // only if it actually crossed an event that was already applied.
    if (events[entry.events[entry.applied - 1]]?.offset > offset || events[unknown[entry.unknownApplied - 1]]?.offset > offset) {
      entry.choices = []; entry.applied = 0; entry.unknownApplied = 0;
    }
    while (true) {
      const local = entry.events[entry.applied] ?? Infinity, shared = unknown[entry.unknownApplied] ?? Infinity;
      if (skipUnknown && shared < local && events[shared].offset <= offset) {
        let low = entry.unknownApplied, high = unknown.length;
        while (low + 1 < high) {
          const mid = (low + high) >>> 1;
          if (unknown[mid] < local && events[unknown[mid]].offset <= offset) low = mid;
          else high = mid;
        }
        entry.unknownApplied = low;
      }
      const next = events[local < shared ? local : unknown[entry.unknownApplied]];
      if (!next || next.offset > offset) break;
      if (local < shared) entry.applied++; else entry.unknownApplied++;
      const event = next.value;
      const branches = event.branches ?? [];
      const previous = entry.choices.length ? entry.choices : [{branches: []}];
      if (bindingsOnly) {
        const macro = event.kind === 'define' ? event.macro : undefined;
        // Basic navigation needs possible definition identities, not every
        // boolean environment. Conditional writes conservatively join;
        // unconditional define/undef replaces the previous binding.
        const same = previous.findIndex(choice => choice.macro?.location.uri === macro?.location.uri && choice.macro?.location.start === macro?.location.start);
        entry.choices = !branches.length ? [{macro,branches}] : same < 0 ? [...previous,{macro,branches}]
          : event.kind === 'include' ? previous.map((choice,n)=>n===same?{macro,branches}:choice) : previous;
        continue;
      }
      const write = {macro: event.kind === 'define' ? event.macro : undefined, branches};
      if (!branches.length) { entry.choices = [write]; continue; }
      const header = branches[0]?.key.startsWith('header:');
      const writes: MacroChoice[] = [write];
      if (header) {
        // Each joined write moves its origin to the front while keeping the
        // earliest witness for duplicate origins. Fold consecutive visible
        // header writes in reverse order, stopping before an unknown include.
        const boundary = unknown[entry.unknownApplied] ?? Infinity;
        while (entry.applied < entry.events.length && entry.events[entry.applied] < boundary) {
          const next = events[entry.events[entry.applied]], directive = next.value;
          if (next.offset > offset || !directive.branches?.[0]?.key.startsWith('header:')) break;
          writes.push({ macro: directive.kind === 'define' ? directive.macro : undefined, branches: directive.branches });
          entry.applied++;
        }
        writes.reverse();
      }
      const joined = header || previous.some(c => c.branches[0]?.key.startsWith('joined:'));
      const choices: MacroChoice[] = [...writes, ...(joined ? previous :
        previous.flatMap(choice => outsideBranches(choice.branches, branches).map(branches => ({...choice, branches}))))];
      if (!joined && choices.length <= 32) { entry.choices = choices; continue; }
      const distinct = new Map<string, MacroChoice>();
      for (const choice of choices) {
        const loc = choice.macro?.location;
        distinct.set(loc ? locationKey(loc) + '#' + loc.start : '', choice);
      }
      const alternatives = [...distinct.values()];
      entry.choices = alternatives.map(({macro}, i) => {
        const branches: MacroBranch[] = [];
        for (let bit = 1; bit < alternatives.length; bit *= 2) {
          branches.push({key: 'joined:' + name + ':' + entry!.applied + ':' + bit, value: !!(i & bit), condition: 'Possible definition of ' + name});
        }
        return {macro, branches};
      });
    }
    return entry.choices;
  };
}

const aliasBase = (s: SymbolRecord) => s.type && !s.type.tag && !s.type.layers.length ? s.type.name : undefined;
const isType = (s: SymbolRecord) => s.kind === 'type' && !s.scope && !s.aggregate;
const isVariable = (s: SymbolRecord) => s.kind === 'variable' && !s.scope && !s.memberOf;

// Binding runs on the full project even when only one input changed.
// Keep the lookup keys with the immutable page, never the decoded table.
interface BindingKeys {
  types: SymbolRecord[];
  variables: Set<string>;
  macros: Pick<SymbolRecord, 'kind' | 'name' | 'id'>[];
}
// Reuse the source-key prefix instead of retaining a decoded URI per macro.
const macroId = (key: string, id: string) => id.startsWith(key) ? key + id.slice(key.length) : id;
const pagedKeys = new WeakMap<object, BindingKeys | null>();
function bindingKeys(file: FileAnalysis) {
  if (!hasWorkerSymbolPages(file)) return;
  const key = symbolRevision(file), hit = pagedKeys.get(key);
  if (hit !== undefined) return hit;
  const keys: BindingKeys = { types: [], variables: new Set(), macros: [] };
  const prefix = fileKey(file);
  for (const symbol of file.symbols) {
    if (isType(symbol)) keys.types.push(symbol);
    else if (symbol.kind === 'macro') {
      const { kind, name, id } = symbol;
      keys.macros.push({ kind, name, id: macroId(prefix, id) });
    } else if (isVariable(symbol)) keys.variables.add(aliasBase(symbol) ?? '');
    // Fall back to the original scan for generated declaration catalogs.
    if (keys.types.length > workerSymbolPageSize || keys.macros.length + keys.variables.size > maxMacroEvents) {
      pagedKeys.set(key, null);
      return;
    }
  }
  pagedKeys.set(key, keys);
  return keys;
}

const typedFiles = new WeakMap<FileAnalysis, {aliases: Map<SymbolRecord, SymbolRecord>; result: FileAnalysis}>();

// A bare file-scope declaration can be a prototype when its type comes from
// a header. Only promote it if the visible typedef is unambiguous.
export function bindIncludedFunctionTypes(raw: FileAnalysis[]) {
  const callable = (s: SymbolRecord) => s.signature && (!s.type?.layers.length || s.type.layers[0] === 'function');
  const types = new Map<FileAnalysis, SymbolRecord[]>(), aliasesByBase = new Map<string, string[]>(), names = new Set<string>();
  for (const file of raw) {
    const declarations = bindingKeys(file)?.types ?? file.symbols.filter(isType);
    if (declarations.length) types.set(file, declarations);
    for (const declaration of declarations) {
      if (callable(declaration)) names.add(declaration.name);
      const base = aliasBase(declaration);
      if (!base) continue;
      const aliases = aliasesByBase.get(base) ?? [];
      aliases.push(declaration.name);
      aliasesByBase.set(base, aliases);
    }
  }
  if (!names.size) return raw;
  for (const name of names) for (const alias of aliasesByBase.get(name) ?? []) names.add(alias);
  const {files, includeMatches} = includeLookup(new Map(raw.map(file => [fileKey(file), file])));
  function includes(current: FileAnalysis) {
    return current.context ? current.context.prepared.resolvedIncludes.map(event =>
      ({start:event.start, keys:event.key ? [event.key] : [], conditional:false})) :
      (current.preprocessor ?? []).flatMap(event => event.kind === 'include' ?
        [{start:event.location.start, keys:includeMatches(current, event),
          conditional:hasNonGuardCondition(current.guard, event.location.start, event.conditions)}] : []);
  }
  type TypeEvent = ReturnType<typeof includes>[number] | SymbolRecord;
  const timelines = new Map<FileAnalysis, TypeEvent[]>();
  const start = (event: TypeEvent) => 'keys' in event ? event.start : event.location.start;
  function timelineFor(current: FileAnalysis) {
    let events = timelines.get(current);
    if (!events) {
      events = [...includes(current), ...(types.get(current) ?? []).filter(s => names.has(s.name))];
      events.sort((a, b) => start(a) - start(b));
      timelines.set(current, events);
    }
    return events;
  }
  return raw.map(file => {
    if (!file.includes.length && !file.context) return file;
    const keys = bindingKeys(file);
    if (keys && ![...keys.variables].some(name => names.has(name))) return file;
    const original = file.symbols;
    const candidates = original.filter(s => isVariable(s) && names.has(aliasBase(s) ?? ''));
    if (!candidates.length) return file;
    const aliases = new Map<SymbolRecord, SymbolRecord>();
    const visible = new Map<string, { declaration: SymbolRecord; target?: SymbolRecord; uncertain: boolean } | undefined>();
    const seen = new Map<FileAnalysis, boolean>();
    // Follow textual include order so a typedef uses the bindings at its own declaration.
    function frame(current: FileAnalysis, uncertain: boolean) {
      const shared = timelineFor(current);
      const events = current === file ? shared.concat(candidates).sort((a, b) => start(a) - start(b)) : shared;
      return { current, uncertain, events, next: 0 };
    }
    const stack = [frame(file, false)];
    while (stack.length) {
      const active = stack[stack.length - 1];
      const { current, uncertain } = active;
      if (!active.next) {
        const prior = seen.get(current);
        if (prior === false || prior === uncertain) { stack.pop(); continue; }
        seen.set(current, uncertain);
      }
      const event = active.events[active.next++];
      if (!event) { stack.pop(); continue; }
      if ('keys' in event) {
        for (const key of [...event.keys].reverse()) {
          const header = files.get(key);
          if (header) stack.push(frame(header, uncertain || event.conditional || event.keys.length > 1));
        }
        continue;
      }
      const inherited = visible.get(aliasBase(event) ?? '')?.target;
      if (event.kind === 'type') {
        const conditional = uncertain || hasNonGuardCondition(current.guard, event.location.start, event.conditions);
        const previous = visible.get(event.name);
        if (!visible.has(event.name) || (previous?.declaration === event && previous.uncertain && !conditional)) {
          visible.set(event.name, { declaration: event, target: conditional ? undefined : callable(event) ? event : inherited, uncertain: conditional });
        } else if (previous?.declaration !== event) visible.set(event.name, undefined);
      } else if (inherited) {
        aliases.set(event, inherited);
      }
    }
    if (!aliases.size) return file;
    const previous = typedFiles.get(file);
    if (previous?.aliases.size === aliases.size && [...aliases].every(([symbol, alias]) => previous.aliases.get(symbol) === alias)) return previous.result;
    const declarations: ReferenceRecord[] = [];
    const symbols = original.map(symbol => {
      const alias = aliases.get(symbol);
      if (!alias) return symbol;
      if (symbol.definition) declarations.push({id:`${fileKey(file)}@${symbol.location.start}`, name:symbol.name,
        kind:'declaration', location:symbol.location, conditions:symbol.conditions});
      return {...symbol, kind:'function' as const, definition:false, signature:alias.signature};
    });
    const result = reviseAnalysis(file, {symbols, references:file.references.concat(declarations)});
    typedFiles.set(file, {aliases, result});
    return result;
  });
}

// An included declaration macro may be the only evidence that a file has a
// function body. Resolve it before either analysis skips files without calls.
// A prepared occurrence owns the resolved macro timeline for its unit.
// Only source-only analysis searches the full list of include paths.
export function includedSignatures(reparse: (file: FileAnalysis, lookup: ReturnType<typeof environment>) => FileAnalysis) {
  const cache = new WeakMap<FileAnalysis, { paths: string; dependencies: Set<FileAnalysis>; result: FileAnalysis }>();
  return (raw: FileAnalysis[], shouldCancel?: () => boolean, memoryPressure?: () => boolean) => {
    if (!raw.some(file => file.pendingSignatures)) return raw;
    const files = new Map(raw.map(file => [fileKey(file), file])), paths = [...files.keys()].join('\n');
    const includes = includeLookup(files);
    return raw.map(file => {
      if (!file.pendingSignatures || shouldCancel?.() || memoryPressure?.()) return file;
      const previous = cache.get(file);
      if (previous && (file.context || previous.paths === paths) && [...previous.dependencies].every(dep => files.get(fileKey(dep)) === dep)) return previous.result;
      const issues = new Set<string>(), dependencies = new Set<FileAnalysis>();
      const events = timeline(file, includes, issues, dependencies, memoryPressure, shouldCancel);
      if (issues.size) {
        // The detailed pass sees the same include graph as basic navigation.
        // Only deterministic traversal limits are reusable across passes.
        if (!issues.has(macroCancelled) && !issues.has(macroMemoryLimit)) cache.set(file, { paths, dependencies, result: file });
        return file;
      }
      const parsed = reparse(file, environment(events, issues, false, file.context ? undefined : includes.directives));
      if (issues.has(candidateLimit)) return file;
      const result = retainReparsedAnalysis(file, parsed);
      if (!issues.size) cache.set(file, {paths, dependencies, result});
      return result;
    });
  };
}
export function bindMacroReferences(raw: FileAnalysis[], owner: Analyze, shouldCancel?: () => boolean, memoryPressure?: () => boolean): FileAnalysis[] {
  const files = new Map(raw.map(file => [fileKey(file), file])), definitions = new Map<string, string[]>();
  for (const file of raw) {
    const keys = bindingKeys(file), prefix = fileKey(file);
    for (const symbol of keys?.macros ?? file.symbols) if (symbol.kind === 'macro') {
      const ids = definitions.get(symbol.name) ?? [];
      ids.push(keys ? symbol.id : macroId(prefix, symbol.id));
      definitions.set(symbol.name, ids);
    }
  }
  for (const ids of definitions.values()) if (ids.length > 1) ids.sort();
  const names = new Set(definitions.keys());
  const nameKey = [...names].sort().join('\n'), paths = raw.map(file => fileKey(file)).join('\n');
  let includes: ReturnType<typeof includeLookup> | undefined;
  const bindings = raw[0]?.context ? buildBindings : bindingCaches;
  let cache = bindings.get(owner); if (!cache) bindings.set(owner, cache = new Map());
  for (const uri of cache.keys()) if (!files.has(uri)) cache.delete(uri);
  return raw.map(file => {
    const previous = cache!.get(fileKey(file));
    if (previous && symbolRevision(previous.raw) !== symbolRevision(file)) cache!.delete(fileKey(file));
    if (file.projectScoped || shouldCancel?.() || memoryPressure?.()) return file;
    if (previous?.raw === file && previous.names === nameKey && (file.context || previous.paths === paths) && [...previous.dependencies].every(dep => files.get(fileKey(dep)) === dep)) {
      // An unavailable header can bind to definitions outside the include graph.
      const valid = !previous.fallbacks || [...previous.fallbacks].every(([name, ids]) => {
        const current = definitions.get(name)!;
        return current.length === ids.length && current.every((id, i) => id === ids[i]);
      });
      if (valid) return previous.result;
    }
    if (!file.references.some(ref => ref.kind !== 'declaration' && !ref.indirect && !ref.member && !ref.targetId)) { cache!.delete(fileKey(file)); return file; }
    const wanted = new Set(file.references.filter(ref => ref.kind !== 'declaration' && !ref.indirect && !ref.member && !ref.targetId && names.has(ref.name)).map(ref => ref.name));
    const issues = new Set<string>(), dependencies = new Set<FileAnalysis>([file]);
    const events = wanted.size ? timeline(file, includes ??= includeLookup(files), issues, dependencies, memoryPressure, shouldCancel, wanted) : [];
    if (shouldCancel?.() || issues.has(macroMemoryLimit)) return file;
    // An incomplete prefix cannot establish the last definition. Use the
    // uncertain fallback below without replaying a truncated event stream.
    const lookup = environment(issues.has(eventLimit) ? [] : events, issues, true);
    const emptyBinding = { ids: [] as string[], incomplete: false, uncertain: false };
    const bindings = new WeakMap<MacroChoice[], typeof emptyBinding>();
    let fallbacks: Map<string, string[]> | undefined;
    const references = !wanted.size ? file.references : file.references.map(ref => {
      if (!wanted.has(ref.name) || ref.kind === 'declaration' || ref.indirect || ref.member || ref.targetId) return ref;
      const choices = lookup(ref.name, ref.location.start);
      let binding = choices.length ? bindings.get(choices) : emptyBinding;
      if (!binding) {
        const ids = [...new Set(choices.flatMap(choice => choice.macro ? [`${locationKey(choice.macro.location)}#${choice.macro.location.start}`] : []))];
        binding = { ids, incomplete: choices.some(choice => choice.branches.some(branch => branch.condition.includes('Unknown header:'))),
          uncertain: ids.length > 0 && choices.some(choice => !choice.macro) };
        bindings.set(choices, binding);
      }
      const incomplete = issues.size > 0 || binding.incomplete;
      if (incomplete && !file.context) {
        const ids = definitions.get(ref.name)!;
        (fallbacks ??= new Map()).set(ref.name, ids);
        return { ...ref, macroIds: ids, macroUncertain: true };
      }
      return { ...ref, macroIds: binding.ids, macroUncertain: incomplete || binding.uncertain };
    });
    const result = reviseAnalysis(file, { references, projectScoped: true, issues: [...file.issues, ...[...issues].filter(issue => issue !== unknownInclude)
      .map(issue => issue.replace(/^Macro include/, 'Macro definition lookup'))] });
    cache!.set(fileKey(file), { raw: file, names: nameKey, paths, dependencies, fallbacks, result });
    return result;
  });
}
function activeText(file: FileAnalysis, start: number, end: number) {
  let text = (file.context?.prepared.maskedText ?? file.text).slice(start, end);
  if (text.includes('#')) text = normalizeGuardedBraces(text);
  const directives = file.splitStatements?.length ? file.directives?.filter(range => !file.splitStatements!.some(group => range.start >= group.start && range.start < group.end)) : file.directives;
  for (const range of [...(file.inactive ?? []), ...(directives ?? [])]) {
    const a = Math.max(0, range.start - start), b = Math.min(text.length, range.end - start);
    if (b <= a) continue;
    // Preserve the separator inserted between adjacent initializer alternatives.
    const comma = 'separator' in range && range.separator && range.start >= start;
    text = text.slice(0, a) + (comma ? ',' : '') + text.slice(a + (comma ? 1 : 0), b).replace(/[^\r\n]/g, ' ') + text.slice(b);
  }
  return text;
}

// Flow facts are immutable. Share only structurally identical subtrees; numeric
// choices, locations, variant call keys and local IDs remain part of identity.
function sharedFlowStructure() {
  const entries = new Map<string, { value: object; id: number }>(), known = new Map<object, { value: object; id: number }>();
  // Use one ID space for primitives and nodes. Delimited numeric IDs preserve
  // exact field order and types without serializing long URIs for every range.
  const atoms = new Map<unknown, number>();
  let nextId = 0;
  function id(value: unknown): number {
    if (value && typeof value === 'object') return known.get(value)!.id;
    const found = atoms.get(value);
    if (found !== undefined) return found;
    atoms.set(value, ++nextId); return nextId;
  }
  function share<T>(value: T): T {
    if (!value || typeof value !== 'object') return value;
    const previous = known.get(value); if (previous) return previous.value as T;
    const names = Object.keys(value), parts: unknown[] = [];
    let key = Array.isArray(value) ? 'a' : 'o', changed = false;
    for (const name of names) {
      const part = (value as Record<string, unknown>)[name], shared = share(part);
      changed ||= shared !== part;
      key += ':' + id(name) + ':' + id(part);
      parts.push(shared);
    }
    let entry = entries.get(key);
    if (!entry) {
      const node = !changed ? value : Array.isArray(value) ? parts : Object.fromEntries(names.map((name, i) => [name, parts[i]]));
      entry = { value: node, id: ++nextId };
      entries.set(key, entry);
    }
    known.set(value, entry); return entry.value as T;
  }
  return <T>(value: T): T => {
    const result = share(value);
    // Keep only canonical nodes between variants, not each input tree.
    known.clear();
    return result;
  };
}

// The analyzer callback uses the already initialized C parser, in the Worker.
export function deriveMacroCalls(raw: FileAnalysis[], analyze: Analyze, parseCalls: (uri: string, text: string, original?: (start: number, end: number) => Location, namespace?: string, context?: (location: Location) => string[]) => { references: ReferenceRecord[]; issues: string[]; programs: FlowProgram[]; initializers: GlobalInitializer[] },
  parseInitializer: (uri: string, text: string, original: (start: number, end: number) => Location, context?: (location: Location) => string[]) => { value: FlowExpression; issues: string[] }, memoryPressure?: () => boolean, analyzeCallbacks = true, shouldCancel?: () => boolean, budget?: AnalysisWorkBudget): FileAnalysis[] {
  const files = new Map(raw.map(file => [fileKey(file), file]));
  let includes: ReturnType<typeof includeLookup> | undefined;
  let cache = caches.get(analyze); if (!cache) caches.set(analyze, cache = new Map());
  for (const uri of cache.keys()) if (!files.has(uri)) cache.delete(uri);
  const paths = raw.map(file => fileKey(file)).join('\n');
  return raw.map(file => {
    if (file.expandMacros === false) { cache!.delete(fileKey(file)); return file; }
    if (!file.functions?.length && !file.initializers?.length) { cache!.delete(fileKey(file)); return file; }
    const previous = cache!.get(fileKey(file));
    if (!shouldCancel?.() && previous?.raw === file && !previous.result.issues.some(issue=>/work limit|cancelled/i.test(issue)) && previous.analyzeCallbacks === analyzeCallbacks && (file.context || previous.paths === paths) && [...previous.dependencies].every(dep => files.get(fileKey(dep)) === dep) &&
      (!previous.result.issues.includes(macroMemoryLimit) || memoryPressure?.())) return previous.result;
    const dependencies = new Set<FileAnalysis>();
    const issues = new Set<string>();
    const partial = (reason: string) => {
      issues.add(reason);
      // A prefix cannot establish the active macro environment. Retain source
      // calls as partial candidates. Raw flow is only for literal arguments.
      const result: FileAnalysis = reviseAnalysis(file, { programs: [], initializers: [], argumentPrograms: file.programs,
        references: file.references.map(ref => ref.kind === 'call' ? { ...ref,
          inference: { expression: ref.name, evidence: [], incomplete: true, reasons: [reason] } } : ref),
        issues: [...file.issues, ...issues] });
      if (reason === macroCancelled) cache!.delete(fileKey(file));
      else cache!.set(fileKey(file), { raw: file, paths, dependencies, result, analyzeCallbacks });
      return result;
    };
    if (shouldCancel?.()) return partial(macroCancelled);
    if (memoryPressure?.()) return partial(macroMemoryLimit);
    if (budget?.projectExhausted) return partial(macroWorkLimit);
    const events = timeline(file, includes ??= includeLookup(files), issues, dependencies, memoryPressure, shouldCancel);
    if (shouldCancel?.()) return partial(macroCancelled);
    if (issues.has(macroMemoryLimit)) return partial(macroMemoryLimit);
    if (issues.has(includeLimit)) return partial(includeLimit);
    if (issues.has(eventLimit)) return partial(eventLimit);
    const lookup = environment(events, issues, false, file.context ? undefined : includes.directives);
    const factor = !file.context && dependencies.size > 1 && (events.some(e => e.lookup && e.value.kind === 'include') || events.length > 64 || (file.preprocessor?.length ?? 0) > 32);
    const canFactor = !file.context && !factor && (events.length > 64 || events.some(e => e.lookup));
    function expand(tokens: ReturnType<typeof tokenizeC>, id: string, kind: 'initializer' | 'function') {
      const limit = kind === 'initializer' ? 64 : 32;
      const run = (join: boolean) => {
        const expander = new MacroExpander(lookup, memoryPressure, shouldCancel, budget, id, limit, join);
        return { expander, variants: kind === 'initializer' ? expander.expandInitializer(tokens) : expander.expand(tokens) };
      };
      const result = run(factor);
      // An indexed header can hide many independent feature switches behind
      // a short timeline. Keep exact variants when they fit. Otherwise retry
      // the original tokens as local choices, charging both runs to the budget.
      if (!canFactor || !result.expander.issues.has(`Macro expansion alternative limit: ${limit} candidates`)) return result;
      const joined = run(true);
      // Keep concrete witnesses as well. The joined expression can occur
      // inside a declaration or language extension the C parser cannot parse.
      // A failed expansion returns the original spelling as a placeholder.
      // It is not a witness and must never re-enter the factored alternatives.
      if (kind === 'initializer' && (result.expander.issues.size > 1 || joined.expander.issues.size ||
        !fitsInitializer([...joined.variants, ...result.variants]))) return joined;
      joined.variants.push(...result.variants);
      return joined;
    }
    if (!events.some(event => event.lookup || event.value.kind === 'define')) {
      const result = reviseAnalysis(file, { projectScoped: true });
      cache!.set(fileKey(file), { raw: file, paths, dependencies, result, analyzeCallbacks }); return result;
    }
    const originalLocation = locationIn(file.text, file.uri);
    const sourceLocation = file.context
      ? (start: number, end: number) => ({...originalLocation(start, end), context:fileKey(file)})
      : originalLocation;
    const emptyIds: string[] = [], idsByChoice = new WeakMap<MacroChoice[], string[]>();
    function macroIds(name: string, offset: number) {
      const choices = lookup(name, offset);
      if (!choices.length) return emptyIds;
      const previous = idsByChoice.get(choices);
      if (previous) return previous;
      const ids = [...new Set(choices.flatMap(choice => choice.macro ? [locationKey(choice.macro.location) + '#' + choice.macro.location.start] : []))];
      idsByChoice.set(choices, ids);
      return ids;
    }
    const references: (ReferenceRecord | undefined)[] = file.references.map(ref => {
      const ids = macroIds(ref.name, ref.location.start);
      return ids.length ? { ...ref, macroIds: ids } : ref;
    });
    if (issues.has(candidateLimit)) return partial(candidateLimit);
    // Initializer values feed callback propagation, not ordinary references or
    // literal function arguments. Keep raw facts intact for later re-enabling.
    let sourceConditions: Map<number, string[]> | undefined;
    function conditionsAt(start: number) {
      if (!sourceConditions) {
        sourceConditions = new Map();
        for (const symbol of file.symbols) sourceConditions.set(symbol.location.start, symbol.conditions);
        for (const ref of file.references) sourceConditions.set(ref.location.start, ref.conditions);
        for (const statement of registrationField(file, 'statementConditions') ?? []) sourceConditions.set(statement.start, statement.conditions);
      }
      return sourceConditions.get(start) ?? [];
    }
    // An expanded assignment can change an inferred call without producing
    // a generated call reference of its own. Keep only its source URIs.
    const macroOrigins = new Set<string>();
    let initializers = (analyzeCallbacks ? file.initializers ?? [] : []).map(init => {
      if (issues.has(candidateLimit)) return init;
      if (shouldCancel?.()) { issues.add(macroCancelled); return init; }
      if (memoryPressure?.()) { issues.add(macroMemoryLimit); return init; }
      const tokens = tokenizeC(activeText(file, init.location.start, init.location.end), (start, end) => sourceLocation(init.location.start + start, init.location.start + end));
      // Aggregate initializers combine independent field constants. Keep their
      // finite allowance separate from function bodies; work/heap bounds remain.
      if (!tokens.some(t => identifier.test(t.text) && lookup(t.text, t.location.start).some(c => c.macro))) return init;
      const { expander, variants } = expand(tokens, init.id, 'initializer');
      expander.issues.forEach(issue => issues.add(issue));
      const incomplete = [...expander.issues, ...[...issues].filter(issue => issue.startsWith('Macro environment'))].filter(issue => /limit|budget/.test(issue));
      if (budget?.projectExhausted) return init;
      if (issues.has(macroMemoryLimit) || issues.has(candidateLimit)) return init;
      if (!variants.some(variant => variant.changed)) {
        if (!incomplete.length) return init;
        // Unexpanded identifiers may name a different function after
        // preprocessing. Never report their raw spelling as an exact target.
        const value: FlowExpression = { kind: 'unknown', reason: incomplete.join('; '), location: init.location };
        return { ...init, value };
      }
      const values = variants.map(variant => {
        if (shouldCancel?.()) { issues.add(macroCancelled); return init.value; }
        if (memoryPressure?.()) { issues.add(macroMemoryLimit); return init.value; }
        const offsets: number[] = []; let length = 0;
        for (const token of variant.tokens) {
          offsets.push(length); length += token.text.length + 1;
          if (token.chain) for (const frame of token.chain)
            if (frame.location.uri !== file.uri) macroOrigins.add(frame.location.uri);
        }
        const original = (start: number, end: number): Location => {
          const pick = (position: number) => { let low = 0, high = offsets.length; while (low + 1 < high) { const mid = (low + high) >>> 1; if (offsets[mid] <= position) low = mid; else high = mid; } return variant.tokens[low]?.location ?? init.location; };
          const a = pick(start), b = pick(Math.max(start, end - 1));
          return { ...a, end: Math.max(a.end, b.end), endLine: b.endLine, endColumn: b.endColumn };
        };
        const parsed = parseInitializer(file.uri, joinTokens(variant.tokens), original, location => conditionsAt(location.start));
        if (parsed.issues.length) issues.add('Macro-expanded initializer near line ' + (init.location.line + 1) + ' has unsupported syntax');
        return parsed.value;
      });
      if(incomplete.length)values.push({kind:'unknown',reason:incomplete.join('; '),location:init.location});
      const value: FlowExpression = values.length === 1 ? values[0] : { kind: 'choice', values, location: init.location };
      return { ...init, value };
    });
    if (shouldCancel?.()) return partial(macroCancelled);
    if (issues.has(macroMemoryLimit)) return partial(macroMemoryLimit);
    if (issues.has(candidateLimit)) return partial(candidateLimit);
    if (budget?.projectExhausted) return partial(macroWorkLimit);
    let programs = file.programs ?? [];
    let callsByFunction: Map<string, number[]> | undefined;
    function indexCall(ref: ReferenceRecord | undefined, position: number) {
      if (ref?.kind !== 'call' || !ref.functionId) return;
      const positions = callsByFunction!.get(ref.functionId);
      if (positions) positions.push(position);
      else callsByFunction!.set(ref.functionId, [position]);
    }
    for (const fn of file.functions ?? []) {
      if (shouldCancel?.()) return partial(macroCancelled);
      if (memoryPressure?.()) return partial(macroMemoryLimit);
      const tokens = tokenizeC(activeText(file, fn.body.start, fn.body.end), (start, end) => sourceLocation(fn.body.start + start, fn.body.start + end), true);
      const { expander, variants } = expand(tokens, fn.id, 'function');
      expander.issues.forEach(issue => issues.add(issue));
      const incomplete = [...expander.issues, ...[...issues].filter(issue => issue.startsWith('Macro environment'))].filter(issue => /limit|budget/.test(issue));
      if (budget?.projectExhausted) return partial(macroWorkLimit);
      if (shouldCancel?.()) return partial(macroCancelled);
      if (issues.has(macroMemoryLimit)) return partial(macroMemoryLimit);
      if (issues.has(candidateLimit)) return partial(candidateLimit);
      if (!variants.some(variant => variant.changed)) {
        if(incomplete.length)programs=programs.map(program=>program.id===fn.id?{...program,incomplete}:program);
        continue;
      }

      const calls: ReferenceRecord[] = [], seen = new Set<string>();
      const generatedPrograms: FlowProgram[] = [];
      const generatedInitializers: GlobalInitializer[] = [];
      const parsedVariants = variants.length > 1 ? new Map<string, ReturnType<typeof parseCalls>>() : undefined;
      const share = variants.length > 1 ? sharedFlowStructure() : <T>(value: T) => value;
      const header = file.text.slice(fn.location.start, fn.body.start);
      const signature = fn.signature && signatureSource(header, [fn.signature], fn.location.start);
      const prefix = signature?.code ?? header;
      for (const [variantIndex, variant] of variants.entries()) {
        if (shouldCancel?.()) return partial(macroCancelled);
        if (memoryPressure?.()) return partial(macroMemoryLimit);
        const offsets: number[] = []; let length = prefix.length;
        for (const token of variant.tokens) {
          offsets.push(length); length += token.text.length + 1;
          if (token.chain) for (const frame of token.chain)
            if (frame.location.uri !== file.uri) macroOrigins.add(frame.location.uri);
        }
        const previews = new Map<number, string>();
        const expansions = new Map<string, NonNullable<ReferenceRecord['expansion']>>();
        for (const token of variant.tokens) if (token.invocation) {
          const start = token.invocation.start, previous = previews.get(start);
          if (previous === undefined) previews.set(start, token.text.slice(0, 4000));
          else if (previous.length < 4000) previews.set(start, (previous + ' ' + token.text).slice(0, 4000));
        }
        const origin = (position: number) => {
          let low = 0, high = offsets.length;
          while (low + 1 < high) { const mid = (low + high) >>> 1; if (offsets[mid] <= position) low = mid; else high = mid; }
          return position >= prefix.length ? variant.tokens[low] : undefined;
        };
        const mapLocation = (start: number, end: number): Location => {
          const first = origin(start), last = origin(Math.max(start, end - 1));
          if (!first) {
            const range = signature?.range(start, end) ?? {start: fn.location.start + start, end: fn.location.start + end};
            const finish = last?.location.end ?? range.end;
            return sourceLocation(range.start, finish);
          }
          const finish = last?.location ?? first.location;
          return { ...first.location, end: Math.max(first.location.end, finish.end), endLine: finish.endLine, endColumn: finish.endColumn };
        };
        const code = prefix + joinTokens(variant.tokens);
        const syntaxKey = parsedVariants ? code + '\n' + variant.tokens.map(token => token.location.start + ':' + token.location.end).join(',') : '';
        let generated = parsedVariants?.get(syntaxKey);
        if (!generated) {
          generated = parseCalls(file.uri, code, mapLocation, `:variant:${variantIndex}`, location => conditionsAt(location.start));
          generated.programs = generated.programs.map(share);
          generated.initializers = generated.initializers.map(share);
          parsedVariants?.set(syntaxKey, generated);
          generatedPrograms.push(...generated.programs);
          if (analyzeCallbacks) generatedInitializers.push(...generated.initializers);
        }
        if (generated.issues.length) issues.add(`Macro expansion near line ${fn.body.line + 1}: generated C has incomplete or unsupported syntax`);
        for (const ref of generated.references) {
          if (ref.kind !== 'call' || !ref.access) continue;
          // The unexpanded function prefix can contain evaluated VLA bounds.
          const token: ReturnType<typeof origin> = origin(ref.location.start) ?? {
            text: ref.name, space: false, location: mapLocation(ref.location.start, ref.location.end), unexpanded: true
          };
          const chain = token.chain ?? [];
          const conditions = [...new Set([...variant.conditions, ...conditionsAt(token.location.start)])];
          const key = `${ref.name}:${token.location.start}:${ref.location.start}:${chain.map(frame => frame.name).join('/')}:${ref.flowKey}`;
          if (seen.has(key)) continue; seen.add(key);
          let expansion: ReferenceRecord['expansion'];
          if (chain.length) {
            const expansionKey = `${token.invocation?.start}:${chain.map(frame => `${frame.location.uri}#${frame.location.start}`).join('/')}`;
            expansion = expansions.get(expansionKey);
            if (!expansion) {
              expansion = { chain, text: previews.get(token.invocation!.start) ?? '' };
              expansions.set(expansionKey, expansion);
            }
          }
          calls.push({ ...ref, id: `${file.uri}@${token.location.start}:expanded:${calls.length}:${fn.id}`, location: chain.length ? token.location : mapLocation(ref.location.start, ref.location.end),
            ownerId: fn.id, functionId: fn.id, conditions, callKind: chain.length ? 'expanded' : undefined,
            expansion, macroIds: token.unexpanded ? macroIds(ref.name, token.location.start) : [] });
        }
      }
      if (issues.has(candidateLimit)) return partial(candidateLimit);
      if (!callsByFunction) {
        callsByFunction = new Map();
        references.forEach(indexCall);
      }
      const sourceCalls = callsByFunction.get(fn.id) ?? [];
      if (expander.keepSource) {
        generatedPrograms.push(...(file.programs ?? []).filter(p => p.id === fn.id));
        generatedInitializers.push(...(file.initializers ?? []).filter(init => init.id.startsWith(fn.id + ':static:')));
        const concrete = new Set(calls.filter(ref => !ref.expansion).map(ref => ref.name + ':' + ref.location.start));
        for (const position of sourceCalls) {
          const ref = references[position]!;
          if (!concrete.has(ref.name + ':' + ref.location.start))
            calls.push({ ...ref, id:ref.id + ':alternative', macroUncertain:true, conditions:[...ref.conditions,'Unconfigured macro alternatives'] });
        }
      }
      programs = programs.filter(program => program.id !== fn.id).concat(incomplete.length?generatedPrograms.map(program=>({...program,incomplete})):generatedPrograms);
      initializers = initializers.filter(init => !init.id.startsWith(fn.id + ':static:')).concat(generatedInitializers);
      // Retain source-level macro/address references, but replace effective calls.
      const replaced = new Set(calls.map(ref => `${ref.name}:${ref.location.start}`));
      for (const position of sourceCalls) {
        const ref = references[position]!;
        references[position] = replaced.has(`${ref.name}:${ref.location.start}`) && !ref.macroIds?.length
          ? undefined : { ...ref, kind: 'reference' };
      }
      callsByFunction.delete(fn.id);
      for (const call of calls) {
        indexCall(call, references.length);
        references.push(call);
      }
    }
    const result = reviseAnalysis(file, { programs, initializers, projectScoped: true,
      ...(macroOrigins.size && { macroOrigins: [...macroOrigins] }), references: references.filter((ref): ref is ReferenceRecord => !!ref), issues: [...file.issues, ...issues] });
    cache!.set(fileKey(file), { raw: file, paths, dependencies, result, analyzeCallbacks }); return result;
  });
}
