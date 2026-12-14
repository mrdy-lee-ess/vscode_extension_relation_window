import type { AccessFilter, CallbackTargets, CalleeSort, GraphData, RelationMode, SymbolRecord } from './model';
import type { RelationIndex } from './relations';
import type { NavigationViewVersion } from './search-store';

export type NavigationQuery =
  | { kind: 'selection'; uri: string; key: string; offset: number }
  | { kind: 'symbol'; id: string }
  | { kind: 'graph'; root: { id: string; name: string; uri: string }; mode: RelationMode; depth: number;
      expanded: Record<string, number>; filter: AccessFilter; sort: CalleeSort; includeFunctionArguments: boolean }
  | { kind: 'functions'; text: string; limit: number }
  | { kind: 'symbols'; text: string; limit: number; excludeUris?: string[] };

interface NavigationResults {
  selection: { candidates: SymbolRecord[]; structTag?: string; callback?: CallbackTargets; callbackText?: string };
  symbol: SymbolRecord | undefined;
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

export function runNavigation<Q extends NavigationQuery>(index: RelationIndex, query: Q): NavigationResult<Q>;
export function runNavigation(index: RelationIndex, query: NavigationQuery): NavigationResult<NavigationQuery> {
  switch (query.kind) {
    case 'selection': {
      const callback = index.callbackAt(query.key, query.offset);
      const selection = index.selectionAt(query.key, query.offset);
      return callback ? { callback, ...selection,
        callbackText: index.fileAt(query.uri, callback.location.context)?.text.slice(callback.location.start, callback.location.end) } : selection;
    }
    case 'symbol': return index.symbol(query.id);
    case 'functions': return index.findFunctions(query.text, query.limit);
    case 'symbols': return index.findSymbols(query.text, query.limit, query.excludeUris);
    case 'graph': {
      const root = query.root;
      let symbol = index.symbol(root.id);
      if (symbol?.name !== root.name) {
        const matches = index.symbolsNamed(root.name).filter(item => item.location.uri === root.uri && item.definition);
        symbol = matches.length === 1 ? matches[0] : undefined;
      }
      if (!symbol) return {};
      const expanded = symbol.id === root.id ? query.expanded : {};
      return { symbol, graph: index.graph(symbol.id, query.mode, query.depth, expanded, query.filter, query.sort, query.includeFunctionArguments) };
    }
  }
}
