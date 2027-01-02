// Offline evaluation of the actual initial provider payload. Never make a
// model request. A file hint is not an answer, even if it names the right file.
import assert from 'node:assert/strict';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {createAnalyzer} from '../src/analyzer';
import {createEvidenceSearch} from '../src/evidence-search';
import {runInvestigation} from '../src/investigation-agent';
import {buildInvestigationContext} from '../src/investigation-context';
import {locationKey} from '../src/model';
import {runNavigation} from '../src/navigation-query';
import {RelationIndex} from '../src/relations';
import {observationParser} from '../src/source-observations';
import {fixture,distractors} from './question-evaluation';

async function main() {
  const wasm:[string,string]=['node_modules/web-tree-sitter/web-tree-sitter.wasm','node_modules/tree-sitter-c/tree-sitter-c.wasm'];
  const analyzer=await createAnalyzer(...wasm), parser=await observationParser(...wasm);
  try {
    for (const split of ['development','holdout','independent'] as const) {
      const {dir,files,questions}=fixture(split);
      const sources=new Map([...files,...distractors(split)]);
      const uri=(file:string)=>pathToFileURL(path.join(dir,file)).href;
      const roots=[uri('')];
      const index=new RelationIndex();
      const parsed=[...sources.keys()].sort().map(file=>analyzer.analyze(uri(file),sources.get(file)!));
      for(const file of analyzer.derive(parsed)) index.update(file);
      assert.equal(index.files.size,272);
      const search=createEvidenceSearch(index,parser);
      let first=0,top3=0,leadFile=0,overviewFile=0,withOwner=0,negativeLeads=0,maxBytes=0;
      const times:number[]=[];
      for(const q of questions){
        const {question}=q;
        const {hits}=runNavigation(index,{kind:'question',question,roots});
        const candidates=[...new Set(hits.map(hit=>locationKey(hit.location)))];
        const leads=search(question,undefined,candidates,roots).items.slice(0,3);
        const start=performance.now();
        const context=buildInvestigationContext(index,{question,roots,candidates,leads});
        let payload='';
        await runInvestigation({question,roots,context,leads,signal:new AbortController().signal,
          allowed:u=>u.startsWith(roots[0]+'/'),current:()=>true,
          lookup:async()=>assert.fail(),locate:async()=>assert.fail(),
          complete:async prompt=>{payload=prompt;return '{"claims":[],"gap":"missing"}';}});
        times.push(performance.now()-start);
        assert.ok(payload && !payload.includes('file:///'),q.id);
        maxBytes=Math.max(maxBytes,Buffer.byteLength(payload));
        const data=JSON.parse(payload.split('\n').at(-1)!);
        if(!q.expected){
          if(leads.length) negativeLeads++;
          continue;
        }
        const match=leads.findIndex(item=>item.location.uri===uri(q.file) && q.file+':'+(item.location.line+1)===q.expected);
        if(match===0) first++;
        if(match>=0) top3++;
        const existing=leads.some(item=>item.location.uri===uri(q.file));
        if(existing) leadFile++;
        const shown=data.project?.files.find((f:{module:string;file:string})=>f.module+'/'+f.file===q.file);
        if(existing||shown) overviewFile++;
        const line=Number(q.expected.split(':').at(-1))-1;
        const owner=index.files.get(uri(q.file))!.symbols.find(s=>s.kind==='function' && s.definition &&
          s.extent.line<=line && s.extent.endLine>=line);
        if(owner && shown?.symbols?.some((s:{symbol?:string;name:string;line:number})=>
          s.symbol && s.name===owner.name && s.line===owner.location.line+1)) withOwner++;
      }
      times.sort((a,b)=>a-b);
      console.log({split,positives:80,first,top3,leadFile,overviewFile,withOwner,negatives:20,negativeLeads,
        maxBytes,medianMs:+times[50].toFixed(1),p95Ms:+times[94].toFixed(1)});
      index.dispose();
    }
  } finally {parser.delete();}
}
void main().catch(e=>{console.error(e); process.exitCode=1;});
