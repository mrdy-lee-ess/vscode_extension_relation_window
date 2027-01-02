import type { GraphLinks, Location, SymbolRecord } from './model';
import type { RelationIndex } from './relations';

export interface FlowNode {
  name: string;
  location: Location;
  site?: Location;
  candidate?: boolean;
}
export interface ContextFlow {
  parents: FlowNode[][];
  current: FlowNode;
  children: FlowNode[];
  stop: 'end' | 'branch' | 'cycle' | 'limit';
  truncated: boolean;
}

// Only follow a unique static caller. Never choose one path across a fan-in.
export function contextFlow(index: RelationIndex, location: Location, links?: GraphLinks, directOnly = false): ContextFlow | undefined {
  const file = index.fileAt(location.uri, location.context);
  const current = file?.symbols.filter(s => s.kind === 'function' && s.definition &&
    s.extent.start <= location.start && location.start < s.extent.end);
  if (current?.length !== 1) return;
  const focus = current[0];
  const node = (s: SymbolRecord): FlowNode => ({ name:s.name, location:s.location });
  const flow: ContextFlow = { parents:[], current:node(focus), children:[], stop:'limit', truncated:false };
  function adjacent(id: string, mode: 'callers' | 'callees') {
    const items: {id: string; node: FlowNode}[] = [];
    for (const group of index.guideRelations(id,mode,'all','source',links,directOnly)) {
      const symbol = group.symbol;
      if (!symbol?.definition || symbol.kind !== 'function') continue;
      const site = group.sites.find(s => s.kind === 'call' && !s.argument && !s.indirect &&
        (!s.callKind || s.callKind === 'direct' || s.callKind === 'expanded'));
      if (!site) continue;
      if (items.length === 6) { flow.truncated = true; break; }
      items.push({id:symbol.id,node:{...node(symbol),site:site.location,candidate:site.ambiguous}});
    }
    return items;
  }
  flow.children = adjacent(focus.id,'callees').map(item => item.node);
  let id = focus.id;
  const visited = new Set([id]);
  for (let i=0; i<4; i++) {
    const parents = adjacent(id,'callers');
    if (!parents.length) { flow.stop='end'; break; }
    if (parents.length === 1 && visited.has(parents[0].id)) { flow.stop='cycle'; break; }
    flow.parents.unshift(parents.map(item => item.node));
    if (parents.length > 1) { flow.stop='branch'; break; }
    id = parents[0].id;
    visited.add(id);
  }
  return flow;
}
