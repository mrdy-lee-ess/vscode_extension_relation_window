import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildSync } from 'esbuild';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';
import { buildFixture } from './build-fixtures';

const require = createRequire(process.cwd() + '/package.json');
function buildService(files: Record<string, string>, folders = ['file:///p']) {
  const bundle = buildSync({ entryPoints: ['src/build-service.ts'], bundle: true, write: false, platform: 'node', format: 'cjs', external: ['vscode', 'web-tree-sitter'] }).outputFiles[0].text;
  const f = buildFixture(files), commands = new Map<string, Function>(), saved = new Map();
  const disposable = { dispose() {} }, emitter = { event: () => disposable, fire() {} };
  const uri = (value: string) => ({ toString: () => value, path: new URL(value).pathname });
  let applied: any;
  const exclude = ['**/build/**'];
  const previews: string[] = [], picks: any[][] = [], reads: string[] = [];
  const workspace = { ready: Promise.resolve(), sourceFiles: new Map([['file:///p/App/a.c', { uri: 'file:///p/App/a.c' }]]), changed: emitter,
    get buildSourceUris() { return [...this.sourceFiles.keys()]; }, setBuildInitializer() {},
    buildPending:false,setBuildProfile: async (profile: unknown) => { if(profile)assert.equal(workspace.buildPending,true,'AI stays pending while a selected configuration is refreshed');workspace.buildPending=false;applied = profile; } };
  const vscode = { FileType: { File: 1, Directory: 2, SymbolicLink: 64 }, Uri: { parse: uri },
    workspace: { workspaceFolders: folders.map((name, index) => ({ uri: uri(name), name, index })),
      getConfiguration: () => ({ get: (key: string, fallback: unknown) => key === 'exclude' ? exclude : fallback }),
      onDidChangeConfiguration: () => disposable, onDidChangeWorkspaceFolders: () => disposable,
      createFileSystemWatcher: () => ({ ...disposable, onDidCreate: () => disposable, onDidChange: () => disposable, onDidDelete: () => disposable }),
      fs: {
        stat: async (value: ReturnType<typeof uri>) => {
          const text = f.texts.get(value.toString());
          if (text === undefined) throw Object.assign(new Error('missing'), { code: 'FileNotFound' });
          return { type: 1, size: Buffer.byteLength(text) };
        },
        readFile: async (value: ReturnType<typeof uri>) => { reads.push(value.toString()); const text = f.texts.get(value.toString()); if (text === undefined) throw Object.assign(new Error('missing'), { code: 'FileNotFound' }); return Buffer.from(text); },
        readDirectory: async (value: ReturnType<typeof uri>) => (await f.fs.list(value.toString())).map(e => [decodeURIComponent(e.uri.split('/').pop()!), e.kind === 'file' ? 1 : 2]) },
      openTextDocument: async (options:{content:string}) => {previews.push(options.content);return{};} },
    window: { showQuickPick: async (choices: any[]) => { picks.push(choices); return choices.find(choice => choice.entry); }, showTextDocument: async () => {}, showErrorMessage: async () => {} },
    commands: { registerCommand: (name: string, handler: Function) => { commands.set(name, handler); return disposable; } } };
  const module = { exports: {} as any };
  runInNewContext(bundle, { module, exports: module.exports, Buffer, URL, process, performance, __dirname: process.cwd() + '/src', setTimeout, clearTimeout, require: Object.assign((name: string) => name === 'vscode' ? vscode : require(name), { resolve: require.resolve }) });
  const context = { subscriptions: [], workspaceState: { get: (key: string) => saved.get(key), update: async (key: string, value: unknown) => saved.set(key, value) } };
  const service = module.exports.registerBuildConfigurations(context, workspace);
  return { service, commands, saved, vscode, previews, picks, reads, exclude, get applied() { return applied; }, get label() { return (workspace as any).buildStatus.label as string; } };
}

for (const kind of ['make', 'compilation-database']) test(`${kind}: discovery stays read-only and selection applies only a proven entry`, async () => {
  const h = buildService(kind==='make' ? { Makefile: 'CC=gcc\na.o: App/a.c\n\t$(CC) -DMODE=1 -c $<' }
    : { 'compile_commands.json': JSON.stringify([{directory:'/p',file:'App/a.c',arguments:['gcc','-DMODE=1','-c','App/a.c']}]) });
  const { service, commands, saved, vscode, previews } = h;
  try {
    await service.ready; assert.equal(h.applied, undefined); assert.equal(saved.size, 0);
    assert.match(h.label,/No build selected/);
    await commands.get('dynsight.selectBuildConfiguration')!();
    assert.equal((h.applied as any).units[0].sourceUri, 'file:///p/App/a.c');
    assert.equal((h.applied as any).entry.dialect,kind);
    assert.equal((h.applied as any).units[0].macroActions[0].replacement, '1');
    const fingerprint = (h.applied as any).fingerprint;
    h.exclude[0] = 'build';
    await service.refresh(true);
    assert.equal((h.applied as any).fingerprint, fingerprint, 'shortening a folder rule preserves the build cache');
    assert.equal(saved.size, 1);
    const reads = h.reads.length; await service.refresh(); assert.equal(h.reads.length, reads);
    const previousPreviews=previews.length;vscode.workspace.workspaceFolders=[];
    await commands.get('dynsight.refreshBuildConfiguration')!();
    assert.equal(h.applied,undefined);assert.equal(previews.length,previousPreviews,'an unavailable selection does not preview the old build');
  } finally { service.dispose(); }
});

const gnuMap = `Discarded input sections
 .text          0x00000000 0x80 out/obj/a53/service.o
                0x00000010 report
Linker script and memory map

LOAD out/obj/task.o
LOAD out/obj/sdk/service.o
 .text          0x00001000 0x10 out/obj/task.o
                0x00001002 run
 .text.report
                0x00002000 0x40 out/obj/sdk/service.o
                0x00002004 report
OUTPUT(out/app elf32-littlearm)
`;

async function mapHarness(root = 'file:///p') {
  const bundle = buildSync({ entryPoints: ['src/link-map.ts'], bundle: true, write: false, platform: 'node', format: 'cjs', external: ['vscode'] }).outputFiles[0].text;
  const f = buildFixture({ 'out/app.map': gnuMap, 'out/web.js.map': '{}', 'out/other.map': 'not a linker map',
    'out/obj/task.d': 'out/obj/task.o: \\\n platform/task.c include/a.h',
    'out/obj/sdk/service.d': 'out/obj/sdk/service.o: /work/m7/sdk/service.c include/service.h' });
  if (root !== 'file:///p') for (const [key, value] of [...f.texts]) {
    f.texts.delete(key); f.texts.set(key.replace('file:///p',root), value);
  }
  const sources = ['platform/task.c','m7/sdk/service.c','a53/sdk/service.c','unit/main.c','tests/stage.c'].map(p => root + '/' + p);
  const candidates = sources.slice(1).map((uri,id) => ({ id, name:'report', kind:'function', storage:'global', definition:true, location:{uri,line:11} }));
  const uri = (value: string) => ({ toString: () => value, path:new URL(value).pathname });
  const folder = { uri:uri(root), name:'p' }, saved = new Map(), times = new Map<string,number>();
  const disposable = { dispose() {} }, listen = () => disposable;
  const watchers = new Map<string,(file:ReturnType<typeof uri>)=>void>();
  let edited = (_event:{document:{uri:string;isDirty?:boolean}}) => {}, savedDocument = (_document:{uri:string}) => {}, closed = savedDocument;
  let opened = (_document:{uri:string;isDirty:boolean}) => {};
  const workspace = { workspaceFolders:[folder], textDocuments:[] as any[], onDidChangeWorkspaceFolders:listen,
    onDidChangeTextDocument:(fn:typeof edited)=>{edited=fn;return disposable;},
    onDidOpenTextDocument:(fn:typeof opened)=>{opened=fn;return disposable;},
    onDidSaveTextDocument:(fn:typeof savedDocument)=>{savedDocument=fn;return disposable;},
    onDidCloseTextDocument:(fn:typeof closed)=>{closed=fn;return disposable;},
    getWorkspaceFolder: (u:any) => u.toString().startsWith(root + '/') ? folder : undefined,
    asRelativePath: (u:any) => u.toString().slice(root.length + 1),
    findFiles: async (_glob:string, exclude:unknown) => exclude === null ? [...f.texts.keys()].filter(s=>s.endsWith('.map')).map(uri) : [],
    createFileSystemWatcher: (glob:string) => ({...disposable,onDidChange:listen,onDidCreate:listen,
      onDidDelete: (fn:(file:ReturnType<typeof uri>)=>void) => { watchers.set(glob,fn); return disposable; } }),
    fs: { stat: async (u:any) => {
      if (!f.texts.has(u.toString()) && !sources.includes(u.toString())) throw new Error('missing');
      return { size:f.texts.get(u.toString())?.length ?? 1, mtime:times.get(u.toString()) ?? 1000 };
    }, readFile: async (u:any) => Buffer.from((await f.fs.readText(u.toString()))!) } };
  const vscode = { workspace, Uri:{ parse:uri }, RelativePattern: class {}, window:{ showOpenDialog:async()=>[uri('file:///p/out/app.map')] } };
  const module = {exports:{} as any};
  runInNewContext(bundle, {module,exports:module.exports,Buffer,URL,process,setTimeout,clearTimeout,
    require:(name:string)=>name==='vscode'?vscode:require(name)});
  const context = {subscriptions:[] as any[],workspaceState:{get:(key:string)=>saved.get(key),update:async(key:string,v:any)=>saved.set(key,v)}};
  let sourceChanged = (_reason?:string) => {};
  const listeners = new Set<()=>void>();
  let included:ReadonlySet<string> = new Set(), inputs:ReadonlySet<string> = new Set();
  const index = { ready:Promise.resolve(), buildSourceUris:sources, generation:1,
    setLinkedSources(uris:ReadonlySet<string>, extra?:ReadonlySet<string>) { included=uris; inputs=extra ?? new Set(); },
    changed:{ event(fn:()=>void) { listeners.add(fn); return { dispose:()=>listeners.delete(fn) }; },
      fire() { for (const fn of listeners) fn(); } },
    sourceChanged:{ event(fn:typeof sourceChanged) { sourceChanged=fn; return disposable; } } };
  const start = () => module.exports.registerLinkMaps(context,index);
  const service = start();
  await service.ready;
  return { ...f, candidates, sources, times, workspace, service, start, index, sourceChanged, edited, savedDocument, closed, opened,
    get included() { return [...included].sort(); },
    get inputs() { return [...inputs].sort(); },
    async verified() {
      if (!service.status.verifying && !service.status.scanning) return;
      await new Promise<void>(resolve=>{
        const listener=index.changed.event(()=>{ if(!service.status.verifying && !service.status.scanning){listener.dispose();resolve();} });
      });
    },
    deleted:(path:string) => watchers.get('**/*.[dD]')?.(uri(path)), match:() => service.match(sources[0],candidates) };
}

test('MAP publishes only verified .d sources before the first editor or graph query',async()=>{
  const h=await mapHarness();
  try {
    assert.deepEqual(h.included,h.sources.slice(0,2).sort());
    assert.equal(h.service.status.linkedSources,2);
    assert.equal(h.service.status.linkedSymbols,2);
    assert.equal(h.service.status.verificationIssue,undefined);
    const status=h.service.status;
    for(let i=0;i<10;i++)h.index.changed.fire();
    assert.equal(h.service.status,status,'unrelated notifications keep current evidence');
    h.times.set(h.sources[0],2000);
    const pending=h.service.scan();
    assert.deepEqual(h.included,[],'rescan revokes old evidence immediately');
    await pending;
    assert.deepEqual(h.included,[h.sources[1]]);
    assert.equal(h.service.status.linkedSources,1);
    assert.equal(h.service.status.linkedSymbols,1);
    assert.match(h.service.status.verificationIssue,/\.d|stale/i);
    const disabled=h.service.select('off');
    assert.deepEqual(h.included,[],'disabling MAP need not wait for persisted settings');
    await disabled;
    assert.equal(h.service.status.linkedSources,undefined);
  } finally { h.service.dispose(); }
});

test('MAP withdraws stale membership and refreshes without a graph query', {timeout:5000}, async()=>{
  const h=await mapHarness(), dep='file:///p/out/obj/sdk/service.d';
  try {
    const dirty={uri:h.sources[0],isDirty:true};
    h.workspace.textDocuments.push(dirty);
    h.sourceChanged('editor-change');
    assert.ok(!h.included.includes(dirty.uri));
    assert.equal(h.service.status.verifying,true);
    await h.verified();
    assert.deepEqual(h.included,[h.sources[1]]);
    dirty.isDirty=false;
    h.sourceChanged('editor-close');
    await h.verified();
    assert.deepEqual(h.included,h.sources.slice(0,2).sort());
    h.sources.push('file:///p/work/m7/sdk/service.c');
    h.index.generation++;
    h.index.changed.fire();
    assert.ok(!h.included.includes(h.sources[1]));
    await h.verified();
    assert.deepEqual(h.included,[h.sources[0]],'ambiguous source removed');
    h.sources.pop();
    h.index.generation++;
    h.index.changed.fire();
    await h.verified();
    assert.equal(h.service.status.linkedSymbols,2);
    h.texts.delete(dep);
    h.deleted(dep);
    assert.ok(!h.included.includes(h.sources[1]));
    await h.verified();
    assert.deepEqual(h.included,[h.sources[0]]);
    assert.equal(h.service.status.linkedSymbols,1);
  } finally { h.service.dispose(); }
  assert.deepEqual(h.included,[]);
  assert.equal(await h.service.graphLinks(),undefined);
  assert.equal(h.service.status.linkedSources,undefined);
});

test('a source revision supersedes in-flight .d verification even when the MAP is unchanged', {timeout:5000}, async()=>{
  const h=await mapHarness();
  let release!:()=>void, started!:()=>void;
  const verifying=new Promise<void>(resolve=>{started=resolve;});
  const blocked=new Promise<void>(resolve=>{release=resolve;});
  try {
    const stat=h.workspace.fs.stat;
    h.workspace.fs.stat=async uri=>{
      const result=await stat(uri);
      if(uri.toString()===h.sources[1]){ started(); await blocked; }
      return result;
    };
    const scan=h.service.scan();
    await verifying;
    h.times.set(h.sources[1],2000);
    h.index.generation++;
    h.index.changed.fire();
    release(); await scan;
    await h.verified();
    assert.deepEqual(h.included,[h.sources[0]]);
    assert.equal(h.service.status.linkedSources,1);
  } finally { release(); h.service.dispose(); }
});

test('rapid source revisions share the MAP I/O limit and skip superseded batches', {timeout:5000}, async()=>{
  const h=await mapHarness();
  let release!:()=>void, started!:()=>void;
  const firstBatch=new Promise<void>(resolve=>{started=resolve;});
  const blocked=new Promise<void>(resolve=>{release=resolve;});
  try {
    const sections=Array.from({length:32},(_,i)=>{
      h.sources.push(`file:///p/lib/x${i}.c`);
      h.texts.set(`file:///p/out/obj/x${i}.d`,`out/obj/x${i}.o: lib/x${i}.c`);
      return ` .text 0x3000 0x8 out/obj/x${i}.o\n`;
    });
    h.texts.set('file:///p/out/app.map',gnuMap.replace('OUTPUT(',sections.join('')+'OUTPUT('));
    await h.service.scan();
    const expected=h.included, stat=h.workspace.fs.stat;
    assert.equal(expected.length,34);
    let running=0, peak=0, total=0;
    h.workspace.fs.stat=async uri=>{
      if(!uri.toString().endsWith('.c')) return stat(uri);
      peak=Math.max(peak,++running);
      if(++total===16) started();
      await blocked;
      running--;
      return stat(uri);
    };
    function refresh() {
      h.index.generation++;
      h.index.changed.fire();
      return h.service.graphLinks();
    }
    const old=refresh();
    await firstBatch;
    const superseded=refresh(), latest=refresh();
    await new Promise(resolve=>setImmediate(resolve));
    release();
    assert.equal(await old,undefined);
    assert.equal(await superseded,undefined);
    assert.deepEqual([...(await latest).sources].sort(),expected);
    await h.verified();
    assert.deepEqual(h.included,expected);
    assert.equal(peak,16,'only one batch is active across all revisions');
    assert.equal(total,16+expected.length,'only the current revision finishes its scan');
  } finally { release(); h.service.dispose(); }
});

test('a match started during verification accepts the same evidence and revokes a stale source', async()=>{
  const h=await mapHarness();
  try {
    let pending:ReturnType<typeof h.match> | undefined;
    const listener=h.index.changed.event(()=>{
      if(h.service.status.verifying && !pending) pending=h.match();
    });
    await h.service.scan();
    assert.equal((await pending)?.symbol,h.candidates[0],'publishing counts preserves an in-flight editor lookup');
    pending=undefined;
    const stat=h.workspace.fs.stat;
    let calls=0;
    h.workspace.fs.stat=async uri=>{
      if(uri.toString()===h.sources[0] && ++calls===2) h.times.set(h.sources[0],2000);
      return stat(uri);
    };
    await h.service.scan();
    assert.equal((await pending)?.symbol,undefined);
    listener.dispose();
    assert.ok(!h.included.includes(h.sources[0]),'the final editor check observed a newer source');
    await h.verified();
    assert.deepEqual(h.included,[h.sources[1]]);
  } finally { h.service.dispose(); }
});

test('dirty MAP and dependency edits revoke membership before their file watchers fire', {timeout:5000}, async()=>{
  const h=await mapHarness(), dep='file:///p/out/obj/sdk/service.d', map='file:///p/out/app.map';
  try {
    const dirty={uri:dep,isDirty:true};
    h.workspace.textDocuments.push(dirty);
    h.edited({document:dirty});
    assert.ok(!h.included.includes(h.sources[1]));
    await h.verified();
    assert.deepEqual(h.included,[h.sources[0]]);
    dirty.isDirty=false;
    h.savedDocument(dirty);
    await h.verified();
    assert.equal(h.service.status.linkedSources,2);
    const changed={uri:map,isDirty:true};
    h.workspace.textDocuments.push(changed);
    h.edited({document:changed});
    assert.deepEqual(h.included,[]);
    await h.verified();
    assert.equal(h.service.status.linkedSources,0);
    assert.match(h.service.status.verificationIssue,/unsaved/i);
    h.workspace.textDocuments.length=0;
    h.closed(changed);
    await h.verified();
    assert.equal(h.service.status.linkedSources,2,'discarding edits restores the saved MAP');
    h.texts.set(map,gnuMap.replace(' .text          0x00001000',' .debug_info    0x00001000'));
    h.times.set(map,2000);
    h.savedDocument(changed);
    assert.deepEqual(h.included,[]);
    await h.verified();
    assert.deepEqual(h.included,[h.sources[1]],'saving a different MAP reloads its sections');
  } finally { h.service.dispose(); }
});

test('stale evidence detected by navigation immediately revokes MAP membership', {timeout:5000}, async()=>{
  const h=await mapHarness();
  try {
    h.times.set(h.sources[0],2000);
    assert.equal((await h.match())?.symbol,undefined);
    assert.ok(!h.included.includes(h.sources[0]));
    await h.verified();
    assert.deepEqual(h.included,[h.sources[1]]);
    h.times.set('file:///p/out/app.map',2000);
    assert.equal(await h.service.graphLinks(),undefined);
    assert.deepEqual(h.included,[]);
  } finally { h.service.dispose(); }
});

test('restoring an unsaved source after startup invalidates membership even without a content edit', {timeout:5000}, async()=>{
  const h=await mapHarness();
  try {
    const dirty={uri:h.sources[0],isDirty:true};
    h.workspace.textDocuments.push(dirty);
    h.opened(dirty);
    assert.ok(!h.included.includes(dirty.uri));
    await h.verified();
    assert.deepEqual(h.included,[h.sources[1]]);
    dirty.isDirty=false;
    h.edited({document:dirty});
    await h.verified();
    assert.deepEqual(h.included,h.sources.slice(0,2).sort());
  } finally { h.service.dispose(); }
});

test('MAP graph shares live translation units with the editor and keeps earlier dependency watches',async()=>{
  const h=await mapHarness(), dep='file:///p/out/obj/task.d';
  try {
    h.texts.set('file:///p/out/app.map',gnuMap.replace('0x00001002 run','').replace('OUTPUT(',
      ' .text 0x3000 0x8 out/obj/main.o\n  0x3000 start\nOUTPUT('));
    h.texts.set('file:///p/out/obj/main.d','out/obj/main.o: unit/main.c');
    const reads=h.reads.length;
    await h.service.scan();
    const links=await h.service.graphLinks();
    assert.ok(links,'the selected MAP supplies graph evidence');
    assert.equal(links.root,'file:///p');
    assert.deepEqual([...links.sources].sort(),[h.sources[0],h.sources[1],h.sources[3]].sort(),'includes static-only caller');
    assert.deepEqual(new Map(links.symbols),new Map([['report',h.sources[1]],['start',h.sources[3]]]));
    assert.equal((await h.match()).symbol,h.candidates[0]);
    assert.equal((await h.service.match(h.sources[3],h.candidates)).symbol,h.candidates[0]);
    await h.service.graphLinks();
    assert.equal(h.reads.slice(reads).filter(uri=>uri===dep).length,1,'one read per MAP scan');
    assert.ok(!h.reads.some(uri=>uri.endsWith('.c')));
    const status=h.service.status;
    h.texts.delete(dep); h.deleted(dep);
    assert.notEqual(h.service.status,status);
    assert.ok(!(await h.service.graphLinks()).sources.includes(h.sources[0]));
    await h.service.select('off');
    assert.equal(await h.service.graphLinks(),undefined);
  } finally { h.service.dispose(); }
});

test('MAP graph drops dirty, stale, ambiguous and out-of-scope sources when evidence changes',async()=>{
  const h=await mapHarness(), dep='file:///p/out/obj/sdk/service.d', map='file:///p/out/app.map';
  try {
    const target=async()=>new Map((await h.service.graphLinks())?.symbols).get('report');
    assert.equal(await target(),h.sources[1]);
    for(const uri of [h.sources[1],dep,map]){
      const status=h.service.status;
      h.workspace.textDocuments.push({uri,isDirty:true});
      if(uri===h.sources[1]) h.sourceChanged(); else h.edited({document:{uri}});
      assert.notEqual(h.service.status,status,uri);
      assert.equal(await target(),undefined,uri);
      h.workspace.textDocuments.length=0;
      assert.equal(await target(),h.sources[1]);
    }
    h.times.set(h.sources[1],2000);
    const status=h.service.status;
    h.sourceChanged();
    assert.notEqual(h.service.status,status);
    assert.equal(await target(),undefined);
    h.times.clear();
    h.sources.push('file:///other/m7/sdk/service.c'); h.index.generation++;
    assert.equal(await target(),h.sources[1]);
    h.sources.push('file:///p/work/m7/sdk/service.c'); h.index.generation++;
    assert.equal(await target(),undefined);
    h.sources.pop(); h.index.generation++;
    assert.equal(await target(),h.sources[1]);
    h.times.set(map,2000);
    assert.equal(await h.service.graphLinks(),undefined);
  } finally { h.service.dispose(); }
});

test('absolute workspace paths in .d files must match exactly, even for a source at the root',async()=>{
  const h=await mapHarness();
  try {
    h.texts.set('file:///p/out/obj/sdk/service.d','out/obj/sdk/service.o: /p/m7/sdk/service.c');
    const exact=h.sources[1];
    h.candidates[0].location.uri=h.sources[1]='file:///p/sdk/service.c';
    await h.service.scan();
    const target=async()=>new Map((await h.service.graphLinks()).symbols).get('report');
    assert.equal(await target(),undefined,'the shorter path is not the source recorded by GCC');
    assert.equal((await h.match()).symbol,undefined);
    h.candidates[1].location.uri=h.sources[2]=exact; h.index.generation++;
    assert.equal(await target(),exact);
    assert.equal((await h.match()).symbol,h.candidates[1]);
    h.sources[0]='file:///p/task.c';
    h.texts.set('file:///p/out/obj/task.d','out/obj/task.o: /p/task.c');
    await h.service.scan();
    assert.equal((await h.match()).symbol,h.candidates[1]);
  } finally { h.service.dispose(); }
});

test('a saved dependency cannot revive old MAP evidence before the file watcher fires',async()=>{
  const h=await mapHarness(), dep='file:///p/out/obj/sdk/service.d';
  try {
    const target=async()=>new Map((await h.service.graphLinks()).symbols).get('report');
    for(const notify of [h.savedDocument, (document:{uri:string})=>h.edited({document})]) {
      h.times.clear(); await h.service.scan();
      assert.equal(await target(),h.sources[1]);
      const document={uri:dep,isDirty:true};
      h.workspace.textDocuments.push(document); h.edited({document});
      assert.equal(await target(),undefined);
      document.isDirty=false; h.times.set(dep,2000); notify(document);
      assert.equal(await target(),undefined,'newer than the selected MAP');
      assert.equal((await h.match()).symbol,undefined);
      h.workspace.textDocuments.length=0;
    }
  } finally { h.service.dispose(); }
});

test('refreshing the source list rechecks cached dependency times without polling on each graph query',async()=>{
  const h=await mapHarness(), dep='file:///p/out/obj/sdk/service.d';
  try {
    const stat=h.workspace.fs.stat, target=async()=>new Map((await h.service.graphLinks()).symbols).get('report');
    let probes=0;
    h.workspace.fs.stat=async uri=>{if(uri.toString()===dep) probes++; return stat(uri);};
    assert.equal(await target(),h.sources[1]);
    assert.equal(await target(),h.sources[1]);
    assert.equal(probes,0,'MAP discovery already verified this dependency');
    h.times.set(dep,2000); h.index.generation++;
    assert.equal(await target(),undefined);
    assert.equal(probes,1);
    assert.equal(h.reads.filter(uri=>uri===dep).length,1);
  } finally { h.service.dispose(); }
});

test('a bare .d source needs a fresh unambiguous sibling mapping for the same object tree',async()=>{
  const h=await mapHarness(), map='file:///p/out/app.map', anchor='file:///p/out/obj/ebsc/platform/task.d';
  try {
    h.sources[0]='file:///p/product/ebsc/platform/task.c';
    h.candidates[0].location.uri=h.sources[1]='file:///p/product/ebsc/service.c';
    h.sources.push('file:///p/other/platform/extra.c','file:///p/other/service.c','file:///p/sdk/lib/shared.c');
    h.texts.set(map,gnuMap.replaceAll('obj/task.o','obj/ebsc/platform/task.o').replaceAll('obj/sdk/service.o','obj/ebsc/service.o')
      .replace('OUTPUT(',' .text 0x4000 0x8 out/obj/ebsc/lib/shared.o\nOUTPUT('));
    h.texts.set('file:///p/out/obj/ebsc/lib/shared.d','out/obj/ebsc/lib/shared.o: /work/sdk/lib/shared.c');
    h.texts.set(anchor,'out/obj/ebsc/platform/task.o: platform/task.c');
    h.texts.set('file:///p/out/obj/ebsc/service.d','out/obj/ebsc/service.o: service.c service.h');
    await h.service.scan();
    assert.equal((await h.match()).symbol,h.candidates[0]);
    const target=async()=>new Map((await h.service.graphLinks()).symbols).get('report');
    assert.equal(await target(),h.sources[1]);
    h.times.set(h.sources[0],2000); h.sourceChanged();
    assert.equal(await target(),undefined,'stale anchor');
    h.times.clear(); h.sourceChanged();
    h.texts.set(map,h.texts.get(map)!.replace('OUTPUT(',' .text 0x3000 0x8 out/obj/ebsc/platform/extra.o\nOUTPUT('));
    h.texts.set('file:///p/out/obj/ebsc/platform/extra.d','out/obj/ebsc/platform/extra.o: platform/extra.c');
    await h.service.scan();
    assert.equal(await target(),undefined,'conflicting source roots');
    h.texts.set('file:///p/out/obj/ebsc/platform/extra.d','out/obj/ebsc/platform/extra.o: /p/other/platform/extra.c');
    await h.service.scan();
    assert.equal(await target(),undefined,'an absolute path still contradicts the inferred source root');
    h.texts.delete(anchor); h.deleted(anchor);
    assert.equal(await target(),undefined,'only another source tree has evidence');
  } finally { h.service.dispose(); }
});

test('very large MAPs bound graph discovery while preserving direct editor matches',async()=>{
  const h=await mapHarness();
  try {
    const extra=Array.from({length:2050},(_,i)=>' .text 0x3000 0x8 out/obj/other'+i+'.o\n').join('');
    h.texts.set('file:///p/out/app.map',gnuMap.replace('OUTPUT(',extra+'OUTPUT('));
    const reads=h.reads.length;
    await h.service.scan();
    assert.equal(await h.service.graphLinks(),undefined);
    assert.ok(!h.reads.slice(reads).some(uri=>uri.endsWith('.d')));
    assert.match(h.service.status.verificationIssue,/limit/);
    assert.deepEqual(h.included,[]);
    assert.equal((await h.match()).symbol,h.candidates[0]);
  } finally { h.service.dispose(); }
});

test('a dependency byte limit remains cached across source revisions', async()=>{
  const h=await mapHarness();
  try {
    const extra=Array.from({length:16},(_,i)=>{
      h.texts.set(`file:///p/out/obj/other${i}.d`,`out/obj/other${i}.o: lib/other${i}.c`);
      return ` .text 0x3000 0x8 out/obj/other${i}.o\n`;
    });
    h.texts.set('file:///p/out/app.map',gnuMap.replace('OUTPUT(',extra.join('')+'OUTPUT('));
    const stat=h.workspace.fs.stat;
    h.workspace.fs.stat=async uri=>{
      const result=await stat(uri);
      return uri.toString().endsWith('.d') ? {...result,size:1024*1024} : result;
    };
    await h.service.scan();
    const reads=h.reads.length;
    assert.equal(await h.service.graphLinks(),undefined);
    h.index.generation++;
    h.index.changed.fire();
    await h.verified();
    assert.equal(h.reads.length,reads,'source edits do not force another 16 MiB read');
    assert.equal((await h.match()).symbol,h.candidates[0]);
  } finally { h.service.dispose(); }
});

test('GNU MAP resolves only verified caller and target, ignoring discarded sections and web source maps',async()=>{
  const h=await mapHarness();
  assert.equal(h.service.status.active,'file:///p/out/app.map');
  assert.equal(h.service.status.files.length,2);
  assert.ok(!h.reads.some(s=>s.endsWith('.js.map')));
  assert.equal((await h.match()).symbol,h.candidates[0]);
  assert.match((await h.match()).message,/4 definitions → 1 linked · m7\/sdk\/service.c:12/);
  h.candidates[1].storage='static';
  assert.equal((await h.match())?.symbol,undefined);
  h.candidates[1].storage='global';
  h.times.set(h.sources[0],2000);
  assert.match((await h.match()).message,/newer|stale/i);
  h.times.clear();
  h.workspace.textDocuments.push({uri:h.sources[1],isDirty:true});
  assert.equal((await h.match())?.symbol,undefined);
  h.workspace.textDocuments.length=0;
  h.texts.delete('file:///p/out/obj/task.d');
  assert.equal((await h.match())?.symbol,undefined);
  h.service.dispose();
});

test('MAP conflicts, changed output, stale paths and missing evidence preserve the original choices',async()=>{
  const h=await mapHarness(), path='file:///p/out/app.map';
  h.texts.set(path,gnuMap.replace('OUTPUT(', ' .text 0x3000 0x12 out/obj/a53/service.o\n  0x3002 report\nOUTPUT('));
  await h.service.scan();
  assert.equal((await h.match())?.symbol,undefined);
  h.texts.set(path,gnuMap);
  h.texts.set('file:///p/out/obj/sdk/service.d','out/obj/sdk/service.o: sdk/service.c');
  await h.service.scan();
  assert.equal((await h.match())?.symbol,undefined,'ambiguous relative source');
  h.texts.set('file:///p/out/obj/sdk/service.d','out/obj/other.o: /work/m7/sdk/service.c');
  await h.service.scan();
  assert.equal((await h.match())?.symbol,undefined,'wrong dependency target');
  h.texts.set('file:///p/out/obj/sdk/service.d','out/obj/sdk/service.o: /work/m7/sdk/service.c');
  await h.service.scan();
  h.times.set(path,3000);
  assert.equal((await h.match())?.symbol,undefined,'changed on disk after discovery');
  h.service.dispose();
});

test('multiple MAP files need a choice, remember it, and never silently replace a missing selection',async()=>{
  const h=await mapHarness();
  h.texts.set('file:///p/out/second.map',gnuMap.replace('out/app ','out/second '));
  await h.service.scan();
  assert.equal(h.service.status.active,undefined);
  await h.service.select('file:///p/out/app.map');
  assert.equal((await h.match()).symbol,h.candidates[0]);
  h.service.dispose();
  const next=h.start(); await next.ready;
  assert.equal(next.status.active,'file:///p/out/app.map');
  h.texts.delete('file:///p/out/app.map'); await next.scan();
  assert.equal(next.status.active,undefined);
  assert.match(next.status.message,/missing|unavailable/i);
  await next.select('off'); assert.equal(next.status.active,undefined);
  await next.select('auto'); assert.equal(next.status.active,'file:///p/out/second.map');
  next.dispose();
});

test('only live code sections establish a caller and unknown MAP choices cannot change the selection',async()=>{
  const h=await mapHarness();
  try {
    const path='file:///p/out/app.map';
    await h.service.select('file:///outside/fake.map');
    assert.equal(h.service.status.active,path);
    await h.service.select('browse');
    assert.equal(h.service.status.mode,path);
    h.texts.set(path,gnuMap.replace('.text          0x00001000','.debug_info    0x00001000'));
    await h.service.scan();
    assert.equal((await h.match())?.symbol,undefined);
  } finally { h.service.dispose(); }
});

test('GNU Windows paths with spaces and CRLF retain verified source identity',async()=>{
  const h=await mapHarness();
  try {
    const win = 'C:/build folder/out';
    const paths=(s:string)=>s.replaceAll('out/',win+'/').replaceAll('/','\\').replaceAll('\n','\r\n');
    h.texts.set('file:///p/out/app.map',paths(gnuMap));
    h.texts.set('file:///p/out/obj/task.d',paths('out/obj/task.o: C:/p/platform/task.c').replace('build folder','build\\ folder'));
    h.texts.set('file:///p/out/obj/sdk/service.d',paths('out/obj/sdk/service.o: C:/p/m7/sdk/service.c').replace('build folder','build\\ folder'));
    await h.service.scan();
    assert.equal((await h.match()).symbol,h.candidates[0]);
  } finally { h.service.dispose(); }
});

test('relinking does not validate sources newer than the actual compile',async()=>{
  const h=await mapHarness();
  try {
    for (const [source, dep] of [[h.sources[0],'task'],[h.sources[1],'sdk/service']]) {
      h.times.clear();
      h.times.set('file:///p/out/obj/'+dep+'.d',600);
      h.times.set(source,800);
      assert.equal((await h.match())?.symbol,undefined,source);
    }
  } finally { h.service.dispose(); }
});

test('a missing dependency invalidates the displayed match and disabled matching skips discovery',async()=>{
  const h=await mapHarness(), path='file:///p/out/obj/task.d';
  try {
    assert.equal((await h.match()).symbol,h.candidates[0]);
    const status=h.service.status;
    h.deleted('file:///p/out/obj/unused.d');
    assert.equal(h.service.status,status);
    h.texts.delete(path); h.deleted(path);
    assert.notEqual(h.service.status,status);
    assert.equal((await h.match())?.symbol,undefined);
    const reads=h.reads.length;
    await h.service.select('off');
    await h.service.scan();
    assert.equal(h.reads.length,reads);
  } finally { h.service.dispose(); }
});

test('an incomplete second link cannot silently switch the automatic target',async()=>{
  const h=await mapHarness();
  try {
    h.texts.set('file:///p/out/second.map',gnuMap.split('OUTPUT(')[0]);
    await h.service.scan();
    assert.equal(h.service.status.active,undefined);
    await h.service.select('file:///p/out/app.map');
    assert.equal((await h.match())?.symbol,h.candidates[0]);
  } finally { h.service.dispose(); }
});

test('a workspace root filename cannot match a foreign source by basename alone',async()=>{
  const h=await mapHarness();
  try {
    h.candidates[0].location.uri=h.sources[1]='file:///p/service.c';
    h.index.generation++;
    assert.equal((await h.match())?.symbol,undefined);
  } finally { h.service.dispose(); }
});

test('an unusable selection suggests a database in its own root without reading or switching to it', async () => {
  const db = 'file:///p/compile_commands.json', script = 'file:///p/build.sh';
  const h = buildService({ 'file:///other/compile_commands.json': '[]', 'build.sh': 'sh "$(generate)"',
    'compile_commands.json': JSON.stringify(['App/a.c', 'Missing.c'].map(file => ({
      directory: '/p', file, arguments: ['arm-none-eabi-gcc', '-specs=nano.specs', '-Iinc', '-DMODE', '-c', file]
    }))) }, ['file:///other', 'file:///p']);
  const select = h.commands.get('dynsight.selectBuildConfiguration')!;
  try {
    await h.service.ready;
    h.vscode.window.showQuickPick = async choices => choices.find(c => c.entry?.entryUri === script);
    await select();
    assert.match(h.label, /No usable C commands.*compile_commands\.json/);
    assert.match(h.previews.at(-1)!, /Try .*file:\/\/\/p\/compile_commands\.json/);
    assert.equal(h.applied.entry.entryUri, script);
    h.vscode.window.showQuickPick = async choices => { h.picks.push(choices); return undefined; };
    await select();
    const suggestion = h.picks.at(-1)!.find(c => /suggested/i.test(c.detail));
    assert.equal(suggestion?.entry?.entryUri, db);
    assert.ok(!h.reads.some(uri => uri.endsWith('/compile_commands.json')));
    assert.equal([...h.saved.values()][0].entryUri, script);
    assert.equal(h.applied.entry.entryUri, script);
    h.vscode.window.showQuickPick = async () => suggestion;
    await select();
    assert.equal(h.applied.entry.entryUri, db);
    assert.match(h.label, /1 of 2 C commands usable/);
    assert.doesNotMatch(h.label, /Try/);
    assert.match(h.previews.at(-1)!, /1 of 2 C commands usable/);
    assert.match(h.previews.at(-1)!, /GCC .*nano\.specs/);
  } finally { h.service.dispose(); }
});

test('an unusable script does not suggest a database from another workspace root', async () => {
  const h = buildService({ 'file:///other/compile_commands.json': '[]', 'build.sh': 'sh "$(generate)"' }, ['file:///other', 'file:///p']);
  try {
    await h.service.ready;
    h.vscode.window.showQuickPick = async choices => choices.find(c => c.entry?.entryUri === 'file:///p/build.sh');
    await h.commands.get('dynsight.selectBuildConfiguration')!();
    assert.match(h.label, /No usable C commands/);
    assert.doesNotMatch(h.label, /Try compile_commands/);
    assert.doesNotMatch(h.previews.at(-1)!, /Try .*other/);
  } finally { h.service.dispose(); }
});

test('a usable Make target does not prompt for a database', async () => {
  const h = buildService({ Makefile: 'a.o: App/a.c\n\tgcc -DMODE=1 -c $<', 'compile_commands.json': '[]' });
  try {
    await h.service.ready;
    await h.commands.get('dynsight.selectBuildConfiguration')!();
    assert.equal(h.applied.entry.dialect, 'make');
    assert.doesNotMatch(h.label, /compile_commands\.json/);
    assert.doesNotMatch(h.previews.at(-1)!, /Try .*compile_commands\.json/);
  } finally { h.service.dispose(); }
});

test('a local specs file disables explicit GCC options without reading the file', async () => {
  const h = buildService({ Makefile: 'a.o: App/a.c\n\tgcc -specs=nano.specs -DMODE=1 -c $<', 'nano.specs': 'x'.repeat(1_048_577) });
  try {
    await h.service.ready;
    await h.commands.get('dynsight.selectBuildConfiguration')!();
    assert.match(h.label, /No usable C commands/);
    assert.match(h.previews.at(-1)!, /Local GCC specs .*file:\/\/\/p\/nano\.specs/);
    assert.ok(!h.reads.some(uri => uri.endsWith('/nano.specs')));
  } finally { h.service.dispose(); }
});

test('manual Make output selection is read on demand, with the compiler working directory visible', async () => {
  const uri = 'file:///p/App/dryrun.log';
  const h = buildService({'App/dryrun.log': 'unused\n'.repeat(155000) + 'gcc -DMODE=1 -c a.c'});
  try {
    await h.service.ready;
    assert.ok(!h.reads.includes(uri));
    h.vscode.window.showQuickPick = async choices => choices.find(c => c.label === 'Choose build entry file…');
    Object.assign(h.vscode.window, { showOpenDialog: async () => [{toString:()=>uri}] });
    Object.assign(h.vscode.workspace, { getWorkspaceFolder: () => h.vscode.workspace.workspaceFolders[0] });
    await h.commands.get('dynsight.selectBuildConfiguration')!();
    assert.equal(h.applied.entry.cwdUri, 'file:///p/App');
    assert.equal(h.applied.units.length, 1);
    assert.equal(h.applied.units[0].sourceUri, 'file:///p/App/a.c');
    assert.match(h.previews.at(-1)!, /cwd: file:\/\/\/p\/App/);
    assert.match(h.previews.at(-1)!, /dryrun\.log:155001/);
    assert.match(h.label, /1 C command usable/);
  } finally { h.service.dispose(); }
});

test('LOAD and fresh header dependencies confirm build inputs without promoting them to linked code', async()=>{
  const h=await mapHarness(), data='file:///p/platform/data.c', header='file:///p/include/a.h', spaced='file:///p/include/two%20words.h';
  try {
    h.sources.push(data,header,spaced,'file:///p/other/a.h','file:///p/fake.h','file:///p/comments.h');
    h.texts.set('file:///p/out/app.map',gnuMap.replace('LOAD out/obj/task.o','LOAD out/obj/data.o\nLOAD out/obj/task.o'));
    h.texts.set('file:///p/out/obj/data.d','out/obj/data.o: platform/data.c \\\r\n include/two\\ words.h # comments.h\ninclude/a.h: fake.h');
    await h.service.scan();
    assert.deepEqual(h.inputs,[data,header,spaced].sort());
    assert.equal(h.service.status.compiledSources,3);
    assert.equal(h.service.status.includedHeaders,2);
    assert.deepEqual(h.included,h.sources.slice(0,2).sort());
    assert.deepEqual([...(await h.service.graphLinks()).sources].sort(),h.included);
    assert.equal((await h.service.match(data,h.candidates)).symbol,undefined);
    const dirty={uri:header,isDirty:true};
    h.workspace.textDocuments.push(dirty); h.opened(dirty);
    assert.deepEqual(h.inputs,[]);
    await h.verified(); assert.deepEqual(h.inputs,[data,spaced].sort());
    h.workspace.textDocuments.length=0;
    h.closed(dirty); await h.verified(); assert.deepEqual(h.inputs,[data,header,spaced].sort());
    h.times.set(header,1001); h.times.set(data,1001); h.sourceChanged();
    await h.verified(); assert.deepEqual(h.inputs,[]);
    h.times.clear(); h.sourceChanged();
    await h.verified(); assert.deepEqual(h.inputs,[data,header,spaced].sort());
    await h.service.select('off'); assert.deepEqual(h.inputs,[]);
  } finally { h.service.dispose(); }
});

test('relative headers require a matching dependency target and a provable base directory',async()=>{
  const h=await mapHarness();
  try {
    const include='file:///p/include/a.h';
    h.sources.push(include,'file:///p/a.h','file:///p/m7/a.h','file:///p/sdk/a.h');
    const prefix='../../out/';
    h.texts.set('file:///p/out/app.map',gnuMap.replaceAll('out/',prefix));
    h.texts.set('file:///p/out/obj/task.d',prefix+'obj/task.o: /p/platform/task.c ../../include/a.h a.h ../a.h ../..///bad@domain/a.h ../..//p/m7/a.h');
    h.texts.set('file:///p/out/obj/sdk/service.d',prefix+'obj/other.o: /p/m7/sdk/service.c /p/sdk/a.h');
    await h.service.scan();
    assert.deepEqual(h.inputs,[include]);
    h.workspace.textDocuments.push({uri:'file:///p/out/obj/task.d',isDirty:true});
    await h.service.scan();
    assert.deepEqual(h.inputs,[]);
  } finally { h.service.dispose(); }
});

test('MAP accepts UNC prerequisites that exactly match the indexed workspace', async()=>{
  const root='file://server/share/p', h=await mapHarness(root);
  try {
    h.sources.push(root+'/include/a.h');
    h.texts.set(root+'/out/obj/task.d','out/obj/task.o: //server/share/p/platform/task.c //server/share/p/include/a.h');
    h.texts.set(root+'/out/obj/sdk/service.d','out/obj/sdk/service.o: //server/share/p/m7/sdk/service.c');
    await h.service.scan();
    assert.deepEqual([...(await h.service.graphLinks()).sources].sort(), h.sources.slice(0,2).sort());
    assert.deepEqual(h.inputs,[root+'/include/a.h']);
  } finally { h.service.dispose(); }
});

test('an invalid LOAD prerequisite cannot break graph verification for live code',async()=>{
  const h=await mapHarness();
  try {
    h.sources.push('file:///p/platform/data.c','file:///p/include/data.h');
    h.texts.set('file:///p/out/app.map',gnuMap.replace('LOAD out/obj/task.o','LOAD out/obj/data.o\nLOAD out/obj/task.o'));
    h.texts.set('file:///p/out/obj/data.d','out/obj/data.o: platform/data.c //bad@domain/a.h //bad[host]/a.h C://Program\\ Files/SDK/include/data.h file:///%YYinval.h include/data.h');
    await h.service.scan();
    assert.deepEqual(h.included,h.sources.slice(0,2).sort());
    assert.deepEqual([...(await h.service.graphLinks()).sources].sort(),h.included);
    assert.ok(h.inputs.includes('file:///p/include/data.h'));
  } finally { h.service.dispose(); }
});

test('a conflicting relative source and target cannot establish membership by suffix',async()=>{
  const h=await mapHarness();
  try {
    h.sources.push('file:///p/vendor/platform/data.c','file:///p/include/data.h');
    h.texts.set('file:///p/out/app.map',gnuMap.replace('LOAD out/obj/task.o','LOAD out/obj/data.o\nLOAD out/obj/task.o'));
    h.texts.set('file:///p/out/obj/data.d','out/obj/data.o: platform/data.c include/data.h');
    await h.service.scan();
    assert.deepEqual(h.inputs,[]);
    assert.deepEqual(h.included,h.sources.slice(0,2).sort());
  } finally { h.service.dispose(); }
});
