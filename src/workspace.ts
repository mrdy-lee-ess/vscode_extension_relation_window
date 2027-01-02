import { maxIndexEntries, maxIndexMetadataBytes, SourceInventory } from './index-budget';
import * as vscode from 'vscode';
import { isNavigationPacket, recordsFromPacket } from './navigation-pages';
import { SearchStore } from './search-store';
import { fileURLToPath } from 'node:url';
import type { HeaderRequest } from './header-context';
import type { HeaderIndexRef } from './build-input-history';
import { inProject, parseQuery, readIndex, unavailable } from './read-api';
import { reclaimAbandonedScratchDirectories } from './scratch-directory';
import { AnalysisProcess, compactIndexFile } from './analysis-process';
import { openEngineContexts } from './callback-context-process';
import type { EngineError } from './engine-watchdog';
import type { RelationResult, RelationTransfer } from './analysis-worker';
import { readFileSync } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { analysisConfiguration, analysisScope, configured } from './analysis-policy';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { ANALYSIS_CACHE_VERSION, CacheIncompatibility, CacheSaveResult, readPublishedManifest } from './analysis-cache';
import { CallbackProgress, FileAnalysis, fileKey } from './model';
import { AnalysisLimits } from './analysis-notices';
import { callbackTargetStorageLimit, callbackTargetLimit } from './callback-graph';
import { RelationIndex } from './relations';
import { checkSourceSize, sourceDecoder } from './source-encoding';
import { runNavigation, sameNavigationQuery, type NavigationQuery, type NavigationResult, type NavigationReply } from './navigation-query';
import { getHeapStatistics } from 'node:v8';
import { BuildEpoch, BuildProfile, BuildSourceScope, canUseCompileOptions, canonicalBuildUri, sameBuildEpoch } from './build-context';
import { BuildStatus, CopilotWaitReason, Diagnostics, IndexDiagnostics, RebuildReason, RebuildRecord, SourceEvent, WorkerDiagnostics } from './diagnostics';

const sourcePattern = '**/*.{c,h,C,H}';
const indexedEditDelayMs = 180;
const editDelayMs = 5_000;
const broadEditDelayMs = 60_000;
const typingDelay = 650;
const editorNavigationLimitMs = 3000;

interface RebuildIntent { reason: RebuildReason; settings?: string[]; started: boolean }

export class WorkspaceIndex implements vscode.Disposable {
  private search?: SearchStore;
  private readonly sourceIndex = new RelationIndex('paged');
  private previewIndex?: RelationIndex;
  private buildIndex?: RelationIndex;
  private buildCurrent = false;
  private buildCacheFailed = false;
  private appliedBuild = new Map<string, number>();
  private selectedBuild?: BuildProfile;
  observedBuild?: BuildProfile;
  private contextRevision = 0;
  buildPending = false;
  buildStatus?: BuildStatus;
  private inputs?: Map<string,ReadonlySet<string>>;
  inputNotes = new Map<string,string>();
  hasBuildInputs(root: string) { return this.inputs?.has(root) ?? false; }
  private inputsKey?: string;
  private headerIndex?: HeaderIndexRef;
  inputStartup?: Promise<unknown>;
  private additions?: WorkspaceIndex;
  get extraIndex() { return this.additions?.basicIndex; }
  get extraReady() { return this.additions?.ready; }
  isAdditional(uri:string) { return this.extraIndex?.files.has(uri) ?? false; }
  // Paths are relative to the one active automatic build. An unavailable
  // object is different from a verified object with no local headers.
  buildHeaders(source:string, object:string) {
    return this.headerIndex && this.search?.buildHeaders(this.headerIndex.key,source,object);
  }
  private headerRequest = 0;
  private activeHeader?: { uri:string; source:string; index:RelationIndex };
  get headerContext() { return this.activeHeader; }
  clearActiveHeader() {
    this.headerRequest++;
    this.activeHeader?.index.dispose();
    this.activeHeader=undefined;
  }
  async focusHeader(sourceUri:string,uri:string) {
    this.clearActiveHeader();
    const request=this.headerRequest, profile=this.buildProjection, headers=this.headerIndex;
    if(!headers || !profile?.observed || !profile.conditionInputs || !vscode.workspace.isTrusted ||
       !this.foreground || this.disposed || this.hasDirtySources ||
       vscode.workspace.getConfiguration('dynsight').get<boolean>('automaticPreprocessing',true)===false)return;
    const root=fileURLToPath(profile.entry.rootUri);
    const relative=(url:string)=>path.relative(root,fileURLToPath(url)).split(path.sep).join('/');
    const source=relative(sourceUri), header=relative(uri);
    const units=profile.units.filter(u=>canonicalBuildUri(u.sourceUri)===canonicalBuildUri(sourceUri) && u.outputUri &&
      this.buildHeaders(source,relative(u.outputUri))?.includes(header));
    const unit=units[0], digest=profile.conditionInputs.find(([name])=>canonicalBuildUri(name)===canonicalBuildUri(uri))?.[1];
    if(units.length!==1 || !digest || !canUseCompileOptions(unit))return;
    let index:RelationIndex|undefined;
    try {
      const message:HeaderRequest={type:'active-header',root,headers,source,object:relative(unit.outputUri!),header,uri,unit,digest};
      const file=await this.request<FileAnalysis|undefined>(message).promise;
      if(!file || request!==this.headerRequest || this.disposed || this.hasDirtySources || !this.foreground ||
         file.context?.unitId!==unit.id || profile!==this.buildProjection || headers!==this.headerIndex)return;
      // A focused variant is never part of the saved graph or the global search.
      index=new RelationIndex('paged',this.search);
      const sourceFile=(this.navigationPreview??this.index).contextsAt(sourceUri)
        .find(f=>!f.context || f.context.unitId===unit.id);
      if(sourceFile)index.update(sourceFile);
      index.update(compactIndexFile(file));
      this.activeHeader={uri,source:sourceUri,index};
      return index;
    } catch { index?.dispose(); return; }
  }
  async applyInputs(inputs:Map<string,ReadonlySet<string>>, extra?:Map<string,ReadonlySet<string>>, observed?:BuildProfile,
    notes=new Map<string,string>(), headers?:HeaderIndexRef) {
    if (this.disposed) return;
    if (headers?.key !== this.headerIndex?.key || headers?.cache !== this.headerIndex?.cache) {
      this.clearActiveHeader();
      this.headerIndex=headers;
      this.worker?.postMessage({type:'build-headers',headers});
    }
    const key = inputs.size ? createHash('sha256').update(JSON.stringify([...inputs.keys()].sort().map(k=>[k,[...inputs.get(k)!].sort()]))).digest('hex') : undefined;
    const changed = key !== this.inputsKey, replacing = this.inputsKey !== undefined;
    this.inputs = inputs.size ? inputs : undefined;
    this.inputNotes=notes;
    this.inputsKey = key;
    const profileChanged=this.observedBuild?.fingerprint!==observed?.fingerprint;
    if (changed || profileChanged) {
      this.lastConfirmedBuild=0;
      this.compiledInputs.clear();
    }
    if (profileChanged) {
      const previous=this.observedBuild;
      this.observedBuild=observed;
      if (observed || this.selectedBuild===previous) await this.setBuildProfile(observed,changed);
    }
    if (extra) {
      if (![...extra.values()].some(files=>files.size)) {
        this.additions?.dispose();
        this.additions=undefined;
      } else {
        // Source-only additions have their own graph. They must never change build call targets.
        if (!this.additions) {
          const index = this.additions = new WorkspaceIndex(this.extensionPath,undefined,this.foreground,this.resolveEngine);
          index.changed.event(()=>this.changed.fire());
        }
        void this.additions.applyInputs(extra);
      }
    }
    if (changed) {
      this.invalidateBuildInputs(replacing);
      await this.reconcile();
    }
    this.changed.fire();
  }
  private invalidateBuildInputs(replacing = false) {
    // Establishing the initial target cannot invalidate an existing result.
    // Keep queued local questions, but cancel them on real target switches.
    if (!replacing && this.initializing && !this.indexing && !this.rebuildActive && !this.sourceIndex.files.size) return;
    this.sourceChanged.fire('configuration');
  }
  // Only the editor may use tentative facts. Public queries, AI and cache snapshots use the regular indexes.
  get navigationPreview() { return this.previewIndex; }
  get index() { return this.skipInactive && this.buildCurrent && this.buildIndex && (this.buildIndex.files.size || this.selectedBuild?.coverage === 'complete') ? this.buildIndex : this.sourceIndex; }
  get basicIndex() { return this.sourceIndex; }
  get callbackIndexes() { return this.index===this.sourceIndex?[this.sourceIndex]:[this.sourceIndex,this.index]; }
  get sourceFiles(): ReadonlyMap<string, FileAnalysis> { return this.sourceIndex.files; }
  get buildSourceUris() { return this.startupSourceUris ?? [...this.sourceIndex.files.keys()]; }
  setBuildInitializer(initialize?: () => Promise<void>) { this.buildInitializer = initialize; }
  private async refreshBuildScope(uris: vscode.Uri[], epoch: number) {
    if (!this.buildInitializer || this.initializing) return;
    // Scope is part of the build fingerprint. Do not wait for the debounced
    // view refresh, which is suspended while the panel is hidden.
    this.buildScopeEpoch = epoch;
    this.startupSourceUris = uris.map(uri => uri.toString());
    try { await this.buildInitializer(); }
    finally {
      if (this.buildScopeEpoch === epoch) {
        this.buildScopeEpoch = undefined;
        this.startupSourceUris = undefined;
      }
    }
  }
  get buildProfile() { return this.selectedBuild; }
  get buildMembershipUnknown() {
    const profile = this.selectedBuild;
    return !!profile && profile.coverage !== 'complete' && !profile.units.some(unit => unit.membership === 'included');
  }
  // A partial build without any known unit is source-only. Keep its identity
  // for diagnostics and cache isolation without loading a second empty graph.
  private get buildProjection() {
    return this.skipInactive && !this.buildMembershipUnknown ? this.selectedBuild : undefined;
  }
  // Link evidence can change without changing the compiler or the source index.
  private linkedSources: ReadonlySet<string> = new Set();
  private buildDependencies: ReadonlySet<string> = new Set();
  setLinkedSources(uris: ReadonlySet<string>, dependencies: ReadonlySet<string> = new Set()) {
    this.linkedSources = uris;
    this.buildDependencies = dependencies;
  }
  isBuildDependency(uri: string) { return this.buildDependencies.has(uri); }
  isLinkedSource(uri: string) { return this.linkedSources.has(uri); }
  buildMembership(uri: string) {
    const profile = this.selectedBuild;
    if (profile) {
      if (profile.units.some(unit => unit.sourceUri === uri && unit.membership === 'included') ||
          this.buildCurrent && this.buildIndex?.contextsAt(uri).length) return 'included';
      if (profile.coverage === 'complete') return 'excluded';
    }
    if (this.isLinkedSource(uri) || this.isBuildDependency(uri)) return 'included';
    return profile ? 'unknown' : undefined;
  }
  indexFor(uri: string) {
    if(this.activeHeader?.uri===uri)return this.activeHeader.index;
    if (this.isAdditional(uri)) return this.extraIndex!;
    const index = this.index;
    return index === this.sourceIndex || index.contextsAt(uri).length ? index : this.sourceIndex;
  }
  private get buildEpoch(): BuildEpoch | undefined { return this.selectedBuild ? {profileId:this.selectedBuild.id, fingerprint:this.selectedBuild.fingerprint, contextRevision:this.contextRevision, sourceRevision:this.revision} : undefined; }
  private buildScope(): BuildSourceScope | undefined {
    const root = this.selectedBuild?.entry.rootUri;
    const folder = root && vscode.workspace.getWorkspaceFolder(vscode.Uri.parse(root));
    if (!folder) return;
    const scope = this.scope(folder);
    const names=this.inputs?.get(root!);
    return {rootUri:root!,include:[...scope.include].sort(),exclude:[...scope.exclude].sort(),files:names?[...names].sort():undefined,nocase:process.platform === 'win32'};
  }
  async setBuildProfile(profile: BuildProfile | undefined, reconciling=false) {
    if (this.disposed) return;
    const pending=this.buildPending;
    this.buildPending = false;
    if (!pending&&this.selectedBuild?.fingerprint === profile?.fingerprint) return;
    const replacing = !!this.selectedBuild;
    this.cancelCacheSave();
    this.cancelActiveAnalysis(); this.selectedBuild = profile; this.contextRevision++;
    if (!this.initializing) this.releaseRelationDelay();
    this.buildIndex?.clear();
    if (profile) this.buildIndex ??= new RelationIndex('paged', this.search);
    this.buildCurrent = false; this.appliedBuild.clear();
    this.advanceRevision(); this.savedRevision = -1; this.derivedRevision = -1;
    this.invalidateBuildInputs(replacing); this.changed.fire();
    // A rebuild refreshing the selected profile will initialize its own cache
    // and derive once the new inventory has been read.
    if (reconciling || this.initializing || this.buildScopeEpoch === this.epoch) return;
    const refresh = async () => {
      if (this.storagePath) await this.initCache();
      await this.deriving; await this.derive();
    };
    if (this.indexWork) await this.runIndexWork(refresh);
    else await refresh();
  }
  readonly changed = new vscode.EventEmitter<void>();
  readonly diagnosticsChanged = new vscode.EventEmitter<void>();
  readonly sourceChanged = new vscode.EventEmitter<SourceEvent | 'configuration'>();
  readonly settled = new vscode.EventEmitter<void>();
  readonly foregroundChanged = new vscode.EventEmitter<boolean>();
  ready: Promise<void>;
  private enginePath?: string;
  private readonly engineAbort = new AbortController();
  // Keep each reader's immutable page files alive until its process is closed.
  private readonly contextEngines = new Map<AnalysisProcess, readonly FileAnalysis[]>();
  private initializing = true;
  private restoringCache = false;
  private startupConfigRevision = 0;
  private startupRebuild?: RebuildIntent;
  private manualRebuild?: { key: string; promise: Promise<void> };
  private indexWork = 0;
  private readonly queries = new Set<(reason: string) => void>();
  private readonly querySession = randomUUID();
  private queryStartup = false;
  private stopVersion = 0;
  private activeCacheSave?: { id: number; cancelled: boolean };
  private buildInitializer?: () => Promise<void>;
  private buildScopeEpoch?: number;
  private startupSourceUris?: string[];
  status = 'Preparing C index…';
  failures = new Map<string, string>();
  private worker!: AnalysisProcess;
  private requests = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  private rawVersions = new Map<string, number>();
  // Stable across basic and detailed publication, retired on any new parse.
  sourceVersion(uri: string) { return this.rawVersions.get(uri); }
  private rawOptions = new Map<string, string>();
  private readonly parsingEditors = new Map<string, { version: number; text: string; options: string }>();
  private deleted = new Set<string>();
  private cacheBlocked: boolean | 'source-limit' | 'saved-index' = false;
  private temporaryIndex = false;
  private sessionLost = false;
  private saving?: Promise<void>;
  private savedRevision = -1;
  private failedSaveRevision = -1;
  private reconciling?: Promise<void>;
  private rebuildEpoch?: number;
  private appliedDerived = new Map<string, number>();
  private revision = 0;
  private derivedRevision = -1;
  private deriving?: Promise<void>;
  private analysisPause?: 'user' | 'engine';
  private get analysisPaused() { return this.analysisPause !== undefined; }
  private activeAnalysis?: { id: number; revision: number; epoch: number; key: string; cancelled?: boolean };
  private callbackProgress?: CallbackProgress;
  private foregroundWait?: { promise: Promise<void>; resume: () => void };
  private analysisWait?: { promise: Promise<void>; resume: () => void };
  private editorRead?: { done: Promise<void>; finish: () => void; owner: number };
  private indexing = false;
  private jobs = new Set<Promise<void>>();
  private readonly diskChecks = new Map<string, Promise<void>>();
  private timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly pendingAdditions = new Set<string>();
  private get sourceUpdateBlocksTransfer() {
    // An unparsed new path has no current input to supersede. Actual reads
    // still block transfers and cache publication waits for every timer.
    return this.jobs.size || this.timers.size !== this.pendingAdditions.size || this.deferredSources.size;
  }
  private readonly pendingEdits = new Set<string>();
  isTyping(uri: vscode.Uri): boolean {
    const key = uri.toString();
    if (this.additions && this.isAdditional(key)) return this.additions.isTyping(uri);
    // Hot-exit buffers can precede activation and have no edit event. Cache
    // restoration validates disk first and applies unsaved overlays last.
    return this.pendingEdits.has(key) || (this.restoringCache && vscode.workspace.textDocuments.some(
      doc => !doc.isClosed && doc.isDirty && doc.uri.toString() === key));
  }
  // Selection, MAP lookup and the graph must see the same published revision.
  // Let the engine keep working, but briefly hold the next background result.
  // Overlapping cursor moves share a deadline so a stalled reader cannot stop indexing.
  beginEditorNavigation() {
    if ((!this.indexing && !this.activeAnalysis) || !this.foreground || this.disposed) return;
    if (!this.editorRead) {
      let resume!: () => void;
      const done = new Promise<void>(resolve => { resume = resolve; });
      const finish = () => {
        clearTimeout(timer);
        this.editorRead = undefined;
        resume();
      };
      const timer = setTimeout(finish, editorNavigationLimitMs);
      this.editorRead = { done, finish, owner: 0 };
    }
    const read = this.editorRead, owner = ++read.owner;
    return () => { if (this.editorRead === read && read.owner === owner) read.finish(); };
  }
  private deferredSources = new Map<string, { uri: vscode.Uri; at: number; deleted: boolean; notifyOnChange?: SourceEvent }>();
  private drainingSources?: Promise<void>;
  private readonly pendingRelations = new Set<string>();
  private readonly pendingFolderCounts = new Map<string, number>();
  private busiestFolders: { folder: string; files: number }[] = [];
  private relationUpdateAt?: number;
  private latestChangeAt = 0;
  private pendingHeader = false;
  private get relationDelayMs() {
    const seconds = vscode.workspace.getConfiguration('dynsight').get<number>('relationUpdateDelaySeconds', 0);
    if (Number.isInteger(seconds) && seconds > 0 && seconds <= 3600) return seconds * 1000;
    // The previous build is a scheduling hint only. Never narrow the worker's dependency checks.
    if (this.pendingRelations.size === 1 && this.buildProjection?.observed && this.buildIndex) {
      const [uri] = this.pendingRelations;
      const contexts = this.buildIndex.contextsAt(uri).length;
      if (contexts > 0 && contexts <= 4) return indexedEditDelayMs;
    }
    return this.pendingHeader || this.pendingRelations.size > 4 ? broadEditDelayMs : editDelayMs;
  }
  private relationTimer?: ReturnType<typeof setTimeout>;
  private pendingWrite?: Promise<void>;
  private pendingRelationsDirty = false;
  private pendingWriteError = false;
  private versions = new Map<string, number>();
  private sourceSequence = 0;
  private readonly reservedFiles: SourceInventory;
  private readonly rejectedFiles: SourceInventory;
  private inventoryIncomplete = false;
  private get fileLimitReached() { return this.inventoryIncomplete || this.rejectedFiles.size > 0; }
  private disposables: vscode.Disposable[] = [];
  private serial = 0;
  private epoch = 0;
  private disposed = false;
  private shutdown?: Promise<void>;
  private workerError?: EngineError;
  private workerDiagnostics?: WorkerDiagnostics;
  private indexDiagnostics: IndexDiagnostics = { sessionStartedAt: Date.now(), rebuildCount: 0, sourceParses: 0, relationPasses: 0, rebuilds: [] };
  copilotDiagnostics?: Diagnostics['copilot'];
  get generation() { return this.revision; }
  get foreground() { return !this.foregroundWait; }
  get analysisRunnable() { return !this.analysisWait; }
  private get rebuildActive() { return this.rebuildEpoch === this.epoch; }
  get indexProgress() {
    if (!this.indexWork || this.disposed) return;
    if (this.saving) return 'Saving index cache…';
    const files = this.indexDiagnostics.rebuilds.at(-1)?.files;
    if (this.status === 'Indexing C sources…') {
      return 'Indexing C sources… ' + this.sourceIndex.files.size + (files?.selected ? '/' + files.selected : '');
    }
    if (this.rebuildActive && this.indexing && !files?.discoveryComplete) return 'Discovering C sources…';
    if (this.status === 'Checking saved index…') return this.status + ' ' + (this.indexDiagnostics.cache?.restored ?? 0);
    if (this.activeAnalysis && (this.status.startsWith('Basic navigation ready') || this.status === 'Preparing basic relations…')) {
      const progress = this.callbackProgress;
      const counts = progress?.functionsTotal ? ' ' + progress.functionsDone + '/' + progress.functionsTotal : '';
      switch (this.workerDiagnostics?.phase) {
        case 'sources': return this.status + (progress?.stage === 'registrations' ? counts : '');
        case 'build': return 'Preprocessing build configuration…';
        case 'macros': return 'Expanding macros…';
        case 'callbacks': {
          if (progress?.stage === 'registrations') return 'Callback registrations…' + counts;
          if (progress?.stage === 'queue') return 'Tracing callback queues…';
          if (progress?.stage === 'candidates') return 'Checking unresolved callback candidates…' + counts;
          if (progress?.stage === 'propagation' && progress.functionsDone === progress.functionsTotal)
            return 'Resolving callback targets…';
          return 'Callbacks…' + counts;
        }
        case 'transfer': return 'Transferring relations…';
      }
    }
    return this.status;
  }
  setForeground(active: boolean) {
    this.additions?.setForeground(active);
    if (this.disposed || active === this.foreground) return;
    if (active) {
      const waiting = this.foregroundWait!;
      this.foregroundWait = undefined;
      waiting.resume();
    } else {
      this.editorRead?.finish();
      let resume!: () => void;
      const promise = new Promise<void>(resolve => { resume = resolve; });
      this.foregroundWait = { promise, resume };
    }
    this.updateAnalysisAvailability();
    if (active) {
      this.drainDeferredSources();
      this.scheduleRelationUpdate();
      if (this.pendingRelationsDirty) this.persistPendingRelations();
      this.settled.fire();
    } else {
      clearTimeout(this.relationTimer); this.relationTimer = undefined;
    }
    this.foregroundChanged.fire(active);
    this.changed.fire();
  }
  private updateAnalysisAvailability() {
    const runnable = !this.disposed && (this.foreground || this.queries.size > 0 || this.indexWork > Number(this.queryStartup));
    if (runnable === this.analysisRunnable) return;
    this.worker?.postMessage({ type: 'foreground', active: runnable });
    if (runnable) {
      const waiting = this.analysisWait!;
      this.analysisWait = undefined;
      waiting.resume();
    } else {
      let resume!: () => void;
      const promise = new Promise<void>(resolve => { resume = resolve; });
      this.analysisWait = { promise, resume };
    }
  }
  async waitForForeground() {
    while (this.foregroundWait && !this.disposed) await this.foregroundWait.promise;
    return !this.disposed;
  }
  async waitForAnalysis() {
    while (this.analysisWait && !this.disposed) await this.analysisWait.promise;
    return !this.disposed;
  }
  private async runIndexWork(task: () => Promise<void>) {
    this.indexWork++;
    this.updateAnalysisAvailability();
    this.changed.fire();
    try {
      await task();
      // A replacement requested during startup owns its own job and waits for ready.
      if (!this.startupRebuild) await this.whenIdle();
    }
    finally {
      this.indexWork--;
      if (!this.disposed) {
        this.updateAnalysisAvailability();
        this.changed.fire();
      }
    }
  }
  private advanceEpoch() {
    this.clearPreview();
    // Late reads check their epoch before sending or applying results.
    this.jobs.clear();
    for (const key of this.pendingEdits)
      if (!this.timers.has(key) && !this.deferredSources.has(key)) this.pendingEdits.delete(key);
    return ++this.epoch;
  }
  private advanceRevision() {
    // A failed pass stays pending until its inputs change or the user retries.
    this.revision++;
    this.failures.delete('derived');
  }
  get stable() { return !this.diskChecks.size && !this.pendingRelations.size && !this.deferredSources.size && !this.buildPending && !this.disposed && !this.analysisPaused && !this.cacheBlocked && !this.workerError && !this.indexing && !this.jobs.size && !this.timers.size && this.derivedRevision === this.revision; }
  private get relationsWaiting() { return this.relationUpdateAt !== undefined && Date.now() < this.relationUpdateAt; }
  get hasDirtySources() { return vscode.workspace.textDocuments.some(doc => !doc.isClosed && doc.isDirty && this.eligible(doc.uri)); }
  get copilotWaitReason(): CopilotWaitReason | undefined {
    if (this.disposed) return 'closed';
    if (!this.foreground) return 'panel-hidden';
    if (this.cacheBlocked === 'source-limit') return 'source-limit';
    if (this.cacheBlocked) return 'cache-rebuild-required';
    if (this.workerError) return 'worker-unavailable';
    if(this.buildPending)return 'indexing';
    if (this.analysisPaused) return 'analysis-paused';
    if (this.failures.has('derived')) return 'analysis-failed';
    if (this.hasDirtySources) return 'unsaved-sources';
    if (this.indexing) return 'indexing';
    if (this.jobs.size || this.timers.size || this.deferredSources.size) return 'source-update';
    if ([...this.failures.keys()].some(key => key !== 'derived' && key !== 'worker')) return 'source-failed';
    if (this.pendingRelations.size) return 'analysis-deferred';
    if (this.derivedRevision !== this.revision) return 'relations';
    return undefined;
  }
  private limits?: ReturnType<AnalysisLimits['summary']> & { index: RelationIndex; version: number; indexedFiles: number;
    callbackTargetStorageLimited: boolean };
  private analysisLimits() {
    const index = this.index;
    if (this.limits?.index === index && this.limits.version === index.version) return this.limits;
    const limits = new AnalysisLimits();
    const buildUris = index === this.sourceIndex ? undefined : new Set<string>();
    let callbackTargetStorageLimited = false;
    for (const file of index.files.values()) {
      buildUris?.add(file.uri);
      limits.recordFile(file);
      callbackTargetStorageLimited ||= file.issues.some(issue => issue.startsWith(callbackTargetLimit));
    }
    return this.limits = { index, version: index.version, indexedFiles: buildUris?.size ?? index.files.size,
      callbackTargetStorageLimited, ...limits.summary() };
  }
  private pendingNavigation = new Set<{ kind: NavigationQuery['kind']; start: number }>();
  private navigationTimer?: ReturnType<typeof setTimeout>;
  private navigationWaitReported = false;
  private lastGraphMs?: number;
  private lastSelectionMs?: number;
  private maxGraphMs?: number;
  get navigationDiagnostics() {
    const oldest = this.pendingNavigation.values().next().value;
    // A pin can publish a wait and then discard the outstanding graph.
    // Only send a final idle notification if a wait was actually sampled.
    if (oldest) this.navigationWaitReported = true;
    return { pending: this.pendingNavigation.size, oldestKind: oldest?.kind,
      oldestMs: oldest && Math.max(0, Date.now() - oldest.start),
      lastGraphMs: this.lastGraphMs, lastSelectionMs: this.lastSelectionMs, maxGraphMs: this.maxGraphMs };
  }
  get diagnostics(): Diagnostics {
    const heap = getHeapStatistics();
    const { indexedFiles, macroFiles, callbackFiles, fallback, callbackTargetStorageLimited, interrupted, limited, locationsOmitted, samplesOmitted, filesByCause } = this.analysisLimits();
    const basicReady = this.basicReady;
    const cache = this.indexDiagnostics.cache;
    const failedSources = [...this.failures.keys()].filter(key => key !== 'derived' && key !== 'worker').length;
    return { environment: `${process.platform} ${process.arch} · ${vscode.env.remoteName ?? 'local'} · VS Code ${vscode.version}`,
      status: this.status, build: this.buildStatus && { ...this.buildStatus, selected: !!this.selectedBuild },
      host: { at: Date.now(), heapUsed: heap.used_heap_size, heapLimit: heap.heap_size_limit,
        external: heap.external_memory, processRss: process.memoryUsage.rss() },
      navigation: this.navigationDiagnostics,
      analysisEngine: this.worker?.memory, contextEngine: [...this.contextEngines.keys()].at(-1)?.memory,
      copilot: this.copilotDiagnostics?.state === 'waiting-for-saved-index'
        ? { ...this.copilotDiagnostics, waitReason: this.copilotWaitReason } : this.copilotDiagnostics,
      index: { ...this.indexDiagnostics, indexedFiles, basicReady, sourceSearchReady: this.sourceSearchReady,
        directOnly: basicReady && !this.savedBasicReady, failedSources, fileLimitReached: this.fileLimitReached,
        metadataLimitBytes: this.fileLimitReached ? this.metadataBytes : undefined,
        rebuildRequired: this.cacheBlocked === 'source-limit' ? 'source-limit' : this.sessionLost ? 'session-files' :
          this.workerError ? 'engine' : this.cacheBlocked ? 'cache' : undefined,
        deferredUpdate: this.pendingRelations.size ? { at: this.relationUpdateAt!, files: this.pendingRelations.size,
          folders: this.busiestFolders, persistenceError: this.pendingWriteError || undefined } : undefined,
        basicWaitReason: this.savedBasicReady ? undefined : this.copilotWaitReason,
        detailedCurrent: !this.cacheBlocked && !this.workerError && !this.pendingRelations.size && !this.deferredSources.size && this.derivedRevision === this.revision, callbackAnalysis: { paused: this.analysisPaused, running: !!this.activeAnalysis,
        pauseReason: this.analysisPause, interrupted, limited, macroFiles, callbackFiles, fallback, locationsOmitted, samplesOmitted, filesByCause,
        callbackTargetStorageLimit: callbackTargetStorageLimited ? callbackTargetStorageLimit : undefined,
        progress: this.callbackProgress },
        cache: this.storagePath && this.fileLimitReached
          ? { state: 'blocked', reason: 'source-metadata-limit', restored: cache?.restored ?? 0, saved: 0,
              version: ANALYSIS_CACHE_VERSION, savedVersion: cache?.savedVersion }
          : this.temporaryIndex ? { state: 'disabled', restored: 0, saved: 0,
              version: ANALYSIS_CACHE_VERSION, savedVersion: cache?.savedVersion }
          : cache && { ...cache },
        rebuilds: this.indexDiagnostics.rebuilds.map(record => ({ ...record,
        files: record.files ? { ...record.files } : undefined })) },
      worker: this.workerDiagnostics, workerError: this.workerError
        ? [this.workerError.code, this.workerError.message].filter(Boolean).join(': ') : undefined };
  }
  refreshDiagnostics() {
    if (!this.disposed && this.worker && !this.workerError && !this.cacheBlocked &&
        !this.initializing && !this.rebuildActive && !this.indexing && this.detectSessionLoss()) return;
    this.diagnosticsChanged.fire();
    if (!this.disposed && this.foreground && !this.workerError) this.worker?.postMessage({ type: 'diagnostics' });
  }
  private legacyRoots = new Set<string>();
  private basicRevision=-1;
  private get basicCurrent() {
    return (this.basicRevision === this.revision || this.derivedRevision === this.revision) &&
      !this.disposed && !this.cacheBlocked && !this.workerError && !this.indexing &&
      !this.hasDirtySources && ![...this.failures.keys()].some(key => key !== 'derived');
  }
  // A file publication replaces its symbols, incoming and outgoing references
  // together. Direct lookups resolve against that revision on demand, even
  // when project-wide macro and callback analysis is deferred.
  get sourceSearchReady() {
    return !this.disposed && !this.cacheBlocked && !this.workerError && !this.indexing &&
      !this.reconciling && !this.buildPending && this.index.files.size > 0;
  }
  private get sourcesSettled() {
    return !this.jobs.size && !this.timers.size && !this.deferredSources.size && !this.drainingSources;
  }
  get updatingSources() { return !this.sourcesSettled || this.pendingEdits.size > 0; }
  get savedBasicReady() { return this.sourcesSettled && this.basicCurrent; }
  get basicReady() {
    return this.savedBasicReady || (this.pendingRelations.size > 0 && this.sourceSearchReady &&
      !this.updatingSources && !this.failures.size && this.index === this.sourceIndex);
  }
  get copilotSnapshotReady() { return this.foreground && this.savedBasicReady && !this.buildPending; }
  // New requests wait for pending reads. A running request owns the last
  // accepted snapshot until sourceChanged invalidates it or the revision moves.
  get copilotSnapshotCurrent() { return this.foreground && this.basicCurrent && !this.buildPending; }
  private scopes = new Map<string, ReturnType<typeof analysisScope> & { callbacks: boolean; legacy: boolean }>();
  get skipInactive() { return vscode.workspace.getConfiguration('dynsight').get<boolean>('skipInactive', true); }
  get analyzeCallbacks() { return (vscode.workspace.workspaceFolders ?? []).some(folder => { const scope = this.scope(folder); return scope.macro && scope.callbacks; }); }
  private startWorker() {
    const assets = path.join(this.extensionPath, 'dist');
    if (!this.search && SearchStore.supported) {
      this.search = SearchStore.temporary('portable');
      this.sourceIndex.useStore(this.search);
      this.buildIndex?.useStore(this.search);
    }
    const worker = new AnalysisProcess(assets, this.search?.filename, this.enginePath, true);
    this.worker = worker; this.workerError = undefined; this.workerDiagnostics = undefined;
    worker.on('message', message => {
      if (this.disposed || this.worker !== worker) return;
      const packet = message.file ?? message.result?.file ?? message.result;
      if (packet?.navigation?.search) this.search?.track(packet,packet.navigation.search.id);
      const { id, result, error, type, diagnostics, progress, requestId, buildEpoch, sourceEpoch } = message;
      if (type === 'basic-file' || type === 'basic-ready' || type === 'derived-file' || type === 'build-file') {
        void this.receiveRelationFile(worker, message);
        return;
      }
      // A source reply advances sourceRevision before the next build pass.
      // Source samples follow the indexing epoch, while relation work must
      // still match the exact profile and source revision.
      if (type === 'diagnostics' && sourceEpoch !== undefined) {
        if (sourceEpoch !== this.epoch) return;
      } else if (type === 'diagnostics' || type === 'callback-progress') {
        const expected = this.buildEpoch;
        if ((expected || buildEpoch) && (!expected || !buildEpoch || !sameBuildEpoch(expected, buildEpoch))) return;
      }
      if (type === 'diagnostics') { this.workerDiagnostics = diagnostics; this.diagnosticsChanged.fire(); return; }
      if (type === 'callback-progress') {
        if (requestId === this.activeAnalysis?.id) { this.callbackProgress = progress; this.diagnosticsChanged.fire(); }
        return;
      }
      const request = this.requests.get(id);
      this.requests.delete(id);
      if (error) request?.reject(new Error(error)); else request?.resolve(result);
    });
    const failed = (error: EngineError) => {
      if (this.disposed || this.worker !== worker || this.workerError) return;
      this.workerError = error;
      this.pendingEdits.clear();
      for (const request of this.requests.values()) request.reject(error);
      this.requests.clear();
      this.status = error.code === 'ERR_WORKER_OUT_OF_MEMORY'
        ? 'Analysis stopped: Worker ran out of memory. Narrow Include/Exclude, then Rebuild index.'
        : `Analysis unavailable: ${error.message}`;
      this.failures.set('worker', this.status);
      this.diagnosticsChanged.fire();
      this.changed.fire();
    };
    worker.on('error', failed);
    worker.on('exit', code => failed(new Error(`Analysis Worker exited unexpectedly (${code}). Rebuild index to retry.`)));
    if (this.headerIndex) worker.postMessage({type:'build-headers',headers:this.headerIndex});
  }
  private async receiveRelationFile(worker: AnalysisProcess, message: RelationTransfer) {
    const { requestId, buildEpoch } = message;
    let accepted = false;
    try {
      if (this.editorRead) await this.editorRead.done;
      if (!this.analysisRunnable && !await this.waitForAnalysis()) return;
      const active = this.activeAnalysis, expected = this.buildEpoch;
      if (this.disposed || this.cacheBlocked || this.worker !== worker || this.workerError || active?.id !== requestId ||
          active.revision !== this.revision || active.epoch !== this.epoch || active.key !== this.analysisKey ||
          this.indexing || this.sourceUpdateBlocksTransfer || this.hasDirtySources || this.relationsWaiting ||
          (expected || buildEpoch) && (!expected || !buildEpoch || !sameBuildEpoch(expected, buildEpoch))) return;
      if (message.type === 'basic-file') {
        const { file, version } = message;
        const current = this.sourceIndex.files.get(file.uri);
        if (!current || this.rawVersions.get(file.uri) !== version) return;
        if (isNavigationPacket(file) && !this.sourceIndex.hasCallbackHints(current) && (this.appliedDerived.get(file.uri) ?? -version) === -version) {
          this.sourceIndex.update(file);
        } else {
          const patch = isNavigationPacket(file) ? { uri: file.uri, projectScoped: file.projectScoped, issues: file.issues,
            callbackDiagnostics: file.callbackDiagnostics, callbackFallback: file.callbackFallback, callbackRegistrations: recordsFromPacket(file, 'callbackRegistrations', this.search),
            functionArguments: recordsFromPacket(file, 'functionArguments', this.search),
            references: recordsFromPacket(file, 'references', this.search).filter(ref => ref.callKind === 'registered' || ref.macroIds !== undefined) } : file;
          const updates = new Map(patch.references.map(ref => [ref.id, ref]));
          const references = current.references.map(ref => {
            const update = updates.get(ref.id);
            updates.delete(ref.id);
            return update ?? ref;
          });
          this.sourceIndex.updateRelations(current, { ...patch, references: [...references, ...updates.values()] });
        }
        if (file.callbackDiagnostics?.some(detail => detail.kind === 'cancelled')) {
          // The host no longer holds the raw result. Force the next detailed
          // pass to replace this temporary patch even if it returns raw facts.
          this.appliedDerived.set(file.uri, 0);
        }
      } else if (message.type === 'basic-ready') {
        this.basicRevision = this.revision;
        this.callbackProgress = undefined;
        this.status = this.analysisPaused ? this.completedStatus() : 'Basic navigation ready · Detailed analysis…';
        this.changed.fire(); this.diagnosticsChanged.fire();
      } else {
        const file = compactIndexFile(message.file);
        // A superseded result can leave accepted files behind. Acknowledge their
        // stamps immediately so the next request compares against the actual index.
        if (message.type === 'build-file') {
          this.buildCurrent = false;
          (this.buildIndex ??= new RelationIndex('paged', this.search)).update(file);
          this.appliedBuild.set(fileKey(file), message.stamp);
        } else {
          this.sourceIndex.update(file);
          this.appliedDerived.set(file.uri, message.stamp);
        }
      }
      accepted = true;
    } catch (error) {
      this.requests.get(requestId)?.reject(error instanceof Error ? error : new Error(String(error)));
    } finally {
      if (this.worker === worker && !this.disposed && !this.workerError) worker.postMessage({ type: 'transfer-ack', id: requestId, accepted });
    }
  }
  private restoreLegacyPolicy(directory: string) {
    try {
      const { manifest } = readPublishedManifest(directory, true);
      if (!Array.isArray(manifest.legacyRoots) && !(manifest.legacyAnalysis === true || manifest.schema === 1 || manifest.analysisVersion < 5)) return;
      this.legacyRoots.clear();
      for (const folder of vscode.workspace.workspaceFolders ?? []) {
        const root = folder.uri.toString();
        if (Array.isArray(manifest.legacyRoots) ? manifest.legacyRoots.includes(root) :
          (manifest.legacyAnalysis === true || manifest.schema === 1 || manifest.analysisVersion < 5) && manifest.entries?.some((entry: { uri?: string }) => entry.uri?.startsWith(root.replace(/\/$/, '') + '/')))
          this.legacyRoots.add(root);
      }
      this.scopes.clear();
    } catch { /* No prior workspace policy. */ }
  }
  constructor(private extensionPath: string, private storagePath?: string, foreground = true, private resolveEngine?: (signal: AbortSignal) => Promise<string>,
    private readonly metadataBytes = maxIndexMetadataBytes) {
    this.reservedFiles = new SourceInventory(metadataBytes);
    this.rejectedFiles = new SourceInventory(metadataBytes);
    if (storagePath) this.restoreLegacyPolicy(path.join(storagePath, 'analysis-cache'));
    this.restorePendingRelations();
    if (!foreground) this.setForeground(false);
    else if (!resolveEngine) this.startWorker();
    const watch = vscode.workspace.createFileSystemWatcher(sourcePattern);
    this.disposables.push(this.sourceChanged.event(() => { this.clearPreview(); this.clearActiveHeader(); }));
    this.disposables.push(watch, watch.onDidCreate(uri => this.schedule(uri, 'file-create')), watch.onDidChange(uri => this.fileChanged(uri)),
      watch.onDidDelete(uri => this.schedule(uri, 'file-delete')),
      vscode.workspace.onDidChangeTextDocument(event => { if (event.contentChanges.length) this.schedule(event.document.uri, 'editor-change'); }),
      vscode.workspace.onDidCloseTextDocument(document => this.schedule(document.uri, 'editor-close')),
      vscode.workspace.onDidChangeConfiguration(event => {
        const affects = (key: string) => event.affectsConfiguration(`dynsight.${key}`) || event.affectsConfiguration(`cRelation.${key}`);
        if (affects('relationUpdateDelaySeconds') && this.pendingRelations.size && this.relationsWaiting) {
          this.relationUpdateAt = this.latestChangeAt + this.relationDelayMs;
          this.scheduleRelationUpdate();
          this.persistPendingRelations();
          this.status = this.completedStatus();
          this.changed.fire();
        }
        if (affects('automaticPreprocessing')) { this.clearActiveHeader(); this.changed.fire(); }
        if (affects('include') || affects('exclude')) { this.sourceChanged.fire('configuration'); void this.reconcile(); }
        else if (affects('skipInactive') || event.affectsConfiguration('files.encoding')) {
          this.sourceChanged.fire('configuration'); void this.reconcile(false);
        } else if (affects('smartAnalysis.macro') || affects('analyzeCallbacks')) {
          this.analysisPause = undefined;
          this.sourceChanged.fire('configuration'); void this.reconcile(false);
        }
      }),
      vscode.workspace.onDidChangeWorkspaceFolders(() => { this.sourceChanged.fire('configuration'); void this.reconcile(); }));
    if (vscode.workspace.onDidSaveTextDocument) this.disposables.push(vscode.workspace.onDidSaveTextDocument(doc => this.schedule(doc.uri, 'editor-save')));
    this.ready = Promise.resolve().then(() => this.initialize());
  }
  private async initialize(rebuildReason?: RebuildReason, settings?: string[]) {
    if (!this.analysisRunnable && !await this.waitForAnalysis()) return;
    if (this.disposed || (this.analysisPaused && this.cacheBlocked && !this.startupRebuild && !rebuildReason)) {
      this.initializing = false;
      return;
    }
    await this.inputStartup;
    if (this.disposed) return;
    const stopping = this.stopVersion;
    this.queryStartup = !this.foreground && this.queries.size > 0 && !this.startupRebuild && !rebuildReason;
    await this.runIndexWork(async () => {
      try {
        void reclaimAbandonedScratchDirectories();
        this.scopes.clear();
        if (!this.worker) {
          if (this.resolveEngine) {
            this.status = 'Preparing Dynsight Engine…'; this.changed.fire();
            if (this.disposed || stopping !== this.stopVersion) return;
            this.enginePath = await this.resolveEngine(this.engineAbort.signal);
            if (!await this.waitForAnalysis() || stopping !== this.stopVersion) return;
          }
          this.startWorker();
          this.cacheBlocked = false;
        }
        if (this.buildInitializer) {
          let configuration;
          do {
            configuration = this.startupConfigRevision;
            const { uris } = await this.discover();
            if (this.disposed || stopping !== this.stopVersion) return;
            this.startupSourceUris = uris.map(uri => uri.toString());
            await this.buildInitializer();
          } while (!this.disposed && stopping === this.stopVersion && configuration !== this.startupConfigRevision);
        }
        if (this.disposed || this.workerError || stopping !== this.stopVersion) return;
        if (this.storagePath && this.selectedBuild) this.restoreLegacyPolicy(path.join(this.storagePath, 'analysis-cache', 'profiles', this.selectedBuild.id));
        const intent = this.startupRebuild;
        if (intent) {
          this.startupRebuild = undefined;
          intent.started = true;
        }
        if (intent || rebuildReason) await this.rebuildIndex(intent?.reason ?? rebuildReason!, intent?.settings ?? settings);
        else if (this.storagePath) {
          this.restoringCache = true;
          try { await this.restoreCache(); } finally { this.restoringCache = false; }
        } else await this.rebuildIndex('startup');
      } catch (error) {
        if (!this.disposed && !this.workerError && stopping === this.stopVersion) { this.cacheBlocked = true; this.derivedRevision = this.revision; this.status = `Index error: ${String(error)}. Run Rebuild Index.`; this.changed.fire(); }
      } finally {
        this.initializing = false;
        this.queryStartup = false;
        this.drainDeferredSources();
        this.scheduleRelationUpdate();
        if (!this.cacheBlocked) this.startupSourceUris = undefined;
        await this.drainingSources;
        await this.deriving;
      }
    });
  }
  get analysisKey() {
    return createHash('sha256').update(JSON.stringify({ analysisVersion: ANALYSIS_CACHE_VERSION, schema: 2, localInputs:this.inputsKey, build:this.selectedBuild?.fingerprint, remote: vscode.env.remoteName ?? '', skip: this.skipInactive, callbacks: this.analyzeCallbacks,
      folders: (vscode.workspace.workspaceFolders ?? []).map(folder => {
        const scope = this.scope(folder);
        // Preserve the cache key of workspaces that already analyzed every indexed file.
        return [folder.uri.toString(), scope.include, scope.exclude, ['**'], scope.legacy ? undefined : ['**'], scope.legacy, [], scope.macro, scope.callbacks];
      }) })).digest('hex');
  }
  private options(uri: vscode.Uri) {
    const folder = vscode.workspace.getWorkspaceFolder(uri)!;
    const scope = this.scope(folder);
    const encoding = vscode.workspace.getConfiguration('files', uri).get<string>('encoding') ?? 'utf8';
    return { skip: this.skipInactive, expandMacros: scope.macro, propagateCallbacks: scope.macro && scope.callbacks, encoding };
  }
  private async readSource(uri: vscode.Uri, encoding: string) {
    // Providers return the entire buffer. Check before requesting it, then
    // check the actual length as well in case the source was replaced.
    if (vscode.workspace.fs.stat) checkSourceSize(0, (await vscode.workspace.fs.stat(uri)).size);
    const data = await vscode.workspace.fs.readFile(uri);
    checkSourceSize(0, data.byteLength);
    const bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    const decoder = sourceDecoder(bytes, encoding);
    return decoder.write(bytes) + (decoder.end() ?? '');
  }
  private async discover(epoch = this.epoch, publishedOrder?: readonly string[]) {
    const seen = new Map<string, vscode.Uri>(), inventory = new SourceInventory(this.metadataBytes);
    let searchResults = 0, limited = false;
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      const names = this.inputs?.get(folder.uri.toString());
      if (names) {
        for (const name of names) {
          const uri=vscode.Uri.joinPath(folder.uri,name);
          if (!this.eligible(uri)) continue;
          searchResults++;
          if (!inventory.reserve(uri.toString())) { limited=true; break; }
          seen.set(uri.toString(),uri);
        }
        if (limited) break;
        continue;
      }
      const scope = this.scope(folder), exclude = `{${scope.exclude.join(',')}}`;
      for (const include of scope.include.length ? scope.include : [sourcePattern]) {
        if (!this.analysisRunnable && !await this.waitForAnalysis()) return { uris: [], searchResults };
        const pattern = include === '**' || include === '**/*' ? sourcePattern : include;
        const found = await vscode.workspace.findFiles(new vscode.RelativePattern(folder, pattern), exclude, scope.include.length ? undefined : maxIndexEntries + 1);
        if (this.disposed || epoch !== this.epoch) return { uris: [], searchResults };
        searchResults += found.length;
        for (const uri of found) {
          if (!this.eligible(uri)) continue;
          const key = uri.toString();
          if (!inventory.reserve(key)) { limited = true; break; }
          seen.set(key, uri);
        }
        if (limited) break;
      }
      if (limited) break;
    }
    this.inventoryIncomplete = limited;
    this.rejectedFiles.clear();
    // Discovery order can change between VS Code sessions. An identical inventory
    // must keep its published traversal order, including files that need reparsing.
    const uris = !this.fileLimitReached && publishedOrder?.length === seen.size && publishedOrder.every(key => seen.has(key))
      ? publishedOrder.map(key => seen.get(key)!) : [...seen.values()];
    return { uris, searchResults };
  }
  private async initCache(includeOrder = false) {
    // A profile or observed-input change can switch manifests without a rebuild.
    // Give each request its own counters so a late reply cannot overwrite a new selection.
    const cache: NonNullable<IndexDiagnostics['cache']> = { state: 'checking', restored: 0, saved: 0, version: ANALYSIS_CACHE_VERSION };
    this.indexDiagnostics.cache = cache;
    const directory = path.join(this.storagePath!, 'analysis-cache', ...(this.selectedBuild ? ['profiles', this.selectedBuild.id] : []),
      ...(this.inputsKey ? ['observed'] : []));
    const initialized = await this.request<{ state: 'missing' | 'ready' | 'incompatible' | 'invalid'; reason?: CacheIncompatibility; savedVersion?: number; order?: string[] }>({
      type: 'cache-init', ...(includeOrder && { includeOrder }), directory, key: this.analysisKey, legacyRoots: [...this.legacyRoots]
    }).promise;
    cache.savedVersion = initialized.savedVersion;
    if (includeOrder || this.cacheBlocked) {
      if (initialized.state !== 'ready') cache.state = initialized.state;
      else if (this.cacheBlocked) cache.state = 'blocked';
      cache.reason = initialized.reason;
    }
    if (this.cacheBlocked === 'saved-index' && this.indexDiagnostics.cache === cache) {
      this.status = this.savedIndexWarning(cache);
      this.changed.fire();
    }
    return { initialized, cache };
  }
  private savedIndexWarning(cache: NonNullable<IndexDiagnostics['cache']>) {
    if (cache.state === 'invalid') return 'Saved index is damaged. Run Rebuild Index.';
    if (cache.state !== 'incompatible') return 'Index not loaded for this build. Run Rebuild Index.';
    if (cache.reason === 'analysis-version') return `Saved index analysis version changed (${cache.savedVersion} → ${ANALYSIS_CACHE_VERSION}). Run Rebuild Index.`;
    if (cache.reason === 'workspace-settings') return 'Saved index settings changed. Run Rebuild Index.';
    return 'Saved index uses an older cache format. Run Rebuild Index.';
  }
  // A truncated inventory cannot replace a published generation. Stop before
  // reading sources unless the user explicitly requested a partial session.
  private stopForSourceLimit() {
    if (!this.storagePath || !this.fileLimitReached) return false;
    this.cacheBlocked = 'source-limit';
    this.versions.clear();
    // A changed scope must not expose symbols from the previous selection.
    if (this.sourceIndex.files.size || this.buildIndex?.files.size) this.resetIndex();
    this.status = 'Partial index: source metadata limit reached. Cache not saved. Narrow Include or Exclude, then rebuild.';
    this.changed.fire();
    return true;
  }
  private editorFirst(uris: vscode.Uri[]) {
    const active = vscode.window?.activeTextEditor?.document.uri.toString();
    const position = active && !this.fileLimitReached ? uris.findIndex(uri => uri.toString() === active) : -1;
    if (position <= 0) return uris;
    // Cache validation and callback propagation use the published order,
    // independently of which document is presented to the editor first.
    for (const uri of uris) if (!this.reservedFiles.reserve(uri.toString()))
      throw new Error('Source inventory exceeds metadata limit');
    return [uris[position], ...uris.slice(0, position), ...uris.slice(position + 1)];
  }
  private async loadCachedFile(uri: vscode.Uri, epoch: number) {
    const key = uri.toString(), version = this.versions.get(key) ?? 0;
    if (this.deleted.has(key)) return;
    try {
      const options = this.options(uri);
      const text = uri.scheme === 'file' ? undefined : await this.readSource(uri, options.encoding);
      if (text !== undefined) checkSourceSize(text.length);
      if (this.disposed || epoch !== this.epoch || version !== (this.versions.get(key) ?? 0)) return;
      const request = this.request<{ hit: boolean; invalid?: boolean; file?: FileAnalysis; stamp?: number }>({
        type: 'cache-restore', sourceEpoch: epoch, uri: key, text, ...options
      });
      return { version, options, id: request.id, result: await request.promise };
    } catch (error) {
      // Jobs can finish out of order, including after another page aborts
      // this restore. Only the current publication may record a failure.
      return { version, error };
    }
  }
  private async restoreCache() {
    this.indexing = true;
    this.status = 'Checking saved index…';
    const epoch = this.epoch;
    try {
      const { cache, initialized } = await this.initCache(true);
      if (this.disposed || epoch !== this.epoch) return;
      // Build discovery may have already found the limit, even with an old cache.
      if (this.stopForSourceLimit()) return;
      const upgrade = initialized.state === 'incompatible' && initialized.reason === 'analysis-version' &&
        (initialized.savedVersion === 39 || initialized.savedVersion === 40);
      if (upgrade) this.indexDiagnostics.upgradedFrom = initialized.savedVersion;
      if (upgrade || initialized.state === 'missing' ||
          (this.inputsKey && initialized.state === 'incompatible' && initialized.reason === 'workspace-settings')) {
        this.indexing = false;
        await this.rebuildIndex('startup');
        return;
      }
      if (initialized.state === 'incompatible' || initialized.state === 'invalid') {
        this.cacheBlocked = 'saved-index'; this.derivedRevision = this.revision;
        this.status = this.savedIndexWarning(cache);
        return;
      }
      const { uris } = await this.discover(epoch, initialized.order);
      if (this.disposed || epoch !== this.epoch || this.stopForSourceLimit()) return;
      // Cached source rows may still contain both arms of a build condition.
      // Publish the same verified preview as a fresh scan before exposing them.
      await this.prepareNavigation(uris, epoch);
      if (this.disposed || epoch !== this.epoch) return;
      const ordered = this.editorFirst(uris);
      // Keep a short pipeline between the engine and the host. Remote
      // providers may return whole source buffers, so allow only two there.
      const width = ordered.every(uri => uri.scheme === 'file') ? 8 : 2;
      for (let start = 0; start < ordered.length; start += width) {
        if (!this.analysisRunnable && !await this.waitForAnalysis()) return;
        if (this.disposed || epoch !== this.epoch) return;
        const batch = ordered.slice(start, start + width).map(uri => {
          const key = uri.toString();
          if (!this.reservedFiles.reserve(key)) throw new Error('Source inventory exceeds metadata limit');
          return { uri, key, page: this.loadCachedFile(uri, epoch) };
        });
        for (const { uri, key, page } of batch) {
          const loaded = await page;
          if (this.editorRead) await this.editorRead.done;
          if (!this.analysisRunnable && !await this.waitForAnalysis()) return;
          if (this.disposed || epoch !== this.epoch) return;
          if (this.workerError) throw this.workerError;
          if (this.deleted.has(key)) continue;
          if (!loaded || loaded.version !== (this.versions.get(key) ?? 0)) {
            this.rawVersions.delete(key);
            await this.enqueue(uri);
            continue;
          }
          if ('error' in loaded) { this.failures.set(key, String(loaded.error)); continue; }
          const { result, id, options } = loaded;
          if (result.invalid) {
            this.cacheBlocked = 'saved-index'; this.derivedRevision = this.revision; this.sourceIndex.clear();
            cache.state = 'invalid'; this.status = this.savedIndexWarning(cache);
            return;
          }
          if (result.hit && result.file && result.stamp !== undefined) {
            this.rawVersions.set(key, id); this.appliedDerived.set(key, result.stamp); this.rawOptions.set(key, JSON.stringify(options));
            this.sourceIndex.update(compactIndexFile(result.file)); this.advanceRevision();
            cache.restored++;
            if (vscode.window?.activeTextEditor?.document.uri.toString() === key) this.changed.fire();
          } else await this.enqueue(uri);
        }
      }
      const { valid } = await this.request<{ valid: boolean }>({ type: 'cache-validate', versions: this.workerVersions(),
        analyzeCallbacks: this.analyzeCallbacks, buildEpoch: this.buildEpoch }).promise;
      if (this.disposed || epoch !== this.epoch) return;
      if (valid && !this.buildProjection && !this.jobs.size && !this.timers.size && !this.failures.size) this.derivedRevision = this.revision;
      if (valid && !this.hasDirtySources && !this.jobs.size && !this.timers.size && !this.failures.size && this.pendingRelations.size) this.clearPendingRelations();
      this.savedRevision = valid ? this.revision : -1;
      this.indexing = false;
      for (const document of vscode.workspace.textDocuments) if (!document.isClosed && document.isDirty && this.eligible(document.uri))
        await this.enqueue(document.uri, this.pendingRelations.has(document.uri.toString()) ? undefined : Date.now());
      this.changed.fire();
      if (valid) {
        cache.state = this.failures.size ? 'partial' : 'restored';
        if (this.failures.size) cache.reason = 'source-failed';
      }
      await this.derive();
      if (this.disposed || epoch !== this.epoch) return;
      this.status = this.completedStatus();
      await this.saveCache();
    } catch {
      if (this.disposed || epoch !== this.epoch) return;
      if (this.indexDiagnostics.cache) this.indexDiagnostics.cache.state = 'error';
      if (this.workerError) return;
      this.cacheBlocked = true; this.derivedRevision = this.revision; this.status = 'Saved index could not be loaded. Run Rebuild Index.';
    }
    finally {
      if (epoch === this.epoch) { this.clearPreview(); this.indexing = false; }
      this.changed.fire(); this.settled.fire();
    }
  }
  private workerVersions() {
    const versions: [string, number, number][] = [];
    // Editing a file invalidates its version during parsing. Its place in the
    // project stays fixed so a resumed pass observes the published traversal order.
    for (const uri of this.reservedFiles) {
      const id = this.rawVersions.get(uri);
      if (id !== undefined) versions.push([uri, id, this.appliedDerived.get(uri) ?? -id]);
    }
    return versions;
  }
  private async saveCache() {
    // A newer revision may have finished analysis while the previous save was in flight.
    while (this.saving) await this.saving;
    if (!this.storagePath || this.temporaryIndex || !this.stable || this.savedRevision === this.revision || this.failedSaveRevision === this.revision ||
      this.failures.has('derived') || this.failures.has('worker') || this.fileLimitReached ||
      (this.failures.size && !this.rawVersions.size)) return;
    if (this.hasDirtySources) { if (this.indexDiagnostics.cache) this.indexDiagnostics.cache.state = 'deferred'; return; }
    const revision = this.revision, epoch = this.epoch;
    if (this.rebuildActive) this.status = 'Saving index cache…';
    this.saving = (async () => {
      try {
        const request = this.request<CacheSaveResult>({ type: 'cache-save', versions: this.workerVersions() });
        const save = this.activeCacheSave = { id: request.id, cancelled: false };
        const result = await request.promise;
        if (this.disposed || save.cancelled || epoch !== this.epoch || revision !== this.revision) return;
        if (result.saved) {
          this.savedRevision = revision;
          this.indexDiagnostics.cache = { state: result.skipped || this.failures.size ? 'partial' : 'updated',
            reason: result.skipped ? 'size-limit' : this.failures.size ? 'source-failed' : undefined, restored: this.indexDiagnostics.cache?.restored ?? 0,
            saved: this.rawVersions.size - (result.skipped ?? 0), version: ANALYSIS_CACHE_VERSION, savedVersion: ANALYSIS_CACHE_VERSION };
        } else {
          this.cacheWriteFailed(result.limitReached);
        }
      } catch {
        if (!this.disposed && epoch === this.epoch && revision === this.revision) this.cacheWriteFailed();
      }
    })().finally(() => {
      this.saving = undefined;
      this.activeCacheSave = undefined;
      if (!this.disposed && epoch === this.epoch && revision === this.revision && this.stable) {
        this.status = this.completedStatus();
        this.changed.fire();
      }
      this.diagnosticsChanged.fire();
    });
    this.changed.fire();
    return this.saving;
  }
  private cancelCacheSave() {
    const save = this.activeCacheSave;
    if (!save || save.cancelled) return;
    save.cancelled = true;
    this.worker?.postMessage({ type: 'cancel', id: save.id });
  }
  private cacheWriteFailed(limitReached = false) {
    this.failedSaveRevision = this.revision;
    this.indexDiagnostics.cache = { version: ANALYSIS_CACHE_VERSION, restored: 0, ...this.indexDiagnostics.cache,
      saved: 0, state: 'error', reason: limitReached ? 'size-limit' : 'write-failed' };
  }
  private reconcile(rediscover = true): Promise<void> {
    this.scopes.clear();
    this.manualRebuild = undefined;
    this.cancelCacheSave();
    if (rediscover && this.cacheBlocked && !this.initializing) {
      this.removeOutsideScope();
      // MAP selection can switch manifests while a rejected cache still requires a manual rebuild.
      if (this.cacheBlocked === 'saved-index' && !this.workerError && !this.disposed) {
        return this.runIndexWork(async () => {
          try { await this.initCache(); }
          catch (error) {
            if (!this.disposed && this.cacheBlocked === 'saved-index' && !this.workerError) this.blockRebuild(error);
          }
        });
      }
    }
    if (rediscover && this.storagePath && (this.fileLimitReached || this.temporaryIndex) && !this.initializing && (!this.cacheBlocked || this.cacheBlocked === 'source-limit'))
      return this.reindex('configuration').catch(() => { /* The rebuild reports its own error. */ });
    if (this.initializing) {
      if (this.restoringCache || this.rebuildActive) return this.reindex('configuration').catch(() => { /* The rebuild reports its own error. */ });
      this.startupConfigRevision++;
      return Promise.resolve();
    }
    // A replacement scan can itself be superseded before the inventory is complete.
    rediscover ||= this.indexing || this.rebuildActive;
    return this.indexWork ? this.runIndexWork(() => this.reconcileIndex(rediscover)) : this.reconcileIndex(rediscover);
  }
  private async prepareNavigation(uris: vscode.Uri[], epoch: number) {
    const profile = this.selectedBuild;
    if (!this.search || this.sourceIndex.files.size || !profile?.observed || !profile.conditionInputs?.length ||
        this.hasDirtySources || this.pendingEdits.size || this.deferredSources.size) return;
    const digests = new Map(profile.conditionInputs.map(([uri, hash]) => [canonicalBuildUri(uri), hash]));
    const units = new Map(profile.units.map(unit => [canonicalBuildUri(unit.sourceUri), unit]));
    if (digests.size !== uris.length || units.size !== profile.units.length ||
        uris.some(uri => uri.scheme !== 'file')) return;
    const preview = new RelationIndex('paged', this.search);
    let changed = false;
    const listener = this.sourceChanged.event(() => { changed = true; });
    try {
      // Overlap engine reads with host paging without queuing the entire project.
      const batch = 8;
      const skip = this.skipInactive;
      for (let i = 0; i < uris.length; i += batch) {
        const files = await Promise.all(uris.slice(i, i + batch).map(uri => {
          const key = uri.toString(), canonical = canonicalBuildUri(key);
          return this.request<FileAnalysis | undefined>({ type: 'navigation-preview', uri: key,
            encoding: this.options(uri).encoding, digest: digests.get(canonical), skip, unit: units.get(canonical) }).promise;
        }));
        if (changed || this.disposed || epoch !== this.epoch || profile !== this.selectedBuild) return;
        for (const file of files) {
          if (!file || !digests.delete(canonicalBuildUri(file.uri))) return;
          preview.update(compactIndexFile(file));
        }
      }
      if (this.hasDirtySources || this.pendingEdits.size || this.deferredSources.size) return;
      this.previewIndex = preview;
      this.changed.fire();
    } catch {
      // Optional pass. The normal scan below owns error reporting and recovery.
    } finally {
      listener.dispose();
      if (this.previewIndex !== preview) preview.dispose(!this.disposed);
    }
  }
  private clearPreview() {
    this.previewIndex?.dispose();
    this.previewIndex = undefined;
  }

  private async reconcileIndex(rediscover: boolean) {
    if (this.initializing) await this.ready;
    if (!this.analysisRunnable && !await this.waitForAnalysis()) return;
    if (this.disposed || this.cacheBlocked) return;
    // A watcher may have refused a file that has since disappeared. Only a
    // fresh scan can tell whether a normal session is still over its limit.
    rediscover ||= this.fileLimitReached && !this.temporaryIndex;
    this.cancelActiveAnalysis();
    this.releaseRelationDelay();
    const epoch = this.advanceEpoch();
    this.indexing = true;
    const reconciling = (async () => {
      try {
        this.removeOutsideScope();
        // The previous epoch may still have been waiting for a new file's first result.
        const { uris } = rediscover || this.failures.size ? await this.discover() : { uris: [...this.reservedFiles].map(uri => vscode.Uri.parse(uri)) };
        if (!this.analysisRunnable && !await this.waitForAnalysis()) return;
        if (this.disposed || epoch !== this.epoch) return;
        if (rediscover && this.buildInitializer && !this.fileLimitReached) {
          await this.refreshBuildScope(uris, epoch);
          if (this.disposed || epoch !== this.epoch) return;
        }
        if (this.storagePath) await this.initCache();
        if (this.disposed || epoch !== this.epoch || (!this.temporaryIndex && this.stopForSourceLimit())) return;
        const active = new Set(uris.map(uri => uri.toString()));
        for (const key of this.reservedFiles) if (!active.has(key)) this.remove(vscode.Uri.parse(key));
        for (const key of this.failures.keys()) if (key !== 'derived' && key !== 'worker' && !active.has(key)) this.failures.delete(key);
        this.advanceRevision();
        await this.prepareNavigation(uris, epoch);
        for (const uri of uris) {
          if (this.disposed || epoch !== this.epoch) return;
          const key = uri.toString();
          // The deferred queue replays its latest event in the new epoch.
          if (this.deferredSources.has(key)) continue;
          this.deleted.delete(key);
          await this.enqueue(uri);
        }
        if (this.disposed || epoch !== this.epoch) return;
        this.indexing = false; await this.derive();
      } catch (error) { if (epoch === this.epoch) { this.cacheBlocked = true; this.derivedRevision = this.revision; this.status = `Index error: ${String(error)}. Run Rebuild Index.`; } }
      finally { if (epoch === this.epoch) { this.clearPreview(); this.indexing = false; this.changed.fire(); } }
    })();
    this.reconciling = reconciling;
    try { await reconciling; }
    finally {
      if (this.reconciling === reconciling) {
        this.reconciling = undefined;
        this.drainDeferredSources();
      }
    }
  }
  private scope(folder: vscode.WorkspaceFolder) {
    const key = folder.uri.toString();
    let value = this.scopes.get(key);
    if (!value) {
      const config = analysisConfiguration(vscode.workspace.getConfiguration('dynsight', folder.uri), vscode.workspace.getConfiguration('cRelation', folder.uri));
      const callbacks = configured<boolean>(config, 'analyzeCallbacks');
      const legacy = this.legacyRoots.has(key) || callbacks !== undefined;
      value = { ...analysisScope(config), legacy, callbacks: configured<boolean>(config, 'smartAnalysis.macro') !== undefined || callbacks !== false };
      this.scopes.set(key, value);
    }
    return value;
  }
  eligible(uri: vscode.Uri) {
    const folder=vscode.workspace.getWorkspaceFolder(uri);
    const files=folder && this.inputs?.get(folder.uri.toString());
    return files ? files.has(vscode.workspace.asRelativePath(uri,false).replace(/\\/g,'/')) : this.shareable(uri);
  }
  shareable(uri: vscode.Uri) {
    const folder = vscode.workspace.getWorkspaceFolder(uri);
    return !!folder && /\.[ch]$/i.test(uri.path) && this.scope(folder).matches(vscode.workspace.asRelativePath(uri, false));
  }
  private removeOutsideScope() {
    for (const key of this.reservedFiles) {
      const uri = vscode.Uri.parse(key);
      if (!this.eligible(uri)) this.remove(uri);
    }
  }
  private remove(uri: vscode.Uri) {
    this.cancelActiveAnalysis();
    const key = uri.toString();
    this.deleted.add(key);
    this.versions.set(key, ++this.sourceSequence);
    clearTimeout(this.timers.get(key)); this.timers.delete(key); this.pendingAdditions.delete(key); this.pendingEdits.delete(key);
    this.buildCurrent = false; this.sourceIndex.remove(key); this.rawVersions.delete(key); this.rawOptions.delete(key); this.appliedDerived.delete(key); this.advanceRevision();
    this.indexDiagnostics.sourceUpdatedAt = Date.now();
    this.reservedFiles.delete(key);
    this.worker.postMessage({ type: 'remove', sourceEpoch: this.epoch, deferred: this.relationsWaiting, uri: key });
    this.failures.delete(key); this.changed.fire();
    if (!this.indexing) void this.derive();
  }
  private hasSource(key: string) {
    // Reservations include files sent to the engine whose reply is still pending.
    return this.reservedFiles.has(key) || this.sourceIndex.files.has(key) || this.failures.has(key);
  }
  private sameInput(key: string, text: string | undefined, options: ReturnType<WorkspaceIndex['options']>) {
    return this.rawVersions.has(key) && this.sourceIndex.files.get(key)?.text === text && this.rawOptions.get(key) === JSON.stringify(options);
  }
  private fileChanged(uri: vscode.Uri) {
    if (this.disposed || !this.eligible(uri)) return;
    const key = uri.toString();
    // A generator can replace a clean editor's file before VS Code reloads
    // the document. Confirm a suspected save echo without cancelling live work.
    if (this.activeAnalysis || this.parsingEditors.has(key)) {
      const doc = vscode.workspace.textDocuments.find(d => !d.isClosed && !d.isDirty && d.uri.toString() === key);
      if (doc) {
        const text = doc.getText(), options = this.options(uri), pending = this.parsingEditors.get(key);
        const version = this.versions.get(key), epoch = this.epoch;
        if ((pending && pending.version === version && pending.text === text && pending.options === JSON.stringify(options)) ||
            (this.activeAnalysis && this.sameInput(key, text, options))) {
          const check = this.readSource(uri, options.encoding).catch(() => undefined).then(disk => {
            if (this.diskChecks.get(key) !== check) return;
            this.diskChecks.delete(key);
            if (epoch === this.epoch && version === this.versions.get(key) && disk !== text)
              this.schedule(uri, 'file-change');
          });
          this.diskChecks.set(key, check);
          return;
        }
      }
    }
    this.schedule(uri, 'file-change');
  }
  private schedule(uri: vscode.Uri, kind: SourceEvent) {
    if (this.disposed || !this.eligible(uri)) return;
    const at = Date.now(), key = uri.toString(), typing = kind === 'editor-change';
    this.indexDiagnostics.lastSourceEvent = { at, kind };
    // Invalidate AI and link-map results at the first keystroke. A burst has
    // no intervening source snapshot to invalidate again.
    const burst = typing && this.pendingEdits.has(key) && this.timers.has(key);
    const deleted = kind === 'file-delete';
    this.pendingAdditions.delete(key);
    // A generated file may disappear before the debounce timer or hidden
    // panel queue has read it. No source or graph has changed in that case.
    // During discovery a pending read may still claim an unreserved path.
    if (deleted && !this.initializing && !this.rebuildActive && !this.reconciling && !this.hasSource(key)) {
      clearTimeout(this.timers.get(key));
      const queued = this.timers.delete(key) || this.deferredSources.has(key);
      this.deferredSources.delete(key); this.pendingEdits.delete(key);
      this.versions.delete(key); this.deleted.delete(key);
      const recovered = this.rejectedFiles.delete(key) && !this.fileLimitReached;
      if (recovered) { this.status = this.completedStatus(); this.changed.fire(); }
      if ((queued || recovered) && this.analysisRunnable && !this.timers.size && !this.deferredSources.size &&
          (this.revision !== this.derivedRevision || this.storagePath && this.savedRevision !== this.revision))
        void this.derive();
      return;
    }
    // Closing an unchanged document or receiving an extra disk event is
    // common. Keep published AI/MAP results until a difference is confirmed.
    const checkDisk = (kind === 'editor-close' || kind === 'file-change' || kind === 'file-create') &&
      !this.cacheBlocked && !this.workerError;
    // A save shortens the timer, but selection must still wait for the new file.
    if (typing && !this.cacheBlocked && !this.workerError) this.pendingEdits.add(key);
    if (!burst && !checkDisk) this.sourceChanged.fire(kind);
    if (this.cacheBlocked && (!deleted || !this.worker)) return;
    if (deleted) this.deleted.add(key); else this.deleted.delete(key);
    // Invalidate in-flight results immediately, even during the debounce period.
    this.versions.set(key, ++this.sourceSequence);
    clearTimeout(this.timers.get(key)); this.timers.delete(key);
    const addition = checkDisk && !this.hasSource(key);
    const parse = () => {
      this.timers.delete(key); this.pendingAdditions.delete(key);
      if (this.initializing || this.rebuildActive || this.reconciling || !this.analysisRunnable || this.drainingSources) {
        this.deferredSources.set(key, { uri, at, deleted, notifyOnChange: checkDisk ? kind : undefined });
      } else if (deleted) {
        this.deferRelations(key, at); this.remove(uri);
      } else void this.enqueue(uri, at, checkDisk ? kind : undefined);
    };
    if (!addition && kind !== 'editor-close') this.cancelCacheSave();
    if (this.analysisRunnable && this.hasDirtySources) this.cancelActiveAnalysis();
    if (!deleted && !this.initializing && this.analysisRunnable && !this.drainingSources) {
      if (addition) this.pendingAdditions.add(key);
      this.timers.set(key, setTimeout(parse, typing ? typingDelay : 100));
    } else parse();
  }
  // A rebuild consumes queued edits after its scan, before startup can finish.
  private drainDeferredSources(rebuildEpoch?: number) {
    const canDrain = () => this.analysisRunnable && !this.disposed && !this.analysisPaused && this.deferredSources.size &&
      (rebuildEpoch === this.epoch || (!this.initializing && !this.startupRebuild && !this.rebuildActive));
    if (!this.worker || this.drainingSources || !canDrain()) return;
    this.drainingSources = Promise.resolve().then(async () => {
      while (canDrain()) {
        if (this.reconciling) {
          await this.reconciling.catch(() => {});
          continue;
        }
        const [key, event] = this.deferredSources.entries().next().value!;
        const epoch = this.epoch;
        if (event.deleted) {
          if (this.eligible(event.uri) && this.hasSource(key)) { this.deferRelations(key, event.at); this.remove(event.uri); }
        } else {
          this.deleted.delete(key);
          await this.enqueue(event.uri, event.at, event.notifyOnChange);
        }
        if (epoch === this.epoch && this.deferredSources.get(key) === event) this.deferredSources.delete(key);
      }
    }).finally(() => {
      this.drainingSources = undefined;
      if (!this.analysisRunnable || this.disposed || this.analysisPaused) return;
      this.scheduleRelationUpdate();
      if (this.deferredSources.size) this.drainDeferredSources();
      else {
        if (this.status === 'Updating C sources…' && this.revision === this.derivedRevision) { this.status = this.completedStatus(); this.changed.fire(); }
        void this.derive();
      }
    });
  }
  private enqueue(uri: vscode.Uri, changedAt?: number, notifyOnChange?: SourceEvent) {
    const key = uri.toString();
    if (this.disposed || this.cacheBlocked || !this.eligible(uri)) {
      this.pendingEdits.delete(key);
      return Promise.resolve();
    }
    // Reserve before IO so simultaneous new files cannot exceed the limit.
    if (!this.reservedFiles.reserve(key)) {
      this.pendingEdits.delete(key);
      // Keep refused watcher paths instead of their versions. If even this
      // bounded list fills up, only a fresh discovery can clear the warning.
      this.versions.delete(key);
      if (!this.inventoryIncomplete && !this.rejectedFiles.reserve(key)) {
        this.inventoryIncomplete = true;
        this.rejectedFiles.clear();
      }
      if (!this.indexing) this.status = this.completedStatus();
      this.changed.fire();
      return this.derive();
    }
    this.rejectedFiles.delete(key);
    const job = this.analyze(uri, changedAt, notifyOnChange);
    this.jobs.add(job);
    void job.finally(() => { this.jobs.delete(job); if (!this.indexing && !this.jobs.size && !this.timers.size) void this.derive(); });
    return job;
  }
  private async analyze(uri: vscode.Uri, changedAt?: number, notifyOnChange?: SourceEvent) {
    if (this.disposed || !this.eligible(uri)) return;
    const key = uri.toString(), epoch = this.epoch;
    const version = ++this.sourceSequence;
    this.versions.set(key, version);
    try {
      if (!this.analysisRunnable && !await this.waitForAnalysis()) return;
      if (this.disposed || epoch !== this.epoch || version !== this.versions.get(key)) return;
      if (this.workerError) throw this.workerError;
      if (changedAt !== undefined && this.detectSessionLoss()) return;
      // Opening every file as an editor document causes cache eviction and close/reopen loops.
      const doc = vscode.workspace.textDocuments.find(document => !document.isClosed && document.uri.toString() === key);
      const readByEngine = !doc && uri.scheme === 'file' && !this.rawVersions.has(key);
      const options = this.options(uri);
      let text = readByEngine ? undefined : doc ? doc.getText() : await this.readSource(uri, options.encoding);
      if (doc && !doc.isDirty && (notifyOnChange === 'file-change' || notifyOnChange === 'file-create')) {
        const disk = await this.readSource(uri, options.encoding);
        // A save echo may race the provider still serving the pre-edit bytes.
        if (!this.pendingEdits.has(key) || disk !== this.sourceIndex.files.get(key)?.text) text = disk;
      }
      if (!this.analysisRunnable && !await this.waitForAnalysis()) return;
      if (this.disposed || epoch !== this.epoch || version !== this.versions.get(key)) return;
      if (this.workerError) throw this.workerError;
      // Closing an unchanged editor or receiving a duplicate watcher event must
      // preserve the existing raw input and its derived callback results.
      if (this.sameInput(key, text, options)) {
        if (this.pendingEdits.delete(key)) this.changed.fire();
        return;
      }
      if (notifyOnChange) { this.cancelCacheSave(); this.sourceChanged.fire(notifyOnChange); notifyOnChange = undefined; }
      if (changedAt !== undefined) this.deferRelations(key, changedAt, text);
      if (text !== undefined) checkSourceSize(text.length);
      // Ignore duplicate watcher/close events before interrupting a live pass.
      this.cancelActiveAnalysis(); this.buildCurrent = false;
      // Once dispatched, the Worker may hold this input even if its response is
      // superseded. Do not reuse the old host text until a new result is accepted.
      this.rawVersions.delete(key);
      if (!readByEngine) this.indexDiagnostics.sourceParses++;
      if (changedAt !== undefined && doc && text !== undefined)
        this.parsingEditors.set(key, { version, text, options: JSON.stringify(options) });
      const request = this.request<FileAnalysis>({ uri: key, sourceEpoch: epoch, deferred: this.relationsWaiting, ...options,
        ...(readByEngine ? { type: 'analyze-disk' } : { text, reuseSourceText: true }) });
      const result = await request.promise;
      if (changedAt === undefined && this.editorRead) await this.editorRead.done;
      if (!this.analysisRunnable && !await this.waitForAnalysis()) return;
      if (this.disposed || epoch !== this.epoch || version !== this.versions.get(key)) return;
      this.rawVersions.set(key, request.id); this.appliedDerived.delete(key); this.advanceRevision();
      this.rawOptions.set(key, JSON.stringify(options));
      if (text !== undefined) result.text = text;
      else this.indexDiagnostics.sourceParses++;
      this.sourceIndex.update(compactIndexFile(result)); this.failures.delete(key); this.pendingEdits.delete(key);
      this.indexDiagnostics.sourceUpdatedAt = Date.now();
      this.changed.fire();
    } catch (error) {
      // A lost engine cannot invalidate the last source it successfully indexed.
      if (this.disposed || this.workerError || epoch !== this.epoch || version !== this.versions.get(key)) return;
      if (this.detectSessionLoss()) return;
      if (notifyOnChange) { this.cancelCacheSave(); this.sourceChanged.fire(notifyOnChange); }
      this.cancelActiveAnalysis(); this.buildCurrent = false;
      this.sourceIndex.remove(key); this.rawVersions.delete(key); this.appliedDerived.delete(key); this.advanceRevision();
      this.reservedFiles.delete(key);
      this.worker.postMessage({ type: 'remove', sourceEpoch: epoch, deferred: this.relationsWaiting, uri: key });
      this.failures.set(key, String(error)); this.pendingEdits.delete(key); this.changed.fire();
    } finally {
      if (this.parsingEditors.get(key)?.version === version) this.parsingEditors.delete(key);
    }
  }
  private request<T>(message: object) {
    const id = ++this.serial;
    const promise = (async () => {
      if (!this.analysisRunnable) await this.waitForAnalysis();
      if (this.disposed) throw new Error('Analysis disposed');
      if (this.workerError) throw this.workerError;
      return new Promise<T>((resolve, reject) => {
        this.requests.set(id, { resolve: value => resolve(value as T), reject });
        this.worker.postMessage({ ...message, id });
      });
    })();
    return { id, promise };
  }
  readApi() {
    return Object.freeze({ version: 1 as const, query: (input: unknown, token?: vscode.CancellationToken) => this.query(input, token) });
  }
  prepareEngineContexts(files: readonly FileAnalysis[], signal: AbortSignal, requested?: ReadonlySet<string>) {
    if (!files.length || !this.search) return;
    const source = this.sourceIndex, build = this.buildIndex;
    return openEngineContexts(path.join(this.extensionPath, 'dist'), this.enginePath, files,
      file => (file.context && build || source).callbackSnapshot(file), this.engineAbort.signal, signal, engine => {
        this.contextEngines.set(engine, files);
        engine.once('close', () => {
          this.contextEngines.delete(engine);
          if (!this.disposed) this.diagnosticsChanged.fire();
        });
      }, requested);
  }
  private async query(input: unknown, token?: vscode.CancellationToken) {
    const q = parseQuery(input);
    if (!q) return unavailable('invalid-query');
    const blocked = () => this.disposed ? 'closed' : !inProject(q.projectUri) ? 'project-mismatch' :
      token?.isCancellationRequested ? 'cancelled' : this.analysisPaused ? 'analysis-paused' :
      this.hasDirtySources ? 'unsaved-sources' : this.workerError || this.cacheBlocked ? 'index-unavailable' : undefined;
    const reason = blocked();
    if (reason) return unavailable(reason);
    let interrupt!: (reason: string) => void;
    const interrupted = new Promise<ReturnType<typeof unavailable>>(resolve => { interrupt = why => resolve(unavailable(why)); });
    const listener = token?.onCancellationRequested(() => interrupt('cancelled'));
    this.queries.add(interrupt);
    this.updateAnalysisAvailability();
    const run = async () => {
      await this.ready;
      if (!this.queries.has(interrupt)) return unavailable('cancelled');
      const issue = blocked();
      if (issue) return unavailable(issue);
      this.drainDeferredSources();
      await this.whenIdle();
      if (!this.queries.has(interrupt)) return unavailable('cancelled');
      if (this.pendingRelations.size && !this.hasDirtySources) {
        this.releaseRelationDelay();
        await this.derive();
      }
      if (!this.stable || this.failures.size) return unavailable(blocked() ?? 'index-not-ready');
      const index = this.index;
      const version = () => [this.querySession, this.epoch, this.revision, this.contextRevision, index.version].join('.');
      const revision = version();
      const current = () => this.queries.has(interrupt) && !blocked() && this.stable && !this.failures.size &&
        this.index === index && version() === revision;
      const allowed=(uri:string)=>this.shareable(vscode.Uri.parse(uri));
      // Filter local-only paths before ranking. Hidden SDK names must not
      // exhaust a small public search limit or displace an allowed match.
      const excludeUris = this.inputs && q.kind==='symbols'
        ? [...new Set([...index.files.values()].map(f=>f.uri))].filter(uri=>!allowed(uri)) : undefined;
      const result = await readIndex(q, revision, operation => this.navigate(index, operation, current),
        this.fileLimitReached || this.buildMembershipUnknown, allowed, excludeUris);
      return current() ? result : unavailable(blocked() ?? 'stale');
    };
    try { return await Promise.race([interrupted, run()]); }
    catch { return unavailable(blocked() ?? 'index-unavailable'); }
    finally {
      listener?.dispose();
      this.queries.delete(interrupt);
      this.updateAnalysisAvailability();
    }
  }
  async navigate<Q extends NavigationQuery>(index: RelationIndex, operation: Q, allowed = () => this.foreground): Promise<{ value: NavigationResult<Q> } | undefined> {
    if (this.disposed || !allowed()) return;
    // Edits remain pending until detail finishes. Basic publication already
    // replaced stale registrations for the current source revision.
    if (index === this.sourceIndex && (this.indexing || this.buildPending ||
        (this.pendingRelations.size || this.restoringCache) && !this.savedBasicReady)) operation = { ...operation, directOnly: true };
    // Measure the wait seen by the caller, including time behind another graph.
    // Retain only kind and time, never the operation's source or symbol payload.
    const sample = { kind: operation.kind, start: Date.now() };
    if (!this.pendingNavigation.size) {
      this.navigationTimer = setTimeout(() => this.diagnosticsChanged.fire(), 1000);
      this.navigationTimer.unref?.();
    }
    this.pendingNavigation.add(sample);
    try {
      return await this.executeNavigation(index, operation, allowed);
    } finally {
      this.pendingNavigation.delete(sample);
      const ms = Math.max(0, Date.now() - sample.start);
      if (sample.kind === 'selection') this.lastSelectionMs = ms;
      if (sample.kind === 'graph') {
        this.lastGraphMs = ms;
        this.maxGraphMs = Math.max(ms, this.maxGraphMs ?? 0);
      }
      if (!this.pendingNavigation.size) {
        clearTimeout(this.navigationTimer);
        if (this.navigationWaitReported && !this.disposed) {
          this.navigationWaitReported = false;
          this.diagnosticsChanged.fire();
        }
      }
    }
  }
  private async executeNavigation<Q extends NavigationQuery>(index: RelationIndex, operation: Q, allowed: () => boolean): Promise<{ value: NavigationResult<Q> } | undefined> {
    if (this.additions && index === this.extraIndex) return this.additions.navigate(index,operation,allowed);
    const view = index.navigationView;
    // The host retains its accepted, paged view even if the engine stops.
    const fallback = () => {
      const stalled = this.workerError?.stalledNavigation;
      if (view && stalled && view.id === stalled.view.id && view.version === stalled.view.version &&
          sameNavigationQuery(operation, stalled.operation)) return;
      return { value: runNavigation(index, operation) };
    };
    if (!view || this.workerError) return fallback();
    if (!this.worker) return;
    const worker = this.worker, version = index.version;
    const current = () => !this.disposed && allowed() && this.worker === worker && index.version === version;
    try {
      const reply = await this.request<NavigationReply<Q>>({ type: 'navigation', view, operation }).promise;
      if (current() && 'value' in reply) return reply;
    } catch (error) {
      if (!current()) return;
      if (!this.workerError) throw error;
      return fallback();
    }
  }
  // Count each changed URI once. Keep the UI payload bounded without scanning
  // the entire pending set again for each progress update.
  private recordPendingSource(uri: string) {
    if (this.pendingRelations.has(uri)) return;
    this.pendingRelations.add(uri);
    const resource = vscode.Uri.parse(uri);
    this.pendingHeader ||= /\.h$/i.test(resource.path);
    const root = vscode.workspace.getWorkspaceFolder(resource);
    if (!root) return;
    const parts = vscode.workspace.asRelativePath(resource, false).replace(/\\/g,'/').split('/');
    parts.pop();
    if ((vscode.workspace.workspaceFolders?.length ?? 0) > 1) parts.unshift(root.name);
    const folder = parts.slice(0, 2).join('/').slice(0, 160) || '.';
    const files = (this.pendingFolderCounts.get(folder) ?? 0) + 1;
    this.pendingFolderCounts.set(folder, files);
    this.busiestFolders = [...this.busiestFolders.filter(row => row.folder !== folder), {folder, files}]
      .sort((a,b) => b.files - a.files || a.folder.localeCompare(b.folder)).slice(0, 3);
  }
  private restorePendingRelations() {
    if (!this.storagePath) return;
    try {
      const record = JSON.parse(readFileSync(path.join(this.storagePath, 'pending-analysis.json'), 'utf8'));
      if (record.version !== 1 || !Number.isFinite(record.at) || !Array.isArray(record.uris)) return;
      const uris = record.uris.filter((uri: unknown): uri is string => typeof uri === 'string' && this.eligible(vscode.Uri.parse(uri)));
      for (const uri of uris) this.recordPendingSource(uri);
      if (this.pendingRelations.size) {
        const delay = this.relationDelayMs;
        this.relationUpdateAt = Math.min(record.at, Date.now() + delay);
        this.latestChangeAt = Number.isFinite(record.changedAt) ? Math.min(record.changedAt, Date.now()) : Date.now();
      }
    } catch { /* Source cache validation still discovers changes without this scheduling record. */ }
  }
  private persistPendingRelations() {
    if (!this.storagePath) return;
    this.pendingRelationsDirty = true;
    if (!this.analysisRunnable || this.pendingWrite) return;
    const directory = this.storagePath, filename = path.join(directory, 'pending-analysis.json');
    this.pendingWrite = Promise.resolve().then(async () => {
      while (this.analysisRunnable && this.pendingRelationsDirty) {
        this.pendingRelationsDirty = false;
        const text = this.pendingRelations.size ? JSON.stringify({ version: 1, at: this.relationUpdateAt, changedAt: this.latestChangeAt, uris: [...this.pendingRelations] }) : undefined;
        try {
          if (text === undefined) await rm(filename, { force: true });
          else { await mkdir(directory, { recursive: true }); await writeFile(filename + '.tmp', text); await rename(filename + '.tmp', filename); }
          this.pendingWriteError = false;
        } catch {
          this.pendingWriteError = true;
          if (!this.disposed) { this.status = this.completedStatus(); this.changed.fire(); this.diagnosticsChanged.fire(); }
        }
      }
    }).finally(() => {
      this.pendingWrite = undefined;
      if (this.analysisRunnable && this.pendingRelationsDirty) this.persistPendingRelations();
    });
  }
  private scheduleRelationUpdate() {
    clearTimeout(this.relationTimer); this.relationTimer = undefined;
    if (this.disposed || !this.foreground || this.initializing || this.relationUpdateAt === undefined || !this.pendingRelations.size) return;
    this.relationTimer = setTimeout(() => {
      this.relationTimer = undefined;
      if (this.relationsWaiting) this.scheduleRelationUpdate(); else void this.derive();
    }, Math.max(0, this.relationUpdateAt - Date.now()));
    this.relationTimer.unref?.();
  }
  private lastConfirmedBuild = 0;
  private compiledInputs = new Map<string,string>();
  private matchesBuild(uri:string,text?:string) {
    const hash=this.compiledInputs.get(uri);
    return !!hash && text!==undefined && createHash('sha256').update(text).digest('hex')===hash;
  }
  confirmBuild(until:number,hashes:Map<string,string>) {
    if (until<this.lastConfirmedBuild || !hashes.size) return;
    this.lastConfirmedBuild=until;
    this.compiledInputs=hashes;
    if (this.relationUpdateAt!==undefined && !this.hasDirtySources &&
        [...this.pendingRelations].every(uri=>hashes.has(uri) &&
          (this.latestChangeAt<=until || this.matchesBuild(uri,this.sourceIndex.files.get(uri)?.text)))) {
      this.releaseRelationDelay();
      this.scheduleRelationUpdate();
    }
  }
  private deferRelations(uri: string, at = Date.now(), text?:string) {
    if (this.rebuildActive) return;
    this.recordPendingSource(uri);
    // Watchers can finish parsing a save after the corresponding link.
    const compiled=(text===undefined ? at<=this.lastConfirmedBuild && this.compiledInputs.has(uri) :
      this.matchesBuild(uri,text)) && !this.hasDirtySources;
    this.latestChangeAt = Math.max(this.latestChangeAt, at);
    this.relationUpdateAt = compiled ? Math.max(this.relationUpdateAt ?? 0, Date.now()) :
      this.latestChangeAt + this.relationDelayMs;
    if (!this.drainingSources) this.scheduleRelationUpdate();
    this.persistPendingRelations();
    if (this.indexDiagnostics.cache) this.indexDiagnostics.cache.state = 'deferred';
  }
  private releaseRelationDelay() {
    clearTimeout(this.relationTimer); this.relationTimer = undefined;
    if (this.pendingRelations.size) { this.relationUpdateAt = Date.now(); this.persistPendingRelations(); }
  }
  private clearPendingRelations() {
    clearTimeout(this.relationTimer); this.relationTimer = undefined;
    if (!this.pendingRelations.size) return;
    this.pendingRelations.clear(); this.pendingFolderCounts.clear(); this.busiestFolders = [];
    this.pendingHeader = false; this.latestChangeAt = 0;
    this.relationUpdateAt = undefined; this.persistPendingRelations();
  }
  private completedStatus() {
    if (this.workerError || this.cacheBlocked) return this.status;
    if (this.analysisPaused)
      return this.analysisPause === 'engine'
        ? 'Partial index: the engine interrupted local analysis. Resume local analysis to retry.'
        : 'Partial index: local analysis paused by Stop. Resume local analysis to continue.';
    if (this.hasDirtySources) return this.basicReady
      ? 'Unsaved changes · Direct navigation ready · Save for detailed analysis.'
      : 'Unsaved changes · Save for detailed analysis.';
    if (this.deferredSources.size || (this.rebuildActive && (this.timers.size || this.jobs.size))) return 'Updating C sources…';
    if (this.failures.has('derived')) return 'Partial index: call analysis failed. See Analysis notices.';
    if ([...this.failures.values()].some(error => error.includes('memory budget')) ||
      [...this.index.files.values()].some(file => file.issues.some(issue => issue.includes('memory budget'))))
      return 'Partial index: memory budget reached. Narrow Include/Exclude, then Rebuild index.';
    if (this.fileLimitReached) return 'Partial index: source metadata limit reached' + (this.storagePath ? '. Cache not saved. See Diagnostics.' : '');
    if (this.failures.size) return `Partial index: ${this.failures.size} file(s) failed. See Analysis notices.`;
    if (this.pendingRelations.size) return `${this.basicReady ? 'Direct navigation ready · ' : ''}Relations pending · ${this.pendingRelations.size} changed C/H file(s) · Scheduled ${new Date(this.relationUpdateAt!).toLocaleTimeString()}.${this.pendingWriteError ? ' Pending update could not be saved for restart.' : ''}`;
    const { limited, interrupted, fallback } = this.analysisLimits();
    if (interrupted)
      return 'Partial index: callback analysis interrupted. See Analysis notices.';
    if (limited)
      return this.basicReady
        ? 'Partial index: analysis limits reached. Basic navigation ready. See Analysis notices.'
        : 'Partial index: analysis limits reached. See Analysis notices.';
    if (this.buildCacheFailed) return 'Navigation available · Build cache could not be saved.';
    if (this.indexDiagnostics.cache?.state === 'error') return 'Navigation available · Disk cache could not be saved. See Diagnostics.';
    if (this.indexDiagnostics.cache?.state === 'partial') return 'Navigation available · Disk cache partially saved (size limit). See Diagnostics.';
    if (this.temporaryIndex) return 'Temporary index ready. Rebuild index to save.';
    if (fallback) return 'Index ready · Callback candidates after ordered analysis limits. See Diagnostics.';
    return 'Index ready';
  }
  // An open SQLite descriptor may still work after its file was unlinked.
  // Retrying the same worker cannot restore its private pages or pinned inputs.
  private detectSessionLoss() {
    if (this.sessionLost) return true;
    if (!this.worker?.scratchMissing && !this.search?.scratchMissing &&
        !this.sourceIndex.scratchMissing && !this.buildIndex?.scratchMissing) return false;
    this.blockLostSession();
    return true;
  }
  private blockLostSession() {
    this.sessionLost = this.cacheBlocked = true;
    this.pendingEdits.clear();
    this.cancelActiveAnalysis(); this.cancelCacheSave();
    this.status = 'Temporary index files are missing. Run Rebuild Index to restore local analysis.';
    this.changed.fire(); this.diagnosticsChanged.fire();
  }
  private derive(): Promise<void> {
    if (this.deriving) return this.deriving;
    if (this.failures.has('derived')) return Promise.resolve();
    if (this.disposed || this.analysisPaused || this.cacheBlocked || this.workerError || this.indexing || this.jobs.size || this.timers.size || this.deferredSources.size) return Promise.resolve();
    if (!this.analysisRunnable) return this.waitForAnalysis().then(active => { if (active) return this.derive(); });
    if (this.hasDirtySources || this.relationsWaiting) { this.status = this.completedStatus(); this.changed.fire(); this.diagnosticsChanged.fire(); return Promise.resolve(); }
    if (this.derivedRevision === this.revision) return this.saveCache().then(() => this.settled.fire());
    if (this.detectSessionLoss()) return Promise.resolve();
    this.deriving = (async () => {
      while (!this.disposed && !this.analysisPaused && !this.hasDirtySources && !this.relationsWaiting && !this.indexing && !this.jobs.size && !this.timers.size && !this.deferredSources.size && this.derivedRevision !== this.revision) {
        const revision = this.revision, epoch = this.epoch, key = this.analysisKey;
        this.indexDiagnostics.relationPasses++;
        const versions = this.workerVersions();
        this.callbackProgress = undefined;
        this.status = 'Preparing basic relations…';
        const request = this.request<RelationResult>({ type: 'derive', versions,
          skipBuildCacheSave: this.temporaryIndex || this.fileLimitReached,
          restoreLimitedBuild: this.restoringCache && this.savedRevision === revision,
          headerKey: this.buildProjection === this.observedBuild ? this.headerIndex?.key : undefined,
          analyzeCallbacks: this.analyzeCallbacks, buildProfile:this.buildProjection, buildScope:this.buildScope(), buildEpoch:this.buildEpoch, buildPending:this.buildPending,
          buildVersions: this.appliedBuild.size ? [...this.appliedBuild] : undefined });
        const active = this.activeAnalysis = { id: request.id, revision, epoch, key, cancelled: false };
        if (!this.workerError) { this.changed.fire(); this.diagnosticsChanged.fire(); }
        let result;
        try {
          result = await request.promise;
          if (!this.analysisRunnable && !await this.waitForAnalysis()) return;
        } catch (error) {
          if (revision !== this.revision || epoch !== this.epoch) continue;
          throw error;
        }
        finally { if (this.activeAnalysis?.id === request.id) this.activeAnalysis = undefined; this.diagnosticsChanged.fire(); }
        if (this.disposed || this.cacheBlocked) return;
        if (revision !== this.revision || epoch !== this.epoch || key !== this.analysisKey ||
            this.sourceUpdateBlocksTransfer || this.relationsWaiting || result.discarded) continue;
        if (this.hasDirtySources) break;
        if (result.sessionFilesMissing) { this.blockLostSession(); break; }
        if (result.stale) throw new Error('Analysis input changed unexpectedly. Rebuild index to retry.');
        if (this.buildEpoch && (!result.buildEpoch || !sameBuildEpoch(this.buildEpoch, result.buildEpoch))) continue;
        if (result.cancelled && !active.cancelled) {
          // The engine watchdog can cancel a pass without a host Stop request.
          this.analysisPause = 'engine';
          this.status = this.completedStatus(); this.changed.fire();
          break;
        }
        if (result.buildVersions) {
          const index = this.buildIndex ??= new RelationIndex('paged', this.search), versions = new Map(result.buildVersions);
          for (const key of index.files.keys()) if (!versions.has(key)) index.remove(key);
          this.appliedBuild = versions; this.buildCurrent = true;
        }
        this.clearPreview();
        this.buildCacheFailed = !!result.buildCacheFailed;
        this.derivedRevision = revision;
        this.clearPendingRelations();
        this.status = this.completedStatus();
        this.startupSourceUris = undefined;
        this.changed.fire();
      }
    })().catch(error => {
      if (!this.disposed && !this.detectSessionLoss()) {
        this.failures.set('derived', `Call analysis: ${String(error)}`);
        this.status = this.completedStatus(); this.changed.fire();
      }
    }).finally(async () => {
      this.deriving = undefined;
      if (!this.disposed && this.hasDirtySources) { this.status = this.completedStatus(); this.changed.fire(); }
      await this.saveCache(); this.settled.fire();
    });
    return this.deriving;
  }
  private cancelActiveAnalysis() {
    const active = this.activeAnalysis;
    if (!active || active.cancelled) return;
    active.cancelled = true;
    this.worker.postMessage({ type: 'cancel', id: active.id });
  }
  stopAnalysis() {
    if (this.disposed || (!this.activeAnalysis && !this.indexWork && !this.queries.size)) return;
    this.editorRead?.finish();
    for (const interrupt of this.queries) interrupt('analysis-paused');
    this.stopVersion++;
    this.startupRebuild = undefined;
    this.manualRebuild = undefined;
    this.analysisPause = 'user';
    this.cancelCacheSave();
    if (this.activeAnalysis) {
      this.cancelActiveAnalysis();
      this.status = 'Stopping local analysis…';
    } else if (this.indexWork) {
      this.advanceEpoch();
      this.indexing = false;
      this.cacheBlocked = true;
      this.status = 'Partial index: local analysis stopped. Run Rebuild Index to retry.';
    }
    const rebuild = this.indexDiagnostics.rebuilds.at(-1);
    if (rebuild?.outcome === 'running') rebuild.outcome = 'cancelled';
    this.sourceChanged.fire('configuration');
    this.changed.fire(); this.diagnosticsChanged.fire();
  }
  async resumeAnalysis() {
    if (this.disposed || !this.worker) return;
    if (this.sessionLost || (!this.cacheBlocked && !this.workerError && this.detectSessionLoss())) return this.reindex();
    if (this.cacheBlocked || this.workerError) return;
    const epoch = this.epoch, stopping = this.stopVersion;
    await this.runIndexWork(async () => {
      this.analysisPause = undefined; this.advanceRevision();
      this.sourceChanged.fire('configuration');
      await this.deriving; await this.whenIdle();
      this.releaseRelationDelay(); await this.derive();
    });
    // An explicit retry can discover a missing pinned input only once
    // the engine tries to read it. Never retry an automatic pass in a loop.
    if (this.sessionLost && this.epoch === epoch && this.stopVersion === stopping) await this.reindex();
  }
  reindex(reason: RebuildReason = 'command', settings?: string[]): Promise<void> {
    if (this.disposed) return Promise.resolve();
    if (reason === 'partial' && this.cacheBlocked !== 'source-limit') return Promise.resolve();
    const manual = reason === 'command' || reason === 'toolbar';
    const key = manual ? this.analysisKey : undefined;
    if (manual && this.manualRebuild?.key === key && this.manualRebuild) return this.manualRebuild.promise;
    const intent: RebuildIntent = { reason, settings, started: false };
    const stopping = this.stopVersion;
    if (this.initializing) {
      this.startupRebuild = intent;
      if (this.restoringCache || this.rebuildActive) {
        this.advanceEpoch();
        this.indexing = true;
        this.cancelActiveAnalysis();
        this.cancelCacheSave();
      }
    }
    const promise = this.runIndexWork(async () => {
      if (this.initializing) await this.ready;
      if (this.disposed || stopping !== this.stopVersion || intent.started) return;
      if (this.startupRebuild && this.startupRebuild !== intent) return;
      if (this.startupRebuild === intent) this.startupRebuild = undefined;
      if (!this.worker) {
        this.initializing = true;
        this.ready = this.initialize(reason, settings);
        await this.ready;
      } else await this.rebuildIndex(reason, settings);
      await this.drainingSources;
      await this.deriving;
    }).finally(() => {
      if (this.manualRebuild?.promise === promise) this.manualRebuild = undefined;
    });
    if (manual) this.manualRebuild = { key: key!, promise };
    return promise;
  }
  private async rebuildIndex(reason: RebuildReason, settings?: string[]) {
    this.cancelActiveAnalysis(); this.cancelCacheSave(); this.analysisPause = undefined;
    this.releaseRelationDelay();
    if (reason==='startup') this.invalidateBuildInputs();
    else this.sourceChanged.fire('configuration');
    const record: RebuildRecord = { number: ++this.indexDiagnostics.rebuildCount, at: Date.now(), reason, settings, outcome: 'running' };
    this.indexDiagnostics.rebuilds.push(record);
    if (this.indexDiagnostics.rebuilds.length > 5) this.indexDiagnostics.rebuilds.shift();
    const epoch = this.advanceEpoch();
    let failed = false;
    this.rebuildEpoch = epoch;
    try { await this.rebuild(epoch, record); }
    catch (error) {
      failed = true;
      if (!this.disposed && epoch === this.epoch) this.blockRebuild(error);
      throw error;
    }
    finally {
      if (this.rebuildEpoch === epoch) {
        this.rebuildEpoch = undefined;
        this.drainDeferredSources();
      }
      if (epoch === this.epoch) this.indexing = false;
      record.finishedAt = Date.now();
      if (record.outcome !== 'cancelled') record.outcome = epoch !== this.epoch || this.disposed ? 'superseded'
        : failed || this.workerError || /^(Index error|Analysis unavailable|Analysis stopped)/.test(this.status) ? 'failed'
        : this.hasDirtySources || this.status.startsWith('Partial index') || this.buildCacheFailed || this.indexDiagnostics.cache?.state === 'error' || this.indexDiagnostics.cache?.state === 'partial' ? 'partial' : 'completed';
      if (!this.disposed) this.diagnosticsChanged.fire();
    }
  }
  private blockRebuild(error: unknown) {
    this.cacheBlocked = true;
    if (!this.workerError) this.status = `Index error: ${String(error)}. Run Rebuild Index.`;
    this.changed.fire();
  }
  private resetIndex() {
    this.rawVersions.clear(); this.rawOptions.clear(); this.appliedDerived.clear(); this.appliedBuild.clear(); this.buildCurrent = false; this.advanceRevision();
    this.deleted.clear();
    this.reservedFiles.clear();
    this.worker.postMessage({ type: 'reset', sourceEpoch: this.epoch });
    this.sourceIndex.clear(); this.buildIndex?.clear(); this.failures.clear();
  }
  private async rebuild(epoch: number, record: RebuildRecord) {
    this.indexing = true;
    this.temporaryIndex = record.reason === 'partial';
    this.cacheBlocked = false; this.savedRevision = -1;
    await this.saving;
    if (!this.analysisRunnable && !await this.waitForAnalysis()) return;
    if (this.disposed || epoch !== this.epoch) return;
    this.scopes.clear();
    const counts: NonNullable<RebuildRecord['files']> = { searchResults: 0, selected: 0, discoveryComplete: false };
    record.files = counts;
    // Keep the searchable snapshot on failure, but never retain newly excluded files.
    if (record.reason === 'configuration') this.removeOutsideScope();
    let discovery;
    try { discovery = await this.discover(epoch); }
    catch (error) {
      if (!this.disposed && epoch === this.epoch) this.blockRebuild(error);
      return;
    }
    if (this.disposed || epoch !== this.epoch) return;
    const { uris, searchResults } = discovery;
    counts.searchResults = searchResults;
    counts.selected = uris.length;
    counts.discoveryComplete = !this.fileLimitReached;
    const replaceStore = this.sessionLost || this.sourceIndex.scratchMissing || this.buildIndex?.scratchMissing || (this.search && !this.search.usableForRebuild());
    if (replaceStore || this.worker.scratchMissing || this.workerError || this.status.includes('memory budget')) {
      await this.deriving;
      if (!this.analysisRunnable && !await this.waitForAnalysis()) return;
      if (this.disposed || epoch !== this.epoch) return;
      for (const request of this.requests.values()) request.reject(new Error('Analysis restarted'));
      this.requests.clear();
      if (this.resolveEngine) {
        try { this.enginePath = await this.resolveEngine(this.engineAbort.signal); }
        catch (error) {
          if (epoch === this.epoch && !this.disposed) {
            this.status = `Analysis unavailable: ${String(error)}. Run Rebuild Index.`; this.changed.fire();
          }
          return;
        }
        if (!await this.waitForAnalysis() || epoch !== this.epoch) return;
      }
      await Promise.all([this.worker.terminate(), ...this.closeContextEngines()]);
      if (!await this.waitForAnalysis() || epoch !== this.epoch) return;
      if (replaceStore) {
        this.sourceIndex.discardStore();
        this.buildIndex?.discardStore();
        this.search?.cleanup();
        this.search = undefined;
      }
      this.startWorker();
      this.sessionLost = false;
    }
    this.resetIndex();
    this.scopes.clear();
    if (this.buildInitializer) {
      await this.refreshBuildScope(uris, epoch);
      if (this.disposed || epoch !== this.epoch) return;
    }
    if (this.storagePath) {
      await this.initCache();
      if (this.disposed || epoch !== this.epoch) return;
      if (!this.temporaryIndex && this.stopForSourceLimit()) return;
    }
    this.status = 'Indexing C sources…'; this.changed.fire();
    try {
      await this.prepareNavigation(uris, epoch);
      for (const uri of this.editorFirst(uris)) {
        if (this.disposed || epoch !== this.epoch) return;
        await this.enqueue(uri);
        if (this.workerError && epoch === this.epoch) { this.indexing = false; return; }
      }
      if (epoch === this.epoch) {
        this.indexing = false;
        this.status = 'Preparing basic relations…'; this.changed.fire();
        await this.derive();
        if (epoch !== this.epoch) return;
        if (this.workerError) return;
        // Include saves queued during Rebuild before counting files and reporting completion.
        if (!this.disposed && !this.analysisPaused && (this.deferredSources.size || this.timers.size || this.jobs.size || this.drainingSources)) {
          this.status = 'Updating C sources…'; this.changed.fire();
          await this.settleIndex(epoch);
          if (this.disposed || epoch !== this.epoch || this.workerError) return;
        }
        this.status = this.completedStatus();
        this.changed.fire();
      }
    } catch (error) {
      if (this.disposed || epoch !== this.epoch) return;
      this.indexing = false;
      this.blockRebuild(error);
    } finally {
      // A superseded run must not count files from its replacement.
      if (!this.disposed && epoch === this.epoch) {
        this.clearPreview();
        counts.indexed = uris.filter(uri => this.sourceIndex.files.has(uri.toString())).length;
        counts.failed = uris.filter(uri => !this.sourceIndex.files.has(uri.toString()) && this.failures.has(uri.toString())).length;
        counts.missing = counts.selected - counts.indexed - counts.failed;
      }
    }
  }
  async whenIdle() {
    if (this.initializing) await this.ready;
    await this.settleIndex();
  }
  private async settleIndex(rebuildEpoch?: number) {
    while (this.diskChecks.size || this.jobs.size || this.timers.size || this.deferredSources.size || this.drainingSources || this.indexing || this.deriving || this.saving || this.reconciling ||
      !this.failures.has('derived') && !this.hasDirtySources && !this.relationsWaiting && this.derivedRevision !== this.revision) {
      if (rebuildEpoch !== undefined && rebuildEpoch !== this.epoch) break;
      if (this.deferredSources.size && !this.analysisRunnable && !await this.waitForAnalysis()) break;
      this.drainDeferredSources(rebuildEpoch);
      await this.drainingSources;
      await Promise.all([...this.jobs, ...this.diskChecks.values()]);
      await this.reconciling; await this.saving;
      await this.derive();
      if (this.disposed || this.analysisPaused || this.cacheBlocked || this.workerError) break;
      // Only the active rebuild can drain its queue. Other waiters must let its timer run.
      if (this.jobs.size || this.timers.size || this.deferredSources.size || this.indexing) await new Promise(r => setTimeout(r, 30));
    }
    await this.pendingWrite;
  }
  private closeContextEngines() {
    return [...this.contextEngines.keys()].map(engine => engine.terminate());
  }
  dispose() {
    this.additions?.dispose();
    if (this.shutdown) return this.shutdown;
    this.disposed = true;
    this.clearActiveHeader();
    this.clearPreview();
    this.editorRead?.finish();
    for (const interrupt of this.queries) interrupt('closed');
    this.engineAbort.abort();
    this.foregroundWait?.resume(); this.analysisWait?.resume(); this.deferredSources.clear();
    clearTimeout(this.navigationTimer);
    clearTimeout(this.relationTimer);
    for (const timer of this.timers.values()) clearTimeout(timer);
    for (const request of this.requests.values()) request.reject(new Error('Analysis disposed'));
    this.requests.clear();
    this.pendingEdits.clear();
    this.shutdown = Promise.all([this.worker?.terminate(), ...this.closeContextEngines()]).then(() => {
      this.sourceIndex.discardStore(); this.buildIndex?.discardStore();
      this.search?.close();
      return this.search?.cleanup();
    });
    this.disposables.forEach(d => d.dispose()); this.changed.dispose(); this.diagnosticsChanged.dispose(); this.sourceChanged.dispose(); this.settled.dispose(); this.foregroundChanged.dispose();
    return this.shutdown;
  }
}
