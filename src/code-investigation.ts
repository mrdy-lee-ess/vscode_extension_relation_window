import { locationIn, tokenizeC } from './c-tokens';
import type { FileAnalysis, Location, ReferenceRecord, SymbolRecord } from './model';
import type { Observations } from './source-observations';
import type { RelationIndex } from './relations';

export type EvidenceKind = 'definition' | 'declaration' | 'write' | 'elementWrite' | 'input' | 'read' | 'address' |
  'caller' | 'call' | 'argument' | 'registration' | 'indirect' | 'reference';
export interface Evidence {
  kind: EvidenceKind; name: string; location: Location; source: string; candidate: boolean;
  conditions: string[]; next?: string; via?: string;
}
export interface Investigation { name: string; items: Evidence[]; truncated: boolean; observations?: Observations }

export function sourceLine(text:string, start:number) {
  const end=text.indexOf('\n',start);
  return text.slice(text.lastIndexOf('\n',start-1)+1,end===-1?undefined:end).trim().slice(0,240);
}
function access(ref: ReferenceRecord, text?:string): EvidenceKind {
  // The pointer itself is read. Record the element store separately.
  if (ref.access==='read' && text && /^\s*\[/.test(text.slice(ref.location.end,ref.location.end+80))) {
    const part=text.slice(ref.location.end,ref.location.end+1024);
    let nesting=0;
    for (const {text:op} of tokenizeC(part,locationIn(part,''))) {
      if (op==='[') nesting++;
      else if (!nesting) {
        if (/^(?:=|[+\-*/%&|^]=|<<=|>>=|\+\+|--)$/.test(op)) return 'elementWrite';
        break;
      } else if (op===']') nesting--;
    }
  }
  return ref.access==='readwrite' ? 'write' : ref.access ?? 'reference';
}
// Bound the RHS of a plain assignment. An index expression, a following
// statement or a comma-separated declaration is not a source for this write.
function rhs(text:string, write:Location) {
  const part=text.slice(write.end,write.end+2048);
  let depth=0, start=0;
  for (const token of tokenizeC(part,locationIn(part,write.uri))) {
    const s=token.text;
    if (!depth) {
      if (start && [',',';',')','}'].includes(s)) return {start,end:write.end+token.location.start};
      if (!start && s==='=') { start=write.end+token.location.end; continue; }
      if (!start && s!=='[') return;
    }
    if (['(','[','{'].includes(s)) depth++;
    if ([')',']','}'].includes(s)) depth--;
  }
}

export function investigate(index: RelationIndex, id: string, directOnly = false): Investigation | undefined {
  const root=index.symbol(id);
  if (!root) return;
  const result:Investigation={name:root.name,items:[],truncated:false};
  const seen=new Set<string>();
  function add(kind:EvidenceKind,name:string,location:Location,ref?:ReferenceRecord,other?:SymbolRecord,candidate=false) {
    const key=JSON.stringify([location.uri,location.context,location.start,kind,name]);
    if (seen.has(key)) return;
    if (seen.size>=160) { result.truncated=true; return; }
    const file=index.fileAt(location.uri,location.context);
    if (!file) return;
    seen.add(key);
    const conditions=[...new Set([...root!.conditions,...ref?.conditions ?? [],...other?.conditions ?? []])];
    result.items.push({kind,name,location,source:sourceLine(file.text,location.start),conditions,
      via:ref?.argument?.callee ?? ref?.inference?.expression, next:other?.id,
      candidate:candidate || !!conditions.length || !!ref?.inference?.incomplete});
  }
  function follow(row:ReferenceRecord, kind:EvidenceKind) {
    const ref=directOnly ? index.directReference(row) : row;
    if (!ref) return;
    const symbols=index.resolveReference(ref,directOnly);
    const next=symbols.length===1 ? symbols[0] : undefined;
    add(kind,ref.name,ref.location,ref,next,!next);
  }
  function inputs(file:FileAnalysis, ref: ReferenceRecord) {
    const span=rhs(file.text,ref.location);
    if (!span) return;
    for (const arg of file.references) {
      if (arg.location.start<span.start || arg.location.start>=span.end || arg.callKind==='ai-candidate') continue;
      if (arg.kind==='call' || arg.access==='read' || arg.access==='address') follow(arg,'input');
    }
  }

  add(root.definition?'definition':'declaration',root.name,root.location);
  const fn=root.kind==='function';
  const argumentsAt=new Set<string>();
  const related=(mode:'callers'|'callees'|'references')=>index.relations(id,mode,'all','source',true,false,{directOnly});
  const groups=related(fn?'callers':'references');
  for (const group of groups) for (const site of group.sites) {
    if (site.callKind==='ai-candidate') continue;
    const file=index.fileAt(site.location.uri,site.location.context);
    const kind=fn?callKind(site,'caller'):access(site,file?.text);
    if (site.argument) argumentsAt.add(JSON.stringify([site.location.uri,site.location.start]));
    add(kind,group.name,site.location,site,group.symbol,site.ambiguous || kind==='indirect' || kind==='registration');
    if (file && (kind==='write' || kind==='elementWrite') && !result.truncated) inputs(file,site);
  }
  if (fn) {
    for (const group of related('references')) for (const site of group.sites) {
      if (site.kind==='reference' && !argumentsAt.has(JSON.stringify([site.location.uri,site.location.start])))
        add('reference',group.name,site.location,site,group.symbol,site.ambiguous);
    }
    for (const group of related('callees')) for (const site of group.sites) {
      if (site.callKind==='ai-candidate') continue;
      const kind=directOnly && group.symbol?.kind==='variable' ? 'read' : callKind(site,'call');
      add(kind,group.name,site.location,site,group.symbol,site.ambiguous || kind==='indirect' || kind==='registration' || !group.symbol);
    }
    const file=index.fileAt(root.location.uri,root.location.context);
    for (const ref of file?.references ?? []) {
      if (result.truncated) break;
      if (ref.functionId===id && ref.kind==='reference' && ref.access && !(directOnly && ref.flowKey)) follow(ref,access(ref,file?.text));
    }
  }
  result.items.sort((a,b)=>a.location.uri.localeCompare(b.location.uri) || a.location.start-b.location.start);
  return result;
}
function callKind(site:ReferenceRecord, direction:'caller'|'call'):EvidenceKind {
  if (site.callKind==='registered') return 'registration';
  if (site.argument) return 'argument';
  if (site.indirect || site.callKind==='inferred' || site.callKind==='indirect') return 'indirect';
  return site.kind==='call'?direction:'reference';
}
