import type { CacheIncompatibility } from './analysis-cache';
import type { CallbackProgress, CallbackFallback, QueueAnalysisSummary } from './model';

export const analysisPhases = ['sources', 'build', 'macros', 'callbacks', 'transfer'] as const;
export type AnalysisPhase = typeof analysisPhases[number];
export const copilotWaitMessages = {
  'panel-hidden': 'Open the Dynsight panel in the active VS Code window to resume analysis.',
  'unsaved-sources': 'Save all modified C/H files in the analysis scope to continue.',
  'indexing': 'Waiting for local indexing to finish.',
  'source-update': 'Waiting for source changes to finish indexing.',
  'relations': 'Waiting for local relation analysis to finish.',
  'analysis-deferred': 'Detailed relations update automatically after edits settle. Use Update now to skip the wait.',
  'cache-rebuild-required': 'Saved index is unavailable. Run Rebuild index.',
  'source-limit': 'Narrow Include or Exclude to fit the source metadata limit before rebuilding.',
  'worker-unavailable': 'Analysis Worker stopped. Run Rebuild index.',
  'analysis-failed': 'Local relation analysis failed. Check Analysis notices, then Rebuild index.',
  'source-failed': 'Some source files failed to index. Check Analysis notices, fix or exclude those files, then Rebuild index.',
  'analysis-paused': 'Local analysis is paused. Resume local analysis to continue.',
  'closed': 'Workspace analysis has closed.'
} as const;
export type CopilotWaitReason = keyof typeof copilotWaitMessages;
export function copilotWaitMessage(reason?: CopilotWaitReason) {
  return reason ? copilotWaitMessages[reason] : 'Waiting for the saved source index to become ready.';
}
export interface MemorySample { at: number; heapUsed: number; heapLimit: number; analysisGuard?: number; external: number; processRss?: number }
export interface EngineMemory { at: number; rss: number }
export interface BuildStatus {
  label: string; state: 'discovering' | 'ready' | 'partial' | 'error';
  script?: { name: string; arguments: number; matched: boolean };
  navigation?:string;
  candidates: number; resolved: number; unresolved: number; usable?: number; reason?: string;
}
export type RebuildReason = 'startup' | 'configuration' | 'workspace-folders' | 'command' | 'toolbar' | 'partial';
export type SourceEvent = 'editor-change' | 'editor-save' | 'editor-close' | 'file-create' | 'file-change' | 'file-delete';
export interface RebuildRecord {
  number: number; at: number; reason: RebuildReason; settings?: string[]; finishedAt?: number;
  outcome: 'running' | 'completed' | 'partial' | 'failed' | 'cancelled' | 'superseded';
  files?: {
    searchResults: number; selected: number; discoveryComplete: boolean;
    indexed?: number; failed?: number; missing?: number;
  };
}
export interface IndexDiagnostics {
  indexedFiles?: number;
  sourceSearchReady?: boolean; sourceUpdatedAt?: number; directOnly?: boolean;
  basicReady?: boolean; detailedCurrent?: boolean;
  rebuildRequired?: 'session-files' | 'cache' | 'engine' | 'source-limit';
  deferredUpdate?: { at: number; files: number; persistenceError?: boolean; folders?: { folder: string; files: number }[] };
  failedSources?: number; basicWaitReason?: CopilotWaitReason; fileLimitReached?: boolean; metadataLimitBytes?: number;
  callbackAnalysis?: {
    paused: boolean; running: boolean; pauseReason?: 'user' | 'engine';
    interrupted?: boolean; limited?: boolean; macroFiles?: number; callbackFiles?: number; locationsOmitted?: boolean; callbackTargetStorageLimit?: number; progress?: CallbackProgress;
    fallback?: CallbackFallback; samplesOmitted?: boolean; filesByCause?: Record<string, number>;
  };
  upgradedFrom?: number;
  sessionStartedAt: number; rebuildCount: number; sourceParses: number; relationPasses: number;
  rebuilds: RebuildRecord[]; lastSourceEvent?: { at: number; kind: SourceEvent };
  cache?: { state: 'disabled' | 'checking' | 'restored' | 'updated' | 'partial' | 'missing' | 'incompatible' | 'invalid' | 'deferred' | 'error' | 'blocked';
    reason?: CacheIncompatibility | 'size-limit' | 'source-failed' | 'write-failed' | 'source-metadata-limit'; version?: number; savedVersion?: number; restored: number; saved: number };
}
export interface WorkerDiagnostics {
  buildPass?: { reusedUnits: number; contexts: number; derivedContexts: number };
  residentFiles?: number; analysisThread?: number;
  run: string;
  phase: AnalysisPhase | 'idle';
  sample: MemorySample;
  peakHeap: number;
  phases: Partial<Record<AnalysisPhase, { before: MemorySample; after?: MemorySample }>>;
  firstLimit?: { phase: AnalysisPhase | 'idle'; sample: MemorySample };
  counts: { files: number; sourceChars: number; references: number; programs: number; macroFiles: number };
  callbacks?: CallbackProgress;
  callbackLevels?: {
    basic?: { ready: boolean; files: number; registrations: number; candidates: number; elapsedMs: number };
    ordered?: Pick<CallbackProgress,'stage' | 'outcome' | 'evaluations' | 'functionsDone' | 'functionsTotal' | 'cached'>;
    queue?: QueueAnalysisSummary;
    detail?: 'disabled' | 'cached' | 'pending' | 'cancelled' | 'skipped';
    reusedRegistrations?: boolean;
  };
}
export interface Diagnostics {
  environment: string;
  navigation?: {
    pending: number; oldestKind?: string; oldestMs?: number;
    lastGraphMs?: number; lastSelectionMs?: number; maxGraphMs?: number;
  };
  status?: string;
  build?: BuildStatus & { selected?: boolean };
  host: MemorySample;
  analysisEngine?: EngineMemory;
  contextEngine?: EngineMemory;
  worker?: WorkerDiagnostics;
  workerError?: string;
  index?: IndexDiagnostics;
  copilot?: { state: string; provider?: string; model?: string; error?: string; manualReview?: number; manualInactive?: number; automatic?: boolean; waitReason?: CopilotWaitReason; total?: number; completed?: number; requests: number; cacheHits: number; remaining: number; failures: number; candidates: number; notFound: number; contextLimited: number; excluded?: number };
}
