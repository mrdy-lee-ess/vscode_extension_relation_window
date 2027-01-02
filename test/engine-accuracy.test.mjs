import assert from 'node:assert/strict';
import { fork, spawn } from 'node:child_process';
import { once, on } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { deserialize } from 'node:v8';
import { require as requireTs } from 'tsx/cjs/api';

const { AnalysisProcess } = requireTs('../src/analysis-process.ts', import.meta.url);
const { RelationIndex } = requireTs('../src/relations.ts', import.meta.url);
const { SearchStore } = requireTs('../src/search-store.ts', import.meta.url);

// Reduced C examples. The two product_task_data_initialize_bms_data calls model
// the direct edges in the G4MCA comparison, without requiring that checkout.
const data = 'file:///engine/product_task_data.c';
const ctrl = 'file:///engine/product_task_ctrl.c';
const cmd = 'file:///engine/product_task_data_cmd_ctrl.c';
const sources = new Map([
  [data, 'void product_task_data_initialize_bms_data(void){}'],
  [ctrl, `void product_task_data_initialize_bms_data(void);
static void reset(void){}
static void priv_ctrl_done_init_bms_data(void){
  reset();
  product_task_data_initialize_bms_data();
}`],
  [cmd, `void product_task_data_initialize_bms_data(void);
static void reset(void){}
static void priv_try_finalize_stop(void){
  reset();
  product_task_data_initialize_bms_data();
}
typedef void (*Handler)(void);
static void completed(void){}
static void failed(void){}
void dispatch(int ok, Handler supplied){
  Handler handler=completed;
  handler();
  if (!ok) handler=failed;
  handler();
  supplied();
}`]
]);

test('the native engine queries the accepted view while the analyzer is waiting for a transfer ACK',
  { skip: !SearchStore.supported, timeout: 8000 }, async t => {
    const store = SearchStore.temporary('portable');
    const source = new RelationIndex('paged', store), build = new RelationIndex('paged', store);
    const engine = new AnalysisProcess(path.resolve('dist'), store.filename, process.execPath, true);
    const waiting = new Map();
    engine.on('message', message => waiting.get(message.id)?.(message));
    engine.on('error', error => assert.fail(error));
    t.after(async () => { await engine.terminate(); source.dispose(); build.dispose(); store.cleanup(); });
    const ask = input => new Promise(resolve => {
      waiting.set(input.id, reply => { waiting.delete(input.id); resolve(reply); });
      engine.postMessage(input);
    });
    let id = 0;
    const versions = [];
    for (const [uri, text] of sources) {
      const parsed = await ask({ id: ++id, uri, text, skip: true });
      assert.equal(parsed.error, undefined);
      source.update(parsed.result);
      versions.push([uri, id, -id]);
    }
    const hidden = await ask({ id: ++id, uri: 'file:///unaccepted.c', text: 'void not_adopted(void){}', skip: true });
    assert.ok(hidden.result);
    engine.postMessage({ type: 'remove', uri: hidden.result.uri });
    const transfer = new Promise(resolve => engine.on('message', message => {
      if (message.type === 'basic-file' || message.type === 'basic-ready') resolve(message);
    }));
    const deriveId = ++id;
    engine.postMessage({ id: deriveId, type: 'derive', versions, analyzeCallbacks: true });
    await transfer;

    const snapshot = source.navigationView;
    assert.ok(snapshot, 'the host publishes an address for the accepted view');
    const query = async (view, operation) => {
      const reply = await ask({ id: ++id, type: 'navigation', view, operation });
      assert.equal(reply.error, undefined);
      return reply.result;
    };
    const [root] = source.resolveAt(data, sources.get(data).indexOf('product_task_data_initialize_bms_data'));
    assert.deepEqual(await query(snapshot, { kind: 'graph', root: { id: root.id, name: root.name, uri: data }, mode: 'both', depth: 2,
      expanded: {}, filter: 'all', sort: 'name', includeFunctionArguments: true }),
      { value: { symbol: root, graph: source.graph(root.id, 'both', 2, {}, 'all', 'name', true) } });
    const overview=await query(snapshot,{kind:'investigationContext',request:{question:'initialize bms data',
      candidates:[data,ctrl],leads:[{relationId:root.id,location:root.location}]}});
    assert.ok(overview.value.files[0].symbols.some(symbol=>symbol.name===root.name));
    assert.ok(overview.value.files.every(file=>file.uri!=='file:///unaccepted.c'));
    const probe={kind:'probe',request:{op:'callers',id:root.id,folder:'/engine/',roots:['file:///']}};
    const callers=await query(snapshot,probe);
    assert.deepEqual(callers.value.facts.map(f=>[f.kind,f.scope,f.location.uri,f.location.line]),
      [['caller','priv_ctrl_done_init_bms_data',ctrl,4],['caller','priv_try_finalize_stop',cmd,4]]);
    const body=await query(snapshot,{kind:'probe',request:{op:'body',id:callers.value.facts[0].relatedId}});
    assert.ok(body.value.facts.some(f=>f.source==='reset();' && f.candidate));
    const salgu = await query(snapshot, { kind: 'salgu', id: root.id, mode: 'callers', filter: 'all', sort: 'name' });
    assert.equal(salgu.value.truncated, false);
    assert.deepEqual(salgu.value.items.map(item => [item.name, item.location.uri, item.location.line]),
      [['priv_ctrl_done_init_bms_data', ctrl, 4], ['priv_try_finalize_stop', cmd, 4]]);
    assert.deepEqual(await query(snapshot, { kind: 'functions', text: 'not_adopted', limit: 5 }), { value: [] });

    // An extension-host-authored revision (as used by local callback overlays) also has to be readable by the engine.
    const buildUri = 'file:///build.c';
    build.update({ ...source.files.get(ctrl), uri: buildUri, text: 'void build_only(void){}', symbols: [{ ...root, id: buildUri + '#5',
      name: 'build_only', location: { ...root.location, uri: buildUri, start: 5, end: 15 } }], references: [],
      functionArguments: undefined, callbackRegistrations: undefined });
    assert.deepEqual(await query(build.navigationView, { kind: 'functions', text: 'build_only', limit: 10 }),
      { value: build.findFunctions('build_only', 10) });
    assert.deepEqual(await query(snapshot, { kind: 'functions', text: 'build_only', limit: 10 }), { value: [] });
    const offset = sources.get(ctrl).indexOf('reset();');
    assert.deepEqual(await query(snapshot, { kind: 'selection', uri: ctrl, key: ctrl, offset }), { value: { candidates: source.resolveAt(ctrl, offset) } });
    source.remove(ctrl);
    assert.deepEqual(await query(snapshot,probe),{stale:true});
    assert.deepEqual(await query(snapshot, { kind: 'selection', uri: ctrl, key: ctrl, offset }), { stale: true });
    assert.deepEqual(await query(source.navigationView, { kind: 'selection', uri: ctrl, key: ctrl, offset }), { value: { candidates: [] } });
  });

test('cancelling a queued cache save keeps the previous manifest', { timeout: 5000 }, async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'dynsight-cancel-save-'));
  const engine = new AnalysisProcess(path.resolve('dist'));
  t.after(async () => { await engine.terminate(); await rm(directory, { recursive: true, force: true }); });
  const waiting = new Map();
  engine.on('message', message => {
    if (['basic-file', 'basic-ready', 'derived-file'].includes(message.type)) {
      engine.postMessage({ type: 'transfer-ack', id: message.requestId, accepted: true });
      if (message.type === 'derived-file') versions[0][2] = message.stamp;
    }
    waiting.get(message.id)?.(message.result);
  });
  engine.on('error', error => assert.fail(error));
  const ask = input => new Promise(resolve => {
    waiting.set(input.id, reply => { waiting.delete(input.id); resolve(reply); });
    engine.postMessage(input);
  });
  const uri = 'file:///cache.c';
  let versions;
  await ask({ id: 1, type: 'cache-init', directory, key: 'cancel-save' });
  await ask({ id: 2, uri, text: 'void previous(void){}', skip: true });
  versions = [[uri, 2, -2]];
  await ask({ id: 3, type: 'derive', versions });
  assert.equal((await ask({ id: 4, type: 'cache-save', versions })).saved, true);
  const manifest = path.join(directory, 'manifest.json');
  const previous = await readFile(manifest, 'utf8');

  await ask({ id: 5, uri, text: 'void replacement(void){}', skip: true });
  versions = [[uri, 5, -5]];
  await ask({ id: 6, type: 'derive', versions });
  engine.postMessage({ type: 'foreground', active: false });
  const saving = ask({ id: 7, type: 'cache-save', versions });
  engine.postMessage({ type: 'cancel', id: 7 });
  engine.postMessage({ type: 'foreground', active: true });
  assert.equal((await saving).saved, false);
  assert.equal(await readFile(manifest, 'utf8'), previous);
});

test('the Linux analysis thread keeps its total heap limit below decimal 2 GB', {
  timeout: 6000, skip: process.platform !== 'linux' || !['x64', 'arm64'].includes(process.arch)
}, async t => {
  const child = fork(path.resolve('dist/analysis-worker.cjs'), [], {
    execArgv: [], stdio: ['pipe', 'ignore', 'inherit', 'ipc'], serialization: 'advanced'
  });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  const reply = once(child, 'message', { signal: t.signal });
  child.stdin.write('{"type":"diagnostics"}\n');
  const [data] = await reply;
  const { heapLimit, analysisGuard } = deserialize(data).diagnostics.sample;
  assert.ok(heapLimit > 0 && heapLimit <= 2_000_000_000, 'analysis heap limit ' + heapLimit);
  assert.equal(analysisGuard, heapLimit * 0.75);
  assert.ok(heapLimit - analysisGuard >= 448 * 1024 ** 2);
  child.stdin.end();
});

test('the capped Linux engine keeps source headroom and releases it only while computing callbacks', {
  timeout: 10000, skip: process.platform !== 'linux'
}, async t => {
  const engine = new AnalysisProcess(path.resolve('dist'));
  t.after(() => engine.terminate());
  const uri = 'file:///budget.c', samples = new Map();
  const completed = new Promise((resolve, reject) => {
    engine.on('error', reject);
    engine.on('message', event => {
      if (event.error) { reject(new Error(event.error)); return; }
      if (event.diagnostics) samples.set(event.diagnostics.phase, event.diagnostics.sample);
      if (['basic-file', 'basic-ready', 'derived-file'].includes(event.type))
        engine.postMessage({ type: 'transfer-ack', id: event.requestId, accepted: true });
      if (event.id === 1) engine.postMessage({ id: 2, type: 'derive', versions: [[uri, 1, -1]] });
      if (event.diagnostics?.phase === 'idle' && samples.has('transfer')) resolve();
    });
  });
  engine.postMessage({ id: 1, uri, text: 'void f(){} void g(){ void (*p)()=f; p(); }', skip: true });
  await completed;
  for (const phase of ['sources', 'macros', 'callbacks', 'transfer', 'idle']) {
    const sample = samples.get(phase);
    assert.ok(sample, phase);
    assert.ok(sample.heapLimit <= 2_000_000_000);
    const reserve = phase === 'callbacks' ? 336 : 468;
    assert.equal((sample.heapLimit - sample.analysisGuard) / 1024 ** 2, reserve, phase);
  }
});

test('closing the engine command pipe exits even while analysis is paused and IPC stays connected', { timeout: 6000 }, async t => {
  const child = fork(path.resolve('dist/analysis-worker.cjs'), [], { stdio: ['pipe', 'ignore', 'inherit', 'ipc'], serialization: 'advanced' });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  const exited = once(child, 'exit', { signal: t.signal });
  const ready = once(child, 'message', { signal: t.signal });
  child.stdin.write('{"type":"diagnostics"}\n');
  await ready;
  child.stdin.end('{"type":"foreground","active":false}\n{"type":"diagnostics"}\n');
  assert.deepEqual(await exited, [0, null]);
});

function engineWithWatchdogClock(t, searchPath) {
  const clock = 'data:text/javascript,' + encodeURIComponent(`
    import timers from 'node:timers';
    import { isMainThread, parentPort, workerData } from 'node:worker_threads';
    if (isMainThread) {
      let now = Date.now(), tick;
      const setInterval = timers.setInterval;
      Date.now = () => now;
      timers.setInterval = (callback, ms, ...args) => {
        if (ms !== 5000) return setInterval(callback, ms, ...args);
        tick = () => callback(...args);
        return { unref() {} };
      };
      process.on('message', message => {
        now += message.advance;
        tick?.();
        process.send({ type: 'test-tick' });
      });
    }
    if (workerData?.navigationReader) {
      const listen = parentPort.on.bind(parentPort);
      parentPort.on = (name, callback) => listen(name, name === 'message' ? () => {} : callback);
    }
  `);
  const args = searchPath ? [path.dirname(searchPath), searchPath, '--navigation'] : [];
  const child = fork(path.resolve('dist/analysis-worker.cjs'), args, {
    execArgv: ['--import', clock], stdio: ['pipe', 'ignore', 'inherit', 'ipc'], serialization: 'advanced'
  });
  const messages = on(child, 'message', { close: ['exit'], signal: t.signal });
  t.after(async () => {
    await messages.return();
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill('SIGKILL');
      await exited;
    }
  });
  const send = message => child.stdin.write(JSON.stringify(message) + '\n');
  async function receive(matches) {
    for (;;) {
      const { value, done } = await messages.next();
      assert.equal(done, false, 'engine exited before sending the expected message');
      if (matches(value[0])) return value[0];
    }
  }
  async function tick(advance = 5000) {
    child.send({ advance });
    await receive(message => message?.type === 'test-tick');
  }
  let sequence = 0;
  async function heartbeat() {
    send({ type: 'watchdog-ping', sequence: ++sequence });
    await receive(message => message?.type === 'watchdog-pong' && message.sequence === sequence);
  }
  async function heartbeatTicks(count) {
    for (let n = 0; n < count; n++) {
      await heartbeat();
      await tick();
    }
  }
  return { child, send, receive, tick, heartbeat, heartbeatTicks };
}

test('the watchdog probe bypasses a paused analysis thread', { timeout: 3000 }, async t => {
  const { send, receive } = engineWithWatchdogClock(t);
  send({ type: 'diagnostics' });
  await receive(Buffer.isBuffer);
  send({ type: 'foreground', active: false });
  send({ type: 'diagnostics' });
  send({ type: 'watchdog-ping', sequence: 47 });
  const reply = await receive(message => message?.type === 'watchdog-pong');
  assert.equal(reply.sequence, 47);
  assert.ok(Number.isSafeInteger(reply.rss) && reply.rss > 0, 'sample engine RSS even while analysis is paused');
});

test('the watchdog engine exits after host probes stop on an open connection', { timeout: 4000 }, async t => {
  const { child, send, receive, tick } = engineWithWatchdogClock(t);
  send({ type: 'diagnostics' });
  await receive(Buffer.isBuffer);
  await tick(120_000);
  for (let i = 0; i < 5; i++) await tick();
  assert.equal(child.connected, true, 'a scheduling gap grants a fresh heartbeat window');
  const exited = once(child, 'exit', { signal: AbortSignal.timeout(1000) });
  child.send({ advance: 5000 });
  assert.deepEqual(await exited, [1, null]);
});

test('the watchdog host closes a silent child after thirty seconds', { timeout: 4000 }, async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'dynsight-silent-engine-'));
  await writeFile(path.join(directory, 'analysis-worker.cjs'), "process.stdin.on('data', () => {});");
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: 0 });
  const engine = new AnalysisProcess(directory);
  const errors = [];
  engine.on('error', error => errors.push(error));
  const exited = new Promise(resolve => engine.once('exit', resolve));
  t.after(async () => { await engine.terminate(); await rm(directory, { recursive: true, force: true }); });
  for (let i = 0; i < 5; i++) t.mock.timers.tick(5000);
  assert.equal(errors.length, 0);
  t.mock.timers.tick(5000);
  assert.equal(errors[0]?.code, 'ERR_DYNSIGHT_ENGINE_UNRESPONSIVE');
  await exited;
});

test('the watchdog ends a stalled relation transfer after foreground work and cancellation windows', { timeout: 5000 }, async t => {
  const { child, send, receive, heartbeat, heartbeatTicks } = engineWithWatchdogClock(t);
  send({ type: 'derive', id: 1, versions: [], analyzeCallbacks: false });
  await receive(message => Buffer.isBuffer(message) && deserialize(message).type === 'basic-ready');
  await heartbeatTicks(35);
  send({ type: 'foreground', active: false });
  await heartbeatTicks(50);
  assert.equal(child.connected, true, 'paused work can outlast both deadlines');

  send({ type: 'foreground', active: true });
  await heartbeatTicks(6);
  send({ type: 'foreground', active: false });
  await heartbeatTicks(40);
  assert.equal(child.connected, true, 'a hidden panel also suspends the cancellation grace');
  send({ type: 'foreground', active: true });
  await heartbeat();
  const exited = once(child, 'exit', { signal: AbortSignal.timeout(1000) });
  child.send({ advance: 5000 });
  assert.deepEqual(await exited, [1, null]);
  assert.equal((await receive(message => message?.code === 'ERR_DYNSIGHT_ANALYSIS_STALLED')).code,
    'ERR_DYNSIGHT_ANALYSIS_STALLED');
});

test('the watchdog gives a stopped relation request time to complete without another engine', { timeout: 4000 }, async t => {
  const { child, send, receive, heartbeatTicks } = engineWithWatchdogClock(t);
  send({ type: 'derive', id: 6, versions: [], analyzeCallbacks: false });
  await receive(message => Buffer.isBuffer(message) && deserialize(message).type === 'basic-ready');
  await heartbeatTicks(36);
  send({ type: 'transfer-ack', id: 6, accepted: true });
  const result = await receive(message => Buffer.isBuffer(message) && deserialize(message).id === 6);
  assert.equal(deserialize(result).result.stale, false);
  assert.equal(deserialize(result).result.cancelled, true, 'the host must know that detail analysis was interrupted');
  await heartbeatTicks(7);
  assert.equal(child.connected, true);
});

test('the watchdog identifies the stalled navigation request while analysis keeps responding',
  { skip: !SearchStore.supported, timeout: 5000 }, async t => {
    const store = SearchStore.temporary('portable');
    t.after(store.cleanup);
    const { child, send, receive, heartbeatTicks } = engineWithWatchdogClock(t, store.filename);
    const query = { view: { id: 'test', version: 0 }, operation: { kind: 'functions', text: 'target', limit: 10 } };
    send({ type: 'navigation', id: 1, ...query });
    send({ type: 'diagnostics' });
    await receive(Buffer.isBuffer);
    await heartbeatTicks(35);
    const exited = once(child, 'exit', { signal: AbortSignal.timeout(1000) });
    child.send({ advance: 5000 });
    assert.deepEqual(await exited, [1, null]);
    const error = await receive(message => message?.code === 'ERR_DYNSIGHT_NAVIGATION_STALLED');
    assert.deepEqual(error.stalledNavigation, query);
  });

for (const failure of ['heap exhaustion', 'unexpected exit']) {
  test(`a navigation reader's ${failure} reports the active query before the engine exits`,
    { skip: !SearchStore.supported, timeout: 8000 }, async t => {
      const store = SearchStore.temporary('portable');
      t.after(store.cleanup);
      const preload = 'data:text/javascript,' + encodeURIComponent(`
        import threads from 'node:worker_threads';
        if (threads.isMainThread) {
          threads.Worker = class extends threads.Worker {
            constructor(file, options) {
              if (options.workerData.navigationReader) options.resourceLimits = { maxOldGenerationSizeMb: 24 };
              super(file, options);
            }
          };
        } else if (threads.workerData.navigationReader) {
          threads.parentPort.once('message', () => {
            if (${JSON.stringify(failure)} === 'unexpected exit') process.exit(7);
            const retained = [];
            for (let i = 0; i < 1024; i++) retained.push(new Array(16384).fill(i));
            throw new Error('Navigation reader exceeded its test heap limit');
          });
        }
      `);
      const child = fork(path.resolve('dist/analysis-worker.cjs'), [path.dirname(store.filename), store.filename, '--navigation'], {
        execArgv: ['--import', preload], stdio: ['pipe', 'ignore', 'inherit', 'ipc'], serialization: 'advanced'
      });
      t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
      const failures = [];
      child.on('message', message => { if (message.error) failures.push(message); });
      const exited = once(child, 'exit', { signal: t.signal });
      const query = { view: { id: 'accepted', version: 3 }, operation: { kind: 'functions', text: 'first', limit: 10 } };
      child.stdin.write(JSON.stringify({ type: 'navigation', id: 1, ...query }) + '\n');
      child.stdin.write(JSON.stringify({ type: 'navigation', id: 2, ...query, operation: { ...query.operation, text: 'queued' } }) + '\n');
      const [code] = await exited;
      assert.ok(code > 0);
      if (failure === 'heap exhaustion') assert.equal(failures[0]?.code, 'ERR_WORKER_OUT_OF_MEMORY');
      assert.deepEqual(failures.map(error => error.stalledNavigation), [query]);
    });
}

test('the watchdog preserves the stalled navigation request when analysis expires on the same tick',
  { skip: !SearchStore.supported, timeout: 5000 }, async t => {
    const store = SearchStore.temporary('portable');
    t.after(store.cleanup);
    const { child, send, receive, heartbeatTicks } = engineWithWatchdogClock(t, store.filename);
    send({ type: 'derive', id: 1, versions: [], analyzeCallbacks: false });
    await receive(message => Buffer.isBuffer(message) && deserialize(message).type === 'basic-ready');
    // Navigation starts one cancellation grace period after the analysis request.
    await heartbeatTicks(6);
    const query = { view: { id: 'test', version: 0 }, operation: { kind: 'functions', text: 'target', limit: 10 } };
    send({ type: 'navigation', id: 2, ...query });
    await heartbeatTicks(35);
    const exited = once(child, 'exit', { signal: AbortSignal.timeout(1000) });
    child.send({ advance: 5000 });
    assert.deepEqual(await exited, [1, null]);
    const error = await receive(message => !!message?.code);
    assert.equal(error.code, 'ERR_DYNSIGHT_ANALYSIS_STALLED');
    assert.deepEqual(error.stalledNavigation, query);
  });

test('the watchdog counts work progress and does not renew a stalled request when queuing work', t => {
  const { WorkWatchdog } = requireTs('../src/engine-watchdog.ts', import.meta.url);
  let now = 0;
  t.mock.method(Date, 'now', () => now);
  const tracker = new WorkWatchdog(), cancellation = new Int32Array(new SharedArrayBuffer(4));
  tracker.start(1, cancellation);
  now = 170_000;
  tracker.progress();
  now = 180_000;
  assert.equal(tracker.expired(now), false);
  assert.equal(Atomics.load(cancellation, 0), 0);
  now = 349_999;
  tracker.start(2);
  now = 350_000;
  assert.equal(tracker.expired(now), false);
  assert.equal(Atomics.load(cancellation, 0), 1);
  now = 379_999;
  tracker.progress();
  assert.equal(tracker.expired(now), false);
  now = 380_000;
  assert.equal(tracker.expired(now), true, 'ordinary progress cannot extend the cancellation grace');
  tracker.complete(1);
  now = 559_999;
  assert.equal(tracker.expired(now), false, 'a completed request gives the next request a fresh window');
  now = 560_000;
  assert.equal(tracker.expired(now), true, 'a request without a cancellation flag expires immediately');
});

test('a paused native engine exits when its owning host is killed', { timeout: 10000 }, async t => {
  const spec = path.resolve('src/analysis-process.ts');
  const host = spawn(process.execPath, ['--input-type=module', '-e', `
    import { require as requireTs } from 'tsx/cjs/api';
    const { AnalysisProcess } = requireTs(${JSON.stringify(spec)}, import.meta.url);
    const child = new AnalysisProcess(${JSON.stringify(path.resolve('dist'))});
    child.on('error', error => { console.error(error); process.exit(1); });
    child.once('message', () => {
      child.postMessage({type: 'foreground', active: false});
      child.postMessage({type: 'diagnostics'});
      console.log(child.pid);
    });
    child.postMessage({type: 'diagnostics'});`], { stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => { if (host.exitCode === null && host.signalCode === null) host.kill('SIGKILL'); });
  const lines = createInterface({ input: host.stdout });
  const [line] = await once(lines, 'line', { signal: t.signal });
  const pid = Number(line);
  assert.ok(Number.isInteger(pid) && pid > 0);
  const exited = once(host, 'exit', { signal: t.signal });
  host.kill('SIGKILL');
  await exited;
  for (let attempt = 0; attempt < 100; attempt++) {
    try { process.kill(pid, 0); }
    catch (error) { assert.equal(error.code, 'ESRCH'); return; }
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.fail('the former host’s engine still has a running PID');
});

test('standalone Node engine preserves definition identity and callback evidence', { timeout: 15000 }, async t => {
  const store = SearchStore.supported ? SearchStore.temporary() : undefined;
  const index = new RelationIndex('paged', store);
  const engine = new AnalysisProcess(path.resolve('dist'), store?.filename, process.execPath);
  const messages = on(engine, 'message', { close: ['exit'], signal: t.signal });
  t.after(async () => {
    await messages.return();
    await engine.terminate();
    index.dispose();
    store?.cleanup();
  });

  async function request(input) {
    engine.postMessage(input);
    while (true) {
      const next = await messages.next();
      assert.equal(next.done, false, 'engine exited before replying');
      const [reply] = next.value;
      if (reply.id === input.id) {
        assert.equal(reply.error, undefined);
        return reply.result;
      }
      if (reply.requestId !== input.id) continue;
      if (reply.type === 'derived-file') index.update(reply.file);
      if (['basic-file', 'basic-ready', 'derived-file'].includes(reply.type)) {
        engine.postMessage({ type: 'transfer-ack', id: input.id, accepted: true });
      }
    }
  }

  const versions = [];
  for (const [uri, text] of sources) {
    const id = versions.length + 1;
    index.update(await request({ id, uri, text, skip: true }));
    versions.push([uri, id, -id]);
  }
  const result = await request({ type: 'derive', id: 4, versions, analyzeCallbacks: true });
  assert.equal(result.stale, false);
  assert.ok(!result.discarded);

  await t.test('each static reset has its own caller and navigates within its translation unit', () => {
    for (const [uri, name] of [[ctrl, 'priv_ctrl_done_init_bms_data'], [cmd, 'priv_try_finalize_stop']]) {
      const text = sources.get(uri);
      const [definition] = index.resolveAt(uri, text.indexOf('reset(void)'));
      assert.ok(definition?.definition);
      assert.deepEqual(index.resolveAt(uri, text.indexOf('reset();')).map(s => s.id), [definition.id]);
      assert.deepEqual(index.relations(definition.id, 'callers').map(g => [g.symbol.location.uri, g.name]), [[uri, name]]);
    }
  });

  await t.test('the external definition has exactly two direct callers at the expected sites', () => {
    const [definition] = index.resolveAt(data, sources.get(data).indexOf('product_task_data_initialize_bms_data'));
    const actual = index.relations(definition.id, 'callers').flatMap(group => group.sites.map(site =>
      [group.name, site.location.uri, site.location.start, site.ambiguous]));
    assert.deepEqual(actual.sort(), [
      ['priv_ctrl_done_init_bms_data', ctrl, sources.get(ctrl).indexOf('product_task_data_initialize_bms_data();'), false],
      ['priv_try_finalize_stop', cmd, sources.get(cmd).indexOf('product_task_data_initialize_bms_data();'), false]
    ]);
  });

  await t.test('callback sites distinguish a known assignment, two branch targets, and an unknown parameter', () => {
    const text = sources.get(cmd);
    const known = index.callbackAt(cmd, text.indexOf('handler();'));
    const branched = index.callbackAt(cmd, text.lastIndexOf('handler();'));
    const unknown = index.callbackAt(cmd, text.indexOf('supplied();'));
    assert.deepEqual(known.targets.map(s => s.name), ['completed']);
    assert.equal(known.incomplete, false);
    assert.deepEqual(branched.targets.map(s => s.name).sort(), ['completed', 'failed']);
    assert.deepEqual(unknown.targets, []);
    assert.equal(unknown.incomplete, true);

    const [owner] = index.resolveAt(cmd, text.indexOf('dispatch('));
    const candidates = index.relations(owner.id, 'callees').flatMap(group => group.sites
      .filter(site => site.location.start === branched.location.start && group.symbol?.kind === 'function')
      .map(site => [group.name, group.callKind, site.ambiguous]));
    assert.deepEqual(candidates.sort(), [['completed', 'inferred', true], ['failed', 'inferred', true]]);
  });
});

test('native function search passes waiting graphs without losing their replies', { skip: !SearchStore.supported, timeout: 10000 }, async t => {
  const { createAnalyzer } = requireTs('../src/analyzer.ts', import.meta.url);
  const parser = await createAnalyzer('dist/web-tree-sitter.wasm', 'dist/tree-sitter-c.wasm');
  const store = SearchStore.temporary('portable'), index = new RelationIndex('paged', store);
  const engine = new AnalysisProcess(path.resolve('dist'), store.filename, process.execPath, true);
  const replies = on(engine, 'message', { close: ['exit'], signal: t.signal });
  t.after(async () => { await replies.return(); await engine.terminate(); index.dispose(); store.cleanup(); });
  const uri = 'file:///popular-target.c';
  index.update(parser.analyze(uri, 'void popular_target(void){} void quick_lookup(void){}'));
  for (let n = 0; n < 48; n++) {
    index.update(parser.analyze(`file:///caller-${n}.c`, 'void popular_target(void); static void caller(void){' + 'popular_target();'.repeat(20) + '}'));
  }
  const target = index.findFunctions('popular_target', 1)[0];
  const graph = { kind: 'graph', root: { id: target.id, name: target.name, uri }, mode: 'callers', depth: 1,
    expanded: {}, filter: 'all', sort: 'name', includeFunctionArguments: false };
  const functions = { kind: 'functions', text: 'quick_lookup', limit: 1 };
  const send = (id, operation) => engine.postMessage({ type: 'navigation', id, view: index.navigationView, operation });
  send(1, functions);
  const warm = await replies.next();
  assert.equal(warm.value[0].id, 1);
  for (let id = 2; id <= 6; id++) send(id, graph);
  send(7, functions);
  const order = [];
  for (let n = 0; n < 6; n++) {
    const next = await replies.next();
    assert.equal(next.done, false);
    const [reply] = next.value;
    assert.equal(reply.error, undefined);
    if (reply.id === 7) assert.equal(reply.result.value[0]?.name, 'quick_lookup');
    else {
      const callers = reply.result.value.graph.root.children;
      assert.equal(callers.length, 1);
      assert.equal(callers[0].definitionCandidates.length, 48);
      assert.equal(new Set(callers[0].sites.map(site => site.id)).size, 48 * 20);
    }
    order.push(reply.id);
  }
  assert.deepEqual([...order].sort((a,b) => a-b), [2,3,4,5,6,7]);
  assert.ok(order.indexOf(7) < order.indexOf(6), 'the function search must pass queued graphs: ' + order.join(', '));
});

test('macOS analysis children use space-efficient allocation unless explicitly configured', { skip: process.platform !== 'darwin' }, async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'dynsight-engine-env-'));
  const previous = process.env.MallocSpaceEfficient;
  t.after(async () => {
    if (previous === undefined) delete process.env.MallocSpaceEfficient;
    else process.env.MallocSpaceEfficient = previous;
    await rm(directory, { recursive: true, force: true });
  });
  await writeFile(path.join(directory, 'analysis-worker.cjs'),
    "process.send(require('node:v8').serialize({ setting: process.env.MallocSpaceEfficient, args: process.execArgv }));");
  for (const choice of [undefined, '0']) {
    if (choice === undefined) delete process.env.MallocSpaceEfficient;
    else process.env.MallocSpaceEfficient = choice;
    const engine = new AnalysisProcess(directory);
    try {
      const [reply] = await once(engine, 'message', { signal: AbortSignal.timeout(3000) });
      assert.equal(reply.setting, choice ?? '1');
      assert.ok(reply.args.includes('--max-semi-space-size=16'));
      assert.ok(reply.args.includes('--heap-growing-percent=50'));
      assert.ok(!reply.args.some(arg => arg.startsWith('--max-old-space-size')));
      assert.equal(process.env.MallocSpaceEfficient, choice);
    } finally { await engine.terminate(); }
  }
});

test('an idle engine hands verified state to a fresh process while its public connection remains usable', { timeout: 7000 }, async t => {
  const assets = await mkdtemp(path.join(tmpdir(), 'dynsight-engine-retire-'));
  t.after(() => rm(assets, { recursive: true, force: true }));
  await writeFile(path.join(assets, 'analysis-worker.cjs'), `
    const { createInterface } = require('node:readline');
    const { serialize, deserialize } = require('node:v8');
    const fs = require('node:fs'), path = require('node:path');
    const saved = process.argv.find(v => v.startsWith('--resume-engine='));
    const mark = saved ? deserialize(fs.readFileSync(path.join(process.argv[2], saved.slice('--resume-engine='.length)))) : 'initial';
    if (saved) process.send({type:'checkpoint-ready'});
    createInterface({input:process.stdin}).on('line', line => {
      const m=JSON.parse(line);
      if (m.type==='watchdog-ping') return process.send({type:'watchdog-pong',sequence:m.sequence});
      if (m.type==='foreground') return;
      process.send(serialize({id:m.id,result:{pid:process.pid,mark,args:process.execArgv}}));
      if (m.type==='cache-save') {
        fs.writeFileSync(path.join(process.argv[2], 'checkpoint-'+process.pid),serialize('restored'));
        process.send({type:'engine-idle-checkpoint',sequence:1});
      }
    }).on('close',()=>process.exit());
    process.on('disconnect',()=>process.exit());
  `);
  const engine = new AnalysisProcess(assets, path.join(assets, 'db'), process.execPath, true);
  t.after(() => engine.terminate());
  const response = once(engine, 'message');
  engine.postMessage({ type: 'cache-save', id: 1 });
  const [{ result: first }] = await response;
  const deadline = Date.now() + 1800;
  while (engine.pid === first.pid && Date.now() < deadline) await new Promise(done => setTimeout(done, 15));
  const next = once(engine,'message');
  engine.postMessage({type:'derive',id:2});
  const [{ result: second }] = await next;
  assert.notEqual(second.pid, first.pid);
  assert.equal(second.mark, 'restored');
  if (process.platform === 'linux' && ['x64','arm64'].includes(process.arch))
    assert.ok(first.args.includes('--max-old-space-size=1824'));
  assert.deepEqual(second.args, first.args, 'checkpoint replacement must preserve the engine budget');
});

test('an edit arriving during idle handoff keeps the engine that accepted the edit', {timeout:7000}, async t => {
  const assets=await mkdtemp(path.join(tmpdir(), 'dynsight-engine-handoff-edit-'));
  t.after(()=>rm(assets,{recursive:true,force:true}));
  await writeFile(path.join(assets,'analysis-worker.cjs'),`
    const {serialize}=require('node:v8'), fs=require('node:fs'), path=require('node:path');
    if(process.argv.some(a=>a.startsWith('--resume-engine='))) {
      fs.writeFileSync(path.join(__dirname,'loading'),'');
      const timer=setInterval(()=>{if(fs.existsSync(path.join(__dirname,'continue'))){clearInterval(timer);process.send({type:'checkpoint-ready'});}},10);
    }
    let edits=0;
    require('node:readline').createInterface({input:process.stdin}).on('line',s=>{
      const m=JSON.parse(s);
      if(m.type==='watchdog-ping')return process.send({type:'watchdog-pong',sequence:m.sequence});
      if(m.type==='foreground')return;
      if(m.type==='edit')edits++;
      process.send(serialize({id:m.id,result:{pid:process.pid,edits}}));
      if(m.type==='cache-save')process.send({type:'engine-idle-checkpoint',sequence:1});
    }).on('close',()=>process.exit());
    process.on('disconnect',()=>process.exit());
  `);
  const engine=new AnalysisProcess(assets,path.join(assets,'db'),process.execPath,true);
  t.after(()=>engine.terminate());
  async function req(type,id){const answer=once(engine,'message');engine.postMessage({type,id});return (await answer)[0].result;}
  const first=await req('cache-save',1);
  const until=Date.now()+1500;
  while(Date.now()<until && !await readFile(path.join(assets,'loading')).then(()=>true,()=>false)) await new Promise(done=>setTimeout(done,10));
  await readFile(path.join(assets,'loading'));
  assert.equal((await req('edit',2)).edits,1);
  await writeFile(path.join(assets,'continue'),'');
  await new Promise(done=>setTimeout(done,100));
  assert.deepEqual(await req('derive',3),{pid:first.pid,edits:1});
});
