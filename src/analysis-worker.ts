import { createHash } from 'node:crypto';
import { derivePrivateEdit } from './private-function-edit';
import { capturePublishedNavigation, restorePublishedNavigation, readNavigationSnapshot, writeNavigationSnapshot, copyNavigationSnapshot } from './navigation-restart-cache';
import { ResidentAnalysis, fileCounts, FileCounts, flowWeight } from './resident-analysis';
import { snapshotDependencies } from './snapshot-dependencies';
import { mayHaveCalls, reviseAnalysis, WorkerReferences } from './worker-references';
import { callbackSampleLimit, trimCallbackDiagnostics } from './callback-diagnostics';
import { parentPort, resourceLimits, threadId, workerData } from 'node:worker_threads';
import path from 'node:path';
import { open } from 'node:fs/promises';
import { constants } from 'node:fs';
import { getHeapStatistics, serialize, deserialize } from 'node:v8';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { createAnalyzer } from './analyzer';
import { clearMacroCache } from './project-analysis';
import { FileAnalysis, ReferenceRecord, SymbolRecord, QueueAnalysisSummary, fileKey, symbolRevision } from './model';
import { AnalysisPhase, WorkerDiagnostics } from './diagnostics';
import { AnalysisCache, CachedAnalysis, CacheSaveResult, maxGenerationBytes, PinnedRecord } from './analysis-cache';
import { SearchStore } from './search-store';
import { readBuildHeaders, type HeaderIndexRef } from './build-input-history';
import { encodeNavigation, navigationUndefs, shouldPage, isNavigationPacket, type NavigationPacket, type PublishedSymbolPages } from './navigation-pages';
import { packRegistrations } from './registration-storage';
import { IncrementalAnalysis } from './incremental-analysis';
import { analyzeHeader, type HeaderRequest } from './header-context';
import { BuildAnalysis } from './build-analysis';
import { BuildEpoch, BuildProfile, BuildSourceScope, CompileUnitContext, fingerprintBuildInput, canonicalBuildUri, resolveBuildUri } from './build-context';
import { fitsIncrementalGraphs, linuxHeap } from './analysis-heap';
import { AnalysisWorkBudget, defaultWorkLimits } from './analysis-budget';
import { checkSourceSize, largeSourceReservation, sourceDecoder } from './source-encoding';
import { Minimatch } from 'minimatch';
const analyzer = createAnalyzer(path.join(workerData.assets, 'web-tree-sitter.wasm'), path.join(workerData.assets, 'tree-sitter-c.wasm'));
const foreground = workerData.foreground ? new Int32Array(workerData.foreground) : undefined;
let pausedMs = 0;
function waitForForeground() {
  if (!foreground || Atomics.load(foreground, 0) !== 0) return;
  const started = performance.now();
  while (Atomics.load(foreground, 0) === 0) Atomics.wait(foreground, 0, 0);
  pausedMs += performance.now() - started;
}
let lastWorkSignal = 0;
function workCheckpoint() {
  waitForForeground();
  if (!workerData.isolated) return;
  const now = Date.now();
  if (now >= lastWorkSignal && now - lastWorkSignal < 1_000) return;
  lastWorkSignal = now;
  parentPort!.postMessage({ workProgress: true });
}
function send(message: object, resume?: Uint8Array) {
  waitForForeground();
  if (!workerData.isolated) { parentPort!.postMessage(message); return; }
  const bytes = serialize(message);
  waitForForeground();
  parentPort!.postMessage({ id: 'id' in message ? message.id : undefined, bytes, resume, diagnostics: 'diagnostics' in message },
    resume ? [bytes.buffer as ArrayBuffer, resume.buffer as ArrayBuffer] : [bytes.buffer as ArrayBuffer]);
}
type BasicRelationFile = Pick<FileAnalysis, 'uri' | 'projectScoped' | 'references' | 'functionArguments' | 'callbackRegistrations' | 'callbackDiagnostics' | 'callbackFallback' | 'issues'>;
export type RelationTransfer = { requestId: number; buildEpoch?: BuildEpoch } & (
  { type: 'basic-file'; file: BasicRelationFile; version: number } |
  { type: 'basic-ready' } |
  { type: 'derived-file' | 'build-file'; file: FileAnalysis; stamp: number }
);
export type RelationResult = { stale: boolean; sessionFilesMissing?: boolean; buildCacheFailed?: boolean; discarded?: boolean; cancelled?: boolean; buildVersions?: [string, number][]; buildEpoch?: BuildEpoch };
let transferAck: { id: number; resolve: (accepted: boolean) => void } | undefined;
async function transfer(message: RelationTransfer) {
  // Wait until the host has consumed this file before serializing the next one.
  const ack = new Promise<boolean>(resolve => { transferAck = { id: message.requestId, resolve }; });
  try { send(message); return await ack; }
  finally { transferAck = undefined; }
}

async function readDiskSource(uri: string, encoding?: string) {
  const file = await open(new URL(uri), constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = await file.stat();
    if (!stat.isFile()) throw new Error('Source is not a regular file');
    checkSourceSize(0, stat.size);
    let decoder: ReturnType<typeof sourceDecoder> | undefined;
    let text = '', bytes = 0;
    // Stop at the opened file's extent even if a writer keeps appending.
    for await (const chunk of file.createReadStream({ end: stat.size, autoClose: false })) {
      workCheckpoint();
      bytes += chunk.length;
      decoder ??= sourceDecoder(chunk, encoding);
      text += decoder.write(chunk);
      checkSourceSize(text.length, bytes);
      checkSourceMemory();
    }
    const current = await file.stat();
    if (bytes !== stat.size || current.size !== stat.size || current.mtimeMs !== stat.mtimeMs) throw new Error('Source changed while reading');
    text += decoder?.end() ?? '';
    checkSourceSize(text.length);
    return text;
  } finally { await file.close(); }
}

type SourceRequest = { sourceEpoch?: number; deferred?: boolean } & (
  { id: number; uri: string; text: string; skip: boolean; expandMacros?: boolean; propagateCallbacks?: boolean; type?: 'analyze'; reuseSourceText?: boolean }
  | { type: 'analyze-disk'; id: number; uri: string; encoding?: string; skip: boolean; expandMacros?: boolean; propagateCallbacks?: boolean }
  | { type: 'cache-restore'; id: number; uri: string; text?: string; encoding?: string; skip: boolean; expandMacros?: boolean; propagateCallbacks?: boolean }
  | { type: 'remove'; uri: string } | { type: 'reset' });
type Request = SourceRequest
  | (HeaderRequest & {id:number})
  | { type: 'build-headers'; headers?: HeaderIndexRef }
  | { type: 'navigation-preview'; id: number; uri: string; encoding: string; digest: string; skip: boolean; unit?: CompileUnitContext }
  | { type: 'derive'; id: number; headerKey?: string; analyzeCallbacks?: boolean; cancellation?: SharedArrayBuffer; versions: [string, number, number][]; buildProfile?: BuildProfile; buildScope?: BuildSourceScope; buildEpoch?: BuildEpoch; buildPending?: boolean; buildVersions?: [string, number][]; restoreLimitedBuild?: boolean; skipBuildCacheSave?: boolean }
  | { type: 'cache-init'; id: number; directory: string; key: string; legacyRoots?: string[]; includeOrder?: boolean }
  | { type: 'cache-validate'; id: number; versions: [string, number, number][]; analyzeCallbacks?: boolean; buildEpoch?: BuildEpoch }
  | { type: 'cache-save'; id: number; cancellation?: SharedArrayBuffer; versions: [string, number, number][] }
  | { type: 'diagnostics' };
let archive = new ResidentAnalysis();
let callbacks = true, buildActive = false;
const raw = new Map<string, { id: number; file: FileAnalysis; counts: FileCounts; skip: boolean; expandMacros: boolean }>();
const searchStore = workerData.searchPath ? new SearchStore(workerData.searchPath, workerData.navigationEnabled ? 'native' : undefined) : undefined;
const referenceStore = workerData.referenceDirectory ? new WorkerReferences(workerData.referenceDirectory, true) : undefined;
function storeRaw(file: FileAnalysis) {
  // Declarations in a generated header often share scopes, types and signatures.
  // These fields are immutable after parsing and stay live during relation analysis.
  const scopes = new Map<number, NonNullable<SymbolRecord['scope']>>();
  const types = new Map<string, NonNullable<SymbolRecord['type']>>();
  const signatures = new Map<string, NonNullable<SymbolRecord['signature']>>();
  function share<T>(table: Map<string, T>, value: T) {
    const key = JSON.stringify(value), previous = table.get(key);
    if (previous !== undefined) return previous;
    table.set(key, value);
    return value;
  }
  for (const symbol of file.symbols) {
    if (symbol.scope) {
      const previous = scopes.get(symbol.scope.start);
      if (previous?.end === symbol.scope.end) symbol.scope = previous;
      else scopes.set(symbol.scope.start, symbol.scope);
    }
    if (symbol.type) symbol.type = share(types, symbol.type);
    if (symbol.signature) symbol.signature = share(signatures, symbol.signature);
  }
  const packed = packRegistrations(file);
  return referenceStore ? referenceStore.retain(packed) : packed;
}
const stamps = new WeakMap<FileAnalysis, number>(); let serial = 0;
// Header edits can change a source's declarations without changing its raw version.
const publishedSymbols = new WeakMap<FileAnalysis, object>();
// An unedited caller can acquire or lose a registration when another source
// changes. Keep only a digest, so paging out a result releases its references.
interface BasicCalls { digest: string; candidates: number; registrations: number }
const noCalls: BasicCalls = {digest:'', candidates:0, registrations:0};
const publishedCalls = new WeakMap<FileAnalysis, BasicCalls>();
const callDigests = new WeakMap<FileAnalysis, BasicCalls>();
const editedInputs = new WeakSet<FileAnalysis>();
const detailSources = new WeakMap<FileAnalysis, string[]>();
type SourceRecord = CachedAnalysis & { basicCallbackDigest?: string; basicCallbackCandidates?: number; basicRegistrations?: number };
function callbackDigest(file: FileAnalysis) {
  const known = callDigests.get(file);
  if (known !== undefined) return known;
  let hash: ReturnType<typeof createHash> | undefined, candidates = 0;
  if (mayHaveCalls(file, 'boundCalls')) for (const ref of file.references) {
    if (ref.kind !== 'call' || (ref.callKind !== 'registered' && ref.callKind !== 'inferred')) continue;
    if (ref.callKind === 'registered') candidates++;
    hash ??= createHash('sha256');
    hash.update(JSON.stringify([ref.location.start, ref.location.end, ref.targetId, ref.name, ref.inference?.evidence]));
  }
  const summary = {digest: hash?.digest('hex') ?? '', candidates, registrations: file.callbackRegistrations?.length ?? 0};
  callDigests.set(file,summary);
  return summary;
}
function rememberDetailSources(original: FileAnalysis, file: FileAnalysis) {
  // If only detailed analysis found a target, two empty basic results can
  // straddle an edit to its registration. Retain the source IDs of that proof.
  detailSources.delete(original);
  if (original === file || !mayHaveCalls(file)) return;
  const sources = new Set<string>(), references = file.references;
  let inferred = false;
  for (const ref of references) {
    if (ref.kind !== 'call') continue;
    inferred ||= ref.callKind === 'inferred';
    for (const { location } of ref.inference?.evidence ?? ref.expansion?.chain ?? []) {
      if (location.uri !== file.uri) sources.add(location.uri);
    }
  }
  if (inferred) for (const uri of file.macroOrigins ?? []) sources.add(uri);
  if (sources.size) detailSources.set(original, [...sources]);
}
function restoreCallbackDigest(original: FileAnalysis, record: SourceRecord) {
  // The detailed pass may replace a registration with stronger evidence or
  // additional targets. Compare successive basic results, including on restart.
  const basic = record.basicCallbackDigest === undefined ? callbackDigest(record.derived) :
    {digest:record.basicCallbackDigest, candidates:record.basicCallbackCandidates ?? 0, registrations:record.basicRegistrations ?? 0};
  publishedCalls.set(original,basic);
  callDigests.set(record.derived,basic);
  rememberDetailSources(original, record.derived);
}
function sourceStamp(file: FileAnalysis, original: FileAnalysis, version: number) {
  if (file === original) return -version;
  let stamp = stamps.get(file);
  if (stamp === undefined) { stamp = ++serial; stamps.set(file, stamp); }
  return stamp;
}
function navigationFacts(file: FileAnalysis): FileAnalysis {
  const descriptors = Object.getOwnPropertyDescriptors(file);
  for (const key of ['programs', 'initializers', 'argumentPrograms', 'packedRegistrations', 'registrationPrograms', 'registrationInitializers',
    'statementConditions', 'preprocessor', 'functions', 'directives', 'splitStatements', 'macroOrigins'] as const) delete descriptors[key];
  const facts = Object.defineProperties({}, descriptors) as FileAnalysis;
  facts.macroUndefs = navigationUndefs(file);
  return facts;
}
const publishedSymbolPages: PublishedSymbolPages = new WeakMap();
const publishedLayouts = new WeakMap<FileAnalysis, NavigationPacket['navigation']>();
function forIndex(file: FileAnalysis): FileAnalysis {
  const navigation = navigationFacts(file);
  if (!workerData.isolated) return navigation;
  const packet = encodeNavigation(navigation, searchStore, publishedSymbolPages);
  if (isNavigationPacket(packet) && packet.navigation.search?.paged) publishedLayouts.set(file, packet.navigation);
  return packet;
}
function retainFacts(current: ReferenceRecord[]|undefined, basic: ReferenceRecord[]|undefined) {
  const ids=new Set(current?.map(ref=>ref.id));const extra=basic?.filter(ref=>!ids.has(ref.id));
  return extra?.length?[...(current??[]),...extra]:current;
}
const scratch: string | undefined = workerData.scratch ?? workerData.referenceDirectory;
let cacheConfig: Extract<Request, {type:'cache-init'}> | undefined;
let cache: AnalysisCache | undefined;
async function openCache(config: NonNullable<typeof cacheConfig>) {
  cacheConfig = config;
  cache = await AnalysisCache.open(config.directory, config.key);
  cache.legacyRoots = config.legacyRoots ?? [];
  await buildAnalysis.setCache(path.join(config.directory, 'build-facts'), config.key);
  return cache;
}
const incremental = new IncrementalAnalysis(workCheckpoint);
const basicIncremental = new IncrementalAnalysis(workCheckpoint);
const buildAnalysis = new BuildAnalysis(referenceStore), buildIncremental = new IncrementalAnalysis(workCheckpoint);
let activeBuildEpoch: BuildEpoch | undefined;
let activeSourceEpoch: number | undefined;
let savedVersions = new Map<string, { id: number; stamp: number }>();
type Snapshot = Map<string, { id: number; stamp: number; file: FileAnalysis }>;
const restored: Snapshot = new Map();
let derivedSnapshot: Snapshot | undefined;
function matches(versions: [string, number, number][], snapshot: Snapshot | undefined) {
  return !!snapshot && snapshot.size === raw.size && raw.size + archive.files.size === versions.length && new Set(versions.map(([uri]) => uri)).size === versions.length &&
    versions.every(([uri, id, stamp]) => {
      const held = archive.files.get(uri);
      return held ? held.id === id && held.stamp === stamp :
        raw.get(uri)?.id === id && snapshot.get(uri)?.id === id && snapshot.get(uri)?.stamp === stamp;
    });
}
let queue = Promise.resolve();
let run = 0, lastReport = 0;
const capped = workerData.isolated && linuxHeap &&
  resourceLimits.maxOldGenerationSizeMb === linuxHeap.maxOldGenerationSizeMb;
function memory(current: AnalysisPhase | 'idle' = 'idle') {
  const heap = getHeapStatistics();
  const heapBudgetFraction = capped ? 0.75 : 0.6;
  // Leave room for promotion when the old generation is smaller than the combined heap.
  const oldGenerationLimit = (resourceLimits.maxOldGenerationSizeMb ?? 0) * 1024 * 1024;
  const heapLimit = oldGenerationLimit > 0 ? Math.min(heap.heap_size_limit, oldGenerationLimit * 0.85 / heapBudgetFraction) : heap.heap_size_limit;
  // The synchronous callback pass cannot admit another source parse. It can
  // borrow part of that reserve, still leaving 336 MiB and 15% of old space.
  const analysisGuard = capped && current === 'callbacks'
    ? Math.min(heapLimit - 336 * 1024 ** 2, oldGenerationLimit * 0.85)
    : heapLimit * heapBudgetFraction;
  return { at: Date.now(), heapUsed: heap.used_heap_size, heapLimit, analysisGuard, external: heap.external_memory };
}
function freshDiagnostics(): WorkerDiagnostics {
  const sample = memory();
  return { run: `${process.pid}:${threadId}:${++run}`, phase: 'idle', sample, peakHeap: sample.heapUsed, phases: {},
    counts: { files: 0, sourceChars: 0, references: 0, programs: 0, macroFiles: 0 } };
}
let diagnostics = freshDiagnostics();
function report(force = false) {
  diagnostics.analysisThread = threadId;
  diagnostics.residentFiles = raw.size;
  const sample = diagnostics.sample = memory(diagnostics.phase);
  diagnostics.peakHeap = Math.max(diagnostics.peakHeap, sample.heapUsed);
  if (force || sample.at - lastReport >= 500) {
    lastReport = sample.at;
    send({ type: 'diagnostics', diagnostics, buildEpoch: activeBuildEpoch, sourceEpoch: activeSourceEpoch });
  }
}
function phase(value: AnalysisPhase | 'idle') {
  if (diagnostics.phase === value) return;
  const previous = diagnostics.phase, sample = memory(previous);
  diagnostics.peakHeap = Math.max(diagnostics.peakHeap, sample.heapUsed);
  if (previous !== 'idle') diagnostics.phases[previous]!.after = sample;
  diagnostics.phase = value;
  if (value !== 'idle') {
    const firstSource = value === 'sources' ? diagnostics.phases.sources?.before : undefined;
    diagnostics.phases[value] = { before: firstSource ?? memory(value) };
  }
  report(true);
}
let collectingSources = false;
function startAnalysis(step: 'source' | 'derive') {
  // A failed file or a deferred edit can leave the worker idle mid-batch.
  // The first limit and source checkpoint belong to the whole batch through derive.
  if (!collectingSources && diagnostics.phase === 'idle' && Object.keys(diagnostics.phases).length) {
    diagnostics = { ...freshDiagnostics(), counts: diagnostics.counts };
  }
  collectingSources = step === 'source';
  phase('sources');
}
function count(file: FileCounts, sign: number) {
  const counts = diagnostics.counts;
  counts.files += sign; counts.sourceChars += sign * file.sourceChars;
  counts.references += sign * file.references; counts.programs += sign * file.programs;
  counts.macroFiles += sign * file.macroFiles;
}
function remove(uri: string) {
  const previous = raw.get(uri), held = archive.files.get(uri);
  if (previous) count(previous.counts, -1);
  if (held) count(held.counts, -1);
  archive.files.delete(uri);
  raw.delete(uri); restored.delete(uri); derivedSnapshot = undefined;
}
function release(parser: Awaited<typeof analyzer>) {
  raw.clear(); restored.clear(); derivedSnapshot = new Map();
  releaseIncremental(parser);
  referenceStore?.clear();
  report(true);
}
function releaseIncremental(parser: Awaited<typeof analyzer>) {
  basicIncremental.clear();
  incremental.clear();
  buildIncremental.clear();
  parser.reset();
}
function keepIncremental() {
  return !capped || fitsIncrementalGraphs(diagnostics.counts, diagnostics.sample.analysisGuard!);
}
async function activate(affected?: ReadonlySet<string>, cancelled?: () => boolean) {
  for (const [uri, file] of archive.files) {
    if (affected && !affected.has(uri)) continue;
    workCheckpoint();
    if (cancelled?.()) return false;
    checkSourceMemory();
    checkLargeSource(file.counts.sourceChars);
    const record = await AnalysisCache.loadPinned(file.page);
    const sameSymbols = record.raw.symbols === record.derived.symbols;
    const original = storeRaw(record.raw);
    raw.set(uri, { id: file.id, file: original, counts: file.counts, skip: record.skip, expandMacros: record.expandMacros });
    publishedSymbols.set(original, sameSymbols ? symbolRevision(original) : {});
    restoreCallbackDigest(original, record);
    archive.files.delete(uri);
  }
  // A full activation owns all raw inputs again. The old dependency graph
  // and pinned files cannot participate in another archived edit.
  if (!archive.files.size) await archive.clear();
  return true;
}
const memoryPressure = (reserve = 0) => {
  waitForForeground();
  report();
  // Reserve room for graph indexes, literal arguments and the next source edit.
  const budget = diagnostics.sample.analysisGuard!;
  // Macro expansion can allocate heavily without touching a reference page.
  if (diagnostics.sample.heapUsed > 1024 ** 3) referenceStore?.trimMemory();
  let limited = diagnostics.sample.heapUsed + reserve > budget;
  if (limited && (!diagnostics.firstLimit || reserve) && referenceStore) {
    // Restoring and decoding pages can leave garbage above the budget even
    // when the live index fits. Measure again before truncating analysis.
    referenceStore.trimMemory(true);
    report();
    limited = diagnostics.sample.heapUsed + reserve > budget;
  }
  if (limited && !diagnostics.firstLimit) {
    diagnostics.firstLimit = { phase: diagnostics.phase, sample: diagnostics.sample }; report(true);
  }
  return limited;
};
function checkSourceMemory() {
  if (memoryPressure()) throw new Error('Source analysis memory budget reached. Narrow Include/Exclude, then Rebuild index.');
}
function checkLargeSource(chars: number) {
  checkSourceSize(chars);
  const reserve = largeSourceReservation(chars);
  if (reserve && memoryPressure(reserve))
    throw new Error('Source analysis memory budget reached while preparing a large file');
}
// The controller keeps navigation live while the analysis isolate is idle.
// Transfer only version metadata and the dependency index, never analysis IR.
function checkpoint() {
  if (!workerData.scratch || !archive.validated || raw.size || !archive.files.size || !cacheConfig || buildActive) return;
  const snapshot = serialize({ archive, cacheConfig, serial, diagnostics, activeBuildEpoch });
  return Uint8Array.from(deflateRawSync(snapshot, { level: 1 }));
}

async function resume() {
  const state = deserialize(inflateRawSync(workerData.resume));
  workerData.resume = undefined;
  archive = Object.assign(new ResidentAnalysis(), state.archive);
  callbacks = archive.callbacks;
  serial = state.serial;
  diagnostics = state.diagnostics;
  activeBuildEpoch = state.activeBuildEpoch;
  derivedSnapshot = new Map();
  await openCache(state.cacheConfig);
  report(true);
}
if (workerData.resume) queue = resume();

parentPort!.on('message', (request: Request | { type: 'transfer-ack'; id: number; accepted: boolean }) => {
  if (request.type === 'transfer-ack') {
    if (transferAck?.id === request.id) transferAck.resolve(request.accepted);
    return;
  }
  queue = queue.then(async () => {
    waitForForeground();
    if (request.type === 'diagnostics') { report(true); return; }
    if (request.type === 'derive' || request.type === 'cache-validate') {
      activeSourceEpoch = undefined;
      activeBuildEpoch = request.buildEpoch;
    } else if ('sourceEpoch' in request) {
      activeSourceEpoch = request.sourceEpoch;
      activeBuildEpoch = undefined;
    }
    if (request.type === 'remove') { remove(request.uri); report(request.deferred); return; }
    if (request.type === 'build-headers') {
      try { searchStore?.indexBuildHeaders(request.headers,readBuildHeaders); }
      catch (error) { console.warn('Build header index unavailable', error); }
      return;
    }
    let cleanup: (() => void) | undefined;
    const deriveCancellation = request.type === 'derive' && request.cancellation
      ? new Int32Array(request.cancellation) : undefined;
    const deriveCancelled = () => !!deriveCancellation && Atomics.load(deriveCancellation, 0) !== 0;
    try {
      const parser = await analyzer;
      if (request.type === 'active-header') {
        const included=searchStore?.buildHeaders(request.headers.key,request.source,request.object)?.includes(request.header);
        const file=included && !memoryPressure() ? await analyzeHeader(request,parser) : undefined;
        send({id:request.id,result:file && forIndex(file)}); return;
      }
      if (request.type === 'navigation-preview') {
        const text = await readDiskSource(request.uri, request.encoding);
        checkLargeSource(text.length);
        const matches = !memoryPressure() && createHash('sha256').update(text).digest('hex') === request.digest;
        const file = matches ? await parser.preview(request.uri, text, request.unit, request.skip) : undefined;
        send({ id: request.id, result: file && forIndex(file) }); return;
      }
      if (request.type === 'reset') { await archive.clear(); buildActive = false; raw.clear(); restored.clear(); savedVersions.clear(); derivedSnapshot = undefined; basicIncremental.clear(); incremental.clear(); buildAnalysis.clear(); buildIncremental.clear(); referenceStore?.clear(); parser.reset(); diagnostics = freshDiagnostics(); report(true); return; }
      if (request.type === 'cache-init') {
        parser.clearPreviews();
        if (cacheConfig?.directory !== request.directory || cacheConfig.key !== request.key) archive.validated = false;
        cache = await openCache(request); restored.clear(); savedVersions.clear(); derivedSnapshot = undefined;
        send({ id: request.id, result: { state: cache.state, ...(request.includeOrder && { order: cache.publishedOrder }),
          ...(cache.reason ? { reason: cache.reason } : {}), ...(cache.savedVersion === undefined ? {} : { savedVersion: cache.savedVersion }) } }); return;
      }
      if (request.type === 'cache-restore') {
        if (memoryPressure()) { send({ id: request.id, result: { hit: false } }); return; }
        const text = request.text ?? await readDiskSource(request.uri, request.encoding);
        // A later cache miss can force every pinned file to be hydrated.
        // Reject a source we cannot reopen before publishing its old relations.
        checkLargeSource(text.length);
        const expand = request.expandMacros !== false, propagate = request.propagateCallbacks !== false;
        const directory = cache?.publishedDirectory;
        const pinned = referenceStore && directory && archive.pin(cache!, scratch!, workCheckpoint)?.get(request.uri);
        const verified = !!pinned && cache!.verifyPinned(pinned, text, request.skip, expand);
        if (pinned && verified) {
          const snapshot = readNavigationSnapshot(directory!, pinned.entry.digest, request.uri, propagate);
          // Older navigation snapshots omitted undef positions.
          if (snapshot && snapshot.file.macroUndefs === undefined) snapshot.file.macroUndefs = text.includes('undef') ? null : [];
          const matches = snapshot?.counts.sourceChars === text.length;
          const packet = matches && snapshot?.pages && restorePublishedNavigation(snapshot, text, searchStore);
          if (matches && snapshot && (!snapshot.pages || packet)) {
            remove(request.uri);
            const stamp = ++serial;
            count(snapshot.counts, 1);
            archive.files.set(request.uri, { id: request.id, stamp, page: pinned, counts: snapshot.counts, weight: snapshot.weight,
              callbackSamples: snapshot.file.callbackDiagnostics?.length });
            archive.dependencies.set(request.uri, snapshot.dependencies);
            snapshot.file.text = text;
            const file = packet || (workerData.isolated ? encodeNavigation(snapshot.file, searchStore) : snapshot.file);
            report(true);
            send({ id: request.id, result: { hit: true, file, stamp } });
            return;
          }
        }
        const record = await cache?.restore(request.uri, text, request.skip, expand, propagate);
        if (!record) { send({ id: request.id, result: { hit: false, ...(cache?.state === 'invalid' ? { invalid: true } : {}) } }); return; }
        remove(request.uri);
        const counts = fileCounts(record.raw);
        count(counts, 1);
        const page = pinned && cache?.canValidateRelations && !record.raw.context && (!pinned.entry.compressedDigest || verified) ? pinned : undefined;
        if (page) {
          const stamp = ++serial;
          archive.files.set(request.uri, { id: request.id, stamp, page, counts, weight: record.flowWeight,
            callbackSamples: record.derived.callbackDiagnostics?.length });
          archive.dependencies.set(request.uri, snapshotDependencies(record.raw, record.derived));
          report(true);
          send({ id: request.id, result: { hit: true, file: forIndex(record.derived), stamp } });
          return;
        }
        const sameSymbols = record.raw.symbols === record.derived.symbols;
        const original = storeRaw(record.raw);
        raw.set(request.uri, { id: request.id, file: original, counts, skip: record.skip, expandMacros: record.expandMacros });
        if (!cache?.canValidateRelations) {
          // The parsed source is current, but its saved calls must stay hidden
          // until this pass publishes fresh registrations.
          send({ id: request.id, result: { hit: true, file: forIndex(original), stamp: -request.id } });
          report(true); return;
        }
        publishedSymbols.set(original, sameSymbols ? symbolRevision(original) : {});
        restoreCallbackDigest(original, record);
        const stamp = ++serial; stamps.set(record.derived, stamp);
        referenceStore?.retain(record.derived);
        restored.set(request.uri, { id: request.id, stamp, file: record.derived });
        send({ id: request.id, result: { hit: true, file: forIndex(record.derived), stamp } }); report(true); return;
      }
      if (request.type === 'cache-validate') {
        const valid = !!cache?.matches(request.versions.map(([uri]) => uri)) && matches(request.versions, restored);
        archive.validated = valid && !raw.size;
        archive.callbacks = callbacks = request.analyzeCallbacks !== false;
        archive.recordMode();
        if (archive.validated) {
          release(parser);
        } else if (valid && !archive.files.size) {
          derivedSnapshot = new Map(restored);
          savedVersions = new Map(request.versions.map(([uri, id, stamp]) => [uri, { id, stamp }]));
          if (keepIncremental()) {
            incremental.seed(request.versions.map(([uri]) => raw.get(uri)!.file), request.versions.map(([uri]) => restored.get(uri)!.file), request.analyzeCallbacks);
            basicIncremental.seed(request.versions.map(([uri]) => raw.get(uri)!.file), request.versions.map(([uri]) => restored.get(uri)!.file), false);
          } else releaseIncremental(parser);
          report(true);
        } else {
          restored.clear();
          referenceStore?.trimMemory(true);
        }
        send({ id: request.id, result: { valid } }, valid ? checkpoint() : undefined); return;
      }
      if (request.type === 'cache-save') {
        let result: CacheSaveResult = { saved: false, reason: 'No current derived snapshot' };
        if (cache && matches(request.versions, derivedSnapshot)) {
          const versions = request.versions;
          const next = new ResidentAnalysis();
          const canRelease = referenceStore && !buildActive;
          const weights = new Map<string, number>();
          function* records(): Iterable<SourceRecord | { reuse: PinnedRecord }> {
            for (const [uri] of versions) {
              const held = archive.files.get(uri);
              if (held) {
                next.dependencies.set(uri, archive.dependencies.get(uri)!);
                yield { reuse: held.page };
                continue;
              }
              const input = raw.get(uri)!;
              const derived = derivedSnapshot!.get(uri)!.file;
              const weight = flowWeight(derived);
              if (canRelease) {
                weights.set(uri, weight);
                next.dependencies.set(uri, snapshotDependencies(input.file, derived));
              }
              yield { raw: input.file, derived, skip: input.skip, expandMacros: input.expandMacros, flowWeight: weight,
                basicCallbackDigest: publishedCalls.get(input.file)?.digest ?? '',
                basicCallbackCandidates: publishedCalls.get(input.file)?.candidates ?? 0,
                basicRegistrations: publishedCalls.get(input.file)?.registrations ?? 0 };
            }
          }
          const reusable = new Set(versions.filter(([uri, id, stamp]) => savedVersions.get(uri)?.id === id && savedVersions.get(uri)?.stamp === stamp).map(([uri]) => uri));
          const cancellation = request.cancellation && new Int32Array(request.cancellation);
          const checkCancellation = () => {
            if (cancellation && Atomics.load(cancellation, 0)) throw new Error('Cache save cancelled');
          };
          const previousDirectory = cache.publishedDirectory;
          result = await cache.save(records(), reusable, () => {
            workCheckpoint();
            checkCancellation();
          }, checkCancellation);
          if (result.saved) {
            savedVersions = new Map(versions.map(([uri, id, stamp]) => [uri, { id, stamp }]));
            if (canRelease && !result.skipped && cache.canValidateRelations) {
              const pins = next.pin(cache, scratch!, workCheckpoint);
              if (pins) {
                const directory = cache.publishedDirectory!;
                let remaining = maxGenerationBytes;
                for (const page of pins.values()) remaining -= page.bytes;
                for (const [uri, id, stamp] of versions) {
                  workCheckpoint();
                  const held = archive.files.get(uri);
                  const page = pins.get(uri)!;
                  if (page.entry.compressedDigest && remaining > 32) {
                    if (held && previousDirectory) {
                      remaining -= copyNavigationSnapshot(previousDirectory, directory, uri, remaining);
                    } else if (!held) {
                      const input = raw.get(uri)!;
                      if (!input.file.context) {
                        const derived = derivedSnapshot!.get(uri)!.file;
                        const file = navigationFacts(derived);
                        file.text = '';
                        const facts = { file, counts: input.counts, dependencies: next.dependencies.get(uri)!,
                          weight: weights.get(uri)!, callbacks: input.file.analysisPolicy?.propagateCallbacks ?? true };
                        const layout = publishedLayouts.get(derived);
                        const snapshot = layout && searchStore && capturePublishedNavigation(facts, layout, searchStore);
                        remaining -= writeNavigationSnapshot(directory, page.entry.digest, snapshot || facts, remaining);
                      }
                    }
                  }
                  next.files.set(uri, { id, stamp, page,
                    counts: held?.counts ?? raw.get(uri)!.counts,
                    callbackSamples: held ? held.callbackSamples : derivedSnapshot!.get(uri)!.file.callbackDiagnostics?.length,
                    weight: held ? held.weight : weights.get(uri) });
                }
                next.validated = true; next.callbacks = callbacks; next.recordMode();
                await archive.clear(); archive = next;
                release(parser);
              }
            }
          }
        }
        send({ id: request.id, result }, result.saved && !result.skipped ? checkpoint() : undefined); return;
      }
      if (request.type === 'derive') {
        cleanup = parser.clearPreviews;
        if (request.versions.some(([uri, id]) => (raw.get(uri) ?? archive.files.get(uri))?.id !== id)) {
          send({ id: request.id, result: { stale: true, files: [] } }); return;
        }
        startAnalysis('derive');

        const active = new Set(request.versions.map(([uri]) => uri));
        for (const uri of [...raw.keys(), ...archive.files.keys()]) if (!active.has(uri)) remove(uri);
        const changed: FileAnalysis[] = [], versions: [string, number][] = [];
        const transferScope = { requestId: request.id, buildEpoch: request.buildEpoch };
        const discard = () => {
          send({ id: request.id, result: { stale: false, discarded: true } });
          phase('idle');
        };
        diagnostics.callbacks = undefined;
        const levels: NonNullable<WorkerDiagnostics['callbackLevels']> = {};
        diagnostics.callbackLevels = levels;
        let lastSent: WorkerDiagnostics['callbacks'];
        const control = {
          registrationSession: {},
          onQueue: (summary: QueueAnalysisSummary) => {
            const prior = levels.queue;
            if (!prior) { levels.queue = {...summary}; return; }
            // Multiple dirty components may run in one worker request.
            const order = ['skipped','completed','work','memory','cancelled'];
            if (order.indexOf(summary.outcome) > order.indexOf(prior.outcome)) prior.outcome = summary.outcome;
            for (const key of ['checks','runs','added','limited'] as const) prior[key] += summary[key];
            if (summary.limits) {
              const counts = prior.limits ??= {};
              for (const why of ['project','path','evidence','depth'] as const)
                if (summary.limits[why]) counts[why] = (counts[why] ?? 0) + summary.limits[why];
            }
          },
          // Whole-project diagnostic tables can export hundreds of exact slots.
          // Keep a finite bound alongside the existing work/cancellation/heap guards.
          storageLimit: 1024,
          onFileProgress: workCheckpoint,
          now: () => performance.now() - pausedMs,
          shouldCancel: () => {
            waitForForeground();
            return deriveCancelled();
          },
          onProgress: (progress: NonNullable<WorkerDiagnostics['callbacks']>) => {
            if (referenceStore?.compactCallbackScratch && progress.stage === 'registrations' && diagnostics.callbacks?.stage !== 'registrations')
              referenceStore.trimMemory(true);
            diagnostics.callbacks = progress;
            if (progress.stage === 'registrations') {
              if (progress.cached) levels.reusedRegistrations = true;
            } else if (progress.stage !== 'queue' && request.analyzeCallbacks !== false) {
              const {stage,outcome,evaluations,functionsDone,functionsTotal,cached} = progress;
              levels.ordered = {stage,outcome,evaluations,functionsDone,functionsTotal,cached};
            }
            // Propagation reports every function, including cache hits. Coalesce
            // only the IPC messages within a round, keeping all diagnostic samples.
            const repeated = progress.stage === 'propagation' && !progress.outcome && !lastSent?.outcome &&
              lastSent?.stage === progress.stage && lastSent.round === progress.round &&
              progress.elapsedMs >= lastSent.elapsedMs && progress.elapsedMs - lastSent.elapsedMs < 100;
            if (!repeated) {
              lastSent = progress;
              send({ type: 'callback-progress', requestId: request.id, progress, buildEpoch: request.buildEpoch });
            }
            report();
          }
        };
        if (buildActive && !request.buildProfile) {
          buildAnalysis.clear();
          buildIncremental.clear();
        }
        buildActive = !!(request.buildProfile || request.buildPending);
        if (!keepIncremental()) {
          cleanup = () => releaseIncremental(parser);
          cleanup();
        }
        callbacks = request.analyzeCallbacks !== false;
        const cancelRestore = () => {
          send({ id: request.id, result: { stale: false, cancelled: true, buildEpoch: request.buildEpoch } });
          phase('idle');
        };
        const [single] = raw.values();
        let privateResult: FileAnalysis | undefined;
        if (!buildActive && callbacks && raw.size === 1 && archive.files.size) {
          try {
            const previous = archive.validated || !!cache?.matches(request.versions.map(([uri]) => uri)) &&
              request.versions.every(([uri, id, stamp]) => {
                if (uri === single.file.uri) return id === single.id;
                const held = archive.files.get(uri);
                return held?.id === id && held.stamp === stamp;
              });
            privateResult = await derivePrivateEdit(parser, archive, single.file, request.versions, single.skip, previous, control, memoryPressure, workCheckpoint);
          } catch {
            // The older private snapshot is optional when the edited source
            // can be recomputed from its new bytes and the other inputs.
          } finally {
            // Scoped macro and pointer caches retain the decoded include set.
            parser.reset();
          }
          if (control.shouldCancel()) { cancelRestore(); return; }
        }
        if (archive.files.size && !privateResult) {
          // A proven private edit above cannot change another function's
          // budget. Otherwise reopen limited inputs, including on manual retry.
          const selected = !buildActive && !archive.workLimited ? archive.select(raw, callbacks) : undefined;
          if (!await activate(selected, control.shouldCancel)) { cancelRestore(); return; }
        }
        const residentVersions = () => request.versions.filter(([uri]) => raw.has(uri));
        let versionsInUse = residentVersions();
        let files = versionsInUse.map(([uri]) => raw.get(uri)!.file);
        let archivedFlowWeight = 0;
        if (archive.files.size && callbacks && !privateResult) {
          // A slice must use the same propagation method as a full analysis.
          for (const held of archive.files.values()) archivedFlowWeight += held.weight ?? 0;
          const expanded = !files.length ? [] : parser.expand(files, memoryPressure, true, { ...control, workBudget: new AnalysisWorkBudget(undefined, true) });
          const nextWeight = expanded.reduce((sum, file) => sum + flowWeight(file), archivedFlowWeight);
          const threshold = Math.min(defaultWorkLimits.projectWork, defaultWorkLimits.functionWork);
          if ((nextWeight > threshold) !== archive.sparse) {
            if (!await activate(undefined, control.shouldCancel)) { cancelRestore(); return; }
            versionsInUse = residentVersions(); files = versionsInUse.map(([uri]) => raw.get(uri)!.file);
            archivedFlowWeight = 0;
          }
        }
        // With no detailed work configured, the final pass already computes the basic facts.
        const basicOnly = files.length > 0 && request.analyzeCallbacks === false && !request.buildProfile && !request.buildPending &&
          files.every(file => file.expandMacros === false);
        // Bind against the complete input before isolating any edited calls.
        const basicStart = control.now();
        const bound = !privateResult && request.buildProfile && keepIncremental() ? parser.bindBasic(files, control, memoryPressure) : undefined;
        const basic = basicOnly || privateResult ? undefined : basicIncremental.derive(files, dirty => {
          if (!bound) return parser.basic(dirty, control, memoryPressure);
          const selected = new Set(dirty);
          return parser.basicBound(bound.filter((_, i) => selected.has(files[i])), control);
        }, bound ? 'basic' : false, bound);
        const derive = (inputs: FileAnalysis[], cache: IncrementalAnalysis, budget = new AnalysisWorkBudget(undefined, true)) => {
          phase('macros');
          const expanded = parser.expand(inputs, memoryPressure, request.analyzeCallbacks, { ...control, workBudget: budget });
          const byKey = new Map(expanded.map(file => [fileKey(file), file]));
          return cache.derive(inputs, (dirty, preservePropagationLimit) => {
            if (cache === buildIncremental && diagnostics.buildPass) diagnostics.buildPass.derivedContexts += dirty.length;
            // Use the raw count so checking for large inputs does not decode paged source text.
            const compact = referenceStore && dirty.some(file =>
              (raw.get(file.uri)?.counts.sourceChars ?? file.text.length) > 2_000_000);
            const enterPhase = (step: 'macros' | 'callbacks') => {
              if (step === 'callbacks') {
                const highHeap = capped && diagnostics.sample.heapUsed > diagnostics.sample.heapLimit / 2;
                if (highHeap) clearMacroCache(parser.analyze);
                if (compact) referenceStore.compactCallbackScratch = true;
                if (compact || highHeap) referenceStore?.trimMemory(true);
              }
              phase(step);
            };
            try {
              return parser.derive(dirty, memoryPressure, enterPhase, request.analyzeCallbacks,
                { ...control, archivedFlowWeight, workBudget: budget, preservePropagationLimit }, dirty.map(file => byKey.get(fileKey(file))!));
            } finally {
              if (compact) referenceStore.compactCallbackScratch = false;
            }
          }, request.analyzeCallbacks, expanded);
        };
        const basicFiles: BasicRelationFile[] = [];
        let registrations = 0, candidates = 0;
        for (const [i, file] of (basic ?? []).entries()) {
          const [, version, stamp] = versionsInUse[i];
          const original = files[i], previous = publishedCalls.get(original)?.digest ?? '';
          const summary = file === original ? noCalls : callbackDigest(file);
          const calls = summary.digest;
          candidates += summary.candidates;
          registrations += summary.registrations;
          const replaceCalls = (stamp >= 0 || !!previous) && (calls !== previous || detailSources.get(original)?.some(uri => {
            const source = raw.get(uri);
            return !active.has(uri) || source && editedInputs.has(source.file);
          }));
          if (workerData.isolated && (replaceCalls || symbolRevision(file) !== (publishedSymbols.get(original) ?? symbolRevision(original)))) {
            // An additive patch cannot withdraw old inferred or registered calls,
            // or replace definitions. Compare detail against the accepted snapshot.
            const next = sourceStamp(file, files[i], version);
            if (!await transfer({ ...transferScope, type: 'derived-file', file: forIndex(file), stamp: next })) { discard(); return; }
            publishedSymbols.set(files[i], symbolRevision(file));
            publishedCalls.set(original, summary);
            detailSources.delete(original);
            versionsInUse[i][2] = next;
            continue;
          }
          if (!replaceCalls && (file === original || stamp >= 0)) {
            publishedCalls.set(original,summary);
            continue;
          }
          waitForForeground();
          const patch = workerData.isolated && shouldPage(file) ? forIndex(file) : { uri: file.uri, projectScoped: file.projectScoped,
            references: file.references.filter(ref => ref.callKind === 'registered' || ref.macroIds !== undefined), functionArguments: file.functionArguments,
            callbackRegistrations: file.callbackRegistrations, callbackDiagnostics: file.callbackDiagnostics, callbackFallback: file.callbackFallback, issues: file.issues };
          if (workerData.isolated) {
            if (!await transfer({ ...transferScope, type: 'basic-file', file: patch, version })) { discard(); return; }
          } else basicFiles.push(patch);
          publishedCalls.set(original, summary);
        }
        if (basic) {
          if (workerData.isolated) {
            if (!await transfer({ ...transferScope, type: 'basic-ready' })) { discard(); return; }
          } else send({ ...transferScope, type: 'basic-result', inputs: versionsInUse.map(([uri, id]) => [uri, id]), files: basicFiles });
          levels.basic = {ready: !control.shouldCancel(),files:basic.length,registrations,candidates,
            elapsedMs:Math.max(0,Math.round(control.now()-basicStart))};
          report(true);
        }
        diagnostics.callbacks=undefined;
        let buildFiles: FileAnalysis[] | undefined, buildCacheFailed = false;
        if (request.buildProfile) {
          const scope = request.buildScope ?? { rootUri: request.buildProfile.entry.rootUri, include: [], exclude: [] };
          const match = (pattern: string) => new Minimatch(pattern, { dot: true, nonegate: true, nocomment: true, noext: true, nocase: scope.nocase });
          const includes = scope.include.map(match), excludes = scope.exclude.map(match), root = canonicalBuildUri(scope.rootUri,scope.nocase).replace(/\/$/, '') + '/';
          const localInputs = scope.files && new Set(scope.files.map(f=>scope.nocase?f.toLowerCase():f));
          const eligibleHeader = (uri: string) => {
            uri=canonicalBuildUri(uri,scope.nocase);
            if (!uri.startsWith(root)) return false;
            const relative = decodeURIComponent(uri.slice(root.length));
            // The compiler inventory contains existing inputs only. Probing a
            // missing local .h in a permitted search directory must continue to
            // the next -I. readText still sees only indexed files, never disk.
            if (localInputs) {
              if (localInputs.has(relative)) return true;
              if (!relative.endsWith('.h')) return false;
            }
            return (!includes.length || includes.some(m => m.match(relative))) && !excludes.some(m => m.match(relative));
          };
          const budget = new AnalysisWorkBudget(undefined, true);
          phase('build');
          // Macro expansion verifies raw identity, inclusion paths and its
          // dependencies. Keep compatible expansions for the next edit.
          if (!keepIncremental()) clearMacroCache(parser.analyze);
          referenceStore?.trimMemory(true);
          const profile = request.buildProfile;
          const unaffected = (changed: ReadonlySet<string>) => {
            if (!request.headerKey || !searchStore) return;
            const canonical = (uri: string) => canonicalBuildUri(uri, scope.nocase);
            const fromRoot = (name: string) => canonical(resolveBuildUri(root, name));
            const safe = searchStore.independentBuildUnits(request.headerKey, new Set([...changed].map(canonical)), fromRoot);
            const pairs = new Set(safe.map(row => JSON.stringify([fromRoot(row.source), fromRoot(row.object)])));
            return new Set(profile.units.filter(unit => unit.outputUri &&
              pairs.has(JSON.stringify([canonical(unit.sourceUri), canonical(unit.outputUri)]))).map(unit => unit.id));
          };
          const prepared = await buildAnalysis.prepare(parser, files, profile, budget, control.shouldCancel, eligibleHeader,
            fingerprintBuildInput(scope), memoryPressure, unaffected);
          parser.clearPreviews();
          diagnostics.buildPass = { reusedUnits: buildAnalysis.reusedUnits, contexts: prepared.length, derivedContexts: 0 };
          const cached = buildAnalysis.cachedDerived(prepared, request.restoreLimitedBuild);
          if (cached) {
            buildFiles = cached;
            if (keepIncremental()) buildIncremental.seed(prepared, cached, request.analyzeCallbacks);
          }
          else buildFiles = derive(prepared, buildIncremental, budget);
          if (!request.skipBuildCacheSave && !control.shouldCancel() && !memoryPressure()) {
            const saved = await buildAnalysis.save(prepared, buildFiles, workCheckpoint, deriveCancelled);
            buildCacheFailed = saved?.saved === false && !deriveCancelled();
          }
        }
        let derived = privateResult ? [privateResult] : basic && (buildFiles?.length || request.buildPending) ? basic : derive(files, incremental);
        const cancelled = control.shouldCancel();
        if(basic && (cancelled||derived.some(file=>file.issues.some(issue=>/memory budget/i.test(issue))))){
          let remaining=callbackSampleLimit-basic.reduce((total,file)=>total+(file.callbackDiagnostics?.filter(detail=>detail.kind==='cancelled').length??0),0);
          derived=derived.map((file,n)=>{
          workCheckpoint();
          const key=(ref:ReferenceRecord)=>`${ref.location.uri}:${ref.location.start}:${ref.location.end}:${ref.targetId}`;
          const found=new Set(file.references.filter(ref=>ref.kind==='call').map(key));
          const retained=basic[n].references.filter(ref=>ref.callKind==='registered'&&!found.has(key(ref)));
          const bindings=new Map(basic[n].references.filter(ref=>ref.macroIds!==undefined).map(ref=>[ref.id,ref]));
          let bindingsChanged=false;
          const references=file.references.map(ref=>{const binding=bindings.get(ref.id);if(ref.macroIds!==undefined||!binding)return ref;bindingsChanged=true;return {...ref,macroIds:binding.macroIds,macroUncertain:binding.macroUncertain};});
          const projectScoped=file.projectScoped??basic[n].projectScoped;
          const registrations=retainFacts(file.callbackRegistrations,basic[n].callbackRegistrations),argumentsFound=retainFacts(file.functionArguments,basic[n].functionArguments);
          const basicNotices=basic[n].callbackDiagnostics?.filter(detail=>detail.kind==='cancelled')??[];
          file = trimCallbackDiagnostics(file, remaining);
          const details=file.callbackDiagnostics;remaining-=details?.length??0;
          return bindingsChanged||projectScoped!==file.projectScoped||retained.length||registrations!==file.callbackRegistrations||argumentsFound!==file.functionArguments||basicNotices.length ?
            reviseAnalysis(file, {projectScoped,references:retained.length?[...references,...retained]:references,callbackRegistrations:registrations,functionArguments:argumentsFound,
              callbackDiagnostics:basicNotices.length?[...basicNotices,...(details??[])]:details}):file;
          });
        }
        if (basicOnly) {
          for (const [i,file] of derived.entries()) {
            const summary = file === files[i] ? noCalls : callbackDigest(file);
            candidates += summary.candidates;
            registrations += summary.registrations;
            publishedCalls.set(files[i],summary);
          }
          levels.basic = {ready: !cancelled, files:derived.length, registrations, candidates,
            elapsedMs:Math.max(0, Math.round(control.now()-basicStart))};
        }
        if (!callbacks) levels.detail = 'disabled';
        else if (cancelled) levels.detail = 'cancelled';
        else if (!levels.ordered && !levels.queue)
          levels.detail = request.buildPending && !buildFiles?.length ? 'pending' :
            files.length || buildFiles?.length || archive.files.size ? 'cached' : 'skipped';
        const snapshot: Snapshot = new Map();
        phase('transfer');
        // Pinned pages stay in the host index and are copied intact on save.
        // Count their samples before publishing the edited component.
        let remainingSamples = callbackSampleLimit;
        for (const held of archive.files.values()) remainingSamples -= held.callbackSamples ?? 0;
        for (const [i, result] of derived.entries()) {
          const file = trimCallbackDiagnostics(result, Math.max(0, remainingSamples));
          remainingSamples -= file.callbackDiagnostics?.length ?? 0;
          const [, version, previousStamp] = versionsInUse[i];
          const stamp = sourceStamp(file, files[i], version);
          snapshot.set(file.uri, { id: version, stamp, file });
          if (stamp === previousStamp) continue;
          if (workerData.isolated) {
            if (!await transfer({ ...transferScope, type: 'derived-file', file: forIndex(file), stamp })) { discard(); return; }
            publishedSymbols.set(files[i], symbolRevision(file));
          } else { changed.push(forIndex(file)); versions.push([file.uri, stamp]); }
          rememberDetailSources(files[i], file);
        }
        const buildVersions = buildFiles?.map<[string, number]>(file => {
          let stamp = stamps.get(file); if (stamp === undefined) { stamp = ++serial; stamps.set(file, stamp); }
          return [fileKey(file), stamp];
        });
        if (workerData.isolated && buildFiles && buildVersions) {
          const applied = new Map(request.buildVersions);
          for (const [i, [key, stamp]] of buildVersions.entries()) {
            if (applied.get(key) === stamp) continue;
            if (!await transfer({ ...transferScope, type: 'build-file', file: forIndex(buildFiles[i]), stamp })) { discard(); return; }
          }
        }
        if (!cancelled) for (const file of files) editedInputs.delete(file);
        restored.clear(); derivedSnapshot = snapshot;
        const result: RelationResult = { stale: false, ...(buildCacheFailed && { buildCacheFailed }), ...(cancelled && { cancelled }), buildVersions, buildEpoch: request.buildEpoch };
        send({ id: request.id, result: workerData.isolated ? result : { ...result, files: changed, versions, buildFiles: buildFiles?.map(forIndex) } });
        phase('idle');
        if (referenceStore) setImmediate(() => {
          if (diagnostics.phase === 'idle' && (!foreground || Atomics.load(foreground, 0))) referenceStore.trimMemory(true);
        });
      } else {
        restored.clear(); derivedSnapshot = undefined;
        startAnalysis('source');
        checkSourceMemory();
        const text = request.type === 'analyze-disk' ? await readDiskSource(request.uri, request.encoding) : request.text;
        checkLargeSource(text.length);
        waitForForeground();
        const result = parser.analyze(request.uri, text, request.skip, { expandMacros: request.expandMacros !== false, propagateCallbacks: request.propagateCallbacks !== false });
        result.expandMacros = request.expandMacros;
        const counts = fileCounts(result);
        remove(request.uri); count(counts, 1);
        const original = storeRaw(result);
        editedInputs.add(original);
        raw.set(request.uri, { id: request.id, file: original, counts, skip: request.skip, expandMacros: request.expandMacros !== false });
        const navigation = forIndex(result);
        if (request.type !== 'analyze-disk' && request.reuseSourceText) navigation.text = '';
        if (request.deferred) phase('idle');
        else report();
        send({ id: request.id, result: navigation });
      }
    } catch (error) {
      if (diagnostics.phase === 'idle') report(true);
      else phase('idle');
      // The parent directory can survive deletion of an individual pinned
      // snapshot. Only classify missing engine-owned files as session loss.
      const failure = error as NodeJS.ErrnoException;
      if (request.type === 'derive' && scratch && failure?.code === 'ENOENT' && failure.path?.startsWith(scratch + path.sep)) {
        send({ id: request.id, result: { stale: false, sessionFilesMissing: true, buildEpoch: request.buildEpoch } });
      } else if (request.type !== 'reset') send({ id: request.id, error: String(error) });
    } finally {
      // Keep raw pages and the accepted snapshot for cache-save. Do not pin
      // the previous graphs while the next source edit is being parsed.
      cleanup?.();
      if (deriveCancelled()) {
        // A cancelled pass can publish partial facts for navigation. Discard
        // its reusable components even if the host rejects an early transfer.
        basicIncremental.clear();
        incremental.clear();
        buildIncremental.clear();
      }
    }
  });
});
