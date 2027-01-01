import { fork, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, rmSync } from 'node:fs';
import { linuxHeap } from './analysis-heap';
import { deserialize } from 'node:v8';
import path from 'node:path';
import { FileAnalysis, fileKey } from './model';
import { heartbeatTimeoutMs, startWatchdogTimer, type EngineFailure, type WatchdogPong } from './engine-watchdog';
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
  memory?: { at: number; rss: number };
  private child!: ChildProcess;
  private sequence = 0;
  private replacement?: ChildProcess;
  private foreground = true;
  private closed!: Promise<void>;
  private readonly stopWatchdog: () => void;
  private stopping = false;
  private readonly directory = createScratchDirectory('worker');
  get scratchMissing() { return !existsSync(this.directory); }

  constructor(private readonly assets: string, private readonly searchPath?: string, private readonly execPath = process.execPath, private readonly navigation = false) {
    super();
    this.start();
    process.once('exit', this.cleanup);
    let sent = 0, acknowledged = 0, lastPong = Date.now();
    this.stopWatchdog = startWatchdogTimer((now, interrupted) => {
      if (interrupted) { lastPong = now; acknowledged = sent; }
      if (now - lastPong >= heartbeatTimeoutMs) {
        void this.terminate();
        this.emit('error', Object.assign(new Error('Dynsight engine did not respond. Run Rebuild Index to retry.'),
          { code: 'ERR_DYNSIGHT_ENGINE_UNRESPONSIVE' }));
        return;
      }
      this.postMessage({ type: 'watchdog-ping', sequence: ++sent });
    });
    this.on('watchdog-pong', (sequence: number) => {
      if (Number.isSafeInteger(sequence) && sequence > acknowledged && sequence <= sent) {
        acknowledged = sequence;
        lastPong = Date.now();
      }
    });
  }

  private cleanup = () => {
    try { rmSync(this.directory, { recursive: true, force: true, maxRetries: 2 }); }
    catch (error) { console.warn('Dynsight could not remove its worker scratch directory', error); }
  };

  private start(checkpoint?: string) {
    const origin = this.child, sequence = this.sequence;
    let child: ChildProcess;
    try {
      const env = { ...process.env };
      delete env.ELECTRON_RUN_AS_NODE;
      delete env.NODE_OPTIONS;
      delete env.NODE_PATH;
      // Let macOS return large, temporary analysis buffers between passes.
      if (process.platform === 'darwin') env.MallocSpaceEfficient ??= '1';
      const directory = this.directory, searchPath = this.searchPath;
      const args = searchPath ? [directory, searchPath] : [directory];
      if (searchPath && this.navigation) args.push('--navigation', '--compact-idle');
      if (checkpoint) args.push('--resume-engine=' + checkpoint);
      const execArgv = ['--expose-gc'];
      if (linuxHeap) execArgv.push('--max-old-space-size=' + linuxHeap.maxOldGenerationSizeMb,
        '--max-semi-space-size=' + linuxHeap.maxYoungGenerationSizeMb / 3);
      else if (process.platform === 'darwin') {
        // Decoding analysis pages creates short-lived objects. Limit young space
        // and heap growth between collections while preserving the old-space limit.
        execArgv.push('--max-semi-space-size=16', '--heap-growing-percent=50');
      }
      child = fork(path.join(this.assets, 'analysis-worker.cjs'), args, {
        execPath: this.execPath, env, execArgv,
        windowsHide: true,
        // Binary replies originate in the pinned engine and retain their typed arrays.
        serialization: 'advanced',
        // Windows can skip console creation only when no stdio descriptor is inherited.
        stdio: ['pipe', 'ignore', process.platform === 'win32' ? 'pipe' : 'inherit', 'ipc']
      });
    } catch (error) { if (!checkpoint) this.cleanup(); throw error; }
    if (!checkpoint) this.child = child;
    else this.replacement = child;
    child.stderr?.pipe(process.stderr, { end: false });
    const closed = new Promise<void>(resolve => child.once('close', () => {
      if (child === this.replacement) this.replacement = undefined;
      if (child === this.child) {
        this.stopWatchdog();
        process.off('exit', this.cleanup);
        this.cleanup();
        this.memory = undefined;
        this.emit('close');
      }
      resolve();
    }));
    if (!checkpoint) this.closed = closed;
    else {
      const timeout = setTimeout(() => { if (child === this.replacement) child.kill(); }, 3000);
      timeout.unref();
      void closed.then(() => clearTimeout(timeout));
    }
    child.stdin!.on('error', error => { if (child === this.child && child.connected && !this.stopping) this.emit('error', error); });
    child.on('message', (message: Buffer | WatchdogPong | EngineFailure | {type:'engine-idle-checkpoint'; sequence:number} | {type:'checkpoint-ready'}) => {
      if (!Buffer.isBuffer(message) && message.type === 'checkpoint-ready') {
        if (child !== this.replacement) return;
        this.replacement = undefined;
        if (origin !== this.child || this.stopping || sequence !== this.sequence) { child.stdin!.end(); return; }
        this.child = child; this.closed = closed; this.sequence = 0; this.memory = undefined;
        this.postMessage({ type: 'foreground', active: this.foreground });
        origin.stdin!.end();
        return;
      }
      if (child !== this.child || this.stopping) return;
      if (Buffer.isBuffer(message)) this.emit('message', deserialize(message));
      else if (message.type === 'watchdog-pong') {
        if (Number.isSafeInteger(message.rss) && message.rss > 0) this.memory = { at: Date.now(), rss: message.rss };
        this.emit('watchdog-pong', message.sequence);
      }
      else if (message.type === 'engine-idle-checkpoint') {
        if (message.sequence !== this.sequence || this.replacement) return;
        // Every mutation and navigation request preceding this offer was handled.
        // Reuse its immutable pins and shared search DB with a clean allocator.
        try { this.start('checkpoint-' + child.pid); } catch { return; }
      } else {
        const { error, code, stalledNavigation } = message;
        this.emit('error', Object.assign(new Error(error), { code, stalledNavigation }));
      }
    });
    child.on('error', error => { if (this.child === child) this.emit('error', error); });
    child.on('exit', (code, signal) => {
      if (this.child !== child) return;
      this.stopWatchdog();
      this.emit('exit', code ?? signal);
    });
  }

  get pid() { return this.child.pid; }

  postMessage(message: object) {
    const command = message as {type?:string; active?:boolean};
    if (command.type === 'foreground') this.foreground = !!command.active;
    else if (command.type !== 'watchdog-ping' && command.type !== 'diagnostics') this.sequence++;
    // Requests must also be readable by an engine with an older V8 than VS Code.
    if (this.child.connected && !this.stopping) this.child.stdin!.write(JSON.stringify(message) + '\n');
  }

  terminate() {
    this.stopWatchdog();
    if (!this.stopping && this.child.exitCode === null && this.child.signalCode === null) {
      this.stopping = true;
      this.replacement?.stdin?.end();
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
