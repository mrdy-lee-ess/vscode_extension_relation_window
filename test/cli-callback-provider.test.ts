import { test } from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createCodexQuestionSession, createCliCallbackProvider } from '../src/cli-callback-provider';

const reply = '{"status":"not-found","candidates":[]}';
async function fixture(t: { after(fn: () => Promise<void>): void }, body: string) {
  const dir = await mkdtemp(path.join(tmpdir(), 'dynsight-cli-test-'));
  t.after(() => rm(dir, {recursive:true, force:true}));
  const executable = path.join(dir, 'fake cli.cjs');
  await writeFile(executable, `if(process.argv.includes('--version')){console.log('fixture 1');process.exit(0);}
let input='';process.stdin.setEncoding('utf8');process.stdin.on('data',value=>input+=value);process.stdin.on('end',()=>{${body}});`);
  return {dir, executable};
}
for (const provider of ['claude', 'codex'] as const) test(`${provider} receives source on stdin and returns only its final response`, async t => {
  const record = path.join(await mkdtemp(path.join(tmpdir(), 'dynsight-cli-record-')), 'record.json');
  t.after(() => rm(path.dirname(record), {recursive:true, force:true}));
  const f = await fixture(t, `require('node:fs').writeFileSync(${JSON.stringify(record)},JSON.stringify({args:process.argv.slice(2),input,cwd:process.cwd()}));
console.log(${JSON.stringify(provider === 'claude' ? JSON.stringify({type:'result',is_error:false,result:reply}) : [JSON.stringify({type:'thread.started',thread_id:'test'}),JSON.stringify({type:'item.completed',item:{type:'agent_message',text:reply}}),JSON.stringify({type:'turn.completed'})].join('\n'))});`);
  const model = 'model; $(touch unsafe)';
  const api = await createCliCallbackProvider({provider, executable:f.executable, model});
  assert.equal(await api.complete('source; `private`\nhello',new AbortController().signal), reply);
  const recordValue = JSON.parse(await readFile(record,'utf8'));
  assert.equal(recordValue.input,'source; `private`\nhello');
  assert.ok(recordValue.args.includes(model));
  assert.ok(!recordValue.args.some((arg:string)=>arg.includes('private')));
  assert.notEqual(recordValue.cwd,process.cwd());
  await assert.rejects(access(recordValue.cwd),/ENOENT/);
  assert.ok(api.modelKey.includes(provider));
  if(provider==='claude') {assert.equal(recordValue.args[recordValue.args.indexOf('--tools')+1],'');assert.ok(recordValue.args.includes('--strict-mcp-config'));}
  else {assert.ok(recordValue.args.includes('--ignore-user-config'));assert.ok(recordValue.args.includes('read-only'));assert.ok(recordValue.args.includes('features.shell_tool=false'));}
});
for (const [name, body, expected] of [
  ['login failure', 'console.error("login required");process.exitCode=1;', /login|sign in/i],
  ['unsupported CLI', 'console.error("unknown option --tools");process.exitCode=1;', /update.*Claude Code/i],
  ['Claude result error', 'console.log(JSON.stringify({type:"result",is_error:true,result:"login required"}));', /login|sign in/i],
  ['invalid result', 'console.log("not a protocol response");', /response/i],
  ['oversized output', 'process.stdout.write("x".repeat(2*1024*1024));', /large|limit/i],
  ['timeout', 'setTimeout(()=>{},10000);', /timed out/i]
] as const) test(`CLI ${name} fails without accepting a hint`, async t => {
  const f = await fixture(t, body);
  const api = await createCliCallbackProvider({provider:'claude',executable:f.executable,model:'',timeoutMs:name==='timeout'?40:3000});
  await assert.rejects(api.complete('source',new AbortController().signal), expected);
});
test('Codex turn failure rejects even after an agent message',async t=>{
  const f=await fixture(t, `console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:${JSON.stringify(reply)}}}));console.log(JSON.stringify({type:'turn.failed',error:{message:'login required'}}));`);
  const api=await createCliCallbackProvider({provider:'codex',executable:f.executable,model:''});
  await assert.rejects(api.complete('source',new AbortController().signal),/login|sign in/i);
});
test('stop terminates a running CLI and an already cancelled request never starts', async t => {
  const f = await fixture(t,'setTimeout(()=>{},10000);');
  const api = await createCliCallbackProvider({provider:'codex',executable:f.executable,model:''});
  const cancellation = new AbortController();
  const pending = api.complete('source',cancellation.signal);
  setTimeout(()=>cancellation.abort(),60);
  await assert.rejects(pending,/cancel/i);
  await assert.rejects(api.complete('source',cancellation.signal),/cancel/i);
});
test('missing CLI gives an installation/path error',async()=>{
  await assert.rejects(createCliCallbackProvider({provider:'claude',executable:path.join(tmpdir(),'missing-dynsight-cli'),model:''}),/install|path|found/i);
});

test('Codex applies low reasoning only when requested for the quick investigation pass',async t=>{
  const f=await fixture(t,`console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:JSON.stringify(process.argv.slice(2))}}));
console.log(JSON.stringify({type:'turn.completed'}));`);
  for(const effort of ['low',undefined] as const) {
    const provider=await createCliCallbackProvider({provider:'codex',executable:f.executable,model:'test',effort});
    const args=JSON.parse(await provider.complete('question',new AbortController().signal));
    assert.equal(args.includes('model_reasoning_effort="low"'),effort==='low');
  }
});

test('quick investigations do not load memory or plugins and finish on the terminal event',async t=>{
  const f=await fixture(t,`console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:JSON.stringify(process.argv.slice(2))}}));
process.stdout.write('{"type":"turn.comp');
setTimeout(()=>console.log('leted"}'),15);
setTimeout(()=>{},5000);`);
  const api=await createCliCallbackProvider({provider:'codex',executable:f.executable,model:'test',effort:'low',timeoutMs:1500});
  const args=JSON.parse(await api.complete('question',new AbortController().signal));
  assert.ok(args.includes('features.plugins=false'));
  assert.ok(args.includes('features.memories=false'));
  assert.ok(args.includes('--ephemeral') && args.includes('--ignore-user-config'));
});
test('quick investigations reject an unconfirmed message, a failed turn and invalid data', async t=>{
  for(const tail of ['', '{"type":"turn.failed"}', 'oops']) {
    const f=await fixture(t,`console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'draft'}}));
console.log(`+JSON.stringify(tail)+`);`);
    const api=await createCliCallbackProvider({provider:'codex',executable:f.executable,model:'test',effort:'low'});
    await assert.rejects(api.complete('question',new AbortController().signal),/Codex.*response|login/i);
  }
});

test('quick response lets the CLI close its own files after the terminal event',async t=>{
  const dir=await mkdtemp(path.join(tmpdir(),'dynsight-finalize-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const file=path.join(dir,'finished');
  const f=await fixture(t,`console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'ok'}}));
console.log(JSON.stringify({type:'turn.completed'}));
setTimeout(()=>require('node:fs').writeFileSync(`+JSON.stringify(file)+`,process.cwd()),35);`);
  const api=await createCliCallbackProvider({provider:'codex',executable:f.executable,model:'test',effort:'low'});
  assert.equal(await api.complete('q',new AbortController().signal),'ok');
  for (let i=0;i<50;i++) {
    const cwd=await readFile(file,'utf8').catch(()=>'');
    if (cwd && await access(cwd).then(()=>false,()=>true)) return;
    await new Promise(resolve=>setTimeout(resolve,20));
  }
  assert.fail('CLI cleanup or temporary directory removal did not finish');
});


async function codexServer(t: Parameters<typeof fixture>[0], mode='normal', idle=120000) {
  const dir=await mkdtemp(path.join(tmpdir(),'dynsight-server-test-'));
  t.after(()=>rm(dir,{recursive:true,force:true,maxRetries:3}));
  const executable=path.join(dir,'server.cjs'), record=path.join(dir,'events');
  await writeFile(executable,`
    const fs=require('node:fs'),mode=`+JSON.stringify(mode)+`;
    const note=line=>fs.appendFileSync(`+JSON.stringify(record)+`,line+'\\n');
    const send=m=>console.log(JSON.stringify(m));
    if(process.argv.includes('--version')){console.log('fallback');process.exit(0);}
    if(process.argv.includes('exec')){
      note('exec');process.stdin.resume();process.stdin.on('end',()=>{
        send({type:'item.completed',item:{type:'agent_message',text:'legacy'}});
        send({type:'turn.completed'});
      });
    } else {
      let seq=0;
      require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
        const {method,params:p,id}=JSON.parse(line);
        const ok=result=>send({id,result});
        const signal=(method,params)=>send({method,params});
        if(method==='initialize'){
          note('init');
          if(mode==='old-init')send({id,error:{code:-32602,message:'unsupported capability'}});
          else ok({});
        }
        if(method==='thread/start'){
          note('thread:'+p.model);
          if(!p.ephemeral||!p.isolatedDynamicTools||p.dynamicTools.length||p.environments.length||p.sandbox!=='read-only'||p.approvalPolicy!=='never'||!p.baseInstructions||!p.developerInstructions)throw Error('unsafe thread');
          ok({isolatedDynamicTools:mode!=='older',model:p.model,modelProvider:'openai',instructionSources:[],approvalPolicy:'never',
            sandbox:{type:mode==='write'?'workspaceWrite':'readOnly'},
            thread:{id:'t'+(++seq),ephemeral:true,turns:mode==='previous'?[{id:'old'}]:[]}});
        }
        if(method==='turn/start'){
          const ids={threadId:p.threadId,turnId:'v'+seq};
          const answer=p.input[0].text;
          note('turn:'+ids.threadId+':'+answer);
          ok({turn:{id:ids.turnId,status:'inProgress'}});
          if(answer==='hold')return;
          if(answer==='crash')process.exit(1);
          const reply=(threadId,turnId,text,phase='final_answer')=>signal('item/completed',{threadId,turnId,item:{type:'agentMessage',text,phase}});
          if(answer!=='draft')reply(ids.threadId,ids.turnId,answer);
          reply(ids.threadId,ids.turnId,'comment','commentary');
          reply('stale',ids.turnId,'wrong thread');
          reply(ids.threadId,'late','wrong turn');
          signal('turn/completed',{threadId:ids.threadId,turn:{id:ids.turnId,status:answer==='fail'?'failed':'completed'}});
        }
        if(method==='thread/unsubscribe'){note('release:'+p.threadId);ok({status:'unsubscribed'});}
      });
    }`);
  const api=createCodexQuestionSession(executable,idle);
  t.after(async()=>api.dispose());
  const ask=(text:string,signal=new AbortController().signal,model='fast')=>api.complete(model,'low',text,signal);
  const events=async()=> (await readFile(record,'utf8').catch(()=>'')).trim().split('\n').filter(Boolean);
  return {api,ask,events};
}

test('Codex reuses one process with a separate isolated thread per question and model',async t=>{
  const h=await codexServer(t);
  assert.equal(await h.ask('first'),'first');
  assert.equal(await h.ask('second',undefined,'other'),'second');
  assert.deepEqual(await h.events(),['init','thread:fast','turn:t1:first','release:t1','thread:other','turn:t2:second','release:t2']);
});

test('an older server receives no source and switches to exec before sending', async t=>{
  const h=await codexServer(t,'older');
  assert.equal(await h.ask('private'),'legacy');
  assert.equal(await h.ask('other'),'legacy');
  assert.deepEqual(await h.events(),['init','thread:fast','exec','exec']);
});

test('Codex rejects failed or partial turns without double sending and recovers on next question',async t=>{
  const h=await codexServer(t);
  for (const q of ['fail','draft','crash']) await assert.rejects(h.ask(q));
  assert.equal(await h.ask('final'),'final');
  const events=await h.events();
  assert.equal(events.includes('exec'),false);
  assert.equal(events.filter(l=>l.startsWith('turn:')).length,4);
});

test('Codex cancellation, disposal and concurrent sends cannot reuse an active conversation',async t=>{
  const h=await codexServer(t), stop=new AbortController();
  await assert.rejects(h.ask('x'.repeat(65537)),/limit/i);
  const first=h.ask('hold',stop.signal);
  for(let i=0;i<100 && !(await h.events()).includes('turn:t1:hold');i++)await new Promise(r=>setTimeout(r,10));
  await assert.rejects(h.ask('other'),/busy/i);
  stop.abort();
  await assert.rejects(first,/cancel/i);
  await assert.rejects(h.ask('cancelled',stop.signal),/cancel/i);
  assert.equal(await h.ask('next'),'next');
  const pending=h.ask('hold');
  h.api.dispose();
  await assert.rejects(pending);
  await assert.rejects(h.ask('after disposal'));
  assert.equal((await h.events()).filter(e=>e==='init').length,2);
});

test('the idle session expires without sending another prompt',async t=>{
  const h=await codexServer(t,'normal',25);
  await h.ask('a');
  await new Promise(r=>setTimeout(r,120));
  await h.ask('b');
  assert.equal((await h.events()).filter(e=>e==='init').length,2);
});

test('incompatible initialization falls back before any turn is sent',async t=>{
  const h=await codexServer(t,'old-init');
  assert.equal(await h.ask('one'),'legacy');
  assert.deepEqual(await h.events(),['init','exec']);
});

test('a non-empty or writable Codex thread is rejected before sharing source',async t=>{
  for(const mode of ['previous','write']){
    const h=await codexServer(t,mode);
    await assert.rejects(h.ask('private'),/thread settings/);
    assert.deepEqual(await h.events(),['init','thread:fast']);
  }
});
