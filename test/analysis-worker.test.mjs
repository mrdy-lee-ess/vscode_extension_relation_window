import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { fork } from 'node:child_process';
import { deserialize } from 'node:v8';
import { inflateRawSync } from 'node:zlib';
import path from 'node:path';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';

function sendCommand(child, message) {
  child.stdin.write(JSON.stringify(message) + '\n');
}

function snapshot(worker, accept = () => true) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { worker.off('message', listener); reject(new Error('No diagnostic response')); }, 3000);
    const listener = message => {
      if (message.type !== 'diagnostics' || !accept(message.diagnostics)) return;
      clearTimeout(timer); worker.off('message', listener); resolve(message.diagnostics);
    };
    worker.on('message', listener); worker.postMessage({ type: 'diagnostics' });
  });
}

test('large inputs use the current heap allowance and leave the worker usable after refusal', async t => {
  const worker = new Worker(path.resolve('dist/analysis-worker.cjs'), { workerData: { assets: path.resolve('dist') },
    resourceLimits: { maxOldGenerationSizeMb: 128 } });
  t.after(() => worker.terminate());
  function request(data) {
    return new Promise(resolve => {
      function onMessage(msg) {
        if (msg.id === data.id) { worker.off('message', onMessage); resolve(msg); }
      }
      worker.on('message', onMessage);
      worker.postMessage(data);
    });
  }
  const parse = (id, text, uri = 'file:///device.h') => request({ id, uri, text, skip: true });
  assert.match((await parse(1, ' '.repeat(2_100_000))).error ?? '', /memory budget/);
  const refused = await snapshot(worker);
  assert.equal(refused.phase, 'idle');
  assert.ok(refused.phases.sources.after);
  assert.equal(refused.firstLimit.phase, 'sources');
  assert.deepEqual((await snapshot(worker)).firstLimit, refused.firstLimit, 'refresh preserves a failed run');
  assert.match((await parse(2, ' '.repeat(8_000_001))).error ?? '', /8,000,000 character/);
  const uri = 'file:///small.h';
  assert.equal((await parse(3, '#define SMALL 1', uri)).result.symbols[0].name, 'SMALL');
  const derive = { type: 'derive', versions: [[uri, 3, -3]] };
  assert.ok((await request({ id: 4, ...derive })).result);
  const partial = await snapshot(worker);
  assert.equal(partial.run, refused.run, 'one failed input must not split a rebuild into multiple runs');
  assert.deepEqual(partial.firstLimit, refused.firstLimit);
  assert.deepEqual(partial.phases.sources.before, refused.phases.sources.before);
  assert.ok(partial.phases.transfer.after);
  assert.equal(partial.counts.files, 1);
  assert.ok((await request({ id: 5, ...derive })).result);
  const retry = await snapshot(worker);
  assert.notEqual(retry.run, partial.run);
  assert.equal(retry.firstLimit, undefined);
});

test('rejecting a cancelled basic transfer cannot leave stale diagnostics after an independent edit', { timeout: 5000 }, async t => {
  const assets = path.resolve('dist');
  const worker = new Worker(path.join(assets, 'analysis-worker.cjs'), { workerData: { isolated: true, assets } });
  t.after(() => worker.terminate());
  const first = 'file:///registrations.c', other = 'file:///independent.c';
  const rejected = [], retried = [];
  worker.on('message', envelope => {
    if (!envelope.bytes) return;
    const message = deserialize(envelope.bytes);
    if (!['basic-file', 'basic-ready', 'derived-file'].includes(message.type)) return;
    const accepted = message.requestId !== 3;
    if (message.file?.uri === first) (accepted ? retried : rejected).push(message.file);
    worker.postMessage({ type: 'transfer-ack', id: message.requestId, accepted });
  });
  const request = data => new Promise(resolve => {
    const receive = envelope => {
      if (!envelope.bytes) return;
      const message = deserialize(envelope.bytes);
      if (message.id !== data.id) return;
      worker.off('message', receive);
      resolve(message.result);
    };
    worker.on('message', receive);
    worker.postMessage(data);
  });
  assert.ok(await request({ id: 1, uri: first, text: 'void run(void){}', skip: true }));
  assert.ok(await request({ id: 2, uri: other, text: 'int unrelated=1;', skip: true }));
  const cancellation = new SharedArrayBuffer(4);
  Atomics.store(new Int32Array(cancellation), 0, 1);
  const interrupted = await request({ id: 3, type: 'derive', versions: [[first, 1, -1], [other, 2, -2]], cancellation });
  assert.equal(interrupted.discarded, true);
  assert.ok(rejected.some(file => file.callbackDiagnostics?.some(detail => detail.kind === 'cancelled')));

  assert.ok(await request({ id: 4, uri: other, text: 'int unrelated=2;', skip: true }));
  const next = await request({ id: 5, type: 'derive', versions: [[first, 1, -1], [other, 4, -4]], buildPending: true });
  assert.equal(next.stale, false);
  assert.equal(next.discarded, undefined);
  assert.ok(retried.every(file => !file.callbackDiagnostics?.some(detail => detail.kind === 'cancelled')));
});

test('cancelling archived inputs reports the build epoch to the host', { timeout: 6000 }, async t => {
  const scratch = await mkdtemp(path.join(tmpdir(), 'dynsight-cancelled-archive-'));
  const referenceDirectory = path.join(scratch, 'pages');
  await mkdir(referenceDirectory);
  const assets = path.resolve('dist');
  const worker = new Worker(path.join(assets, 'analysis-worker.cjs'), {
    workerData: { isolated: true, assets, scratch, referenceDirectory }
  });
  t.after(async () => { await worker.terminate(); await rm(scratch, { recursive: true, force: true }); });
  const uri = 'file:///archived.c', versions = [[uri, 2, -2]];
  const request = data => new Promise(resolve => {
    const receive = envelope => {
      if (!envelope.bytes) return;
      const message = deserialize(envelope.bytes);
      if (message.type === 'derived-file') versions[0][2] = message.stamp;
      if (['basic-file', 'basic-ready', 'derived-file'].includes(message.type))
        worker.postMessage({ type: 'transfer-ack', id: message.requestId, accepted: true });
      if (message.id === data.id) { worker.off('message', receive); resolve(message.result); }
    };
    worker.on('message', receive);
    worker.postMessage(data);
  });
  await request({ id: 1, type: 'cache-init', directory: path.join(scratch, 'cache'), key: 'archive' });
  assert.ok(await request({ id: 2, uri, text: 'void run(void){}', skip: true }));
  assert.equal((await request({ id: 3, type: 'derive', versions })).stale, false);
  assert.equal((await request({ id: 4, type: 'cache-save', versions })).saved, true);
  const buildEpoch = { profileId: 'selected', fingerprint: 'profile', contextRevision: 1, sourceRevision: 1 };
  const cancellation = new SharedArrayBuffer(4);
  Atomics.store(new Int32Array(cancellation), 0, 1);
  const result = await request({ id: 5, type: 'derive', versions, buildPending: true, buildEpoch, cancellation });
  assert.equal(result.cancelled, true);
  assert.deepEqual(result.buildEpoch, buildEpoch);
});

test('build preprocessing failures close their checkpoint and retries start a separate run', async t => {
  const worker = new Worker(path.resolve('dist/analysis-worker.cjs'), { workerData: { assets: path.resolve('dist') } });
  t.after(() => worker.terminate());
  const request = data => new Promise(resolve => {
    const receive = message => {
      if (message.id !== data.id) return;
      worker.off('message', receive);
      resolve(message);
    };
    worker.on('message', receive); worker.postMessage(data);
  });
  const uri = 'file:///project/main.c';
  const relation = { type: 'derive', versions: [[uri, 1, -1]] };
  await request({ id: 1, uri, text: 'void run(void){}', skip: true });
  assert.ok((await request({ id: 2, ...relation })).result);
  const complete = await snapshot(worker);
  assert.ok(complete.phases.transfer.after);
  const buildProfile = { id: 'p', fingerprint: 'bad-metadata', entry: { rootUri: 'file:///project' },
    units: [{ membership: 'included', sourceUri: 'invalid URI' }] };
  assert.match((await request({ id: 3, ...relation, buildProfile })).error, /Invalid URL/);
  const failed = await snapshot(worker);
  assert.notEqual(failed.run, complete.run);
  assert.equal(failed.phase, 'idle');
  assert.ok(failed.phases.build.after);
  assert.equal(failed.phases.transfer, undefined);
  assert.equal(failed.phases.callbacks, undefined);
  assert.deepEqual(failed.counts, complete.counts);
  assert.ok((await request({ id: 4, ...relation })).result);
  const retry = await snapshot(worker);
  assert.notEqual(retry.run, failed.run);
  assert.equal(retry.phase, 'idle');
  assert.equal(retry.phases.build, undefined);
  assert.deepEqual(retry.counts, complete.counts);
});

test('disk analysis decodes the Korean Windows code page and indexes BOM files at editor offsets', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'dynsight-encoding-'));
  const worker = new Worker(path.resolve('dist/analysis-worker.cjs'), { workerData: { assets: path.resolve('dist') } });
  t.after(async () => { await worker.terminate(); await rm(dir, { recursive: true, force: true }); });
  const fixture = '// 한글 주석 똠\nint legacy_var;\n';
  const euckr = path.join(dir, 'legacy.c'), utf16 = path.join(dir, 'wide.c'), utf8 = path.join(dir, 'utf8.c'), split = path.join(dir, 'split.c');
  const bomSource = 'int legacy_var; // 한글\n';
  await writeFile(euckr, Buffer.concat([Buffer.from('2f2f20c7d1b1db20c1d6bcae208c630a', 'hex'), Buffer.from('int legacy_var;\n')]));
  await writeFile(utf16, Buffer.from('\uFEFF' + bomSource, 'utf16le'));
  await writeFile(utf8, Buffer.from('\uFEFF' + bomSource, 'utf8'));
  const prefix = '// ' + 'a'.repeat(65_532);
  await writeFile(split, Buffer.concat([Buffer.from(prefix), Buffer.from('8c63', 'hex'), Buffer.from('\nint legacy_var;\n')]));
  for (const [id, file, encoding, text] of [[1, euckr, 'euckr', fixture], [2, utf16, 'utf8', bomSource],
    [3, split, 'euckr', prefix + '똠\nint legacy_var;\n'], [4, utf8, 'euckr', bomSource]]) {
    const result = await new Promise((resolve, reject) => {
      const receive = reply => {
        if (reply.id !== id) return;
        worker.off('message', receive);
        if (reply.error) reject(new Error(reply.error)); else resolve(reply.result);
      };
      worker.on('message', receive);
      worker.postMessage({ type: 'analyze-disk', id, uri: pathToFileURL(file).href, encoding, skip: true });
    });
    const symbol = result.symbols[0];
    assert.equal(symbol?.name, 'legacy_var');
    assert.equal(symbol.location.start, text.indexOf('legacy_var'));
    assert.equal(symbol.location.column, 4);
    assert.equal(result.text, text);
  }
});

test('basic-only navigation publishes macro and callback facts once without worker-only tables', async t => {
  const worker = new Worker(path.resolve('dist/analysis-worker.cjs'), { workerData: { assets: path.resolve('dist') } });
  t.after(() => worker.terminate());
  let registrationPasses = 0;
  worker.on('message', message => {
    if (message.type === 'callback-progress' && message.progress.stage === 'registrations' &&
        message.progress.outcome === 'completed') registrationPasses++;
  });
  const request = data => new Promise((resolve, reject) => {
    const receive = message => {
      if (message.id !== data.id) return;
      worker.off('message', receive);
      if (message.error) reject(new Error(message.error)); else resolve(message.result);
    };
    worker.on('message', receive); worker.postMessage(data);
  });
  const uri = 'file:///projection.c', text = '#define VALUE 1\ntypedef void (*CB)(void); void target(void){} void take(CB); static CB cb=target; int get(void){take(target); cb(); return VALUE;}';
  const raw = await request({ id: 1, uri, text, skip: true, expandMacros: false, propagateCallbacks: false });
  const derived = await request({ id: 2, type: 'derive', versions: [[uri, 1, -1]], analyzeCallbacks: false });
  for (const file of [raw, ...derived.files]) {
    assert.equal(file.preprocessor, undefined, 'preprocessor timeline belongs to the worker');
    assert.equal(file.functions, undefined, 'function body ranges belong to the worker');
    assert.equal(file.text, text);
  }
  assert.equal(registrationPasses, 1, 'basic-only projects resolve registrations once');
  assert.ok(derived.files[0].callbackRegistrations.some(registration => registration.name === 'target'));
  assert.ok(derived.files[0].functionArguments.some(argument => argument.name === 'target'));
  assert.ok(derived.files[0].references.some(ref => ref.name === 'VALUE' && ref.macroIds?.length));
});


test('isolated worker commits search keys to the host database before publishing the file', { skip: !process.getBuiltinModule?.('node:sqlite') }, async t => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { DatabaseSync } = await import('node:sqlite');
  const dir = mkdtempSync(path.join(tmpdir(), 'dynsight-worker-search-')), filename = path.join(dir,'search.sqlite');
  const child = fork(path.resolve('dist/analysis-worker.cjs'), [dir, filename], { serialization:'advanced', stdio:['pipe','ignore','inherit','ipc'] });
  const closed = new Promise(resolve => child.once('close',resolve));
  t.after(async () => { child.kill(); await closed; rmSync(dir,{recursive:true,force:true}); });
  const response = new Promise((resolve,reject) => {
    child.once('error',reject);
    child.on('message',bytes => { const reply=deserialize(bytes); if(reply.id===1) resolve(reply); });
  });
  sendCommand(child, {id:1,uri:'file:///caller.c',text:'void f(void){} void run(void){f();}',skip:true});
  const {result,error} = await response;
  assert.equal(error,undefined);
  assert.ok(result.navigation?.search, 'host needs a committed disk revision');
  assert.equal(result.navigation.keys,undefined);
  const db = new DatabaseSync(filename,{readOnly:true});
  try { assert.deepEqual(db.prepare('SELECT name FROM rows WHERE rev=? AND folded IS NOT NULL ORDER BY pos').all(result.navigation.search.id).map(r=>r.name),['f','run']); }
  finally { db.close(); }
});

test('isolated transport sends large navigation tables as compressed pages with searchable keys', async t => {
  const child = fork(path.resolve('dist/analysis-worker.cjs'), [], { serialization: 'advanced', stdio: ['pipe', 'ignore', 'inherit', 'ipc'] });
  const closed = new Promise(resolve => child.once('close', resolve));
  t.after(async () => { child.kill(); await closed; });
  const uri = 'file:///source/' + 'deep-directory/'.repeat(8) + 'many.c';
  const reply = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.on('message', bytes => {
      const message = deserialize(bytes);
      if (message.id === 1) resolve({ file: message.result, bytes: bytes.length });
    });
  });
  sendCommand(child, { id: 1, uri, text: 'void target(void){} void run(void){' + 'target();'.repeat(1000) + '}', skip: true });
  const { file, bytes } = await reply;
  assert.ok(file.navigation, 'large tables must be encoded before they enter the extension host');
  assert.equal(file.references.length, 0);
  assert.ok(bytes < 100_000, 'compressed records and lookup keys, received ' + bytes + ' bytes');
  const keys = deserialize(inflateRawSync(file.navigation.keys));
  assert.equal(keys.references.filter(ref => ref.name === 'target' && ref.kind === 'call').length, 1000);
  const basic = new Promise(resolve => child.on('message', bytes => {
    const message = deserialize(bytes);
    if (message.type === 'basic-file') resolve(message.file);
    if (['basic-file','basic-ready','derived-file'].includes(message.type)) sendCommand(child, { type: 'transfer-ack', id: 2, accepted: true });
  }));
  sendCommand(child, { type: 'derive', id: 2, versions: [[uri, 1, -1]], analyzeCallbacks: false });
  assert.ok((await basic).navigation, 'large basic results must replace pages without inflating the old file in the host');
});

test('a host retaining its input can parse without receiving another copy of the source', { timeout: 10000 }, async t => {
  const child = fork(path.resolve('dist/analysis-worker.cjs'), [], { serialization: 'advanced', stdio: ['pipe', 'ignore', 'inherit', 'ipc'] });
  const closed = new Promise(resolve => child.once('close', resolve));
  t.after(async () => { child.kill(); await closed; });
  const text = '/*' + 'source-padding '.repeat(20000) + '*/\nint kept(void){return 42;}';
  async function parse(id, reuseSourceText) {
    const response = new Promise(resolve => {
      const receive = bytes => {
        const reply = deserialize(bytes);
        if (reply.id !== id) return;
        child.off('message', receive); resolve({ ...reply, size: bytes.length });
      };
      child.on('message', receive);
    });
    sendCommand(child, { id, uri: 'file:///large-comment.c', text, skip: true, reuseSourceText });
    return response;
  }
  const full = await parse(1, false), compact = await parse(2, true);
  assert.equal(full.result.text, text);
  assert.equal(compact.result.text, '');
  assert.deepEqual({ ...compact.result, text }, full.result);
  assert.ok(full.size - compact.size >= Buffer.byteLength(text));
});

test('a foreground checkpoint holds a queued source request until the worker is resumed', async () => {
  const foreground = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
  const worker = new Worker(path.resolve('dist/analysis-worker.cjs'), { workerData: { assets: path.resolve('dist'), foreground: foreground.buffer } });
  try {
    let completed = false;
    const result = new Promise((resolve, reject) => {
      worker.once('error', reject);
      worker.on('message', message => {
        if (message.id !== 1) return;
        completed = true; message.error ? reject(new Error(message.error)) : resolve(message.result);
      });
    });
    worker.postMessage({ id: 1, uri: 'file:///foreground.c', text: 'void foreground(void){}', skip: true });
    await new Promise(resolve => setTimeout(resolve, 150));
    assert.equal(completed, false);
    Atomics.store(foreground, 0, 1); Atomics.notify(foreground, 0);
    assert.equal((await result).symbols[0].name, 'foreground');
  } finally { await worker.terminate(); }
});

test('the isolated worker waits for the host before transferring another result file', { timeout: 15000 }, async t => {
  const child = fork(path.resolve('dist/analysis-worker.cjs'), [], { serialization: 'advanced', stdio: ['pipe', 'ignore', 'inherit', 'ipc'] });
  const closed = new Promise(resolve => child.once('close', resolve));
  t.after(async () => { child.kill(); await closed; });
  const pending = new Map(), transfers = [];
  let serial = 0, hold = true, reportFirst;
  const first = new Promise(resolve => { reportFirst = resolve; });
  child.on('message', bytes => {
    const message = Buffer.isBuffer(bytes) ? deserialize(bytes) : bytes;
    if (message.type === 'derived-file') {
      transfers.push({ uri: message.file.uri, size: bytes.length });
      reportFirst(message);
      if (hold) return;
    }
    if (['basic-file', 'basic-ready', 'derived-file'].includes(message.type)) {
      sendCommand(child, { type: 'transfer-ack', id: message.requestId, accepted: true });
    }
    const job = pending.get(message.id);
    if (!job) return;
    pending.delete(message.id);
    if (message.error) job.reject(new Error(message.error)); else job.resolve({ result: message.result, size: bytes.length });
  });
  const ask = input => {
    const id = ++serial;
    const promise = new Promise((resolve, reject) => { pending.set(id, { resolve, reject }); sendCommand(child, { ...input, id }); });
    return { id, promise };
  };
  const versions = [];
  const parse = async (uri, text) => {
    const job = ask({ uri, text, skip: true, expandMacros: false, propagateCallbacks: false });
    await job.promise;
    versions.push([uri, job.id, -job.id]);
  };
  await parse('file:///target.c', 'void target(void){}');
  const fileCount = 12, padding = '/*' + 'padding '.repeat(14_000) + '*/\n';
  for (let n = 0; n < fileCount; n++) await parse(`file:///caller-${n}.c`, padding + `void target(void);void run_${n}(void){target();}`);
  const input = { type: 'derive', versions, analyzeCallbacks: false };
  const task = ask(input);
  const message = await Promise.race([first, task.promise.then(() => undefined)]);
  assert.equal(message?.type, 'derived-file');
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(transfers.length, 1);
  sendCommand(child, { type: 'transfer-ack', id: task.id, accepted: false });
  assert.equal((await task.promise).result.discarded, true);
  assert.equal(transfers.length, 1);

  transfers.length = 0; hold = false;
  const { result, size } = await ask(input).promise;
  assert.equal(result.stale, false);
  assert.equal(result.files, undefined);
  assert.equal(transfers.length, fileCount);
  assert.equal(new Set(transfers.map(file => file.uri)).size, fileCount);
  assert.ok(Math.max(size, ...transfers.map(file => file.size)) < 150_000);
});

test('a saved source edit reuses unrelated consumers of shared types and token-pasting macros', async () => {
  const worker = new Worker(path.resolve('dist/analysis-worker.cjs'), { workerData: { assets: path.resolve('dist') } });
  const pending = new Map(), progress = []; let serial = 0;
  worker.on('message', message => {
    if (message.type === 'callback-progress') progress.push(message.progress);
    const job = pending.get(message.id); if (!job) return;
    pending.delete(message.id); message.error ? job.reject(new Error(message.error)) : job.resolve(message.result);
  });
  worker.on('error', error => { for (const job of pending.values()) job.reject(error); pending.clear(); });
  const request = message => {
    const id = ++serial;
    return { id, promise: new Promise((resolve, reject) => { pending.set(id, { resolve, reject }); worker.postMessage({ ...message, id }); }) };
  };
  const sources = [
    ['file:///shared.h', 'typedef void(*CB)(void);\n#define JOIN(a,b) a##b\n'],
    ['file:///alpha.c', '#include "shared.h"\nvoid alpha(void){CB cb=JOIN(alpha,_target);cb();}'],
    ['file:///beta.c', '#include "shared.h"\nstatic void beta_target(void){}void beta(void){CB cb=beta_target;cb();}'],
    ['file:///targets.c', 'void alpha_target(void){}']
  ];
  const versions = [];
  const parse = async (uri, text) => {
    const job = request({ uri, text, skip: true }); await job.promise;
    const at = versions.findIndex(row => row[0] === uri);
    if (at < 0) versions.push([uri, job.id, -job.id]); else versions[at] = [uri, job.id, -job.id];
  };
  const derive = async () => {
    const result = await request({ type: 'derive', versions }).promise;
    for (const [uri, stamp] of result.versions) versions.find(row => row[0] === uri)[2] = stamp;
    return result;
  };
  try {
    for (const source of sources) await parse(...source);
    await derive(); progress.length = 0;
    await parse(sources[1][0], sources[1][1].replace('cb();', 'cb();int edited=1;'));
    const next = await derive();
    assert.ok(next.files.some(file => file.uri === sources[1][0]));
    assert.equal(next.files.some(file => file.uri === sources[2][0]), false, 'unrelated results retain their acknowledged Worker stamp');
    assert.ok(progress.length);
    assert.ok(progress.every(sample => sample.functionsTotal <= 2), 'basic and detailed passes analyze only the changed file and its context');
    assert.equal(progress.some(sample => /beta/.test(sample.symbol ?? '')), false);
    const alpha = next.files.find(file => file.uri === sources[1][0]);
    assert.ok(alpha.references.some(ref => ref.callKind === 'inferred' && ref.name === 'alpha_target' && ref.targetId.startsWith('file:///targets.c#')));
  } finally { await worker.terminate(); }
});

test('Worker applies macro folder policy without removing raw calls or unchecked header definitions', async () => {
  const worker = new Worker(path.resolve('dist/analysis-worker.cjs'), { workerData: { assets: path.resolve('dist') } });
  let serial = 0; const pending = new Map();
  worker.on('message', message => {
    const request = pending.get(message.id); pending.delete(message.id);
    if (message.error) request?.reject(new Error(message.error)); else request?.resolve(message.result);
  });
  worker.on('error', error => { for (const request of pending.values()) request.reject(error); pending.clear(); });
  const request = data => {
    const id = ++serial;
    return { id, promise: new Promise((resolve, reject) => { pending.set(id, { resolve, reject }); worker.postMessage({ ...data, id }); }) };
  };
  try {
    const versions = [];
    const sources = [
      ['file:///SDK/api.h', '#define CALL() target()\nvoid target(void);', false],
      ['file:///App/main.c', '#include "../SDK/api.h"\nvoid app(void){CALL();}', true],
      ['file:///SDK/vendor.c', '#include "api.h"\nvoid cb(void){}void svc(void (*)(void));void vendor(void){CALL();target();svc(cb);void(*p)(void)=cb;p();}', false]
    ];
    const actual = new Map();
    const parse = async (uri, text, expandMacros) => {
      const job = request({ uri, text, skip: true, expandMacros }); actual.set(uri, await job.promise);
      const previous = versions.findIndex(entry => entry[0] === uri);
      if (previous < 0) versions.push([uri, job.id, -job.id]); else versions[previous] = [uri, job.id, -job.id];
    };
    const derive = async () => {
      const result = await request({ type: 'derive', versions }).promise;
      for (const file of result.files) actual.set(file.uri, file);
      for (const [uri, stamp] of result.versions) versions.find(entry => entry[0] === uri)[2] = stamp;
      return result;
    };
    for (const source of sources) await parse(...source);
    await derive();
    const measured = await snapshot(worker);
    assert.ok(measured, 'Worker emits photographable memory measurements');
    assert.ok(measured.sample.heapUsed > 0 && measured.sample.heapLimit > measured.sample.heapUsed);
    assert.equal(measured.phase, 'idle');
    assert.deepEqual(Object.keys(measured.phases), ['sources', 'macros', 'callbacks', 'transfer']);
    assert.equal(measured.counts.files, 3);
    assert.equal(measured.counts.macroFiles, 1);
    assert.equal(measured.counts.sourceChars, sources.reduce((n, source) => n + source[1].length, 0));
    assert.ok(measured.peakHeap >= measured.sample.heapUsed);
    assert.equal(measured.firstLimit, undefined);
    assert.ok(actual.get(sources[1][0]).references.some(ref => ref.name === 'target' && ref.expansion));
    const vendor = actual.get(sources[2][0]);
    assert.equal(vendor.expandMacros, false);
    assert.equal(vendor.references.some(ref => ref.expansion), false);
    assert.ok(vendor.references.some(ref => ref.name === 'target' && ref.kind === 'call'));
    assert.ok(vendor.references.some(ref => ref.name === 'cb' && ref.callKind === 'inferred'));
    assert.deepEqual(vendor.functionArguments.map(ref => ref.name), ['cb']);
    assert.equal((await derive()).files.length, 0, 'acknowledged policy results remain cached');
    await parse(sources[2][0], sources[2][1], true); await derive();
    assert.ok(actual.get(sources[2][0]).references.some(ref => ref.expansion));
    await parse(...sources[2]); await derive();
    assert.equal(actual.get(sources[2][0]).references.some(ref => ref.expansion), false, 'turning expansion off clears old derived calls');
    await parse(sources[0][0], '#define CALL() changed()\nvoid changed(void);', false); await derive();
    const app = actual.get(sources[1][0]);
    assert.ok(app.references.some(ref => ref.name === 'changed' && ref.expansion));
    assert.equal(app.references.some(ref => ref.name === 'target' && ref.expansion), false);
    const edited = await snapshot(worker);
    assert.equal(edited.counts.files, 3, 'editing files does not accumulate counters');
    assert.notEqual(edited.run, measured.run);
    worker.postMessage({ type: 'reset' });
    const reset = await snapshot(worker, value => value.run !== edited.run);
    assert.notEqual(reset.run, edited.run);
    assert.equal(reset.counts.files, 0);
    assert.deepEqual(reset.phases, {}, 'a rebuild starts a new diagnostic session');
  } finally { await worker.terminate(); }
});

for (const youngGenerationSize of [undefined, 192]) test(`independent macro growth yields partial function arguments with a ${youngGenerationSize ?? 'default'} MiB young-generation limit`, async () => {
  const worker = new Worker(path.resolve('dist/analysis-worker.cjs'), {
    workerData: { assets: path.resolve('dist') },
    resourceLimits: { maxOldGenerationSizeMb: 128, maxYoungGenerationSizeMb: youngGenerationSize }
  });
  const diagnostics = [];
  worker.on('message', message => { if (message.type === 'diagnostics') diagnostics.push(message.diagnostics); });
  let serial = 0; const pending = new Map();
  worker.on('message', message => {
    const request = pending.get(message.id); pending.delete(message.id);
    if (message.error) request?.reject(new Error(message.error)); else request?.resolve(message.result);
  });
  worker.on('error', error => { for (const request of pending.values()) request.reject(error); pending.clear(); });
  const request = data => {
    const id = ++serial;
    return { id, promise: new Promise((resolve, reject) => { pending.set(id, { resolve, reject }); worker.postMessage({ ...data, id }); }) };
  };
  let timer;
  try {
    const definitions=Array.from({length:5},(_,n)=>`#if BOARD${n}\n#define M${n}(x) foo(x)\n#else\n#define M${n}(x) bar(x)\n#endif\n`).join('');
    const sources = [['file:///api.h', definitions+'void foo(int);void bar(int);void svc(void (*)(void));\n']];
    const calls=Array.from({length:5},(_,n)=>`M${n}(0);`).join('').repeat(100);
    for (let n = 0; n < 20; n++) sources.push([`file:///source${n}.c`, `#include "api.h"\nvoid cb${n}(void){}void run${n}(void){${calls}svc(cb${n});}`]);
    const versions = [];
    for (const [uri, text] of sources) {
      const job = request({ uri, text, skip: true }); await job.promise;
      versions.push([uri, job.id, -job.id]);
    }
    const result = await Promise.race([
      request({ type: 'derive', versions }).promise,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Memory-limited analysis did not finish')), 20000); })
    ]);
    assert.ok(result.files.some(file => file.issues.some(issue => /memory budget/.test(issue))));
    for (let n = 0; n < 20; n++) assert.ok(result.files.find(file => file.uri === `file:///source${n}.c`).functionArguments?.some(ref => ref.name === `cb${n}`), 'literal callback arguments survive partial analysis');
    assert.ok(result.files.some(file => file.functionArguments?.some(ref => ref.inference?.incomplete)));
    assert.ok(result.files.every(file => !file.argumentPrograms));
    const incident = diagnostics.find(sample => sample.firstLimit)?.firstLimit;
    assert.ok(incident, 'capture the actual first memory-budget detection before the result arrives');
    assert.ok(incident.sample.heapUsed > incident.sample.heapLimit * 0.6);
    assert.ok(['macros', 'callbacks'].includes(incident.phase));
    assert.ok(diagnostics.every(sample => Object.keys(sample.phases).length <= 4), 'diagnostics history stays bounded');
    assert.ok(diagnostics.every(sample => JSON.stringify(sample).length < 10000), 'measurements never copy source or reference arrays');
    assert.deepEqual((await snapshot(worker)).firstLimit, incident, 'refresh preserves the incident even after memory is reclaimed');
    const next = await request({ uri: 'file:///next.c', text: 'void next(void){}', skip: true }).promise;
    assert.ok(next.symbols.some(symbol => symbol.name === 'next'), 'the Worker still accepts source changes');
    const fresh = await snapshot(worker);
    assert.equal(fresh.firstLimit, undefined);
    assert.deepEqual(Object.keys(fresh.phases), ['sources'], 'edits do not mix old and new checkpoints');
    assert.equal(fresh.counts.files, sources.length + 1);
  } finally { clearTimeout(timer); await worker.terminate(); }
});

test('repeated empty includes cannot block following source analysis in the Worker', async () => {
  const worker = new Worker(path.resolve('dist/analysis-worker.cjs'), { workerData: { assets: path.resolve('dist') } });
  let serial = 0;
  const pending = new Map();
  worker.on('message', message => {
    const request = pending.get(message.id); pending.delete(message.id);
    if (message.error) request?.reject(new Error(message.error)); else request?.resolve(message.result);
  });
  const request = data => {
    const id = ++serial;
    const promise = new Promise((resolve, reject) => { pending.set(id, { resolve, reject }); worker.postMessage({ ...data, id }); });
    return { id, promise };
  };
  let timer;
  try {
    const versions = [], sources = [['file:///main.c', '#include "h27.h"\nvoid target(void){}void svc(void (*)(void));void run(void){target();svc(target);}'], ['file:///h0.h', '']];
    for (let n = 1; n <= 27; n++) sources.push([`file:///h${n}.h`, `#include "h${n-1}.h"\n#include "h${n-1}.h"\n`]);
    for (const [uri, text] of sources) {
      const job = request({ uri, text, skip: true }); await job.promise;
      versions.push([uri, job.id, -job.id]);
    }
    const deriving = request({ type: 'derive', versions });
    const next = request({ uri: 'file:///next.c', text: 'void next(void){}', skip: true });
    const [result, parsed] = await Promise.race([
      Promise.all([deriving.promise, next.promise]),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Include traversal blocked the following Worker request')), 3000); })
    ]);
    const partial = result.files.find(file => file.uri === 'file:///main.c');
    assert.ok(partial.issues.some(issue => /Macro include.*limit/.test(issue)));
    assert.deepEqual(partial.functionArguments.map(ref => ref.name), ['target']);
    assert.equal(partial.functionArguments[0].inference.incomplete, true);
    assert.ok(result.files.every(file => !file.programs && !file.initializers && !file.argumentPrograms), 'argument-only flow stays in the Worker');
    assert.ok(parsed.symbols.some(symbol => symbol.name === 'next'));
    const replay = await request({ type: 'derive', versions }).promise;
    assert.deepEqual(replay.versions, result.versions, 'partial argument results retain identity until acknowledged');
    for (const [uri, stamp] of result.versions) versions.find(entry => entry[0] === uri)[2] = stamp;
    assert.equal((await request({ type: 'derive', versions }).promise).files.length, 0);
  } finally { clearTimeout(timer); await worker.terminate(); }
});

test('discarded derived responses are retried until the caller acknowledges them', async () => {
  const worker = new Worker(path.resolve('dist/analysis-worker.cjs'), { workerData: { assets: path.resolve('dist') } });
  let id = 0; const pending = new Map();
  worker.on('message', message => { const request = pending.get(message.id); pending.delete(message.id); if (message.error) request?.reject(new Error(message.error)); else request?.resolve(message.result); });
  worker.on('error', error => { for (const request of pending.values()) request.reject(error); pending.clear(); });
  const request = message => { const serial = ++id; return { id: serial, result: new Promise((resolve, reject) => { pending.set(serial, { resolve, reject }); worker.postMessage({ ...message, id: serial }); }) }; };
  try {
    const main = request({ uri: 'file:///main.c', text: '#include "api.h"\nvoid run(void){CALL();}', skip: true }); await main.result;
    const header = request({ uri: 'file:///api.h', text: '#define CALL() foo()\nvoid foo(void){}', skip: true }); await header.result;
    const versions = [['file:///main.c', main.id, -main.id], ['file:///api.h', header.id, -header.id]];
    const first = await request({ type: 'derive', versions }).result;
    assert.ok(first.files.some(file => file.references.some(ref => ref.name === 'foo' && ref.expansion)));
    // Simulate a discarded old revision: do not acknowledge first.versions.
    const retry = await request({ type: 'derive', versions }).result;
    assert.deepEqual(retry.versions, first.versions);
    assert.equal(retry.files.length, first.files.length);
    for (const [uri, stamp] of retry.versions) versions.find(entry => entry[0] === uri)[2] = stamp;
    assert.equal((await request({ type: 'derive', versions }).result).files.length, 0);
    const edited = request({ uri: 'file:///api.h', text: 'void foo(void){}', skip: true }); await edited.result;
    versions[1] = ['file:///api.h', edited.id, -edited.id];
    const cleared = await request({ type: 'derive', versions }).result;
    assert.ok(cleared.files.some(file => file.uri === 'file:///main.c' && !file.references.some(ref => ref.expansion)), 'header edit restores raw calls');
    const stale = await request({ type: 'derive', versions: [['file:///main.c', -123, 0]] }).result;
    assert.equal(stale.stale, true);
    worker.postMessage({ type: 'reset' });
    const callbackMain=request({uri:'file:///callbacks.c',text:'typedef void (*CB)(void);extern CB slot;void one(void){}void two(void){}void svc(CB cb);void run(void){svc(slot);slot();}',skip:true});await callbackMain.result;
    const slot=request({uri:'file:///slot.c',text:'typedef void (*CB)(void);void one(void);void two(void);CB slot=one;',skip:true});await slot.result;
    const callbacks=[['file:///callbacks.c',callbackMain.id,-callbackMain.id],['file:///slot.c',slot.id,-slot.id]];
    const target=await request({type:'derive',versions:callbacks}).result;
    assert.ok(target.files.every(file=>!file.programs&&!file.initializers),'Worker-only flow facts are not copied into the extension host');
    assert.ok(target.files.find(file=>file.uri==='file:///callbacks.c').references.some(ref=>ref.name==='one'&&ref.callKind==='inferred'));
    assert.deepEqual(target.files.find(file=>file.uri==='file:///callbacks.c').functionArguments.map(ref=>ref.name),['one']);
    for(const [uri,stamp] of target.versions)callbacks.find(entry=>entry[0]===uri)[2]=stamp;
    assert.equal((await request({type:'derive',versions:callbacks}).result).files.length,0,'cached callback results keep acknowledged identity');
    const next=request({uri:'file:///slot.c',text:'typedef void (*CB)(void);void two(void);CB slot=two;',skip:true});await next.result;
    callbacks[1]=['file:///slot.c',next.id,-next.id];
    const updated=await request({type:'derive',versions:callbacks}).result;
    const refs=updated.files.find(file=>file.uri==='file:///callbacks.c').references;
    assert.ok(refs.some(ref=>ref.name==='two'&&ref.callKind==='inferred'));
    assert.equal(refs.some(ref=>ref.name==='one'&&ref.callKind==='inferred'),false);
    assert.deepEqual(updated.files.find(file=>file.uri==='file:///callbacks.c').functionArguments.map(ref=>ref.name),['two']);
    const replay=await request({type:'derive',versions:callbacks}).result;
    assert.deepEqual(replay.versions,updated.versions,'unacknowledged argument edits are replayed');
    for(const [uri,stamp] of replay.versions)callbacks.find(entry=>entry[0]===uri)[2]=stamp;
    assert.equal((await request({type:'derive',versions:callbacks}).result).files.length,0);
    worker.postMessage({type:'remove',uri:'file:///slot.c'});
    const deleted=await request({type:'derive',versions:callbacks.slice(0,1)}).result;
    assert.deepEqual(deleted.files.find(file=>file.uri==='file:///callbacks.c').functionArguments??[],[],'dependency deletion clears argument targets');
  } finally { await worker.terminate(); }
});

for (const limit of ['region', 'mutation']) test(`Worker scopes ${limit}-limit warnings while transferring affected callback uncertainty`, async () => {
  const worker = new Worker(path.resolve('dist/analysis-worker.cjs'), { workerData: { assets: path.resolve('dist') } });
  let serial = 0; const pending = new Map();
  worker.on('message', message => {
    const job = pending.get(message.id); pending.delete(message.id);
    if (message.error) job?.reject(new Error(message.error)); else job?.resolve(message.result);
  });
  worker.on('error', error => { for (const job of pending.values()) job.reject(error); pending.clear(); });
  const request = data => {
    const id = ++serial;
    return { id, result: new Promise((resolve, reject) => { pending.set(id, { resolve, reject }); worker.postMessage({ ...data, id }); }) };
  };
  try {
    const fields = Array.from({ length: 1025 }, (_, n) => `CB status${n};`).join('');
    const changes = Array.from({ length: 1025 }, (_, n) => limit === 'region' ? `opaque(&data.status${n});` : `data.status${n}=target;`).join('');
    const uri = 'file:///limits.c';
    const source = request({ uri, skip: true, text: `typedef void(*CB)(void);static void target(void){}struct Ops{CB cb;};
      static const struct Ops registered={.cb=target};static const struct Ops *active;static CB selected;
      static const struct Ops* get_ops(void){return &registered;}
      static void init(const struct Ops*p){active=p;}void setup(void){init(get_ops());}
      struct Data{${fields}};static struct Data data;void opaque(void*);
      static void heavy(void){${changes}${limit === 'region' ? 'opaque(&selected);' : 'selected=target;'}}
      void run(void){selected=target;heavy();active->cb();selected();}` });
    await source.result;
    const result = await request({ type: 'derive', versions: [[uri, source.id, -source.id]], analyzeCallbacks: true }).result;
    const file = result.files.find(file => file.uri === uri);
    assert.ok(file.callbackDiagnostics.some(detail => detail.message.includes(limit + ' limit')));
    const normal = file.references.filter(ref => ref.callKind === 'inferred' && ref.inference?.expression === 'active->cb');
    assert.equal(normal.length, 1);
    assert.equal(normal[0].inference.incomplete, false);
    assert.equal(file.references.some(ref => ref.callKind === 'indirect' && ref.inference?.expression === 'active->cb'), false);
    assert.ok(file.references.some(ref => ref.callKind === 'indirect' && ref.inference?.expression === 'selected' && ref.inference.incomplete));
  } finally { await worker.terminate(); }
});

test('the isolated engine releases its analysis thread after publication and accepts edits in order', {timeout:15000}, async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'dynsight-release-'));
  const child = fork(path.resolve('dist/analysis-worker.cjs'), [dir], { serialization:'advanced', stdio:['pipe','ignore','inherit','ipc'] });
  const closed = new Promise(resolve => child.once('close',resolve));
  t.after(async()=>{child.kill();await closed;await rm(dir,{recursive:true,force:true});});
  let next=0, diagnostics;
  const pending=new Map(), versions=[], output=new Map();
  child.on('message', data=>{
    const m=Buffer.isBuffer(data)?deserialize(data):data;
    if (m.type==='diagnostics') diagnostics=m.diagnostics;
    if (m.type==='derived-file') {
      output.set(m.file.uri,m.file);
      versions.find(row=>row[0]===m.file.uri)[2]=m.stamp;
    }
    if (['basic-file','basic-ready','derived-file'].includes(m.type)) sendCommand(child,{type:'transfer-ack',id:m.requestId,accepted:true});
    const job=pending.get(m.id);
    if(job){pending.delete(m.id);if(m.error)job.reject(Error(m.error));else job.resolve(m.result);}
  });
  const ask = input => new Promise((resolve,reject)=>{
    const id=++next;pending.set(id,{resolve,reject});sendCommand(child,{...input,id});
  });
  const analyze=async(uri,text)=>{
    const job=ask({uri,text,skip:true,expandMacros:true,propagateCallbacks:true}), id=next;
    await job;
    const pos=versions.findIndex(row=>row[0]===uri);
    versions[pos<0?versions.length:pos]=[uri,id,-id];
  };
  const header='file:///select.h', caller='file:///caller.c';
  await ask({type:'cache-init',directory:path.join(dir,'cache'),key:'idle'});
  await analyze(header,'#define RUN() first()');
  await analyze(caller,'#include "select.h"\nvoid first(void){} void second(void){} void run(void){RUN();}');
  await ask({type:'derive',versions,analyzeCallbacks:true});
  const thread = diagnostics.analysisThread;
  const publication = ask({type:'cache-save',versions});
  sendCommand(child,{type:'diagnostics'});
  assert.equal((await publication).saved,true);
  await analyze(header,'#define RUN() second()');
  await ask({type:'derive',versions,analyzeCallbacks:true});
  assert.notEqual(diagnostics.analysisThread,thread);
  assert.ok(output.get(caller).references.some(r=>r.name==='second'&&r.callKind==='expanded'));
  for (let i=0;i<2;i++) {
    assert.equal((await ask({type:'cache-save',versions})).saved,true);
    assert.equal((await readdir(dir)).filter(name=>name.startsWith('snapshot-')).length,1);
  }
  const saved = ask({type:'cache-save',versions});
  const edit = analyze(header,'#define RUN() first()');
  await Promise.all([saved,edit]);
  await ask({type:'derive',versions,analyzeCallbacks:true});
  assert.ok(output.get(caller).references.some(r=>r.name==='first'&&r.callKind==='expanded'));
  assert.equal(diagnostics.counts.files,2);
});

test('callback progress preserves propagation rounds and completion without a message per function', async t => {
  const worker = new Worker(path.resolve('dist/analysis-worker.cjs'), { workerData: { assets: path.resolve('dist') } });
  t.after(() => worker.terminate());
  const updates = [];
  worker.on('message', message => {
    if (message.type === 'callback-progress' && message.progress.stage === 'propagation') updates.push(message.progress);
  });
  const request = data => new Promise((resolve, reject) => {
    const receive = message => {
      if (message.id !== data.id) return;
      worker.off('message', receive);
      if (message.error) reject(new Error(message.error)); else resolve(message.result);
    };
    worker.on('message', receive); worker.postMessage(data);
  });
  const uri = 'file:///callbacks.c', count = 100;
  const text = 'typedef void (*CB)(void);static void target(void){}static CB cb=target;' +
    Array.from({length: count}, (_, i) => 'void run' + i + '(void){cb();}').join('');
  await request({ id: 1, uri, text, skip: true });
  await request({ id: 2, type: 'derive', versions: [[uri, 1, -1]] });
  assert.ok(updates.some(p => p.round === 1 && p.functionsDone === 0));
  assert.ok(updates.some(p => p.outcome === 'completed' && p.functionsDone >= count));
  assert.ok(updates.length < count, 'sent ' + updates.length + ' progress messages');
});

test('callback diagnostics separate the published basic candidates from ordered and queue work',async t=>{
  const assets=path.resolve('dist');
  const worker=new Worker(path.join(assets,'analysis-worker.cjs'),{workerData:{assets}});
  t.after(()=>worker.terminate());
  function request(data) {
    return new Promise((resolve,reject)=>{
      function receive(msg) {
        if(msg.id!==data.id)return;
        worker.off('message',receive);
        if(msg.error)reject(new Error(msg.error));else resolve(msg.result);
      }
      worker.on('message',receive);
      worker.postMessage(data);
    });
  }
  const uri='file:///routes.c';
  const text='typedef void(*CB)(void); void one(void){} static CB cb=one; void use(void){cb();}'+
    'struct Msg{CB run;};static int q;void post(void){struct Msg m;m.run=one;xQueueSend(q,&m,0);}'+
    'void recv(void){struct Msg m;if(xQueueReceive(q,&m,0))m.run();}';
  await request({id:1,uri,text,skip:true});
  const progress=[];
  worker.on('message',msg=>{if(msg.type==='callback-progress')progress.push(msg.progress);});
  const first=await request({id:2,type:'derive',versions:[[uri,1,-1]]});
  const levels=(await snapshot(worker)).callbackLevels;
  assert.equal(levels.basic.ready,true);
  assert.equal(levels.basic.candidates,1);
  assert.ok(levels.basic.registrations>=2);
  assert.ok(levels.ordered.evaluations>0);
  assert.equal(levels.queue.outcome,'completed');
  assert.equal(levels.queue.added,1);
  assert.ok(levels.queue.checks>0);
  assert.ok(progress.some(p=>p.stage==='queue' && !p.outcome));
  const again=await request({id:5,type:'derive',versions:[[uri,1,first.versions[0][1]]]});
  assert.equal(again.files.length,0);
  const cached=(await snapshot(worker)).callbackLevels;
  assert.equal(cached.detail,'cached');
  assert.equal(cached.queue,undefined);
  const input=await request({id:3,uri,text,skip:true,expandMacros:false,propagateCallbacks:false});
  assert.ok(input.symbols.length);
  await request({id:4,type:'derive',versions:[[uri,3,-3]],analyzeCallbacks:false});
  const next=(await snapshot(worker)).callbackLevels;
  assert.equal(next.ordered,undefined);
  assert.equal(next.queue,undefined);
  assert.equal(next.detail,'disabled');
  assert.equal(next.basic.candidates,1);
  assert.equal(next.basic.registrations,levels.basic.registrations);
  const big=text.replace('m.run=one;', 'm.run=one;'+'1;'.repeat(2100));
  await request({id:6,uri,text:big,skip:true});
  const partial=await request({id:7,type:'derive',versions:[[uri,6,-6]]});
  assert.equal((await snapshot(worker)).callbackLevels.queue.limits.path,1);
  assert.equal(progress.at(-1).outcome,'work');
  assert.ok(partial.files[0].issues.some(s=>s.startsWith('Callback queue work limit')));
});
