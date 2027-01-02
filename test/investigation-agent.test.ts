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

const root='file:///home/privateuser/app';
function contextFile(uri:string,key=uri) {
  return {uri,key,build:false,includes:[],symbols:[],operations:[]};
}
const projectSource={
  ...contextFile(fact.location.uri,'privateSourceKey'),build:true,
  symbols:[{id:symbol,name:fact.name,kind:'function',line:7}],
  operations:[{owner:symbol,kind:'write',name:'alarm_state',line:8}],
  includes:[{key:'privateHeaderKey',uncertain:true}]
};
function payload(prompt:string) {
  return JSON.parse(prompt.split('\n').at(-1)!);
}

test('first prompt exposes scoped project hints with reusable handles and no evidence IDs',async()=>{
  const f=fixture([callers,{...answer,claims:[{id:'E1',kind:'caller'}]}],[{facts:[caller],truncated:false}]);
  f.session.question='./unit/ 에서 '+f.session.question;
  f.session.roots=[root];
  f.session.folder='/unit/';
  f.session.linked=uri=>uri===fact.location.uri;
  f.session.context={limited:true,files:[
    projectSource,
    {...contextFile(root+'/unit/api.h','privateHeaderKey'),symbols:[{kind:'enum',line:0,name:'ALARM_ON'}]},
    contextFile(root+'/unit/api.h','otherBuildContext'),
    contextFile(root+'/other/outside.c')
  ]};
  const result=await runInvestigation(f.session);
  const {project,facts,question,limited}=payload(f.prompts[0]);
  assert.ok(project);
  assert.equal(question,'handle_alarm 어디서 호출해?');
  assert.equal(project.limited,true);
  assert.equal(limited,false);
  assert.deepEqual(facts,[]);
  assert.equal(project.files.length,3);
  const [source,header,variant]=project.files;
  assert.equal(source.file,'act.c');
  assert.equal(source.module,'unit');
  assert.equal(source.build,true);
  assert.equal(source.linked,true);
  assert.match(source.id,/^F\d+$/);
  assert.deepEqual(source.symbols,[{symbol:'S1',kind:'function',name:'handle_alarm',line:8}]);
  assert.deepEqual(source.operations,[{owner:'S1',kind:'write',name:'alarm_state',line:9}]);
  assert.deepEqual(source.includes,[{file:header.id,uncertain:true}]);
  assert.notEqual(variant.id,header.id);
  assert.equal(header.build,undefined);
  assert.equal(header.linked,undefined);
  assert.deepEqual(header.symbols,[{kind:'enum',name:'ALARM_ON',line:1}]);
  assert.doesNotMatch(f.prompts.join(' '),/private|otherBuildContext|outside\.c|\/unit\/|file:\/\//i);
  assert.deepEqual(f.requests,[{op:'callers',id:symbol,folder:'/unit/',roots:[root]}]);
  assert.equal(result.state,'Verified',result.summary);
});

test('no project file, symbol or operation is a citable fact',async()=>{
  for (const id of ['F1','S1','E1']) {
    const f=fixture([{claims:[{id,kind:'definition'}],gap:'none'}]);
    f.session.question='handle_alarm 정의';
    f.session.context={limited:false,files:[projectSource]};
    const result=await runInvestigation(f.session);
    assert.ok(payload(f.prompts[0]).project);
    assert.equal(result.state,'Unknown');
    assert.deepEqual(result.items,[]);
  }
});

test('project projection filters disallowed files, untrusted fields and edges before issuing handles',async()=>{
  const f=fixture([callers]);
  const bad={id:'hidden',name:'token = badName',kind:'variable',line:2};
  f.session.roots=[root,root+'/deep/nestedRoot'];
  f.session.allowed=uri=>!uri.endsWith('hidden.h');
  const checked:string[]=[];
  f.session.linked=uri=>{checked.push(uri);return false;};
  f.session.context={limited:false,files:[
    {...contextFile(root+'/entry.c'),symbols:[bad,{...bad,name:'misleading',kind:'file:///leak'},{...bad,name:'malformed',line:-1}],
      operations:[{kind:'call',name:'notVisible',owner:'hidden',line:9}],includes:[{key:'privateHeaderKey',uncertain:false}]},
    {...projectSource,uri:root+'/hidden.h',key:'privateHeaderKey'},
    contextFile(root+'/deep/nestedRoot/export.h'),
    contextFile(root+'/deep/unsafe%20module/valid.h'),
    contextFile(root+'/deep/secret%3Dcredential.c'),
    contextFile(root+'/deep/%2Fetc%2Funwanted.c'),
    contextFile(root+'/deep/%2E%2E/escape.c'),
    contextFile(root+'/deep/invalid%.h'),
    contextFile(root+'/deep/settings.json'),
    contextFile(root+'-other/offsite.c')
  ]};
  const result=await runInvestigation(f.session);
  const {project}=payload(f.prompts[0]);
  assert.ok(project);
  assert.deepEqual(project.files.map((file:any)=>file.file),['entry.c','export.h','valid.h']);
  assert.deepEqual(checked,[root+'/entry.c',root+'/deep/nestedRoot/export.h',root+'/deep/unsafe%20module/valid.h']);
  assert.ok(project.files.every((file:any)=>!file.module && !file.includes?.length));
  assert.doesNotMatch(f.prompts[0],/badName|misleading|malformed|hidden|notVisible|credential|unwanted|escape\.c|settings\.json|offsite|private|nestedRoot|S1"|api\.h/i);
  assert.equal(f.requests.length,0);
  assert.equal(result.state,'Unknown');
});

test('project hints stay in consent scope while awaiting lookups and even the final response',async()=>{
  for (const revoke of ['before lookup','after lookup','after answer']) {
    const f=fixture([lookup,{claims:[{id:'E1',kind:'definition'}],gap:'none'}]);
    f.session.question='handle_alarm 정의';
    f.session.context={limited:false,files:[contextFile(root+'/api.h')]};
    f.session.allowed=uri=>!uri.endsWith('api.h') ||
      (revoke==='before lookup'?f.prompts.length<1:revoke==='after lookup'?f.requests.length<1:f.prompts.length<2);
    const result=await runInvestigation(f.session);
    assert.equal(result.state,'Unknown',revoke);
    assert.match(result.summary,/공유 범위/,revoke);
    assert.equal(f.prompts.length,revoke==='after answer'?2:1,revoke);
    assert.equal(f.requests.length,revoke==='before lookup'?0:1,revoke);
  }
});

test('an interrupted session does not begin sharing project metadata',async()=>{
  const f=fixture([lookup]);
  f.session.context={limited:false,files:[projectSource]};
  f.session.allowed=()=>assert.fail('permission checks must follow freshness checks');
  f.ctl.abort();
  await assert.rejects(runInvestigation(f.session),/interrupted/);
  assert.equal(f.prompts.length,0);
});

test('project sampling fits 8 KiB and yields to facts without authorizing unseen handles',async()=>{
  const files=Array.from({length:80},(_,i)=>({
    ...contextFile(root+'/한글/feature_'+i+'.c'),
    symbols:Array.from({length:4},(_,j)=>({id:'raw_'+i+'_'+j,name:'unit_'+i+'_'+j,kind:'function',line:j}))
  }));
  const broad=Array.from({length:4},(_,i)=>({op:'search',text:'request_'+i}));
  const many=broad.map((_,i)=>({facts:Array.from({length:10},(_,j)=>({...fact,source:'가'.repeat(270),
    symbolId:symbol+i+'_'+j,location:{...fact.location,start:i*10+j}})),truncated:false}));
  const last={facts:Array.from({length:7},(_,i)=>({...fact,source:'나'.repeat(270),
    symbolId:symbol+'final'+i,location:{...fact.location,start:40+i}})),truncated:false};
  const f=fixture([{lookups:broad},lookup,{claims:[],gap:'missing'}],[...many,last]);
  f.session.context={files,limited:false};
  f.session.question='질'.repeat(512);
  f.session.roots=[root];
  await runInvestigation(f.session);
  const first=payload(f.prompts[0]).project;
  assert.ok(first);
  assert.ok(first.limited);
  assert.ok(first.files.length>=12);
  assert.ok(Buffer.byteLength(JSON.stringify(first))<=8*1024);
  assert.equal(f.prompts.length,3);
  assert.ok(f.prompts.every(prompt=>Buffer.byteLength(prompt)<=56*1024));
  assert.equal(payload(f.prompts[2]).facts.length,47);
  assert.equal(payload(f.prompts[2]).project,undefined);
  const count=first.files.flatMap((file:any)=>file.symbols??[]).length;
  const g=fixture([{lookups:[{op:'trace',symbol:'S'+(count+1)}]}]);
  g.session.context=f.session.context;
  g.session.roots=f.session.roots;
  await runInvestigation(g.session);
  assert.equal(g.requests.length,0);
});

const locate={op:'locate',words:['alarm','handle']};
const lead={location:fact.location,source:fact.source,scope:fact.name,relationId:symbol,
  conditions:[],code:'do not send code',role:'definition',local:false};

test('locate combines C words as unverified leads and reserves a follow-up probe',async()=>{
  const f=fixture([{lookups:[locate]},callers,answer],[{facts:[caller],truncated:false}]);
  f.session.context={limited:false,files:[projectSource]};
  const queries:string[][]=[];
  f.session.locate=async words=>{ queries.push(words);return {items:[lead],limited:true}; };
  const result=await runInvestigation(f.session);
  assert.deepEqual(queries,[locate.words]);
  assert.match(f.prompts[0],/"op":"locate"/);
  const {facts,lookups,limited}=payload(f.prompts[1]);
  assert.deepEqual(facts,[{id:'E1',kind:'lead',symbol:'S1',candidate:true,name:fact.name,
    scope:fact.name,file:'act.c',line:8,source:fact.source,conditions:[]}]);
  assert.deepEqual(lookups,[{...locate,newFacts:['E1'],limited:true}]);
  assert.equal(limited,false);
  assert.doesNotMatch(f.prompts.join(' '),/private|do not send code/i);
  assert.deepEqual(f.requests,[{op:'callers',id:symbol}]);
  assert.equal(result.state,'Verified',result.summary);
  assert.equal(result.items[0].source,caller.source);
});

test('a locate result alone cannot verify a claim, even with a definition role',async()=>{
  for (const kind of ['lead','definition']) {
    const f=fixture([{lookups:[locate]},{claims:[{id:'E1',kind}],gap:'none'}]);
    f.session.question='handle_alarm 정의';
    f.session.locate=async()=>({items:[lead],limited:false});
    const result=await runInvestigation(f.session);
    assert.equal(result.state,kind==='lead'?'Partial':'Unknown');
  }
});

test('locate validates the whole batch before any lookup and accepts only one typed request per turn',async()=>{
  const invalid:unknown[][]=[
    ...[undefined,'alarm',[],['a','b','c','d','e','f'],['A'.repeat(65)],['invalid.c'],['file:///tmp'],
      ['../unit'],['x y'],['A\nB'],['한글'],['1'],[{}],['ok',false]].map(words=>[{op:'locate',words}]),
    [locate,{...locate,words:['other']}],[{...locate,path:'ignored.c'}],[{...locate,tool:'other'}],
    [locate,{op:'callers',symbol:'S1'}],[locate,{op:'run',text:'ignored'}]
  ];
  for (const tasks of invalid) {
    const f=fixture([{lookups:[...lookup.lookups,...tasks]}]);
    f.session.locate=async()=>assert.fail('invalid locate was executed');
    const result=await runInvestigation(f.session);
    assert.equal(result.state,'Unknown');
    assert.equal(f.requests.length,0);
  }
  const noLocate=fixture([{lookups:[locate]}]);
  await runInvestigation(noLocate.session);
  assert.equal(noLocate.requests.length,0);
  assert.doesNotMatch(noLocate.prompts[0],/\blocate\b/);
});

test('locate allows boundary sizes and stops repeated queries despite case, duplicates or reordering',async()=>{
  const first=['_a1'], second=['A'.repeat(64),'b','C','d','e'];
  const repeated=['E','c','D','B','a'.repeat(64)];
  for (const words of [repeated,['_A1','_a1']]) {
    const f=fixture([first,second,words].map(words=>({lookups:[{op:'locate',words}]})));
    const queries:string[][]=[];
    f.session.locate=async terms=>{ queries.push(terms);return {items:[],limited:false}; };
    const result=await runInvestigation(f.session);
    assert.deepEqual(queries,[first,second]);
    assert.equal(result.requests,3);
    assert.match(result.summary,/반복/);
  }
});

test('locate rechecks current revision and cancellation before sharing any result',async()=>{
  for (const mode of ['cancel','changed','stale','folder','share','sensitive']) {
    const f=fixture([{lookups:[locate]},answer]);
    f.session.folder='/unit/';
    f.session.roots=[root];
    let issued=false;
    f.session.locate=async()=>{
      issued=true;
      if (mode==='cancel') f.ctl.abort();
      if (mode==='changed') f.session.current=()=>false;
      if (mode==='stale') return;
      if (mode==='share') f.session.allowed=()=>false;
      const uri=mode==='folder'?root+'/other/excluded.c':fact.location.uri;
      const source=mode==='sensitive'?'secret = "do not share";':lead.source;
      return {items:[{...lead,location:{...lead.location,uri},source}],limited:false};
    };
    if (mode==='cancel' || mode==='changed') await assert.rejects(runInvestigation(f.session),/interrupted/);
    else assert.equal((await runInvestigation(f.session)).state,'Unknown');
    assert.ok(issued,mode);
    assert.equal(f.prompts.length,1,mode);
    assert.equal(f.requests.length,0,mode);
  }
});

test('a broad locate cannot crowd out direct probes or reserve handles for discarded candidates',async()=>{
  const f=fixture([{lookups:[locate,...lookup.lookups]},{lookups:[{op:'body',symbol:'S10'}]}]);
  f.session.locate=async()=>({items:Array.from({length:60},(_,i)=>({...lead,relationId:'lead_'+i,
    location:{...lead.location,start:i}})),limited:false});
  await runInvestigation(f.session);
  assert.equal(f.prompts.length,2);
  const {facts,lookups}=payload(f.prompts[1]);
  assert.equal(facts.filter((x:any)=>x.kind==='lead').length,8);
  assert.equal(facts.at(-1).kind,'definition');
  assert.equal(lookups[0].limited,true);
  assert.deepEqual(f.requests,[{op:'search',text:'handle_alarm'}]);
});

test('the progress callback can revoke consent or cancel before a project prompt leaves the host',async()=>{
  for (const mode of ['cancel','revoke']) {
    const f=fixture([lookup]);
    f.session.context={limited:false,files:[projectSource]};
    f.session.progress=()=>{
      if (mode==='cancel') f.ctl.abort();
      else f.session.allowed=()=>false;
    };
    if (mode==='cancel') await assert.rejects(runInvestigation(f.session),/interrupted/);
    else assert.equal((await runInvestigation(f.session)).state,'Unknown');
    assert.equal(f.prompts.length,0);
  }
});

test('locate checks sensitive text before JSON escaping could mask whitespace',async()=>{
  for (const change of [{source:'token\t= "value";'},{conditions:['password \t= "value"']},{scope:'secret\t= "value"'}]) {
    const f=fixture([{lookups:[locate]},answer]);
    f.session.locate=async()=>({items:[{...lead,...change}],limited:false});
    const result=await runInvestigation(f.session);
    assert.equal(result.state,'Unknown');
    assert.equal(f.prompts.length,1);
  }
});

test('runtime build membership is an independent positive hint, rechecked through the final answer',async()=>{
  for (const mode of ['included','linked','static','absent']) {
    const f=fixture([callers,{...answer,claims:[{id:'E1',kind:'caller'}]}],[{facts:[caller],truncated:false}]);
    f.session.context={limited:false,files:[{...projectSource,build:mode==='static'}]};
    f.session.included=()=>['included','static'].includes(mode) && f.prompts.length<2;
    f.session.linked=()=>mode==='linked' && f.prompts.length<2;
    const result=await runInvestigation(f.session);
    const hint=payload(f.prompts[0]).project.files[0];
    assert.equal(hint.build,['included','static'].includes(mode)?true:undefined,mode);
    assert.equal(hint.linked,mode==='linked'?true:undefined,mode);
    assert.equal(f.prompts.length,2,mode);
    if (mode==='included' || mode==='linked') {
      assert.equal(result.state,'Unknown',mode);
      assert.deepEqual(result.items,[]);
    } else assert.equal(result.state,'Verified',mode);
  }
});

test('a lost linked or runtime build hint stops further lookups and provider calls',async()=>{
  for (const property of ['included','linked'] as const) {
    const f=fixture([{lookups:[...callers.lookups,...lookup.lookups]},answer]);
    f.session.context={limited:false,files:[{...projectSource,build:property==='linked'}]};
    f.session[property]=()=>f.requests.length===0;
    const result=await runInvestigation(f.session);
    assert.equal(f.prompts.length,1,property);
    assert.equal(f.requests.length,1,property);
    assert.equal(result.state,'Unknown',property);
  }
});
