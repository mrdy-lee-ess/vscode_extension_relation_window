import { locationKey, type FileAnalysis, type Location, type SymbolRecord } from './model';
import type { RelationIndex } from './relations';
import { extract, synonyms } from './code-question';
import { identifier, locationIn, tokenizeC } from './c-tokens';
import { inQuestionFolder, questionScope } from './question-scope';

export interface ContextRequest {
  question: string;
  roots?: string[];
  candidates: string[];
  excludedUris?: string[];
  leads: { location: Location; relationId?: string }[];
}
export interface ContextFile {
  uri: string;
  key: string;
  build: boolean;
  includes: {key: string; uncertain: boolean}[];
  symbols: {id?: string; name: string; kind: string; line: number}[];
  operations: {owner: string; kind: string; name: string; line: number}[];
}
export interface InvestigationContext {
  files: ContextFile[];
  limited: boolean;
}

// The overview is a set of search hints, never a second source index. Only
// selected files may fault in text and symbol pages, and only in the worker.
const sourceLimit = 6, headerLimit = 6, directoryLimit = 48;
const basename = (uri: string) => uri.slice(uri.lastIndexOf('/') + 1);
const inactive = (f: FileAnalysis, start: number) => f.inactive?.some(r=>r.start<=start && start<r.end);

function relevance(question: string, leads: Set<string>) {
  const terms=extract(question).map(t=>[t,...Object.hasOwn(synonyms,t) ? synonyms[t] : []]);
  return (name: string) => {
    const parts=name.replace(/([a-z0-9])([A-Z])/g,'$1 $2').toLowerCase().split(/[^a-z0-9]+/);
    return (leads.has(name) ? 12 : 0) + terms.filter(group=>group.some(t=>parts.includes(t))).length*3;
  };
}

// The paged index records enum type extents, but enumerators have no
// independent symbol handles. Read only literal members of those extents.
function enumHints(file:FileAnalysis,text:string,s:SymbolRecord) {
  const {start,end,line}=s.extent;
  const rows:ContextFile['symbols']=[];
  if (!s.definition || !/^enum\b/.test(text.slice(start,start+8)) || end-start>16384) return rows;
  const part=text.slice(start,end);
  let depth=0, member=false;
  for (const t of tokenizeC(part,locationIn(part,file.uri),true)) {
    if (t.directive || inactive(file,start+t.location.start)) continue;
    if (member && depth===1 && identifier.test(t.text))
      rows.push({name:t.text,kind:'enum',line:line+t.location.line});
    if (['{','(','['].includes(t.text)) depth++;
    if (['}',')',']'].includes(t.text)) depth--;
    member=depth===1 && (t.text==='{' || t.text===',');
  }
  return rows;
}

function describe(index:RelationIndex,file:FileAnalysis,row:ContextFile,leads:ContextRequest['leads'],score:(s:string)=>number) {
  const text=file.text;
  const visible=(loc:Location,name:string)=>loc.uri===row.uri && locationKey(loc)===row.key &&
    name.length<=96 && identifier.test(name) && !inactive(file,loc.start) && text.slice(loc.start,loc.end)===name;
  const choices: {rank:number; entry:ContextFile['symbols'][number]}[]=[];
  let limited=false, types=0, examined=0;
  for(const s of index.navigationPrefix(file,'symbols',2049)) {
    if (++examined>2048) {limited=true;break;}
    if (s.storage==='local' || s.memberOf) continue;
    if (s.kind==='type' && types++<48) {
      for(const entry of enumHints(file,text,s)) {
        const rank=score(entry.name);
        if (rank && entry.name.length<=96) choices.push({rank,entry});
      }
    }
    if (!visible(s.location,s.name)) continue;
    const focus=leads.some(l=>l.relationId===s.id || (s.kind==='function' && s.definition &&
      l.location.start>=s.extent.start && l.location.start<s.extent.end));
    const rank=score(s.name)+(focus?100:s.kind==='function'?2:0);
    choices.push({rank,entry:{id:s.id,name:s.name,kind:s.definition?s.kind:'declaration',line:s.location.line}});
  }
  choices.sort((a,b)=>b.rank-a.rank);
  const definitions=new Set(choices.filter(c=>c.entry.kind==='function').map(c=>c.entry.name));
  row.symbols=choices.filter(c=>c.entry.kind!=='declaration' || !definitions.has(c.entry.name))
    .slice(0,4).map(choice=>choice.entry);
  limited ||= choices.length>row.symbols.length;
  const owners=new Set(row.symbols.filter(s=>s.kind==='function').map(s=>s.id));
  if (!owners.size) return limited;
  const operations: {rank:number; entry:ContextFile['operations'][number]}[]=[];
  examined=0;
  const registrations=new Set(index.navigationPrefix(file,'callbackRegistrations',512)
    .filter(r=>r.callKind==='registered').map(r=>r.location.start+'#'+r.name));
  for(const r of index.navigationPrefix(file,'references',6001)) {
    if (++examined>6000) {limited=true;break;}
    if (!r.functionId || !owners.has(r.functionId) || r.expansion || r.callKind==='expanded' ||
        r.callKind==='ai-candidate' || r.callKind==='user-confirmed' || r.kind==='declaration' ||
        !r.access || r.callKind==='inferred') continue;
    let name=r.name;
    if (r.indirect && !identifier.test(name)) {
      // The analyzer retains the expression extent for a pointer/member call.
      // Share only the final literal identifier, never the inferred callee.
      const {start,end,uri}=r.location;
      if (end-start>256 || uri!==row.uri || locationKey(r.location)!==row.key || inactive(file,start)) continue;
      const expr=text.slice(start,end);
      const token=tokenizeC(expr,locationIn(expr,uri)).reverse().find(t=>t.text!==')');
      if (!token || !identifier.test(token.text) || inactive(file,start+token.location.start)) continue;
      name=token.text;
    } else if (!visible(r.location,name)) continue;
    // A written assignment is only a registration after the callback pass
    // classifies it. At an indirect call, keep the literal slot, not an inferred target.
    const slot=r.kind==='reference' && r.flowKey && /^\s*\(/.test(text.slice(r.location.end,r.location.end+128));
    const kind=registrations.has(r.location.start+'#'+r.name) ? 'registration' :
      slot || r.indirect || r.callKind==='indirect' ? 'indirect' :
      r.kind==='call' ? 'call' : r.access;
    const line=r.location.line;
    const rank=score(name)+(['call','indirect','registration'].includes(kind)?6:kind==='write'?2:0)+
      (leads.some(l=>l.location.line===line)?16:0);
    operations.push({rank,entry:{kind,line,owner:r.functionId,name}});
  }
  operations.sort((a,b)=>b.rank-a.rank);
  const seen=new Set<string>();
  for (const {entry} of operations) {
    const key=entry.owner+'#'+entry.kind+'#'+entry.name+(entry.kind==='indirect'?'#'+entry.line:'');
    if (seen.has(key)) continue;
    seen.add(key);
    row.operations.push(entry);
    if (row.operations.length===3) break;
  }
  return limited || operations.length>row.operations.length;
}

export function buildInvestigationContext(index:RelationIndex, request:ContextRequest):InvestigationContext {
  const scope=questionScope(request.question.trim());
  const result:InvestigationContext={files:[],limited:false};
  if(scope.invalid || !scope.text || request.question.length>512) return result;
  const inFolder=inQuestionFolder(scope.folder,request.roots);
  const excluded=new Set(request.excludedUris);
  const matches=(uri:string)=>!excluded.has(uri) && inFolder(uri);
  const get=(key:string)=>{
    const f=index.files.get(key);
    return f && matches(f.uri) && /\.[ch]$/i.test(f.uri) ? f : undefined;
  };
  const leads=request.leads.slice(0,3);
  const words=new Set<string>();
  const seeds=new Map<string,FileAnalysis>();
  for(const {location} of leads) {
    const key=locationKey(location), file=get(key);
    if (!file || file.uri!==location.uri || inactive(file,location.start)) continue;
    seeds.set(key,file);
    const begin=location.start-location.column;
    const line=file.text.slice(begin,begin+240).split('\n')[0];
    for(const name of line.match(/[A-Za-z_]\w*/g) ?? []) if (name.length>=3) words.add(name);
  }
  const score=relevance(scope.text,words);
  for(const key of request.candidates.slice(0,30)) {
    const file=get(key);
    if (!file) continue;
    if (seeds.size>=sourceLimit) {result.limited=true;break;}
    seeds.set(key,file);
  }
  const headers=new Map<string,{file:FileAnalysis;rank:number}>();
  const edges=new Map<string,ContextFile['includes']>();
  for(const [key,file] of seeds) {
    const children=new Map<string,boolean>();
    const sites=new Map(file.includeSites?.map(s=>[s.start,s]));
    for(const link of index.directIncludes(key)) {
      const child=get(link.key);
      if(!child || link.key===key || inactive(file,link.start)) continue;
      const site=sites.get(link.start);
      children.set(link.key,!!link.conditional || !!site?.conditional || !!children.get(link.key));
      if (seeds.has(link.key)) continue;
      if (!headers.has(link.key)) headers.set(link.key,{file:child,rank:score(basename(child.uri))+(site?.system?0:1)});
    }
    for(const child of children.keys()) {
      const item=headers.get(child);
      if(item) item.rank+=1+(leads.some(l=>locationKey(l.location)===key)?2:0);
    }
    edges.set(key,[...children].map(([key,uncertain])=>({key,uncertain})));
  }
  const sorted=[...headers].sort((a,b)=>b[1].rank-a[1].rank);
  result.limited ||= sorted.length>headerLimit;
  for(const [key,{file}] of sorted.slice(0,headerLimit)) seeds.set(key,file);
  function entry(key:string,file:FileAnalysis):ContextFile {
    return {uri:file.uri,key,build:!!file.context,symbols:[],operations:[],
      includes:edges.get(key)?.filter(i=>seeds.has(i.key)) ?? []};
  }
  for (const [key,file] of seeds) {
    const row=entry(key,file);
    if (describe(index,file,row,leads.filter(l=>locationKey(l.location)===key),score)) result.limited=true;
    result.files.push(row);
  }
  // When a translation or vocabulary is missing, let the provider discover
  // modules without loading additional source pages. Sample numbered variants once.
  // A plausible first lead can still point at the wrong subsystem. Include
  // alternatives if the project fits, except for literal identifier lookups.
  if (!leads.length || !identifier.test(scope.text)) {
    const seen=new Set(result.files.map(f=>f.uri));
    const modules=new Map<string,ContextFile>();
    for(const [key,file] of index.files) {
      if (!/\.c$/i.test(file.uri) || seen.has(file.uri) || !matches(file.uri)) continue;
      const family=file.uri.replace(/\d+(?=\.c$)/i,'#');
      if (!modules.has(family)) modules.set(family,entry(key,file));
      else result.limited=true;
      if (leads.length && modules.size+seeds.size>directoryLimit) {
        result.limited=true;
        return result;
      }
    }
    const files=[...modules.values()].sort((a,b)=>score(basename(b.uri))-score(basename(a.uri)));
    result.limited ||= files.length+result.files.length>directoryLimit;
    for (const row of files.slice(0,directoryLimit-result.files.length)) {
      const file=index.files.get(row.key)!;
      // A source page is a lazy getter. Small, already resident modules can
      // provide a real function handle for a follow-up without disk I/O for text.
      const text=Object.getOwnPropertyDescriptor(file,'text')?.value;
      if (typeof text==='string' && text.length<=4096) {
        const functions=index.navigationPrefix(file,'symbols',24).filter(s=>s.kind==='function' && s.definition &&
          s.location.uri===row.uri && locationKey(s.location)===row.key && !inactive(file,s.location.start) &&
          s.name.length<=96 && identifier.test(s.name) && text.slice(s.location.start,s.location.end)===s.name);
        if (functions.length>3) result.limited=true;
        for (const fn of functions.slice(0,3)) row.symbols.push({id:fn.id,name:fn.name,kind:fn.kind,line:fn.location.line});
      }
      result.files.push(row);
    }
  }
  return result;
}
