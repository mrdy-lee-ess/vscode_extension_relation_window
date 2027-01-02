import { isDeepStrictEqual } from 'node:util';
import { AnalysisCache, workerFields } from './analysis-cache';
import { defaultWorkLimits, AnalysisWorkBudget } from './analysis-budget';
import type { createAnalyzer } from './analyzer';
import { cIdentifierNames, locationIn, tokenizeC } from './c-tokens';
import { unpackRegistrations } from './registration-storage';
import { reviseAnalysis } from './worker-references';
import { includeSuffix } from './include-path';
import { CallbackAnalysisOptions, FileAnalysis, FlowExpression, FlowStatement, SymbolRecord } from './model';
import { flowWeight, ResidentAnalysis } from './resident-analysis';
import { largeSourceReservation } from './source-encoding';

const scalarKeywords = new Set('static void signed unsigned char short int long float double const volatile _Bool return if else while do for break continue switch case default sizeof'.split(' '));
type Analyzer = Awaited<ReturnType<typeof createAnalyzer>>;
interface LocalEdit { names: Set<string>; tokens: Set<string>; stable: boolean; exact?: boolean; changedLocals?: Set<string> }

function* flowNodes(roots: unknown[]): Generator<FlowExpression | FlowStatement> {
  const stack = roots.slice();
  while (stack.length) {
    const value = stack.pop();
    if (!value || typeof value !== 'object') continue;
    if ('kind' in value) yield value as FlowExpression | FlowStatement;
    for (const [key, child] of Object.entries(value)) if (key !== 'location' && child && typeof child === 'object') stack.push(child);
  }
}

export function onlyScalarEffects(body: FlowStatement[], calls?: Set<string>) {
  for (const node of flowNodes(body)) {
    if (node.kind === 'address' || node.kind === 'dereference' || node.kind === 'index' || node.kind === 'member' || node.kind === 'cast') return false;
    if (node.kind === 'assign' && (node.left.kind !== 'name' || !node.left.localId)) return false;
    if (node.kind === 'call' && (node.callee.kind !== 'name' || node.callee.localId || !calls?.has(node.callee.name))) return false;
  }
  return true;
}

function definitions(file: FileAnalysis) {
  const result = new Map<string, SymbolRecord>();
  for (const fn of file.symbols) {
    if (fn.kind !== 'function' || !fn.definition) continue;
    if (result.has(fn.name)) return;
    result.set(fn.name, fn);
  }
  return result;
}

// A closed set of private functions can change without exporting new flow to the
// project. The remaining bytes must be identical, including preprocessor directives.
export function privateFunctionEdit(before: FileAnalysis, after: FileAnalysis): LocalEdit | undefined {
  if (before.context || after.context || before.pendingSignatures || after.pendingSignatures || before.uri !== after.uri ||
      before.issues.length || after.issues.length || !/\.c$/i.test(after.uri)) return;
  const oldFns = definitions(before), newFns = definitions(after);
  if (!oldFns || !newFns) return;
  const spelling = (f: FileAnalysis, s?: SymbolRecord) => s && f.text.slice(s.extent.start, s.extent.end);
  const names = new Set([...oldFns.keys(), ...newFns.keys()]);
  for (const name of names) if (spelling(before, oldFns.get(name)) === spelling(after, newFns.get(name))) names.delete(name);
  if (!names.size) return;
  const tokens = new Set<string>();
  const localNames = (file: FileAnalysis) => new Set(file.programs?.flatMap(program =>
    program.locals.map(local => local.name)));
  function withoutFunctions(file: FileAnalysis, functions: Map<string, SymbolRecord>) {
    let start = 0;
    const parts: string[] = [];
    for (const fn of functions.values()) {
      if (!names.has(fn.name)) continue;
      if (fn.storage !== 'static' || fn.scope || fn.conditions.length || fn.pointer || !fn.signature || fn.signature.variadic) return;
      const text = spelling(file, fn)!;
      // Exclude pointers, indirect effects, external declarations and macros.
      // A simple scalar helper may use its own locals and call another helper.
      if (/[#\\&\[\].]/.test(text)) return;
      const program = file.programs?.find(p => p.id === fn.id);
      if (!program || !onlyScalarEffects(program.body, names) || program.incomplete?.length || fn.signature.result?.includes('*') ||
          fn.signature.parameters?.some(type => type.includes('*')) || program.locals.some(local => local.persistent || local.type?.layers.length)) return;
      if (file.references.some(ref => ref.ownerId === fn.id && names.has(ref.name) && (ref.kind !== 'call' || ref.indirect))) return;
      const local = new Set(program.locals.map(l => l.name));
      for (const token of cIdentifierNames(text)) {
        if (!scalarKeywords.has(token) && !local.has(token) && !names.has(token)) return;
        tokens.add(token);
      }
      parts.push(file.text.slice(start, fn.extent.start));
      start = fn.extent.end;
      if ((fn.extent.start === 0 || file.text[fn.extent.start - 1] === '\n') && file.text[start] === '\n') start++;
    }
    parts.push(file.text.slice(start));
    const remaining = parts.join('');
    if ([...cIdentifierNames(remaining)].some(name => names.has(name))) return;
    return remaining.trim();
  }
  const remainder = withoutFunctions(before, oldFns);
  if (remainder === undefined || remainder !== withoutFunctions(after, newFns)) return;
  // A local name matching a direct call anywhere in the project can enable
  // pointer propagation, even if the declaration itself is private.
  const previousLocals = localNames(before), nextLocals = localNames(after);
  const changedLocals = new Set([...previousLocals, ...nextLocals].filter(n => previousLocals.has(n) !== nextLocals.has(n)));
  if (after.references.some(ref => ref.kind === 'call' && changedLocals.has(ref.name)) ||
      before.references.some(ref => ref.kind === 'call' && changedLocals.has(ref.name))) return;
  return { names, tokens, stable: false, changedLocals };
}

function changedSpan(before: string, after: string) {
  let start = 0, oldEnd = before.length, newEnd = after.length;
  while (start < oldEnd && start < newEnd && before[start] === after[start]) start++;
  while (oldEnd > start && newEnd > start && before[oldEnd - 1] === after[newEnd - 1]) { oldEnd--; newEnd--; }
  return { start, oldEnd, newEnd };
}

// In the large-project callback graph numeric values carry no function
// targets. The ordered solver models numeric array indexes, so retain numbers
// when comparing its inputs. Arithmetic parsed as the same opaque expression
// is safe in either solver.
export function scalarBodyEdit(before: FileAnalysis, after: FileAnalysis, sparse: boolean): LocalEdit | undefined {
  if (before.context || after.context || before.pendingSignatures || after.pendingSignatures ||
      before.issues.length || after.issues.length || !before.functions || !after.functions) return;
  const { start, oldEnd, newEnd } = changedSpan(before.text, after.text);
  if (start === oldEnd && start === newEnd) return;
  for (const fn of before.functions) {
    if (start < fn.body.start || oldEnd > fn.body.end) continue;
    const next = after.functions.find(p => p.id === fn.id);
    if (!next || next.body.start !== fn.body.start || newEnd > next.body.end ||
        fn.body.end - oldEnd !== next.body.end - newEnd) continue;
    const oldText = before.text.slice(fn.body.start, fn.body.end), newText = after.text.slice(next.body.start, next.body.end);
    if (oldText === newText || /[#\\&\[\].]/.test(oldText) || /[#\\&\[\].]/.test(newText)) continue;
    const a = before.programs?.find(p => p.id === fn.id), b = after.programs?.find(p => p.id === fn.id);
    if (!a || !b || !onlyScalarEffects(a.body) || !onlyScalarEffects(b.body) || a.incomplete?.length || b.incomplete?.length ||
        [...a.locals, ...b.locals].some(l => l.type?.layers.length || l.persistent)) continue;
    const localNames = new Set(a.locals.map(l => l.name));
    const tokens = cIdentifierNames(oldText);
    if ([...tokens].some(n => !scalarKeywords.has(n) && !localNames.has(n))) continue;
    const left = tokenizeC(oldText, locationIn(oldText, '')), right = tokenizeC(newText, locationIn(newText, ''));
    if (left.length !== right.length) continue;
    const arithmetic = /^[+*/%^|-]$/, number = /^(?:\d|\.\d)/;
    if (left.some((t, i) => t.text !== right[i].text && !(arithmetic.test(t.text) && arithmetic.test(right[i].text)) &&
        !(number.test(t.text) && number.test(right[i].text)))) continue;
    const shape = (p: typeof a) => {
      const ids = new Map(p.locals.map((l, i) => [l.id, i]));
      return JSON.stringify(p.body, (key, value) => {
        if (key === 'location') return;
        if (key === 'localId') return ids.get(value);
        if (sparse && value?.kind === 'number') return { kind: 'number' };
        return value;
      });
    };
    if (shape(a) !== shape(b)) continue;
    const lineWidths = (text: string) => text.split('\n').map(line => line.length);
    const stable = oldText.length === newText.length && left.every((t, i) => isDeepStrictEqual(t.location, right[i].location)) &&
      isDeepStrictEqual(lineWidths(oldText), lineWidths(newText));
    return { names: new Set<string>(), tokens, stable };
  }
}

// Even a function connected to many callers can retain its project result
// when the edit preserves every input to binding and callback propagation.
function equivalentBodyEdit(before: FileAnalysis, after: FileAnalysis): LocalEdit | undefined {
  if (before.text.length !== after.text.length || !before.functions || before.pendingSignatures || before.context) return;
  const { start, oldEnd: end } = changedSpan(before.text, after.text);
  const fn = before.functions.find(f => f.body.start <= start && end <= f.body.end);
  if (start === end || !fn) return;
  const a = before.text.slice(fn.body.start, fn.body.end), b = after.text.slice(fn.body.start, fn.body.end);
  const left = tokenizeC(a, locationIn(a, '')), right = tokenizeC(b, locationIn(b, ''));
  const arithmetic = /^(?:[+*/%^|<>-]|<=|>=|==|!=)$/, number = /^(?:\d|\.\d)/;
  if (left.length !== right.length || !left.every((t, i) => isDeepStrictEqual(t.location, right[i].location) &&
      (t.text === right[i].text || arithmetic.test(t.text) && arithmetic.test(right[i].text) || number.test(t.text) && number.test(right[i].text)))) return;
  const changed = before.text.slice(start, end), replacement = after.text.slice(start, end);
  // Comments, line continuations, directive syntax and other ignored tokens can
  // change preprocessing even if they are absent from the arithmetic token list.
  if (!/^[a-zA-Z0-9.+*/%^|<>=! -]+$/.test(changed) || !/^[a-zA-Z0-9.+*/%^|<>=! -]+$/.test(replacement)) return;
  // Guard the whole function against changes in the expansion of a numeric
  // argument, such as token pasting or stringization through nested macros.
  return { names: new Set<string>(), tokens: cIdentifierNames(a), stable: true, exact: true };
}

function equalInputs(a: FileAnalysis, b: FileAnalysis) {
  a = unpackRegistrations(a); b = unpackRegistrations(b);
  const keys = new Set([...Object.keys(a), ...Object.keys(b)] as (keyof FileAnalysis)[]);
  for (const key of keys) {
    if (key === 'text' || a[key] === b[key]) continue;
    const left = JSON.stringify(a[key]), right = JSON.stringify(b[key]);
    if (left !== right && (!left || !right || !isDeepStrictEqual(JSON.parse(left), JSON.parse(right)))) return false;
  }
  return true;
}

function unchangedDisplayText(file: FileAnalysis, before: string, after: string) {
  const input = unpackRegistrations(file);
  if (file.references.some(r => r.inference && r.location.uri === file.uri &&
      before.slice(r.location.start, r.location.end) !== after.slice(r.location.start, r.location.end))) return false;
  for (const e of flowNodes([input.programs, input.initializers, input.registrationPrograms, input.registrationInitializers])) {
    const loc = e.kind === 'assign' ? e.left.location : e.kind === 'call' ? e.callee.location : undefined;
    if (loc?.uri === file.uri && before.slice(loc.start, loc.end) !== after.slice(loc.start, loc.end)) return false;
  }
  return true;
}

function sameNavigation(a: FileAnalysis, b: FileAnalysis) {
  // JSON is the public cache representation. Omitted optional values and
  // undefined properties on freshly analyzed records mean the same thing.
  const fields = ['symbols', 'references', 'functionArguments', 'callbackRegistrations', 'issues', 'callbackDiagnostics', 'callbackFallback', 'projectScoped'] as const;
  return fields.every(key => isDeepStrictEqual(JSON.parse(JSON.stringify([a[key]])), JSON.parse(JSON.stringify([b[key]]))));
}

function hasGeneratedUse(files: FileAnalysis[], target: string, names: Set<string>) {
  const pending: unknown[] = [];
  for (const file of files) {
    const allowed = new Set(file.uri === target ? file.symbols.filter(s => s.kind === 'function' && names.has(s.name)).map(s => s.id) : []);
    for (const fn of file.programs ?? []) if (!allowed.has(fn.id)) pending.push(fn.body);
    pending.push(file.initializers);
  }
  for (const node of flowNodes(pending)) if (node.kind === 'name' && names.has(node.name)) return true;
  return false;
}

export async function derivePrivateEdit(parser: Analyzer, archive: ResidentAnalysis, after: FileAnalysis,
  ordered: readonly [string, number, number][], skip: boolean, validPrevious: boolean, options: CallbackAnalysisOptions, memoryPressure: (reserve?: number) => boolean, checkpoint: () => void) {
  if (!validPrevious || after.context || after.pendingSignatures || !archive.callbacks || !archive.files.size || !/\.c$/i.test(after.uri) ||
      !archive.hasPublishedOrder(ordered) || archive.files.size + 1 !== ordered.length) return;
  const previous = archive.previousPage(after.uri);
  if (!previous || memoryPressure(largeSourceReservation(previous.entry.largeSourceChars ?? 0))) return;
  const record = await AnalysisCache.loadPinned(previous);
  if (record.skip !== skip || record.raw.expandMacros !== after.expandMacros || record.raw.analysisPolicy?.propagateCallbacks !== after.analysisPolicy?.propagateCallbacks) return;
  const threshold = Math.min(defaultWorkLimits.projectWork, defaultWorkLimits.functionWork);
  let previousWeight = record.flowWeight;
  if (previousWeight === undefined) return;
  for (const held of archive.files.values()) {
    if (held.weight === undefined) return;
    previousWeight += held.weight;
  }
  const sparse = previousWeight > threshold;
  const exact = equivalentBodyEdit(record.raw, after);
  const change = (exact && equalInputs(record.raw, after) ? exact : undefined) ??
    scalarBodyEdit(record.raw, after, sparse) ?? privateFunctionEdit(record.raw, after);
  if (!change || record.derived.issues.length || record.derived.callbackDiagnostics?.length) return;

  const names = new Map<string, string[]>();
  for (const [uri] of ordered) {
    const basename = uri.split('/').pop()!, existing = names.get(basename) ?? [];
    existing.push(uri); names.set(basename, existing);
  }
  const terms = [after.uri, ...change.names].map(term => Buffer.from(JSON.stringify(term).slice(1, -1)));
  // Other files may include implementation files, or store their exact symbol
  // IDs in an inferred call, macro expansion, or callback argument.
  for (const [uri, held] of archive.files) {
    checkpoint();
    if (options.shouldCancel?.() || memoryPressure() || held.weight === undefined || after.uri.startsWith(uri)) return;
    const deps = archive.dependencies.get(uri);
    if (deps?.sharedCallbackLimit && !change.exact) return;
    if (!deps || deps.opaque || deps.includes.some(inc => new URL(inc, uri).href === after.uri || decodeURIComponent(after.uri).endsWith('/' + includeSuffix(inc)))) return;
    if (change.changedLocals?.size && deps.uses.some(name => change.changedLocals!.has(name))) return;
    if (!change.stable && AnalysisCache.pinnedMentions(held.page, terms)) return;
  }

  const translation = new Map([[after.uri, record.raw]]);
  for (const [uri, source] of translation) {
    if (memoryPressure() || options.shouldCancel?.()) return;
    for (const event of source.preprocessor ?? []) {
      if (event.kind === 'define' && change.tokens.has(event.macro.name)) return;
      if (event.kind !== 'include') continue;
      const rel = new URL(event.path, uri).href, suffix = includeSuffix(event.path);
      const matches = !event.system && archive.files.has(rel) ? [rel] :
        (names.get(encodeURIComponent(suffix.split('/').pop()!)) ?? []).filter(candidate => decodeURIComponent(candidate).endsWith('/' + suffix));
      for (const path of matches) if (!translation.has(path)) {
        const held = archive.files.get(path);
        if (!held || memoryPressure(largeSourceReservation(held.counts.sourceChars))) return;
        translation.set(path, (await AnalysisCache.loadPinned(held.page)).raw);
      }
    }
  }
  const files = ordered.filter(([uri]) => translation.has(uri)).map(([uri]) => translation.get(uri)!);
  const i = files.indexOf(record.raw);
  let outsideWeight = 0;
  for (const [uri, held] of archive.files) if (!translation.has(uri)) outsideWeight += held.weight!;
  if (change.exact) {
    const control = { ...options, archivedFlowWeight: outsideWeight };
    const a = parser.expand(files, memoryPressure, true, { ...control, workBudget: new AnalysisWorkBudget(undefined, true) })[i];
    files[i] = after;
    const b = parser.expand(files, memoryPressure, true, { ...control, workBudget: new AnalysisWorkBudget(undefined, true) })[i];
    if (a.issues.length || b.issues.length || !equalInputs(a, b) || !unchangedDisplayText(b, record.raw.text, after.text) ||
        !unchangedDisplayText(after, record.raw.text, after.text) || !unchangedDisplayText(record.derived, record.raw.text, after.text) ||
        flowWeight(b) !== record.flowWeight || memoryPressure() || options.shouldCancel?.()) return;
    const patch: Partial<FileAnalysis> = {};
    const keys = new Set([...Object.keys(b), ...Object.keys(after), ...Object.keys(record.derived), ...Object.keys(record.raw)] as (keyof FileAnalysis)[]);
    for (const key of keys) {
      if (key === 'text') continue;
      if (workerFields.has(key)) {
        if (b[key] !== after[key]) Object.assign(patch, { [key]: b[key] });
      } else if (record.derived[key] !== record.raw[key]) {
        Object.assign(patch, { [key]: record.derived[key] });
      }
    }
    return reviseAnalysis(after, patch);
  }
  function derive(source: FileAnalysis, checking: boolean) {
    files[i] = source;
    const control = { ...options, archivedFlowWeight: outsideWeight, workBudget: new AnalysisWorkBudget(undefined, true),
      onProgress: checking ? undefined : options.onProgress };
    const expanded = parser.expand(files, memoryPressure, true, control);
    if (expanded.some(f => f.issues.some(issue => /limit|cancel|budget|opaque/i.test(issue))) ||
        (outsideWeight + expanded.reduce((sum, f) => sum + flowWeight(f), 0) > threshold) !== sparse ||
        (change!.names.size && hasGeneratedUse(expanded, after.uri, change!.names))) return;
    return parser.derive(files, memoryPressure, undefined, true, control, expanded)[i];
  }
  const check = derive(record.raw, true);
  if (!check || !sameNavigation(check, record.derived) || memoryPressure() || options.shouldCancel?.()) return;
  const result = derive(after, false);
  if (result && !result.issues.length && !result.callbackDiagnostics?.length && !memoryPressure() && !options.shouldCancel?.()) return result;
}
