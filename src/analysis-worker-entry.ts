import { isMainThread, Worker, workerData } from 'node:worker_threads';
import path from 'node:path';
import { createInterface } from 'node:readline';
import type { NavigationRequest } from './navigation-query';

if (isMainThread) {
  // Keep IPC responsive during synchronous analysis and foreground waits.
  const foreground = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
  Atomics.store(foreground, 0, 1);
  const searchPath = process.argv[3], navigationEnabled = process.argv[4] === '--navigation';
  const worker = new Worker(__filename, { workerData: { assets: path.dirname(__filename), referenceDirectory: process.argv[2], searchPath,
    navigationEnabled, isolated: true, foreground: foreground.buffer } });
  const cancellations = new Map<number, Int32Array>();
  let failed = false;
  let reader: Worker | undefined;
  let activeNavigation: NavigationRequest | undefined;
  const lookups: NavigationRequest[] = [], graphs: NavigationRequest[] = [];
  const sendNavigation = (afterLookup = false) => {
    if (!reader || activeNavigation || failed) return;
    // Let short lookups pass queued graphs without starving either group.
    activeNavigation = afterLookup ? graphs.shift() ?? lookups.shift() : lookups.shift() ?? graphs.shift();
    if (activeNavigation) reader.postMessage(activeNavigation);
  };
  const commands = createInterface({ input: process.stdin, terminal: false });
  // Both channels belong to the extension host. Neither shutdown path depends on a busy worker.
  commands.once('close', () => process.exit(0));
  process.once('disconnect', () => process.exit(0));
  const relay = ({ id, bytes }: { id?: number; bytes: Uint8Array }) => {
    if (id !== undefined) cancellations.delete(id);
    if (process.connected) process.send!(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
  };
  const onError = (error: NodeJS.ErrnoException) => {
    failed = true;
    if (process.connected) process.send!({ error: error.message, code: error.code }, () => process.exit(1));
    else process.exit(1);
  };
  const monitor = (thread: Worker, onMessage = relay) => {
    thread.on('message', onMessage);
    thread.once('error', onError);
    thread.once('exit', code => { if (!failed) process.exit(code || 1); });
  };
  monitor(worker);
  commands.on('line', line => {
    const request = JSON.parse(line) as { type?: string; id: number; active?: boolean };
    if (failed) return;
    if (request.type === 'foreground') {
      Atomics.store(foreground, 0, request.active ? 1 : 0);
      if (request.active) Atomics.notify(foreground, 0);
      return;
    }
    if (request.type === 'cancel') {
      const cancellation = cancellations.get(request.id);
      if (cancellation) Atomics.store(cancellation, 0, 1);
      return;
    }
    if (request.type === 'navigation' && navigationEnabled) {
      if (!reader) {
        reader = new Worker(__filename, { workerData: { searchPath, foreground: foreground.buffer, navigationReader: true } });
        monitor(reader, reply => {
          relay(reply);
          const afterLookup = activeNavigation?.operation.kind !== 'graph';
          activeNavigation = undefined;
          sendNavigation(afterLookup);
        });
      }
      const query = request as NavigationRequest;
      (query.operation.kind === 'graph' ? graphs : lookups).push(query);
      sendNavigation();
      return;
    }
    if (request.type === 'derive') {
      const cancellation = new Int32Array(new SharedArrayBuffer(4));
      cancellations.set(request.id, cancellation);
      worker.postMessage({ ...request, cancellation: cancellation.buffer });
    } else worker.postMessage(request);
  });
} else if (workerData.navigationReader) {
  void import('./navigation-query-worker');
} else {
  void import('./analysis-worker');
}
