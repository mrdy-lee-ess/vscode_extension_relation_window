import * as vscode from 'vscode';
import type { Location, SymbolRecord } from './model';
import type { NavigationQuery, NavigationResult } from './navigation-query';

type Query = { projectUri: string; limit?: number } & (
  { kind: 'symbols'; text: string } |
  { kind: 'relations'; symbolId: string; revision: string; mode: 'callers' | 'callees' | 'references' });
type Navigate = <Q extends NavigationQuery>(query: Q) => Promise<{ value: NavigationResult<Q> } | undefined>;
export const unavailable = (reason: string) => ({ status: 'unavailable' as const, reason });

export function inProject(uri: string) {
  const roots = vscode.workspace.workspaceFolders;
  return vscode.workspace.isTrusted !== false && roots?.length === 1 && roots[0].uri.toString() === uri;
}

export function parseQuery(input: unknown): Query | undefined {
  if (!input || typeof input !== 'object') return;
  const q = input as Query;
  if (typeof q.projectUri !== 'string' || !q.projectUri ||
    (q.limit !== undefined && (!Number.isSafeInteger(q.limit) || q.limit < 1 || q.limit > 50))) return;
  if (q.kind === 'symbols' && typeof q.text === 'string' && q.text.trim() && q.text.length <= 256)
    return { kind: q.kind, projectUri: q.projectUri, text: q.text.trim(), limit: q.limit };
  if (q.kind === 'relations' && typeof q.symbolId === 'string' && q.symbolId && q.symbolId.length <= 4096 &&
      typeof q.revision === 'string' && ['callers','callees','references'].includes(q.mode))
    return { kind: q.kind, projectUri: q.projectUri, symbolId: q.symbolId, revision: q.revision, mode: q.mode, limit: q.limit };
}

export async function readIndex(q: Query, revision: string, navigate: Navigate, partial: boolean, allowed:(uri:string)=>boolean, excludeUris?:string[]) {
  const limit = q.limit ?? 20;
  const location = (loc: Location) => {
    if (!loc.uri.startsWith(q.projectUri.replace(/\/$/, '') + '/')) throw new Error('Outside query project');
    const path = vscode.workspace.asRelativePath(vscode.Uri.parse(loc.uri), false).replaceAll('\\','/');
    if (path.startsWith('/') || path.split('/').includes('..')) throw new Error('Outside query project');
    return { path, line: loc.line + 1, column: loc.column + 1, context: loc.context };
  };
  const symbol = (s: SymbolRecord) => ({ id: s.id, name: s.name, kind: s.kind, definition: s.definition,
    storage: s.storage, conditions: [...s.conditions], ...location(s.location) });
  const common = { status: 'ok' as const, projectUri: q.projectUri, revision, partial };
  if (q.kind === 'symbols') {
    const reply = await navigate({ kind: 'symbols', text: q.text, limit: limit + 1, excludeUris });
    if (!reply) return unavailable('stale');
    const visible = reply.value.filter(s=>allowed(s.location.uri));
    return { ...common, items: visible.slice(0, limit).map(symbol), truncated: reply.value.length > limit };
  }
  if (q.revision !== revision) return unavailable('stale');
  const found = await navigate({ kind: 'symbol', id: q.symbolId });
  if (!found?.value) return unavailable(found ? 'unknown-symbol' : 'stale');
  const root = found.value;
  if (!allowed(root.location.uri)) return unavailable('unknown-symbol');
  if (root.kind !== 'function' && q.mode !== 'references') return unavailable('invalid-query');
  const graph = (await navigate({ kind: 'graph', root: { id: root.id, name: root.name, uri: root.location.uri },
    mode: q.mode, depth: 1, expanded: {}, filter: 'all', sort: 'source', includeFunctionArguments: false }))?.value.graph;
  if (!graph) return unavailable('stale');
  const items = [];
  for (const node of graph.root.children) for (const site of node.sites) {
    if (!allowed(site.location.uri) || (node.location && !allowed(node.location.uri))) continue;
    if (items.length === limit) return { ...common, root: symbol(root), items, truncated: true };
    items.push({ name: node.name, kind: site.kind, ...location(site.location), access: site.access,
      conditions: [...new Set([...node.conditions, ...site.conditions])], ambiguous: site.ambiguous || node.ambiguous,
      callKind: site.callKind ?? node.callKind, indirect: Boolean(site.indirect),
      inference: site.inference && { incomplete: site.inference.incomplete, reasons: [...site.inference.reasons] },
      analysis: site.analysis && { status: site.analysis.status, reasons: [...site.analysis.reasons] } });
  }
  return { ...common, root: symbol(root), items, truncated: graph.truncated };
}
