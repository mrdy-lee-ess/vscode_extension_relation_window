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
  const api = {
    window: {
      createTreeView:()=>tree,
      registerWebviewViewProvider:(id:string,p:unknown)=>{ if (id==='dynsight.questions') provider=p; },
      showInformationMessage:()=>{}
    },
    commands:{
      registerCommand:(id:string,fn:Function)=>commands.set(id,fn),
      executeCommand:async(id:string)=>{calls.push(id);return commands.get(id)?.();}
    },
    workspace:{ onDidChangeConfiguration:()=>{}, workspaceFolders:[{}] },
    EventEmitter: class { fire(){} },
    TreeItem: class {},
    TreeItemCollapsibleState:{None:0,Collapsed:1},
    Uri:{joinPath:(...parts:string[])=>parts.join('/')}, env:{language:'ko'}
  };
  const context = {extensionUri:'ext',subscriptions:[],workspaceState:{
    get:(key:string)=>saved.get(key), update:async(key:string,value:unknown)=>{saved.set(key,value);}
  }};
  const w = {index:{version:1},ready:Promise.resolve(),sourceSearchReady:true,savedBasicReady:true,
    foreground:true,sourceChanged:{event:(fn:Function)=>invalidate=fn},
    changed:{event:()=>({dispose(){}})},navigate:async (_:any,q:any)=>{
      if(q.kind==='question') {searches.push(q.question);return {value:{hits:[],links:[]}};}
      return {value:{items:[],answer:'result text'}};
    }};
  const m={exports:{} as any};
  runInNewContext(bundle,{module:m,require:(id:string)=>id==='vscode'?api:load(id)});
  m.exports.registerInvestigation(context,w,{setEvidence:()=>{}},()=>{});
  assert.ok(provider,'the question panel must be registered before a search');
  provider.resolveWebviewView({webview:{asWebviewUri:String,onDidReceiveMessage:(fn:Function)=>{receive=fn;},
    postMessage:(msg:unknown)=>{messages.push(structuredClone(msg));}},onDidDispose:()=>{}});
  const send=(type:string,text?:string)=>receive({type,text});
  await send('ready');
  return {calls,send,saved,commands,searches,tree,w,invalidate:()=>invalidate(),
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
