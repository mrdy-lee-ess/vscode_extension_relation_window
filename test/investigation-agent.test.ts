import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ProbeFact, ProbeRequest, ProbeResult } from '../src/investigation-probe';
import { runInvestigation, maxInvestigationTurns, type InvestigationSession } from '../src/investigation-agent';

const symbol='file:///home/privateuser/app/unit/act.c#80';
const fact:ProbeFact={kind:'definition',name:'handle_alarm',symbolId:symbol,scope:'handle_alarm',
  location:{uri:'file:///home/privateuser/app/unit/act.c',line:7,column:0,start:80,end:92,endLine:7,endColumn:12},
  source:'void handle_alarm(void) {',conditions:[],candidate:false};
const caller={...fact,kind:'caller',scope:'tick',relatedId:'private-path-id',source:'handle_alarm();',
  location:{...fact.location,line:20,endLine:20}};
const lookup={lookups:[{op:'search',text:'handle_alarm'}]};
const callers={lookups:[{op:'callers',symbol:'S1'}]};
const answer={claims:[{id:'E2',kind:'caller'}],gap:'none',explanation:'tick 호출부입니다.'};
function fixture(replies:unknown[], results:ProbeResult[]=[
    {facts:[fact],truncated:false},{facts:[caller],truncated:false}
  ]) {
  const requests:ProbeRequest[]=[],prompts:string[]=[];
  const ctl=new AbortController();
  const session:InvestigationSession={
    question:'handle_alarm 어디서 호출해?', current:()=>true, signal:ctl.signal, allowed:()=>true,
    lookup:async request=>{ requests.push(request);return results.shift(); },
    complete:async prompt=>{prompts.push(prompt); const reply=replies.shift();return typeof reply==='string'?reply:JSON.stringify(reply); }
  };
  return {session,prompts,requests,ctl};
}
test('the planner follows opaque IDs beyond an empty initial search and only cites supplied facts',async()=>{
  const f=fixture([lookup,callers,answer]);
  const result=await runInvestigation(f.session);
  assert.equal(result.state,'Verified');
  assert.equal(result.requests,3);
  assert.deepEqual(f.requests,[{op:'search',text:'handle_alarm'},{op:'callers',id:symbol}]);
  assert.equal(result.items[0].location.line,20);
  assert.match(result.summary,/tick/);
  assert.ok(!f.prompts.join(' ').includes('privateuser') && !f.prompts.join(' ').includes('private-path-id'));
  assert.ok(!f.prompts[0].includes(fact.source));
  assert.ok(f.prompts[1].includes(fact.source));
  assert.ok(f.prompts[2].includes(caller.source));
});
test('arbitrary files, missing handles, forged citations and wrong operation kinds fail closed',async()=>{
  for(const replies of [
    [{lookups:[{op:'search',text:'../../etc/file'}]}],
    [{lookups:[{op:'writes',symbol:symbol}]}],
    [{lookups:[{op:'execute',text:'test'}]}],
    ['malformed'], [answer], [lookup,answer],
    [lookup,{claims:[{id:'E1',kind:'caller'}],gap:'none'}]
  ]) {
    const f=fixture(replies);
    const result=await runInvestigation(f.session);
    assert.equal(result.state,'Unknown');
    assert.deepEqual(result.items,[]);
    assert.ok(f.requests.length<=1);
  }
});
test('only static facts are labelled verified, not a model paraphrase or an incomplete path',async()=>{
  for(const [change,state] of [[{candidate:true},'Partial'],[{conditions:['#if ENABLE']},'Conditional'],[{},'Verified']] as const){
    const f=fixture([lookup,callers,{...answer,explanation:'Unproven runtime assertion'}],
      [{facts:[fact],truncated:false},{facts:[{...caller,...change,conditions:[...('conditions' in change?change.conditions:[])]}],truncated:false}]);
    const result=await runInvestigation(f.session);
    assert.equal(result.state,state);
    assert.ok(!result.summary.includes('Unproven'));
  }
  const f=fixture([lookup,callers,{...answer,gap:'runtime'}]);
  assert.equal((await runInvestigation(f.session)).state,'Partial');
});
test('limited or disconnected evidence cannot verify an end-to-end result',async()=>{
  const claims=[{id:'E1',kind:'call'},{id:'E2',kind:'call'}];
  const a={...caller,kind:'call'},b={...a,symbolId:'unrelated',relatedId:'third',location:fact.location};
  for (const [next,truncated,expected] of [[b,false,'Partial'],[{...b,symbolId:a.relatedId},true,'Partial'],
    [{...b,symbolId:a.relatedId},false,'Verified']] as const) {
    const f=fixture([lookup,{claims,gap:'none'}],[{facts:[a,next],truncated}]);
    assert.equal((await runInvestigation(f.session)).state,expected);
  }
});
test('a source outside the approved scope or a sensitive line is never sent',async()=>{
  for(const row of [fact,{...fact,source:'password = "abcd";'}, {...fact,source:'run("/home/test/file");'}]) {
    const f=fixture([lookup,answer],[{facts:[row],truncated:false}]);
    f.session.allowed=()=>row!==fact;
    const result=await runInvestigation(f.session);
    assert.equal(result.state,'Unknown');
    assert.equal(f.prompts.length,1);
  }
  const f=fixture([lookup,answer]);
  f.session.folder='/other/project/';
  await runInvestigation(f.session);
  assert.equal(f.prompts.length,1);
  assert.equal(f.requests[0].folder,'/other/project/');
});
test('scope is rechecked before sending previous rows and after awaiting a provider',async()=>{
  const f=fixture([lookup,callers,answer]);
  f.session.allowed=uri=>f.requests.length<2 || uri.endsWith('other.c');
  assert.equal((await runInvestigation(f.session)).state,'Unknown');
  assert.equal(f.prompts.length,2);
  const other=fixture([lookup]);
  other.session.complete=async()=>{other.ctl.abort(); return JSON.stringify(lookup);};
  await assert.rejects(runInvestigation(other.session));
  assert.equal(other.requests.length,0);
});
test('tool cycles and request budget stop model usage',async()=>{
  const f=fixture([lookup,lookup,lookup]);
  const result=await runInvestigation(f.session);
  assert.equal(f.requests.length,1);
  assert.equal(f.prompts.length,2);
  assert.notEqual(result.state,'Verified');
  const g=fixture(Array.from({length:12},(_,i)=>({lookups:[{op:'search',text:'candidate_'+i}]})),
    Array.from({length:12},(_,i)=>({facts:[{...fact,name:'candidate_'+i,location:{...fact.location,start:i}}],truncated:false})));
  assert.notEqual((await runInvestigation(g.session)).state,'Verified');
  assert.equal(g.prompts.length,maxInvestigationTurns);
  assert.equal(g.requests.length,maxInvestigationTurns-1);
});

test('existence alone cannot verify the wrong subject or a different operation',async()=>{
  for(const question of ['unrelated_handler 어디서 호출해?', 'handle_alarm 정의', '어떤 조건에서 멈춰?', '진단 시작하는 코드 찾아줄래?']){
    const f=fixture([lookup,callers,answer]);
    f.session.question=question;
    const r=await runInvestigation(f.session);
    assert.ok(['Unknown','Partial'].includes(r.state),question);
  }
  const f=fixture([lookup,{claims:[{id:'E1',kind:'definition'}],gap:'none'}]);
  assert.notEqual((await runInvestigation(f.session)).state,'Verified');
});
test('a skipped, oversized record never authorizes a symbol lookup',async()=>{
  const f=fixture([lookup,callers,answer],[{facts:[{...fact,conditions:['x'.repeat(2000)]}],truncated:false}]);
  const r=await runInvestigation(f.session);
  assert.equal(r.state,'Unknown');
  assert.equal(f.requests.length,1);
});
test('the source supplying metadata about a related symbol also needs consent',async()=>{
  const f=fixture([lookup,callers,answer],[{facts:[fact],truncated:false},
    {facts:[{...caller,origins:['file:///excluded/outside.h'],conditions:['#if HIDE']}],truncated:false}]);
  f.session.allowed=uri=>uri.endsWith('.c');
  assert.equal((await runInvestigation(f.session)).state,'Unknown');
  assert.equal(f.prompts.length,2);
});

test('scripted investigation follows actual caller and body handles across indexed translation units',async()=>{
  const {createAnalyzer}=await import('../src/analyzer');
  const {observationParser}=await import('../src/source-observations');
  const {RelationIndex}=await import('../src/relations');
  const {runNavigation}=await import('../src/navigation-query');
  const runtime='node_modules/web-tree-sitter/web-tree-sitter.wasm', grammar='node_modules/tree-sitter-c/tree-sitter-c.wasm';
  const analyzer=await createAnalyzer(runtime,grammar), parser=await observationParser(runtime,grammar);
  const index=new RelationIndex();
  try {
    const files=[analyzer.analyze('file:///src/logic.c','void handle_alarm(void) { }'),
      analyzer.analyze('file:///src/events.c','void handle_alarm(void);\nvoid tick(int high) {\n if (high) handle_alarm();\n}')];
    for (const file of analyzer.derive(files)) index.update(file);
    const f=fixture([]);
    f.session.lookup=async request=>runNavigation(index,{kind:'probe',request},parser);
    f.session.complete=async (prompt,signal,turn)=>{
      const {facts}=JSON.parse(prompt.split('\n').at(-1)!);
      if (turn===0) return JSON.stringify(lookup);
      const target=facts.find((x:any)=>x.kind==='definition');
      if (turn===1) return JSON.stringify({lookups:[{op:'callers',symbol:target.symbol}]});
      const hit=facts.find((x:any)=>x.kind==='caller');
      if (turn===2) return JSON.stringify({lookups:[{op:'body',symbol:hit.related}]});
      assert.ok(facts.some((x:any)=>x.scope==='tick' && x.kind==='branch'));
      return JSON.stringify({...answer,claims:[{id:hit.id,kind:hit.kind}]});
    };
    const r=await runInvestigation(f.session);
    assert.equal(r.state,'Conditional',r.summary);
    assert.equal(r.items[0].location.uri,'file:///src/events.c');
    assert.equal(r.items[0].location.line,2);
  } finally { parser.delete(); index.dispose(); }
});

test('plain identifiers, reversed edges and explanations of a cause cannot verify a cited caller',async()=>{
  for (const q of ['Does reset call handle_alarm?', 'Which function does handle_alarm call?',
    'handle_alarm 호출이 실패하는 원인?', 'Does tick never call handle_alarm?']) {
    const f=fixture([lookup,callers,answer]);
    f.session.question=q;
    assert.equal((await runInvestigation(f.session)).state,'Partial',q);
  }
});
test('a workspace folder prefix must match the whole relative path from its start',async()=>{
  const f=fixture([lookup,callers,answer]);
  f.session.folder='/unit/';
  f.session.roots=['file:///home/privateuser'];
  const r=await runInvestigation(f.session);
  assert.equal(r.state,'Unknown');
  assert.equal(f.prompts.length,1);
});

test('a search with no matches cannot be repeated by changing only case',async()=>{
  const f=fixture([lookup,{lookups:[{op:'search',text:'HANDLE_ALARM'}]},answer],[{facts:[],truncated:false}]);
  assert.equal((await runInvestigation(f.session)).state,'Unknown');
  assert.equal(f.requests.length,1);
  assert.equal(f.prompts.length,2);
});
test('valid empty conclusions preserve the gap and report a local cut-off',async()=>{
  for (const [gap,reason] of [['ambiguous','여러 해석'],['missing','근거 부족'],['runtime','실행 상태'],['limited','범위 제한']]) {
    const f=fixture([lookup,{claims:[],gap}],[{facts:[],truncated:false}]);
    const result=await runInvestigation(f.session);
    assert.equal(result.state,'Unknown');
    assert.ok(result.summary.includes(reason));
  }
  const f=fixture([lookup,{claims:[],gap:'missing'}],[{facts:[],truncated:true}]);
  assert.match((await runInvestigation(f.session)).summary,/범위 제한/);
});

test('open a lead from the local result by its actual enclosing function, never as verified evidence',async()=>{
  const f=fixture([{lookups:[{op:'callers',symbol:'S1'}]},answer],[{facts:[caller],truncated:false}]);
  f.session.leads=[{location:fact.location,code:fact.source,role:'호출',source:fact.source,scope:fact.name,
    relationId:symbol,conditions:[],local:true}];
  const result=await runInvestigation(f.session);
  assert.equal(result.state,'Verified');
  assert.equal(f.requests[0].op,'callers');
  assert.match(f.prompts[0],/"kind":"lead"/);
  assert.ok(!f.prompts[0].includes('privateuser'));
  const other=fixture([{claims:[{id:'E1',kind:'lead'}],gap:'none'},{claims:[],gap:'missing'}]);
  other.session.leads=f.session.leads;
  assert.equal((await runInvestigation(other.session)).state,'Partial');
  other.session.allowed=()=>false;
  await runInvestigation(other.session);
  assert.ok(!other.prompts.at(-1)!.includes(fact.source));
});
test('a batch of broad searches leaves room for a more specific follow-up',async()=>{
  const many=[0,1,2,3].map(n=>({facts:Array.from({length:16},(_,i)=>({...fact,symbolId:symbol+n+'-'+i,
    name:'item_'+n+'_'+i,location:{...fact.location,start:n*16+i}})),truncated:false}));
  const f=fixture([{lookups:many.map((_,n)=>({op:'search',text:'key_'+n}))},lookup,{claims:[],gap:'missing'}],
    [...many,{facts:[fact],truncated:false}]);
  await runInvestigation(f.session);
  assert.match(f.prompts[2],/"name":"handle_alarm"/);
});

test('the verified headline names the edge matching the question in a multi-hop path',async()=>{
  const a={...caller,kind:'call',name:'inner',scope:'upstream',symbolId:'upstream',relatedId:'inner'};
  const b={...caller,kind:'call',name:'emit',scope:'inner',symbolId:'inner',relatedId:'emit'};
  const f=fixture([lookup,{claims:[{id:'E1',kind:'call'},{id:'E2',kind:'call'}],gap:'none'}],[{facts:[a,b],truncated:false}]);
  f.session.question='Who calls emit?';
  const r=await runInvestigation(f.session);
  assert.equal(r.state,'Verified');
  assert.match(r.summary,/inner · call · emit/);
  assert.doesNotMatch(r.summary,/upstream/);
});
