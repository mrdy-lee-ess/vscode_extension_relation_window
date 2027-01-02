import type { AccessFilter, CallbackTargets, CalleeSort, GraphData, GraphLinks, Location, RelationMode, SymbolRecord } from './model';
import type { ContextRequest, InvestigationContext } from './investigation-context';
import type { Parser } from 'web-tree-sitter';
import { probe, type ProbeRequest, type ProbeResult } from './investigation-probe';
import { contextFlow } from './context-flow';
import { askCode, type QuestionResult } from './code-question';
import type { EvidenceResult } from './evidence-search';
import { investigate, type Investigation } from './code-investigation';
import type { RelationIndex } from './relations';
import type { NavigationViewVersion } from './search-store';

export type NavigationQuery = { directOnly?: boolean } & (
  | { kind: 'contextFlow'; location: Location; links?: GraphLinks }
  | { kind: 'evidence'; question: string; roots?:string[]; answers?: string[]; candidateUris?: string[] }
  | { kind: 'question'; question: string; roots?:string[]; symbolsOnly?: boolean }
  | { kind: 'investigationContext'; request: ContextRequest }
  | { kind: 'probe'; request: ProbeRequest }
  | { kind: 'investigate'; id: string }
  | { kind: 'selection'; uri: string; key: string; offset: number }
  | { kind: 'symbol'; id: string }
  | { kind: 'salgu'; id: string; mode: 'callers' | 'callees' | 'references'; filter: AccessFilter; sort: CalleeSort; links?: GraphLinks }
  | { kind: 'graph'; root: { id: string; name: string; uri: string }; mode: RelationMode; depth: number;
      expanded: Record<string, number>; filter: AccessFilter; sort: CalleeSort; includeFunctionArguments: boolean; links?: GraphLinks }
  | { kind: 'functions'; text: string; limit: number }
  | { kind: 'symbols'; text: string; limit: number; excludeUris?: string[] });

interface NavigationResults {
  contextFlow: ReturnType<typeof contextFlow>;
  evidence: EvidenceResult | undefined;
  question: QuestionResult;
  investigationContext: InvestigationContext | undefined;
  probe: ProbeResult;
  investigate: Investigation | undefined;
  selection: ReturnType<RelationIndex['selectionAt']> & { callback?: CallbackTargets; callbackText?: string };
  symbol: SymbolRecord | undefined;
  salgu: { items: { name: string; location: Location; candidate: boolean }[]; truncated: boolean };
  graph: { symbol?: SymbolRecord; graph?: GraphData };
  functions: SymbolRecord[];
  symbols: SymbolRecord[];
}

export type NavigationResult<Q extends NavigationQuery> = NavigationResults[Q['kind']];
export type NavigationReply<Q extends NavigationQuery = NavigationQuery> = { value: NavigationResult<Q> } | { stale: true };
export interface NavigationRequest { type: 'navigation'; id: number; view: NavigationViewVersion; operation: NavigationQuery }

export function sameNavigationQuery(left: NavigationQuery, right: NavigationQuery): boolean {
  const orderFields = (_key: string, value: unknown) => {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return value;
    const fields = value as Record<string, unknown>;
    return Object.fromEntries(Object.keys(fields).sort().map(key => [key, fields[key]]));
  };
  return JSON.stringify(left, orderFields) === JSON.stringify(right, orderFields);
}

export function runNavigation<Q extends NavigationQuery>(index: RelationIndex, query: Q, parser?: Parser): NavigationResult<Q>;
export function runNavigation(index: RelationIndex, query: NavigationQuery, parser?: Parser): NavigationResult<NavigationQuery> {
  switch (query.kind) {
    // Never materialize a second row index on the extension host during fallback.
    case 'investigationContext':
    case 'evidence': return undefined;
    case 'contextFlow': return contextFlow(index, query.location, query.links, query.directOnly);
    case 'question': return askCode(index, query.question, query.symbolsOnly || query.directOnly, query.roots);
    case 'probe': return probe(index, query.request, query.directOnly, parser);
    case 'investigate': return investigate(index, query.id, query.directOnly);
    case 'selection': {
      const callback = query.directOnly ? undefined : index.callbackAt(query.key, query.offset);
      const selection = index.selectionAt(query.key, query.offset, query.directOnly);
      return callback ? { callback, ...selection,
        callbackText: index.fileAt(query.uri, callback.location.context)?.text.slice(callback.location.start, callback.location.end) } : selection;
    }
    case 'symbol': return index.symbol(query.id);
    case 'functions': return index.findFunctions(query.text, query.limit);
    case 'symbols': return index.findSymbols(query.text, query.limit, query.excludeUris);
    case 'salgu': {
      // Filter before graph limits and AI substitutions. Only return the locations the guide can show.
      const groups = index.guideRelations(query.id, query.mode, query.filter, query.sort, query.links, query.directOnly);
      const items: NavigationResults['salgu']['items'] = [];
      const callSites = new Set<string>();
      for (const group of groups) for (const site of group.sites) {
        if (query.mode !== 'references') {
          if (site.kind !== 'call' || site.argument || site.callKind === 'registered') continue;
          const key = JSON.stringify([site.id, group.name]);
          if (callSites.has(key)) continue;
          callSites.add(key);
        }
        if (items.length === 60) return { items, truncated: true };
        const candidate = site.ambiguous || site.conditions.length > 0 || !!group.symbol?.conditions.length || !!site.indirect ||
          site.callKind === 'inferred' || group.callKind === 'unresolved' || group.callKind === 'indirect';
        items.push({ name: group.name, location: site.location, candidate });
      }
      return { items, truncated: false };
    }
    case 'graph': {
      const root = query.root;
      let symbol = index.symbol(root.id);
      if (symbol?.name !== root.name) {
        const matches = index.symbolsNamed(root.name).filter(item => item.location.uri === root.uri && item.definition);
        symbol = matches.length === 1 ? matches[0] : undefined;
      }
      if (!symbol) return {};
      const expanded = symbol.id === root.id ? query.expanded : {};
      return { symbol, graph: index.graph(symbol.id, query.mode, query.depth, expanded, query.filter, query.sort, query.includeFunctionArguments, query.links, query.directOnly) };
    }
  }
}
