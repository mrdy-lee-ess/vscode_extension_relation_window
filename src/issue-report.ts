import type { Diagnostics, EngineMemory, MemorySample, RebuildRecord, WorkerDiagnostics } from './diagnostics';
import { analysisPhases, copilotWaitMessages } from './diagnostics';
import type { CallbackFallback } from './model';
import type { ViewState } from './view-state';
import { limitCauses } from './analysis-notices';

export const ISSUE_URL = 'https://github.com/mrdylee/vscode_extension_relation_window/issues/new?' + new URLSearchParams({
  title: '[Bug] ', body: 'Paste the reviewed summary or attach the saved Dynsight report here. Describe the problem and reproduction steps. Review screenshots and code before posting: this issue is public.'
}).toString();
export interface IssueReportInput {
  now: number; version: string; vscodeVersion: string; platform: string; arch: string; remoteName?: string;
  state: ViewState; diagnostics: Diagnostics;
  scopes: { include: number; exclude: number; macroMode: 'all' | 'selected' | 'none'; macroPatterns: number }[];
}
const phases = [...analysisPhases, 'idle'];
const choice = (value: string, allowed: readonly string[]) => allowed.includes(value) ? value : 'other';
const number = (value: number | undefined) => value !== undefined && Number.isFinite(value) && value >= 0 ? value : null;
const callbackStages = ['setup', 'initializers', 'propagation', 'candidates', 'registrations', 'queue'];
export function reportCallbackLevels(levels: WorkerDiagnostics['callbackLevels']) {
  if (!levels) return;
  const {basic,ordered,queue,detail} = levels;
  return {
    basic: basic && {ready:!!basic.ready, files:number(basic.files), registrations:number(basic.registrations),
      candidates:number(basic.candidates), elapsedMs:number(basic.elapsedMs)},
    ordered: ordered && {stage:choice(ordered.stage,callbackStages), cached:!!ordered.cached, evaluations:number(ordered.evaluations),
      functionsDone:number(ordered.functionsDone), functionsTotal:number(ordered.functionsTotal),
      outcome:ordered.outcome && choice(ordered.outcome,['completed','time','memory','work','cancelled','limited'])},
    detail: detail && choice(detail,['disabled','cached','pending','cancelled','skipped']),
    reusedRegistrations: !!levels.reusedRegistrations,
    queue: queue && {outcome:choice(queue.outcome,['completed','work','memory','cancelled','skipped']), checks:number(queue.checks),
      runs:number(queue.runs), added:number(queue.added), limited:number(queue.limited), limits: queue.limits && {
        depth:number(queue.limits.depth), path:number(queue.limits.path), project:number(queue.limits.project), evidence:number(queue.limits.evidence)}}
  };
}
export function reportCallbackFallback(pass?: CallbackFallback) {
  return pass && {sites:number(pass.sites), withTargets:number(pass.withTargets), added:number(pass.added), unmatched:number(pass.unmatched)};
}
export function reportLimitCounts(counts?: Record<string, number>) {
  return counts && Object.fromEntries(limitCauses.filter(cause => counts[cause] !== undefined)
    .map(cause => [cause, number(counts[cause])]));
}
export function reportFileCounts(files: RebuildRecord['files']) {
  return files ? { searchResults: number(files.searchResults), selected: number(files.selected),
    discoveryComplete: files.discoveryComplete === true, indexed: number(files.indexed),
    failed: number(files.failed), missing: number(files.missing) } : null;
}
const version = (value: string) => /^\d+\.\d+\.\d+(?:-[\w.]+)?$/.test(value) && value.length < 60 ? value : 'unknown';
function noticeKind(text: string) {
  const watchdog = /^ERR_DYNSIGHT_(ENGINE_UNRESPONSIVE|HOST_UNRESPONSIVE|ANALYSIS_STALLED|NAVIGATION_STALLED)\b/.exec(text);
  if (watchdog) return watchdog[1].toLowerCase().replace('_', '-');
  if (/ERR_WORKER_OUT_OF_MEMORY|heap out of memory/i.test(text)) return 'worker-out-of-memory';
  if (/memory budget/i.test(text)) return 'memory-budget';
  if (/incomplete or unsupported C syntax/i.test(text)) return 'syntax';
  if (/Macro .*limit/i.test(text)) return 'macro-limit';
  if (/Callback .*(limit|budget)/i.test(text)) return 'callback-limit';
  if (/character analysis limit/i.test(text)) return 'file-size-limit';
  return 'other';
}
export function statusKind(status: string) {
  if (status.includes('memory budget')) return 'partial-memory-budget';
  if (status === 'Index ready' || status.startsWith('Index ready · Callback candidates')) return 'ready';
  if (status.startsWith('Indexing C sources')) return 'indexing';
  if (status.startsWith('Resolving calls')) return 'resolving';
  if (status.startsWith('Partial index')) return 'partial';
  if (/^(Analysis stopped|Analysis unavailable|Index error)/.test(status)) return 'failed';
  return 'preparing-or-unavailable';
}

export function createIssueReport(input: IssueReportInput): string {
  const { state, diagnostics, scopes, now } = input;
  const memory = (sample: MemorySample) => ({
    sampleAgeSeconds: number(Math.max(0, Math.round((now - sample.at) / 1000))),
    heapUsedMiB: number(Math.round(sample.heapUsed / 104857.6) / 10),
    heapLimitMiB: number(Math.round(sample.heapLimit / 104857.6) / 10),
    externalMiB: number(Math.round(sample.external / 104857.6) / 10)
  });
  const notices: Record<string, number> = {};
  for (const issue of state.issues) { const kind = noticeKind(issue); notices[kind] = (notices[kind] ?? 0) + 1; }
  const worker = diagnostics.worker;
  const index = diagnostics.index;
  const age = (at: number) => number(Math.max(0, Math.round((now - at) / 1000)));
  const rss = (value?: number) => value === undefined ? undefined : number(Math.round(value / 104857.6) / 10);
  const engineMemory = (sample?: EngineMemory) => sample && { sampleAgeSeconds: age(sample.at), processRssMiB: rss(sample.rss) };
  // Explicitly project fields: state and diagnostics contain source identifiers and raw errors.
  const summary = {
    reportSchema: 1, capturedAt: new Date(now).toISOString(),
    extensionVersion: version(input.version), vscodeVersion: version(input.vscodeVersion),
    platform: choice(input.platform, ['win32', 'darwin', 'linux']), arch: choice(input.arch, ['x64', 'arm64', 'ia32', 'arm']),
    remote: choice(input.remoteName ?? 'local', ['local', 'wsl', 'ssh-remote', 'dev-container', 'attached-container', 'codespaces']),
    status: statusKind(state.status), indexedFiles: number(index?.indexedFiles ?? state.fileCount),
    view: {
      mode: choice(state.mode, ['references', 'callers', 'callees', 'both']), depth: number(state.depth),
      pinned: !!state.locked, skipInactive: !!state.skipInactive, includeFunctionArguments: !!state.includeFunctionArguments,
      analyzeCallbacks: !!state.analyzeCallbacks,
      accessFilter: choice(state.accessFilter, ['all', 'read', 'write', 'readwrite', 'address']),
      calleeSort: choice(state.calleeSort, ['name', 'source']),
      contextLayout: choice(state.contextLayout, ['combined', 'combined-full-width', 'combined-keep-left-sidebar', 'combined-center', 'combined-keep-right-sidebar', 'separate']),
      callGraphDirection: choice(state.callGraphDirection, ['callers-left', 'callees-left'])
    },
    scope: { workspaceFolders: scopes.length, includePatternCount: scopes.reduce((n, s) => n + s.include, 0),
      excludePatternCount: scopes.reduce((n, s) => n + s.exclude, 0), macroPatternCount: scopes.reduce((n, s) => n + s.macroPatterns, 0),
      macroFolderModes: Object.fromEntries(['all', 'selected', 'none'].map(mode => [mode, scopes.filter(s => s.macroMode === mode).length])) },
    noticeCount: state.issues.length, notices,
    build: diagnostics.build ? {
      state: choice(diagnostics.build.state, ['discovering', 'ready', 'partial', 'error']),
      selected: !!diagnostics.build.selected, usableCommands: number(diagnostics.build.usable)
    } : null,
    callbackLimits: (state.callbackDiagnostics ?? []).slice(0, 64).map(detail => ({
      kind: choice(detail.kind, ['memory', 'time', 'work', 'mutation', 'loop', 'array', 'propagation', 'cancelled']),
      stage: choice(detail.stage, callbackStages), located: !!detail.location,
      elapsedMs: number(detail.elapsedMs), scopeElapsedMs: number(detail.scopeElapsedMs),
      evaluations: number(detail.evaluations), scopeEvaluations: number(detail.scopeEvaluations), slots: number(detail.slots)
    })),
    localAnalysis: index?.callbackAnalysis ? {
      paused: index.callbackAnalysis.paused, running: index.callbackAnalysis.running, interrupted: !!index.callbackAnalysis.interrupted,
      pauseReason: index.callbackAnalysis.pauseReason ?? null,
      macroFiles: number(index.callbackAnalysis.macroFiles), callbackFiles: number(index.callbackAnalysis.callbackFiles),
      locationsOmitted: !!index.callbackAnalysis.locationsOmitted,
      samplesOmitted: !!index.callbackAnalysis.samplesOmitted,
      filesByCause: reportLimitCounts(index.callbackAnalysis.filesByCause),
      fallback: reportCallbackFallback(index.callbackAnalysis.fallback),
      callbackTargetStorageLimit: number(index.callbackAnalysis.callbackTargetStorageLimit),
      stage: choice(index.callbackAnalysis.progress?.stage ?? '', callbackStages),
      outcome: choice(index.callbackAnalysis.progress?.outcome ?? '', ['completed', 'time', 'memory', 'work', 'cancelled', 'limited']),
      elapsedMs: number(index.callbackAnalysis.progress?.elapsedMs),
      scopeElapsedMs: number(index.callbackAnalysis.progress?.scopeElapsedMs),
      scopeEvaluations: number(index.callbackAnalysis.progress?.scopeEvaluations),
      evaluations: number(index.callbackAnalysis.progress?.evaluations),
      round: number(index.callbackAnalysis.progress?.round), functionsDone: number(index.callbackAnalysis.progress?.functionsDone),
      functionsTotal: number(index.callbackAnalysis.progress?.functionsTotal)
    } : null,
    workerError: diagnostics.workerError ? noticeKind(diagnostics.workerError) : 'none',
    diskCache: index?.cache ? { state: choice(index.cache.state, ['disabled', 'checking', 'restored', 'updated', 'partial', 'missing', 'incompatible', 'invalid', 'deferred', 'error', 'blocked']),
      reason: choice(index.cache.reason ?? '', ['analysis-version', 'workspace-settings', 'legacy-format', 'size-limit', 'source-failed', 'write-failed', 'source-metadata-limit']),
      version: number(index.cache.version), savedVersion: number(index.cache.savedVersion),
      restored: number(index.cache.restored), saved: number(index.cache.saved) } : null,
    copilot: diagnostics.copilot ? { state: choice(diagnostics.copilot.state, ['off', 'model-unavailable', 'model-selection-required', 'permission-required', 'ready', 'more-callbacks-available', 'request-failed', 'waiting-for-saved-index', 'analyzing', 'restoring-cache', 'stopped']),
      waitReason: choice(diagnostics.copilot.waitReason ?? '', Object.keys(copilotWaitMessages)),
      requests: number(diagnostics.copilot.requests), cacheHits: number(diagnostics.copilot.cacheHits), remaining: number(diagnostics.copilot.remaining), failures: number(diagnostics.copilot.failures),
      candidates: number(diagnostics.copilot.candidates), notFound: number(diagnostics.copilot.notFound), contextLimited: number(diagnostics.copilot.contextLimited), excluded: number(diagnostics.copilot.excluded) } : null,
    index: index ? {
      sessionAgeSeconds: age(index.sessionStartedAt), rebuildCount: number(index.rebuildCount),
      sourceParses: number(index.sourceParses), relationPasses: number(index.relationPasses),
      rebuildRequired: index.rebuildRequired ? choice(index.rebuildRequired, ['session-files', 'cache', 'engine', 'source-limit']) : null,
      fileLimitReached: index.fileLimitReached === true, metadataLimitBytes: number(index.metadataLimitBytes),
      pendingFiles: number(index.deferredUpdate?.files ?? 0), failedSources: number(index.failedSources ?? 0),
      lastSourceEvent: index.lastSourceEvent ? { ageSeconds: age(index.lastSourceEvent.at),
        kind: choice(index.lastSourceEvent.kind, ['editor-change', 'editor-save', 'editor-close', 'file-create', 'file-change', 'file-delete']) } : null,
      rebuilds: index.rebuilds.slice(-5).map(record => ({ number: number(record.number), ageSeconds: age(record.at),
        reason: choice(record.reason, ['startup', 'configuration', 'workspace-folders', 'command', 'toolbar', 'partial']),
        settings: (record.settings ?? []).filter(key => ['skipInactive', 'include', 'exclude', 'smartAnalysis.macro'].includes(key)),
        outcome: choice(record.outcome, ['running', 'completed', 'partial', 'failed', 'cancelled', 'superseded']),
        files: reportFileCounts(record.files),
        durationMs: record.finishedAt === undefined ? null : number(record.finishedAt - record.at) }))
    } : 'unavailable',
    worker: worker ? {
      callbackLevels: reportCallbackLevels(worker.callbackLevels),
      phase: choice(worker.phase, phases), ...memory(worker.sample), sampledPeakMiB: number(Math.round(worker.peakHeap / 104857.6) / 10),
      guardPercent: worker.sample.analysisGuard === undefined ? 60 : number(Math.round(100 * worker.sample.analysisGuard / worker.sample.heapLimit)),
      counts: { files: number(worker.counts.files), sourceChars: number(worker.counts.sourceChars), references: number(worker.counts.references),
        programs: number(worker.counts.programs), macroFiles: number(worker.counts.macroFiles) },
      checkpoints: Object.fromEntries(analysisPhases.flatMap(p => {
        const checkpoint = worker.phases[p];
        return checkpoint ? [[p, { before: memory(checkpoint.before), after: checkpoint.after ? memory(checkpoint.after) : null }]] : [];
      })),
      firstLimit: worker.firstLimit ? { phase: choice(worker.firstLimit.phase, phases), ...memory(worker.firstLimit.sample) } : null
    } : 'unavailable',
    sharedExtensionHost: { ...memory(diagnostics.host), processRssMiB: rss(diagnostics.host.processRss) },
    analysisEngine: engineMemory(diagnostics.analysisEngine),
    contextEngine: engineMemory(diagnostics.contextEngine)
  };
  return `# Dynsight problem report

This GitHub issue will be public. Review this draft and any attachments before submitting.
The diagnostic snapshot omits source, symbols, paths, raw errors and Include/Exclude patterns.
Host log excerpts, when appended, may contain private metadata: review before sharing.

## Problem
Describe what stopped working and when it started.

## Reproduction steps
1.
2.
3.

## Expected / actual behavior
Expected:
Actual:
Does Rebuild Index or Reload Window help? Capture this report before trying them.

## Screenshot or minimal C example (optional)
Remove confidential code, names and paths before adding attachments.

## Diagnostic snapshot
Latest available measurements; a busy or stopped Worker may have an older sample.
MiB values describe JS heap and separate external memory, not total system RAM.
The extension host is shared with other extensions. Counts do not prove analysis completeness.

\`\`\`json
${JSON.stringify(summary, null, 2)}
\`\`\`
`;
}
