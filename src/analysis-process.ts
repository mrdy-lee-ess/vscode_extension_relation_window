import { fork } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { rmSync } from 'node:fs';
import { deserialize } from 'node:v8';
import path from 'node:path';
import { FileAnalysis, fileKey } from './model';
import { createScratchDirectory } from './scratch-directory';

// IPC decodes each occurrence of a string separately. Reuse shared source
// paths and symbol IDs before keeping the decoded records in the host index.
export function compactIndexFile(file: FileAnalysis): FileAnalysis {
  const key = fileKey(file), referencePrefix = key + '@';
  const ids = new Map(file.symbols.map(symbol => [symbol.id, symbol.id]));
  for (const records of [file.references, file.functionArguments, file.callbackRegistrations]) {
    for (const ref of records ?? []) {
      if (ref.location.uri === file.uri) ref.location.uri = file.uri;
      if (ref.location.context === key) ref.location.context = key;
      if (ref.id.startsWith(referencePrefix)) ref.id = referencePrefix + ref.id.slice(referencePrefix.length);
      if (ref.ownerId) ref.ownerId = ids.get(ref.ownerId) ?? ref.ownerId;
      if (ref.functionId) ref.functionId = ids.get(ref.functionId) ?? ref.functionId;
      if (ref.targetId) ref.targetId = ids.get(ref.targetId) ?? ref.targetId;
    }
  }
  return file;
}

export class AnalysisProcess extends EventEmitter {
  private readonly child;
  private readonly closed: Promise<void>;
  private stopping = false;

  constructor(assets: string, searchPath?: string, execPath = process.execPath, navigation = false) {
    super();
    const directory = createScratchDirectory('worker');
    const cleanup = () => {
      try { rmSync(directory, { recursive: true, force: true, maxRetries: 2 }); }
      catch (error) { console.warn('Dynsight could not remove its worker scratch directory', error); }
    };
    try {
      const env = { ...process.env };
      delete env.ELECTRON_RUN_AS_NODE;
      delete env.NODE_OPTIONS;
      delete env.NODE_PATH;
      const args = searchPath ? [directory, searchPath] : [directory];
      if (searchPath && navigation) args.push('--navigation');
      this.child = fork(path.join(assets, 'analysis-worker.cjs'), args, {
        execPath, env,
        execArgv: ['--expose-gc'],
        // Binary replies originate in the pinned engine and retain their typed arrays.
        serialization: 'advanced',
        stdio: ['pipe', 'ignore', 'inherit', 'ipc']
      });
    } catch (error) { cleanup(); throw error; }
    const child = this.child;
    process.once('exit', cleanup);
    this.closed = new Promise(resolve => child.once('close', () => {
      process.off('exit', cleanup);
      cleanup(); resolve();
    }));
    child.stdin!.on('error', error => { if (child.connected && !this.stopping) this.emit('error', error); });
    child.on('message', (message: Buffer | { error: string; code?: string }) => {
      if (Buffer.isBuffer(message)) this.emit('message', deserialize(message));
      else this.emit('error', Object.assign(new Error(message.error), { code: message.code }));
    });
    child.on('error', error => this.emit('error', error));
    child.on('exit', (code, signal) => this.emit('exit', code ?? signal));
  }

  get pid() { return this.child.pid; }

  postMessage(message: object) {
    // Requests must also be readable by an engine with an older V8 than VS Code.
    if (this.child.connected && !this.stopping) this.child.stdin!.write(JSON.stringify(message) + '\n');
  }

  terminate() {
    if (!this.stopping && this.child.exitCode === null && this.child.signalCode === null) {
      this.stopping = true;
      this.child.stdin!.end();
      const fallback = setTimeout(() => {
        if (this.child.exitCode === null && this.child.signalCode === null) this.child.kill('SIGKILL');
      }, 750);
      fallback.unref();
      void this.closed.then(() => clearTimeout(fallback));
    }
    return this.closed;
  }
}
