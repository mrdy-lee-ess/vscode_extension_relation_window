import { cIdentifierNames } from './c-tokens';
import { sourceLine } from './code-investigation';
import type { Location, SymbolRecord } from './model';
import type { RelationIndex } from './relations';

export interface QuestionHit {
  id:string; name:string; kind:string; location:Location; definition:boolean;
  source:string; matches:string[]; bodyMatches:string[];
}
interface ValueLink {
  name:string; id:string; from:string; to:string; write:Location; read:Location; source:string; conditional:boolean;
}
export interface QuestionResult { links:ValueLink[]; hits:QuestionHit[]; terms:string[]; truncated:boolean }

// Search terms are hints for ranking code, never evidence of a hardware event.
const vocabulary:Record<string,string>={
  '시작':'start','기동':'start','초기화':'init','읽':'read','저장':'save','쓰':'write','기록':'write',
  '열기':'open','닫':'close','투입':'close','차단':'stop','정지':'stop','실패':'fail','지연':'delay',
  '콜백':'callback','호출':'call','타이머':'timer','타임아웃':'timeout','인터럽트':'interrupt',
  '전송':'send','보내':'send','송신':'send','수신':'receive','전압':'voltage','전류':'current','온도':'temperature',
  '모터':'motor','속도':'speed','한계':'limit','설정':'config','제어':'control','충전':'charge',
  '방전':'discharge','배터리':'battery','접촉기':'contactor','컨택터':'contactor','랙':'rack'
};
export const synonyms:Record<string,string[]>={
  nv:['nvm','nvram','flash','eeprom','nonvolatile'], config:['cfg','settings','configuration'],
  control:['ctrl'],read:['load'],save:['write','store'],send:['tx','transmit','sendto'],receive:['rx','recv','recvfrom'],address:['addr'],
  start:['init','startup','boot'], voltage:['volt'],temperature:['temp'], interrupt:['irq','isr'],irq:['interrupt','isr'],isr:['interrupt','irq'],
  callback:['cb','handler'], error:['err','fault'], fail:['error','fault','failed']
};
const stop=new Set('a an when if how which is it from for what to did why this and then on the where value do does of with my that can i in code function variable'.split(' '));
function words(name:string) {
  return name.replace(/([A-Z]+)([A-Z][a-z])/g,'$1 $2').replace(/([a-z0-9])([A-Z])/g,'$1 $2')
    .toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}
export function extract(question:string) {
  const terms=new Set<string>();
  for (const [word] of question.matchAll(/[A-Za-z_]\w*|[가-힣]+/g)) {
    const korean=Object.keys(vocabulary).find(k=>word.startsWith(k));
    if (korean) terms.add(vocabulary[korean]);
    else for (const token of words(word)) if (token.length>1 && !stop.has(token)) terms.add(token);
  }
  return [...terms].slice(0,12);
}
function matches(name:string, terms:string[]) {
  const parts=words(name);
  const initials=parts.map(s=>s[0]).join('');
  for (const word of [...parts]) if (/\d$/.test(word)) parts.push(word.replace(/\d+$/,''));
  return terms.filter(term=>parts.includes(term) || (term.length>=3 && term.length<=5 && initials.includes(term)) ||
    (Object.hasOwn(synonyms,term) && synonyms[term].some(s=>parts.includes(s))));
}

export function askCode(index:RelationIndex, question:string, symbolsOnly=false):QuestionResult {
  const text=question.trim(), terms=text.length<=512 ? extract(text) : [];
  const result:QuestionResult={terms,links:[],hits:[],truncated:false};
  if (!terms.length && /^[A-Za-z_]\w{0,127}$/.test(text)) terms.push(text.toLowerCase());
  if (!terms.length) return result;
  const candidates=new Map<string,SymbolRecord>();
  // A common prefix can fill the entire per-word budget before the first
  // compound identifier. Search snake_case and camelCase spellings separately.
  const combined=terms.length>1 ? [terms.join('_'),terms.join('')] : [];
  for (const token of new Set([...(text.match(/^[A-Za-z_]\w*$/) ?? []),...combined,...terms.flatMap(t=>[t,...Object.hasOwn(synonyms,t)?synonyms[t]:[]])])) {
    const values=index.findSymbols(token,161,undefined,true);
    if (values.length>160) result.truncated=true;
    for (const symbol of values.slice(0,160)) candidates.set(symbol.id,symbol);
  }
  if (!candidates.size && /^[A-Za-z]{3,5}$/.test(text)) {
    let scanned=0;
    for (const s of index.symbolRecords()) {
      if (++scanned>60000 || candidates.size>=160) { result.truncated=true; break; }
      if ((s.kind==='function' || s.kind==='variable') && matches(s.name,terms).length) candidates.set(s.id,s);
    }
  }
  const ranked=[...candidates.values()].flatMap(symbol=>{
    const direct=matches(symbol.name,terms), exact=symbol.name.toLowerCase()===text.toLowerCase();
    if (!exact && !direct.length) return [];
    const phrase=terms.length>1 && (' '+words(symbol.name).join(' ')+' ').includes(' '+terms.join(' ')+' ');
    return [{symbol,direct,body:new Set<string>(),score:(exact?500:0)+(phrase?6:0)+(phrase && symbol.kind==='function'?2:0)+direct.length*16+(symbol.definition?4:-20)+(symbol.storage==='local'?-3:0)}];
  });
  ranked.sort((a,b)=>b.score-a.score);
  // A dispatcher may have no descriptive name. Check only direct callers
  // of the best matching definitions, and require several terms in their body.
  const callers=new Map<string,SymbolRecord>(), named=new Set(ranked.map(row=>row.symbol.id));
  if (!symbolsOnly && terms.length>1 && ranked[0]?.score<500) {
    for (const {symbol} of ranked.filter(r=>r.symbol.definition && r.symbol.kind==='function').slice(0,12)) {
      for (const {symbol:caller} of index.relations(symbol.id,'callers','all','source',true,true)) {
        if (!caller || caller.kind!=='function' || named.has(caller.id)) continue;
        callers.set(caller.id,caller);
        if (callers.size>=24) break;
      }
      if (callers.size>=24) { result.truncated=true; break; }
    }
  }
  // An SDK function or a macro may only appear at a call site. If name
  // search finds nothing, inspect a bounded sample of local functions.
  if (!symbolsOnly && !ranked.length) {
    const functions=index.findFunctions('',161);
    if (functions.length>160) result.truncated=true;
    for (const fn of functions.slice(0,160)) callers.set(fn.id,fn);
  }
  const bodyOnly=!ranked.length;
  const parents=[...callers.values()].map(symbol=>({symbol,direct:[] as string[],body:new Set<string>(),score:0}));
  // Read a bounded number of indexed function bodies in the navigation worker.
  // cIdentifierNames skips comments and literal strings.
  let checked=0;
  for (const row of symbolsOnly ? [] : [...parents,...ranked]) {
    const {symbol:s,direct,body}=row;
    if (s.kind!=='function' || !s.definition || direct.length===terms.length) continue;
    if (++checked>160) { result.truncated=true; break; }
    const file=index.fileAt(s.location.uri,s.location.context);
    if (!file) continue;
    const end=Math.min(s.extent.end,s.extent.start+16384);
    if (end<s.extent.end) result.truncated=true;
    const rest=terms.filter(t=>!direct.includes(t));
    for (const name of cIdentifierNames(file.text.slice(s.extent.start,end)))
      for (const term of matches(name,rest)) body.add(term);
    row.score+=body.size*(direct.length>=2?9:8);
    if (!direct.length && body.size>=(bodyOnly?Math.min(2,terms.length):2)) {
      if (body.size===terms.length && body.size>=3) row.score+=body.size*6;
      ranked.push(row);
    }
  }
  ranked.sort((a,b)=>b.score-a.score || b.direct.length-a.direct.length || a.symbol.name.localeCompare(b.symbol.name) ||
    a.symbol.location.uri.localeCompare(b.symbol.location.uri) || a.symbol.location.start-b.symbol.location.start);
  // Look for shared variables between matching functions. The same field
  // can refer to different instances, so these remain candidates.
  if (!symbolsOnly && terms.length>1 && ranked[0]?.score<500) {
    const readers=new Map(ranked.filter(r=>r.symbol.kind==='function' && r.symbol.definition).map(r=>[r.symbol.id,r]));
    const promoted=new Set<string>(), visited=new Set<string>();
    outer: for (const {symbol:s,direct,body} of [...readers.values()].slice(0,12)) {
      if (!body.size) continue;
      const file=index.fileAt(s.location.uri,s.location.context);
      if (!file) continue;
      const writes=file.references.filter(ref=>ref.functionId===s.id && ref.access==='write');
      for (const ref of writes) {
        const source=sourceLine(file.text,ref.location.start);
        if (![...cIdentifierNames(source)].some(name=>matches(name,terms).length)) continue;
        const resolved=index.resolveReference(ref), v=resolved[0];
        if (resolved.length!==1 || v.kind!=='variable' || v.storage==='local' || visited.has(v.id)) continue;
        if (visited.size>=16 || result.links.length>=8) { result.truncated=true; break outer; }
        visited.add(v.id);
        const groups=index.relations(v.id,'references','read');
        for (const group of groups) {
          const reader=group.symbol && readers.get(group.symbol.id);
          const read=group.sites.find(site=>site.candidates.length===1 && site.candidates[0]===v.id && site.access==='read');
          if (!read || !reader || reader.symbol.id===s.id || !reader.direct.some(t=>!direct.includes(t))) continue;
          result.links.push({name:v.name,id:v.id,from:s.name,to:reader.symbol.name,write:ref.location,
            read:read.location,conditional:read.ambiguous || !!ref.conditions.length || !!read.conditions.length,source});
          if (!promoted.has(reader.symbol.id)) { reader.score+=14; promoted.add(reader.symbol.id); }
          break;
        }
      }
    }
    ranked.sort((a,b)=>b.score-a.score);
  }
  const seen=new Set<string>();
  for (const {symbol:s,direct,body} of ranked) {
    const key=JSON.stringify([s.location.uri,s.location.start,s.location.context]);
    if (seen.has(key)) continue;
    seen.add(key);
    if (seen.size>30) { result.truncated=true; break; }
    const file=index.fileAt(s.location.uri,s.location.context);
    if (file) result.hits.push({id:s.id,name:s.name,kind:s.kind,definition:s.definition,location:s.location,
      source:sourceLine(file.text,s.location.start),matches:direct,bodyMatches:[...body]});
  }
  return result;
}
