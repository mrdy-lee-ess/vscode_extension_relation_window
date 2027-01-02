import { CallbackDiagnostic, AccessFilter, CallbackTargets, CalleeSort, CType, GraphData, GraphNode, Location, RelationMode, SymbolRecord } from './model';
import { SyntaxToken } from './syntax';
import type { BuildStatus, Diagnostics } from './diagnostics';
import type { SlotSummary } from './relation-slots';
import type { LinkMapStatus } from './link-map';
import type { NoticeCounts, NoticeLimit } from './analysis-notices';

export function isCallSite(site: GraphNode['sites'][number]) {
  return site.kind === 'call' && !site.argument && !site.access;
}
export function canPreviewSite(node: GraphNode, site: GraphNode['sites'][number]) {
  return isCallSite(site) || (node.kind === 'function' && !site.access);
}
export function nodePreviewId(node: GraphNode, destination: 'context' | 'editor' = 'context'): string | undefined {
  if (node.kind === 'function' && node.definitionCandidates?.length) return node.sites[0]?.id;
  if (destination === 'context' && node.callKind && node.kind === 'function' && node.definition && node.symbolId &&
      node.sites.some(isCallSite)) return node.symbolId;
  if (['ai-candidate','user-confirmed'].includes(node.callKind??'') && node.symbolId) return node.symbolId;
  return node.callKind || node.direction || node.sites.some(site => site.argument || site.callKind === 'registered') || node.sites[0]?.access
    ? node.sites[0]?.id : node.symbolId ?? node.sites[0]?.id;
}
export function canExpandNode(node: GraphNode): boolean {
  return !!node.symbolId && !node.cycle && (!node.callKind || ['direct', 'expanded', 'inferred', 'ai-candidate', 'user-confirmed'].includes(node.callKind));
}
export interface Preview { revision?: number; location: Location; text: string; tokens: SyntaxToken[][]; firstLine: number; path: string; label: string; gitId?: number }
export interface JourneyStep { key: string; name: string; id: string; location: Location }
export type SymbolSearchResult = Pick<SymbolRecord, 'id' | 'name' | 'kind' | 'definition'> & { path: string; line: number };
export type SalguItem = { name: string; path: string; line: number; candidate: boolean };
export type ContextLayout = 'combined' | 'combined-full-width' | 'combined-keep-left-sidebar' | 'combined-center' | 'combined-keep-right-sidebar' | 'separate';
export interface EvidenceLink {
  key: number; symbol?: string; location: Location; role: string; file: string;
}
export interface ViewState {
  evidence?: EvidenceLink[];
  slots: SlotSummary[]; canGoBack: boolean; selectedNodeKey?: string;
  journey?: JourneyStep[]; journeyIndex?: number; sourceRevision?: number;
  graph?: GraphData; context?: Preview; candidates: SymbolRecord[];
  unresolvedType?: Pick<CType, 'name' | 'tag'>;
  callback?: CallbackTargets;
  callbackDiagnostics?: CallbackDiagnostic[];
  buildStatus?: BuildStatus & { selected?: boolean };
  linkMaps?: LinkMapStatus;
  buildMatch?: string;
  status: string; fileCount: number; issues: string[]; issueCount?: number; inputNotices?: number;
  noticeCounts?: NoticeCounts;
  noticeLimits?: NoticeLimit[];
  mode: RelationMode; accessFilter: AccessFilter; depth: number; locked: boolean; skipInactive: boolean;
  calleeSort: CalleeSort; contextLayout: ContextLayout;
  callGraphDirection: 'callers-left' | 'callees-left';
  includeFunctionArguments: boolean; analyzeCallbacks: boolean;
  diagnostics?: Diagnostics;
}
