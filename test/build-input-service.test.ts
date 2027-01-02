import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildSync } from 'esbuild';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { PassThrough } from 'node:stream';
import { runInNewContext } from 'node:vm';
import { commandId } from '../src/build-script';

function observer(childProcess?:object,selectedMap?:string,include?:string[], scope?:object) {
  const workers: EventEmitter[] = [], events = new EventEmitter();
  const listen = (key: string) => (f: (...args: unknown[]) => void) => events.on(key,f);
  const folder = {uri:{scheme:'file', fsPath:'/p', toString:()=>'file:///p'}};
  const badge={text:'',tooltip:'',command:'',visible:false,show(){this.visible=true;},hide(){this.visible=false;}};
  let report='';
  const vscode = {
    Uri:{parse:(name:string)=>new URL(name).protocol==='file:' ? {scheme:'file',fsPath:new URL(name).pathname} : {scheme:'remote'}},
    StatusBarAlignment:{Left:1},
    workspace:{ openTextDocument:async({content}:{content:string})=>{report=content;}, isTrusted:true, workspaceFolders:[folder], getWorkspaceFolder:()=>folder,
      getConfiguration:():{get?:(key:string)=>unknown; inspect?:(key:string)=>unknown}=>include ? {get:(key:string)=>key==='include'?include:undefined,
        inspect:(key:string)=>key==='include'?{workspaceValue:include}:undefined} : {},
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
  const sourceChanges:string[]=[];
  const results = module.exports.registerBuildInputs({subscriptions:[],extensionPath:'/x',workspaceState:{get:()=>selectedMap},
    storageUri:include?{scheme:'file',fsPath:'/profile'}:undefined}, {sourceChanged:{fire:(kind:string)=>sourceChanges.push(kind)}}, scope);
  const task = {execution:{task:{scope:folder}}, exitCode:0};
  const shell = {execution:{cwd:folder.uri,commandLine:{value:'make all'}},terminal:{},exitCode:0};
  return {badge,report:()=>report,results, events, workers, task, shell, workspace:vscode.workspace,sourceChanges,
    selectMap:(uri:string)=>{selectedMap=uri;return results.refreshSelectedMap();}};
}

test('the local input report gives the exact selected command, verification and a safe remedy before any build',()=>{
  const script={rootUri:'file:///p',cwdUri:'file:///p',entryUri:'file:///p/build_ebsc.sh',dialect:'sh',args:[] as string[]};
  const scope={choices:()=>({}),localHeaders:()=>[],onAutomaticMode:()=>{},apply:()=>{},describe:()=> 'Workspace',selectedScript:()=>script};
  const {report,events}=observer(undefined,undefined,undefined,scope);
  events.emit('dynsight.showBuildInputs');
  assert.match(report(),/Selected command  \.\/build_ebsc\.sh\n/);
  assert.match(report(),/Working directory.*\/p/);
  assert.match(report(),/No arguments/);
  assert.match(report(),/Compiler options unverified/);
  assert.match(report(),/Edit script arguments/);
  script.args=['--clean','--debug','two words',''];
  events.emit('dynsight.showBuildInputs');
  assert.match(report(),/Selected command  \.\/build_ebsc\.sh --clean --debug "two words" ""/);
  assert.doesNotMatch(report(),/No arguments/);
});

test('local header choices are passed to the worker and cannot reuse a different scope cache',()=>{
  function build(localHeaders?:string[]){
    const scope={choices:()=>({localHeaders}),localHeaders:()=>localHeaders,onAutomaticMode:()=>{},apply:()=>{}};
    const {workers}=observer(undefined,'file:///p/out/app.map',['App'],scope);
    return (workers[0] as any).options.workerData.buildInputs;
  }
  const ordinary=build(), expanded=build(['lib/a.h']);
  assert.deepEqual(Array.from(expanded.localHeaders),['lib/a.h']);
  assert.notEqual(ordinary.cache,expanded.cache);
  assert.equal(ordinary.cache,build([]).cache);
  assert.equal(build(['lib/a.h','lib/b.h']).cache,build(['lib/b.h','lib/a.h']).cache);
});

test('reordering Include rules preserves the active selection and the build history key',()=>{
  const keys=[];
  for(const include of [['App','Lib'],['Lib','App']]){
    const {workers,events,results}=observer(undefined,'file:///p/out/app.map',include);
    keys.push((workers[0] as any).options.workerData.buildInputs.cache);
    workers[0].emit('message',{decision:'candidate',navigationOnly:'selected-map',files:['App/a.c'],target:'out/app.elf'});
    workers[0].emit('exit');
    include.reverse();
    events.emit('config',{affectsConfiguration:(key:string)=>key==='dynsight.include'});
    assert.equal(results.size,1);
    assert.equal(workers.length,1);
  }
  assert.equal(keys[0],keys[1]);
});

test('a shell task with separate quoted words identifies the selected command',()=>{
  const {workers,events,task}=observer();
  Object.assign(task.execution.task,{execution:{commandLine:undefined,command:{value:'./build_ebsc.sh'},args:['--debug',{value:'two words'}]}});
  events.emit('start',task);events.emit('exit',task);
  assert.equal((workers[0] as any).options.workerData.buildInputs.command,commandId('/p',['./build_ebsc.sh','--debug','two words']));
});

test('an unrelated task cannot interrupt a pending successful build scan',()=>{
  const {events,workers,task,shell}=observer();
  events.emit('shell',shell);events.emit('end',shell);
  Object.assign(task.execution.task,{execution:{process:'echo',args:['done']}});
  events.emit('start',task);events.emit('exit',task);
  assert.equal(workers.length,1);
});

test('an unrelated task with no build activity cannot discard a verified build on success or failure',()=>{
  for(const exitCode of [0,1]){
    const {events,workers,results,task,shell}=observer();
    events.emit('shell',shell);events.emit('end',shell);
    workers[0].emit('message',{decision:'captured',files:['a.c'],target:'app.elf',saved:10});
    workers[0].emit('exit');
    const prior=results.get('file:///p');
    Object.assign(task.execution.task,{execution:{process:'echo',args:['done']}});
    events.emit('start',task);events.emit('exit',{...task,exitCode});
    workers[1]?.emit('message',{...prior,decision:'retained',reason:'No matching successful build'});
    assert.equal(results.get('file:///p'),prior);
  }
});

test('MAP selection during a build or its worker coalesces to the last map and preserves successful scans',async()=>{
  for(const exitCode of [0,1]){
    const {events,workers,task,selectMap}=observer(undefined,'file:///p/out/a.map');
    workers[0].emit('message',{decision:'candidate',navigationOnly:'selected-map',files:['a.c'],target:'out/a.elf'});
    workers[0].emit('exit');
    events.emit('start',task);
    await selectMap('file:///p/out/b.map');
    if(exitCode===0)events.emit('exit',task);
    await selectMap('file:///p/out/c.map');
    if(exitCode===0) {
      assert.equal(workers.length,2);
      workers[1].emit('message',{decision:'captured',files:['b.c'],target:'out/b.elf',saved:42});
      workers[1].emit('exit');
    } else events.emit('exit',{...task,exitCode});
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(workers.length,2);
    if(exitCode===1)assert.equal((workers[1] as any).options.workerData.buildInputs.selectedMap,'/p/out/c.map');
  }
});

test('a failed terminal with a readable stream does not block changing the selected MAP',async()=>{
  const {workers,events,shell,selectMap}=observer(undefined,'file:///p/out/a.map');
  workers[0].emit('message',{decision:'candidate',navigationOnly:'selected-map',files:['a.c'],target:'out/a.elf'});
  workers[0].emit('exit');
  events.emit('shell',{...shell,execution:Object.assign(shell.execution,{read:async function*(){yield 'error';}})});
  events.emit('end',{...shell,exitCode:1});
  const ready=selectMap('file:///p/out/b.map');
  assert.equal(workers.length,2);
  assert.equal((workers[1] as any).options.workerData.buildInputs.selectedMap,'/p/out/b.map');
  workers[1].emit('exit');await ready;
});

test('only an explicitly selected local MAP can bootstrap navigation without a saved build',()=>{
  for(const value of [undefined,'off','auto','ssh://host/p/app.map']) assert.equal(observer(undefined,value).workers.length,0);
  const {workers}=observer(undefined,'file:///p/out/app.map');
  assert.equal(workers.length,1);
  const inputs=(workers[0] as any).options.workerData.buildInputs;
  assert.equal(inputs.event,'restore');
  assert.equal(inputs.selectedMap,'/p/out/app.map');
});

test('a user MAP switch cancels startup questions even before the initial scanner has returned',async()=>{
  const {selectMap,sourceChanges}=observer(undefined,'file:///p/out/a.map');
  await selectMap('file:///p/out/a.map');
  assert.deepEqual(sourceChanges,[]);
  await selectMap('file:///p/out/b.map');
  await selectMap('off');
  assert.deepEqual(sourceChanges,['configuration','configuration']);
});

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

test('reused terminals can announce a Task before the Task API starts it, in either UI language',()=>{
  for(const banner of [' *  Executing task: ', ' *  작업 실행 중: ']){
    const {events,workers,task,shell}=observer();
    Object.assign(task.execution.task,{execution:{process:'./build_ebsc.sh',args:['--release']}});
    shell.execution.commandLine.value=banner+'./build_ebsc.sh --release ';
    events.emit('shell',shell);events.emit('start',task);events.emit('exit',task);
    events.emit('cancel',task);events.emit('end',shell);
    assert.equal(workers.length,1);
    assert.equal((workers[0] as any).options.workerData.buildInputs.command,commandId('/p','./build_ebsc.sh --release'));
  }
});

test('an independent shell or a different Task announcement still indicates overlapping builds',()=>{
  for(const taskFirst of [true,false]) for(const text of ['./build_ebsc.sh --release',' *  Executing task: ./build_ebsc.sh --debug']){
    const {events,workers,task,shell}=observer();
    Object.assign(task.execution.task,{execution:{process:'./build_ebsc.sh',args:['--release']}});
    shell.execution.commandLine.value=text;
    if(taskFirst) events.emit('start',task);
    events.emit('shell',shell);
    if(!taskFirst) events.emit('start',task);
    events.emit('exit',task);events.emit('end',shell);
    assert.equal(workers.length,0);
  }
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
  assert.equal(results.get('file:///p').navigationOnly,'previous');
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

test('the observed script command keeps argument identity and explains a header excluded by Include',()=>{
  const {events,workers,shell,report}=observer();
  shell.execution.commandLine.value='./build_ebsc.sh "--debug"';
  events.emit('shell',shell);events.emit('end',shell);
  const request=(workers[0] as any).options.workerData.buildInputs;
  assert.equal(request.command,commandId('/p',['./build_ebsc.sh','--debug']));
  assert.notEqual(request.command,commandId('/p',['./build_ebsc.sh']));
  workers[0].emit('message',{decision:'candidate',files:['App/main.c'],blocked:1,
    blockedExamples:['common_product/include/task_category_def.h'],reason:'Incomplete dependency evidence'});
  events.emit('dynsight.showBuildInputs');
  assert.match(report(), /Blocked by settings 1/);
  assert.match(report(), /common_product\/include\/task_category_def.h/);
  assert.doesNotMatch(report(), /Allow local header/,'incomplete inventory cannot offer a local exception');
});

test('the report identifies only headers with a matching action, including permissions for the next build',async()=>{
  const header='lib/allowed.h';
  let actions:string[]=[];
  const scope={choices:()=>({}),localHeaders:()=>[],onAutomaticMode:()=>{},apply:()=>{},selectedScript:()=>undefined,
    describe:()=> 'Previous file list',adjusted:(_:unknown,data:unknown)=>data,headerActions:async()=>actions};
  const {results,events,report}=observer(undefined,undefined,undefined,scope);
  results.set('file:///p',{decision:'retained',pendingHeaderEvidence:true,files:['a.c'],blocked:2,until:0,blockedExamples:['private.h',header]});
  events.emit('dynsight.showBuildInputs');
  await new Promise(resolve=>setImmediate(resolve));
  assert.doesNotMatch(report(),/Allow local header/);
  actions=[header];
  events.emit('dynsight.showBuildInputs');
  await new Promise(resolve=>setImmediate(resolve));
  assert.match(report(),/Manage Build Index.*Allow local header.*lib\/allowed.h.*next build/i);
  assert.doesNotMatch(report(),/Allow local header.*private.h/);
});

test('cleanup is a comparison candidate; preserve the exact ordered command and the option terminator',()=>{
  for(const [args,expected] of [['--clean --debug','--debug'],['--debug --clean','--debug'],
    ['--release --local --clean','--release --local'],['-- --clean','-- --clean'],['--clean-other','--clean-other']]){
    const {events,workers,shell}=observer();
    shell.execution.commandLine.value='./build_ebsc.sh '+args;
    events.emit('shell',shell);events.emit('end',shell);
    const request=(workers[0] as any).options.workerData.buildInputs;
    assert.equal(request.command,commandId('/p','./build_ebsc.sh '+args));
    assert.equal(request.variant??request.command,commandId('/p','./build_ebsc.sh '+expected));
  }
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
