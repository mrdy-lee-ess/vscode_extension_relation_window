import { linuxHeap } from './analysis-heap';
import { observeBuild } from './build-input-history';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import path from 'node:path';
import { mkdtempSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { deserialize, serialize } from 'node:v8';
import { rm } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { heartbeatTimeoutMs, startWatchdogTimer, WorkWatchdog, type EngineError } from './engine-watchdog';
import type { NavigationRequest } from './navigation-query';

type WorkerReply = { diagnostics?: boolean; id?: number; bytes: Uint8Array; resume?: Uint8Array };

if (isMainThread) {
  // Keep IPC responsive during synchronous analysis and foreground waits.
  const foreground = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
  Atomics.store(foreground, 0, 1);
  const searchPath = process.argv[3], navigationEnabled = process.argv[4] === '--navigation';
  let worker: Worker | undefined, lastRequest: number | undefined, resume: Uint8Array | undefined;
  let lastDiagnostics: WorkerReply | undefined;
  let sequence = 0;
  const checkpoint = process.argv.find(arg => /^--resume-engine=checkpoint-\d+$/.test(arg));
  if (checkpoint) {
    const filename = path.join(process.argv[2], checkpoint.slice('--resume-engine='.length));
    const state = deserialize(readFileSync(filename));
    resume = Uint8Array.from(state.resume);
    lastDiagnostics = state.diagnostics;
    unlinkSync(filename);
    process.send!({type: 'checkpoint-ready'});
  }
  const retired = new WeakSet<Worker>();
  const analysisWork = new WorkWatchdog(), navigationWork = new WorkWatchdog();
  let failed = false;
  let lastPing = Date.now(), received = 0;
  let reader: Worker | undefined;
  let activeNavigation: NavigationRequest | undefined;
  const lookups: NavigationRequest[] = [], graphs: NavigationRequest[] = [];
  const sendNavigation = (afterLookup = false) => {
    if (!reader || activeNavigation || failed) return;
    // Let short lookups pass queued graphs without starving either group.
    activeNavigation = afterLookup ? graphs.shift() ?? lookups.shift() : lookups.shift() ?? graphs.shift();
    if (activeNavigation) {
      navigationWork.start(activeNavigation.id);
      reader.postMessage(activeNavigation);
    }
  };
  const commands = createInterface({ input: process.stdin, terminal: false });
  // Both channels belong to the extension host. Neither shutdown path depends on a busy worker.
  commands.once('close', () => process.exit(0));
  process.once('disconnect', () => process.exit(0));
  const relay = ({ bytes }: WorkerReply) => {
    if (!failed && process.connected) process.send!(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
  };
  const onError = (error: EngineError) => {
    if (failed) return;
    failed = true;
    if (!process.connected) process.exit(1);
    setTimeout(() => process.exit(1), 750).unref();
    process.send!({ error: error.message, code: error.code, stalledNavigation: error.stalledNavigation }, () => process.exit(1));
  };
  startWatchdogTimer((now, interrupted) => {
    if (failed) return;
    if (interrupted) {
      lastPing = now;
      analysisWork.resetWindow(now);
      navigationWork.resetWindow(now);
    }
    // Preserve the stalled query even when another timeout supplies the failure code.
    const stalledNavigation = activeNavigation && navigationWork.expired(now)
      ? { view: activeNavigation.view, operation: activeNavigation.operation } : undefined;
    if (now - lastPing >= heartbeatTimeoutMs) {
      onError(Object.assign(new Error('Dynsight extension host stopped responding.'),
        { code: 'ERR_DYNSIGHT_HOST_UNRESPONSIVE', stalledNavigation }));
    } else if (analysisWork.expired(now)) {
      onError(Object.assign(new Error('Dynsight analysis stopped making progress. Run Rebuild Index to retry.'),
        { code: 'ERR_DYNSIGHT_ANALYSIS_STALLED', stalledNavigation }));
    } else if (stalledNavigation) {
      onError(Object.assign(new Error('Dynsight navigation stopped responding. Run Rebuild Index to retry.'),
        { code: 'ERR_DYNSIGHT_NAVIGATION_STALLED', stalledNavigation }));
    }
  });
  const monitor = (thread: Worker, onMessage: (message: WorkerReply) => void) => {
    thread.on('message', onMessage);
    const threadFailed = (error: EngineError) => {
      if (thread === reader && activeNavigation) {
        const { view, operation } = activeNavigation;
        error.stalledNavigation = { view, operation };
      }
      onError(error);
    };
    thread.once('error', threadFailed);
    thread.once('exit', code => {
      if (failed || retired.has(thread)) return;
      if (thread !== reader || !activeNavigation) process.exit(code || 1);
      threadFailed(new Error(`Dynsight navigation worker exited unexpectedly (${code}). Run Rebuild Index to retry.`));
    });
  };
  function analysisWorker(callbackReader = false) {
    if (worker) return worker;
    const scratch = process.argv[2];
    const pages = scratch && mkdtempSync(path.join(scratch, 'pages-'));
    const current = worker = new Worker(__filename, { resourceLimits: linuxHeap, workerData: {
      assets: path.dirname(__filename), referenceDirectory: pages, scratch, searchPath,
      navigationEnabled, callbackReader, isolated: true, foreground: foreground.buffer, resume
    }, transferList: resume ? [resume.buffer as ArrayBuffer] : [] });
    resume = undefined;
    monitor(current, (message: WorkerReply | { workProgress: true }) => {
      if ('workProgress' in message) { analysisWork.progress(); return; }
      if (message.diagnostics) lastDiagnostics = message;
      if (message.id === undefined) analysisWork.progress();
      else analysisWork.complete(message.id);
      // The checkpoint and its reply travel together. Never retire a thread
      // with a later edit, removal or reset already in its message queue.
      if (message.resume && message.id === lastRequest && current === worker) {
        resume = message.resume;
        worker = undefined;
        retired.add(current);
        const savedSequence = sequence;
        void current.terminate().then(async () => {
          if (!worker) global.gc?.();
          if (pages) await rm(pages, { recursive: true, force: true });
          if (process.argv.includes('--compact-idle') && !worker && !activeNavigation && resume &&
              savedSequence === sequence && process.memoryUsage.rss() > 256 * 1024 ** 2 && process.connected) {
            // Private pins remain under the host-owned scratch directory. A
            // later command invalidates this offer in both processes.
            writeFileSync(path.join(scratch, 'checkpoint-' + process.pid), serialize({ resume, diagnostics: lastDiagnostics }), {mode: 0o600});
            process.send!({type: 'engine-idle-checkpoint', sequence});
          }
        }).catch(() => {});
      }
      relay(message);
    });
    return current;
  }
  commands.on('line', line => {
    const request = JSON.parse(line) as { type?: string; id: number; active?: boolean; sequence?: number };
    if (failed) return;
    if (request.type !== 'watchdog-ping' && request.type !== 'foreground' && request.type !== 'diagnostics') sequence++;
    if (request.type === 'watchdog-ping') {
      const { sequence } = request;
      if (sequence !== undefined && Number.isSafeInteger(sequence) && sequence > received) {
        received = sequence;
        lastPing = Date.now();
        if (process.connected) process.send!({ type: 'watchdog-pong', sequence, rss: process.memoryUsage.rss() });
      }
      return;
    }
    if (request.type === 'foreground') {
      const active = !!request.active;
      const previous = Atomics.exchange(foreground, 0, Number(active));
      if (active !== Boolean(previous)) {
        const now = Date.now();
        analysisWork.setForeground(active, now);
        navigationWork.setForeground(active, now);
      }
      if (active) Atomics.notify(foreground, 0);
      return;
    }
    if (request.type === 'cancel') {
      analysisWork.cancel(request.id);
      return;
    }
    if (request.type === 'navigation' && navigationEnabled) {
      if (!reader) {
        reader = new Worker(__filename, { resourceLimits: linuxHeap, workerData: { searchPath, foreground: foreground.buffer, navigationReader: true } });
        monitor(reader, reply => {
          relay(reply);
          const finished = activeNavigation!;
          navigationWork.complete(finished.id);
          activeNavigation = undefined;
          sendNavigation(finished.operation.kind !== 'graph');
        });
      }
      const query = request as NavigationRequest;
      (query.operation.kind === 'graph' ? graphs : lookups).push(query);
      sendNavigation();
      return;
    }
    if (request.type === 'diagnostics') {
      if (!worker && lastDiagnostics) relay(lastDiagnostics);
      else analysisWorker().postMessage(request);
      return;
    }
    lastRequest = request.id;
    const target = analysisWorker(request.type === 'callback-files');
    if (request.type === 'derive' || request.type === 'cache-save') {
      const cancellation = new Int32Array(new SharedArrayBuffer(4));
      analysisWork.start(request.id, cancellation);
      target.postMessage({ ...request, cancellation: cancellation.buffer });
    } else {
      if (Number.isSafeInteger(request.id) && request.type !== 'transfer-ack') analysisWork.start(request.id);
      target.postMessage(request);
    }
  });
} else if (workerData.buildInputs) {
  void Promise.resolve(observeBuild(workerData.buildInputs)).then(data=>parentPort!.postMessage(data));
} else if (workerData.callbackReader) {
  void import('./callback-context-worker');
} else if (workerData.navigationReader) {
  void import('./navigation-query-worker');
} else {
  void import('./analysis-worker');
}
