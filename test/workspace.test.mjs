import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildSync } from 'esbuild';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import * as nodeFs from 'node:fs/promises';
const { mkdir, mkdtemp, readFile, readdir, rm, writeFile } = nodeFs;
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const bundle = buildSync({ entryPoints: ['src/workspace.ts'], bundle: true, write: false, platform: 'node', format: 'cjs', external: ['vscode'] }).outputFiles[0].text;
const disposable = () => ({ dispose() {} });
class Emitter {
  listeners = new Set();
  event = listener => { this.listeners.add(listener); return { dispose: () => this.listeners.delete(listener) }; };
  fire(value) { for (const listener of this.listeners) listener(value); }
  dispose() { this.listeners.clear(); }
}
class Uri {
  constructor(value) { this.value = value; this.path = new URL(value).pathname; }
  toString() { return this.value; }
  static parse(value) { return new Uri(value); }
  static joinPath(root, name) { return Uri.parse(root.toString() + '/' + name); }
}
const uri = name => Uri.parse(`file:///review/${name}`);
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
async function bounded(promise) {
  let timer;
  try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Workspace operation did not settle')), 3000); })]); }
  finally { clearTimeout(timer); }
}
function idleClock(start = Date.now()) {
  let now = start;
  const timers = new Map();
  return {
    Date: class extends Date { static now() { return now; } },
    setTimeout(callback, delay, ...args) {
      if (delay < 1000) return setTimeout(callback, delay, ...args);
      const timer = { unref() {} };
      timers.set(timer, { at: now + delay, callback: () => callback(...args) }); return timer;
    },
    clearTimeout(timer) { if (!timers.delete(timer)) clearTimeout(timer); },
    advance(ms) {
      now += ms;
      for (const [timer, task] of timers) if (task.at <= now) { timers.delete(timer); task.callback(); }
    },
    get now() { return now; },
    get pending() { return timers.size; }
  };
}
function fixture(t, files = [], options = {}) {
  const folder = { uri: Uri.parse('file:///review'), name: 'review', index: 0 };
  const created = new Emitter(), changed = new Emitter(), deleted = new Emitter(), closed = new Emitter(), edited = new Emitter(), saved = new Emitter();
  const configuration = new Emitter(), folders = new Emitter();
  const adapter = {
    workspaceFolders: options.folders ?? [folder], textDocuments: [],
    getConfiguration: () => ({ get: (key, fallback) => key === 'smartAnalysis.macro' ? options.macro ?? fallback : key === 'relationUpdateDelaySeconds' ? options.delaySeconds ?? fallback : fallback,
      inspect: key => options.newWorkspace ? undefined : { workspaceValue: key === 'analyzeCallbacks' ? true : undefined } }),
    getWorkspaceFolder: () => folder, asRelativePath: value => value.path.slice('/review/'.length),
    findFiles: async () => files,
    createFileSystemWatcher: pattern => {
      adapter.watchPattern = pattern;
      return { dispose() {}, onDidCreate: created.event, onDidChange: changed.event, onDidDelete: deleted.event };
    },
    onDidChangeTextDocument: edited.event, onDidCloseTextDocument: closed.event, onDidSaveTextDocument: saved.event,
    onDidChangeConfiguration: configuration.event, onDidChangeWorkspaceFolders: folders.event,
    fs: { readFile: async file => Buffer.from(options.sources?.get(file.toString()) ?? '') }
  };
  const vscode = { EventEmitter: Emitter, Uri, RelativePattern: class { constructor(base, pattern) { this.pattern = pattern; } },
    env: {}, window: { state: { focused: true } }, version: 'test', workspace: adapter };
  const module = { exports: {} };
  runInNewContext(bundle, { module, exports: module.exports, process, Buffer, URL, AbortController, setTimeout, clearTimeout,
    ...(options.clock && { Date: options.clock.Date, setTimeout: options.clock.setTimeout, clearTimeout: options.clock.clearTimeout }),
    require: name => {
      if (name === 'vscode') return vscode;
      if (name === 'node:fs/promises' && options.nodeFs) return { ...nodeFs, ...options.nodeFs };
      if (name === 'node:os' && options.temporaryDirectory) return { ...os, tmpdir: () => options.temporaryDirectory };
      return require(name);
    } });
  const workspace = new module.exports.WorkspaceIndex(options.extensionPath ?? process.cwd(), options.storage, options.foreground, options.resolveEngine, options.metadataBytes);
  t.after(async () => { const worker = workspace.worker; workspace.dispose(); await worker?.terminate(); });
  return { workspace, adapter, created, changed, deleted, closed, edited, saved, configuration, folders, vscode };
}

const lookup = { projectUri: 'file:///review', kind: 'symbols', text: 'tick' };
const hidden = t => {
  const file = uri('clock.c');
  return fixture(t, [file], { foreground: false, sources: new Map([[file.toString(),
    'static void tick(void){}\nvoid run(void){ tick(); }']]) });
};
test('switching targets before the engine starts cancels the first queued question',async t=>{
  const {workspace:w}=fixture(t,[uri('a.c'),uri('b.c')],{foreground:false});
  const events=[];
  w.sourceChanged.event(kind=>events.push(kind));
  const inputs=file=>new Map([[lookup.projectUri,new Set([file])]]);
  await w.applyInputs(inputs('a.c'));
  assert.deepEqual(events,[]);
  await w.applyInputs(inputs('b.c'));
  assert.deepEqual(events,['configuration']);
});
test('first startup inputs do not invalidate a waiting question as an explicit configuration change',async t=>{
  const {workspace:w}=fixture(t,[uri('main.c'),uri('other.c')]);
  const events=[];
  w.sourceChanged.event(kind=>events.push(kind));
  const inputs=(file)=>new Map([[lookup.projectUri,new Set([file])]]);
  await w.applyInputs(inputs('main.c'));
  await bounded(w.ready);
  assert.equal(events.includes('configuration'),false);
  await w.applyInputs(inputs('other.c'));
  assert.ok(events.includes('configuration'),'later changes still cancel obsolete searches');
});

test('build input order and navigation notes alone cannot restart source discovery',async t=>{
  const {workspace}=fixture(t,[uri('main.c'),uri('other.c')]);
  const list=names=>new Map([[lookup.projectUri,new Set(names)]]);
  await workspace.applyInputs(list(['main.c','other.c']));
  await bounded(workspace.ready);
  const revision=workspace.generation, changes=[];
  workspace.sourceChanged.event(event=>changes.push(event));
  await workspace.applyInputs(list(['other.c','main.c']),undefined,undefined,new Map([[lookup.projectUri,'Navigation only']]));
  assert.equal(workspace.generation,revision);
  assert.deepEqual(changes,[]);
  assert.equal(workspace.inputNotes.get(lookup.projectUri),'Navigation only');
});

test('a build-only file can be navigated locally without expanding the query API', async t => {
  const sdk = uri('third_party/driver.c'), main = uri('main.c');
  const { workspace, adapter } = fixture(t, [main], { foreground: false, sources: new Map([
    [sdk.toString(),'void private_tick(void) {} void run(void){} void run2(void){}'],
    [main.toString(),'void public_run(void){ private_tick(); }']
  ]) });
  const prior = adapter.getConfiguration;
  adapter.getConfiguration = (...args) => {
    const options = prior(...args);
    return { ...options, get: (key, fallback) => key === 'exclude' ? ['third_party'] : options.get(key, fallback) };
  };
  await workspace.applyInputs(new Map([[lookup.projectUri, new Set(['main.c','third_party/driver.c'])]]));
  const api = workspace.readApi();
  const result = await bounded(api.query(lookup));
  assert.equal(result.status, 'ok');
  assert.ok(workspace.index.files.has(sdk.toString()));
  assert.ok(workspace.eligible(sdk));
  assert.equal(workspace.shareable(sdk),false);
  assert.equal(result.items.length,0);
  const [symbol] = workspace.index.symbolsNamed('private_tick');
  assert.ok(symbol);
  const key = { projectUri:lookup.projectUri, revision:result.revision, kind:'relations', mode:'callers', symbolId:symbol.id };
  assert.equal((await api.query(key)).reason,'unknown-symbol');
  const visible = await api.query({...lookup,text:'run',limit:1});
  assert.equal(visible.items[0]?.name,'public_run');
  assert.equal(visible.truncated,false);
  const run=visible.items[0];
  assert.equal((await api.query({...key,mode:'callees',symbolId:run.id})).items.length,0);
  assert.equal((await api.query({...lookup,kind:'question'})).reason,'invalid-query');
});
test('query API rejects a matching counter from a previous extension host', async t => {
  const first = hidden(t).workspace.readApi();
  const result = await first.query(lookup);
  const reopened = hidden(t).workspace.readApi();
  const reply = await reopened.query({ kind:'relations', projectUri:lookup.projectUri, symbolId:result.items[0].id,
    mode:'callers', revision:result.revision });
  assert.equal(reply.reason, 'stale');
});
test('query API starts a hidden index and returns isolated symbols and caller sites without showing the UI', async t => {
  const { workspace } = hidden(t), api = workspace.readApi();
  assert.deepEqual(Object.keys(api).sort(), ['query', 'version']); assert.equal(api.version, 1); assert.ok(Object.isFrozen(api));
  assert.equal((await api.query({ ...lookup, projectUri: 'file:///other' })).reason, 'project-mismatch');
  assert.equal(workspace.worker, undefined);
  const result = await bounded(api.query(lookup));
  assert.equal(result.status, 'ok'); assert.equal(result.items[0].path, 'clock.c'); assert.equal(result.items[0].line, 1);
  assert.equal(workspace.foreground, false); assert.equal(workspace.analysisRunnable, false);
  result.items[0].conditions.push('mutated');
  assert.equal((await api.query(lookup)).items[0].conditions.length, 0);
  const op = { projectUri: lookup.projectUri, kind: 'relations', mode: 'callers', symbolId: result.items[0].id, revision: result.revision };
  const relations = await api.query(op);
  assert.equal(relations.status, 'ok'); assert.equal(relations.items[0].name, 'run');
  assert.equal(relations.items[0].line, 2); assert.equal(typeof relations.items[0].ambiguous, 'boolean');
  assert.equal((await api.query({ ...op, revision: 'old' })).reason, 'stale');
  assert.equal((await api.query({ ...lookup, kind: 'reindex' })).reason, 'invalid-query');
  assert.equal(await workspace.navigate(workspace.index, { kind: 'symbols', text: 'tick', limit: 1 }), undefined);
});
test('query API rejects dirty files, invalid scopes and user stop; leases survive panel changes and expire independently', async t => {
  const { workspace, adapter } = hidden(t), api = workspace.readApi();
  await bounded(api.query(lookup));
  adapter.textDocuments.push({ uri: uri('clock.c'), isDirty:true });
  assert.equal((await api.query(lookup)).reason, 'unsaved-sources'); adapter.textDocuments.pop();
  adapter.workspaceFolders.push({uri:uri('other')});
  assert.equal((await api.query(lookup)).reason, 'project-mismatch'); adapter.workspaceFolders.pop();
  const pending = [], navigate = workspace.navigate.bind(workspace);
  workspace.navigate = async (...args) => { const gate=deferred(); pending.push(gate); await gate.promise; return navigate(...args); };
  const cancelled = new Emitter(), token = { isCancellationRequested:false, onCancellationRequested:cancelled.event };
  const a=api.query(lookup,token), b=api.query(lookup);
  await new Promise(r=>setTimeout(r,20)); assert.equal(pending.length,2);
  workspace.setForeground(true); workspace.setForeground(false);
  token.isCancellationRequested=true; cancelled.fire();
  assert.equal((await bounded(a)).reason,'cancelled'); assert.equal(cancelled.listeners.size,0);
  assert.equal(workspace.analysisRunnable,true); pending[1].resolve(); pending[0].resolve();
  assert.equal((await bounded(b)).status,'ok'); assert.equal(workspace.analysisRunnable,false);
  const c=api.query(lookup); await new Promise(r=>setTimeout(r,20));
  workspace.stopAnalysis();
  assert.equal((await bounded(c)).reason,'analysis-paused'); pending[2].resolve();
  assert.equal((await api.query(lookup)).reason,'analysis-paused');
  assert.equal(workspace.analysisRunnable,false);
});
test('query API discards answers after an index replacement and releases blocked requests on disposal', async t => {
  const {workspace} = hidden(t), api=workspace.readApi();
  await bounded(api.query(lookup));
  const started=deferred(),gate=deferred();
  workspace.navigate=async()=>{started.resolve();await gate.promise;return {value:[]};};
  const pending=api.query(lookup);await bounded(started.promise);
  workspace.advanceRevision();gate.resolve();
  assert.equal((await bounded(pending)).reason,'stale');
  await bounded(workspace.reindex());
  const second=deferred();workspace.navigate=()=>{second.resolve();return new Promise(()=>{});};
  const disposed=api.query(lookup);await bounded(second.promise);await workspace.dispose();
  assert.equal((await bounded(disposed)).reason,'closed');
});

test('hidden startup waits for the Dynsight panel before discovering files or starting a worker', async t => {
  const file = uri('foreground.c');
  const { workspace, adapter } = fixture(t, [file], { foreground: false, sources: new Map([[file.toString(), 'void foreground(void){}']]) });
  let discoveries = 0;
  adapter.findFiles = async () => { discoveries++; return [file]; };
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(discoveries, 0);
  assert.equal(workspace.worker, undefined);
  workspace.setForeground(true);
  await bounded(workspace.ready);
  assert.equal(workspace.status, 'Index ready');
  assert.equal(workspace.index.symbols()[0].name, 'foreground');
});

test('hidden Rebuild starts directly and coalesces the same request until cache publication', async t => {
  const storage = await mkdtemp(path.join(os.tmpdir(), 'dynsight-background-'));
  t.after(() => rm(storage, { recursive: true, force: true }));
  const file = uri('background.c');
  const { workspace, adapter } = fixture(t, [file], { storage, foreground: false, sources: new Map([[file.toString(), 'void background(void){}']]) });
  const find = adapter.findFiles;
  let scans = 0;
  adapter.findFiles = async (...args) => { scans++; return find(...args); };
  await bounded(Promise.all([workspace.reindex(), workspace.reindex('toolbar')]));
  assert.equal(workspace.foreground, false);
  assert.equal(scans, 1, 'the initial command skips startup restoration and shares one discovery');
  assert.equal(workspace.diagnostics.index.rebuildCount, 1);
  assert.equal(workspace.diagnostics.index.rebuilds.at(-1).reason, 'command');
  assert.equal(workspace.diagnostics.index.cache.saved, 1);
  assert.equal(JSON.parse(await readFile(path.join(storage, 'analysis-cache', 'manifest.json'), 'utf8')).entries.length, 1);
});

test('callback settings reflect a configuration change while indexing is dormant', async t => {
  const file = uri('callback-setting.c');
  const { workspace, adapter, configuration } = fixture(t, [file]);
  await bounded(workspace.ready);
  const getConfiguration = adapter.getConfiguration;
  let macro = true;
  adapter.getConfiguration = () => {
    const config = getConfiguration();
    return { ...config, get: (key, fallback) => key === 'smartAnalysis.macro' ? macro : config.get(key, fallback) };
  };
  assert.equal(workspace.analyzeCallbacks, true);
  workspace.setForeground(false);
  macro = false;
  configuration.fire({ affectsConfiguration: key => key === 'dynsight.smartAnalysis.macro' });
  assert.equal(workspace.analyzeCallbacks, false);
  assert.equal(workspace.analysisRunnable, false);
  workspace.setForeground(true);
  await bounded(workspace.whenIdle());
  assert.equal(workspace.analyzeCallbacks, false);
});

test('a scope change before first activation is consumed by the first hidden Rebuild', async t => {
  const file = uri('new-scope.c');
  const { workspace, adapter, configuration } = fixture(t, [file], { foreground: false, sources: new Map([[file.toString(), 'void scoped(void){}']]) });
  let scans = 0;
  adapter.findFiles = async () => { scans++; return [file]; };
  configuration.fire({ affectsConfiguration: key => key === 'dynsight.include' });
  await bounded(workspace.reindex());
  assert.equal(scans, 1);
  assert.equal(workspace.stable, true);
  assert.equal(workspace.analysisRunnable, false);
});

for (const mode of ['fast Rebuild', 'debounced Rebuild', 'refocused Rebuild', 'Resume']) test(`hidden ${mode} waits for a replacement cache save`, async t => {
  const storage = await mkdtemp(path.join(os.tmpdir(), 'dynsight-background-cache-retry-'));
  t.after(() => rm(storage, { recursive: true, force: true }));
  const file = uri('cache-retry.c');
  const sources = new Map([[file.toString(), 'void unchanged(void){}']]);
  const { workspace, changed } = fixture(t, [file], { storage, sources });
  await bounded(workspace.ready);
  if (mode === 'Resume') {
    sources.set(file.toString(), 'void edited(void){}');
    changed.fire(file);
    await bounded(workspace.whenIdle());
  }
  workspace.setForeground(false);
  const previous = deferred(), firstSave = deferred(), secondSave = deferred(), release = deferred();
  const request = workspace.request.bind(workspace);
  let saves = 0;
  workspace.request = message => {
    if (message.type !== 'cache-save') return request(message);
    if (++saves === 1) { firstSave.resolve(); return { id: -1, promise: previous.promise }; }
    secondSave.resolve();
    return { id: -2, promise: release.promise.then(() => request(message).promise) };
  };
  const rebuilding = mode === 'Resume' ? workspace.resumeAnalysis() : workspace.reindex();
  try {
    await bounded(firstSave.promise);
    changed.fire(file);
    if (mode === 'debounced Rebuild' || mode === 'refocused Rebuild') {
      await bounded((async () => { while (!workspace.deferredSources.size) await new Promise(resolve => setTimeout(resolve, 10)); })());
      if (mode === 'refocused Rebuild') {
        workspace.setForeground(true);
        await new Promise(resolve => setImmediate(resolve));
        workspace.setForeground(false);
      }
    }
    previous.resolve({ saved: false, reason: 'Cache save cancelled' });
    await bounded(secondSave.promise);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(workspace.analysisRunnable, true, 'the replacement cache save owns the background job');
    if (mode !== 'Resume') {
      assert.equal(workspace.diagnostics.index.rebuilds.at(-1).outcome, 'running');
      assert.equal(workspace.status, 'Saving index cache…');
    }
  } finally {
    previous.resolve({ saved: false, reason: 'Cache save cancelled' });
    release.resolve();
  }
  await bounded(rebuilding);
  assert.equal(workspace.diagnostics.index.cache.state, 'updated');
  assert.equal(workspace.analysisRunnable, false);
});

for (const mode of ['startup', 'manual']) test(`${mode} Rebuild publishes edits saved during a source read`, async t => {
  const storage = await mkdtemp(path.join(os.tmpdir(), 'dynsight-rebuild-edit-'));
  t.after(() => rm(storage, { recursive: true, force: true }));
  const files = ['first.c', 'second.c'].map(uri);
  const sources = new Map(files.map((file, n) => [file.toString(), `void original${n}(void){}`]));
  if (mode === 'manual') {
    const old = fixture(t, files, { storage, sources, macro: false }).workspace;
    await bounded(old.ready); await old.dispose();
  }
  const { workspace, adapter, saved } = fixture(t, files, { storage, sources });
  if (mode === 'manual') {
    await bounded(workspace.ready);
    assert.equal(workspace.diagnostics.index.cache.state, 'incompatible');
    workspace.setForeground(false);
  }
  const read = adapter.fs.readFile;
  let reads = 0, progress;
  adapter.fs.readFile = async file => {
    const contents = read(file);
    if (file === files[0] && ++reads === 2) progress = workspace.status;
    if (file === files[mode === 'startup' ? 0 : 1] && reads === 1) {
      sources.set(files[0].toString(), 'void replacement(void){}');
      saved.fire({ uri: files[0] });
    }
    return contents;
  };
  await bounded(mode === 'manual' ? workspace.reindex() : workspace.ready);
  assert.equal(workspace.diagnostics.index.rebuilds.at(-1).files.indexed, 2);
  assert.equal(progress, 'Updating C sources…');
  assert.equal(workspace.diagnostics.index.cache.state, 'updated');
  assert.equal(workspace.diagnostics.index.rebuilds.at(-1).outcome, 'completed');
  assert.equal(workspace.diagnostics.index.deferredUpdate, undefined);
  await workspace.dispose();
  const next = fixture(t, files, { storage, sources }).workspace;
  await bounded(next.ready);
  assert.equal(next.diagnostics.index.cache.state, 'restored');
  assert.equal(next.diagnostics.index.sourceParses, 0);
  assert.ok(next.index.symbols().some(symbol => symbol.name === 'replacement'));
});

test('a settings change while processing a saved edit during hidden startup replaces the rebuild', async t => {
  const storage = await mkdtemp(path.join(os.tmpdir(), 'dynsight-rebuild-settings-'));
  t.after(() => rm(storage, { recursive: true, force: true }));
  const file = uri('first.c'), sources = new Map([[file.toString(), 'void original(void){}']]);
  const options = { storage, sources, foreground: false, macro: true };
  const { workspace, adapter, saved, configuration } = fixture(t, [file], options);
  const read = adapter.fs.readFile;
  let reads = 0;
  adapter.fs.readFile = async uri => {
    const contents = read(uri);
    if (++reads === 1) {
      sources.set(uri.toString(), 'void replacement(void){}');
      saved.fire({ uri });
    } else if (reads === 2) {
      options.macro = false;
      configuration.fire({ affectsConfiguration: name => name === 'dynsight.smartAnalysis.macro' });
    }
    return contents;
  };
  await bounded(workspace.reindex());
  await bounded(workspace.whenIdle());
  await workspace.dispose();
  const next = fixture(t, [file], { storage, sources, macro: false }).workspace;
  await bounded(next.ready);
  assert.equal(next.diagnostics.index.cache.state, 'restored');
  assert.ok(next.index.symbols().some(symbol => symbol.name === 'replacement'));
});

test('Resume lets Rebuild process a save queued between idle checks', async t => {
  const file = uri('resume.c'), sources = new Map([[file.toString(), 'void original(void){}']]);
  let debounce, resume;
  const clock = { Date, clearTimeout, setTimeout(callback, delay, ...args) {
    if (delay === 100) { debounce = callback; return {}; }
    if (delay === 30 && debounce) {
      const save = debounce; debounce = undefined;
      queueMicrotask(() => { save(); resume = workspace.resumeAnalysis().catch(error => error); });
    }
    return setTimeout(callback, delay, ...args);
  } };
  const { workspace, adapter, saved } = fixture(t, [file], { sources, clock });
  await bounded(workspace.ready);
  const read = adapter.fs.readFile;
  adapter.fs.readFile = async uri => {
    adapter.fs.readFile = read;
    const contents = read(uri);
    sources.set(uri.toString(), 'void latest(void){}');
    saved.fire({ uri });
    return contents;
  };
  // A microtask loop also blocks the test timeout. Fail it synchronously.
  const drain = workspace.drainDeferredSources.bind(workspace);
  let checks = 0;
  workspace.drainDeferredSources = epoch => {
    assert.ok(++checks < 1000, 'Resume must yield to the rebuild timer');
    return drain(epoch);
  };
  await bounded(workspace.reindex());
  assert.ok(resume);
  assert.equal(await bounded(resume), undefined);
  assert.equal(workspace.status, 'Index ready');
  assert.ok(workspace.index.symbols().some(symbol => symbol.name === 'latest'));
});

for (const changes of [1, 2, 3]) test(`mid-scan settings changes preserve the saved file list (changes=${changes})`, async t => {
  const storage = await mkdtemp(path.join(os.tmpdir(), 'dynsight-rebuild-scan-'));
  t.after(() => rm(storage, { recursive: true, force: true }));
  const files = ['first.c', 'second.c', 'third.c'].map(uri), options = { storage, macro: true };
  const { workspace, adapter, configuration } = fixture(t, files, options);
  await bounded(workspace.ready);
  const read = adapter.fs.readFile;
  let toggles = 0;
  const toggle = () => {
    toggles++;
    options.macro = !options.macro;
    configuration.fire({ affectsConfiguration: name => name === 'dynsight.smartAnalysis.macro' });
  };
  adapter.fs.readFile = async file => {
    if (file === files.at(-1) && (!toggles || toggles < changes - 1)) toggle();
    return read(file);
  };
  adapter.findFiles = async () => {
    if (toggles && toggles === changes - 1) {
      // Let the previous scan return from its last read during rediscovery.
      await new Promise(resolve => setImmediate(resolve));
      toggle();
    }
    return files;
  };
  await bounded(workspace.reindex());
  await bounded(workspace.whenIdle());
  assert.equal(toggles, changes);
  assert.equal(workspace.sourceFiles.size, files.length);
  await workspace.dispose();
  const next = fixture(t, files, options).workspace;
  await bounded(next.ready);
  assert.equal(next.diagnostics.index.cache.restored, files.length);
  assert.equal(next.diagnostics.index.sourceParses, 0);
});

test('Rebuild with unsaved sources stays partial and preserves the previous cache', async t => {
  const storage = await mkdtemp(path.join(os.tmpdir(), 'dynsight-rebuild-dirty-'));
  t.after(() => rm(storage, { recursive: true, force: true }));
  const file = uri('dirty.c'), sources = new Map([[file.toString(), 'void original(void){}']]);
  const { workspace, adapter, saved } = fixture(t, [file], { storage, sources });
  await bounded(workspace.ready);
  const manifest = path.join(storage, 'analysis-cache', 'manifest.json'), previous = await readFile(manifest, 'utf8');
  const document = { uri: file, isDirty: true, getText: () => 'void edited(void){}' };
  adapter.textDocuments = [document];
  await bounded(workspace.reindex());
  assert.equal(await readFile(manifest, 'utf8'), previous);
  assert.match(workspace.status, /Unsaved changes/);
  assert.equal(workspace.diagnostics.index.rebuilds.at(-1).outcome, 'partial');
  document.isDirty = false; sources.set(file.toString(), document.getText()); saved.fire(document);
  await bounded(workspace.whenIdle());
  assert.equal(workspace.status, 'Index ready');
  assert.notEqual(await readFile(manifest, 'utf8'), previous);
});

test('changing the build profile during hidden Rebuild saves only the current profile', async t => {
  const storage = await mkdtemp(path.join(os.tmpdir(), 'dynsight-background-profile-'));
  t.after(() => rm(storage, { recursive: true, force: true }));
  const file = uri('profile.c');
  const { workspace } = fixture(t, [file], { storage, sources: new Map([[file.toString(), 'void profile(void){}']]) });
  await bounded(workspace.ready);
  workspace.setForeground(false);
  const manifest = path.join(storage, 'analysis-cache', 'manifest.json');
  const previous = await readFile(manifest, 'utf8');
  const entered = deferred(), send = workspace.worker.postMessage.bind(workspace.worker);
  const queued = [];
  workspace.worker.postMessage = message => {
    if (queued.length || message.type === 'cache-save') { queued.push(message); entered.resolve(); }
    else send(message);
  };
  const profile = { id: 'review-build', fingerprint: 'current', entry: { id: 'review-build', rootUri: 'file:///review',
    entryUri: 'file:///review/Makefile', cwdUri: 'file:///review', dialect: 'make', args: [], evidence: [] },
    units: [], coverage: 'partial', dependencies: [], relevantEnvironment: [], issues: [] };
  const rebuilding = workspace.reindex();
  let selecting;
  try {
    await bounded(entered.promise);
    selecting = workspace.setBuildProfile(profile);
  } finally {
    workspace.worker.postMessage = send;
    queued.forEach(send);
  }
  await bounded(Promise.all([rebuilding, selecting]));
  assert.equal(await readFile(manifest, 'utf8'), previous, 'the superseded save cannot publish its cache');
  const current = JSON.parse(await readFile(path.join(storage, 'analysis-cache', 'profiles', profile.id, 'manifest.json'), 'utf8'));
  assert.deepEqual(current.entries.map(entry => entry.uri), [file.toString()]);
  assert.equal(workspace.analysisRunnable, false);
});

test('Stop during hidden Rebuild discovery leaves the last published cache intact', async t => {
  const storage = await mkdtemp(path.join(os.tmpdir(), 'dynsight-background-stop-'));
  t.after(() => rm(storage, { recursive: true, force: true }));
  const file = uri('current.c');
  const { workspace, adapter } = fixture(t, [file], { storage, sources: new Map([[file.toString(), 'void current(void){}']]) });
  await bounded(workspace.ready);
  const manifestPath = path.join(storage, 'analysis-cache', 'manifest.json'), manifest = await readFile(manifestPath, 'utf8');
  const started = deferred(), release = deferred();
  adapter.findFiles = async () => { started.resolve(); await release.promise; return [file]; };
  const rebuilding = workspace.reindex();
  await bounded(started.promise);
  workspace.setForeground(false);
  assert.equal(workspace.indexProgress, 'Discovering C sources…');
  workspace.stopAnalysis();
  release.resolve();
  await bounded(rebuilding);
  assert.match(workspace.status, /stopped.*Rebuild Index/i);
  assert.equal(workspace.stable, false);
  assert.equal(await readFile(manifestPath, 'utf8'), manifest);
  assert.equal(workspace.diagnostics.index.rebuilds.at(-1).outcome, 'cancelled');
});

test('disposing a hidden workspace waits for its engine and leaves a second workspace running', async t => {
  const { workspace: first } = fixture(t), { workspace: second } = fixture(t);
  await bounded(Promise.all([first.ready, second.ready]));
  const stoppedPid = first.worker.pid, otherPid = second.worker.pid;
  first.setForeground(false);
  const stopped = first.dispose();
  assert.ok(stopped && typeof stopped.then === 'function', 'deactivation can await engine shutdown');
  assert.equal(first.dispose(), stopped, 'parallel disposal waits for the same engine exit');
  await bounded(stopped);
  assert.throws(() => process.kill(stoppedPid, 0), { code: 'ESRCH' });
  assert.doesNotThrow(() => process.kill(otherPid, 0));
});

test('a new workspace reclaims scratch left by a killed host and preserves a live host', { timeout: 10000 }, async t => {
  const temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), 'dynsight-scratch-test-'));
  const peer = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  const owner = spawn(process.execPath, ['--input-type=module', '-e', `
    import { require as requireTs } from 'tsx/cjs/api';
    import path from 'node:path';
    const load = name => requireTs(path.resolve('src', name), import.meta.url);
    const { AnalysisProcess } = load('analysis-process.ts');
    const { SearchStore } = load('search-store.ts');
    const { RelationIndex } = load('relations.ts');
    const store = SearchStore.temporary('portable'), index = new RelationIndex('paged', store);
    const engine = new AnalysisProcess(path.resolve('dist'), store.filename, process.execPath, true);
    engine.on('message', reply => {
      if (reply.id !== 1) return;
      if (reply.error) throw new Error(reply.error);
      index.update(reply.result);
      process.send(engine.pid);
    });
    engine.postMessage({ id: 1, uri: 'file:///scratch.c', text: '/*' + 'x'.repeat(5000) + '*/ void f(void){}', skip: true });
  `], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    env: { ...process.env, TMPDIR: temporaryDirectory, TMP: temporaryDirectory, TEMP: temporaryDirectory } });
  let workspace;
  t.after(async () => {
    await workspace?.dispose();
    for (const child of [owner, peer]) if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill('SIGKILL'); await exited;
    }
    await rm(temporaryDirectory, { recursive: true, force: true, maxRetries: 3 });
  });
  const exited = once(owner, 'exit');
  const [pid] = await bounded(once(owner, 'message'));
  assert.ok(Number.isInteger(pid) && pid > 0);
  const abandoned = (await readdir(temporaryDirectory)).filter(name => /^dynsight-(search|navigation|worker)-/.test(name));
  assert.equal(abandoned.length, 3);
  const retained = [`dynsight-worker-${peer.pid}-Abc123`, 'dynsight-search-Old123', 'unrelated'];
  if (process.platform === 'linux') retained.push(
    'dynsight-worker-2147483647-Abc123', 'dynsight-search-2147483647-ns1-Def456');
  for (const name of retained) await mkdir(path.join(temporaryDirectory, name));
  owner.kill('SIGKILL'); await bounded(exited);
  for (let i = 0; i < 100; i++) {
    try { process.kill(pid, 0); }
    catch (error) { assert.equal(error.code, 'ESRCH'); break; }
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });

  ({ workspace } = fixture(t, [], { temporaryDirectory }));
  await bounded(workspace.ready);
  let files = await readdir(temporaryDirectory);
  for (let i = 0; i < 60 && abandoned.some(name => files.includes(name)); i++) {
    await new Promise(resolve => setTimeout(resolve, 25));
    files = await readdir(temporaryDirectory);
  }
  assert.deepEqual(abandoned.filter(name => files.includes(name)), []);
  assert.ok(retained.every(name => files.includes(name)));
});

test('closing during Rebuild stops the previous engine before any replacement can start', async t => {
  const { workspace } = fixture(t);
  await bounded(workspace.ready);
  const previous = workspace.worker, started = deferred(), unblock = deferred();
  const terminate = previous.terminate.bind(previous);
  previous.terminate = () => { started.resolve(); return unblock.promise.then(terminate); };
  workspace.workerError = new Error('Restart required');
  const rebuilding = workspace.reindex();
  try {
    await bounded(started.promise);
    assert.equal(workspace.worker, previous, 'a replacement must wait for the old engine to exit');
    const quitting = workspace.dispose();
    unblock.resolve();
    await bounded(Promise.all([quitting, rebuilding]));
    assert.equal(workspace.worker, previous, 'disposal prevents another engine from starting');
    assert.throws(() => process.kill(previous.pid, 0), { code: 'ESRCH' });
  } finally { unblock.resolve(); await rebuilding; await terminate(); }
});

for (const close of [false, true]) test(`runtime installation responds to ${close ? 'window disposal' : 'hiding after activation'}`, async t => {
  const started = deferred(), installed = deferred();
  let calls = 0;
  const { workspace } = fixture(t, [], { foreground: false, resolveEngine: async () => {
    calls++; started.resolve(); return installed.promise;
  } });
  assert.equal(calls, 0);
  workspace.setForeground(true);
  await bounded(started.promise);
  workspace.setForeground(false);
  if (close) await workspace.dispose();
  installed.resolve(process.execPath);
  await bounded(workspace.ready);
  assert.equal(!!workspace.worker, !close);
});

test('a failed engine installation retries on Rebuild and loads the workspace build configuration', async t => {
  const file = uri('retry.c');
  let attempts = 0, buildInitializations = 0;
  const { workspace } = fixture(t, [file], { foreground: false, sources: new Map([[file.toString(), 'void retry(void){}']]),
    resolveEngine: async () => {
      if (++attempts === 1) throw new Error('download interrupted');
      return process.execPath;
    } });
  workspace.setBuildInitializer(async () => { buildInitializations++; });
  workspace.setForeground(true);
  await bounded(workspace.ready);
  assert.match(workspace.status, /download interrupted/);
  assert.equal(workspace.worker, undefined);
  await bounded(workspace.reindex());
  assert.equal(attempts, 2);
  assert.equal(buildInitializations, 1);
  assert.equal(workspace.index.findFunctions('retry', 1)[0].name, 'retry');
});

test('concurrent Rebuild commands share an installation retry and tolerate file deletion while unavailable', async t => {
  const file = uri('gone.c'), first = deferred(), retry = deferred(), started = deferred();
  let attempts = 0;
  const { workspace, deleted } = fixture(t, [], { foreground: false, resolveEngine: () => {
    if (++attempts === 1) { started.resolve(); return first.promise; }
    return retry.promise;
  } });
  workspace.setForeground(true);
  await bounded(started.promise);
  const both = Promise.all([workspace.reindex(), workspace.reindex()]);
  first.reject(new Error('download unavailable'));
  await bounded(workspace.ready);
  deleted.fire(file);
  retry.resolve(process.execPath);
  await bounded(both);
  assert.equal(attempts, 2);
});

test('restarting a crashed native engine rechecks its executable before spawning', async t => {
  let checks = 0;
  const { workspace } = fixture(t, [], { foreground: false, resolveEngine: async () => { checks++; return process.execPath; } });
  workspace.setForeground(true);
  await bounded(workspace.ready);
  await workspace.worker.terminate();
  await bounded(workspace.reindex());
  assert.equal(checks, 2);
});

test('local unopened files are read by the engine and an open editor supplies its unsaved contents', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dynsight-engine-source-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = Uri.parse(new URL('saved.c', 'file://' + dir + '/').href);
  file.scheme = 'file';
  await writeFile(path.join(dir, 'saved.c'), 'void saved(void){}');
  const { workspace, adapter } = fixture(t, [file], { foreground: false });
  adapter.fs.readFile = async () => { throw new Error('extension host read a local file'); };
  workspace.setForeground(true);
  await bounded(workspace.ready);
  assert.equal(workspace.index.findFunctions('saved', 1)[0]?.name, 'saved');
  adapter.textDocuments = [{ uri: file, isDirty: true, isClosed: false, getText: () => 'void unsaved(void){}' }];
  await workspace.enqueue(file);
  assert.equal(workspace.index.findFunctions('unsaved', 1)[0]?.name, 'unsaved');
  assert.equal(workspace.index.symbolsNamed('saved').length, 0);
});

test('workspace indexes both ends of a source over two million characters and its unsaved edit', async t => {
  const file = Uri.parse('vscode-remote://workspace/review/large.c');
  const text = 'void first(void){}\n/*' + 'x'.repeat(2_000_000) + '*/\nvoid last(void){}';
  const { workspace, adapter, edited } = fixture(t, [file], { sources: new Map([[file.toString(), text]]) });
  await workspace.ready;
  assert.equal(workspace.diagnostics.index.failedSources, 0);
  assert.equal(workspace.index.symbolsNamed('first').length, 1);
  assert.equal(workspace.index.symbolsNamed('last').length, 1);

  const document = { uri: file, isDirty: true, isClosed: false, getText: () => text.replace('void last', 'void edited_last') };
  adapter.textDocuments = [document];
  edited.fire({ document, contentChanges: [{}] });
  await bounded(workspace.whenIdle());
  assert.equal(workspace.diagnostics.index.failedSources, 0);
  assert.equal(workspace.index.symbolsNamed('first').length, 1);
  assert.equal(workspace.index.symbolsNamed('last').length, 0);
  assert.equal(workspace.index.symbolsNamed('edited_last').length, 1);
});

test('hiding Dynsight during a startup file read keeps indexing on the same worker', async t => {
  const first = uri('first.c'), second = uri('second.c');
  const { workspace, adapter } = fixture(t, [first, second]);
  const reading = deferred(), release = deferred(), reads = [];
  adapter.fs.readFile = async file => {
    reads.push(file.toString());
    if (file === first) { reading.resolve(); await release.promise; }
    return Buffer.from('void target(void){}');
  };
  await bounded(reading.promise);
  const worker = workspace.worker;
  workspace.setForeground(false);
  release.resolve();
  await bounded(workspace.ready);
  assert.equal(workspace.foreground, false);
  assert.deepEqual(reads, [first.toString(), second.toString()]);
  assert.equal(workspace.diagnostics.index.sourceParses, 2);
  assert.equal(workspace.worker, worker);
  assert.equal(workspace.index.files.size, 2);
});

for (const stage of ['before derive', 'during transfer']) test(`a startup relation request completes while hiding Dynsight ${stage}`, async t => {
  const file = uri('foreground-relations.c');
  const source = 'void target(void){}\n' + Array.from({ length: 300 }, (_, n) => `void caller_${n}(void){target();}`).join('\n');
  const { workspace } = fixture(t, [file], { sources: new Map([[file.toString(), source]]) });
  const paused = deferred();
  const hide = () => {
    workspace.setForeground(false);
    paused.resolve();
  };
  if (stage === 'before derive') {
    const listener = workspace.changed.event(() => {
      if (!workspace.foreground || workspace.status !== 'Preparing basic relations…') return;
      listener.dispose(); hide();
    });
  } else {
    const beforeHost = message => {
      if (message.type !== 'derived-file') return;
      workspace.worker.off('message', beforeHost); hide();
    };
    workspace.worker.prependListener('message', beforeHost);
  }
  await bounded(paused.promise);
  const worker = workspace.worker, before = workspace.diagnostics.index;
  await bounded(workspace.ready);
  assert.equal(workspace.foreground, false);
  assert.equal(workspace.stable, true);
  assert.equal(workspace.worker, worker);
  assert.equal(workspace.diagnostics.index.relationPasses, before.relationPasses);
  assert.equal(workspace.diagnostics.index.sourceParses, before.sourceParses);
  const target = workspace.index.symbols().find(symbol => symbol.name === 'target');
  assert.equal(workspace.index.relations(target.id, 'callers').length, 300);
});

test('the workspace indexes source in a separate process and recreates it after exit', async t => {
  const file = uri('isolated.c');
  const { workspace } = fixture(t, [file], { sources: new Map([[file.toString(), 'void isolated(void){}']]) });
  await workspace.ready; await bounded(workspace.whenIdle());
  const previous = workspace.worker;
  assert.ok(previous.pid > 0 && previous.pid !== process.pid, 'analysis must have its own process and V8 heap');
  assert.equal(workspace.status, 'Index ready');
  await previous.terminate();
  assert.ok(workspace.workerError);
  await bounded(workspace.reindex()); await bounded(workspace.whenIdle());
  assert.notEqual(workspace.worker.pid, previous.pid);
  assert.equal(workspace.status, 'Index ready');
  assert.equal(workspace.index.symbols()[0].name, 'isolated');
});

test('each detailed file reaches the index before the derive request completes', async t => {
  const file = uri('relation-transfer.c');
  const source = 'typedef void(*CB)(void);void target(void){}void run(void){CB cb=target;cb();}';
  const { workspace } = fixture(t, [file], { sources: new Map([[file.toString(), source]]) });
  const transfers = [];
  let receivedBeforeCompletion;
  workspace.worker.on('message', ({ type, file: transferred, result }) => {
    if (type === 'derived-file') transfers.push(transferred.uri);
    if (result?.stale === false) receivedBeforeCompletion = workspace.index.files.get(file.toString())?.references.some(ref => ref.callKind === 'inferred');
  });
  await workspace.ready; await bounded(workspace.whenIdle());
  assert.equal(workspace.status, 'Index ready');
  assert.deepEqual(transfers, [file.toString()]);
  assert.equal(receivedBeforeCompletion, true);
  assert.ok(workspace.index.files.get(file.toString()).references.some(ref => ref.name === 'target' && ref.callKind === 'inferred'));
});

for (const startup of [false, true]) test(`foreground replay ${startup ? 'during' : 'after'} startup reads a hidden batch one file at a time`, async t => {
  const { workspace, adapter, created } = fixture(t, [], { foreground: !startup });
  if (!startup) await bounded(workspace.ready);
  const fileCount = 80;
  const entered = deferred(), release = deferred();
  let reads = 0, activeReads = 0, peakReads = 0;
  adapter.fs.readFile = async () => {
    reads++; activeReads++;
    peakReads = Math.max(peakReads, activeReads);
    entered.resolve(); await release.promise;
    activeReads--;
    return Buffer.from('void changed(void){}');
  };
  workspace.setForeground(false);
  for (let n = 0; n < fileCount; n++) created.fire(uri(`hidden-${n}.c`));
  try {
    assert.equal(reads, 0);
    workspace.setForeground(true);
    await bounded(entered.promise);
    await new Promise(resolve => setTimeout(resolve, 25));
    assert.equal(reads, 1);
    workspace.setForeground(false);
    release.resolve();
    await new Promise(resolve => setTimeout(resolve, 25));
    assert.equal(reads, 1);
  } finally { release.resolve(); workspace.setForeground(true); }
  await bounded(workspace.whenIdle());
  assert.equal(peakReads, 1);
  assert.equal(workspace.index.files.size, fileCount);
});

for (const hidden of [false, true]) test(`unparsed temporary sources do not defer relations or interrupt a run (hidden=${hidden})`, async t => {
  const clock = idleClock(), file = uri('existing.c');
  const { workspace, created, deleted, changed } = fixture(t, [file], { clock });
  await bounded(workspace.ready);
  const revision = workspace.revision, removals = [], invalidations = [];
  const send = workspace.worker.postMessage.bind(workspace.worker);
  workspace.worker.postMessage = message => { if (message.type === 'remove') removals.push(message.uri); send(message); };
  workspace.sourceChanged.event(kind => invalidations.push(kind));
  if (hidden) workspace.setForeground(false);
  for (let i = 0; i < 30; i++) {
    const copy = uri('build/scratch/' + i + '.c');
    created.fire(copy); changed.fire(copy); deleted.fire(copy);
  }
  if (hidden) workspace.setForeground(true);
  await bounded(workspace.whenIdle());
  assert.equal(workspace.revision, revision);
  assert.deepEqual(removals, []);
  assert.deepEqual(invalidations, []);
  assert.equal(workspace.diagnostics.index.deferredUpdate, undefined);
  assert.equal(workspace.stable, true);
  deleted.fire(file); await bounded(workspace.whenIdle());
  const due = workspace.diagnostics.index.deferredUpdate.at;
  clock.advance(500);
  deleted.fire(file); await bounded(workspace.whenIdle());
  assert.equal(workspace.diagnostics.index.deferredUpdate.at, due);
  assert.deepEqual(removals, [file.toString()]);
});

test('an unread creation during basic transfer cannot discard the active relation pass', async t => {
  const file = uri('caller.c'), scratch = uri('build/copy.c');
  const { workspace, created, deleted } = fixture(t, [file], { sources: new Map([[file.toString(),latest]]) });
  await bounded(workspace.ready);
  const passes = workspace.diagnostics.index.relationPasses;
  let pending = false, accepted;
  workspace.worker.prependListener('message', message => {
    if (message.type === 'basic-ready' && accepted === undefined) { pending = true; created.fire(scratch); }
  });
  const send = workspace.worker.postMessage.bind(workspace.worker);
  workspace.worker.postMessage = message => {
    if (pending && message.type === 'transfer-ack') {
      accepted = message.accepted; pending = false; deleted.fire(scratch);
    }
    send(message);
  };
  await bounded(workspace.resumeAnalysis());
  assert.equal(accepted, true);
  assert.equal(workspace.diagnostics.index.relationPasses, passes + 1);
  assert.equal(workspace.status, 'Index ready');
});

test('hidden deletes defer index changes and persist one snapshot on replay', async t => {
  const storage = await mkdtemp(path.join(os.tmpdir(), 'dynsight-hidden-delete-'));
  t.after(() => rm(storage, { recursive: true, force: true }));
  const files = Array.from({ length: 8 }, (_, n) => uri(`removed-${n}.c`));
  const pendingSizes = [];
  const { workspace, deleted } = fixture(t, files, { storage,
    sources: new Map(files.map(file => [file.toString(), 'void target(void){}'])),
    nodeFs: { async writeFile(filename, data) {
      if (filename.endsWith('pending-analysis.json.tmp')) pendingSizes.push(JSON.parse(data).uris.length);
      return writeFile(filename, data);
    } }
  });
  await bounded(workspace.ready);
  const removals = [];
  const send = workspace.worker.postMessage.bind(workspace.worker);
  workspace.worker.postMessage = message => { if (message.type === 'remove') removals.push(message.uri); send(message); };
  workspace.setForeground(false);
  for (const file of files) deleted.fire(file);
  await workspace.pendingWrite;
  assert.equal(workspace.index.files.size, files.length);
  assert.deepEqual(removals, []);
  assert.deepEqual(pendingSizes, []);
  workspace.setForeground(true);
  await bounded(workspace.whenIdle());
  assert.equal(workspace.index.files.size, 0);
  assert.deepEqual(removals, files.map(file => file.toString()));
  assert.deepEqual(pendingSizes, [files.length]);
});

test('hidden delete and create events preserve the latest event for each file', async t => {
  const recreated = uri('recreated.c'), removed = uri('removed.c');
  const sources = new Map([[recreated.toString(), 'void old(void){}']]);
  const { workspace, created, deleted } = fixture(t, [recreated], { sources });
  await bounded(workspace.ready);
  workspace.setForeground(false);
  deleted.fire(recreated);
  sources.set(recreated.toString(), 'void recreated(void){}');
  created.fire(recreated);
  created.fire(removed);
  deleted.fire(removed);
  workspace.setForeground(true);
  await bounded(workspace.whenIdle());
  assert.deepEqual(Array.from(workspace.index.symbols(), symbol => symbol.name), ['recreated']);
  assert.equal(workspace.failures.size, 0);
});

test('a callback settings change does not drop a creation queued while hidden', async t => {
  const old = uri('old.c'), added = uri('added.c'), files = [old];
  const { workspace, adapter, created, configuration } = fixture(t, files, { sources: new Map([[old.toString(), 'void old(void){}']]) });
  await bounded(workspace.ready);
  const prior = adapter.fs.readFile.bind(adapter.fs);
  const reading = deferred(), release = deferred();
  adapter.fs.readFile = async file => {
    if (file.toString() !== added.toString()) return prior(file);
    reading.resolve(); await release.promise;
    return Buffer.from('void added(void){}');
  };
  workspace.setForeground(false);
  files.push(added); created.fire(added);
  const configured = adapter.getConfiguration.bind(adapter);
  adapter.getConfiguration = () => {
    const config = configured();
    return { get: (key, fallback) => key === 'analyzeCallbacks' ? false : config.get(key, fallback),
      inspect: key => key === 'analyzeCallbacks' ? { workspaceValue: false } : config.inspect(key) };
  };
  configuration.fire({ affectsConfiguration: key => key === 'dynsight.analyzeCallbacks' });
  try {
    workspace.setForeground(true);
    await bounded(reading.promise);
    await bounded(workspace.reconciling);
  } finally { release.resolve(); }
  await bounded(workspace.whenIdle());
  assert.equal(workspace.analyzeCallbacks, false);
  assert.equal(workspace.index.files.has(added.toString()), true);
  assert.equal(workspace.failures.size, 0);
});

for (const stage of ['before cache initialization', 'during cached source discovery']) {
  test(`an analysis process exit ${stage} lets startup settle and Rebuild Index recover`, async t => {
    const storage = await mkdtemp(path.join(os.tmpdir(), 'dynsight-startup-process-exit-'));
    t.after(() => rm(storage, { recursive: true, force: true }));
    const file = uri('startup-exit.c'), sources = new Map([[file.toString(), 'void startup_exit(void){}']]);
    if (stage === 'during cached source discovery') {
      const saved = fixture(t, [file], { storage, sources }).workspace;
      await bounded(saved.ready); await bounded(saved.whenIdle());
      assert.equal(saved.diagnostics.index.cache.saved, 1);
      saved.dispose(); await saved.worker.terminate();
    }
    const { workspace, adapter } = fixture(t, [file], { storage, sources });
    const entered = deferred(), release = deferred();
    if (stage === 'before cache initialization') {
      workspace.setBuildInitializer(async () => { entered.resolve(); await release.promise; });
    } else {
      adapter.findFiles = async () => { entered.resolve(); await release.promise; return [file]; };
    }
    await bounded(entered.promise);
    await workspace.worker.terminate();
    release.resolve();
    await bounded(workspace.ready);
    assert.match(workspace.status, /^Analysis unavailable:/);
    assert.equal(workspace.requests.size, 0);
    await bounded(workspace.reindex());
    await bounded(workspace.whenIdle());
    assert.equal(workspace.status, 'Index ready');
    assert.equal(workspace.index.files.size, 1);
  });
}

test('an analysis process exit while Rebuild Index opens its cache clears the indexing state', async t => {
  const storage = await mkdtemp(path.join(os.tmpdir(), 'dynsight-rebuild-process-exit-'));
  t.after(() => rm(storage, { recursive: true, force: true }));
  const { workspace } = fixture(t, [], { storage });
  await bounded(workspace.ready);
  const request = workspace.request;
  workspace.request = function(message) {
    const job = request.call(this, message);
    if (message.type === 'cache-init') void this.worker.terminate();
    return job;
  };
  try { await assert.rejects(bounded(workspace.reindex()), error => error === workspace.workerError); }
  finally { workspace.request = request; }
  assert.ok(workspace.workerError);
  assert.equal(workspace.indexing, false);
  assert.equal(workspace.diagnostics.index.rebuilds.at(-1).outcome, 'failed');
  await bounded(workspace.reindex());
  assert.equal(workspace.status, 'Index ready');
});

for(const metadata of [{analysisVersion:4},{schema:1}])test(`legacy cache evidence ${JSON.stringify(metadata)} applies only to saved roots`, async t => {
  const storage = await mkdtemp(path.join(os.tmpdir(), 'dynsight-legacy-roots-'));
  t.after(() => rm(storage, { recursive: true, force: true }));
  await mkdir(path.join(storage, 'analysis-cache'));
  await writeFile(path.join(storage, 'analysis-cache', 'manifest.json'), JSON.stringify({ ...metadata, entries: [{ uri: 'file:///review/old.c' }] }));
  const folders = ['review', 'new'].map((name,index)=>({uri:Uri.parse(`file:///${name}`),name,index}));
  const {workspace}=fixture(t,[],{storage,folders,newWorkspace:true});
  await workspace.ready;
  assert.equal(workspace.scope(folders[0]).legacy,true);
  assert.equal(workspace.scope(folders[1]).legacy,false,'only the old root has legacy cache metadata');
});
test('shared Include and Exclude control indexing and both local stages, independently of old paths',async t=>{
  const app=uri('App/main.c'),generated=uri('App/generated/main.c'),sdk=uri('SDK/main.c');
  const source='typedef void(*CB)(void);void target(void){}void run(void){CB cb=target;cb();}';
  const files=[app,generated,sdk];
  const {workspace,adapter,configuration}=fixture(t,files,{sources:new Map(files.map(file=>[file.toString(),source]))});
  const values=new Map([['include',['App/**']],['exclude',['App/generated/**']],['smartAnalysis.include',['SDK/**']],['smartAnalysis.exclude',['App/**']]]);
  adapter.getConfiguration=()=>({get:(key,fallback)=>values.get(key)??fallback,inspect:key=>({workspaceValue:values.get(key)})});
  await workspace.ready;await bounded(workspace.whenIdle());
  const change=async(key,value)=>{
    values.set(key,value);configuration.fire({affectsConfiguration:name=>name==='dynsight.'+key});await bounded(workspace.whenIdle());
  };
  assert.deepEqual([...workspace.index.files.keys()],[app.toString()]);
  assert.equal(workspace.analyzeCallbacks,true);
  assert.equal(workspace.index.files.get(app.toString()).analysisPolicy.propagateCallbacks,true);
  assert.equal(workspace.index.files.get(app.toString()).analysisPolicy.expandMacros,true);
  const key=workspace.analysisKey;
  await change('smartAnalysis.include',[]);
  assert.equal(workspace.analysisKey,key);
  await change('include',[]);
  assert.notEqual(workspace.analysisKey,key);
  assert.equal(workspace.index.files.size,2);
  assert.equal(workspace.index.files.get(sdk.toString()).analysisPolicy.expandMacros,true);
  await change('exclude',[]);
  assert.equal(workspace.index.files.get(generated.toString()).analysisPolicy.propagateCallbacks,true);
  const enabledKey=workspace.analysisKey;
  await change('smartAnalysis.macro',false);
  assert.equal(workspace.analyzeCallbacks,false);assert.notEqual(workspace.analysisKey,enabledKey);
  assert.equal(workspace.index.files.get(app.toString()).analysisPolicy.expandMacros,false);
  assert.equal(workspace.index.files.size,3);
  await change('exclude',['SDK/**']);
  assert.equal(workspace.index.files.has(sdk.toString()),false);
});

test('excluding a file during an in-flight reparse removes its old index entry and reservation', async t => {
  const file = uri('Generated/main.c'), key = file.toString();
  const { workspace, adapter, configuration } = fixture(t, [file]);
  await workspace.ready;
  assert.ok(workspace.index.files.has(key));
  const entered = deferred(), release = deferred(), request = workspace.request.bind(workspace);
  workspace.request = message => {
    const job = request(message);
    if (message.uri !== key) return job;
    entered.resolve();
    return { ...job, promise: job.promise.then(async result => { await release.promise; return result; }) };
  };
  adapter.fs.readFile = async () => Buffer.from('void edited(void){}');
  const pending = workspace.enqueue(file);
  await bounded(entered.promise);
  adapter.getConfiguration = () => ({ get: (name, fallback) => name === 'exclude' ? ['Generated'] : fallback });
  configuration.fire({ affectsConfiguration: name => name === 'dynsight.exclude' });
  release.resolve();
  await bounded(pending);
  await bounded(workspace.whenIdle());
  assert.equal(workspace.index.files.has(key), false);
  assert.equal([...workspace.reservedFiles].includes(key), false);
});

test('whole-tree search asks only for C and H paths and keeps mixed case editor definitions', async t => {
  const files = ['device.H', 'start.C', 'ignore.json'].map(uri);
  const { workspace, adapter } = fixture(t);
  await workspace.ready;
  const text = '/*' + 'x'.repeat(2_200_000) + '*/\n#define LAST_DEVICE 1\n';
  adapter.textDocuments.push({ uri: files[0], getText: () => text });
  adapter.getConfiguration = () => ({ get: (key, fallback) => key === 'include' ? ['**'] : fallback });
  let pattern;
  adapter.findFiles = async p => { pattern = p.pattern; return files; };
  await workspace.reindex();
  assert.equal(pattern, '**/*.{c,h,C,H}');
  assert.equal(adapter.watchPattern, pattern);
  assert.equal(workspace.index.files.size, 2);
  assert.equal(workspace.index.symbols().find(s => s.name === 'LAST_DEVICE').location.start, text.indexOf('LAST_DEVICE'));
});

test('partial sources save successful inputs and retry a missing header before trusting the graph', async t => {
  const storage = await mkdtemp(path.join(os.tmpdir(), 'dynsight-partial-source-'));
  t.after(() => rm(storage, { recursive: true, force: true }));
  const files = ['app.c', 'device.h'].map(uri);
  const sources = new Map([[files[0].toString(), '#include "device.h"\nvoid target(void){} void run(void){DEVICE();}']]);
  const partial = fixture(t, files, { storage, sources });
  const read = partial.adapter.fs.readFile;
  partial.adapter.fs.readFile = file => {
    if (file.toString() === files[1].toString()) throw new Error('read failed');
    return read(file);
  };
  await partial.workspace.ready;
  await bounded(partial.workspace.whenIdle());
  assert.equal(partial.workspace.copilotWaitReason, 'source-failed');
  assert.match(partial.workspace.status, /1 file.*failed/);
  assert.equal(partial.workspace.diagnostics.index.cache.saved, 1);
  assert.equal(partial.workspace.diagnostics.index.cache.state, 'partial');
  partial.configuration.fire({ affectsConfiguration: key => key === 'files.encoding' });
  await bounded(partial.workspace.whenIdle());
  assert.equal(partial.workspace.diagnostics.index.failedSources, 1, 'an encoding change must retry the missing header');
  partial.workspace.dispose();
  sources.set(files[1].toString(), '#define DEVICE() target()');
  const next = fixture(t, files, { storage, sources }).workspace;
  await next.ready;
  await bounded(next.whenIdle());
  assert.equal(next.diagnostics.index.cache.restored, 1);
  assert.equal(next.diagnostics.index.sourceParses, 1);
  assert.equal(next.diagnostics.index.cache.saved, 2);
  assert.equal(next.status, 'Index ready');
  assert.ok(next.index.files.get(files[0].toString()).references.some(r => r.name === 'target' && r.callKind === 'expanded'));
});

test('disk cache restores unchanged startup without parses or relationship passes; one edit reparses one file', async t => {
  const storage = await mkdtemp(path.join(os.tmpdir(), 'dynsight-workspace-cache-'));
  t.after(() => rm(storage, { recursive: true, force: true }));
  const files = ['cached.c', 'other.c'].map(uri);
  const sources = new Map([[files[0].toString(), latest], [files[1].toString(), 'void other(void){}']]);
  const first = fixture(t, files, { storage, sources }).workspace;
  await first.ready; await bounded(first.whenIdle());
  first.dispose();
  const { workspace, changed } = fixture(t, files, { storage, sources });
  await workspace.ready; await bounded(workspace.whenIdle());
  assert.equal(workspace.diagnostics.index.sourceParses, 0);
  assert.equal(workspace.diagnostics.index.relationPasses, 0);
  assert.equal(workspace.diagnostics.index.rebuildCount, 0);
  assert.equal(workspace.index.files.size, 2);
  sources.set(files[0].toString(), latest.replaceAll('new_target', 'next_target'));
  changed.fire(files[0]); await bounded(workspace.whenIdle());
  assert.equal(workspace.diagnostics.index.sourceParses, 1);
  await workspace.resumeAnalysis(); await bounded(workspace.whenIdle());
  const task = workspace.index.symbols().find(symbol => symbol.name === 'task');
  assert.ok(workspace.index.relations(task.id, 'callees').some(group => group.name === 'next_target'));
});

test('cache restoration preserves published source order when discovery reverses and one source changes', async t => {
  const storage = await mkdtemp(path.join(os.tmpdir(), 'dynsight-restore-order-'));
  t.after(() => rm(storage, { recursive: true, force: true }));
  const files = ['z.c', 'a.c', 'm.c'].map(uri);
  const order = files.map(file => file.toString());
  const sources = new Map(order.map((key, i) => [key, `void f${i}(void){}`]));
  const first = fixture(t, files, { storage, sources }).workspace;
  await first.ready;
  await first.dispose();

  sources.set(order[1], 'void replacement(void){}');
  const reversed = files.slice().reverse();
  const next = fixture(t, reversed, { storage, sources }).workspace;
  await next.ready;
  assert.equal(next.diagnostics.index.cache.restored, 2);
  assert.equal(next.diagnostics.index.sourceParses, 1);
  assert.deepEqual([...next.sourceFiles.keys()], order);
  const manifest = JSON.parse(await readFile(path.join(storage, 'analysis-cache', 'manifest.json'), 'utf8'));
  assert.deepEqual(manifest.entries.map(entry => entry.uri), order);
  await next.reindex();
  assert.deepEqual([...next.sourceFiles.keys()], reversed.map(file => file.toString()));
});

for (const hadCache of [false, true]) test(`an unchanged project does not retry a cache write rejected for size (existing cache: ${hadCache})`, async t => {
  const storage = await mkdtemp(path.join(os.tmpdir(), 'dynsight-workspace-cache-limit-'));
  t.after(() => rm(storage, { recursive: true, force: true }));
  const file = uri('large-cache.c'), sources = new Map([[file.toString(), 'void target(void){}']]);
  if (hadCache) {
    sources.set(file.toString(), 'void old_target(void){}');
    const first = fixture(t, [file], { storage, sources }).workspace;
    await bounded(first.ready);
    await first.dispose();
    sources.set(file.toString(), 'void target(void){}');
  }
  const { workspace, closed } = fixture(t, [file], { storage, sources });
  const request = workspace.request.bind(workspace);
  let saves = 0;
  workspace.request = message => {
    if (message.type === 'cache-save' && ++saves === 1)
      return { promise: Promise.resolve({ saved: false, reason: 'Error: Analysis cache size limit', limitReached: true }) };
    return request(message);
  };
  await bounded(workspace.ready);
  assert.equal(saves, 1);
  closed.fire({ uri: file });
  await bounded(workspace.whenIdle());
  assert.equal(saves, 1, 'an unchanged document close must not try to rewrite the oversized cache');
  assert.equal(workspace.diagnostics.index.cache.state, 'error');
  assert.equal(workspace.diagnostics.index.cache.reason, 'size-limit');
  assert.equal(workspace.index.findFunctions('target', 1)[0]?.name, 'target');
  await bounded(workspace.reindex());
  assert.equal(saves, 2, 'a rebuild can save a fresh revision');
  assert.equal(workspace.diagnostics.index.cache.state, 'updated');
});

test('cache startup validates content, additions and removals made while the editor was closed', async t => {
  const storage = await mkdtemp(path.join(os.tmpdir(), 'dynsight-offline-cache-'));
  t.after(() => rm(storage, { recursive: true, force: true }));
  const files = ['cached.c', 'removed.c'].map(uri);
  const sources = new Map([[files[0].toString(), latest], [files[1].toString(), 'void removed(void){}']]);
  const first = fixture(t, files, { storage, sources }).workspace;
  await first.ready; await bounded(first.whenIdle()); first.dispose();
  sources.set(files[0].toString(), latest.replaceAll('new_target', 'old_target'));
  const added = uri('added.c'); sources.set(added.toString(), 'void added(void){}');
  const { workspace } = fixture(t, [added, files[0]], { storage, sources });
  await workspace.ready; await bounded(workspace.whenIdle());
  assert.equal(workspace.diagnostics.index.sourceParses, 2);
  assert.equal(workspace.index.files.has(files[1].toString()), false);
  assert.deepEqual([...workspace.sourceFiles.keys()], [added.toString(), files[0].toString()]);
  const task = workspace.index.symbols().find(symbol => symbol.name === 'task');
  assert.ok(workspace.index.relations(task.id, 'callees').some(group => group.name === 'old_target'));
});

const latest = 'typedef void(*CB)(void);void new_target(void){}void task(void){CB cb=new_target;cb();}';
for (const [name,seconds,wait] of [['control.c',3600,3600_000], ['shared.h',0,60_000]]) {
  test('idle scheduling respects custom delay or shared header '+name, async t=>{
    const clock=idleClock(),file=uri(name),sources=new Map([[file.toString(),'void work(void){}']]);
    const {workspace:w,changed}=fixture(t,[file],{sources,clock,delaySeconds:seconds});
    await bounded(w.ready);
    sources.set(file.toString(),'void work(void){return;}');
    changed.fire(file); await bounded(w.whenIdle());
    const deadline=w.diagnostics.index.deferredUpdate.at;
    assert.equal(deadline,clock.now+wait);
    changed.fire(file); await bounded(w.whenIdle());
    assert.equal(w.diagnostics.index.deferredUpdate.at,deadline);
    clock.advance(wait); await bounded(w.whenIdle());
    assert.equal(w.diagnostics.index.detailedCurrent,true);
  });
}

test('idle update keeps live navigation and runs one saved batch at the deadline', async t => {
  const clock = idleClock(), file = uri('idle.c'), sources = new Map([[file.toString(), 'void task(void){first();}void first(void){}void second(void){}']]);
  const { workspace, changed } = fixture(t, [file], { sources, clock });
  await workspace.ready; await bounded(workspace.whenIdle());
  const before = workspace.diagnostics.index;
  sources.set(file.toString(), sources.get(file.toString()).replace('first();', 'second();'));
  changed.fire(file); await bounded(workspace.whenIdle());
  assert.equal(workspace.diagnostics.index.sourceParses, before.sourceParses + 1);
  assert.equal(workspace.diagnostics.index.relationPasses, before.relationPasses, 'save must not immediately run deep analysis');
  assert.equal(workspace.diagnostics.index.detailedCurrent, false);
  assert.match(workspace.status, /pending.*1.*file/i);
  const task = workspace.index.symbols().find(symbol => symbol.name === 'task');
  assert.ok(workspace.index.relations(task.id, 'callees').some(group => group.name === 'second'));
  clock.advance(4_999); await bounded(workspace.whenIdle());
  assert.equal(workspace.diagnostics.index.relationPasses, before.relationPasses);
  clock.advance(1); await bounded(workspace.whenIdle());
  assert.equal(workspace.diagnostics.index.relationPasses, before.relationPasses + 1);
  assert.equal(workspace.stable, true); assert.equal(workspace.diagnostics.index.deferredUpdate, undefined);
  assert.equal(clock.pending, 0);
});
test('idle update resets on real changes and coalesces distinct files', async t => {
  const clock = idleClock(), files = ['idle-a.c', 'idle-b.c'].map(uri), sources = new Map(files.map((file, n) => [file.toString(), `void task${n}(void){}`]));
  const { workspace, changed } = fixture(t, files, { sources, clock });
  await workspace.ready; await bounded(workspace.whenIdle()); const passes = workspace.diagnostics.index.relationPasses;
  sources.set(files[0].toString(), 'void task0(void){int n=1;}'); changed.fire(files[0]); await bounded(workspace.whenIdle());
  clock.advance(2_500);
  sources.set(files[1].toString(), 'void task1(void){int n=2;}'); changed.fire(files[1]); await bounded(workspace.whenIdle());
  assert.equal(workspace.diagnostics.index.deferredUpdate.files, 2);
  assert.equal(workspace.diagnostics.index.deferredUpdate.at, clock.now + 5_000);
  clock.advance(2_500); await bounded(workspace.whenIdle());
  assert.equal(workspace.diagnostics.index.relationPasses, passes, 'the first deadline was superseded');
  clock.advance(2_500); await bounded(workspace.whenIdle());
  assert.equal(workspace.diagnostics.index.relationPasses, passes + 1);
});
test('idle update keeps the newest deadline when an older file read finishes later', async t => {
  const clock = idleClock(), files = ['idle-slow.c', 'idle-fast.c'].map(uri), sources = new Map(files.map((file, n) => [file.toString(), `void task${n}(void){}`]));
  const { workspace, adapter, changed } = fixture(t, files, { sources, clock });
  await workspace.ready; await bounded(workspace.whenIdle());
  const read = deferred(), entered = deferred(), original = adapter.fs.readFile;
  adapter.fs.readFile = file => file.toString() === files[0].toString() ? (entered.resolve(), read.promise) : original(file);
  changed.fire(files[0]); await bounded(entered.promise);
  clock.advance(2_500);
  sources.set(files[1].toString(), 'void task1(void){int newest=1;}'); changed.fire(files[1]);
  try {
    await bounded((async () => { while (!workspace.sourceFiles.get(files[1].toString()).text.includes('newest')) await new Promise(resolve => setTimeout(resolve, 10)); })());
    assert.equal(workspace.diagnostics.index.deferredUpdate.at, clock.now + 5_000);
  } finally { read.resolve(Buffer.from('void task0(void){int older=1;}')); await bounded(workspace.whenIdle()); }
  assert.equal(workspace.diagnostics.index.deferredUpdate.at, clock.now + 5_000, 'late IO cannot move the last-change deadline backwards');
});
test('idle update ignores duplicate save watcher and close notifications', async t => {
  const clock = idleClock(), file = uri('idle-duplicate.c'), sources = new Map([[file.toString(), latest]]);
  const { workspace, changed, saved, closed } = fixture(t, [file], { sources, clock });
  await workspace.ready; await bounded(workspace.whenIdle());
  sources.set(file.toString(), latest.replaceAll('new_target', 'next_target')); changed.fire(file); await bounded(workspace.whenIdle());
  assert.ok(workspace.diagnostics.index.deferredUpdate);
  const deadline = workspace.diagnostics.index.deferredUpdate.at;
  clock.advance(1_000);
  const document = { uri: file, isClosed: true, isDirty: false };
  saved.fire(document); changed.fire(file); closed.fire(document); await bounded(workspace.whenIdle());
  assert.equal(workspace.diagnostics.index.deferredUpdate.at, deadline);
  assert.equal(workspace.diagnostics.index.deferredUpdate.files, 1);
});
for (const phase of ['parse', 'derive']) for (const duplicate of [true, false])
test(`only a changed editor snapshot restarts a running save during ${phase}, duplicate=${duplicate}`, async t => {
  const clock = idleClock(), file = uri('live.c'), sources = new Map([[file.toString(), latest]]);
  const { workspace, adapter, saved, changed } = fixture(t, [file], { sources, clock });
  await workspace.ready; await bounded(workspace.whenIdle());
  const before = workspace.diagnostics.index, request = workspace.request;
  const doc = { uri: file, getText: () => sources.get(file.toString()), isDirty: false, isClosed: false };
  adapter.textDocuments.push(doc);
  let injected = false;
  workspace.request = function(message) {
    const result = request.call(this, message);
    if (!injected && (phase === 'derive' ? message.type === 'derive' : message.uri === file.toString())) {
      injected = true;
      queueMicrotask(() => {
        if (!duplicate) sources.set(file.toString(), latest.replaceAll('new_target', 'final_target'));
        changed.fire(file);
      });
    }
    return result;
  };
  sources.set(file.toString(), latest.replaceAll('new_target', 'next_target'));
  saved.fire(doc);
  await bounded(workspace.whenIdle());
  clock.advance(5_000); await bounded(workspace.whenIdle());
  clock.advance(5_000); await bounded(workspace.whenIdle());
  const after = workspace.diagnostics.index;
  assert.ok(injected && after.detailedCurrent);
  assert.equal(workspace.parsingEditors.size, 0);
  assert.equal(after.sourceParses, before.sourceParses + (duplicate ? 1 : 2));
  assert.equal(after.relationPasses, before.relationPasses + (!duplicate && phase === 'derive' ? 2 : 1));
  assert.ok(workspace.index.files.get(file.toString()).references.some(r => r.callKind === 'inferred' && r.name === (duplicate ? 'next_target' : 'final_target')));
});
test('idle update manual resume skips the wait without reparsing', async t => {
  const clock = idleClock(), file = uri('idle-manual.c'), sources = new Map([[file.toString(), latest]]);
  const { workspace, changed } = fixture(t, [file], { sources, clock });
  await workspace.ready; await bounded(workspace.whenIdle()); const before = workspace.diagnostics.index;
  sources.set(file.toString(), latest.replaceAll('new_target', 'manual_target')); changed.fire(file); await bounded(workspace.whenIdle());
  assert.equal(workspace.diagnostics.index.relationPasses, before.relationPasses);
  await workspace.resumeAnalysis(); await bounded(workspace.whenIdle());
  assert.equal(workspace.diagnostics.index.sourceParses, before.sourceParses + 1);
  assert.equal(workspace.diagnostics.index.relationPasses, before.relationPasses + 1);
  assert.ok(workspace.index.files.get(file.toString()).references.some(ref => ref.callKind === 'inferred' && ref.name === 'manual_target'));
  clock.advance(5_000); await bounded(workspace.whenIdle());
  assert.equal(workspace.diagnostics.index.relationPasses, before.relationPasses + 1, 'no obsolete timer after a manual update');
});
test('a failed relation update waits for one explicit retry or a new source revision', async t => {
  const clock = idleClock(), file = uri('idle-failure.c'), sources = new Map([[file.toString(), latest]]);
  const { workspace, changed } = fixture(t, [file], { sources, clock });
  await workspace.ready;
  const passes = workspace.diagnostics.index.relationPasses, request = workspace.request;
  workspace.request = function(message) {
    if (message.type === 'derive') return { id: -1, promise: Promise.reject(new Error('Source analysis memory budget reached')) };
    return request.call(this, message);
  };
  sources.set(file.toString(), latest.replaceAll('new_target', 'first_target'));
  changed.fire(file); await bounded(workspace.whenIdle());
  clock.advance(5_000); await bounded(workspace.whenIdle());
  assert.equal(workspace.diagnostics.index.relationPasses, passes + 1);
  assert.equal(workspace.diagnostics.index.deferredUpdate.files, 1);
  assert.equal(workspace.diagnostics.index.detailedCurrent, false);
  assert.match(workspace.failures.get('derived'), /memory budget/);

  workspace.setForeground(false); workspace.setForeground(true);
  await new Promise(resolve => setTimeout(resolve, 10));
  changed.fire(file); await bounded(workspace.whenIdle());
  assert.equal(workspace.diagnostics.index.relationPasses, passes + 1, 'focus and duplicate events cannot retry failed inputs');
  await bounded(workspace.resumeAnalysis());
  assert.equal(workspace.diagnostics.index.relationPasses, passes + 2, 'Update now makes only one attempt');

  workspace.request = request;
  sources.set(file.toString(), latest.replaceAll('new_target', 'second_target'));
  changed.fire(file); await bounded(workspace.whenIdle());
  assert.equal(workspace.failures.has('derived'), false);
  assert.equal(workspace.copilotWaitReason, 'analysis-deferred');
  clock.advance(5_000); await bounded(workspace.whenIdle());
  assert.equal(workspace.diagnostics.index.relationPasses, passes + 3);
  assert.equal(workspace.diagnostics.index.detailedCurrent, true);
  assert.equal(workspace.diagnostics.index.deferredUpdate, undefined);
  assert.ok(workspace.index.files.get(file.toString()).references.some(ref => ref.callKind === 'inferred' && ref.name === 'second_target'));
});
test('idle update waits for saved content when the deadline expires while dirty', async t => {
  const clock = idleClock(), file = uri('idle-dirty.c'), sources = new Map([[file.toString(), latest]]);
  const { workspace, adapter, edited, saved } = fixture(t, [file], { sources, clock });
  await workspace.ready; await bounded(workspace.whenIdle()); const passes = workspace.diagnostics.index.relationPasses;
  const text = latest.replaceAll('new_target', 'later_target');
  const document = { uri: file, isDirty: true, isClosed: false, getText: () => text }; adapter.textDocuments = [document];
  edited.fire({ document, contentChanges: [{}] }); await bounded(workspace.whenIdle());
  assert.equal(workspace.diagnostics.index.deferredUpdate.files, 1);
  clock.advance(5_000); await bounded(workspace.whenIdle());
  assert.equal(workspace.diagnostics.index.relationPasses, passes);
  document.isDirty = false; sources.set(file.toString(), text); saved.fire(document); await bounded(workspace.whenIdle());
  assert.equal(workspace.diagnostics.index.relationPasses, passes + 1);
  assert.equal(workspace.stable, true);
});
test('idle update manual resume includes source edits still waiting for their parse debounce', async t => {
  const clock = idleClock(), file = uri('idle-manual-debounce.c'), sources = new Map([[file.toString(), latest]]);
  const { workspace, changed } = fixture(t, [file], { sources, clock });
  await workspace.ready; await bounded(workspace.whenIdle()); const before = workspace.diagnostics.index;
  sources.set(file.toString(), latest.replaceAll('new_target', 'debounced_target')); changed.fire(file);
  await bounded(workspace.resumeAnalysis()); await bounded(workspace.whenIdle());
  assert.equal(workspace.diagnostics.index.sourceParses, before.sourceParses + 1);
  assert.equal(workspace.diagnostics.index.relationPasses, before.relationPasses + 1);
  assert.equal(workspace.diagnostics.index.deferredUpdate, undefined);
  assert.ok(workspace.index.files.get(file.toString()).references.some(ref => ref.callKind === 'inferred' && ref.name === 'debounced_target'));
});
test('idle update includes deleted sources without delaying live removal', async t => {
  const clock = idleClock(), files = ['idle-removed.c', 'idle-kept.c'].map(uri), sources = new Map(files.map((file, n) => [file.toString(), `void task${n}(void){}`]));
  const { workspace, deleted } = fixture(t, files, { sources, clock });
  await workspace.ready; await bounded(workspace.whenIdle()); const passes = workspace.diagnostics.index.relationPasses;
  files.splice(0, 1).forEach(file => { sources.delete(file.toString()); deleted.fire(file); }); await bounded(workspace.whenIdle());
  assert.equal(workspace.index.files.size, 1);
  assert.equal(workspace.diagnostics.index.relationPasses, passes);
  clock.advance(5_000); await bounded(workspace.whenIdle());
  assert.equal(workspace.diagnostics.index.relationPasses, passes + 1);
});
test('idle update re-arms a timer that fires before the wall-clock deadline', async t => {
  const clock = idleClock(), file = uri('idle-clock.c'), sources = new Map([[file.toString(), latest]]);
  const { workspace, changed } = fixture(t, [file], { sources, clock });
  await workspace.ready; await bounded(workspace.whenIdle()); const passes = workspace.diagnostics.index.relationPasses;
  sources.set(file.toString(), latest + '\n'); changed.fire(file); await bounded(workspace.whenIdle());
  clock.Date.now = () => clock.now - 2000;
  clock.advance(5_000); await bounded(workspace.whenIdle());
  assert.equal(workspace.diagnostics.index.relationPasses, passes);
  assert.equal(clock.pending, 1, 'a clock adjustment must not leave the update without a timer');
  clock.advance(2000); await bounded(workspace.whenIdle());
  assert.equal(workspace.diagnostics.index.relationPasses, passes + 1);
});
test('idle update cannot report detail current while the changed raw parse is pending', async t => {
  const clock = idleClock(), file = uri('idle-pending-parse.c'), sources = new Map([[file.toString(), latest]]);
  const { workspace, changed } = fixture(t, [file], { sources, clock });
  await workspace.ready; await bounded(workspace.whenIdle());
  const request = workspace.request, entered = deferred(), release = deferred();
  workspace.request = function(message) {
    const result = request.call(this, message);
    if (message.uri !== file.toString()) return result;
    entered.resolve(); return { ...result, promise: result.promise.then(async value => { await release.promise; return value; }) };
  };
  sources.set(file.toString(), latest + '\n'); changed.fire(file);
  await bounded(entered.promise);
  try {
    assert.equal(workspace.diagnostics.index.deferredUpdate.files, 1);
    assert.equal(workspace.diagnostics.index.detailedCurrent, false);
    assert.equal(workspace.stable, false);
  } finally { release.resolve(); await bounded(workspace.whenIdle()); }
});
for (const failure of ['unreadable', 'oversized']) test('idle update cannot hide a failed changed source behind the pending status: ' + failure, async t => {
  const clock = idleClock(), file = uri('idle-' + failure + '.c'), sources = new Map([[file.toString(), latest]]);
  const { workspace, adapter, changed } = fixture(t, [file], { sources, clock });
  await workspace.ready; await bounded(workspace.whenIdle());
  if (failure === 'oversized') sources.set(file.toString(), ' '.repeat(8_000_001));
  else {
    sources.set(file.toString(), latest + '\n'); changed.fire(file); await bounded(workspace.whenIdle());
    adapter.fs.readFile = async () => { throw new Error('EACCES: read denied'); };
  }
  changed.fire(file); await bounded(workspace.whenIdle());
  assert.equal(workspace.diagnostics.index.deferredUpdate.files, 1);
  assert.equal(workspace.diagnostics.index.failedSources, 1);
  assert.match(workspace.status, /Partial index: 1 file.*failed/);
  assert.equal(workspace.copilotWaitReason, 'source-failed');
});
for (const expired of [false, true]) test('idle update restores pending saved changes after restart: ' + expired, async t => {
  const storage = await mkdtemp(path.join(os.tmpdir(), 'dynsight-idle-restart-')); t.after(() => rm(storage, { recursive: true, force: true }));
  const clock = idleClock(), file = uri('idle-restart.c'), sources = new Map([[file.toString(), latest]]);
  const first = fixture(t, [file], { sources, storage, clock }); await first.workspace.ready; await bounded(first.workspace.whenIdle());
  const manifest = path.join(storage, 'analysis-cache', 'manifest.json'), before = await readFile(manifest, 'utf8');
  sources.set(file.toString(), latest.replaceAll('new_target', 'restart_target')); first.changed.fire(file); await bounded(first.workspace.whenIdle());
  assert.equal(await readFile(manifest, 'utf8'), before, 'pending work keeps the previous saved cache generation');
  first.workspace.dispose(); assert.equal(clock.pending, 0);
  clock.advance(expired ? 5_000 : 2_500);
  const next = fixture(t, [file], { sources, storage, clock }).workspace;
  await next.ready; await bounded(next.whenIdle());
  assert.equal(next.diagnostics.index.sourceParses, 1);
  assert.equal(next.diagnostics.index.relationPasses, expired ? 1 : 0);
  if (!expired) {
    assert.equal(next.diagnostics.index.deferredUpdate.at, clock.now + 2_500);
    assert.equal(next.diagnostics.index.deferredUpdate.folders[0].folder, '.');
    assert.equal(next.diagnostics.index.deferredUpdate.folders[0].files, 1);
    clock.advance(2_500); await bounded(next.whenIdle());
    assert.equal(next.diagnostics.index.relationPasses, 1);
  }
  assert.ok(next.index.files.get(file.toString()).references.some(ref => ref.callKind === 'inferred' && ref.name === 'restart_target'));
  assert.equal(next.stable, true);
  await assert.rejects(readFile(path.join(storage, 'pending-analysis.json'), 'utf8'), { code: 'ENOENT' });
});
for (const recorded of [true, false]) test('idle update preserves the deadline for an unsaved editor restored on restart: ' + recorded, async t => {
  const storage = await mkdtemp(path.join(os.tmpdir(), 'dynsight-idle-hot-exit-')); t.after(() => rm(storage, { recursive: true, force: true }));
  const clock = idleClock(), file = uri('idle-hot-exit.c'), sources = new Map([[file.toString(), latest]]);
  const document = { uri: file, isClosed: false, isDirty: true, getText: () => latest.replaceAll('new_target', 'restored_target') };
  const first = fixture(t, [file], { sources, storage, clock });
  await first.workspace.ready; await bounded(first.workspace.whenIdle());
  first.adapter.textDocuments = [document]; first.edited.fire({ document, contentChanges: [{}] }); await bounded(first.workspace.whenIdle());
  const deadline = first.workspace.diagnostics.index.deferredUpdate.at;
  first.workspace.dispose(); clock.advance(1_000);
  if (!recorded) await rm(path.join(storage, 'pending-analysis.json'));
  const next = fixture(t, [file], { sources, storage, clock }); next.adapter.textDocuments = [document];
  next.vscode.window = { activeTextEditor: { document } };
  let followedDiskInsteadOfEditor = false;
  next.workspace.changed.event(() => {
    const indexed = next.workspace.index.files.get(file.toString());
    if (indexed && indexed.text !== document.getText() && !next.workspace.isTyping(file)) followedDiskInsteadOfEditor = true;
  });
  await next.workspace.ready; await bounded(next.workspace.whenIdle());
  assert.equal(followedDiskInsteadOfEditor, false, 'selection must wait for the unsaved editor overlay');
  assert.equal(next.workspace.isTyping(file), false);
  assert.equal(next.workspace.diagnostics.index.deferredUpdate?.at, recorded ? deadline : clock.now + 5_000, 'a restored dirty overlay keeps its deadline or starts a new wait if its record is unavailable');
  document.isDirty = false; sources.set(file.toString(), document.getText()); next.saved.fire(document); await bounded(next.workspace.whenIdle());
  assert.equal(next.workspace.diagnostics.index.relationPasses, 0);
  clock.advance(recorded ? 4_000 : 5_000); await bounded(next.workspace.whenIdle());
  assert.equal(next.workspace.diagnostics.index.relationPasses, 1);
  assert.ok(next.workspace.sourceFiles.get(file.toString()).references.some(ref => ref.callKind === 'inferred' && ref.name === 'restored_target'));
});
test('whole-project analysis completes a 700-slot diagnostic table under the finite Worker storage budget',async t=>{
  const file=uri('diagnostic-table.c'),source='typedef void(*CB)(void);void target(void){}struct Diag{CB check;};static struct Diag table[700];void configure(void){'+
    Array.from({length:700},(_,n)=>`table[${n}].check=target;`).join('')+'}void run(void){configure();table[699].check();}';
  const {workspace}=fixture(t,[file],{sources:new Map([[file.toString(),source]])});
  await workspace.ready;await bounded(workspace.whenIdle());
  assert.equal(workspace.status,'Index ready');assert.equal(workspace.index.files.size,1);
  assert.deepEqual(workspace.index.files.get(file.toString()).issues,[]);
  assert.ok(workspace.index.files.get(file.toString()).references.some(ref=>ref.callKind==='inferred'&&ref.name==='target'&&!ref.inference?.incomplete));
});
test('selected unresolved Build exposes the same basic callback index used by navigation',async t=>{
  const file=uri('fallback.c'),{workspace}=fixture(t,[file],{sources:new Map([[file.toString(),latest]])});
  await workspace.ready;await bounded(workspace.whenIdle());const basic=workspace.index;
  await workspace.setBuildProfile({id:'unknown-build',fingerprint:'unknown',entry:{id:'unknown-build',rootUri:'file:///review',entryUri:'file:///review/build.bat',cwdUri:'file:///review',dialect:'cmd',args:[],evidence:[]},units:[],coverage:'partial',dependencies:[],relevantEnvironment:[],issues:[]});
  await bounded(workspace.whenIdle());assert.equal(workspace.indexFor(file.toString()),basic);
  assert.equal(workspace.index.files.size,1,'an unresolved build must retain the full source view');
  assert.ok(workspace.index.files.get(file.toString()).references.some(ref=>ref.callKind==='inferred'&&ref.name==='new_target'),'detailed callback analysis must remain available');
  assert.ok(workspace.callbackIndexes?.includes(basic),'AI must see the same basic index as fallback navigation');
  assert.equal(workspace.buildMembership(file.toString()),'unknown');
  workspace.setLinkedSources(new Set(),new Set([file.toString()]));
  assert.equal(workspace.buildMembership(file.toString()),'included');
  assert.equal(workspace.isLinkedSource(file.toString()),false);
  workspace.setLinkedSources(new Set());
  assert.equal(workspace.buildMembership(file.toString()),'unknown');
  workspace.setLinkedSources(new Set(),new Set([file.toString()]));
  await workspace.setBuildProfile({...workspace.buildProfile,fingerprint:'verified-empty',coverage:'complete'});
  assert.equal(workspace.index.files.size,0,'a verified empty build remains an empty projection');
  assert.equal(workspace.buildMembership(file.toString()),'excluded');
});
test('selected build accepts current source diagnostics while detailed relations wait', async t => {
  const file = uri('profile.c'), sources = new Map([[file.toString(), 'void p(){}']]), clock = idleClock();
  const { workspace, changed } = fixture(t, [file], { sources, clock });
  await bounded(workspace.ready);
  await bounded(workspace.setBuildProfile({ id: 'database', fingerprint: 'profile',
    entry: { rootUri: 'file:///review' }, units: [], coverage: 'partial' }));
  const before = workspace.buildEpoch, passes = workspace.diagnostics.index.relationPasses;
  const text = 'void renamed_function(){}';
  sources.set(file.toString(), text);
  changed.fire(file);
  await bounded(workspace.whenIdle());
  const accepted = workspace.diagnostics.worker;
  assert.equal(accepted.counts.sourceChars, text.length);
  assert.equal(accepted.phase, 'idle', 'a deferred edit is no longer parsing');
  assert.ok(accepted.phases.sources.after);
  const refreshed = once(workspace.worker, 'message');
  workspace.refreshDiagnostics();
  const [message] = await bounded(refreshed);
  assert.equal(message.type, 'diagnostics');
  assert.equal(workspace.diagnostics.worker, message.diagnostics, 'refresh accepts source samples between build epochs');
  assert.equal(message.diagnostics.run, accepted.run);
  assert.equal(message.diagnostics.counts.sourceChars, text.length);
  assert.equal(workspace.diagnostics.index.relationPasses, passes);
  workspace.worker.emit('message', { type: 'diagnostics', buildEpoch: before, diagnostics: accepted });
  workspace.worker.emit('message', { type: 'diagnostics', sourceEpoch: workspace.epoch - 1, diagnostics: accepted });
  assert.equal(workspace.diagnostics.worker, message.diagnostics, 'stale build and previous indexing samples stay rejected');
});
test('a recorded compile command confirms membership while an unrecorded source stays unknown',async t=>{
  const recorded=uri('recorded.c'),unrecorded=uri('unrecorded.c');
  const {workspace,adapter,changed}=fixture(t,[recorded,unrecorded],{sources:new Map([[recorded.toString(),'void recorded(void){}'],[unrecorded.toString(),'void unrecorded(void){}']])});
  await workspace.ready;await bounded(workspace.whenIdle());
  await workspace.setBuildProfile({id:'database',fingerprint:'recorded-command',entry:{id:'database',rootUri:'file:///review',entryUri:'file:///review/compile_commands.json',cwdUri:'file:///review',dialect:'compilation-database',args:[],evidence:[]},
    units:[{id:'recorded',fingerprint:'recorded',profileId:'database',sourceUri:recorded.toString(),cwdUri:'file:///review',argv:['gcc','-funknown-option','-c','recorded.c'],dialect:'posix',compiler:'gcc',status:'partial',membership:'included',builtins:'unknown',macroActions:[],includeSearch:[],forcedInputs:[],dependencies:[],evidence:[],issues:[{code:'unsupported-option',message:'Unverified option'}]}],
    coverage:'partial',dependencies:[],relevantEnvironment:[],issues:[]});
  await bounded(workspace.whenIdle());
  assert.equal(workspace.buildMembership(recorded.toString()),'included');
  assert.equal(workspace.buildMembership(unrecorded.toString()),'unknown');
  assert.ok(workspace.indexFor(unrecorded.toString()).files.has(unrecorded.toString()),'unrecorded source navigation remains available');
  adapter.fs.readFile = async () => Buffer.alloc(8_000_001, 32);
  changed.fire(recorded);
  await bounded(workspace.whenIdle());
  assert.equal(workspace.diagnostics.index.failedSources, 1);
  assert.equal(workspace.index.contextsAt(recorded.toString()).length, 0, 'failed reads invalidate old build relationships');
});
test('build profile changes discard a delayed previous result and preserve basic source navigation', async t => {
  const file = uri('build-main.c'), source = 'typedef void(*CB)(void);void first(void){}void second(void){}\n#if MODE==1\nCB saved=first;\n#else\nCB saved=second;\n#endif\nvoid run(void){saved();}';
  const { workspace } = fixture(t, [file], { sources: new Map([[file.toString(), source]]) });
  await workspace.ready; await bounded(workspace.whenIdle());
  const profile = mode => ({ id: 'build-A', fingerprint: 'mode-' + mode, entry: { id: 'build-A', rootUri: 'file:///review', entryUri: 'file:///review/Makefile', cwdUri: 'file:///review', dialect: 'make', args: [], evidence: [] },
    units: [{ id: 'unit', fingerprint: String(mode), profileId: 'build-A', sourceUri: file.toString(), cwdUri: 'file:///review', argv: ['gcc', '-c', 'build-main.c'], dialect: 'posix', evidence: [], compiler: 'gcc', status: 'resolved', membership: 'included', builtins: 'unknown', macroActions: [{ kind: 'define', name: 'MODE', replacement: String(mode) }], includeSearch: [], forcedInputs: [], dependencies: [], issues: [] }], coverage: 'partial', dependencies: [], relevantEnvironment: [], issues: [] });
  const request = workspace.request.bind(workspace); let release, held = false;
  workspace.request = input => {
    const result = request(input);
    if (input.type === 'derive' && input.buildProfile?.fingerprint === 'mode-1' && !held) {
      result.promise = result.promise.then(value => new Promise(resolve => { held = true; release = () => resolve(value); }));
    }
    return result;
  };
  const old = workspace.setBuildProfile(profile(1));
  await bounded((async () => { while (!held) await new Promise(resolve => setTimeout(resolve, 10)); })());
  const next = workspace.setBuildProfile(profile(2)); release(); await bounded(Promise.all([old, next])); await bounded(workspace.whenIdle());
  assert.equal(workspace.sourceFiles.size, 1);
  const run = workspace.index.symbols().find(s => s.name === 'run');
  assert.deepEqual(Array.from(workspace.index.relations(run.id, 'callees').filter(group => group.callKind === 'inferred'), group => group.name), ['second']);
  await workspace.setBuildProfile(undefined); await bounded(workspace.whenIdle());
  assert.ok(workspace.index.files.has(file.toString()));
});
test('clearing an unresolved pending build resumes ordinary detailed analysis',async t=>{
  const file=uri('pending-build.c'),source='typedef void(*CB)(void);void target(void){}CB get(void){return target;}void run(void){get()();}';
  const {workspace}=fixture(t,[file],{sources:new Map([[file.toString(),source]])});await workspace.ready;await bounded(workspace.whenIdle());
  workspace.buildPending=true;await workspace.reindex();await bounded(workspace.whenIdle());
  assert.equal(workspace.copilotSnapshotReady,false);
  await workspace.setBuildProfile(undefined);await bounded(workspace.whenIdle());
  assert.equal(workspace.copilotSnapshotReady,true);
  assert.ok(workspace.index.files.get(file.toString()).references.some(ref=>ref.callKind==='inferred'&&ref.name==='target'));
});
test('Stop reaches a busy Worker, keeps partial targets, and Retry reuses parsed sources', async t => {
  const file = uri('stop.c');
  const source = 'typedef void(*CB)(void);void target(void){}static CB cb=target;void run(void){cb();}void busy(void){int i=0;' + 'i++;'.repeat(20000) + '}';
  const { workspace } = fixture(t, [file], { sources: new Map([[file.toString(), source]]) });
  let stopped = false;
  const listener = workspace.diagnosticsChanged.event(() => {
    const analysis = workspace.diagnostics.index.callbackAnalysis;
    if (!stopped && analysis.running && analysis.progress?.symbol === 'busy') { stopped = true; workspace.stopAnalysis(); }
  });
  t.after(() => listener.dispose());
  await workspace.ready; await bounded(workspace.whenIdle());
  assert.equal(stopped, true);
  assert.match(workspace.status, /^Partial index: local analysis paused/);
  assert.equal(workspace.stable, false);
  assert.equal(workspace.copilotWaitReason, 'analysis-paused');
  const partial = workspace.index.callbackAt(file.toString(), source.indexOf('cb();') + 1);
  assert.deepEqual(Array.from(partial.targets, target => target.name), ['target']);
  assert.equal(partial.incomplete, true);
  assert.ok(workspace.index.files.get(file.toString()).callbackDiagnostics.some(detail => detail.kind === 'cancelled'));
  const parses = workspace.diagnostics.index.sourceParses;
  await bounded(workspace.resumeAnalysis()); await bounded(workspace.whenIdle());
  assert.equal(workspace.diagnostics.index.sourceParses, parses);
  assert.equal(workspace.status, 'Index ready');
  assert.equal(workspace.stable, true);
  assert.equal(workspace.index.callbackAt(file.toString(), source.indexOf('cb();') + 1).incomplete, false);
});

test('engine-initiated cancellation keeps the index partial until Resume completes', async t => {
  const file = uri('engine-cancel.c'), source = 'void available(void){}';
  const storage = await mkdtemp(path.join(os.tmpdir(), 'dynsight-engine-cancel-'));
  t.after(() => rm(storage, { recursive: true, force: true }));
  const { workspace } = fixture(t, [file], { storage, sources: new Map([[file.toString(), source]]) });
  const engine = workspace.worker, send = engine.postMessage.bind(engine);
  let interrupted = false;
  engine.postMessage = message => {
    if (!interrupted && message.type === 'transfer-ack' && message.accepted) {
      interrupted = true;
      send({ type: 'cancel', id: message.id });
    }
    send(message);
  };
  await bounded(workspace.ready);
  assert.equal(interrupted, true);
  assert.equal(workspace.stable, false);
  assert.equal(workspace.diagnostics.index.detailedCurrent, false);
  assert.equal(workspace.diagnostics.index.callbackAnalysis.pauseReason, 'engine');
  assert.match(workspace.status,/engine interrupted/i);
  assert.equal(workspace.copilotWaitReason, 'analysis-paused');
  assert.match(workspace.status, /Resume local analysis/);
  const manifest = path.join(storage, 'analysis-cache', 'manifest.json');
  await assert.rejects(readFile(manifest), { code: 'ENOENT' });
  assert.equal(workspace.index.findFunctions('available', 1)[0].name, 'available');
  const parses = workspace.diagnostics.index.sourceParses;
  await bounded(workspace.resumeAnalysis());
  assert.equal(workspace.stable, true);
  assert.equal(workspace.worker, engine);
  assert.equal(workspace.diagnostics.index.sourceParses, parses);
  assert.equal(JSON.parse(await readFile(manifest, 'utf8')).entries.length, 1);
});

test('Resume after an independent edit refreshes previously cancelled callback results', { timeout: 15000 }, async t => {
  const file = uri('stopped-callback.c'), other = uri('independent.c');
  const source = 'typedef void(*CB)(void);void target(void){}static CB cb=target;void run(void){cb();}void busy(void){int i=0;' + 'i++;'.repeat(20000) + '}';
  const sources = new Map([[file.toString(), source], [other.toString(), 'int unrelated=1;']]);
  const { workspace, adapter, changed } = fixture(t, [file, other], { sources, clock: idleClock() });
  let stopped = false;
  const subscription = workspace.diagnosticsChanged.event(() => {
    const analysis = workspace.diagnostics.index.callbackAnalysis;
    if (!stopped && analysis.running && analysis.progress?.symbol === 'busy') {
      stopped = true;
      workspace.stopAnalysis();
    }
  });
  t.after(() => subscription.dispose());
  await workspace.ready;
  assert.ok(stopped);
  assert.equal(workspace.diagnostics.index.callbackAnalysis.pauseReason, 'user');
  assert.ok(workspace.index.files.get(file.toString()).callbackDiagnostics.some(detail => detail.kind === 'cancelled'));

  const document = { uri: other, isDirty: true, getText: () => 'int unrelated=2;' };
  adapter.textDocuments = [document];
  await workspace.resumeAnalysis();
  assert.equal(workspace.diagnostics.index.callbackAnalysis.paused, false);
  assert.match(workspace.status, /^Unsaved changes/);
  document.isDirty = false;
  sources.set(other.toString(), 'int unrelated=2;');
  changed.fire(other);
  await workspace.resumeAnalysis();
  await workspace.whenIdle();
  assert.equal(workspace.index.files.get(other.toString()).text, 'int unrelated=2;');
  assert.equal(workspace.diagnostics.index.callbackAnalysis.paused, false);
  assert.equal(workspace.diagnostics.index.detailedCurrent, true);
  assert.equal(workspace.status, 'Index ready');
  assert.equal(workspace.index.callbackAt(file.toString(), source.indexOf('cb();') + 1).incomplete, false);
});

test('a successful pass replaces an accepted cancelled patch even if the raw file was unchanged', async t => {
  const file = uri('cancelled-basic.c');
  const { workspace } = fixture(t, [file], { sources: new Map([[file.toString(), 'void ready(void){}']]) });
  const engine = workspace.worker, send = engine.postMessage.bind(engine);
  let cancelled, rejectReady = false, acceptedCancelledPatch = false;
  engine.prependListener('message', message => {
    if (message.requestId !== cancelled) return;
    if (message.type === 'basic-file') acceptedCancelledPatch ||= message.file.callbackDiagnostics?.some(detail => detail.kind === 'cancelled');
    if (message.type === 'basic-ready') rejectReady = true;
  });
  engine.postMessage = message => {
    if (message.type === 'derive' && cancelled === undefined) {
      cancelled = message.id;
      send({ type: 'foreground', active: false });
      send(message);
      send({ type: 'cancel', id: cancelled });
      send({ type: 'foreground', active: true });
      return;
    }
    if (message.type === 'transfer-ack' && message.id === cancelled && rejectReady) {
      send({ ...message, accepted: false });
      return;
    }
    send(message);
  };
  await bounded(workspace.ready);
  assert.ok(acceptedCancelledPatch);
  assert.ok(rejectReady);
  assert.equal(workspace.diagnostics.index.relationPasses, 2);
  assert.equal(workspace.status, 'Index ready');
  assert.equal(workspace.index.files.get(file.toString()).callbackDiagnostics, undefined);
});

test('startup migrates fixed-deadline derived cache without reparsing unchanged sources', async t => {
  const storage = await mkdtemp(path.join(os.tmpdir(), 'dynsight-manual-stop-cache-'));
  t.after(() => rm(storage, { recursive: true, force: true }));
  const file = uri('cached.c'), sources = new Map([[file.toString(), latest]]);
  const first = fixture(t, [file], { storage, sources }).workspace;
  await first.ready; await bounded(first.whenIdle()); first.dispose();
  const filename = path.join(storage, 'analysis-cache', 'manifest.json');
  const manifest = JSON.parse(await readFile(filename, 'utf8')); delete manifest.callbackPolicy;
  await writeFile(filename, JSON.stringify(manifest));
  const { workspace } = fixture(t, [file], { storage, sources });
  await workspace.ready; await bounded(workspace.whenIdle());
  assert.equal(workspace.diagnostics.index.sourceParses, 0);
  assert.equal(workspace.diagnostics.index.relationPasses, 1);
  assert.equal(workspace.status, 'Index ready');
});

test('a previous callback pass restores full source facts without publishing stale targets', async t => {
  const storage = await mkdtemp(path.join(os.tmpdir(), 'dynsight-registration-upgrade-'));
  t.after(() => rm(storage, { recursive: true, force: true }));
  const file = uri('callback.c'), key = file.toString();
  const code = 'void target(void){}void run(void){void(*cb)(void)=target;cb();}';
  const sources = new Map([[key, code]]);
  const open = () => fixture(t, [file], { storage, sources, macro: true }).workspace;
  const targets = w => Array.from(w.basicIndex.callbackAt(key, code.indexOf('cb();'))?.targets ?? [], target => target.name);
  const original = open();
  await bounded(original.ready);
  assert.deepEqual(targets(original), ['target']);
  await original.dispose();
  const directory = path.join(storage, 'analysis-cache');
  const manifest = JSON.parse(await readFile(path.join(directory, 'manifest.json'), 'utf8'));
  manifest.callbackPass = 1;
  for (const name of ['manifest.json', 'manifest.backup.json']) await writeFile(path.join(directory, name), JSON.stringify(manifest));
  const next = open(), seen = [];
  next.worker.on('message', message => {
    if (message.result?.valid === false || message.type === 'basic-ready') seen.push(targets(next));
  });
  await bounded(next.ready);
  assert.equal(next.diagnostics.index.sourceParses, 0);
  assert.deepEqual(seen, [[], ['target']]);
  assert.deepEqual(targets(next), ['target']);
});

for(const stage of ['basic','postprocessing','reused'])test(`Stop reaches ${stage} registrations and Retry preserves all published facts`, async t => {
  const file = uri('stop-registrations.c'), count = 5000;
  // Include a macro for the full second scan. Plain inputs can reuse registrations.
  const source = (stage==='postprocessing' ? '#define NOOP() ((void)0)\n' : '') +
    'typedef void(*CB)(void);void target(void){}static CB cb;void setup(void){' + 'cb=target;'.repeat(count) +
    (stage==='postprocessing' ? 'NOOP();' : '') + '}void run(void){cb();}';
  const { workspace } = fixture(t, [file], { sources: new Map([[file.toString(), source]]) });
  let stopped = false,sawMacros=false;
  const listener = workspace.diagnosticsChanged.event(() => {
    const analysis = workspace.diagnostics.index.callbackAnalysis;
    sawMacros ||= workspace.diagnostics.worker?.phase==='macros';
    if (!stopped && (stage==='basic'||sawMacros) && analysis.running && analysis.progress?.stage === 'registrations' &&
        (stage==='reused' ? analysis.progress.cached && !analysis.progress.outcome : analysis.progress.symbol === 'setup')) {
      stopped = true; workspace.stopAnalysis();
    }
  });
  t.after(() => listener.dispose());
  await workspace.ready; await bounded(workspace.whenIdle());
  assert.equal(stopped, true);
  assert.match(workspace.status, /^Partial index: local analysis paused/);
  const partial = workspace.index.files.get(file.toString());
  assert.ok(partial.callbackDiagnostics.some(detail => detail.kind === 'cancelled' && detail.stage === 'registrations'));
  if(stage==='basic')assert.ok((partial.callbackRegistrations?.length ?? 0) < count);
  else {assert.equal(partial.callbackRegistrations.length,count,'published basic registrations survive later cancellation');assert.ok(partial.references.some(ref => ref.name === 'target' && ref.callKind === 'inferred'));}
  const parses = workspace.diagnostics.index.sourceParses;
  await bounded(workspace.resumeAnalysis()); await bounded(workspace.whenIdle());
  assert.equal(workspace.diagnostics.index.sourceParses, parses);
  assert.equal(workspace.status, 'Index ready');
  assert.equal(workspace.index.files.get(file.toString()).callbackRegistrations.length, count);
});

test('an unchanged source notification cannot cancel a running relationship pass', async t => {
  const file = uri('duplicate.c');
  const { workspace } = fixture(t, [file], { sources: new Map([[file.toString(), latest]]) });
  await workspace.ready;
  const messages = [], postMessage = workspace.worker.postMessage;
  workspace.worker.postMessage = function(message) { messages.push(message); return postMessage.call(this, message); };
  workspace.activeAnalysis = { id: -1 };
  await workspace.analyze(file);
  assert.equal(messages.some(message => message.type === 'cancel'), false);
  workspace.activeAnalysis = undefined;
});

test('Copilot readiness identifies blockers without blocking stable partial results', async t => {
  const { workspace, adapter } = fixture(t);
  await workspace.ready; await bounded(workspace.whenIdle());
  assert.equal(workspace.copilotWaitReason, undefined);
  adapter.textDocuments = [{ uri: uri('dirty.c'), isClosed: false, isDirty: true }];
  assert.equal(workspace.copilotWaitReason, 'unsaved-sources');
  adapter.textDocuments[0].isDirty = false;
  workspace.indexing = true; assert.equal(workspace.copilotWaitReason, 'indexing'); workspace.indexing = false;
  workspace.jobs.add('pending'); assert.equal(workspace.copilotWaitReason, 'source-update'); workspace.jobs.clear();
  workspace.derivedRevision--;
  assert.equal(workspace.copilotWaitReason, 'relations'); workspace.derivedRevision = workspace.revision;
  workspace.failures.set('derived', 'failed'); assert.equal(workspace.copilotWaitReason, 'analysis-failed');
  assert.equal(workspace.diagnostics.index.failedSources, 0, 'derived failures are not source failures'); workspace.failures.clear();
  workspace.workerError = new Error('stopped'); workspace.failures.set('worker', 'stopped');
  assert.equal(workspace.copilotWaitReason, 'worker-unavailable');
  assert.equal(workspace.diagnostics.index.failedSources, 0, 'a stopped Worker is not a failed source file');
  workspace.workerError = undefined; workspace.failures.clear();
  workspace.cacheBlocked = true; assert.equal(workspace.copilotWaitReason, 'cache-rebuild-required'); workspace.cacheBlocked = false;
  assert.equal(workspace.copilotWaitReason, undefined);
});
test('Copilot waiting diagnostics reflect a Worker failure after the wait began', async t => {
  const { workspace, adapter } = fixture(t);
  await workspace.ready;
  adapter.textDocuments = [{ uri: uri('dirty.c'), isClosed: false, isDirty: true }];
  workspace.copilotDiagnostics = { state: 'waiting-for-saved-index', waitReason: 'unsaved-sources',
    requests: 0, cacheHits: 0, remaining: 0, failures: 0, candidates: 0, notFound: 0, contextLimited: 0 };
  assert.equal(workspace.diagnostics.copilot.waitReason, 'unsaved-sources');
  await workspace.worker.terminate();
  assert.ok(workspace.workerError);
  assert.equal(workspace.copilotWaitReason, 'worker-unavailable');
  assert.equal(workspace.diagnostics.copilot.waitReason, 'worker-unavailable');
});

test('a Worker failure raised while dispatching derive retains the fatal status', async t => {
  const { workspace } = fixture(t);
  await workspace.ready;
  const original = workspace.request, worker = workspace.worker;
  let injected = false;
  workspace.request = function(message) {
    const request = original.call(this, message);
    if (message.type === 'derive' && !injected) {
      injected = true;
      worker.emit('error', Object.assign(new Error('Worker ran out of memory'), { code: 'ERR_WORKER_OUT_OF_MEMORY' }));
      void worker.terminate();
    }
    return request;
  };
  await workspace.reindex();
  assert.equal(injected, true);
  assert.match(workspace.status, /memory/i);
  assert.ok(workspace.failures.has('worker'));
});

for (const stage of ['selection', 'graph']) test('editor navigation survives a rebuild publishing another file during ' + stage, async t => {
  const file = uri('selected.c'), other = uri('other.c');
  const name = 'selected_function', source = 'void callee(void){} void selected_function(void){callee();}';
  const { workspace, vscode } = fixture(t, [file, other], { sources: new Map([[file.toString(), source], [other.toString(), 'int other;']]) });
  const nextFile = deferred(), reading = deferred(), release = deferred();
  const request = workspace.request;
  workspace.request = function(message) {
    const job = request.call(this, message);
    if (message.uri === other.toString()) job.promise = job.promise.then(async value => {
      nextFile.resolve(); await reading.promise; return value;
    });
    if (message.operation?.kind === stage) job.promise = job.promise.then(async value => {
      reading.resolve(); await release.promise; return value;
    });
    return job;
  };
  const module = { exports: {} };
  const viewBundle = buildSync({ entryPoints: ['src/view.ts'], bundle: true, write: false, platform: 'node', format: 'cjs', external: ['vscode'] });
  runInNewContext(viewBundle.outputFiles[0].text, { module, exports: module.exports, process, Buffer, URL, setTimeout, clearTimeout,
    require: name => name === 'vscode' ? vscode : require(name) });
  await bounded(nextFile.promise);
  const view = new module.exports.RelationView(workspace, {});
  try {
    const start = source.indexOf(name);
    const tracked = view.track({ document: { uri: file, getWordRangeAtPosition: () => ({ start }), offsetAt: p => p },
      selection: { isEmpty: false, start, active: start + name.length } });
    await bounded(reading.promise);
    await new Promise(resolve => setImmediate(resolve));
    release.resolve();
    await bounded(tracked);
    assert.equal(view.state.graph?.root.name, name);
    assert.equal(view.state.context?.location.start, start);
    await bounded(workspace.ready);
    assert.ok(workspace.index.files.has(other.toString()), 'background source is still published');
  } finally { reading.resolve(); release.resolve(); view.dispose(); }
});

test('overlapping editor selections share a deadline and release publication on blur', async t => {
  const clock = idleClock(), { workspace } = fixture(t, [], { clock });
  await bounded(workspace.ready);
  workspace.indexing = true;
  const earlier = workspace.beginEditorNavigation();
  const read = workspace.editorRead;
  clock.advance(2500);
  const later = workspace.beginEditorNavigation();
  earlier();
  assert.equal(workspace.editorRead, read);
  clock.advance(500);
  await bounded(read.done);
  assert.equal(workspace.editorRead, undefined);
  workspace.beginEditorNavigation();
  later();
  const active = workspace.editorRead;
  workspace.setForeground(false);
  await bounded(active.done);
  assert.equal(workspace.editorRead, undefined);
});

test('live navigation updates direct calls during editing without publishing a saved AI snapshot', async t => {
  const clock=idleClock(), file=uri('motor.c'), other=uri('control.c');
  const sources=new Map([[file.toString(),'void start_motor(void){} void stop_motor(void){}'],
    [other.toString(),'void control(void){stop_motor();}']]);
  const {workspace:w,adapter,edited,saved}=fixture(t,[file,other],{clock,sources});
  await bounded(w.ready);
  const passes=w.diagnostics.index.relationPasses;
  const doc={uri:other,version:2,isDirty:true,isClosed:false,getText:()=> 'void control(void){start_motor();}'};
  adapter.textDocuments=[doc];
  edited.fire({document:doc,contentChanges:[{}]});
  assert.equal(w.sourceSearchReady,true,'other indexed files remain searchable');
  assert.equal(w.basicReady,false,'queued text is not yet current');
  await bounded(w.whenIdle());
  const callers=async name=>{
    const symbol=w.index.findFunctions(name,1)[0];
    const reply=await w.navigate(w.index,{kind:'graph',root:{id:symbol.id,name:symbol.name,uri:file.toString()},
      mode:'callers',depth:1,expanded:{},filter:'all',sort:'name',includeFunctionArguments:false});
    return Array.from(reply.value.graph.root.children,c=>c.name);
  };
  assert.deepEqual(await callers('start_motor'),['control']);
  assert.deepEqual(await callers('stop_motor'),[]);
  assert.equal(w.basicReady,true);
  assert.equal(w.diagnostics.index.sourceSearchReady,true);
  assert.equal(w.diagnostics.index.detailedCurrent,false);
  assert.match(w.status,/Direct navigation ready/);
  assert.equal(w.copilotSnapshotReady,false);
  assert.equal(w.copilotSnapshotCurrent,false);
  assert.equal(w.copilotWaitReason,'unsaved-sources');
  sources.set(other.toString(),doc.getText()); doc.isDirty=false; saved.fire(doc);
  await bounded(w.whenIdle());
  assert.equal(w.basicReady,true);
  assert.equal(w.copilotWaitReason,'analysis-deferred');
  assert.match(w.status,/Direct navigation ready/);
  assert.equal(w.copilotSnapshotReady,false);
  assert.equal(w.diagnostics.index.relationPasses,passes);
  assert.equal(w.diagnostics.index.deferredUpdate.files,1);
  clock.advance(5_000); await bounded(w.whenIdle());
  assert.equal(w.diagnostics.index.detailedCurrent,true);
  assert.equal(w.copilotSnapshotReady,true);
});

test('pending edits replace callback registrations and function arguments without a new relation pass', async t => {
  const targets = uri('handlers.c'), control = uri('control.c');
  const text = name => 'struct Ops {void (*cb)(void);}; static const struct Ops ops={.cb=' + name +
    '}; void run(void){send(0,' + name + ');ops.cb();}';
  const sources = new Map([[targets.toString(), 'void before_edit(void){} void after_edit(void){}'],
    [control.toString(), text('before_edit')]]);
  const {workspace:w, adapter, edited} = fixture(t, [targets, control], {sources});
  await bounded(w.ready);
  const passes = w.diagnostics.index.relationPasses;
  const doc = {uri:control, version:2, isDirty:true, isClosed:false, getText:()=>text('after_edit')};
  adapter.textDocuments = [doc];
  edited.fire({document:doc, contentChanges:[{}]});
  await bounded(w.whenIdle());
  const callers = async name => {
    const symbol = w.index.findFunctions(name,1)[0];
    const reply = await w.navigate(w.index, {kind:'graph', root:{id:symbol.id, name, uri:targets.toString()},
      mode:'callers', depth:1, expanded:{}, filter:'all', sort:'name', includeFunctionArguments:true});
    return Array.from(reply.value.graph.root.children, node => [node.name, node.sites.length,
      node.sites[0].kind, node.sites[0].argument?.position ?? node.sites[0].callKind]);
  };
  assert.deepEqual(await callers('before_edit'), []);
  assert.deepEqual(await callers('after_edit'), [['ops', 1, 'reference', 'registered'], ['run', 1, 'reference', 2]]);
  assert.equal(w.diagnostics.index.relationPasses, passes);
  assert.equal(w.diagnostics.index.detailedCurrent, false);
  assert.equal(w.copilotSnapshotReady, false);
});

test('live navigation honors an undef in a changed wrapper header before the next relation pass', async t => {
  const header=uri('commands.h'), wrapper=uri('wrapper.h'), main=uri('main.c'), target=uri('dispatch.c');
  const text='#include "wrapper.h"\nvoid run(void){DISPATCH();}';
  const sources=new Map([[header.toString(),'#define DISPATCH() call_old()\n'],
    [wrapper.toString(),'#include "commands.h"\n'],[main.toString(),text],
    [target.toString(),'void call_old(void){} void DISPATCH(void){}']]);
  const {workspace:w,changed}=fixture(t,[main,header,wrapper,target],{macro:true,sources});
  await bounded(w.ready);
  const passes=w.diagnostics.index.relationPasses;
  const file=main.toString();
  const select=async()=> (await w.navigate(w.index,{kind:'selection',uri:file,key:file,offset:text.indexOf('DISPATCH')}))
    .value.candidates.map(s=>s.kind);
  assert.deepEqual(await select(),['macro']);
  sources.set(wrapper.toString(),'#include "commands.h"\n#undef DISPATCH\n');
  changed.fire(wrapper);
  await bounded(w.whenIdle());
  assert.equal(w.basicReady,true);
  assert.deepEqual(await select(),['function']);
  assert.equal(w.diagnostics.index.relationPasses,passes);
});

test('editor tracking sees pending edits to a file in the separate local additions index', async t => {
  const main = uri('main.c'), other = uri('alternate.c'), source = 'void original(void){}';
  const { workspace, adapter, edited } = fixture(t, [main, other], { sources: new Map([[other.toString(), source]]) });
  const inputs = name => new Map([[lookup.projectUri, new Set([name])]]);
  await workspace.applyInputs(inputs('main.c'), inputs('alternate.c'));
  await bounded(workspace.extraReady);
  assert.equal(workspace.indexFor(other.toString()), workspace.extraIndex);
  const document = { uri: other, isDirty: true, getText: () => source + ' int changed;' };
  adapter.textDocuments = [document];
  edited.fire({ document, contentChanges: [{}] });
  assert.equal(workspace.isTyping(other), true);
  assert.equal(workspace.isTyping(main), false);
  await bounded(workspace.additions.whenIdle());
  assert.equal(workspace.isTyping(other), false);
});

test('diagnostics distinguish a slow relation graph from a selection waiting behind it', async t => {
  const clock = idleClock(), file = uri('latency.c'), source = 'void target(void){}';
  const { workspace } = fixture(t, [file], { clock, sources: new Map([[file.toString(), source]]) });
  await bounded(workspace.ready);
  const index = workspace.index, worker = workspace.worker, send = worker.postMessage;
  const symbol = index.findFunctions('target', 1)[0];
  const held = [], notifications = [];
  workspace.diagnosticsChanged.event(() => notifications.push(workspace.diagnostics.navigation));
  worker.postMessage = message => message.type === 'navigation' ? held.push(message) : send.call(worker, message);
  const graph = workspace.navigate(index, { kind: 'graph', root: { id: symbol.id, name: symbol.name, uri: file.toString() },
    mode: 'both', depth: 1, expanded: {}, filter: 'all', sort: 'name', includeFunctionArguments: false });
  clock.advance(200);
  const selection = workspace.navigate(index, { kind: 'selection', uri: file.toString(), key: file.toString(), offset: 5 });
  clock.advance(2000);
  const pending = workspace.diagnostics.navigation;
  assert.equal(pending?.pending, 2);
  assert.equal(pending.oldestKind, 'graph');
  assert.equal(pending.oldestMs, 2200);
  assert.doesNotMatch(JSON.stringify(pending), /target|latency/);
  assert.ok(notifications.some(nav => nav.pending === 2 && nav.oldestKind === 'graph'), 'notify during a slow graph');
  for (const message of held) send.call(worker, message);
  await bounded(Promise.all([graph, selection]));
  const done = workspace.diagnostics.navigation;
  assert.equal(done.pending, 0);
  assert.equal(done.oldestKind, undefined);
  assert.equal(done.lastGraphMs, 2200);
  assert.equal(done.lastSelectionMs, 2000);
  assert.equal(done.maxGraphMs, 2200);
  assert.equal(notifications.at(-1)?.pending, 0, 'even a discarded graph must clear the wait indicator');
  assert.equal(notifications.at(-1).lastSelectionMs, 2000);
  notifications.length = 0;
  worker.postMessage = send;
  await workspace.navigate(index, { kind: 'symbol', id: symbol.id });
  assert.deepEqual(notifications, [], 'fast navigation should not trigger extra diagnostics renders');
});

test('the accepted index serves pending and new navigation after an engine exit', async t => {
  const file = uri('accepted.c'), source = 'void callee(void){} void ready_before_exit(void){callee();}';
  const { workspace } = fixture(t, [file], { sources: new Map([[file.toString(), source]]) });
  await bounded(workspace.ready);
  const index = workspace.index;
  assert.ok(index.navigationView);
  const selection = { kind: 'selection', uri: file.toString(), key: file.toString(), offset: source.indexOf('ready_before_exit') };
  const definition = await bounded(workspace.navigate(index, selection)), root = definition.value.candidates[0];
  assert.equal(root.name, 'ready_before_exit');
  const graph = { kind: 'graph', root: { id: root.id, name: root.name, uri: file.toString() }, mode: 'callees',
    depth: 1, expanded: {}, filter: 'all', sort: 'name', includeFunctionArguments: false };
  const expected = await bounded(workspace.navigate(index, graph));
  assert.equal(expected.value.graph.root.children[0].name, 'callee');
  const worker = workspace.worker, send = worker.postMessage;
  worker.postMessage = message => { if (message.type !== 'navigation') send.call(worker, message); };
  const pending = bounded(workspace.navigate(index, graph));
  await bounded(worker.terminate());
  assert.ok(workspace.workerError);
  assert.deepEqual(structuredClone(await pending), structuredClone(expected));
  assert.deepEqual(structuredClone(await workspace.navigate(index, selection)), structuredClone(definition));
  workspace.setForeground(false);
  assert.equal(await workspace.navigate(index, selection), undefined);
});

test('a navigation operation that stalls the engine is not replayed in the extension host', async t => {
  const file = uri('watchdog-navigation.c'), source = 'void watchdog_target(void){}';
  const { workspace } = fixture(t, [file], { sources: new Map([[file.toString(), source]]) });
  await bounded(workspace.ready);
  const index = workspace.index, worker = workspace.worker, send = worker.postMessage;
  assert.ok(index.navigationView);
  worker.postMessage = message => { if (message.type !== 'navigation') send.call(worker, message); };
  const target = index.findFunctions('watchdog', 1)[0];
  const root = { id: target.id, name: target.name, uri: target.location.uri };
  const operation = { kind: 'graph', root, mode: 'callees', depth: 1, expanded: { caller: 2, callee: 3 },
    filter: 'all', sort: 'name', includeFunctionArguments: false };
  const pending = workspace.navigate(index, operation);
  worker.emit('error', Object.assign(new Error('Dynsight navigation stopped responding.'), {
    code: 'ERR_DYNSIGHT_NAVIGATION_STALLED', stalledNavigation: { view: index.navigationView, operation }
  }));
  assert.equal(await bounded(pending), undefined, 'the timed-out request cannot block the extension host again');
  assert.equal(await workspace.navigate(index, { ...operation }), undefined, 'a view refresh also skips the timed-out request');
  const reordered = { ...operation, root: { uri: root.uri, name: root.name, id: root.id }, expanded: { callee: 3, caller: 2 } };
  assert.equal(await workspace.navigate(index, reordered), undefined, 'property order does not change the request');
  assert.equal((await workspace.navigate(index, { ...operation, depth: 2 })).value.graph.root.name, 'watchdog_target');
  const selection = { kind: 'selection', uri: file.toString(), key: file.toString(), offset: source.indexOf('watchdog_target') };
  assert.equal((await workspace.navigate(index, selection)).value.candidates[0].name, 'watchdog_target');
  await bounded(workspace.reindex());
  assert.equal((await workspace.navigate(workspace.index, operation)).value.graph.root.name, 'watchdog_target');
});

test('saving an already indexed dirty buffer publishes detail without changing generation', async t => {
  const clock = idleClock(), file = uri('save.c'), { workspace, adapter, edited } = fixture(t, [file], { clock });
  await workspace.ready;
  const document = { uri: file, isClosed: false, isDirty: true, getText: () => 'void updated(void) {}' };
  adapter.textDocuments = [document];
  edited.fire({ document, contentChanges: [{}] });
  await bounded(workspace.whenIdle());
  assert.equal(workspace.stable, false, 'project relations wait for the dirty buffer to be saved');
  assert.equal(workspace.diagnostics.index.detailedCurrent, false);
  assert.equal(workspace.copilotWaitReason, 'unsaved-sources');
  const generation = workspace.generation;
  document.isDirty = false;
  workspace.schedule(file, 'editor-save');
  await bounded(workspace.whenIdle());
  assert.equal(workspace.generation, generation);
  assert.equal(workspace.copilotWaitReason, 'analysis-deferred');
  clock.advance(5_000); await bounded(workspace.whenIdle());
  assert.equal(workspace.generation, generation);
  assert.equal(workspace.copilotWaitReason, undefined);
  assert.equal(workspace.stable, true);
});

test('typing updates only the edited source without restarting project relations or replacing the saved cache', async t => {
  const storage = await mkdtemp(path.join(os.tmpdir(), 'dynsight-typing-'));
  t.after(() => rm(storage, { recursive: true, force: true }));
  const file = uri('typing.c'), other = uri('other.c'), header = uri('tokens.h');
  const sources = new Map([[file.toString(), 'void task(void){one();}'], [other.toString(), 'void one(void){}void two(void){}'], [header.toString(), '#define JOIN(a,b) a##b\n']]);
  const { workspace, adapter, edited } = fixture(t, [file, other, header], { storage, sources });
  await workspace.ready; await bounded(workspace.whenIdle());
  const initial = workspace.diagnostics.index, untouched = workspace.sourceFiles.get(other.toString());
  const manifest = path.join(storage, 'analysis-cache', 'manifest.json'), before = await readFile(manifest, 'utf8');
  const request = workspace.request, messages = [], statuses = [];
  workspace.request = function(message) { messages.push(message); return request.call(this, message); };
  workspace.changed.event(() => statuses.push(workspace.status));
  let text;
  const document = { uri: file, isClosed: false, isDirty: true, getText: () => text };
  adapter.textDocuments = [document];
  for (const value of [1, 12, 123]) {
    text = `void task(void){two();int local=${value};}`;
    edited.fire({ document, contentChanges: [{}] }); await bounded(workspace.whenIdle());
  }
  const after = workspace.diagnostics.index;
  assert.equal(after.sourceParses, initial.sourceParses + 3);
  assert.equal(after.relationPasses, initial.relationPasses, 'unsaved typing must not start a project relation pass');
  assert.equal(after.rebuildCount, initial.rebuildCount);
  assert.equal(after.detailedCurrent, false);
  assert.equal(messages.some(message => ['derive', 'reset'].includes(message.type)), false);
  assert.equal(statuses.some(status => /Preparing basic relations|Detailed analysis/.test(status)), false);
  assert.match(workspace.status, /Unsaved.*Save/i);
  assert.equal(workspace.sourceFiles.get(other.toString()), untouched);
  const task = workspace.index.symbols().find(symbol => symbol.name === 'task');
  assert.ok(workspace.index.relations(task.id, 'callees').some(group => group.name === 'two'), 'direct navigation uses the current buffer');
  assert.equal(await readFile(manifest, 'utf8'), before);
});

test('saving the final dirty buffer waits for idle before callbacks without parsing unchanged text again', async t => {
  const file = uri('save-detail.c'), sources = new Map([[file.toString(), latest]]);
  const clock = idleClock(), { workspace, adapter, edited, saved, changed } = fixture(t, [file], { sources, clock });
  await workspace.ready; await bounded(workspace.whenIdle());
  const initial = workspace.diagnostics.index;
  const text = latest.replaceAll('new_target', 'saved_target');
  const document = { uri: file, isClosed: false, isDirty: true, getText: () => text };
  adapter.textDocuments = [document];
  edited.fire({ document, contentChanges: [{}] }); await bounded(workspace.whenIdle());
  assert.equal(workspace.diagnostics.index.relationPasses, initial.relationPasses);
  document.isDirty = false; sources.set(file.toString(), text);
  saved.fire(document); changed.fire(file); await bounded(workspace.whenIdle());
  assert.equal(workspace.diagnostics.index.sourceParses, initial.sourceParses + 1);
  assert.equal(workspace.diagnostics.index.relationPasses, initial.relationPasses);
  clock.advance(5_000); await bounded(workspace.whenIdle());
  assert.equal(workspace.diagnostics.index.relationPasses, initial.relationPasses + 1);
  assert.equal(workspace.diagnostics.index.rebuildCount, initial.rebuildCount);
  assert.equal(workspace.diagnostics.index.detailedCurrent, true);
  assert.equal(workspace.stable, true);
  assert.ok(workspace.index.files.get(file.toString()).references.some(ref => ref.callKind === 'inferred' && ref.name === 'saved_target'));
});

test('saving all buffers still waits for idle before deriving project relations', async t => {
  const files = ['dirty-a.c', 'dirty-b.c'].map(uri), sources = new Map(files.map((file, n) => [file.toString(), `void task${n}(void){}`]));
  const clock = idleClock(), { workspace, adapter, edited, saved } = fixture(t, files, { sources, clock });
  await workspace.ready; await bounded(workspace.whenIdle());
  const initial = workspace.diagnostics.index;
  const documents = files.map((file, n) => ({ uri: file, isClosed: false, isDirty: true, getText: () => `void task${n}(void){int local=1;}` }));
  adapter.textDocuments = documents;
  for (const document of documents) edited.fire({ document, contentChanges: [{}] });
  await bounded(workspace.whenIdle());
  assert.equal(workspace.diagnostics.index.relationPasses, initial.relationPasses);
  documents[0].isDirty = false; saved.fire(documents[0]); await bounded(workspace.whenIdle());
  assert.equal(workspace.diagnostics.index.relationPasses, initial.relationPasses);
  documents[1].isDirty = false; saved.fire(documents[1]); await bounded(workspace.whenIdle());
  assert.equal(workspace.diagnostics.index.relationPasses, initial.relationPasses);
  clock.advance(5_000); await bounded(workspace.whenIdle());
  assert.equal(workspace.diagnostics.index.relationPasses, initial.relationPasses + 1);
  assert.equal(workspace.diagnostics.index.sourceParses, initial.sourceParses + 2);
});

test('discarding a dirty buffer restores disk text and finishes callbacks on explicit update', async t => {
  const file = uri('discard-detail.c'), sources = new Map([[file.toString(), latest]]);
  const { workspace, adapter, edited, closed } = fixture(t, [file], { sources });
  await workspace.ready; await bounded(workspace.whenIdle());
  const initial = workspace.diagnostics.index;
  const document = { uri: file, isClosed: false, isDirty: true, getText: () => latest.replaceAll('new_target', 'discarded_target') };
  adapter.textDocuments = [document];
  edited.fire({ document, contentChanges: [{}] }); await bounded(workspace.whenIdle());
  assert.equal(workspace.diagnostics.index.relationPasses, initial.relationPasses);
  document.isClosed = true; adapter.textDocuments = []; closed.fire(document); await bounded(workspace.whenIdle());
  assert.equal(workspace.index.symbols().some(symbol => symbol.name === 'discarded_target'), false);
  assert.equal(workspace.diagnostics.index.relationPasses, initial.relationPasses);
  await workspace.resumeAnalysis(); await bounded(workspace.whenIdle());
  assert.equal(workspace.diagnostics.index.relationPasses, initial.relationPasses + 1);
  assert.equal(workspace.status, 'Index ready');
  assert.ok(workspace.index.files.get(file.toString()).references.some(ref => ref.callKind === 'inferred' && ref.name === 'new_target'));
  assert.equal(workspace.index.symbols().some(symbol => symbol.name === 'discarded_target'), false);
});

test('a dirty edit cancels an active relation pass without starting a replacement before save', async t => {
  const file = uri('cancel-typing.c'), sources = new Map([[file.toString(), latest]]);
  const { workspace, adapter, edited } = fixture(t, [file], { sources });
  await workspace.ready; await bounded(workspace.whenIdle());
  const request = workspace.request, entered = deferred(), release = deferred();
  const cancellations = [], postMessage = workspace.worker.postMessage;
  workspace.worker.postMessage = function(message) {
    if (message.type === 'cancel') cancellations.push(message.id);
    return postMessage.call(this, message);
  };
  let requestId;
  workspace.request = function(message) {
    const result = request.call(this, message);
    if (message.type !== 'derive' || requestId !== undefined) return result;
    requestId = result.id; entered.resolve();
    return { ...result, promise: result.promise.then(async value => { await release.promise; return value; }) };
  };
  const pending = workspace.resumeAnalysis(); await bounded(entered.promise);
  const passes = workspace.diagnostics.index.relationPasses;
  const document = { uri: file, isClosed: false, isDirty: true, getText: () => latest.replaceAll('new_target', 'typing_target') };
  adapter.textDocuments = [document];
  for (let n = 0; n < 3; n++) edited.fire({ document, contentChanges: [{}] });
  const cancelled = [...cancellations]; release.resolve();
  await pending; await bounded(workspace.whenIdle());
  assert.deepEqual(cancelled, [requestId], 'cancel as soon as typing starts, before debounce');
  assert.equal(workspace.diagnostics.index.relationPasses, passes);
  assert.equal(workspace.diagnostics.index.detailedCurrent, false);
  assert.equal(workspace.failures.has('derived'), false);
  assert.match(workspace.status, /Unsaved.*Save/i);
});

for (const name of ['notes.txt', 'node_modules/ignored.c']) test('unrelated dirty document does not block explicit saved C updates: ' + name, async t => {
  const file = uri('saved-source.c'), sources = new Map([[file.toString(), latest]]);
  const { workspace, adapter, changed } = fixture(t, [file], { sources });
  await workspace.ready; await bounded(workspace.whenIdle());
  const passes = workspace.diagnostics.index.relationPasses;
  adapter.textDocuments = [{ uri: uri(name), isClosed: false, isDirty: true, getText: () => 'unrelated' }];
  sources.set(file.toString(), latest.replaceAll('new_target', 'external_target'));
  changed.fire(file); await bounded(workspace.whenIdle());
  assert.equal(workspace.diagnostics.index.relationPasses, passes);
  await workspace.resumeAnalysis(); await bounded(workspace.whenIdle());
  assert.equal(workspace.diagnostics.index.relationPasses, passes + 1);
  assert.equal(workspace.status, 'Index ready');
  assert.ok(workspace.index.files.get(file.toString()).references.some(ref => ref.callKind === 'inferred' && ref.name === 'external_target'));
});

test('analysis limits report a partial index while ordinary syntax notices retain ready status', async t => {
  const { workspace } = fixture(t);
  await workspace.ready;
  const file = uri('partial.c');
  await workspace.enqueue(file); await workspace.derive();
  const analysis = workspace.index.files.get(file.toString());
  for (const issue of ['Macro include traversal limit reached; call relationships may be incomplete',
    'Callback region limit: 256 reachable objects; targets may be incomplete',
    'Callback propagation limit: 12 project passes; targets may be incomplete',
    'Callback analysis budget: 10 seconds; targets may be incomplete. Narrow Include/Exclude scope.']) {
    workspace.index.update({ ...analysis, issues: [issue] });
    assert.match(workspace.completedStatus(), /Partial index: analysis limits reached/);
    assert.equal(workspace.basicReady, true);
    assert.match(workspace.completedStatus(), /Basic navigation ready/);
    workspace.indexing = true;
    assert.doesNotMatch(workspace.completedStatus(), /Basic navigation ready/);
    workspace.indexing = false;
    const limits = workspace.diagnostics.index.callbackAnalysis;
    assert.equal(limits.macroFiles, +issue.startsWith('Macro'));
    assert.equal(limits.callbackFiles, +issue.startsWith('Callback'));
  }
  workspace.index.update({ ...analysis, issues: [
    'Callback alias work limit reached (additional locations omitted; 64 diagnostic records retained)'
  ] });
  const summary = workspace.diagnostics.index.callbackAnalysis;
  assert.equal(summary.callbackFiles, 0);
  assert.equal(summary.locationsOmitted, true);
  assert.equal(summary.limited, true);
  assert.match(workspace.completedStatus(), /Partial index: analysis limits reached/);
  workspace.index.update({ ...analysis, issues: ['Line 1: incomplete or unsupported C syntax'] });
  assert.equal(workspace.completedStatus(), 'Index ready');
});

test('workspace distinguishes sampled callback limits from locationless project warnings', async t => {
  const { workspace } = fixture(t, [], {foreground:false});
  const raw = {uri:uri('collector.c').toString(), text:'', references:[], symbols:[], includes:[]};
  const message = 'Callback propagation limit: 12 project passes; targets may be incomplete';
  workspace.index.update({...raw, issues:[message], callbackDiagnostics:[{kind:'propagation', stage:'propagation', message}]});
  const project = workspace.diagnostics.index.callbackAnalysis;
  assert.equal(project.callbackFiles, 0);
  assert.equal(project.limited, true);
  assert.match(workspace.completedStatus(), /Partial index/);
  for (let n=0;n<70;n++) workspace.index.update({...raw,uri:uri(`actual${n}.c`).toString(),
    issues:['Callback alias work limit reached (additional examples omitted)', 'Callback function work limit reached (additional examples omitted)']});
  const summary = workspace.diagnostics.index.callbackAnalysis;
  assert.equal(summary.callbackFiles, 70);
  assert.equal(summary.locationsOmitted, false);
  assert.equal(summary.samplesOmitted, true);
  assert.equal(summary.filesByCause['Pointer aliases'], 70);
  assert.equal(summary.filesByCause['Function work'], 70);
});

test('a late disk read cannot replace a newer buffered edit in the real Worker', async t => {
  const { workspace, adapter } = fixture(t);
  await workspace.ready;
  const file = uri('edit.c'), read = deferred();
  adapter.fs.readFile = () => read.promise;
  const old = workspace.enqueue(file);
  adapter.textDocuments = [{ uri: file, isClosed: false, getText: () => latest }];
  await workspace.enqueue(file);
  read.resolve(Buffer.from('void old_target(void){}void task(void){old_target();}'));
  await old; await workspace.derive();
  const task = workspace.index.symbols().find(symbol => symbol.name === 'task');
  assert.equal(workspace.index.files.get(file.toString()).text, latest);
  assert.ok(workspace.index.relations(task.id, 'callees').some(group => group.name === 'new_target'), 'latest callback resolution must finish');
  assert.equal(workspace.status, 'Index ready');
  await bounded(workspace.whenIdle());
});

for (const action of ['delete', 'rebuild']) test(`a disk read pending across ${action} cannot re-enter the Worker`, async t => {
  const { workspace, adapter, deleted } = fixture(t);
  await workspace.ready;
  const file = uri('obsolete.c'), read = deferred();
  const request = workspace.request, parsed = [];
  workspace.request = function (message) { if (message.uri) parsed.push(message.uri); return request.call(this, message); };
  adapter.fs.readFile = () => read.promise;
  const old = workspace.enqueue(file);
  try {
    if (action === 'delete') deleted.fire(file); else await bounded(workspace.reindex());
  } finally { read.resolve(Buffer.from('void obsolete(void){}')); }
  await old; await workspace.derive();
  assert.equal(workspace.index.files.has(file.toString()), false);
  assert.equal(parsed.length, 0, 'discarded reads must never reach the real Worker');
});

test('Worker termination during disk IO settles the pending file analysis', async t => {
  const { workspace, adapter } = fixture(t);
  await workspace.ready;
  const read = deferred(); adapter.fs.readFile = () => read.promise;
  const job = workspace.enqueue(uri('pending.c'));
  await workspace.worker.terminate();
  read.resolve(Buffer.from('void pending(void){}'));
  await bounded(job);
  assert.equal(workspace.requests.size, 0);
  assert.match(workspace.status, /Analysis unavailable/);
});

test('a persistent Worker version mismatch is reported instead of Index ready', async t => {
  const { workspace } = fixture(t);
  await workspace.ready;
  const request = workspace.request;
  workspace.request = function (message) {
    return message.type === 'derive' ? { promise: Promise.resolve({ stale: true }) } : request.call(this, message);
  };
  workspace.revision++;
  await workspace.derive();
  assert.equal(workspace.failures.has('derived'), true);
  assert.match(workspace.status, /Partial index: call analysis failed/);
  await bounded(workspace.whenIdle());
  workspace.request = request;
  await workspace.reindex(); await bounded(workspace.whenIdle());
  assert.equal(workspace.failures.has('derived'), false);
  assert.equal(workspace.status, 'Index ready');
});

test('a full C/H inventory with long paths fits beyond 10,000 entries without losing late files', async t => {
  const files = Array.from({ length: 12144 }, (_, n) => uri('submodules/' + 'sdk/'.repeat(30) + n + '.h'));
  const { workspace, adapter } = fixture(t);
  await workspace.ready;
  adapter.findFiles = async (_pattern, _exclude, max) => files.slice(0, max);
  const found = await workspace.discover();
  assert.equal(found.uris.length, files.length);
  assert.equal(found.uris.at(-1).toString(), files.at(-1).toString());
  assert.equal(workspace.diagnostics.index.fileLimitReached, false);
});

test('oversized rebuild preserves the saved generation, then a narrower scope saves and reopens', async t => {
  const storage = await mkdtemp(path.join(os.tmpdir(), 'dynsight-scope-limit-'));
  t.after(() => rm(storage, { recursive: true, force: true }));
  const files = [uri('current.c')], options = { storage, metadataBytes: 2200 };
  const first = fixture(t, files, options).workspace;
  await first.ready;
  await first.dispose();
  const filename = path.join(storage, 'analysis-cache', 'manifest.json');
  const manifest = JSON.parse(await readFile(filename, 'utf8'));
  const version = manifest.analysisVersion;
  manifest.analysisVersion = 34;
  await writeFile(filename, JSON.stringify(manifest));
  files.push(uri('build/a/current.c'), uri('build/b/current.c'));
  const { workspace, adapter, configuration } = fixture(t, files, options);
  await workspace.ready;
  assert.equal(workspace.diagnostics.index.cache.reason, 'analysis-version');
  await bounded(workspace.reindex('toolbar'));
  const blocked = workspace.diagnostics.index;
  assert.equal(blocked.sourceParses, 0, 'do not parse a truncated inventory automatically');
  assert.equal(blocked.relationPasses, 0);
  assert.equal(blocked.rebuildRequired, 'source-limit');
  assert.equal(blocked.rebuilds.at(-1).outcome, 'partial');
  assert.equal(blocked.rebuilds.at(-1).files.discoveryComplete, false);
  assert.equal(blocked.cache.state, 'blocked');
  assert.equal(blocked.cache.reason, 'source-metadata-limit');
  assert.equal(blocked.cache.savedVersion, 34);
  assert.equal(blocked.cache.saved, 0);
  assert.match(workspace.status, /metadata limit.*[Cc]ache.*[Ee]xclude/);
  assert.equal(workspace.basicReady, false);
  assert.equal(await readFile(filename, 'utf8'), JSON.stringify(manifest));
  const configure = target => {
    const original = target.getConfiguration;
    target.getConfiguration = (...args) => {
      const config = original(...args);
      return { ...config, get: (key, fallback) => key === 'exclude' ? ['./build'] : config.get(key, fallback) };
    };
  };
  configure(adapter);
  configuration.fire({ affectsConfiguration: key => key === 'dynsight.exclude' });
  await bounded(workspace.whenIdle());
  assert.equal(workspace.diagnostics.index.fileLimitReached, false);
  assert.equal(workspace.diagnostics.index.cache.state, 'updated');
  assert.equal(workspace.diagnostics.index.cache.savedVersion, version);
  assert.equal(workspace.diagnostics.index.cache.saved, 1);
  assert.equal(workspace.basicReady, true);
  await workspace.dispose();
  const reopened = fixture(t, files, options);
  configure(reopened.adapter);
  await reopened.workspace.ready;
  assert.equal(reopened.workspace.diagnostics.index.cache.restored, 1);
  assert.equal(reopened.workspace.diagnostics.index.sourceParses, 0);
  assert.equal(reopened.workspace.diagnostics.index.relationPasses, 0);
});

test('an oversized restore stops before reading files and allows explicit unsaved partial navigation', async t => {
  const storage = await mkdtemp(path.join(os.tmpdir(), 'dynsight-restore-limit-'));
  t.after(() => rm(storage, { recursive: true, force: true }));
  const files = [uri('first.c')], options = { storage, metadataBytes: 2200 };
  const first = fixture(t, files, options).workspace;
  await first.ready;
  await first.dispose();
  const filename = path.join(storage, 'analysis-cache', 'manifest.json');
  const before = await readFile(filename, 'utf8');
  files.push(uri('extra.c'), uri('another.c'));
  const { workspace } = fixture(t, files, options);
  await bounded(workspace.ready);
  assert.equal(workspace.diagnostics.index.rebuildRequired, 'source-limit');
  assert.equal(workspace.diagnostics.index.cache.restored, 0);
  assert.equal(workspace.diagnostics.index.sourceParses, 0);
  await bounded(workspace.reindex('partial'));
  assert.equal(workspace.basicReady, true);
  assert.equal(workspace.index.files.size, 2);
  assert.equal(workspace.diagnostics.index.rebuildRequired, undefined);
  assert.equal(workspace.diagnostics.index.cache.reason, 'source-metadata-limit');
  assert.equal(await readFile(filename, 'utf8'), before);
});

test('metadata scope change cannot expose a previously indexed file outside the new scope', async t => {
  const storage = await mkdtemp(path.join(os.tmpdir(), 'dynsight-scope-change-'));
  t.after(() => rm(storage, { recursive: true, force: true }));
  const old = uri('old/secret.c'), files = [old];
  const { workspace, adapter, configuration } = fixture(t, files, { storage, metadataBytes: 2200,
    sources: new Map([[old.toString(), 'void old_symbol(void){}']]) });
  await workspace.ready;
  assert.equal(workspace.index.symbolsNamed('old_symbol').length, 1);
  files.push(uri('a.c'), uri('b.c'), uri('c.c'));
  adapter.getConfiguration = () => ({ get: (key, fallback) => key === 'exclude' ? ['./old'] : fallback });
  configuration.fire({ affectsConfiguration: key => key === 'dynsight.exclude' });
  await bounded(workspace.whenIdle());
  assert.equal(workspace.diagnostics.index.rebuildRequired, 'source-limit');
  assert.equal(workspace.eligible(old), false);
  assert.equal(workspace.index.symbolsNamed('old_symbol').length, 0);
  assert.equal(workspace.sourceFiles.has(old.toString()), false);
});

test('metadata scope excludes old temporary symbols even if the replacement discovery fails', async t => {
  const storage = await mkdtemp(path.join(os.tmpdir(), 'dynsight-temporary-scope-'));
  t.after(() => rm(storage, { recursive: true, force: true }));
  const old = uri('old/main.c'), files = [old, uri('keep.c'), uri('b.c')];
  const { workspace, adapter, configuration } = fixture(t, files, { storage, metadataBytes: 2200,
    sources: new Map([[old.toString(), 'void old_function(void){}']]) });
  await workspace.ready;
  await bounded(workspace.reindex('partial'));
  const search = () => workspace.navigate(workspace.index, { kind: 'symbols', text: 'old_function', limit: 10 });
  assert.equal((await search()).value.length, 1);
  adapter.getConfiguration = () => ({ get: (key, fallback) => key === 'exclude' ? ['./old'] : fallback });
  adapter.findFiles = async () => { throw new Error('discovery unavailable'); };
  configuration.fire({ affectsConfiguration: key => key === 'dynsight.exclude' });
  await bounded(workspace.whenIdle());
  assert.match(workspace.status, /Index error/);
  assert.equal(workspace.sourceFiles.has(old.toString()), false);
  assert.equal((await search())?.value.length ?? 0, 0);
  assert.ok(workspace.sourceFiles.has(files[1].toString()));
  adapter.getConfiguration = () => ({ get: (key, fallback) => key === 'exclude' ? ['./old', 'keep.c'] : fallback });
  configuration.fire({ affectsConfiguration: key => key === 'dynsight.exclude' });
  await bounded(workspace.whenIdle());
  assert.equal(workspace.sourceFiles.size, 0, 'further exclusions still apply during the failed scan');
});

for (const oversized of [true, false]) test('metadata scope queues watcher reads until discovery finishes, oversized=' + oversized, async t => {
  const storage = await mkdtemp(path.join(os.tmpdir(), 'dynsight-watcher-scope-'));
  t.after(() => rm(storage, { recursive: true, force: true }));
  const main = uri('main.c'), late = uri('late.c');
  const { workspace, adapter, configuration, created } = fixture(t, [main], { storage, metadataBytes: 2200,
    sources: new Map([[late.toString(), 'void late_change(void){}']]) });
  await workspace.ready;
  const file = path.join(storage, 'analysis-cache', 'manifest.json'), before = await readFile(file, 'utf8');
  const scan = deferred(), entered = deferred(), releaseRead = deferred(), read = adapter.fs.readFile;
  let reads = 0;
  adapter.findFiles = () => { entered.resolve(); return scan.promise; };
  adapter.fs.readFile = async uri => {
    if (uri.toString() === late.toString()) { reads++; await releaseRead.promise; }
    return read(uri);
  };
  configuration.fire({ affectsConfiguration: key => key === 'dynsight.include' });
  await bounded(entered.promise);
  created.fire(late);
  await bounded((async () => { while (workspace.timers.size) await new Promise(r => setTimeout(r, 10)); })());
  const readsDuringDiscovery = reads;
  scan.resolve(oversized ? [main, late, uri('third.c')] : [main]);
  await bounded(workspace.reconciling);
  releaseRead.resolve();
  await bounded(workspace.whenIdle());
  if (oversized) {
    assert.equal(workspace.diagnostics.index.rebuildRequired, 'source-limit');
    assert.equal(workspace.sourceFiles.size, 0);
    assert.equal(workspace.diagnostics.index.sourceParses, 1);
    assert.equal(await readFile(file, 'utf8'), before);
  } else {
    assert.equal(workspace.index.symbolsNamed('late_change').length, 1);
    assert.equal(reads, 1);
  }
  assert.equal(readsDuringDiscovery, 0);
});

test('metadata scope reports the workspace version when leaving observed inputs for an oversized workspace', async t => {
  const storage = await mkdtemp(path.join(os.tmpdir(), 'dynsight-observed-scope-'));
  t.after(() => rm(storage, { recursive: true, force: true }));
  const files = [uri('main.c')], { workspace } = fixture(t, files, { storage, metadataBytes: 2200 });
  await workspace.ready;
  const file = path.join(storage, 'analysis-cache', 'manifest.json');
  const original = JSON.parse(await readFile(file, 'utf8'));
  await writeFile(file, JSON.stringify({ ...original, analysisVersion: 34 }));
  await workspace.applyInputs(new Map([[lookup.projectUri, new Set(['main.c'])]]));
  await bounded(workspace.whenIdle());
  assert.equal(workspace.diagnostics.index.cache.savedVersion, original.analysisVersion);
  files.push(uri('a.c'), uri('b.c'));
  await workspace.applyInputs(new Map());
  assert.equal(workspace.diagnostics.index.cache.state, 'blocked');
  assert.equal(workspace.diagnostics.index.cache.savedVersion, 34);
  assert.equal(workspace.sourceFiles.size, 0);
});

test('a blocked workspace reports the saved version of the selected MAP scope in both directions', async t => {
  const storage = await mkdtemp(path.join(os.tmpdir(), 'dynsight-blocked-map-'));
  t.after(() => rm(storage, { recursive: true, force: true }));
  const files = [uri('main.c'), uri('extra.c')], inputs = new Map([[lookup.projectUri, new Set(['main.c'])]]);
  const first = fixture(t, files, { storage }).workspace;
  await first.ready;
  const file = path.join(storage, 'analysis-cache', 'manifest.json');
  const base = JSON.parse(await readFile(file, 'utf8'));
  await first.applyInputs(inputs);
  await bounded(first.whenIdle());
  await first.dispose();
  const observed = path.join(storage, 'analysis-cache', 'observed', 'manifest.json');
  const original = await readFile(observed, 'utf8');
  assert.equal(JSON.parse(original).analysisVersion, base.analysisVersion);
  const legacy = JSON.stringify({ ...base, analysisVersion: 34 });
  await writeFile(file, legacy);

  const { workspace } = fixture(t, files, { storage });
  await workspace.ready;
  assert.equal(workspace.diagnostics.index.cache.savedVersion, 34);
  workspace.setForeground(false);
  await bounded(workspace.applyInputs(inputs));
  assert.equal(workspace.diagnostics.index.cache.savedVersion, base.analysisVersion);
  assert.equal(workspace.diagnostics.index.cache.state, 'blocked');
  assert.doesNotMatch(workspace.status, /34 →/);
  assert.equal(workspace.diagnostics.index.cache.reason, undefined);
  await bounded(workspace.applyInputs(new Map()));
  assert.equal(workspace.diagnostics.index.cache.savedVersion, 34);
  assert.match(workspace.status, /34 →/);
  assert.equal(workspace.diagnostics.index.sourceParses, 0);
  assert.equal(await readFile(file, 'utf8'), legacy);
  assert.equal(await readFile(observed, 'utf8'), original);
});

test('Skip Inactive retains a new file whose first analysis reply is pending', async t => {
  const storage = await mkdtemp(path.join(os.tmpdir(), 'dynsight-pending-create-'));
  t.after(() => rm(storage, { recursive: true, force: true }));
  const files = [uri('main.c')], late = uri('late.c');
  const { workspace, adapter, created, configuration } = fixture(t, files, { storage,
    sources: new Map([[late.toString(), 'void late_change(void){}\n#if 0\nvoid disabled(void){}\n#endif\n']]) });
  await workspace.ready;
  const entered = deferred(), release = deferred(), request = workspace.request.bind(workspace);
  workspace.request = message => {
    const reply = request(message);
    if (message.uri !== late.toString() || !message.text) return reply;
    workspace.request = request;
    return { ...reply, promise: reply.promise.then(async result => {
      entered.resolve();
      await release.promise;
      return result;
    }) };
  };
  files.push(late);
  created.fire(late);
  await bounded(entered.promise);
  adapter.getConfiguration = () => ({ get: (key, fallback) => key === 'skipInactive' ? false : fallback });
  configuration.fire({ affectsConfiguration: key => key === 'dynsight.skipInactive' });
  release.resolve();
  await bounded(workspace.whenIdle());
  assert.equal(workspace.sourceFiles.size, 2);
  assert.equal(workspace.index.symbolsNamed('late_change').length, 1);
  assert.equal(workspace.index.symbolsNamed('disabled').length, 1);
  const saved = JSON.parse(await readFile(path.join(storage, 'analysis-cache', 'manifest.json'), 'utf8'));
  assert.equal(saved.entries.length, 2);
});

test('deleting the last rejected watcher file clears the limit without a scan or relation update', async t => {
  const storage = await mkdtemp(path.join(os.tmpdir(), 'dynsight-watcher-recovery-'));
  t.after(() => rm(storage, { recursive: true, force: true }));
  const files = [uri('a.c'), uri('b.c')], extra = uri('extra.c'), other = uri('other.c');
  const { workspace, adapter, created, deleted, changed } = fixture(t, files, { storage, metadataBytes: 2200 });
  await workspace.ready;
  const before = workspace.diagnostics.index;
  let scans = 0;
  adapter.findFiles = async () => { scans++; return files; };
  files.push(extra, other);
  created.fire(extra);
  created.fire(other);
  await bounded(workspace.whenIdle());
  changed.fire(extra);
  await bounded(workspace.whenIdle());
  files.pop();
  deleted.fire(other);
  assert.equal(workspace.diagnostics.index.fileLimitReached, true);
  assert.equal(workspace.diagnostics.index.cache.state, 'blocked');
  files.pop();
  deleted.fire(extra);
  await bounded(workspace.whenIdle());
  const after = workspace.diagnostics.index;
  assert.equal(after.fileLimitReached, false);
  assert.equal(workspace.status, 'Index ready');
  assert.equal(after.cache.state, 'updated');
  assert.equal(after.sourceParses, before.sourceParses);
  assert.equal(after.relationPasses, before.relationPasses);
  assert.equal(scans, 0);
});

for (const scenario of ['missed delete', 'still over', 'too many notifications']) test('Skip Inactive rechecks a watcher overflow after ' + scenario, async t => {
  const storage = await mkdtemp(path.join(os.tmpdir(), 'dynsight-watcher-overflow-'));
  t.after(() => rm(storage, { recursive: true, force: true }));
  const files = [uri('a.c'), uri('b.c')], removed = scenario !== 'still over';
  const { workspace, adapter, created, deleted, configuration } = fixture(t, files, { storage, metadataBytes: 2200 });
  await workspace.ready;
  const file = path.join(storage, 'analysis-cache', 'manifest.json'), original = await readFile(file, 'utf8');
  const extras = scenario === 'too many notifications' ? [uri('x.c'), uri('y.c'), uri('z.c')] : [uri('extra.c')];
  files.push(...extras);
  for (const extra of extras) created.fire(extra);
  await bounded(workspace.whenIdle());
  if (removed) files.splice(2);
  if (scenario === 'too many notifications') for (const extra of extras) deleted.fire(extra);
  assert.equal(workspace.diagnostics.index.fileLimitReached, true);
  adapter.getConfiguration = () => ({ get: (key, fallback) => key === 'skipInactive' ? false : fallback });
  configuration.fire({ affectsConfiguration: key => key === 'dynsight.skipInactive' });
  await bounded(workspace.whenIdle());
  assert.equal(workspace.diagnostics.index.fileLimitReached, !removed);
  assert.equal(workspace.diagnostics.index.rebuildRequired, removed ? undefined : 'source-limit');
  assert.equal(workspace.sourceFiles.size, removed ? 2 : 0);
  if (removed) assert.equal(workspace.diagnostics.index.cache.saved, 2);
  else assert.equal(await readFile(file, 'utf8'), original);
});

for (const shrink of [false, true]) test('metadata scope keeps temporary navigation on Skip Inactive changes, shrink=' + shrink, async t => {
  const storage = await mkdtemp(path.join(os.tmpdir(), 'dynsight-temporary-options-'));
  t.after(() => rm(storage, { recursive: true, force: true }));
  const files = [uri('main.c'), uri('b.c'), uri('c.c')];
  const { workspace, adapter, configuration } = fixture(t, files, { storage, metadataBytes: 2200,
    sources: new Map([[files[0].toString(), '#if 0\nvoid inactive(void){}\n#endif\n']]) });
  await workspace.ready;
  await bounded(workspace.reindex('partial'));
  assert.equal(workspace.index.symbolsNamed('inactive').length, 0);
  if (shrink) files.pop();
  adapter.getConfiguration = () => ({ get: (key, fallback) => key === 'skipInactive' ? false : fallback });
  configuration.fire({ affectsConfiguration: key => key === 'dynsight.skipInactive' });
  await bounded(workspace.whenIdle());
  assert.equal(workspace.sourceFiles.size, 2);
  assert.equal(workspace.index.symbolsNamed('inactive').length, 1);
  assert.equal(workspace.diagnostics.index.cache.saved, 0);
  await assert.rejects(readFile(path.join(storage, 'analysis-cache', 'manifest.json')), { code: 'ENOENT' });
});

test('metadata scope partial session skips both caches even when files disappear before the retry', async t => {
  const storage = await mkdtemp(path.join(os.tmpdir(), 'dynsight-partial-unsaved-'));
  t.after(() => rm(storage, { recursive: true, force: true }));
  const files = [uri('a.c'), uri('b.c'), uri('c.c')];
  const { workspace } = fixture(t, files, { storage, metadataBytes: 2200 });
  workspace.setBuildInitializer(() => workspace.setBuildProfile({ id:'test', fingerprint:'test',
    entry:{ rootUri:'file:///review' }, units:[], coverage:'complete' }));
  await bounded(workspace.ready);
  assert.equal(workspace.diagnostics.index.rebuildRequired, 'source-limit');
  files.pop();
  await bounded(workspace.reindex('partial'));
  const directory = path.join(storage, 'analysis-cache', 'profiles', 'test');
  const checkMissing = async () => {
    for (const dir of [directory, path.join(directory, 'build-facts')])
      await assert.rejects(readFile(path.join(dir, 'manifest.json')), { code: 'ENOENT' });
  };
  await checkMissing();
  assert.equal(workspace.basicReady, true);
  assert.equal(workspace.diagnostics.index.cache.state, 'disabled');
  await bounded(workspace.reindex());
  assert.equal(workspace.diagnostics.index.cache.saved, 2);
  assert.equal(workspace.diagnostics.index.cache.state, 'updated');
  await readFile(path.join(directory, 'build-facts', 'manifest.json'));
});

test('metadata scope settings superseding startup do not parse queued files ahead of discovery', async t => {
  const storage = await mkdtemp(path.join(os.tmpdir(), 'dynsight-scope-queue-'));
  t.after(() => rm(storage, { recursive: true, force: true }));
  const files = [uri('one.c'), uri('two.c'), uri('three.c')];
  const { workspace, created, configuration } = fixture(t, files, { storage, metadataBytes: 2200 });
  workspace.setBuildInitializer(async () => {});
  const entered = deferred(), release = deferred(), init = workspace.initCache.bind(workspace);
  workspace.initCache = async includeOrder => {
    if (includeOrder) { entered.resolve(); await release.promise; }
    return init(includeOrder);
  };
  await bounded(entered.promise);
  for (const file of files) created.fire(file);
  configuration.fire({ affectsConfiguration: key => key === 'dynsight.exclude' });
  release.resolve();
  await bounded(workspace.ready);
  await bounded(workspace.whenIdle());
  assert.equal(workspace.diagnostics.index.rebuildRequired, 'source-limit');
  assert.equal(workspace.diagnostics.index.sourceParses, 0);
});

test('metadata scope early rebuild still reports the stored version', async t => {
  const storage = await mkdtemp(path.join(os.tmpdir(), 'dynsight-early-scope-'));
  t.after(() => rm(storage, { recursive: true, force: true }));
  const files = [uri('a.c')], options = { storage, metadataBytes: 2200 };
  const first = fixture(t, files, options).workspace;
  await first.ready;
  await first.dispose();
  const saved = JSON.parse(await readFile(path.join(storage, 'analysis-cache', 'manifest.json'), 'utf8'));
  files.push(uri('b.c'), uri('c.c'));
  const next = fixture(t, files, options).workspace;
  await bounded(next.reindex());
  assert.equal(next.diagnostics.index.cache.savedVersion, saved.analysisVersion);
  assert.equal(next.diagnostics.index.rebuildRequired, 'source-limit');
});

test('watcher events respect the file limit while existing files can update and deletion frees capacity', async t => {
  const files = Array.from({ length: 5 }, (_, n) => uri(`f${n}.h`));
  const { workspace, adapter, created, changed, deleted } = fixture(t, files, { metadataBytes: 4300 });
  await workspace.ready;
  assert.equal(workspace.index.files.size, 4);
  assert.equal(workspace.diagnostics.index.rebuilds[0].files.discoveryComplete, false,
    'a file-limit stop must not claim complete discovery');
  assert.equal(workspace.diagnostics.index.detailedCurrent, true);
  assert.equal(workspace.diagnostics.index.callbackAnalysis.limited, false);
  assert.equal(workspace.diagnostics.index.fileLimitReached, true, 'source scope limits must remain distinguishable from callback limits');
  const extra = uri('extra.h');
  created.fire(extra); changed.fire(files[4]); await bounded(workspace.whenIdle());
  assert.equal(workspace.index.files.size, 4);
  assert.equal(workspace.index.files.has(extra.toString()), false);
  assert.match(workspace.status, /metadata limit/);
  // Finish a current edit while the last watcher event is still debounced.
  const timer = setTimeout(() => {}, 10000);
  workspace.timers.set(extra.toString(), timer);
  adapter.fs.readFile = async () => Buffer.from(latest);
  await workspace.enqueue(files[0]);
  clearTimeout(timer); workspace.timers.delete(extra.toString());
  await workspace.enqueue(extra);
  const task = workspace.index.symbols().find(symbol => symbol.name === 'task');
  assert.ok(workspace.index.relations(task.id, 'callees').some(group => group.name === 'new_target'), 'a rejected final event must still finish the pending callback analysis');
  adapter.fs.readFile = async () => Buffer.from('void updated(void){}');
  changed.fire(files[0]); await bounded(workspace.whenIdle());
  assert.ok(workspace.index.symbols().some(symbol => symbol.name === 'updated'));
  deleted.fire(files[0]); created.fire(extra); await bounded(workspace.whenIdle());
  assert.equal(workspace.index.files.size, 4);
  assert.equal(workspace.index.files.has(extra.toString()), true);
  adapter.findFiles = async () => [];
  await workspace.reindex();
  created.fire(uri('after-rebuild.c')); await bounded(workspace.whenIdle());
  assert.equal(workspace.index.files.size, 1);
  assert.match(workspace.status, /Relations pending/);
  assert.equal(workspace.diagnostics.index.fileLimitReached, false, 'a successful smaller rebuild clears the scope limit');
});

test('in-flight new files reserve capacity and a failed read frees its slot', async t => {
  const files = Array.from({ length: 3 }, (_, n) => uri(`f${n}.h`));
  const { workspace, adapter } = fixture(t, files, { metadataBytes: 4300 });
  await workspace.ready;
  const read = deferred(), reads = [];
  adapter.fs.readFile = file => { reads.push(file.toString()); return read.promise; };
  const first = uri('first.h'), second = uri('second.h');
  const one = workspace.enqueue(first), two = workspace.enqueue(second);
  // A buffered update supersedes the pending read but keeps that file's slot.
  adapter.textDocuments = [{ uri: first, isClosed: false, getText: () => latest }];
  await workspace.enqueue(first);
  await workspace.enqueue(second);
  assert.equal(reads.length, 1, 'pending IO counts toward the file limit');
  read.reject(new Error('Stale read failed')); await Promise.all([one, two]);
  await workspace.enqueue(second);
  assert.equal(reads.length, 1, 'a superseded failure cannot free a newer file slot');
  workspace.remove(first);
  const failed = workspace.enqueue(second);
  await failed;
  assert.equal(workspace.index.files.size, 3, 'a current failed read frees its slot');
  adapter.fs.readFile = async () => Buffer.from('void recovered(void){}');
  await workspace.enqueue(second); await bounded(workspace.whenIdle());
  assert.equal(workspace.index.files.size, 4);
  assert.ok(workspace.index.symbols().some(symbol => symbol.name === 'recovered'));
});

test('unchanged closes and watcher notifications reuse completed call analysis', async t => {
  const { workspace, adapter, closed, changed } = fixture(t);
  await workspace.ready;
  const file = uri('unchanged.c');
  adapter.fs.readFile = async () => Buffer.from(latest);
  await workspace.enqueue(file); await bounded(workspace.whenIdle());
  const revision = workspace.revision, indexed = workspace.index.files.get(file.toString());
  const invalidations = [];
  workspace.sourceChanged.event(kind => invalidations.push(kind));
  const messages = [], request = workspace.request;
  workspace.request = function (message) { messages.push(message); return request.call(this, message); };
  for (let i = 0; i < 3; i++) {
    closed.fire({ uri: file, isClosed: true });
    await bounded(workspace.whenIdle());
  }
  changed.fire(file);
  assert.equal(workspace.copilotSnapshotReady, false, 'a new analysis waits for disk verification');
  assert.equal(workspace.copilotSnapshotCurrent, true, 'an existing analysis survives the pending check');
  await bounded(workspace.whenIdle());
  workspace.setForeground(false);
  closed.fire({uri: file, isClosed: true});
  workspace.setForeground(true); await bounded(workspace.whenIdle());
  assert.equal(messages.length, 0, 'unchanged source must not parse or derive again');
  assert.equal(workspace.revision, revision);
  assert.equal(workspace.index.files.get(file.toString()), indexed, 'retain derived callback results');
  assert.equal(workspace.status, 'Index ready');
  assert.deepEqual(invalidations, [], 'unchanged disk notifications should retain AI results and MAP evidence');
  adapter.fs.readFile = async () => Buffer.from('int replacement;');
  changed.fire(file); await bounded(workspace.whenIdle());
  assert.deepEqual(invalidations, ['file-change']);
  assert.equal(workspace.sourceFiles.get(file.toString()).text, 'int replacement;');
});

test('edits, discarded unsaved edits and external disk changes update callers', async t => {
  const { workspace, adapter, closed, edited, changed } = fixture(t);
  await workspace.ready;
  const file = uri('discard.c');
  const original = 'void disk_target(void){}void task(void){disk_target();}';
  let disk = original;
  adapter.fs.readFile = async () => Buffer.from(disk);
  await workspace.enqueue(file); await bounded(workspace.whenIdle());
  const document = { uri: file, isClosed: false, getText: () => latest };
  adapter.textDocuments = [document];
  edited.fire({ document, contentChanges: [{}] }); await bounded(workspace.whenIdle());
  await workspace.resumeAnalysis(); await bounded(workspace.whenIdle());
  const callees = () => workspace.index.relations(workspace.index.symbols().find(s => s.name === 'task').id, 'callees').map(g => g.name);
  assert.ok(callees().includes('new_target'));
  document.isClosed = true; adapter.textDocuments = [];
  closed.fire(document); await bounded(workspace.whenIdle());
  assert.ok(callees().includes('disk_target'));
  assert.equal(callees().includes('new_target'), false);
  disk = original.replaceAll('disk_target', 'external_target');
  changed.fire(file); await bounded(workspace.whenIdle());
  assert.ok(callees().includes('external_target'));
  assert.match(workspace.status, /Relations pending/);
});

test('returning to indexed text while a changed Worker response is pending restores raw input', async t => {
  const { workspace, adapter } = fixture(t);
  await workspace.ready;
  const file = uri('pending-revert.c');
  const original = 'void disk_target(void){}void task(void){disk_target();}';
  adapter.fs.readFile = async () => Buffer.from(original);
  await workspace.enqueue(file); await bounded(workspace.whenIdle());
  const request = workspace.request, parsed = deferred(), release = deferred();
  let delayed = false;
  workspace.request = function (message) {
    const result = request.call(this, message);
    if (message.uri && !delayed) {
      delayed = true;
      return { ...result, promise: result.promise.then(async value => { parsed.resolve(); await release.promise; return value; }) };
    }
    return result;
  };
  adapter.textDocuments = [{ uri: file, isClosed: false, getText: () => latest }];
  const old = workspace.enqueue(file); await bounded(parsed.promise);
  adapter.textDocuments = [];
  await workspace.enqueue(file);
  release.resolve(); await old; await bounded(workspace.whenIdle());
  // The host can look correct while the Worker still holds the superseded text.
  // An unrelated update must also derive successfully with the restored input.
  adapter.fs.readFile = async () => Buffer.from('void unrelated(void){}');
  await workspace.enqueue(uri('unrelated.c')); await bounded(workspace.whenIdle());
  assert.equal(workspace.index.files.get(file.toString()).text, original);
  assert.equal(workspace.status, 'Index ready');
  const task = workspace.index.symbols().find(s => s.name === 'task');
  assert.ok(workspace.index.relations(task.id, 'callees').some(g => g.name === 'disk_target'));
  assert.equal(workspace.failures.size, 0);
});

test('configuration reconciles files without a full rebuild and manual rebuild history stays bounded', async t => {
  const { workspace, configuration, folders } = fixture(t);
  await workspace.ready;
  assert.ok(workspace.diagnostics.index, 'rebuild diagnostics must be available without Worker errors');
  let data = workspace.diagnostics.index;
  assert.equal(data.rebuildCount, 1);
  assert.equal(data.rebuilds[0].reason, 'startup');
  assert.equal(data.rebuilds[0].outcome, 'completed');
  configuration.fire({ affectsConfiguration: key => key === 'dynsight.include' });
  await bounded(workspace.whenIdle());
  data = workspace.diagnostics.index;
  assert.equal(data.rebuildCount, 1);
  folders.fire({}); await bounded(workspace.whenIdle());
  assert.equal(workspace.diagnostics.index.rebuildCount, 1);
  await workspace.reindex('toolbar');
  assert.equal(workspace.diagnostics.index.rebuilds.at(-1).reason, 'toolbar');
  for (let i = 0; i < 4; i++) await workspace.reindex();
  data = workspace.diagnostics.index;
  assert.equal(data.rebuildCount, 6);
  assert.equal(data.rebuilds.length, 5);
  assert.equal(data.rebuilds.at(-1).reason, 'command');
  assert.equal(data.sessionStartedAt, workspace.diagnostics.index.sessionStartedAt);
});

test('damaged manifest waits for explicit Rebuild and does not silently analyze', async t => {
  const storage = await mkdtemp(path.join(os.tmpdir(), 'dynsight-damaged-cache-'));
  t.after(() => rm(storage, { recursive: true, force: true }));
  const files = [uri('cached.c')], sources = new Map([[files[0].toString(), latest]]);
  const first = fixture(t, files, { storage, sources }).workspace;
  await first.ready; await bounded(first.whenIdle()); first.dispose();
  await writeFile(path.join(storage, 'analysis-cache', 'manifest.json'), 'damaged');
  await rm(path.join(storage, 'analysis-cache', 'manifest.backup.json'));
  const { workspace, changed } = fixture(t, files, { storage, sources });
  await workspace.ready;
  assert.equal(workspace.diagnostics.index.cache.state, 'invalid');
  assert.match(workspace.status, /damaged/);
  assert.match(workspace.status, /Rebuild Index/);
  changed.fire(files[0]); await bounded(workspace.whenIdle());
  assert.equal(workspace.diagnostics.index.sourceParses, 0);
  await workspace.reindex(); await bounded(workspace.whenIdle());
  assert.equal(workspace.status, 'Index ready');
  assert.equal(workspace.index.files.size, 1);
});

test('extension version changes reuse compatible disk analysis and the AI settings key', async t => {
  const storage = await mkdtemp(path.join(os.tmpdir(), 'dynsight-compatible-update-'));
  t.after(() => rm(storage, { recursive: true, force: true }));
  const files = [uri('cached.c')], sources = new Map([[files[0].toString(), latest]]);
  const first = fixture(t, files, { storage, sources }).workspace;
  await first.ready; await bounded(first.whenIdle());
  const key = first.analysisKey; first.dispose();
  // Use the real built Worker with an independent package manifest to simulate
  // an installed extension update, without changing the checkout's version.
  const extensionPath = path.join(storage, 'updated-extension');
  const { mkdir, symlink } = await import('node:fs/promises');
  await mkdir(extensionPath);
  await symlink(path.join(process.cwd(), 'dist'), path.join(extensionPath, 'dist'), process.platform === 'win32' ? 'junction' : 'dir');
  await writeFile(path.join(extensionPath, 'package.json'), JSON.stringify({ version: '999.0.0' }));
  const next = fixture(t, files, { storage, sources, extensionPath }).workspace;
  await next.ready; await bounded(next.whenIdle());
  assert.equal(next.analysisKey, key);
  assert.equal(next.diagnostics.index.cache.state, 'restored');
  assert.equal(next.diagnostics.index.sourceParses, 0);
  assert.equal(next.diagnostics.index.relationPasses, 0);
  assert.equal(next.diagnostics.index.rebuildCount, 0);
  assert.equal(next.index.files.size, 1);
});

for (const reason of ['analysis-version', 'workspace-settings', 'legacy-format']) test(`startup distinguishes ${reason} from damaged data and rebuild recovers`, async t => {
  const storage = await mkdtemp(path.join(os.tmpdir(), 'dynsight-incompatible-cache-'));
  t.after(() => rm(storage, { recursive: true, force: true }));
  const files = [uri('cached.c')], sources = new Map([[files[0].toString(), latest]]);
  const first = fixture(t, files, { storage, sources }).workspace;
  await first.ready; await bounded(first.whenIdle()); first.dispose();
  const filename = path.join(storage, 'analysis-cache', 'manifest.json');
  const manifest = JSON.parse(await readFile(filename, 'utf8'));
  if (reason === 'analysis-version') manifest.analysisVersion++;
  if (reason === 'workspace-settings') manifest.key = 'other-settings';
  if (reason === 'legacy-format') { manifest.schema = 1; delete manifest.analysisVersion; }
  await writeFile(filename, JSON.stringify(manifest));
  const next = fixture(t, files, { storage, sources }).workspace;
  await next.ready;
  assert.equal(next.diagnostics.index.cache.state, 'incompatible');
  assert.equal(next.diagnostics.index.cache.reason, reason);
  assert.doesNotMatch(next.status, /damaged/);
  assert.match(next.status, /Rebuild Index/);
  assert.match(next.status, reason === 'analysis-version' ? /analysis version changed/ : reason === 'workspace-settings' ? /settings changed/ : /cache format/);
  assert.equal(next.diagnostics.index.sourceParses, 0);
  assert.equal(next.copilotWaitReason, 'cache-rebuild-required');
  await next.reindex(); await bounded(next.whenIdle());
  assert.equal(next.status, 'Index ready');
  assert.equal(next.diagnostics.index.cache.reason, undefined);
  next.dispose();
  const reopened = fixture(t, files, { storage, sources }).workspace;
  await reopened.ready; await bounded(reopened.whenIdle());
  assert.equal(reopened.diagnostics.index.cache.state, 'restored');
  assert.equal(reopened.diagnostics.index.sourceParses, 0);
});

test('dirty editor overlays cannot replace the persisted saved generation', async t => {
  const storage = await mkdtemp(path.join(os.tmpdir(), 'dynsight-dirty-cache-'));
  t.after(() => rm(storage, { recursive: true, force: true }));
  const file = uri('cached.c'), sources = new Map([[file.toString(), latest]]);
  const first = fixture(t, [file], { storage, sources });
  await first.workspace.ready; await bounded(first.workspace.whenIdle());
  const document = { uri: file, isClosed: false, isDirty: true, getText: () => latest.replaceAll('new_target', 'unsaved_target') };
  first.adapter.textDocuments = [document]; first.edited.fire({ document, contentChanges: [{}] });
  await bounded(first.workspace.whenIdle()); first.workspace.dispose();
  const second = fixture(t, [file], { storage, sources }).workspace;
  await second.ready; await bounded(second.whenIdle());
  assert.equal(second.diagnostics.index.sourceParses, 0);
  assert.ok(second.index.symbols().some(s => s.name === 'new_target'));
  assert.equal(second.index.symbols().some(s => s.name === 'unsaved_target'), false);
});

test('unchanged document events do not increase counters and a clean document change refreshes once', async t => {
  const clock = idleClock(), { workspace, adapter, closed, edited } = fixture(t, [], { clock });
  await workspace.ready;
  const file = uri('navigation.c');
  let source = 'void original(void){}';
  adapter.fs.readFile = async () => Buffer.from(source);
  await workspace.enqueue(file); await bounded(workspace.whenIdle());
  assert.ok(workspace.diagnostics.index, 'index activity counters must be available');
  const initial = workspace.diagnostics.index;
  closed.fire({ uri: file }); await bounded(workspace.whenIdle());
  const unchanged = workspace.diagnostics.index;
  assert.equal(unchanged.sourceParses, initial.sourceParses);
  assert.equal(unchanged.relationPasses, initial.relationPasses);
  assert.equal(unchanged.rebuildCount, initial.rebuildCount);
  assert.equal(unchanged.lastSourceEvent.kind, 'editor-close');
  source = 'void changed(void){}';
  edited.fire({ document: { uri: file }, contentChanges: [{}] }); await bounded(workspace.whenIdle());
  const changed = workspace.diagnostics.index;
  assert.equal(changed.sourceParses, initial.sourceParses + 1);
  assert.equal(changed.relationPasses, initial.relationPasses);
  assert.equal(changed.lastSourceEvent.kind, 'editor-change');
  clock.advance(5_000); await bounded(workspace.whenIdle());
  assert.equal(workspace.diagnostics.index.relationPasses, initial.relationPasses + 1);
});

test('overlapping rebuilds keep a completed latest record and mark obsolete runs superseded', async t => {
  const { workspace, adapter } = fixture(t);
  await workspace.ready;
  const pending = deferred(), entered = deferred(); let first = true;
  adapter.findFiles = () => first ? (first = false, entered.resolve(), pending.promise) : Promise.resolve([]);
  const previous = workspace.reindex('toolbar');
  assert.equal(workspace.diagnostics.index.rebuilds.at(-1).outcome, 'running');
  await bounded(entered.promise);
  await bounded(workspace.reindex('configuration', ['exclude']));
  pending.resolve([]); await previous;
  assert.equal(workspace.diagnostics.index.rebuilds.at(-2).outcome, 'superseded');
  assert.equal(workspace.diagnostics.index.rebuilds.at(-1).outcome, 'completed');
});

test('failed source discovery appears as a failed rebuild', async t => {
  const { workspace, adapter } = fixture(t);
  await workspace.ready;
  adapter.findFiles = async () => { throw new Error('offline filesystem'); };
  await workspace.reindex();
  assert.equal(workspace.diagnostics.index.rebuilds.at(-1).outcome, 'failed');
});

test('unexpected rebuild setup errors are recorded as failures', async t => {
  const { workspace } = fixture(t);
  await workspace.ready;
  const original = workspace.worker.postMessage;
  workspace.worker.postMessage = () => { throw new Error('worker unavailable'); };
  try { await assert.rejects(workspace.reindex(), /worker unavailable/); }
  finally { workspace.worker.postMessage = original; }
  assert.equal(workspace.diagnostics.index.rebuilds.at(-1).outcome, 'failed');
});

for (const failure of ['missing', 'oversized']) test('failed source reads cannot report a complete index: ' + failure, async t => {
  const { workspace, adapter, changed } = fixture(t);
  await workspace.ready;
  const files = ['good.c', 'unreadable.h', failure + '.h'].map(uri);
  adapter.findFiles = async () => files;
  adapter.fs.readFile = async file => {
    if (file.toString() === files[1].toString()) throw new Error('EACCES: read denied');
    if (file.toString() === files[2].toString()) {
      if (failure === 'oversized') return Buffer.alloc(8_000_001, 32);
      throw new Error('ENOENT: file missing');
    }
    return Buffer.from('void target(void){}');
  };
  await workspace.reindex();
  assert.equal(workspace.index.files.size, 1);
  assert.match(workspace.status, /Partial index: 2 file.*failed/);
  assert.equal(workspace.diagnostics.index.rebuilds.at(-1).outcome, 'partial');
  assert.equal(workspace.basicReady, false);
  assert.equal(workspace.diagnostics.index.failedSources, 2);
  assert.equal(workspace.diagnostics.index.basicWaitReason, 'source-failed');
  assert.equal(workspace.copilotWaitReason, 'source-failed');
  adapter.fs.readFile = async () => Buffer.from('');
  changed.fire(files[1]); changed.fire(files[2]);
  await bounded(workspace.whenIdle());
  assert.equal(workspace.index.files.size, 3);
  assert.match(workspace.status, /Relations pending/, 'recovered files clear the failure but wait for relation updates');
  assert.equal(workspace.diagnostics.index.failedSources, 0, 'live failures clear independently of old rebuild snapshots');
  assert.equal(workspace.copilotWaitReason, 'analysis-deferred');
  await workspace.resumeAnalysis(); await bounded(workspace.whenIdle());
  assert.equal(workspace.status, 'Index ready');
  assert.equal(workspace.diagnostics.index.basicWaitReason, undefined);
  assert.equal(workspace.copilotWaitReason, undefined);
});

test('rebuild file counts distinguish search results, filtering and failed analysis', async t => {
  const { workspace, adapter } = fixture(t);
  await workspace.ready;
  const files = ['good.c', 'bad.h', 'node_modules/ignored.h', 'readme.txt'].map(uri);
  adapter.findFiles = async () => [...files, files[0]];
  adapter.fs.readFile = async file => {
    if (file.toString() === files[1].toString()) throw new Error('EACCES');
    return Buffer.from('');
  };
  await workspace.reindex();
  const first = workspace.diagnostics.index.rebuilds.at(-1);
  assert.deepEqual(JSON.parse(JSON.stringify(first.files)), {
    searchResults: 5, selected: 2, discoveryComplete: true, indexed: 1, failed: 1, missing: 0
  });
  adapter.findFiles = async () => [files[0]];
  await workspace.reindex();
  const second = workspace.diagnostics.index.rebuilds.at(-1);
  assert.equal(second.files.searchResults, 1);
  assert.equal(second.files.selected, 1);
  assert.equal(second.files.indexed, 1);
  assert.equal(first.files.failed, 1, 'old rebuild counts must remain a snapshot');
  second.files.indexed = 99;
  assert.equal(workspace.diagnostics.index.rebuilds.at(-1).files.indexed, 1, 'diagnostic readers cannot mutate the record');
});

test('unfinished discovery and superseded rebuilds do not claim analyzed file counts', async t => {
  const { workspace, adapter } = fixture(t);
  await workspace.ready;
  adapter.findFiles = async () => { throw new Error('search unavailable'); };
  await workspace.reindex();
  assert.equal(workspace.diagnostics.index.rebuilds.at(-1).files.discoveryComplete, false);
  const search = deferred(), entered = deferred(); let first = true;
  adapter.findFiles = async () => first ? (first = false, entered.resolve(), search.promise) : [uri('current.c')];
  const old = workspace.reindex();
  await bounded(entered.promise);
  await bounded(workspace.reindex('configuration', ['include']));
  search.resolve([uri('obsolete.c')]); await old;
  const records = workspace.diagnostics.index.rebuilds;
  assert.equal(records.at(-2).outcome, 'superseded');
  assert.equal(records.at(-2).files.indexed, undefined);
  assert.equal(records.at(-1).files.indexed, 1);
});

test('callback setting changes refresh flow facts and discard in-flight results from the old mode', async t => {
  const { workspace, adapter, configuration } = fixture(t);
  await workspace.ready;
  const file = uri('callbacks.c');
  adapter.fs.readFile = async () => Buffer.from(latest);
  await workspace.enqueue(file); await workspace.derive();
  const parses = workspace.diagnostics.index.sourceParses;
  const task = workspace.index.symbols().find(s => s.name === 'task');
  const targetKind = () => workspace.index.relations(task.id, 'callees').find(g => g.name === 'new_target')?.callKind;
  assert.equal(targetKind(), 'inferred');
  let enabled = false;
  adapter.getConfiguration = () => ({ get: (key, fallback) => key === 'analyzeCallbacks' ? enabled : fallback,inspect:key=>({workspaceValue:key==='analyzeCallbacks'?enabled:undefined}) });
  const event = { affectsConfiguration: key => key === 'dynsight.analyzeCallbacks' };
  configuration.fire(event); await bounded(workspace.whenIdle());
  assert.equal(targetKind(), 'registered', 'simple assignments remain available with full analysis disabled');
  assert.ok(workspace.diagnostics.index.sourceParses > parses);
  const request = workspace.request, held = deferred(), entered = deferred();
  workspace.request = function (message) {
    const result = request.call(this, message);
    if (message.type === 'derive' && message.analyzeCallbacks === true) {
      entered.resolve(); return { ...result, promise: result.promise.then(async value => { await held.promise; return value; }) };
    }
    return result;
  };
  enabled = true; configuration.fire(event); await bounded(entered.promise);
  enabled = false; configuration.fire(event); held.resolve();
  await bounded(workspace.whenIdle());
  assert.equal(targetKind(), 'registered', 'an obsolete enabled result must never replace disabled relationships');
  workspace.request = request;
  enabled = true; configuration.fire(event); await bounded(workspace.whenIdle());
  assert.equal(targetKind(), 'inferred');
  assert.ok(workspace.diagnostics.index.sourceParses > parses);
});

test('Worker transfers located callback diagnostics and clears them when callback analysis is disabled', async t => {
  const {workspace,adapter,configuration}=fixture(t);
  await workspace.ready;
  const file=uri('limits.c');
  adapter.fs.readFile=async()=>Buffer.from('typedef void(*CB)(void);void target(void){}CB data[1100];void update(void){'+
    Array.from({length:1030},(_,n)=>`data[${n}]=target;`).join('')+'}void run(void){CB cb=target;cb();}');
  await workspace.enqueue(file);await workspace.derive();
  const analysis=workspace.index.files.get(file.toString());
  assert.equal(analysis.callbackDiagnostics.find(d=>d.kind==='mutation').symbol,'update');
  assert.equal(analysis.programs,undefined,'flow programs remain Worker-only');
  assert.match(workspace.status,/Partial index: analysis limits/);
  adapter.getConfiguration=()=>({get:(key,fallback)=>key==='analyzeCallbacks'?false:fallback,inspect:key=>({workspaceValue:key==='analyzeCallbacks'?false:undefined})});
  configuration.fire({affectsConfiguration:key=>key==='dynsight.analyzeCallbacks'});
  await bounded(workspace.whenIdle());
  assert.equal(workspace.index.files.get(file.toString()).callbackDiagnostics,undefined);
  assert.equal(workspace.status,'Index ready');
});

test('standard integer fields, byte writes and memcpy do not make the Worker index partial', async t => {
  const {workspace,adapter}=fixture(t);
  await workspace.ready;
  const file=uri('codec.c');
  const fields=Array.from({length:270},(_,n)=>`uint32_t status${n};`).join('');
  const writes=Array.from({length:270},(_,n)=>`data.status${n}=0;dst[${n}]=0;`).join('');
  adapter.fs.readFile=async()=>Buffer.from(`typedef unsigned int uint32_t;typedef void(*CB)(void);void target(void){}
    struct Data{${fields}};static struct Data data;struct Ops{CB cb;};static struct Ops source={target},destination;
    void *memcpy(void*,const void*,unsigned long);static unsigned char bytes[270];
    void pack(unsigned char*dst){${writes}memcpy(&destination,&source,sizeof(source));}
    void run(void){pack(bytes);source.cb();}`);
  await workspace.enqueue(file);await workspace.derive();
  const analysis=workspace.index.files.get(file.toString());
  assert.equal(analysis.callbackDiagnostics,undefined);
  assert.equal(workspace.status,'Index ready');
  const run=workspace.index.symbols().find(symbol=>symbol.name==='run'&&symbol.kind==='function');
  const target=workspace.index.relations(run.id,'callees').find(group=>group.name==='target'&&group.callKind==='inferred');
  assert.ok(target?.sites.every(site=>!site.inference.incomplete));
});

test('offset packing, corrected callback addresses and GNU declarations survive the Worker boundary', async t => {
  const {workspace,adapter}=fixture(t);
  await workspace.ready;
  const file=uri('offset-codec.c');
  const writes=Array.from({length:400},(_,n)=>`regs[${n}]=${n};`).join('');
  const source=`typedef void(*CB)(void);void first(void){}void second(void){}static CB table[3]={first,first,first};
    struct Config{unsigned value;};static struct Config config __attribute__((section(".os_data_nc")));
    static unsigned short buffer[2048];static void pack(unsigned short*regs){${writes}}
    static void set(CB*p){p[1]=second;}
    void run(unsigned offset){pack(&buffer[offset]);pack(&buffer[0]);set(&table[1]);table[2]();}`;
  adapter.fs.readFile=async()=>Buffer.from(source);
  await workspace.enqueue(file);await workspace.derive();
  const analysis=workspace.index.files.get(file.toString());
  assert.deepEqual(analysis.issues,[]);
  assert.equal(analysis.callbackDiagnostics,undefined);
  assert.equal(workspace.status,'Index ready');
  assert.equal(analysis.text,source);
  const run=workspace.index.symbols().find(symbol=>symbol.name==='run'&&symbol.kind==='function');
  const inferred=workspace.index.relations(run.id,'callees').filter(group=>group.callKind==='inferred');
  assert.deepEqual(Array.from(inferred,group=>group.name),['second']);
  assert.ok(inferred.every(group=>group.sites.every(site=>!site.inference.incomplete)));
});

test('a superseded rebuild waiting on save cannot erase a newer reconciliation', async t => {
  const firstFile=uri('first.c'), nextFile=uri('next.c');
  const {workspace,adapter,configuration}=fixture(t,[firstFile]);
  await workspace.ready;
  const saving=deferred(); workspace.saving=saving.promise;
  const stale=workspace.reindex();
  adapter.findFiles=async()=>[nextFile];
  configuration.fire({affectsConfiguration:key=>key==='dynsight.include'});
  const current=workspace.reconciling;
  for(let i=0;i<100 && !workspace.index.files.has(nextFile.toString());i++) await new Promise(r=>setTimeout(r,2));
  assert.equal(workspace.index.files.has(nextFile.toString()),true,'new reconciliation reached source acceptance');
  workspace.saving=undefined; saving.resolve();
  await stale; await current; await bounded(workspace.whenIdle());
  assert.equal(workspace.index.files.has(nextFile.toString()),true,'superseded rebuild must not clear newer source');
});

for (const failure of ['unreadable', 'oversized']) test('scope reconciliation removes failures belonging to newly excluded files: ' + failure,async t=>{
 const bad=uri('bad.c'),good=uri('good.c');
 const {workspace,adapter,configuration}=fixture(t,[bad,good]);
 adapter.fs.readFile=async file=>{
  if(file.toString()===bad.toString()) {
    if (failure === 'oversized') return Buffer.alloc(8_000_001, 32);
    throw new Error('EACCES: read denied');
  }
  return Buffer.from('void good(void){}');
 };
 await workspace.ready;
 assert.equal(workspace.failures.has(bad.toString()),true);
 adapter.getConfiguration=()=>({get:(key,fallback)=>key==='include'?['good.c']:fallback});
 adapter.findFiles=async()=>[good];
 configuration.fire({affectsConfiguration:key=>key==='dynsight.include'});
 await bounded(workspace.whenIdle());
 assert.equal(workspace.failures.has(bad.toString()),false);
 assert.equal(workspace.status,'Index ready');
});

test('a delete during disk-cache validation must not enqueue the now absent source as a failure',async t=>{
 const storage=await mkdtemp(path.join(os.tmpdir(),'dynsight-delete-review-'));
 t.after(()=>rm(storage,{recursive:true,force:true}));
 const file=uri('deleted.c'),sources=new Map([[file.toString(),'void target(void){}']]);
 const initial=fixture(t,[file],{storage,sources}).workspace;
 await initial.ready;await bounded(initial.whenIdle());initial.dispose();
 const {workspace,adapter,deleted}=fixture(t,[file],{storage,sources});
 const read=deferred(),entered=deferred();let reads=0;
 adapter.fs.readFile=()=>{ if(reads++===0){entered.resolve();return read.promise;} throw new Error('ENOENT'); };
 await bounded(entered.promise);
 adapter.findFiles=async()=>[];deleted.fire(file);read.resolve(Buffer.from(sources.get(file.toString())));
 await workspace.ready;await bounded(workspace.whenIdle());
 assert.equal(workspace.index.files.size,0);
 assert.equal(workspace.failures.size,0,'deleted file must not become a read failure');
 assert.match(workspace.status,/Relations pending/);
});

test('failed scope discovery cannot later report excluded old source as a ready current index',async t=>{
 const first=uri('old.c'),next=uri('new.c');
 const sources=new Map([[first.toString(),'void old_function(void){}'],[next.toString(),'void new_function(void){}']]);
 const {workspace,adapter,configuration,changed}=fixture(t,[first,next],{sources});
 await workspace.ready;
 adapter.getConfiguration=()=>({get:(key,fallback)=>key==='include'?['new.c']:fallback});
 adapter.findFiles=async()=>{throw new Error('discovery unavailable');};
 configuration.fire({affectsConfiguration:key=>key==='dynsight.include'});
 await workspace.reconciling;
 assert.match(workspace.status,/Index error/);
 sources.set(next.toString(),'void changed_function(void){}');changed.fire(next);await bounded(workspace.whenIdle());
 assert.equal(workspace.index.files.has(first.toString()),false,
  'excluded source must not silently remain in a current index after failed scope change');
});

test('disabling Macro retains basic navigation without propagation programs', async t => {
  const file=uri('basic-policy.c');
  const {workspace}=fixture(t,[file],{macro:false,sources:new Map([[file.toString(),latest]])});
  await workspace.ready;await bounded(workspace.whenIdle());
  assert.equal(workspace.copilotSnapshotReady,true);
  assert.equal(workspace.diagnostics.worker.counts.programs,0);
  const target=workspace.index.symbols().find(symbol=>symbol.name==='new_target');
  assert.ok(workspace.index.relations(target.id,'callers').some(group=>group.name==='task'));
});

test('registered targets and literal arguments are published before detailed macro work and survive Stop',async t=>{
  const file=uri('basic-first.c'),source='typedef void(*CB)(void);void target(void){}void take(CB);CB cb=target;void run(void){take(target);cb();}';
  const {workspace}=fixture(t,[file],{macro:true,sources:new Map([[file.toString(),source]])});
  let before,collectingReady,transfer;
  workspace.worker.on('message',message=>{if(message.type==='basic-file')transfer=message.file;});
  const subscription=workspace.diagnosticsChanged.event(()=>{
    if(collectingReady===undefined&&workspace.diagnostics.index.callbackAnalysis.progress?.stage==='registrations')collectingReady=workspace.basicReady;
    if(before||workspace.diagnostics.worker?.phase!=='macros')return;
    const current=workspace.index.files.get(file.toString());
    before={registrations:current?.callbackRegistrations?.length??0,arguments:current?.functionArguments?.length??0};workspace.stopAnalysis();
  });t.after(()=>subscription.dispose());
  await workspace.ready;await bounded(workspace.whenIdle());
  assert.ok(before,'observe the detailed phase before its final result');
  assert.equal(collectingReady,false,'AI readiness waits for the first basic-fact publication');
  assert.equal(workspace.basicReady,true,'published basic facts remain ready after stopping detail');
  assert.ok(before.registrations>0,'basic registration facts must already be available');
  assert.ok(before.arguments>0,'literal function arguments must already be available');
  assert.ok(transfer&&!('text' in transfer)&&!('symbols' in transfer)&&!('programs' in transfer),'basic publication transfers only additional facts');
  assert.ok(transfer.references.every(ref=>ref.callKind==='registered'));
  assert.equal(workspace.index.files.get(file.toString()).text,source,'the host reuses its source and symbol snapshot');
  assert.ok(workspace.index.files.get(file.toString()).callbackRegistrations?.length>0,'Stop keeps published basic registrations');
  assert.ok(workspace.index.callbackAt(file.toString(),source.lastIndexOf('cb();')+1)?.targets.some(target=>target.name==='target'));
});

test('basic navigation replaces or removes a registration in an unedited caller before detail', async t => {
  const [consumer, setup, unrelated] = ['consumer.c', 'setup.c', 'unrelated.c'].map(uri);
  const body = 'typedef void(*CB)(void);static CB selected;void set_cb(CB cb){selected=cb;}void run(void){selected();}';
  const registration = name => 'typedef void(*CB)(void);void set_cb(CB);void a(void){}void b(void){}' +
    'CB get_a(void){return a;}CB get_b(void){return b;}void init(void){' +
    (name ? 'set_cb(' + name + ');' : '') + '}';
  const sources = new Map([[consumer.toString(), body], [setup.toString(), registration('a')],
    [unrelated.toString(), 'void keep(void){}void stable(void){void(*p)(void)=keep;p();}']]);
  const { workspace, changed } = fixture(t, [consumer, setup, unrelated], { sources, macro: true });
  const targets = () => Array.from(workspace.basicIndex.callbackAt(consumer.toString(), body.lastIndexOf('selected();'))?.targets ?? [], s => s.name);
  await bounded(workspace.ready);
  assert.deepEqual(targets(), ['a']);
  const seen = [], transfers = [], ready = deferred();
  const engine = workspace.worker, send = engine.postMessage.bind(engine);
  let waitForQuery;
  engine.prependListener('message', message => {
    if (message.type === 'basic-ready' && waitForQuery === undefined) waitForQuery = message.requestId;
  });
  engine.postMessage = message => {
    if (message.type === 'transfer-ack' && message.id === waitForQuery) {
      waitForQuery = -1;
      ready.resolve(() => send(message));
    } else send(message);
  };
  const selection = async () => {
    const key = consumer.toString();
    const result = await workspace.navigate(workspace.basicIndex, { kind: 'selection', uri: key, key, offset: body.lastIndexOf('selected();') });
    return Array.from(result.value.callback?.targets ?? [], s => s.name);
  };
  workspace.worker.on('message', message => {
    if (message.type === 'basic-ready') seen.push(targets());
    if (message.file?.uri === unrelated.toString()) transfers.push(message.type);
  });
  for (const [name, basic, detailed] of [['b', ['b'], ['b']], ['', [], []], ['get_a()', [], ['a']], ['get_b()', [], ['b']]]) {
    sources.set(setup.toString(), registration(name));
    changed.fire(setup);
    await bounded(workspace.whenIdle());
    assert.deepEqual(await bounded(selection()), [], 'old callbacks are hidden during the edit delay');
    const done = workspace.resumeAnalysis();
    if (name === 'b') {
      const release = await bounded(ready.promise);
      try { assert.deepEqual(await bounded(selection()), [name], 'selection after basic and before detail'); }
      finally { release(); }
    }
    await bounded(done);
    assert.deepEqual(seen.at(-1), basic, 'basic publication for ' + name);
    assert.deepEqual(targets(), detailed, 'detailed publication for ' + name);
  }
  assert.equal(seen.length, 4);
  assert.deepEqual(transfers, [], 'preserve unaffected detailed navigation');
});

test('basic navigation updates an unedited callback when a nested table is replaced or removed', async t => {
  const [setup, consumer] = ['setup.c','consumer.c'].map(uri);
  const types = 'typedef void (*CB)(void);struct Ops{CB done;};struct Init{const struct Ops *ops;};';
  const install = name => types + 'void install(const struct Init*);void a(void){}void b(void){}' +
    'static const struct Ops table={.done='+name+'};void init(void){struct Init p;p.ops=&table;install(&p);}';
  const body = types + 'static CB cb;void install(const struct Init *p){cb=p->ops->done;}void finish(void){cb();}';
  const sources = new Map([[setup.toString(),install('a')],[consumer.toString(),body]]);
  const {workspace,changed,deleted} = fixture(t,[setup,consumer],{sources,macro:true});
  const targets = () => Array.from(workspace.basicIndex.callbackAt(consumer.toString(),body.lastIndexOf('cb();'))?.targets ?? [],s=>s.name);
  const snapshots = [];
  workspace.worker.on('message', message => {
    if (message.type === 'basic-ready') snapshots.push(targets());
  });
  await bounded(workspace.ready);
  assert.deepEqual(targets(),['a']);
  sources.set(setup.toString(),install('b'));
  changed.fire(setup);
  await bounded(workspace.whenIdle());
  await bounded(workspace.resumeAnalysis());
  assert.deepEqual(targets(),['b']);
  sources.delete(setup.toString());
  deleted.fire(setup);
  await bounded(workspace.whenIdle());
  await bounded(workspace.resumeAnalysis());
  assert.deepEqual(targets(),[]);
  assert.deepEqual(snapshots,[['a'],['b'],[]]);
});

for (const nested of [false, true]) test('basic publication withdraws a callback inferred through an edited or deleted macro header · nested ' + nested, async t => {
  const [header, consumer, wrapper] = [nested ? 'impl.h' : 'setup.h', 'consumer.c', 'setup.h'].map(uri);
  const body = '#include "setup.h"\ntypedef void (*CB)(void);void a(void){}void b(void){}void run(void){CB cb;SET(cb);cb();}';
  const define = target => '#define ' + (nested ? 'IMPL' : 'SET') + '(dest) dest=' + target + '\n';
  const sources = new Map([[header.toString(), define('a')], [consumer.toString(), body]]);
  if (nested) sources.set(wrapper.toString(), '#include "impl.h"\n#define SET(dest) IMPL(dest)\n');
  const { workspace, changed, deleted } = fixture(t, nested ? [header, wrapper, consumer] : [header, consumer], { sources, macro: true });
  const targets = () => Array.from(workspace.basicIndex.callbackAt(consumer.toString(), body.lastIndexOf('cb();'))?.targets ?? [], s => s.name);
  const snapshots = [];
  workspace.worker.on('message', message => {
    if (message.type === 'basic-ready') snapshots.push(targets());
  });
  await bounded(workspace.ready);
  assert.deepEqual(targets(), ['a']);
  sources.set(header.toString(), define('b'));
  changed.fire(header);
  await bounded(workspace.whenIdle());
  await bounded(workspace.resumeAnalysis());
  assert.deepEqual(targets(), ['b']);
  sources.delete(header.toString());
  deleted.fire(header);
  await bounded(workspace.whenIdle());
  await bounded(workspace.resumeAnalysis());
  assert.deepEqual(targets(), []);
  assert.deepEqual(snapshots, [[], [], []]);
});

test('a partial cache hit refreshes a paged caller and keeps unrelated detail through basic publication', async t => {
  const storage = await mkdtemp(path.join(os.tmpdir(), 'dynsight-paged-callbacks-'));
  t.after(() => rm(storage, { recursive: true, force: true }));
  const [consumer, setup, unrelated] = ['consumer.c', 'setup.c', 'unrelated.c'].map(uri);
  const body = 'typedef void(*CB)(void);static CB selected;void set_cb(CB cb){selected=cb;}void run(void){selected();}' +
    Array.from({ length: 150 }, (_, n) => 'int padding' + n + ';').join('');
  const registration = name => 'typedef void(*CB)(void);void set_cb(CB);void a(void){}void b(void){}void init(void){set_cb(' + name + ');}';
  const sources = new Map([[consumer.toString(), body], [setup.toString(), registration('a')],
    [unrelated.toString(), 'void keep(void){}void stable(void){void(*p)(void)=keep;p();}']]);
  const open = () => fixture(t, [consumer, setup, unrelated], { storage, sources, macro: true }).workspace;
  const first = open();
  await bounded(first.ready);
  await first.dispose();
  sources.set(setup.toString(), registration('b'));
  const next = open(), transfers = [], snapshots = [];
  next.worker.on('message', message => {
    if (message.type === 'basic-ready') {
      const site = next.basicIndex.callbackAt(consumer.toString(), body.lastIndexOf('selected();'));
      snapshots.push(Array.from(site?.targets ?? [], s => s.name));
      snapshots.push(Array.from(next.basicIndex.files.get(unrelated.toString()).references)
        .filter(ref => ref.callKind === 'inferred').map(ref => ref.name));
    } else if (!snapshots.length && message.file?.uri === unrelated.toString()) transfers.push(message.type);
  });
  await bounded(next.ready);
  assert.equal(next.diagnostics.index.cache.restored, 2);
  assert.deepEqual(snapshots, [['b'], ['keep']]);
  assert.deepEqual(transfers, [], 'detail with the same target has different evidence from basic');
});

test('basic relation messages cannot replace a newer source or policy generation',async t=>{
  const file=uri('basic-generation.c'),{workspace}=fixture(t,[file],{macro:true,sources:new Map([[file.toString(),'void current(void){}']])});
  await workspace.ready;await bounded(workspace.whenIdle());
  const current=workspace.index.files.get(file.toString()),version=workspace.rawVersions.get(file.toString());
  const message={type:'basic-file',requestId:123,version,file:{...current,issues:['stale basic facts']}};
  workspace.activeAnalysis={id:123,revision:workspace.revision,epoch:workspace.epoch,key:'previous-policy'};
  workspace.worker.emit('message',message);assert.equal(workspace.index.files.get(file.toString()),current);
  workspace.activeAnalysis.key=workspace.analysisKey;message.version=version-1;
  workspace.worker.emit('message',message);assert.equal(workspace.index.files.get(file.toString()),current);
  message.version=version;workspace.activeAnalysis.revision=workspace.revision-1;
  workspace.worker.emit('message',message);assert.equal(workspace.index.files.get(file.toString()),current);
  workspace.activeAnalysis.revision=workspace.revision;
  workspace.worker.emit('error',new Error('reviewed Worker failure'));const fatal=workspace.status;
  workspace.worker.emit('message',message);assert.equal(workspace.index.files.get(file.toString()),current);assert.equal(workspace.status,fatal);
  workspace.activeAnalysis=undefined;
});
test('basic relation publication leaves a paged source unread until preview', {
  skip: !process.getBuiltinModule?.('node:sqlite')
}, async t => {
  const file = uri('paged-source-basic.c');
  const text = '/*' + 'source padding '.repeat(1024) + '*/\n#define FLAG 1\nint get_flag(void){return FLAG;}\n';
  const inflate = zlib.inflateRawSync;
  let sourceReads = 0;
  t.mock.method(zlib, 'inflateRawSync', (...args) => {
    const decoded = inflate(...args);
    if (decoded.includes('source padding source padding')) sourceReads++;
    return decoded;
  });
  const { workspace } = fixture(t, [file], { macro: false, sources: new Map([[file.toString(), text]]) });
  await workspace.ready;
  await bounded(workspace.whenIdle());
  assert.equal(workspace.status, 'Index ready');
  const indexed = workspace.index.files.get(file.toString());
  assert.ok(indexed.references.some(ref => ref.macroIds?.length));
  assert.ok(indexed.symbols.length + indexed.references.length < 128);
  assert.equal(sourceReads, 0, 'basic relation publication decoded the source before preview');
  assert.equal(indexed.text, text);
  assert.equal(sourceReads, 1);
});

test('basic macro bindings replace raw reference metadata before detail and remain after Stop',async t=>{
  const header=uri('a.h'),other=uri('b.h'),main=uri('macro-first.c');
  const sources=new Map([[header.toString(),'#define CHECK_FAULT1(x) ((x)>0)'],[other.toString(),'#define CHECK_FAULT1(x) ((x)<0)'],
    [main.toString(),'#include "a.h"\nint run(int x){'+'CHECK_FAULT1(x);'.repeat(2000)+'return x;}']]);
  const {workspace}=fixture(t,[header,other,main],{macro:true,sources});let before;
  const subscription=workspace.diagnosticsChanged.event(()=>{
    if(before||workspace.diagnostics.worker?.phase!=='macros')return;
    before=workspace.index.files.get(main.toString()).references.filter(ref=>ref.name==='CHECK_FAULT1');workspace.stopAnalysis();
  });t.after(()=>subscription.dispose());
  await workspace.ready;await bounded(workspace.whenIdle());
  assert.ok(before?.length);assert.ok(before.every(ref=>ref.macroIds?.length===1&&ref.macroIds[0].startsWith(header.toString()+'#')));
  assert.equal(new Set(before.map(ref=>ref.id)).size,before.length,'metadata updates replace existing uses instead of duplicating them');
  const after=workspace.index.files.get(main.toString()).references.filter(ref=>ref.name==='CHECK_FAULT1');
  assert.ok(after.length);assert.ok(after.every(ref=>ref.macroIds?.length===1&&ref.macroIds[0].startsWith(header.toString()+'#')));
  assert.equal(workspace.basicReady,true);
});

test('closing an unchanged editor after engine exit preserves its accepted graph', async t => {
  const file = uri('retained-after-exit.c');
  const sources = new Map([[file.toString(), 'void stable_target(void){} void call_site(void){stable_target();}']]);
  const { workspace, closed } = fixture(t, [file], { sources });
  await bounded(workspace.ready);
  await bounded(workspace.whenIdle());
  const index = workspace.index;
  const [target] = index.findFunctions('stable_target', 10);
  assert.ok(target);
  const operation = { kind: 'graph', root: { id: target.id, name: target.name, uri: file.toString() },
    mode: 'callers', depth: 1, expanded: {}, filter: 'all', sort: 'name', includeFunctionArguments: false };
  await workspace.worker.terminate();
  assert.ok(workspace.workerError);
  const before = await workspace.navigate(index, operation);
  assert.equal(before.value.graph.root.children[0].name, 'call_site');
  const eventHandled = deferred(), analyze = workspace.analyze;
  workspace.analyze = async function (...args) {
    try { return await analyze.apply(this, args); }
    finally { eventHandled.resolve(); }
  };
  closed.fire({ uri: file });
  await bounded(eventHandled.promise);
  const after = await workspace.navigate(index, operation);
  assert.equal(after.value.graph?.root.children[0]?.name, 'call_site', 'closing an unchanged editor erased the accepted graph');
});

test('failed discovery preserves navigation and the published cache through Resume until a successful empty rebuild', async t => {
  const storage = await mkdtemp(path.join(os.tmpdir(), 'dynsight-discovery-'));
  t.after(() => rm(storage, { recursive: true, force: true }));
  const file = uri('healthy.c');
  const { workspace, adapter } = fixture(t, [file], { storage, sources: new Map([[file.toString(), 'void healthy(void){}']]) });
  await workspace.ready;
  const manifest = path.join(storage, 'analysis-cache', 'manifest.json');
  const before = await readFile(manifest, 'utf8');
  adapter.findFiles = async () => { throw new Error('offline filesystem'); };
  await workspace.reindex();
  await workspace.resumeAnalysis();
  assert.equal(workspace.index.findFunctions('healthy', 1)[0]?.name, 'healthy');
  assert.match(workspace.status, /offline filesystem/);
  assert.equal(await readFile(manifest, 'utf8'), before);
  adapter.findFiles = async () => [];
  await workspace.reindex();
  assert.equal(workspace.status, 'Index ready');
  assert.equal(JSON.parse(await readFile(manifest, 'utf8')).entries.length, 0);
});

test('Rebuild replaces a missing session database and restores navigation', async t => {
  const file = uri('lookup.c');
  const { workspace } = fixture(t, [file], { sources: new Map([[file.toString(), 'void lookup(void){}']]) });
  await workspace.ready;
  const before = workspace.search.filename, directory = path.dirname(before);
  if (process.platform === 'win32') {
    // Windows locks the SQLite directory while the host and worker hold it open.
    workspace.search.filename = path.join(directory, 'missing.sqlite');
  } else {
    await nodeFs.rename(directory, directory + '-moved');
    t.after(() => rm(directory + '-moved', { recursive: true, force: true }));
  }
  assert.equal(workspace.search.usableForRebuild(), false);
  workspace.refreshDiagnostics();
  assert.equal(workspace.diagnostics.index.rebuildRequired, 'session-files');
  assert.equal(workspace.diagnostics.index.detailedCurrent, false);
  await bounded(workspace.reindex());
  assert.notEqual(workspace.search.filename, before);
  assert.equal(workspace.index.findFunctions('lookup', 1)[0]?.name, 'lookup');
  assert.equal(workspace.status, 'Index ready');
});

for (const kind of ['worker', 'search', 'navigation']) test('Resume repairs a missing session store once: ' + kind,
    { skip: process.platform === 'win32' }, async t => {
  const file = uri('lookup.c'), sources = new Map([[file.toString(), 'void lookup(void){}']]);
  const { workspace, changed } = fixture(t, [file], { sources });
  await bounded(workspace.ready);
  sources.set(file.toString(), 'void updated(void){}');
  changed.fire(file); await bounded(workspace.whenIdle());
  const directory = kind === 'search' ? path.dirname(workspace.search.filename)
    : kind === 'worker' ? workspace.worker.directory : workspace.basicIndex.pages.directory;
  await nodeFs.rename(directory, directory + '-moved');
  t.after(() => rm(directory + '-moved', { recursive: true, force: true }));
  const rebuilds = workspace.diagnostics.index.rebuildCount;
  await bounded(Promise.all([workspace.resumeAnalysis(), workspace.resumeAnalysis()]));
  assert.equal(workspace.diagnostics.index.rebuildCount, rebuilds + 1);
  assert.equal(workspace.status, 'Index ready');
  assert.equal(workspace.diagnostics.index.deferredUpdate, undefined);
  assert.equal(workspace.index.findFunctions('updated', 1)[0]?.name, 'updated');
});

test('source failure after session store loss offers a rebuild and preserves the last source', { skip: process.platform === 'win32' }, async t => {
  const file = uri('lookup.c'), sources = new Map([[file.toString(), 'void lookup(void){}']]);
  const { workspace, changed } = fixture(t, [file], { sources });
  await bounded(workspace.ready);
  const directory = path.dirname(workspace.search.filename);
  await nodeFs.rename(directory, directory + '-moved');
  t.after(() => rm(directory + '-moved', { recursive: true, force: true }));
  sources.set(file.toString(), 'void updated(void){}');
  changed.fire(file); await bounded(workspace.whenIdle());
  assert.equal(workspace.diagnostics.index.rebuildRequired, 'session-files');
  assert.match(workspace.status, /temporary.*Rebuild Index/i);
  assert.equal(workspace.sourceFiles.has(file.toString()), true);
  await bounded(workspace.resumeAnalysis());
  assert.equal(workspace.index.findFunctions('updated', 1)[0]?.name, 'updated');
  assert.equal(workspace.diagnostics.index.rebuildRequired, undefined);
  assert.equal(workspace.status, 'Index ready');
});

test('losing one navigation page cannot turn a valid source into a source read failure', async t => {
  const file = uri('paged.c'), sources = new Map([[file.toString(), '/*'+'x'.repeat(5000)+'*/ void before(void){}']]);
  const {workspace, changed} = fixture(t,[file],{sources});
  await bounded(workspace.ready);
  const previous = workspace.sourceFiles.get(file.toString());
  const pages = workspace.basicIndex.pages;
  await nodeFs.unlink(pages.sourceFor(previous).file.filename);
  sources.set(file.toString(), 'void after(void){}');
  changed.fire(file); await bounded(workspace.whenIdle());
  assert.equal(workspace.diagnostics.index.rebuildRequired, 'session-files');
  assert.equal(workspace.diagnostics.index.failedSources, 0);
  assert.equal(workspace.sourceFiles.get(file.toString()),previous);
  await bounded(workspace.resumeAnalysis());
  assert.equal(workspace.index.findFunctions('after',1)[0]?.name,'after');
  assert.equal(workspace.status,'Index ready');
});

test('Update now repairs lost pinned inputs after restore even if the worker folder still exists', async t => {
  const storage = await mkdtemp(path.join(os.tmpdir(), 'dynsight-lost-inputs-'));
  t.after(() => rm(storage, { recursive: true, force: true }));
  const files = ['callee.h','caller.c','callee.c'].map(uri);
  const sources = new Map([[files[0].toString(),'extern void run(void);'],
    [files[1].toString(),'#include "callee.h"\nvoid task(void){run();}'],[files[2].toString(),'void run(void){}']]);
  const seed = fixture(t,files,{storage,sources}).workspace;
  await bounded(seed.ready); await seed.dispose();
  const { workspace,changed } = fixture(t,files,{storage,sources});
  await bounded(workspace.ready);
  assert.equal(workspace.diagnostics.index.cache.restored,3);
  sources.set(files[1].toString(),'#include "callee.h"\nvoid changed_task(void){run();}');
  changed.fire(files[1]); await bounded(workspace.whenIdle());
  const parent = workspace.worker.directory;
  const snapshot = (await readdir(parent)).find(name=>name.startsWith('snapshot-'));
  assert.ok(snapshot);
  await nodeFs.rename(path.join(parent,snapshot),path.join(parent,'moved'));
  assert.equal(workspace.worker.scratchMissing,false);
  await bounded(workspace.resumeAnalysis());
  assert.equal(workspace.status,'Index ready');
  assert.equal(workspace.diagnostics.index.rebuildCount,1);
  assert.equal(workspace.diagnostics.index.deferredUpdate,undefined);
  assert.equal(workspace.index.findFunctions('changed_task',1)[0]?.name,'changed_task');
  assert.equal(workspace.failures.size,0);
});

test('ordinary cache write failures stay visible until a successful retry', async t => {
  const storage = await mkdtemp(path.join(os.tmpdir(), 'dynsight-write-error-'));
  t.after(() => rm(storage, { recursive: true, force: true }));
  const { workspace } = fixture(t, [uri('main.c')], { storage });
  await workspace.ready;
  const request = workspace.request.bind(workspace);
  workspace.request = message => message.type === 'cache-save'
    ? { promise: Promise.resolve({ saved: false, reason: 'ENOSPC' }) } : request(message);
  await workspace.reindex();
  assert.equal(workspace.diagnostics.index.cache.state, 'error');
  assert.match(workspace.status, /could not be saved/i);
  assert.equal(workspace.diagnostics.index.rebuilds.at(-1).outcome, 'partial');
  assert.equal(workspace.index.files.size, 1);
  workspace.request = request;
  await workspace.resumeAnalysis();
  assert.equal(workspace.diagnostics.index.cache.state, 'updated');
  assert.equal(workspace.status, 'Index ready');
});

test('Rebuild recovers after the host navigation scratch directory disappears', async t => {
  const file = uri('page.c');
  const { workspace } = fixture(t, [file], { sources: new Map([[file.toString(), 'void page(void){}']]) });
  await workspace.ready;
  const directory = workspace.basicIndex.pages.directory;
  await nodeFs.rename(directory, directory + '-moved');
  t.after(() => rm(directory + '-moved', { recursive: true, force: true }));
  await workspace.reindex();
  assert.equal(workspace.status, 'Index ready');
  assert.equal(workspace.index.findFunctions('page', 1)[0]?.name, 'page');
});

test('restart repairs a truncated primary manifest from its backup and validates changed sources', async t => {
  const storage = await mkdtemp(path.join(os.tmpdir(), 'dynsight-repair-'));
  t.after(() => rm(storage, { recursive: true, force: true }));
  const file = uri('main.c'), sources = new Map([[file.toString(), 'void old_name(void){}']]);
  const first = fixture(t, [file], { storage, sources }).workspace;
  await first.ready; await first.dispose();
  const filename = path.join(storage, 'analysis-cache', 'manifest.json');
  await writeFile(filename, '{');
  sources.set(file.toString(), 'void new_name(void){}');
  const next = fixture(t, [file], { storage, sources }).workspace;
  await next.ready;
  assert.equal(next.index.findFunctions('new_name', 1)[0]?.name, 'new_name');
  assert.equal(JSON.parse(await readFile(filename, 'utf8')).entries.length, 1);
});

test('a file created during rebuild discovery survives the subsequent worker reset and restart', async t => {
  const storage = await mkdtemp(path.join(os.tmpdir(), 'dynsight-discovery-create-'));
  t.after(() => rm(storage, { recursive: true, force: true }));
  const file = uri('incoming.c'), sources = new Map([[file.toString(), 'void incoming(void){}']]);
  const { workspace, adapter, created } = fixture(t, [], { storage, sources });
  await workspace.ready;
  const entered = deferred(), release = deferred();
  adapter.findFiles = async () => { entered.resolve(); await release.promise; return []; };
  const rebuilding = workspace.reindex();
  await bounded(entered.promise);
  created.fire(file);
  await new Promise(resolve => setTimeout(resolve, 180));
  release.resolve();
  await bounded(rebuilding);
  await bounded(workspace.whenIdle());
  await bounded(workspace.resumeAnalysis());
  assert.equal(workspace.index.findFunctions('incoming', 1)[0]?.name, 'incoming');
  const manifest = JSON.parse(await readFile(path.join(storage, 'analysis-cache', 'manifest.json'), 'utf8'));
  assert.deepEqual(manifest.entries.map(entry => entry.uri), [file.toString()]);
});

test('Rebuild starts a fresh worker if its reference directory disappears', async t => {
  const { workspace } = fixture(t);
  await workspace.ready;
  const previous = workspace.worker;
  await nodeFs.rename(previous.directory, previous.directory + '-moved');
  t.after(() => rm(previous.directory + '-moved', { recursive: true, force: true }));
  await bounded(workspace.reindex());
  assert.notEqual(workspace.worker.pid, previous.pid);
  assert.equal(workspace.status, 'Index ready');
});

test('a new source snapshot is saved even when the preceding save is still returning', async t => {
  const storage = await mkdtemp(path.join(os.tmpdir(), 'dynsight-overlap-'));
  t.after(() => rm(storage, { recursive: true, force: true }));
  const file = uri('later.c');
  const { workspace, adapter } = fixture(t, [], { storage });
  await workspace.ready;
  const request = workspace.request.bind(workspace), entered = deferred(), release = deferred();
  workspace.request = message => {
    const job = request(message);
    if (message.type !== 'cache-save') return job;
    return { ...job, promise: job.promise.then(async result => {
      entered.resolve(); await release.promise; return result;
    }) };
  };
  workspace.savedRevision = -1;
  const first = workspace.saveCache();
  await bounded(entered.promise);
  const save = workspace.saveCache.bind(workspace);
  workspace.saveCache = () => {
    const next = save();
    release.resolve();
    return next;
  };
  adapter.findFiles = async () => [file];
  await bounded(Promise.all([first, workspace.reconcile()]));
  const manifest = JSON.parse(await readFile(path.join(storage, 'analysis-cache', 'manifest.json'), 'utf8'));
  assert.deepEqual(manifest.entries.map(entry => entry.uri), [file.toString()]);
});

test('shutdown can discard navigation after the session database has closed', async t => {
  const { workspace } = fixture(t, [uri('shutdown.c')]);
  await workspace.ready;
  workspace.search.close();
  await bounded(workspace.dispose());
});

test('Rebuild detects a missing lookup table even when SQLite reports a healthy file', async t => {
  const file = uri('schema.c');
  const { workspace } = fixture(t, [file], { sources: new Map([[file.toString(), 'void restored(void){}']]) });
  await workspace.ready;
  workspace.search.db.exec('DROP TABLE navigation_versions');
  assert.equal(workspace.search.db.prepare('PRAGMA quick_check').get().quick_check, 'ok');
  await bounded(workspace.reindex());
  assert.equal(workspace.index.findFunctions('restored', 1)[0]?.name, 'restored');
  assert.equal(workspace.status, 'Index ready');
});

test('opening a healthy index replenishes a damaged backup before the primary is lost', async t => {
  const storage = await mkdtemp(path.join(os.tmpdir(), 'dynsight-backup-'));
  t.after(() => rm(storage, { recursive: true, force: true }));
  const file = uri('backup.c');
  const open = async () => {
    const { workspace } = fixture(t, [file], { storage });
    await workspace.ready;
    assert.equal(workspace.status, 'Index ready');
    assert.ok(workspace.index.files.has(file.toString()));
    await workspace.dispose();
  };
  await open();
  const directory = path.join(storage, 'analysis-cache');
  await writeFile(path.join(directory, 'manifest.backup.json'), '{}');
  await open();
  await writeFile(path.join(directory, 'manifest.json'), '{');
  await open();
});

test('header signature changes reach basic navigation, detailed navigation and restored search in both directions', async t => {
  const storage = await mkdtemp(path.join(os.tmpdir(), 'dynsight-header-signature-'));
  t.after(() => rm(storage, { recursive: true, force: true }));
  const header = uri('decl.h'), file = uri('use.c');
  const sources = new Map([[header.toString(), '#define FN(ret,name) ret name(void)'],
    [file.toString(), '#include "decl.h"\nFN(int,target){return 1;} int caller(void){return target();}']]);
  const open = () => fixture(t, [header, file], { storage, sources, macro: true });
  const { workspace, changed } = open();
  const links = w => {
    const idx = w.basicIndex;
    const target = idx.symbolsNamed('target').find(s => s.definition && s.kind === 'function');
    const caller = idx.symbolsNamed('caller').find(s => s.definition);
    return !!target && !!caller && idx.relations(caller.id, 'callees').some(g => g.symbol?.id === target.id) &&
      idx.relations(target.id, 'callers').some(g => g.symbol?.id === caller.id);
  };
  const snapshots = [];
  workspace.worker.on('message', m => { if (m.type === 'basic-ready') snapshots.push(links(workspace)); });
  await bounded(workspace.ready);
  assert.equal(links(workspace), true, 'detailed');
  assert.equal(snapshots.at(-1), true, 'basic');
  for (const [definition, expected] of [['', false], ['#define FN(ret,name) ret name(void)', true]]) {
    sources.set(header.toString(), definition);
    changed.fire(header);
    await bounded(workspace.whenIdle());
    await bounded(workspace.resumeAnalysis());
    assert.equal(links(workspace), expected, 'header-only edit');
    assert.equal(snapshots.at(-1), expected, 'basic after header-only edit');
  }
  await workspace.dispose();
  const { workspace: next, changed: edit } = open();
  await bounded(next.ready);
  assert.equal(next.diagnostics.index.cache.state, 'restored');
  assert.equal(links(next), true);
  for (const [definition, expected] of [['', false], ['#define FN(ret,name) ret name(void)', true]]) {
    sources.set(header.toString(), definition);
    edit.fire(header);
    await bounded(next.whenIdle());
    await bounded(next.resumeAnalysis());
    assert.equal(links(next), expected, 'header-only edit after restore');
  }
});

test('editing a source keeps the published file order for incremental analysis and cache saves', async t => {
  const files = [uri('first.c'), uri('edited.c'), uri('last.c')];
  const sources = new Map(files.map((file, i) => [file.toString(), 'void original' + i + '(void){}']));
  const { workspace } = fixture(t, files, { sources });
  await bounded(workspace.ready);
  const order = () => Array.from(workspace.workerVersions(), ([key]) => key);
  assert.deepEqual(order(), files.map(String));
  sources.set(files[1].toString(), 'void edited(void){}');
  await bounded(workspace.enqueue(files[1]));
  assert.deepEqual(order(), files.map(String));
});

test('status bar follows the live detailed pass and does not carry a phase into the next source scan', async t => {
  const { workspace } = fixture(t);
  await workspace.ready;
  workspace.indexWork = 1;
  workspace.activeAnalysis = { id: 55 };
  workspace.status = 'Basic navigation ready · Detailed analysis…';
  workspace.workerDiagnostics = { phase: 'macros' };
  assert.match(workspace.indexProgress, /Expanding macros/);
  workspace.workerDiagnostics.phase = 'callbacks';
  workspace.callbackProgress = { stage: 'propagation', functionsDone: 890, functionsTotal: 2100 };
  assert.match(workspace.indexProgress, /Callbacks.*890\/2100/);
  workspace.callbackProgress.functionsDone = 2100;
  assert.match(workspace.indexProgress, /Resolving callback targets/);
  workspace.callbackProgress = { stage: 'registrations', functionsDone: 12, functionsTotal: 2105 };
  assert.match(workspace.indexProgress, /Callback registrations.*12\/2105/);
  workspace.workerDiagnostics.phase = 'sources';
  workspace.status = 'Preparing basic relations…';
  assert.match(workspace.indexProgress, /Preparing basic relations.*12\/2105/);
  workspace.status = 'Basic navigation ready · Detailed analysis…';
  workspace.workerDiagnostics.phase = 'transfer';
  assert.match(workspace.indexProgress, /Transferring/);
  workspace.status = 'Preparing basic relations…';
  assert.match(workspace.indexProgress, /Transferring/, 'basic-only passes skip the basic-ready event');
  workspace.status = 'Indexing C sources…';
  assert.match(workspace.indexProgress, /^Indexing C sources/);
  workspace.activeAnalysis = undefined;
  workspace.indexWork = 0;
});

test('typing pauses shorter than half a second coalesce into one source update and save flushes the burst', async t => {
  const file = uri('burst.c'), sources = new Map([[file.toString(), 'int v0;']]);
  const { workspace, adapter, edited, saved, changed } = fixture(t, [file], { sources });
  await workspace.ready;
  let text = '', invalidations = 0;
  const doc = { uri:file, isDirty:true, isClosed:false, getText:()=>text };
  adapter.textDocuments = [doc];
  workspace.sourceChanged.event(kind => { if (kind === 'editor-change') invalidations++; });
  const before = workspace.diagnostics.index;
  for (let n = 1; n <= 4; n++) {
    text = 'int v' + n + ';';
    edited.fire({ document:doc, contentChanges:[{}] });
    if (n === 1) assert.equal(invalidations, 1, 'immediate invalidation on first edit');
    await new Promise(r => setTimeout(r, 200));
  }
  assert.equal(workspace.diagnostics.index.sourceParses, before.sourceParses);
  assert.equal(invalidations, 1);
  const dispatched = deferred(), release = deferred();
  const request = workspace.request.bind(workspace);
  workspace.request = message => {
    const result = request(message);
    if (message.text !== text) return result;
    dispatched.resolve();
    return { ...result, promise: Promise.all([result.promise, release.promise]).then(([answer]) => answer) };
  };
  doc.isDirty = false;
  saved.fire(doc); changed.fire(file);
  assert.ok(workspace.isTyping(file), 'save must not allow a stale selection to replace the pending one');
  await bounded(dispatched.promise);
  assert.ok(workspace.isTyping(file), 'keep selection pending while the engine is parsing');
  release.resolve();
  await bounded(workspace.whenIdle());
  assert.equal(workspace.isTyping(file), false);
  assert.equal(workspace.diagnostics.index.sourceParses, before.sourceParses + 1);
  assert.equal(workspace.diagnostics.index.relationPasses, before.relationPasses);
  assert.equal(workspace.sourceFiles.get(file.toString()).text, text);
  doc.isDirty = true;
  edited.fire({ document:doc, contentChanges:[{}] });
  await bounded(workspace.whenIdle());
  assert.equal(workspace.isTyping(file), false, 'undo to identical text also releases selection');
  assert.equal(workspace.diagnostics.index.sourceParses, before.sourceParses + 1);
});

test('callback context preparation runs in the engine, preserving pinned facts through a later edit and abort', async t => {
  const file = uri('context.c'), sources = new Map([[file.toString(),
    'void hit(void){} typedef void(*CB)(void); void run(CB cb){cb();} void start(void){run(hit);}']]);
  const { workspace, changed } = fixture(t, [file], { sources });
  await workspace.ready;
  const original = [...workspace.sourceFiles.values()];
  const controller = new AbortController();
  t.after(() => controller.abort());
  const module = {exports:{}};
  const source = buildSync({entryPoints:['src/copilot-context.ts'],bundle:true,write:false,platform:'node',format:'cjs'}).outputFiles[0].text;
  runInNewContext(source, {module, require, setImmediate});
  const {prepareCallbackContexts} = module.exports;
  const local = await prepareCallbackContexts(original, () => true, new Set(original[0].references.filter(r=>r.name==='cb').map(r=>r.location.uri+':'+r.location.start+':'+r.location.end)));
  const site = local.sites.find(s => s.expression.includes('cb'));
  assert.ok(site);
  const expected = local.context(site);
  const projected = { ...site.call, id: 'projected', callKind: 'ai-candidate', name: 'other' };
  workspace.sourceIndex.update({ ...original[0], references: [...original[0].references, projected] });
  const pinned = [...workspace.sourceFiles.values()];
  assert.ok(workspace.sourceIndex.hasCallbackHints(pinned[0]));
  sources.set(file.toString(), 'int unrelated;'); changed.fire(file); await bounded(workspace.whenIdle());
  for (const field of ['symbols','references']) {
    assert.ok(Object.getOwnPropertyDescriptor(pinned[0], field).get);
    Object.defineProperty(pinned[0], field, { get() { throw new Error('Host decoded ' + field); } });
  }
  const remote = await workspace.prepareEngineContexts(pinned, controller.signal, new Set([site.key]));
  assert.ok(remote);
  const engine = [...workspace.contextEngines.keys()][0];
  assert.ok(engine);
  const pong = once(engine, 'watchdog-pong');
  engine.postMessage({type: 'watchdog-ping', sequence: 1});
  await bounded(pong);
  assert.ok(workspace.diagnostics.contextEngine?.rss > 0);
  assert.ok(workspace.diagnostics.host.processRss > 0);
  assert.deepEqual(Array.from(remote.sites, s => s.key), Array.from(local.sites, s => s.key));
  assert.deepEqual(JSON.parse(JSON.stringify(await remote.context(site))), JSON.parse(JSON.stringify(expected)));
  controller.abort();
  await assert.rejects(remote.context(site), /closed|cancel/i);
  await workspace.dispose();
  assert.equal(workspace.diagnostics.contextEngine, undefined);
});

test('pending diagnostics count distinct sources under the busiest workspace folders and clear after update', async t=>{
  const clock=idleClock();
  const files=['build/copy/lab/a.c','build/copy/lib/b.c','product/ebsc/c.c','build/next/d.c','root.c'].map(uri);
  const sources=new Map(files.map((file,i)=>[file.toString(),'int value'+i+';']));
  const {workspace,changed}=fixture(t,files,{clock,sources});
  await workspace.ready; await bounded(workspace.whenIdle());
  for(const file of files){sources.set(file.toString(),sources.get(file.toString())+' ');changed.fire(file);}
  await bounded(workspace.whenIdle());
  const again=files[0];
  sources.set(again.toString(),'int value0=42;');changed.fire(again);await bounded(workspace.whenIdle());
  const pending=workspace.diagnostics.index.deferredUpdate;
  assert.equal(pending.files,5);
  assert.equal(pending.at,clock.now+60_000);
  assert.equal(pending.folders.length,3);
  assert.equal(pending.folders[0].folder,'build/copy');
  assert.equal(pending.folders[0].files,2);
  assert.ok(pending.folders.every(row=>!row.folder.includes('review')&&!row.folder.endsWith('.c')));
  await workspace.resumeAnalysis(); await bounded(workspace.whenIdle());
  assert.equal(workspace.diagnostics.index.deferredUpdate,undefined);
  sources.set(again.toString(),'int value0=7;');changed.fire(again);await bounded(workspace.whenIdle());
  assert.equal(workspace.diagnostics.index.deferredUpdate.folders[0].files,1);
});

test('a confirmed build releases earlier or content-matched saves and preserves later edits', async t => {
  const source = uri('main.c');
  const { workspace } = fixture(t,[source],{sources:new Map([[source.toString(),'int main(void){return 0;}']])});
  await bounded(workspace.ready);
  const observed=Date.now(), name=source.toString();
  const hashes=new Map([[name,require('node:crypto').createHash('sha256').update('new contents').digest('hex')]]);
  workspace.deferRelations(name,observed-10);
  assert.equal(workspace.relationsWaiting,true);
  workspace.confirmBuild(observed,hashes);
  assert.equal(workspace.relationsWaiting,false);
  workspace.deferRelations(name,observed-1);
  assert.equal(workspace.relationsWaiting,false,'a late filesystem event must not reinstate the delay');
  workspace.deferRelations(name,observed+1,'new contents');
  assert.equal(workspace.relationsWaiting,false,'late delivery with matching bytes');
  workspace.deferRelations(name,observed+2,'later edit');
  workspace.confirmBuild(observed,hashes);
  assert.equal(workspace.relationsWaiting,true);
});

test('a build cannot release an unrelated pending edit or a mismatched delayed save', async t=>{
  const source=uri('main.c'),other=uri('other.c');
  const {workspace}=fixture(t,[source,other],{sources:new Map([[source.toString(),'int m;'],[other.toString(),'int n;']])});
  await bounded(workspace.ready);
  const time=Date.now();
  const hashes=new Map([[source.toString(),require('node:crypto').createHash('sha256').update('int m;').digest('hex')]]);
  workspace.deferRelations(other.toString(),time-10);
  workspace.confirmBuild(time,hashes);
  assert.equal(workspace.relationsWaiting,true);
  workspace.clearPendingRelations();
  workspace.deferRelations(other.toString(),time-1);
  assert.equal(workspace.relationsWaiting,true);
  workspace.clearPendingRelations();
  workspace.deferRelations(source.toString(),time-1,'int edited;');
  assert.equal(workspace.relationsWaiting,true);
});

test('saved build validation publishes compiler-filtered navigation before restoring source rows', async t => {
  const { workspace } = fixture(t);
  await workspace.ready;
  const file = uri('saved.c');
  file.scheme = 'file';
  workspace.selectedBuild = { observed:true, units:[], conditionInputs:[[file.toString(),'digest']] };
  workspace.initCache = async () => ({ cache:{restored:0}, initialized:{state:'ready'} });
  workspace.discover = async () => ({uris:[file]});
  const requests = [];
  let visible = false;
  workspace.request = message => {
    requests.push(message.type);
    if (message.type==='navigation-preview') return {promise:Promise.resolve({
      uri:message.uri, text:'', symbols:[], references:[], includes:[], issues:[]
    })};
    visible = workspace.navigationPreview?.files.has(file.toString());
    return {promise:Promise.resolve({invalid:true})};
  };
  await workspace.restoreCache();
  assert.deepEqual(requests,['navigation-preview','cache-restore']);
  assert.equal(visible,true);
  assert.equal(workspace.navigationPreview,undefined);
});

test('source navigation is published atomically, invalidated on edits and never marks analysis complete', async t => {
  const { workspace } = fixture(t);
  await workspace.ready;
  const files = Array.from({ length: 110 }, (_, i) => uri(i + '.c'));
  for (const file of files) file.scheme = 'file';
  const profile = { observed: true, units: [], conditionInputs: files.map(file => [file.toString(), 'digest']) };
  workspace.indexing = true;
  workspace.selectedBuild = profile;
  const source = workspace.index;
  let calls = 0, stale = true;
  workspace.request = message => {
    assert.equal(workspace.index, source);
    calls++;
    const file = { uri: message.uri, text: '', symbols: [], references: [], includes: [], issues: [] };
    return { promise: Promise.resolve(stale && calls === files.length ? undefined : file) };
  };
  await workspace.prepareNavigation(files, workspace.epoch);
  assert.equal(calls, files.length);
  assert.equal(workspace.navigationPreview, undefined);
  assert.equal(workspace.index, source);
  stale = false;
  await workspace.prepareNavigation(files, workspace.epoch);
  const preview = workspace.navigationPreview;
  assert.ok(preview);
  assert.equal(workspace.index, source);
  assert.equal(preview.files.size, files.length);
  assert.equal(workspace.indexFor(files[0].toString()), source);
  assert.equal(workspace.basicReady, false);
  assert.equal(workspace.copilotSnapshotReady, false);
  workspace.sourceChanged.fire('editor-change');
  assert.equal(workspace.index, source);
  assert.equal(preview.files.size, 0);
});

for (const version of [39,40]) test(`startup upgrades a v${version} snapshot once and explains the reason, then reuses the new generation`,async t=>{
  const storage=await mkdtemp(path.join(os.tmpdir(),'dynsight-cache-migration-'));
  t.after(()=>rm(storage,{recursive:true,force:true}));
  const file=uri('upgrade.c'), options={storage,sources:new Map([[file.toString(),latest]])};
  const start=async()=>{const w=fixture(t,[file],options).workspace;await bounded(w.ready); await bounded(w.whenIdle());return w;};
  const first=await start();
  first.dispose();
  for(const name of ['manifest.json','manifest.backup.json']){
    const pathName=path.join(storage,'analysis-cache',name);
    const m=JSON.parse(await readFile(pathName,'utf8'));
    await writeFile(pathName,JSON.stringify({...m,analysisVersion:version,key:'previous-settings'}));
  }
  const updated=await start();
  assert.equal(updated.diagnostics.index.cache.state,'updated');
  assert.equal(updated.diagnostics.index.upgradedFrom,version);
  assert.ok(updated.diagnostics.index.cache.savedVersion>version);
  assert.equal(updated.diagnostics.index.sourceParses,1);
  updated.dispose();
  const last=await start();
  assert.equal(last.diagnostics.index.cache.state,'restored');
  assert.equal(last.diagnostics.index.upgradedFrom,undefined);
  assert.equal(last.diagnostics.index.sourceParses,0);
});

test('automatic delay shortens only a single edit with few indexed build contexts', async t => {
  const files = Array.from({ length: 5 }, (_, i) => uri('part' + i + '.c'));
  const narrow = uri('local.h'), broad = uri('shared.h'), clock = idleClock();
  const sources = new Map(files.map((f, i) => [f.toString(), '#include "shared.h"\n' +
    (i < 2 ? '#include "local.h"\n' : '') + 'int value' + i + ' = VALUE;']));
  sources.set(narrow.toString(), '#define LOCAL 1\n');
  sources.set(broad.toString(), '#define VALUE 2\n');
  const options = { clock, sources, delaySeconds: 0 };
  const {workspace: w} = fixture(t, [...files, narrow, broad], options);
  await bounded(w.ready);
  const units = files.map((file, i) => ({ id: 'u'+i, fingerprint: 'unit'+i, profileId: 'p',
    sourceUri: file.toString(), cwdUri: 'file:///review', argv: ['gcc','-c',file.path],
    dialect: 'posix', compiler: 'gcc', status: 'resolved', membership: 'included', builtins: 'unknown',
    macroActions: [], includeSearch: [], forcedInputs: [], dependencies: [], evidence: [], issues: [] }));
  await bounded(w.setBuildProfile({id:'p', fingerprint:'build', observed:true, units, coverage:'complete',
    entry:{rootUri:'file:///review'}, dependencies:[], relevantEnvironment:[], issues:[]}));
  await bounded(w.whenIdle());
  assert.equal(w.index.contextsAt(narrow.toString()).length, 2);
  assert.equal(w.index.contextsAt(broad.toString()).length, 5);
  const delay = (...batch) => {
    w.clearPendingRelations();
    for (const file of batch) w.deferRelations(file.toString());
    return w.diagnostics.index.deferredUpdate.at - clock.now;
  };
  assert.equal(delay(broad), 60_000);
  assert.equal(delay(uri('unknown.h')), 60_000);
  assert.equal(delay(files[0], files[1]), 5_000);
  assert.equal(delay(narrow, files[1]), 60_000);
  options.delaySeconds = 12;
  assert.equal(delay(narrow), 12_000);
  options.delaySeconds = 0;
  assert.equal(delay(files[0]), 180);
  assert.equal(delay(narrow), 180);
  w.clearPendingRelations();
});

test('changing the idle preference moves the current batch without a new analysis pass', async t=>{
  const clock=idleClock(), file=uri('delay.c'), sources=new Map([[file.toString(),latest]]);
  const options={sources,clock,delaySeconds:3600};
  const {workspace:w,changed,configuration}=fixture(t,[file],options);
  await bounded(w.ready);
  const passes=w.diagnostics.index.relationPasses;
  sources.set(file.toString(),latest+'\n'); changed.fire(file); await bounded(w.whenIdle());
  clock.advance(1000);
  options.delaySeconds=3;
  configuration.fire({affectsConfiguration:key=>key==='dynsight.relationUpdateDelaySeconds'});
  assert.equal(w.diagnostics.index.deferredUpdate.at,clock.now+2000);
  assert.equal(w.diagnostics.index.relationPasses,passes);
  clock.advance(2000); await bounded(w.whenIdle());
  assert.equal(w.diagnostics.index.relationPasses,passes+1);
});

test('a queued local question remains clickable when basic and detailed results replace the same source',async t=>{
  const file=uri('answer.c');
  const engine=deferred(), reading=deferred();
  const {workspace:w,vscode,adapter}=fixture(t,[file],{resolveEngine:()=>engine.promise,sources:new Map([[file.toString(),'int foo(void){return 2;}']])});
  const read=adapter.fs.readFile;
  adapter.fs.readFile=(uri)=>{reading.resolve();return read(uri);};
  const gate=deferred(),original=w.receiveRelationFile.bind(w);
  w.receiveRelationFile=async(...args)=>{await gate.promise;return original(...args);};
  const handlers=new Map();
  vscode.window.createTreeView=()=>({});
  vscode.window.registerWebviewViewProvider=disposable;
  vscode.TreeItem=class{constructor(label){this.label=label;}};
  vscode.TreeItemCollapsibleState={Collapsed:1};
  vscode.commands={executeCommand:async()=>{},registerCommand:(id,fn)=>handlers.set(id,fn)};
  const investigation=buildSync({entryPoints:['src/investigation-service.ts'],bundle:true,write:false,
    platform:'node',format:'cjs',external:['vscode']}).outputFiles[0].text;
  const module={exports:{}};
  runInNewContext(investigation,{module,exports:module.exports,setTimeout,clearTimeout,
    require:name=>name==='vscode'?vscode:require(name)});
  const tree=module.exports.registerInvestigation({subscriptions:[]},w,{setEvidence(){}},()=>undefined);
  const answer=()=>tree.rows().find(row=>row.label==='foo');
  try {
    const result=handlers.get('dynsight.askCode')('foo');
    await new Promise(done=>setImmediate(done));
    assert.match(tree.message(),/Waiting for local sources.*\nfoo/);
    engine.resolve(process.execPath);
    await bounded(reading.promise);
    assert.match(tree.message(),/Indexing C sources.*\nfoo/);
    await bounded(result);
    assert.ok(answer()?.command,'direct results can be followed before the detailed pass');
  } finally { gate.resolve(); }
  await bounded(w.ready); await bounded(w.whenIdle());
  assert.ok(answer()?.command,'publishing analysis without changing text keeps the result');
  w.sourceChanged.fire('configuration');
  assert.equal(answer(),undefined,'a real target switch clears old search results');
});

test('the selected source is navigable first while bounded restore preserves analysis order', async t=>{
  const storage=await mkdtemp(path.join(os.tmpdir(),'dynsight-priority-'));
  t.after(()=>rm(storage,{recursive:true,force:true}));
  const files=Array.from({length:10},(_,n)=>uri('page'+n+'.c'));
  const sources=new Map(files.map((f,n)=>[f.toString(),'void page'+n+'(void){}']));
  const first=fixture(t,files,{storage,sources}).workspace;
  await bounded(first.ready); first.dispose();
  const {workspace:w,vscode}=fixture(t,files,{storage,sources,foreground:false});
  const active=files.at(-1);
  vscode.window.activeTextEditor={document:{uri:active}};
  const request=w.request.bind(w),visits=[];
  let waiting=0,peak=0,visible;
  w.changed.event(()=>{if(!visible && w.sourceFiles.has(active.toString())) visible=w.sourceFiles.size;});
  w.request=msg=>{
    const item=request(msg);
    if(msg.type==='cache-restore'){
      visits.push(msg.uri);
      peak=Math.max(peak,++waiting);
      item.promise.finally(()=>--waiting);
    }
    return item;
  };
  w.setForeground(true);
  await bounded(w.ready);
  assert.equal(visits[0],active.toString());
  assert.equal(visible,1);
  assert.ok(peak>1 && peak<=8,'bounded concurrent cache reads, saw '+peak);
  assert.deepEqual(Array.from(w.workerVersions(),item=>item[0]),files.map(String));
  assert.equal(w.diagnostics.index.cache.restored,files.length);
  assert.equal(w.diagnostics.index.relationPasses,0);
});

test('a header opened from a C file uses one verified unit and ignores late results after switching sources', async t=>{
  const {workspace:w,adapter}=fixture(t);
  await w.ready;
  adapter.isTrusted=true;
  const name=f=>uri(f).toString(), a=name('a.c'), b=name('b.c'), h=name('shared.h');
  const units=[a,b].map((sourceUri,i)=>({sourceUri,outputUri:sourceUri+'.o',id:'unit'+i,
    compiler:'gcc',status:'resolved',membership:'included',emitted:[1,2]}));
  w.selectedBuild={observed:true,entry:{rootUri:'file:///review'},units,conditionInputs:[[h,'sha']]};
  w.headerIndex={key:'key'};
  w.buildHeaders=source=>source==='a.c'||source==='b.c'?['shared.h']:undefined;
  const requests=[];
  w.request=message=>{
    const job=deferred();requests.push({...job,message});
    return job;
  };
  const result=i=>({uri:h,text:'int test;',symbols:[],references:[],includes:[],issues:[],inactive:[],
    context:{unitId:units[i].id,key:units[i].id+':h',prepared:{resolvedIncludes:[],timeline:[]}}});
  assert.equal(await w.focusHeader(a,name('other.h')),undefined);
  w.basicIndex.update({uri:b,text:'int test;',references:[],includes:[],symbols:[],issues:[]});
  const earlier=w.focusHeader(a,h), later=w.focusHeader(b,h);
  assert.equal(requests.length,2);
  requests[1].resolve(result(1));
  await later;
  requests[0].resolve(result(0));
  await earlier;
  assert.equal(w.indexFor(h).contextsAt(h)[0]?.context.unitId,units[1].id);
  assert.equal(w.indexFor(h).contextsAt(b).length,1);
  assert.equal(w.index.contextsAt(h).length,0);
  w.sourceChanged.fire('configuration');
  assert.equal(w.indexFor(h).contextsAt(h).length,0);
  units.push({...units[0],id:'other',outputUri:name('alt.o')});
  assert.equal(await w.focusHeader(a,h),undefined);
  adapter.isTrusted=false;
  assert.equal(await w.focusHeader(b,h),undefined);
  assert.equal(requests.length,2);
});

for (const edit of ['module.c', 'route.h']) test('saving ' + edit + ' refreshes macro and pointer targets without a manual update', async t => {
  const files = ['module.c','route.h','other.c'].map(uri);
  const header = '#define SEND() first()\n#define HOOK first\n';
  const code = 'void first(void){} void second(void){}\nvoid send(void){ SEND(); }\nvoid dispatch(void){void (*cb)(void) = HOOK; cb();}';
  const sources = new Map([[files[0].toString(), (edit === 'route.h' ? '#include "route.h"\n' : header) + code],
    [files[1].toString(), edit === 'route.h' ? header : ''], [files[2].toString(), 'void unrelated(void){}']]);
  const clock = idleClock(), { workspace, saved } = fixture(t, files, { sources, clock });
  await workspace.ready; await bounded(workspace.whenIdle());
  const calls = name => Array.from(workspace.index.relations(workspace.index.symbolsNamed(name).find(x => x.definition).id, 'callees'),
    group => group.name).filter(name => ['first','second'].includes(name)).sort();
  assert.deepEqual(calls('send'), ['first']);
  assert.deepEqual(calls('dispatch'), ['first']);
  const target=uri(edit);
  sources.set(target.toString(), sources.get(target.toString()).replaceAll(' first()\n#define HOOK first',' second()\n#define HOOK second'));
  saved.fire({ uri: target, isDirty: false });
  await bounded(workspace.whenIdle());
  const wait = edit === 'route.h' ? 60_000 : 5_000;
  assert.equal(workspace.diagnostics.index.deferredUpdate.at, clock.now + wait);
  clock.advance(wait); await bounded(workspace.whenIdle());
  assert.deepEqual(calls('send'), ['second']);
  assert.deepEqual(calls('dispatch'), ['second']);
  assert.equal(workspace.stable, true);
});

for (const phase of ['idle', 'replace', 'save', 'parse', 'derive']) test(`a generated header can change on disk before its clean editor reloads during ${phase}`, async t => {
  const file = uri('sender.c'), header = uri('route.h'), clock = idleClock();
  const route = name => '#define SEND() ' + name + '()\n#define HOOK ' + name + '\n';
  const source = '#include "route.h"\nvoid one(void){} void two(void){} void three(void){}\n' +
    'void send(void){SEND();} void run(void){void (*cb)(void)=HOOK;cb();}';
  const sources = new Map([[file.toString(),source], [header.toString(),route('one')]]);
  const { workspace, adapter, edited, saved, changed, deleted, created } = fixture(t, [file,header], { sources, clock });
  await workspace.ready; await bounded(workspace.whenIdle());
  const doc = {uri: header, isClosed: false, isDirty: false, getText: () => route(phase === 'idle' || phase === 'replace' ? 'one' : 'two')};
  adapter.textDocuments.push(doc);
  const check = target => {
    for (const fn of ['send','run']) {
      const owner = workspace.index.symbolsNamed(fn).find(s => s.definition);
      const names = Array.from(workspace.index.relations(owner.id, 'callees'), r => r.name);
      assert.deepEqual(names.filter(name => ['one','two','three'].includes(name)), [target]);
    }
  };
  check('one');
  function generate() {
    sources.set(header.toString(), route('three'));
    changed.fire(header);
  }
  if (phase === 'replace') {
    deleted.fire(header);
    sources.set(header.toString(), route('three'));
    created.fire(header);
  } else if (phase === 'save') {
    edited.fire({document: doc, contentChanges: [{}]});
    saved.fire(doc);
    generate();
  } else if (phase === 'idle') generate();
  else {
    const request = workspace.request;
    let injected = false;
    workspace.request = function(message) {
      const result = request.call(this, message);
      if (!injected && (phase === 'parse' ? message.uri === header.toString() : message.type === 'derive')) {
        injected = true;
        queueMicrotask(generate);
      }
      return result;
    };
    sources.set(header.toString(), doc.getText());
    saved.fire(doc);
  }
  await bounded(workspace.whenIdle());
  // A header waits for the broad edit delay. During derive the generator
  // can replace the first edit, creating a second independent batch.
  for (let n=0; n<2; n++) { clock.advance(60_000); await bounded(workspace.whenIdle()); }
  check('three');
  assert.equal(workspace.stable,true);
});

test('a late watcher read cannot replace a newer unsaved callback edit', async t => {
  const file = uri('dispatch.c'), clock = idleClock(), sources = new Map([[file.toString(), latest]]);
  const { workspace, adapter, saved, edited, changed } = fixture(t, [file], {sources, clock});
  await workspace.ready; await bounded(workspace.whenIdle());
  let text = latest.replaceAll('new_target', 'saved_target');
  const doc = {uri:file, isDirty:false, isClosed:false, getText: () => text};
  adapter.textDocuments.push(doc);
  sources.set(file.toString(),text);
  const reading = deferred(), release = deferred();
  const original = workspace.request;
  workspace.request = function(message) {
    const job = original.call(this, message);
    if (message.uri === file.toString() && !doc.isDirty) queueMicrotask(() => changed.fire(file));
    return job;
  };
  adapter.fs.readFile = async () => { reading.resolve(); await release.promise; return Buffer.from(latest); };
  saved.fire(doc);
  await bounded(reading.promise);
  text = latest.replaceAll('new_target', 'unsaved_target');
  doc.isDirty = true;
  edited.fire({document:doc, contentChanges:[{}]});
  release.resolve();
  changed.fire(file);
  await bounded(workspace.whenIdle());
  assert.equal(workspace.sourceIndex.files.get(file.toString()).text, text);
  assert.equal(workspace.diskChecks.size, 0);
});
