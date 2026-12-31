import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildSync } from 'esbuild';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';

function observer() {
  const workers: EventEmitter[] = [], events = new EventEmitter();
  const listen = (key: string) => (f: (...args: unknown[]) => void) => events.on(key,f);
  const folder = {uri:{scheme:'file', fsPath:'/p', toString:()=>'file:///p'}};
  const vscode = {
    workspace:{ isTrusted:true, workspaceFolders:[folder], getWorkspaceFolder:()=>folder, getConfiguration:()=>({}),
      onDidChangeWorkspaceFolders:listen('folders'), onDidChangeConfiguration:listen('config'),
      createFileSystemWatcher:()=>({onDidChange:listen('file'), onDidCreate:listen('file')}) },
    RelativePattern:class {}, commands:{registerCommand:()=>{}},
    tasks:{onDidStartTask:listen('start'),onDidEndTask:listen('cancel'),onDidEndTaskProcess:listen('exit')},
    window:{onDidStartTerminalShellExecution:listen('shell'),onDidEndTerminalShellExecution:listen('end'),
      onDidCloseTerminal:listen('close')}
  };
  class Worker extends EventEmitter {
    constructor(_:string,options:any) { super(); (this as any).options=options; workers.push(this); }
    terminate() {}
  }
  const module = {exports:{} as any}, req = createRequire(process.cwd() + '/package.json');
  const bundle = buildSync({entryPoints:['src/build-input-service.ts'], platform:'node', bundle:true,
    format:'cjs', write:false, external:['vscode']}).outputFiles[0].text;
  runInNewContext(bundle, { module, setTimeout, clearTimeout, process, require:(id:string) =>
    id==='vscode' ? vscode : id==='node:worker_threads' ? {Worker} : req(id) });
  const results = module.exports.registerBuildInputs({subscriptions:[],extensionPath:'/x'}, {});
  const task = {execution:{task:{scope:folder}}, exitCode:0};
  const shell = {execution:{cwd:folder.uri,commandLine:{value:'make all'}},terminal:{},exitCode:0};
  return {results, events, workers, task, shell, workspace:vscode.workspace};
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
