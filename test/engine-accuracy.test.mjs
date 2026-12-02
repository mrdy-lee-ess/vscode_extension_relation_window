import assert from 'node:assert/strict';
import { fork, spawn } from 'node:child_process';
import { once, on } from 'node:events';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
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
    assert.deepEqual(await query(snapshot, { kind: 'selection', uri: ctrl, key: ctrl, offset }), { stale: true });
    assert.deepEqual(await query(source.navigationView, { kind: 'selection', uri: ctrl, key: ctrl, offset }), { value: { candidates: [] } });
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
    else assert.equal(reply.result.value.graph.root.children.length, 48);
    order.push(reply.id);
  }
  assert.deepEqual([...order].sort((a,b) => a-b), [2,3,4,5,6,7]);
  assert.ok(order.indexOf(7) < order.indexOf(6), 'the function search must pass queued graphs: ' + order.join(', '));
});
