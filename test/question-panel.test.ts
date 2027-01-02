import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';
import { buildSync } from 'esbuild';

const load = createRequire(path.resolve('package.json'));
const bundle = buildSync({ entryPoints:['src/investigation-service.ts'], bundle:true, write:false,
  platform:'node', format:'cjs', external:['vscode'] }).outputFiles[0].text;

async function session(saved = new Map<string,unknown>()) {
  const calls:string[]=[];
  const commands = new Map<string,Function>();
  const messages:any[] = [], searches:string[] = [], tree:any = {};
  let provider:any, receive:Function, invalidate:Function;
  const ai={consent:false, passes:[] as number[],sent:()=>{}, prompts:[] as string[], choices:[] as string[],share:true, cancel:false};
  const api = {
    ProgressLocation:{Notification:1},
    window: {
      showQuickPick:async (items:any[])=>{ai.choices.push(JSON.stringify(items));return ai.consent?items[0]:undefined;},
      withProgress:async (_:unknown,task:Function)=>task({report(){}},{onCancellationRequested(fn:Function){ if(ai.cancel) fn(); return {dispose(){}}; }}),
      createTreeView:()=>tree,
      registerWebviewViewProvider:(id:string,p:unknown)=>{ if (id==='dynsight.questions') provider=p; },
      showInformationMessage:()=>{}
    },
    commands:{
      registerCommand:(id:string,fn:Function)=>commands.set(id,fn),
      executeCommand:async(id:string)=>{calls.push(id);return commands.get(id)?.();}
    },
    workspace:{ isTrusted:true,asRelativePath:(uri:any)=>uri.path,onDidChangeConfiguration:()=>{}, workspaceFolders:[{}] },
    EventEmitter: class { fire(){} },
    TreeItem: class {},
    TreeItemCollapsibleState:{None:0,Collapsed:1},
    Uri:{parse:(path:string)=>({path}),joinPath:(...parts:string[])=>parts.join('/')}, env:{language:'ko'}
  };
  const context = {extensionUri:'ext',subscriptions:[],workspaceState:{
    get:(key:string)=>saved.get(key), update:async(key:string,value:unknown)=>{saved.set(key,value);}
  }};
  const w = {index:{version:1,files:new Map<string,{uri:string}>()},ready:Promise.resolve(),sourceSearchReady:true,savedBasicReady:true,
    diagnostics:{index:{fileLimitReached:false,failedSources:0}},copilotSnapshotReady:true,hasDirtySources:false,
    eligible:()=>true,shareable:()=>ai.share,isLinkedSource:()=>false,buildMembership:()=>undefined,
    foreground:true,sourceChanged:{event:(fn:Function)=>invalidate=fn},
    changed:{event:()=>({dispose(){}})},navigate:async (_:any,q:any):Promise<{value:unknown}|undefined>=>{
      if(q.kind==='question') {searches.push(q.question);return {value:{hits:[],links:[]}};}
      if(q.kind==='investigationContext') return {value:undefined};
      if(q.kind==='probe') return {value:{facts:[{kind:'definition',name:'sensor_read',scope:'sensor_read',
        symbolId:'private-id',conditions:[],candidate:false,location:{uri:'file:///work/source.c',line:5,start:60},
        source:'int sensor_read(void) {'}],truncated:false}};
      return {value:{items:[],answer:'result text'}};
    }};
  const m={exports:{} as any};
  runInNewContext(bundle,{AbortController, Buffer,module:m,require:(id:string)=>id==='vscode'?api:load(id)});
  const service=m.exports.registerInvestigation(context,w,{setEvidence:()=>{},state:{},evidenceFollower:()=>()=>{}},async()=>({label:'Fake provider',
    complete:async(prompt:string,_:unknown,pass:number)=>{
      ai.passes.push(pass); ai.sent();
      ai.prompts.push(prompt);
      return JSON.stringify(ai.prompts.length===1 ? {lookups:[{op:'search',text:'sensor_read'}]} :
        {claims:[{kind:'definition',id:'E1'}],gap:'none',explanation:'선택한 함수 선언부'});
    }}));
  assert.ok(provider,'the question panel must be registered before a search');
  provider.resolveWebviewView({webview:{asWebviewUri:String,onDidReceiveMessage:(fn:Function)=>{receive=fn;},
    postMessage:(msg:unknown)=>{messages.push(structuredClone(msg));}},onDidDispose:()=>{}});
  const send=(type:string,text?:string)=>receive({type,text});
  await send('ready');
  return {calls,ai,service,send,saved,commands,searches,tree,w,invalidate:()=>invalidate(),
    finished:()=>messages.filter(x=>x.type==='finished').at(-1),
    state:()=>messages.filter(x=>x.type==='questions').at(-1)};
}

test('Explorer always offers a question box and opening it does not start a search',async()=>{
  const contribution=load('./package.json').contributes.views.explorer.find((v:any)=>v.id==='dynsight.questions');
  assert.equal(contribution?.type,'webview');
  assert.equal(contribution.when,undefined);
  const s=await session();
  await s.commands.get('dynsight.askCode')!();
  assert.deepEqual(s.searches,[]);
});

test('current question survives an answer, close, index invalidation and a new host without replaying stale results',async()=>{
  const s=await session();
  const first='접촉기 close 조건은?', edit='접촉기 close 전압 조건은?';
  await s.send('search','  '+first+' ');
  assert.equal(s.tree.message,'result text');
  assert.deepEqual(s.state().questions,[first]);
  await s.commands.get('dynsight.askCode')!(edit);
  assert.deepEqual(s.state().questions,[edit,first]);
  await s.commands.get('dynsight.investigationBack')!();
  assert.equal(s.state().questions[0],first);
  s.invalidate();
  assert.deepEqual(s.state().questions,[first,edit]);
  await s.commands.get('dynsight.closeInvestigation')!();
  const restored=await session(s.saved);
  assert.deepEqual(restored.state().questions,[first,edit]);
  assert.equal(restored.state().active,false);
  assert.deepEqual(restored.searches,[]);
  assert.equal(restored.tree.message,undefined);
  assert.ok(!JSON.stringify([...s.saved.values()]).includes('result text'));
  assert.deepEqual((await session()).state().questions,[]);
  await restored.send('search',edit);
  assert.deepEqual(restored.searches,[edit]);
  assert.deepEqual(restored.state().questions,[edit,first]);
});

test('only successful local searches enter bounded, deduplicated workspace history',async()=>{
  const s=await session();
  await s.send('search',' ');
  await s.send('search','x'.repeat(513));
  s.w.sourceSearchReady=false;
  await s.send('search','unready');
  assert.equal(s.finished().ok,false);
  s.w.sourceSearchReady=true;
  assert.deepEqual(s.searches,[]);
  for (let i=0;i<32;i++) await s.send('search','query '+i);
  await s.send('search','query 10');
  const h=s.state().questions;
  assert.equal(h.length,30);
  assert.equal(new Set(h).size,30);
  assert.equal(h[0],'query 10');
  assert.ok(!h.includes('query 1'));
  await s.send('remove','query 31');
  assert.ok(!(await session(s.saved)).state().questions.includes('query 31'));
});

test('Explorer records a local symbol search while detailed analysis is pending',async()=>{
  const s=await session();
  s.w.savedBasicReady=false;
  const navigate=s.w.navigate;
  s.w.navigate=async (index,q)=>{
    if (q.kind==='question') assert.equal(q.symbolsOnly,true);
    return navigate(index,q);
  };
  await s.send('search','handle_start_command');
  assert.equal(s.finished().ok,true);
  assert.deepEqual(s.state().questions,['handle_start_command']);
  assert.match(s.tree.description,/Detailed relations pending/);
});

test('open questions once per workspace with Dynsight, then respect collapsed Explorer sections',async()=>{
  const s=await session();
  assert.equal(s.tree.title,"Dynsight Investigation");
  assert.equal(s.calls.filter(c=>c==='dynsight.questions.focus').length,1);
  const again=await session(s.saved);
  assert.ok(!again.calls.includes('dynsight.questions.focus'));
});

test('AI investigation asks for consent on every run and can search beyond a local miss',async()=>{
  const s=await session(), text='sensor_read 정의';
  await s.send('search',text);
  assert.equal(s.ai.choices.length,0);
  assert.equal(s.ai.prompts.length,0);
  await s.send('investigate',text);
  assert.match(s.ai.choices[0],/Fake provider/);
  assert.match(s.ai.choices[0],/sensor_read/);
  assert.equal(s.ai.prompts.length,0);
  s.ai.consent=true;
  await s.commands.get('dynsight.investigateQuestion')!();
  assert.equal(s.ai.choices.length,2);
  assert.equal(s.ai.prompts.length,2);
  assert.match(s.tree.message,/Verified/);
  assert.match(s.tree.message,/AI 해석/);
  assert.ok(s.service.rows()[0].command);
  assert.doesNotMatch(JSON.stringify([...s.saved.values()]),/선택한 함수/);
  s.invalidate();
  assert.doesNotMatch(s.tree.message,/Verified/);
});
test('dirty snapshots, missing files, cancellation and unshareable facts prevent sending evidence',async()=>{
  for (const blocked of ['dirty','missing','cancel','unshareable']) {
    const s=await session();
    s.ai.consent=true;
    s.w.hasDirtySources=blocked==='dirty';
    s.w.diagnostics.index.failedSources=blocked==='missing'?1:0;
    s.ai.cancel=blocked==='cancel';
    s.ai.share=blocked!=='unshareable';
    await s.send('investigate','sensor_read 정의');
    assert.equal(s.ai.prompts.length,blocked==='unshareable'?1:0,blocked);
    assert.ok(!s.ai.prompts.join('').includes('int sensor_read'));
    assert.doesNotMatch(s.tree.message,/Verified/);
    assert.equal(s.finished().ok,true);
  }
});

test('a file limit reached while planning ends the investigation before source is transmitted',async()=>{
  const s=await session();
  s.ai.consent=true;
  s.ai.sent=()=>{s.w.diagnostics.index.fileLimitReached=true;};
  await s.send('investigate','sensor_read 정의');
  assert.equal(s.ai.prompts.length,1);
  assert.doesNotMatch(s.tree.message,/Verified/);
});

test('an empty lookup keeps the initial model and unknown retains local evidence and Explain',async()=>{
  const s=await session();
  const original=s.w.navigate;
  s.w.navigate=async (index,q)=>{
    if (q.kind==='probe') return {value:{facts:[],truncated:false}};
    if (q.kind==='evidence') return {value:{items:[{location:{uri:'file:///a.c',line:3},code:'local()',conditions:[]}],answer:'local answer'}};
    return original(index,q);
  };
  s.ai.consent=true;
  await s.send('investigate','sensor_read 정의');
  assert.deepEqual(s.ai.passes,[0,0]);
  assert.match(s.tree.message,/Unknown/);
  assert.match(s.tree.message,/local answer/);
  assert.match(s.service.rows()[0].entry.label,/local\(\)/);
  s.ai.consent=false;
  await s.commands.get('dynsight.explainEvidence')!();
  assert.equal(s.ai.choices.length,2);
});

test('a folder with an ambiguous delimiter never prompts or submits a question',async()=>{
  const s=await session();
  s.ai.consent=true;
  await s.send('investigate','./app/M7에서수신에서emit 호출부');
  assert.equal(s.ai.choices.length,0);
  assert.equal(s.ai.prompts.length,0);
  assert.equal(s.finished().ok,false);
});

test('the existing AI action requests a project overview only after consent and checks freshness',async()=>{
  for(const invalidate of [false,true]) {
    const s=await session();
    const original=s.w.navigate;
    let lookups=0;
    s.w.navigate=async (index,q)=>{
      if(q.kind!=='investigationContext') return original(index,q);
      lookups++;
      if(invalidate) s.w.index.version++;
      return {value:{files:[{uri:'file:///work/valve.c',key:'private-key',build:false,
        symbols:[],operations:[],includes:[]}],limited:false}};
    };
    await s.send('search','valve');
    await s.send('investigate','valve');
    assert.equal(lookups,0);
    assert.equal(s.ai.prompts.length,0);
    s.ai.consent=true;
    await s.send('investigate','valve');
    assert.equal(lookups,1);
    if(invalidate) assert.equal(s.ai.prompts.length,0);
    else {
      assert.match(s.ai.prompts[0],/valve\.c/);
      assert.doesNotMatch(s.ai.prompts[0],/private-key|file:\/\//);
    }
  }
});
test('hidden local leads never seed the project overview',async()=>{
  const s=await session();
  const original=s.w.navigate;
  let leads:unknown;
  s.ai.share=false;
  s.ai.consent=true;
  s.w.navigate=async(index,q)=>{
    if(q.kind==='evidence') return {value:{items:[{location:{uri:'file:///private.c',line:2},source:'hidden()',code:'hidden()',role:'call',scope:'hidden',conditions:[]}]}};
    if(q.kind==='investigationContext') leads=q.request.leads;
    return original(index,q);
  };
  await s.send('investigate','read');
  assert.equal(JSON.stringify(leads),'[]');
});
test('a stale overview stops before sending any project or lead to the provider',async()=>{
  const s=await session();
  s.ai.consent=true;
  const original=s.w.navigate;
  s.w.navigate=async (index,q)=>{
    if(q.kind==='investigationContext') return undefined;
    return original(index,q);
  };
  await s.send('investigate','sample');
  assert.equal(s.ai.prompts.length,0);
});
