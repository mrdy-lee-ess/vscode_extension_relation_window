import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildSync } from 'esbuild';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { PassThrough } from 'node:stream';
import { runInNewContext } from 'node:vm';

function observer(childProcess?:object) {
  const workers: EventEmitter[] = [], events = new EventEmitter();
  const listen = (key: string) => (f: (...args: unknown[]) => void) => events.on(key,f);
  const folder = {uri:{scheme:'file', fsPath:'/p', toString:()=>'file:///p'}};
  const badge={text:'',tooltip:'',command:'',visible:false,show(){this.visible=true;},hide(){this.visible=false;}};
  let report='';
  const vscode = {
    StatusBarAlignment:{Left:1},
    workspace:{ openTextDocument:async({content}:{content:string})=>{report=content;}, isTrusted:true, workspaceFolders:[folder], getWorkspaceFolder:()=>folder, getConfiguration:()=>({}),
      onDidChangeWorkspaceFolders:listen('folders'), onDidChangeConfiguration:listen('config'),
      createFileSystemWatcher:()=>({onDidChange:listen('file'), onDidCreate:listen('file')}) },
    RelativePattern:class {}, commands:{registerCommand:(id:string,fn:()=>void)=>events.on(id,fn)},
    tasks:{onDidStartTaskProcess:listen('process'),onDidStartTask:listen('start'),onDidEndTask:listen('cancel'),onDidEndTaskProcess:listen('exit')},
    window:{createStatusBarItem:()=>badge,showTextDocument:async()=>{},onDidOpenTerminal:listen('open'),onDidStartTerminalShellExecution:listen('shell'),onDidEndTerminalShellExecution:listen('end'),
      onDidCloseTerminal:listen('close')}
  };
  class Worker extends EventEmitter {
    constructor(_:string,options:any) { super(); (this as any).options=options; workers.push(this); }
    terminate() {}
  }
  const module = {exports:{} as any}, req = createRequire(process.cwd() + '/package.json');
  const bundle = buildSync({entryPoints:['src/build-input-service.ts'], platform:'node', bundle:true,
    format:'cjs', write:false, external:['vscode']}).outputFiles[0].text;
  runInNewContext(bundle, { module, setTimeout, clearTimeout, process:childProcess ? {platform:'darwin',env:{}} : process, require:(id:string) =>
    id==='node:child_process' && childProcess ? childProcess :
    id==='node:fs' && childProcess ? {...req(id),existsSync:()=>true} : id==='vscode' ? vscode : id==='node:worker_threads' ? {Worker} : req(id) });
  const results = module.exports.registerBuildInputs({subscriptions:[],extensionPath:'/x'}, {});
  const task = {execution:{task:{scope:folder}}, exitCode:0};
  const shell = {execution:{cwd:folder.uri,commandLine:{value:'make all'}},terminal:{},exitCode:0};
  return {badge,report:()=>report,results, events, workers, task, shell, workspace:vscode.workspace};
}

test('one process task with an unmatched shell start completes once, failure retains prior files', () => {
  const {events,workers,results,task,shell} = observer();
  events.emit('start',task); events.emit('shell',shell); events.emit('exit',task); events.emit('cancel',task);
  assert.equal(workers.length,1);
  workers[0].emit('message',{files:['a.c'],rebuilt:['a.c'],optionsChanged:['a.c']});
  events.emit('start',task); events.emit('exit',{...task,exitCode:2});
  assert.equal(workers.length,1);
  assert.equal(results.get('file:///p').files[0],'a.c');
  assert.match(results.get('file:///p').status,/failed/i);
  assert.equal(results.get('file:///p').rebuilt,undefined);
  assert.equal(results.get('file:///p').optionsChanged,undefined);
});

test('untrusted folders and ordinary shell commands do not trigger scans, closing a terminal releases its window', () => {
  const {events,workers,shell,workspace,task} = observer();
  workspace.isTrusted=false;
  events.emit('start',task); events.emit('exit',task);
  workspace.isTrusted=true;
  const other = {execution:{...shell.execution,commandLine:{value:'git status'}},exitCode:0};
  events.emit('shell',other); events.emit('end',other);
  assert.equal(workers.length,0);
  events.emit('shell',shell); events.emit('close',shell.terminal);
  events.emit('start',task); events.emit('exit',task);
  assert.equal(workers.length,1);
});

test('a delayed worker message cannot replace the status of a subsequent failed command',()=>{
  const {events,workers,results,task}=observer();
  events.emit('start',task); events.emit('exit',task);
  events.emit('start',task); events.emit('exit',{...task,exitCode:1});
  workers[0].emit('message',{files:['good.c'],decision:'captured',reason:'earlier success'});
  assert.match(results.get('file:///p').status,/failed/i);
  assert.equal(results.get('file:///p').files[0],'good.c');
});

test('only a direct Make build using its default input permits Makefile-based estimates',()=>{
  const {events,workers,shell}=observer();
  for(const cmd of ['make all','gmake -j4 TARGET=dev','make -f other.mk','make --file=app.mk','ninja','make app && make test']) {
    shell.execution.commandLine.value=cmd;
    events.emit('shell',shell); events.emit('end',shell);
    const request=(workers.at(-1) as any).options.workerData.buildInputs;
    assert.equal(request.defaultMake,cmd==='make all'||cmd.startsWith('gmake'),cmd);
    assert.notEqual(request.command,cmd);
  }
});

test('streams complete compile lines only, even across chunks and an early shell exit',async()=>{
  const {events,workers,shell}=observer();
  Object.assign(shell.execution,{read:async function*(){
    yield 'unrelated terminal text\r\narm-none-eabi-g';
    yield 'cc -DMODE=2 -c app.c -o app.o\r\n';
  }});
  events.emit('shell',shell); events.emit('end',shell);
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(Array.from((workers[0] as any).options.workerData.buildInputs.commands),
    ['arm-none-eabi-gcc -DMODE=2 -c app.c -o app.o']);
});

test('preprocessing and Make argument collection can be disabled independently of build observation',()=>{
  const {events,workers,shell,workspace}=observer();
  workspace.getConfiguration=()=>({get:()=>false});
  events.emit('shell',shell);
  events.emit('end',shell);
  assert.equal((workers[0] as any).options.workerData.buildInputs.preprocessorPath,undefined);
});

test('ordinary Tasks do not run a preprocessor on compiler metadata left by an unrelated command',()=>{
  const {events,workers,task}=observer();
  Object.assign(task.execution.task,{execution:{commandLine:'echo done'}});
  events.emit('start',task);
  events.emit('exit',task);
  assert.equal((workers[0] as any).options.workerData.buildInputs.preprocessorPath,undefined);
});

test('a direct GNU Make executable is recognized even when the command is an absolute path',()=>{
  const {events,workers,shell}=observer();
  shell.execution.commandLine.value='/usr/bin/gnumake -j5';
  events.emit('shell',shell);
  events.emit('end',shell);
  assert.equal(workers.length,1);
  const request=(workers[0] as any).options.workerData.buildInputs;
  assert.equal(request.event,'success');
  assert.equal(request.preprocessorPath,process.platform==='win32' ? undefined : process.env.PATH);
});

function makeObserver(){
  const readers: PassThrough[]=[];
  const fake={
    spawn(){
      const stdout=new PassThrough();
      readers.push(stdout);
      return Object.assign(new EventEmitter(),{stdout,stdin:new PassThrough(),exitCode:null});
    },
    execFile(_bin:string,_args:string[],_opts:unknown,callback:Function){callback(null,{stdout:''});}
  };
  const o=observer(fake);
  Object.assign(o.shell.terminal,{processId:Promise.resolve(10)});
  return {...o,readers};
}

test('the final compiler reply may follow shell exit and must merge with printed commands',async()=>{
  const {events,workers,shell,readers}=makeObserver();
  Object.assign(shell.execution,{read:async function*(){ yield 'gcc -DPRINT=1 -c a.c -o a.o\n'; }});
  events.emit('shell',shell);
  await new Promise(resolve=>setImmediate(resolve));
  events.emit('end',shell);
  readers[0].end('ready\n31 gcc -DSAMPLE=1 -c a.c -o a.o\n32 gcc -c b.c -o b.o\n');
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(workers.length,1);
  assert.deepEqual(Array.from((workers[0] as any).options.workerData.buildInputs.commands),
    ['gcc -DPRINT=1 -c a.c -o a.o','gcc -c b.c -o b.o']);
});

test('late compiler replies from an earlier build cannot replace a later build',async()=>{
  const {events,workers,shell,readers}=makeObserver();
  for(let n=0;n<2;n++) {
    events.emit('shell',shell);
    await new Promise(resolve=>setImmediate(resolve));
    events.emit('end',shell);
  }
  readers[1].end('42 gcc -c now.c -o now.o\n');
  readers[0].end('41 gcc -c prev.c -o prev.o\n');
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(workers.length,1);
  assert.deepEqual(Array.from((workers[0] as any).options.workerData.buildInputs.commands),['gcc -c now.c -o now.o']);
});

test('a stalled helper cannot block a successful build or append to its published commands',async()=>{
  const {events,workers,shell,readers}=makeObserver();
  events.emit('shell',shell);
  await new Promise(resolve=>setImmediate(resolve));
  readers[0].write('ready\n31 gcc -c a.c -o a.o\n');
  events.emit('end',shell);
  await new Promise(resolve=>setTimeout(resolve,160));
  assert.equal(workers.length,1);
  readers[0].end('32 gcc -c late.c -o late.o\n');
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(Array.from((workers[0] as any).options.workerData.buildInputs.commands),['gcc -c a.c -o a.o']);
});

test('a failed or cancelled build discards any in-flight compiler replies',async()=>{
  const {events,workers,shell,readers}=makeObserver();
  events.emit('shell',shell);
  await new Promise(resolve=>setImmediate(resolve));
  events.emit('end',{...shell,exitCode:2});
  readers[0].end('42 gcc -c failed.c -o failed.o\n');
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(workers.length,0);
});

test('automatically shows the gap, opens the exact source and output list and clears only after recovery',()=>{
  const {events,workers,task,badge,report}=observer();
  const row={source:'src/item.c',object:'build/debug/item.o',stamp:'1'};
  const publish=(matched:number)=>{
    events.emit('start',task);events.emit('exit',task);
    workers.at(-1)!.emit('message',{decision:'captured',files:[row.source],target:'build/app.elf',basis:'map',
      compilation:[matched?{...row,argv:['gcc']}:row],commandAudit:{expected:1,matched,fresh:1,freshMatched:matched,
        missing:matched?[]:[{source:row.source,object:row.object,fresh:true}]}});
  };
  publish(0);
  assert.equal(badge.visible,true);
  assert.match(badge.text,/0\/1/);
  assert.equal(badge.command,'dynsight.showBuildInputs');
  events.emit(badge.command);
  assert.match(report(),/0\/1 fresh/);
  assert.match(report(),/src\/item.c → build\/debug\/item.o/);
  events.emit('start',task);events.emit('exit',{...task,exitCode:1});
  assert.equal(badge.visible,true);
  assert.match(badge.tooltip,/previous/i);
  publish(1);
  assert.equal(badge.visible,false);
});

test('a healthy no-op stays quiet and a retained inventory does not claim current coverage',()=>{
  const {events,workers,task,badge,report}=observer();
  events.emit('start',task);events.emit('exit',task);
  workers[0].emit('message',{decision:'reused',target:'app.elf',files:['a.c'],basis:'map',
    compilation:[{source:'a.c',object:'a.o',argv:['gcc']}],
    commandAudit:{expected:1,matched:1,fresh:0,freshMatched:0,missing:[]}});
  assert.equal(badge.visible,false);
  events.emit('dynsight.showBuildInputs');
  assert.match(report(),/Matched compiler commands 1\/1 · no fresh C objects/);
  assert.equal(report().match(/1\/1/g)?.length,1);
  events.emit('start',task);events.emit('exit',{...task,exitCode:1});
  events.emit('dynsight.showBuildInputs');
  assert.match(report(),/command coverage unknown/);
  assert.match(report(),/last successful build only/);
});

test('the command report includes verified local archive sources and headers in the same totals',()=>{
  const {events,workers,task,report}=observer();
  events.emit('start',task);events.emit('exit',task);
  workers[0].emit('message',{decision:'captured',target:'app.elf',files:['a.c','a.h'],basis:'map',
    libraryFiles:['lib/b.c','lib/b.h'],compilation:[{argv:['gcc']},{argv:['gcc']}],
    commandAudit:{expected:2,matched:2,fresh:2,freshMatched:2,missing:[]}});
  events.emit('dynsight.showBuildInputs');
  assert.match(report(),/C 2 · Headers 2/);
  assert.match(report(),/Matched compiler commands 2\/2/);
});

test('direct CMake builds and Ninja expose an independent, scoped compiler sample',async()=>{
  for(const text of ['cmake --build build -j4','/usr/bin/ninja -C out']){
    const {events,workers,shell,readers}=makeObserver();
    shell.execution.commandLine.value=text;
    events.emit('shell',shell);
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(readers.length,1);
    events.emit('end',shell);
    readers[0].end('ready\n42 gcc -DFLAG -c b.c -o b.o\n');
    await new Promise(resolve=>setImmediate(resolve));
    const req=(workers[0] as any).options.workerData.buildInputs;
    assert.deepEqual(Array.from(req.ninjaCommands),['gcc -DFLAG -c b.c -o b.o']);
    assert.deepEqual(Array.from(req.commands),[]);
  }
  const {events,shell,readers}=makeObserver();
  shell.execution.commandLine.value='cmake -S . -B build';
  events.emit('shell',shell); events.emit('end',shell);
  assert.equal(readers.length,0);
});

test('estimated flags stay visible as provisional even when all objects can be indexed',()=>{
  const {events,workers,task,badge,report}=observer();
  events.emit('start',task);events.emit('exit',task);
  workers[0].emit('message',{decision:'captured',files:['z.c'],target:'app',basis:'map',
    compilation:[{source:'z.c',object:'z.o',origin:'peer',argv:['gcc']}],
    commandAudit:{expected:1,matched:0,fresh:1,freshMatched:0,missing:[],estimated:1}});
  assert.equal(badge.visible,true);
  assert.match(badge.text,/1 estimated/);
  events.emit('dynsight.showBuildInputs');
  assert.match(report(),/Estimated.*z.c → z.o/);
  assert.match(report(),/Matched compiler commands 0\/1/);
});

test('the report separates per-file estimates from observed commands without printing macro values',()=>{
  const {events,workers,task,report}=observer();
  events.emit('start',task);events.emit('exit',task);
  workers[0].emit('message',{decision:'captured',files:['one.c','two.c'],target:'app',basis:'map',
    compilation:[{source:'one.c',object:'one.o',origin:'define',argv:['gcc','-DTAG=private']},
      {source:'two.c',object:'two.o',origin:'include',argv:['gcc','-Igen']}],
    commandAudit:{expected:2,matched:0,fresh:2,freshMatched:0,missing:[],estimated:2}});
  events.emit('dynsight.showBuildInputs');
  assert.match(report(),/Estimated.*-D.*one.c → one.o/);
  assert.match(report(),/Estimated.*-I.*two.c → two.o/);
  assert.doesNotMatch(report(),/private/);
});
