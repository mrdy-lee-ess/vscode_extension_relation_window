import { test } from 'node:test';
import { spawn as spawnProcess } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { require as requireTs } from 'tsx/cjs/api';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

function client(referenceDirectory, resourceLimits) {
  const worker = new Worker(path.resolve('dist/analysis-worker.cjs'), { workerData: { assets: path.resolve('dist'), referenceDirectory }, resourceLimits });
  let serial = 0; const pending = new Map(); let diagnostics;
  worker.on('message', message => {
    if (message.type === 'diagnostics') { diagnostics = message.diagnostics; return; }
    const request = pending.get(message.id); pending.delete(message.id);
    clearTimeout(request?.timer);
    if (message.error) request?.reject(new Error(message.error)); else request?.resolve(message.result);
  });
  worker.on('error', error => { for (const request of pending.values()) { clearTimeout(request.timer); request.reject(error); } pending.clear(); });
  const request = data => {
    const id = ++serial;
    return { id, promise: new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(new Error(`No ${data.type ?? 'analyze'} response`)); }, 5000);
      pending.set(id, { resolve, reject, timer }); worker.postMessage({ ...data, id });
    }) };
  };
  return { worker, request, get diagnostics() { return diagnostics; } };
}
const sources = [
  ['file:///main.c', 'typedef void (*CB)(void);extern CB slot;void run(void){slot();}'],
  ['file:///slot.c', 'typedef void (*CB)(void);void one(void){}void two(void){}CB slot=one;'],
  ['file:///unrelated.c', 'void unrelated(void){}']
];
async function build(connection, inputs = sources, expandMacros = false) {
  const versions = [];
  for (const [uri, text] of inputs) {
    const job = connection.request({ uri, text, skip: true, expandMacros }); await job.promise;
    versions.push([uri, job.id, -job.id]);
  }
  const derived = await connection.request({ type: 'derive', versions }).promise;
  for (const [uri, stamp] of derived.versions) versions.find(entry => entry[0] === uri)[2] = stamp;
  return versions;
}
async function temporary(run) {
  const directory = await mkdtemp(path.join(tmpdir(), 'dynsight-worker-cache-'));
  const clients = []; const spawn = (referenceDirectory, resourceLimits) => {
    const connection = client(referenceDirectory, resourceLimits); clients.push(connection); return connection;
  };
  try { await run(directory, spawn); } finally { await Promise.all(clients.map(connection => connection.worker.terminate())); await rm(directory, { recursive: true, force: true }); }
}

test('workers with a scratch directory page large declarations and macro events across edits', async () => temporary(async (directory, spawn) => {
  const pages = await mkdtemp(path.join(directory, 'pages-')), worker = spawn(pages);
  const uri = 'file:///defs.h';
  const flags = Array.from({ length: 256 }, (_, i) => '#define FLAG_' + i + ' ' + i + '\n').join('');
  for (const name of ['first', 'replacement']) {
    const text = flags + 'void ' + name + '(void){}';
    const file = await worker.request({ uri, text, skip: true }).promise;
    assert.deepEqual(file.symbols.filter(s => s.kind === 'function').map(s => s.name), [name]);
    const names = await readdir(pages);
    for (const table of ['symbols', 'preprocessor', 'directives'])
      assert.ok(names.some(entry => entry.startsWith(table + '-')), table + ' was not paged');
  }
}));

test('large disk sources preserve declarations and an inferred callback after cache restart', async () => temporary(async (directory, spawn) => {
  const filename = path.join(directory, 'large.h'), uri = pathToFileURL(filename).href;
  const text = 'int first(void) { return 1; }\n/*' + '한'.repeat(2_100_000) +
    '*/\ntypedef int (*Callback)(void);\nstatic Callback callback = first;\nint last(void) { return first() + callback(); }\n';
  await writeFile(filename, text);
  const options = { uri, skip: true, expandMacros: true, propagateCallbacks: true };
  const init = { type: 'cache-init', directory, key: 'large-header' };
  const checkSymbols = file => {
    assert.deepEqual(file.symbols.filter(s => s.kind === 'function' && s.definition).map(s => [s.name, s.location.start]),
      [['first', text.indexOf('first')], ['last', text.indexOf('last')]]);
    assert.ok(file.references.some(r => r.kind === 'call' && r.name === 'first' && r.location.start === text.lastIndexOf('first')));
  };
  const checkCallback = file => {
    const target = file.symbols.find(s => s.kind === 'function' && s.name === 'first');
    const caller = file.symbols.find(s => s.kind === 'function' && s.name === 'last');
    const calls = file.references.filter(r => r.kind === 'call' && r.callKind === 'inferred' && r.location.start === text.lastIndexOf('callback'));
    assert.deepEqual(calls.map(r => [r.name, r.targetId, r.functionId]), [['first', target.id, caller.id]]);
  };
  const first = spawn(await mkdtemp(path.join(directory, 'pages-')));
  await first.request(init).promise;
  const job = first.request({ ...options, type: 'analyze-disk' });
  const file = await job.promise;
  checkSymbols(file);
  const versions = [[uri, job.id, -job.id]];
  const derived = await first.request({ type: 'derive', versions, analyzeCallbacks: true }).promise;
  checkCallback(derived.files.find(f => f.uri === uri));
  assert.equal(first.diagnostics.callbacks.outcome, 'completed');
  versions[0][2] = derived.versions.find(([key]) => key === uri)[1];
  assert.equal((await first.request({ type: 'cache-save', versions }).promise).saved, true);
  await first.worker.terminate();
  const second = spawn(await mkdtemp(path.join(directory, 'pages-')));
  await second.request(init).promise;
  const saved = await second.request({ ...options, type: 'cache-restore' }).promise;
  assert.equal(saved.hit, true);
  checkSymbols(saved.file);
  checkCallback(saved.file);
  assert.equal(saved.file.text, text);
}));

for (const paged of [false, true]) test(`large disk headers retain a late macro, its call edge and original offsets across restart (paged=${paged})`, async () => temporary(async (directory, spawn) => {
  const header = pathToFileURL(path.join(directory, 'device.h')).href;
  const main = pathToFileURL(path.join(directory, 'main.c')).href;
  const padding = '/*' + '가'.repeat(2_000_010) + '*/\n';
  const code = padding + '#define DEVICE_CALL() run_device()\n';
  await writeFile(new URL(header), '\ufeff' + code);
  await writeFile(new URL(main), '#include "device.h"\nvoid run_device(void){} void start(void){DEVICE_CALL();}');
  const start = async () => spawn(paged ? await mkdtemp(path.join(directory, 'pages-')) : undefined);
  const first = await start();
  const init = { type: 'cache-init', directory, key: 'device' };
  await first.request(init).promise;
  const versions = [];
  for (const uri of [header, main]) {
    const request = first.request({ type: 'analyze-disk', uri, skip: true });
    const file = await request.promise;
    if (uri === header) assert.equal(file.symbols.find(s => s.name === 'DEVICE_CALL').location.start, code.indexOf('DEVICE_CALL'));
    versions.push([uri, request.id, -request.id]);
  }
  const derived = await first.request({ type: 'derive', versions }).promise;
  for (const [uri, stamp] of derived.versions) versions.find(row => row[0] === uri)[2] = stamp;
  assert.equal((await first.request({ type: 'cache-save', versions }).promise).saved, true);
  const next = await start();
  await next.request(init).promise;
  const restore = uri => next.request({ type: 'cache-restore', uri, skip: true }).promise;
  const saved = await restore(header);
  assert.equal(saved.file.text.length, code.length);
  assert.equal(saved.file.symbols.find(s => s.name === 'DEVICE_CALL').location.start, code.indexOf('DEVICE_CALL'));
  assert.ok((await restore(main)).file.references.some(r => r.name === 'run_device' && r.callKind === 'expanded'));
  if (paged) assert.equal(next.diagnostics.residentFiles, 0);
}));

test('a low-heap restart rejects an oversized navigation snapshot before recomputing the remaining callers', async () => temporary(async (directory, spawn) => {
  const init = { type: 'cache-init', directory, key: 'limited-restart' };
  const first = spawn(await mkdtemp(path.join(directory, 'writer-')));
  await first.request(init).promise;
  const header = ['file:///device.h', ' '.repeat(2_100_000) + '#define DEVICE 1\n'];
  const [main, slot] = sources;
  const versions = await build(first, [header, main, slot]);
  assert.equal((await first.request({ type: 'cache-save', versions }).promise).saved, true);
  const manifest = JSON.parse(await readFile(path.join(directory, 'manifest.json'), 'utf8'));
  assert.equal((await readdir(path.join(directory, manifest.generation))).filter(name => name.startsWith('navigation-')).length, 3);

  const next = spawn(await mkdtemp(path.join(directory, 'reader-')), { maxOldGenerationSizeMb: 128 });
  await next.request(init).promise;
  const restore = ([uri, text]) => next.request({ type: 'cache-restore', uri, text, skip: true, expandMacros: false });
  await assert.rejects(restore(header).promise, /memory budget/);
  const caller = restore(main), saved = await caller.promise;
  const inferred = file => file.references.filter(ref => ref.callKind === 'inferred').map(ref => ref.name);
  assert.deepEqual(inferred(saved.file), ['one']);
  const updated = slot[1].replace('slot=one', 'slot=two');
  assert.equal((await restore([slot[0], updated]).promise).hit, false);
  const edit = next.request({ uri: slot[0], text: updated, skip: true, expandMacros: false });
  await edit.promise;
  const remaining = [[main[0], caller.id, saved.stamp], [slot[0], edit.id, -edit.id]];
  assert.equal((await next.request({ type: 'cache-validate', versions: remaining }).promise).valid, false);
  const result = await next.request({ type: 'derive', versions: remaining }).promise;
  assert.deepEqual(inferred(result.files.find(file => file.uri === main[0])), ['two']);
}));

test('paged worker references survive cache restart and change target after a header edit', async () => temporary(async (directory, spawn) => {
  const header = 'file:///api.h', uri = 'file:///main.c';
  const text = '#include "api.h"\nvoid first(void){}void second(void){}void main(void){' + 'RUN();'.repeat(140) + '}';
  const input = '#define RUN() first()';
  const first = spawn(await mkdtemp(path.join(directory, 'pages-')));
  await first.request({ type: 'cache-init', directory, key: 'paged' }).promise;
  const versions = [];
  for (const [sourceUri, source] of [[header, input], [uri, text]]) {
    const job = first.request({ uri: sourceUri, text: source, skip: true }); await job.promise; versions.push([sourceUri, job.id, -job.id]);
  }
  const analyzed = await first.request({ type: 'derive', versions }).promise;
  for (const [uri, stamp] of analyzed.versions) versions.find(row => row[0] === uri)[2] = stamp;
  assert.equal((await first.request({ type: 'cache-save', versions }).promise).saved, true);
  const next = spawn(await mkdtemp(path.join(directory, 'pages-')));
  await next.request({ type: 'cache-init', directory, key: 'paged' }).promise;
  const restore = next.request({ type: 'cache-restore', uri, text, skip: true }), saved = await restore.promise;
  assert.deepEqual(saved.file.references, analyzed.files.find(file => file.uri === uri).references);
  const edit = next.request({ uri: header, text: input.replace('first', 'second'), skip: true }); await edit.promise;
  const changed = await next.request({ type: 'derive', versions: [[header, edit.id, -edit.id], [uri, restore.id, saved.stamp]] }).promise;
  const calls = changed.files.find(file => file.uri === uri).references.filter(ref => ref.callKind === 'expanded');
  assert.equal(calls.length, 140);
  assert.ok(calls.every(ref => ref.name === 'second'));
}));

test('unchanged restart restores full callback results without source or relation phases', async () => temporary(async (directory, spawn) => {
  const first = spawn();
  assert.deepEqual(await first.request({ type: 'cache-init', directory, key: 'v1' }).promise, { state: 'missing' });
  const versions = await build(first);
  assert.equal((await first.request({ type: 'cache-save', versions }).promise).saved, true);
  await first.worker.terminate();
  const second = spawn();
  const manifest = JSON.parse(await readFile(path.join(directory, 'manifest.json'), 'utf8'));
  assert.deepEqual(await second.request({ type: 'cache-init', directory, key: 'v1' }).promise, { state: 'ready', savedVersion: manifest.analysisVersion });
  const restored = [], actual = [];
  for (const [uri, text] of sources) {
    const job = second.request({ type: 'cache-restore', uri, text, skip: true, expandMacros: false });
    const result = await job.promise; assert.equal(result.hit, true);
    restored.push([uri, job.id, result.stamp]); actual.push(result.file);
  }
  assert.equal((await second.request({ type: 'cache-validate', versions: restored }).promise).valid, true);
  assert.ok(actual[0].references.some(reference => reference.name === 'one' && reference.callKind === 'inferred'));
  assert.ok(actual[1].callbackRegistrations.some(reference => reference.name === 'one' && reference.kind === 'reference' && reference.callKind === 'registered'));
  assert.ok(actual.every(file => !file.programs && !file.initializers));
  assert.deepEqual(second.diagnostics.phases, {}, 'restoring does not parse or rederive');
  assert.equal(second.diagnostics.counts.files, 3);
  assert.equal((await second.request({ type: 'cache-validate', versions: restored.slice(0, 1) }).promise).valid, false, 'deleted dependencies cannot restore the old graph');
}));

function recursiveCallbacks() {
  const signature = n => `static void f${n}(struct Ops *a, struct Ops *b)`;
  return [
    'typedef void (*CB)(void); struct Ops { CB cb; }; static void target(void) {} static struct Ops ops = { target };',
    ...Array.from({ length: 19 }, (_, n) => signature(n) + ';'),
    'void start(void) { f0(&ops, &ops); }',
    ...Array.from({ length: 18 }, (_, n) => `${signature(n)} { f${n+1}(a,b); f${n+1}(b,a); }`),
    `${signature(18)} { f0(a,b); a->cb(); }`
  ].join('\n');
}

test('an isolated private edit in a limited project keeps unrelated pages and explicit retry semantics',async()=>temporary(async(directory,spawn)=>{
  const worker=spawn(await mkdtemp(path.join(directory,'writer-')));
  await worker.request({type:'cache-init',directory,key:'limited-reuse'}).promise;
  const main='file:///value.c',before='static int isolated_local_count(void){ return 7; }';
  const versions=await build(worker, [['file:///cycle.c',recursiveCallbacks()],[main,before]]);
  assert.ok((await worker.request({type:'cache-save',versions}).promise).saved);
  const edit=worker.request({uri:main,text:before.replace('7','8'),skip:true,expandMacros:false});
  await edit.promise;
  versions[1]=[main,edit.id,-edit.id];
  const change=await worker.request({type:'derive',versions}).promise;
  assert.equal(change.stale, false);
  assert.ok(!change.files.some(f=>f.uri==='file:///cycle.c'),'the unrelated cycle must stay archived');
  for(const [key,stamp] of change.versions) versions.find(([uri])=>uri===key)[2]=stamp;
  assert.ok((await worker.request({type:'cache-save',versions}).promise).saved);
  const manifest=JSON.parse(await readFile(path.join(directory,'manifest.json'),'utf8'));
  assert.equal(manifest.callbackPolicy,'work-limit');
  const retry=await worker.request({type:'derive',versions}).promise;
  assert.ok(retry.files.find(f=>f.uri==='file:///cycle.c')?.issues.some(m=>m.includes('alias work limit')));
}));

test('a fixed callback limit survives restart and allows explicit reanalysis and edits', async () => temporary(async (directory, spawn) => {
  const init = { type: 'cache-init', directory, key: 'fixed-limit' }, uri = 'file:///cycle.c';
  const text = recursiveCallbacks();
  const first = spawn(await mkdtemp(path.join(directory, 'writer-')));
  await first.request(init).promise;
  const versions = await build(first, [[uri, text]]);
  assert.equal((await first.request({ type: 'cache-save', versions }).promise).saved, true);
  await first.worker.terminate();
  const next = spawn(await mkdtemp(path.join(directory, 'pages-')));
  await next.request(init).promise;
  const restore = next.request({ type: 'cache-restore', uri, text, skip: true, expandMacros: false });
  const { file, stamp } = await restore.promise, restored = [[uri, restore.id, stamp]];
  assert.ok(file.issues.some(issue => issue.includes('alias work limit')));
  assert.ok(file.references.some(ref => ref.name === 'target' && ref.inference?.incomplete));
  assert.equal((await next.request({ type: 'cache-validate', versions: restored }).promise).valid, true);
  assert.deepEqual(next.diagnostics.phases, {});
  const manifest = JSON.parse(await readFile(path.join(directory, 'manifest.json'), 'utf8'));
  assert.ok((await readdir(path.join(directory, manifest.generation))).some(file => file.startsWith('navigation-')),
    'limited projects publish a restart page while preserving the original warning');
  assert.equal(next.diagnostics.residentFiles, 0, 'restoring limited results avoids loading the raw graph');
  const retry = await next.request({ type: 'derive', versions: restored }).promise;
  assert.ok(retry.files[0].issues.some(issue => issue.includes('alias work limit')));
  const edit = next.request({ uri, text: text.replace('f0(a,b); ', ''), skip: true, expandMacros: false });
  await edit.promise;
  const changed = await next.request({ type: 'derive', versions: [[uri, edit.id, -edit.id]] }).promise;
  assert.ok(changed.files[0].references.some(ref => ref.name === 'target' && ref.inference?.incomplete === false));
  assert.deepEqual(changed.files[0].issues, []);
}));

test('a retryable cache restores raw pages without retaining a second reference table', async () => temporary(async (directory, spawn) => {
  const uri = 'file:///large.c', text = 'void target(void){} void run(void){' + 'target();'.repeat(140) + '}';
  const first = spawn();
  await first.request({ type: 'cache-init', directory, key: 'retryable' }).promise;
  const raw = first.request({ uri, text, skip: true });
  await raw.promise;
  const versions = [[uri, raw.id, -raw.id]];
  const derived = await first.request({ type: 'derive', versions }).promise;
  if (derived.versions.length) versions[0][2] = derived.versions[0][1];
  assert.equal((await first.request({ type: 'cache-save', versions }).promise).saved, true);
  const manifestPath = path.join(directory, 'manifest.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  manifest.retryable = true;
  await writeFile(manifestPath, JSON.stringify(manifest));
  await writeFile(path.join(directory, 'manifest.backup.json'), JSON.stringify(manifest));

  const pages = await mkdtemp(path.join(directory, 'pages-')), second = spawn(pages);
  await second.request({ type: 'cache-init', directory, key: 'retryable' }).promise;
  const job = second.request({ type: 'cache-restore', uri, text, skip: true });
  const restored = await job.promise;
  assert.equal(restored.hit, true);
  assert.ok(restored.file.references.length >= 140);
  assert.equal((await readdir(pages)).filter(name => /^\d+$/.test(name)).length, 1, 'only the raw reference table is needed for a new relation pass');
  const restoredVersions = [[uri, job.id, restored.stamp]];
  assert.equal((await second.request({ type: 'cache-validate', versions: restoredVersions }).promise).valid, false);
  const rebuilt = await second.request({ type: 'derive', versions: restoredVersions }).promise;
  assert.deepEqual(rebuilt.files[0].references, restored.file.references);
}));

test('changed file reparses while restored raw flow recomputes dependent callbacks', async () => temporary(async (directory, spawn) => {
  const first = spawn(); await first.request({ type: 'cache-init', directory, key: 'v1' }).promise;
  const versions = await build(first); await first.request({ type: 'cache-save', versions }).promise;
  const before = JSON.parse(await readFile(path.join(directory, 'manifest.json'), 'utf8'));
  const second = spawn(); await second.request({ type: 'cache-init', directory, key: 'v1' }).promise;
  const main = second.request({ type: 'cache-restore', uri: sources[0][0], text: sources[0][1], skip: true, expandMacros: false });
  const restored = await main.promise; assert.equal(restored.hit, true);
  const unrelated = second.request({ type: 'cache-restore', uri: sources[2][0], text: sources[2][1], skip: true, expandMacros: false });
  const independent = await unrelated.promise; assert.equal(independent.hit, true);
  // Validate the complete old generation before simulating a save in this session.
  const oldSlot = second.request({ type: 'cache-restore', uri: sources[1][0], text: sources[1][1], skip: true, expandMacros: false });
  const old = await oldSlot.promise;
  const previous = [[sources[0][0], main.id, restored.stamp], [sources[1][0], oldSlot.id, old.stamp], [sources[2][0], unrelated.id, independent.stamp]];
  assert.equal((await second.request({ type: 'cache-validate', versions: previous }).promise).valid, true);
  const text = sources[1][1].replace('slot=one', 'slot=two');
  assert.equal((await second.request({ type: 'cache-restore', uri: sources[1][0], text, skip: true, expandMacros: false }).promise).hit, false);
  const edit = second.request({ uri: sources[1][0], text, skip: true, expandMacros: false }); await edit.promise;
  const changed = [[sources[0][0], main.id, restored.stamp], [sources[1][0], edit.id, -edit.id], [sources[2][0], unrelated.id, independent.stamp]];
  assert.equal((await second.request({ type: 'cache-validate', versions: changed }).promise).valid, false);
  assert.equal((await second.request({ type: 'cache-save', versions: changed }).promise).saved, false, 'mixed raw/old derived state cannot persist');
  const result = await second.request({ type: 'derive', versions: changed }).promise;
  assert.equal(result.files.some(file => file.uri === sources[2][0]), false, 'unrelated restored component keeps its derived snapshot');
  const refs = result.files.find(file => file.uri === sources[0][0]).references;
  assert.ok(refs.some(ref => ref.name === 'two' && ref.callKind === 'inferred'));
  assert.equal(refs.some(ref => ref.name === 'one' && ref.callKind === 'inferred'), false);
  for (const [uri, stamp] of result.versions) changed.find(entry => entry[0] === uri)[2] = stamp;
  assert.equal((await second.request({ type: 'cache-save', versions: changed }).promise).saved, true);
  const after = JSON.parse(await readFile(path.join(directory, 'manifest.json'), 'utf8'));
  const previousRecord = before.entries.find(entry => entry.uri === sources[2][0]), retained = after.entries.find(entry => entry.uri === sources[2][0]);
  assert.deepEqual(await readFile(path.join(directory, before.generation, previousRecord.name)),
    await readFile(path.join(directory, after.generation, retained.name)), 'unchanged raw and derived records reuse stored bytes');
  assert.notEqual(before.entries.find(entry => entry.uri === sources[0][0]).digest, after.entries.find(entry => entry.uri === sources[0][0]).digest,
    'changed cross-file callback results rewrite their record even when source text is unchanged');
  changed[0][1] = -1;
  assert.equal((await second.request({ type: 'cache-save', versions: changed }).promise).saved, false);
}));

test('alias conditions and numeric aggregate copies remain complete across warm, disk and saved edits', async () => temporary(async (directory, spawn) => {
  const definitions=Array.from({length:6},(_,n)=>`#if BOARD\n#define M${n} first\n#else\n#define M${n} second\n#endif\n`).join('');
  const fields=Array.from({length:270},(_,n)=>`struct Data data${n};`).join('');
  const values=Array.from({length:270},(_,n)=>`.data${n}={${n}},`).join('');
  const inputs=[
    {uri:'file:///alias.c',text:'#define BOARD FEATURE\n'+definitions+'typedef void(*CB)(void);static void first(void){}static void second(void){}void macro_run(void){'+Array.from({length:6},(_,n)=>`CB cb${n}=M${n};cb${n}();`).join('')+'}'},
    {uri:'file:///aggregate.c',text:`typedef void(*CB)(void);struct Data{unsigned value;};struct Object{${fields}CB cb;};
      static void target(void){}static void replacement(void){}static struct Object source={${values}.cb=target},destination;
      static void configure(void){destination=source;}void run(void){configure();destination.cb();}`}
  ];
  const files=new Map(),versions=[];
  const snapshot=(expected='target')=>{
    assert.ok([...files.values()].every(file=>!file.issues.some(issue=>/limit|budget|cancelled/i.test(issue))));
    const references=[...files.values()].flatMap(file=>file.references).filter(ref=>ref.callKind==='inferred');
    assert.deepEqual([...new Set(references.map(ref=>ref.name))].sort(),['first','second',expected].sort());
    assert.equal(references.length,13);
    const registrations=files.get('file:///alias.c').callbackRegistrations;
    assert.equal(registrations.length,12);
    assert.ok(registrations.every(ref=>ref.kind==='reference'&&ref.callKind==='registered'));
    assert.ok(references.every(ref=>ref.inference?.incomplete===false));
    return references.map(ref=>({name:ref.name,location:ref.location,conditions:ref.conditions,inference:ref.inference}));
  };
  const derive=async connection=>{
    const result=await connection.request({type:'derive',versions,analyzeCallbacks:true}).promise;
    for(const file of result.files)files.set(file.uri,file);
    for(const [uri,stamp] of result.versions)versions.find(value=>value[0]===uri)[2]=stamp;
  };
  const first=spawn();await first.request({type:'cache-init',directory,key:'root-fixes'}).promise;
  for(const input of inputs){const job=first.request({...input,skip:true,expandMacros:true,propagateCallbacks:true});files.set(input.uri,await job.promise);versions.push([input.uri,job.id,-job.id]);}
  await derive(first);const cold=snapshot();
  await derive(first);assert.deepEqual(snapshot(),cold);
  assert.equal((await first.request({type:'cache-save',versions}).promise).saved,true);
  await first.worker.terminate();
  const second=spawn();await second.request({type:'cache-init',directory,key:'root-fixes'}).promise;
  versions.length=0;files.clear();
  for(const input of inputs){
    const job=second.request({type:'cache-restore',...input,skip:true,expandMacros:true,propagateCallbacks:true}),result=await job.promise;
    assert.equal(result.hit,true);files.set(input.uri,result.file);versions.push([input.uri,job.id,result.stamp]);
  }
  assert.equal((await second.request({type:'cache-validate',versions,analyzeCallbacks:true}).promise).valid,true);
  assert.deepEqual(snapshot(),cold);
  const edit={...inputs[1],text:inputs[1].text.replace('.cb=target','.cb=replacement')};
  const job=second.request({...edit,skip:true,expandMacros:true,propagateCallbacks:true});files.set(edit.uri,await job.promise);versions[1]=[edit.uri,job.id,-job.id];
  await derive(second);snapshot('replacement');
}));

test('corrupt cache record requests manual recovery instead of masquerading as a source edit', async () => temporary(async (directory, spawn) => {
  const first = spawn(); await first.request({ type: 'cache-init', directory, key: 'v1' }).promise;
  const versions = await build(first); await first.request({ type: 'cache-save', versions }).promise;
  const manifest = JSON.parse(await readFile(path.join(directory, 'manifest.json'), 'utf8'));
  await writeFile(path.join(directory, manifest.generation, manifest.entries[0].name), '{}');
  const second = spawn(); await second.request({ type: 'cache-init', directory, key: 'v1' }).promise;
  const result = await second.request({ type: 'cache-restore', uri: sources[0][0], text: sources[0][1], skip: true, expandMacros: false }).promise;
  assert.deepEqual(result, { hit: false, invalid: true });
}));

test('nested diagnostic callback leaves survive cold, warm, disk and saved target changes',async()=>temporary(async(directory,spawn)=>{
  const entries=Array.from({length:96},()=>'{.check={{.check_func=first}}}').join(',');
  const input={uri:'file:///diagnostic-table.c',text:`typedef void(*CB)(void);static void first(void){}static void second(void){}
    struct Check{CB check_func;};struct Diagnostic{struct Check check[1];};struct Table{struct Diagnostic diagnostic[96];};
    static struct Table source={.diagnostic={${entries}}},destination;
    static void configure(struct Table*out){*out=source;}void run(void){configure(&destination);
    ${Array.from({length:96},(_,n)=>`destination.diagnostic[${n}].check[0].check_func();`).join('')}}`,skip:true,expandMacros:true,propagateCallbacks:true};
  const check=(file,name)=>{
    assert.deepEqual(file.issues,[]);
    const calls=file.references.filter(ref=>ref.callKind==='inferred');
    assert.equal(calls.length,96);
    assert.ok(calls.every(ref=>ref.name===name&&ref.inference?.incomplete===false));
    return calls;
  };
  const first=spawn();await first.request({type:'cache-init',directory,key:'photo-pattern'}).promise;
  const job=first.request(input);await job.promise;
  let versions=[[input.uri,job.id,-job.id]];
  const cold=await first.request({type:'derive',versions,analyzeCallbacks:true}).promise;
  const expected=check(cold.files[0],'first');versions[0][2]=cold.versions[0][1];
  const warm=await first.request({type:'derive',versions,analyzeCallbacks:true}).promise;
  if(warm.files.length)assert.deepEqual(check(warm.files[0],'first'),expected);
  assert.equal((await first.request({type:'cache-save',versions}).promise).saved,true);
  await first.worker.terminate();
  const second=spawn();await second.request({type:'cache-init',directory,key:'photo-pattern'}).promise;
  const restoredJob=second.request({type:'cache-restore',...input}),restored=await restoredJob.promise;
  assert.equal(restored.hit,true);assert.deepEqual(check(restored.file,'first'),expected);
  assert.equal((await second.request({type:'cache-validate',versions:[[input.uri,restoredJob.id,restored.stamp]],analyzeCallbacks:true}).promise).valid,true);
  const edit=second.request({...input,text:input.text.replaceAll('check_func=first','check_func=second')});await edit.promise;
  const changed=await second.request({type:'derive',versions:[[input.uri,edit.id,-edit.id]],analyzeCallbacks:true}).promise;
  check(changed.files[0],'second');
}));

test('conditional callback effects survive disk restore and a saved branch edit',async()=>temporary(async(directory,spawn)=>{
  const input={uri:'file:///conditional.c',text:'typedef void(*CB)(void);void first(void){}void second(void){}void third(void){}void run(int flag){CB cb=first;flag && (cb=second);cb();}',skip:true,expandMacros:true,propagateCallbacks:true};
  const check=(file,target)=>assert.deepEqual(file.references.filter(ref=>ref.callKind==='inferred').map(ref=>ref.name).sort(),['first',target]);
  const first=spawn();await first.request({type:'cache-init',directory,key:'conditional'}).promise;
  const job=first.request(input);await job.promise;
  const versions=[[input.uri,job.id,-job.id]];
  const cold=await first.request({type:'derive',versions,analyzeCallbacks:true}).promise;
  check(cold.files[0],'second');versions[0][2]=cold.versions[0][1];
  const warm=await first.request({type:'derive',versions,analyzeCallbacks:true}).promise;
  if(warm.files.length)check(warm.files[0],'second');
  assert.equal((await first.request({type:'cache-save',versions}).promise).saved,true);
  await first.worker.terminate();
  const second=spawn();await second.request({type:'cache-init',directory,key:'conditional'}).promise;
  const restoredJob=second.request({type:'cache-restore',...input}),restored=await restoredJob.promise;
  assert.equal(restored.hit,true);check(restored.file,'second');
  assert.equal((await second.request({type:'cache-validate',versions:[[input.uri,restoredJob.id,restored.stamp]],analyzeCallbacks:true}).promise).valid,true);
  const edit=second.request({...input,text:input.text.replace('cb=second','cb=third')});await edit.promise;
  const changed=await second.request({type:'derive',versions:[[input.uri,edit.id,-edit.id]],analyzeCallbacks:true}).promise;
  check(changed.files[0],'third');
}));

test('conditional guard re-entry survives Worker cache restore and a header edit',async()=>temporary(async(directory,spawn)=>{
  const inputs=[
    {uri:'file:///main.c',text:'#include "cfg.h"\n#undef PICK\n#define PICK second\n#include "cfg.h"\n'+
      'typedef void(*CB)(void);void first(void){}void second(void){}void run(void){CB cb=PICK;cb();}',skip:true,expandMacros:true,propagateCallbacks:true},
    {uri:'file:///cfg.h',text:'#ifndef CFG_H\n#define CFG_H\n#undef PICK\n#define PICK first\n#endif\n#if RESET\n#undef CFG_H\n#endif\n',skip:true,expandMacros:true,propagateCallbacks:true}
  ];
  const check=(file,expected)=>assert.deepEqual(file.references.filter(ref=>ref.callKind==='inferred').map(ref=>ref.name).sort(),expected);
  const first=spawn();await first.request({type:'cache-init',directory,key:'guard-reset'}).promise;
  const versions=[];
  for(const input of inputs){const job=first.request(input);await job.promise;versions.push([input.uri,job.id,-job.id]);}
  const cold=await first.request({type:'derive',versions,analyzeCallbacks:true}).promise;
  check(cold.files.find(file=>file.uri===inputs[0].uri),['first','second']);
  for(const [uri,stamp] of cold.versions)versions.find(entry=>entry[0]===uri)[2]=stamp;
  assert.equal((await first.request({type:'cache-save',versions}).promise).saved,true);
  await first.worker.terminate();
  const second=spawn();await second.request({type:'cache-init',directory,key:'guard-reset'}).promise;
  const restored=[];
  for(const input of inputs){
    const job=second.request({type:'cache-restore',...input}),result=await job.promise;
    assert.equal(result.hit,true);if(input.uri===inputs[0].uri)check(result.file,['first','second']);
    restored.push([input.uri,job.id,result.stamp]);
  }
  assert.equal((await second.request({type:'cache-validate',versions:restored,analyzeCallbacks:true}).promise).valid,true);
  const edit=second.request({...inputs[1],text:inputs[1].text.replace('#if RESET','#if 1')});await edit.promise;
  restored[1]=[inputs[1].uri,edit.id,-edit.id];
  const changed=await second.request({type:'derive',versions:restored,analyzeCallbacks:true}).promise;
  check(changed.files.find(file=>file.uri===inputs[0].uri),['first']);
}));

const { AnalysisCache } = requireTs('../src/analysis-cache.ts', import.meta.url);
const versionKey = 'boundary-cache';
const file = 'file:///boundary-cache.c';
const record = text => {
  const raw = { uri: file, text, symbols: [], references: [], includes: [], issues: [] };
  return { raw, derived: raw, skip: true, expandMacros: false };
};
const uninterrupted = 'void previous(void){}';
const updated = 'void replacement(void){}';

test('a dead cache writer is reclaimed while a live writer and published generations stay usable', { timeout: 10000 }, async t => {
  const scratch = await mkdtemp(path.join(tmpdir(), 'dynsight-interrupted-generation-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const prior = await AnalysisCache.open(scratch, versionKey);
  assert.equal((await prior.save([record(uninterrupted)])).saved, true);
  const manifestPath = path.join(scratch, 'manifest.json');
  const before = await readFile(manifestPath, 'utf8');
  const code = `
    import { writeSync } from 'node:fs';
    import { require as requireTs } from 'tsx/cjs/api';
    const [directory, key, uri] = process.argv.slice(1);
    const { AnalysisCache } = requireTs('./src/analysis-cache.ts', import.meta.url);
    const cache = await AnalysisCache.open(directory, key);
    const raw = { uri, text: 'void staged(void){}', symbols: [], references: [], includes: [], issues: [] };
    function* interrupted() {
      yield { raw, derived:raw, skip:true, expandMacros:false };
      writeSync(1, 'first record written\\n');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
    }
    await cache.save(interrupted());
  `;
  const child = spawnProcess(process.execPath, ['--input-type=module', '-e', code, scratch, versionKey, file], { stdio: ['ignore', 'pipe', 'inherit'] });
  const exited = once(child, 'exit');
  const events = createInterface({ input: child.stdout });
  try {
    const [line] = await once(events, 'line', { signal: AbortSignal.timeout(3000) });
    assert.equal(line, 'first record written');
    const dirs = (await readdir(scratch)).filter(name => name.startsWith('generation-') && name !== JSON.parse(before).generation);
    assert.equal(dirs.length, 1);
    const staged = path.join(scratch, dirs[0]), [name] = await readdir(staged);
    assert.ok((await stat(path.join(staged, name))).size > 0);
    assert.equal(await readFile(manifestPath, 'utf8'), before);
    const liveReader = await AnalysisCache.open(scratch, versionKey);
    assert.equal((await liveReader.restore(file, uninterrupted, true, false))?.raw.text, uninterrupted);
    assert.ok((await stat(path.join(staged, name))).size, 'opening the cache preserves the live writer');
    assert.equal(child.kill('SIGKILL'), true);
    await exited;

    const restored = await AnalysisCache.open(scratch, versionKey);
    assert.equal(restored.state, 'ready');
    assert.equal((await restored.restore(file, uninterrupted, true, false))?.raw.text, uninterrupted);
    assert.equal((await restored.save([record(updated)])).saved, true);
    assert.equal((await restored.restore(file, updated, true, false))?.raw.text, updated);
    await assert.rejects(stat(staged), { code: 'ENOENT' }, 'an abandoned, unpublished generation must be removed');
  } finally {
    events.close();
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited.catch(() => {});
  }
});

test('recovering a dead cache marker keeps the generations named by the manifest', async () => temporary(async directory => {
  const cache = await AnalysisCache.open(directory, versionKey);
  assert.equal((await cache.save([record(uninterrupted)])).saved, true);
  assert.equal((await cache.save([record(updated)])).saved, true);
  const published = JSON.parse(await readFile(path.join(directory, 'manifest.json'), 'utf8'));
  const child = spawnProcess(process.execPath, ['-e', ''], { stdio: 'ignore' });
  await once(child, 'exit');
  const generations = [published.generation, published.previous];
  const { processOwner } = requireTs(path.resolve('src/scratch-directory.ts'), import.meta.url);
  const markers = generations.map(generation => path.join(directory, `pending-${processOwner(child.pid)}-${generation.slice('generation-'.length)}`));
  const foreign = path.join(directory, `pending-${child.pid}-ns1-${published.generation.slice('generation-'.length)}`);
  await writeFile(foreign, '');
  await Promise.all(markers.map(marker => writeFile(marker, '')));
  const restored = await AnalysisCache.open(directory, versionKey);
  assert.equal((await restored.restore(file, updated, true, false))?.raw.text, updated);
  for (const generation of generations) assert.ok((await stat(path.join(directory, generation))).isDirectory());
  for (const marker of markers) await assert.rejects(stat(marker), { code: 'ENOENT' }, 'published recovery markers should be retired');
  assert.ok((await stat(foreign)).isFile());
}));

test('restart completes backup rotation after the publisher dies just after replacing the primary', async () => temporary(async directory => {
  const cache = await AnalysisCache.open(directory, versionKey);
  for (let i = 0; i < 2; i++) assert.ok((await cache.save([record(uninterrupted)])).saved);
  const child = spawnProcess(process.execPath, ['--input-type=module', '-e', `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import { require as requireTs } from 'tsx/cjs/api';
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      rename(from, to);
      if (to.endsWith('manifest.json')) process.kill(process.pid, 'SIGKILL');
    };
    syncBuiltinESMExports();
    const { AnalysisCache } = requireTs('./src/analysis-cache.ts', import.meta.url);
    const cache = await AnalysisCache.open(process.argv[1], process.argv[2]);
    await cache.save([JSON.parse(process.argv[3])]);
  `, directory, versionKey, JSON.stringify(record(updated))], { stdio: 'inherit' });
  const [code, signal] = await once(child, 'exit');
  assert.ok(signal === 'SIGKILL' || (process.platform === 'win32' && code !== 0));
  const restored = await AnalysisCache.open(directory, versionKey);
  assert.equal((await restored.restore(file, updated, true, false))?.raw.text, updated);
  const primary = await readFile(path.join(directory, 'manifest.json'), 'utf8');
  assert.equal(await readFile(path.join(directory, 'manifest.backup.json'), 'utf8'), primary);
  const { generation, previous } = JSON.parse(primary);
  assert.deepEqual((await readdir(directory)).filter(name => name.startsWith('generation-')).sort(), [generation, previous].sort());
  assert.ok((await restored.save([record(updated)])).saved, 'the dead publisher must release its lock');
}));

test('independent processes publish into one cache without losing the previous generation', async () => temporary(async directory => {
  await Promise.all(Array.from({ length: 4 }, async (_, writer) => {
    const child = spawnProcess(process.execPath, ['--input-type=module', '-e', `
      import { require as requireTs } from 'tsx/cjs/api';
      const { AnalysisCache } = requireTs('./src/analysis-cache.ts', import.meta.url);
      const cache = await AnalysisCache.open(process.argv[1], process.argv[2]);
      for (let i = 0; i < 6; i++) {
        const result = await cache.save([JSON.parse(process.argv[3])]);
        if (!result.saved) throw new Error(result.reason);
      }
    `, directory, 'writer-' + writer, JSON.stringify(record(updated))], { stdio: 'inherit' });
    assert.equal((await once(child, 'exit'))[0], 0);
  }));
  const primary = await readFile(path.join(directory, 'manifest.json'), 'utf8');
  assert.equal(await readFile(path.join(directory, 'manifest.backup.json'), 'utf8'), primary);
  const { key, generation, previous } = JSON.parse(primary);
  const names = await readdir(directory);
  assert.deepEqual(names.filter(name => name.startsWith('generation-')).sort(), [generation, previous].sort());
  assert.ok(!names.some(name => name.startsWith('pending-')));
  const restored = await AnalysisCache.open(directory, key);
  assert.equal((await restored.restore(file, updated, true, false))?.raw.text, updated);
}));

test('complete saved and restored snapshots release resident IR and reload just the changed component', async () => temporary(async (directory, spawn) => {
  const first = spawn(await mkdtemp(path.join(directory, 'writer-')));
  await first.request({type:'cache-init', directory, key:'release'}).promise;
  const versions = await build(first);
  assert.equal((await first.request({type:'cache-save', versions}).promise).saved, true);
  assert.equal(first.diagnostics.residentFiles, 0);
  assert.equal(first.diagnostics.counts.files, 3);
  const second = spawn(await mkdtemp(path.join(directory, 'reader-')));
  await second.request({type:'cache-init', directory, key:'release'}).promise;
  const resumed = [];
  for(const [uri,text] of sources) {
    const job=second.request({type:'cache-restore', uri,text,skip:true,expandMacros:false});
    const result=await job.promise; assert.equal(result.hit,true);
    resumed.push([uri,job.id,result.stamp]);
    assert.equal(second.diagnostics.residentFiles,0);
  }
  assert.equal((await second.request({type:'cache-validate', versions:resumed}).promise).valid,true);
  for(const [worker,ids] of [[first,versions],[second,resumed]]) {
    const edit=worker.request({uri:sources[1][0],text:sources[1][1].replace('slot=one','slot=two'),skip:true,expandMacros:false});
    await edit.promise; ids[1]=[sources[1][0],edit.id,-edit.id];
    const changed=await worker.request({type:'derive', versions:ids}).promise;
    assert.deepEqual(changed.files.map(f=>f.uri).sort(),[sources[0][0],sources[1][0]]);
    assert.ok(changed.files[0].references.some(r=>r.name==='two' && r.callKind==='inferred'));
    assert.equal(worker.diagnostics.residentFiles,2);
    for(const [uri,stamp] of changed.versions)ids.find(row=>row[0]===uri)[2]=stamp;
    assert.equal((await worker.request({type:'cache-save',versions:ids}).promise).saved,true);
    assert.equal(worker.diagnostics.residentFiles,0);
  }
}));

test('paged callback diagnostics share 64 samples across independent edits and restarts', async () => temporary(async (directory, spawn) => {
  const { analysisNotices } = requireTs('../src/analysis-notices.ts', import.meta.url);
  function loops(tag, count) {
    // A value moves one slot per pass, beyond the loop propagation bound.
    const slots = Array.from({length: 16}, (_, i) => `c${i}=${i === 15 ? 'last' : 'first'}${tag}`).join(',');
    const moves = Array.from({length: 15}, (_, i) => `c${i}=c${i + 1};`).join('');
    return `typedef void (*CB${tag})(void); static void first${tag}(void){} static void last${tag}(void){}\n` +
      Array.from({length: count}, (_, i) =>
        `void run${tag}_${i}(int again){ CB${tag} ${slots}; while(again){${moves}} c0(); }`).join('\n');
  }
  const inputs = [['file:///held.c', loops('A', 63)], ['file:///edit.c', 'int b;'], ['file:///later.c', 'int c;']];
  const init = { type: 'cache-init', directory, key: 'callback-samples' };
  const first = spawn(await mkdtemp(path.join(directory, 'writer-')));
  await first.request(init).promise;
  const versions = await build(first, inputs);
  assert.ok((await first.request({ type: 'cache-save', versions }).promise).saved);
  const edit = async (worker, rows, index, text, expected) => {
    const [uri] = inputs[index];
    inputs[index][1] = text;
    const job = worker.request({ uri, text, skip: true, expandMacros: false });
    await job.promise;
    rows[index] = [uri, job.id, -job.id];
    const changed = await worker.request({ type: 'derive', versions: rows }).promise;
    assert.deepEqual(changed.files.map(file => file.uri), [uri], 'unrelated files stay archived');
    assert.equal(changed.files[0].callbackDiagnostics?.length ?? 0, expected);
    assert.match(changed.files[0].issues.join('\n'), /loop propagation limit.*additional examples omitted/i);
    rows[index][2] = changed.versions[0][1];
    assert.ok((await worker.request({ type: 'cache-save', versions: rows }).promise).saved);
  };
  await edit(first, versions, 1, loops('B', 2), 1);
  const second = spawn(await mkdtemp(path.join(directory, 'reader-')));
  await second.request(init).promise;
  const restored = [], files = [];
  for (const [uri, text] of inputs) {
    const job = second.request({ type: 'cache-restore', uri, text, skip: true, expandMacros: false });
    const { file, stamp } = await job.promise;
    restored.push([uri, job.id, stamp]);
    files.push(file);
  }
  assert.ok((await second.request({ type: 'cache-validate', versions: restored }).promise).valid);
  assert.deepEqual(files.map(file => file.callbackDiagnostics?.length ?? 0), [63, 1, 0]);
  const limit = analysisNotices(files, uri => uri).limits.find(group => group.cause === 'Loop propagation');
  assert.equal(limit.files, 2);
  assert.equal(limit.samplesOmitted, true);
  await edit(second, restored, 2, loops('C', 1), 0);
}));

test('deleting the last large input re-evaluates survivors when propagation changes mode', async () => temporary(async (directory, spawn) => {
  const { AnalysisCache } = requireTs('../src/analysis-cache.ts', import.meta.url);
  const cache = await AnalysisCache.open(directory, 'mode');
  const small = { ...record(updated), flowWeight: 0 };
  const large = { ...record(uninterrupted), flowWeight: 100001 };
  large.raw.uri = 'file:///large.c';
  assert.equal((await cache.save([small, large])).saved, true);
  const client = spawn(await mkdtemp(path.join(directory, 'pages-')));
  await client.request({ type: 'cache-init', directory, key: 'mode' }).promise;
  const versions = [];
  for (const entry of [small, large]) {
    const { uri, text } = entry.raw;
    const job = client.request({ type: 'cache-restore', uri, text, skip: true, expandMacros: false });
    versions.push([uri, job.id, (await job.promise).stamp]);
  }
  assert.equal((await client.request({ type: 'cache-validate', versions }).promise).valid, true);
  const changed = await client.request({ type: 'derive', versions: versions.slice(0, 1) }).promise;
  assert.deepEqual(changed.files.map(file => file.uri), [small.raw.uri]);
}));

test('changing cache settings invalidates archived relations even without source edits', async () => temporary(async (directory, spawn) => {
  const worker = spawn(await mkdtemp(path.join(directory, 'pages-')));
  await worker.request({ type: 'cache-init', directory, key: 'old' }).promise;
  const versions = await build(worker);
  assert.equal((await worker.request({ type: 'cache-save', versions }).promise).saved, true);
  assert.equal(worker.diagnostics.residentFiles, 0);
  await worker.request({ type: 'cache-init', directory, key: 'new' }).promise;
  await worker.request({ type: 'derive', versions }).promise;
  assert.equal(worker.diagnostics.residentFiles, versions.length);
}));

test('deleting and recreating a pinned provider matches a fresh callback analysis', async () => temporary(async (directory, spawn) => {
  const worker = spawn(await mkdtemp(path.join(directory, 'pages-')));
  await worker.request({ type: 'cache-init', directory, key: 'delete' }).promise;
  const versions = await build(worker);
  assert.equal((await worker.request({ type: 'cache-save', versions }).promise).saved, true);
  const expected = async inputs => {
    const other = spawn(), all = [];
    for (const [uri, text] of inputs) {
      const job = other.request({ uri, text, skip: true, expandMacros: false });
      await job.promise;
      all.push([uri, job.id, -job.id]);
    }
    const full = await other.request({ type: 'derive', versions: all }).promise;
    return full.files.find(file => file.uri === sources[0][0]).references;
  };
  const compare = async inputs => {
    const result = await worker.request({ type: 'derive', versions }).promise;
    const caller = result.files.find(file => file.uri === sources[0][0]);
    assert.deepEqual(caller?.references, await expected(inputs));
    for (const [uri, stamp] of result.versions) versions.find(row => row[0] === uri)[2] = stamp;
    assert.equal((await worker.request({ type: 'cache-save', versions }).promise).saved, true);
  };
  versions.splice(1, 1);
  await compare([sources[0], sources[2]]);
  const [uri, input] = sources[1], text = input.replace('slot=one', 'slot=two');
  const job = worker.request({ uri, text, skip: true, expandMacros: false });
  await job.promise;
  versions.push([uri, job.id, -job.id]);
  await compare([sources[0], sources[2], [uri, text]]);
}));

test('corrupt private pages cannot publish a mixed snapshot over a valid cache', async () => temporary(async (directory, spawn) => {
  const pages = await mkdtemp(path.join(directory, 'pages-')), worker = spawn(pages);
  await worker.request({ type: 'cache-init', directory, key: 'damaged' }).promise;
  const versions = await build(worker);
  assert.equal((await worker.request({ type: 'cache-save', versions }).promise).saved, true);
  const manifest = path.join(directory, 'manifest.json'), before = await readFile(manifest, 'utf8');
  const snapshot = (await readdir(pages)).find(name => name.startsWith('snapshot-'));
  await writeFile(path.join(pages, snapshot, JSON.parse(before).entries[0].name), 'damaged');
  const [uri, text] = sources[1];
  const edit = worker.request({ uri, text: text.replace('slot=one', 'slot=two'), skip: true, expandMacros: false });
  await edit.promise;
  versions[1] = [uri, edit.id, -edit.id];
  await assert.rejects(worker.request({ type: 'derive', versions }).promise);
  assert.equal((await worker.request({ type: 'cache-save', versions }).promise).saved, false);
  assert.equal(await readFile(manifest, 'utf8'), before);
  const next = spawn();
  await next.request({ type: 'cache-init', directory, key: 'damaged' }).promise;
  const restored = await next.request({ type: 'cache-restore', uri: sources[0][0], text: sources[0][1], skip: true, expandMacros: false }).promise;
  assert.ok(restored.file.references.some(r => r.name === 'one' && r.callKind === 'inferred'));
}));

test('saving an empty index releases the last private snapshot and its dependencies', async () => temporary(async (directory, spawn) => {
  const pages = await mkdtemp(path.join(directory, 'pages-')), worker = spawn(pages);
  await worker.request({ type: 'cache-init', directory, key: 'empty' }).promise;
  const versions = await build(worker);
  assert.equal((await worker.request({ type: 'cache-save', versions }).promise).saved, true);
  assert.ok((await readdir(pages)).some(name => name.startsWith('snapshot-')));
  await worker.request({ type: 'derive', versions: [] }).promise;
  assert.equal((await worker.request({ type: 'cache-save', versions: [] }).promise).saved, true);
  assert.deepEqual((await readdir(pages)).filter(name => name.startsWith('snapshot-')), []);
  assert.equal(worker.diagnostics.counts.files, 0);
}));

for (const expandMacros of [false,true]) test('an unrelated edit after restart keeps basic callback counts · macros '+expandMacros,async()=>temporary(async(directory,spawn)=>{
  const inputs=[['file:///routes.c',expandMacros ?
    'typedef void(*CB)(void);void one(void){}static CB slot;\n#define INSTALL(fn) slot=fn\nvoid init(void){INSTALL(one);}\nvoid use(void){slot();}' :
    'typedef void(*CB)(void);void one(void){}static CB cb=one;void use(void){cb();}'],
    ['file:///other.c','int hobby(void){return 7;}']];
  const init={type:'cache-init',directory,key:'basic-count'};
  const first=spawn();await first.request(init).promise;
  const versions=await build(first,inputs,expandMacros);
  assert.equal((await first.request({type:'cache-save',versions}).promise).saved,true);
  const second=spawn();await second.request(init).promise;
  const restored=[];
  for(const [uri,text] of inputs){
    const job=second.request({type:'cache-restore',uri,text,skip:true,expandMacros});
    const result=await job.promise;assert.equal(result.hit,true);
    restored.push([uri,job.id,result.stamp]);
  }
  assert.equal((await second.request({type:'cache-validate',versions:restored}).promise).valid,true);
  const [uri,previous]=inputs[1];
  const job=second.request({uri,text:previous.replace('7','8'),skip:true,expandMacros});
  await job.promise;
  restored[1]=[uri,job.id,-job.id];
  const done=new Promise(resolve=>second.worker.on('message',message=>{
    if(message.diagnostics?.phase==='idle'&&message.diagnostics.callbackLevels?.basic)resolve(message.diagnostics.callbackLevels);
  }));
  const changed=await second.request({type:'derive',versions:restored}).promise;
  assert.ok(!changed.files.some(f=>f.uri===inputs[0][0]));
  const {candidates,registrations}=(await done).basic;
  assert.equal(candidates,expandMacros ? 0 : 1);
  assert.equal(registrations,expandMacros ? 0 : 1);
}));
