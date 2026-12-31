import { AnalysisProcess } from './analysis-process';
import type { ContextRequest } from './callback-context-worker';
import type { CallbackContext } from './copilot-context';
import type { FileAnalysis } from './model';
import type { CallbackSnapshot } from './navigation-pages';

export interface ContextSite { key: string; file: { uri: string } }
export interface EngineContexts {
  sites: ContextSite[];
  context(site: ContextSite, preferred?: string): Promise<CallbackContext>;
  dispose(): void;
}

// The provider can take minutes. Isolate this reader from both navigation
// and analysis so a stop, failure or completed run releases its entire heap.
export async function openEngineContexts(assets: string, executable: string | undefined,
  files: readonly FileAnalysis[], snapshot: (file: FileAnalysis) => CallbackSnapshot,
  lifetime: AbortSignal, signal: AbortSignal, onStart: (engine: AnalysisProcess) => void,
  requested?: ReadonlySet<string>): Promise<EngineContexts> {
  const closed = new Error('Callback context session closed');
  if (signal.aborted || lifetime.aborted) throw closed;
  const engine = new AnalysisProcess(assets, undefined, executable);
  onStart(engine);
  let serial = 0, failure: Error | undefined;
  let pending: { id: number; resolve: (result: unknown) => void; reject: (error: Error) => void } | undefined;
  function dispose() { fail(closed); }
  function fail(error: Error) {
    if (failure) return;
    failure = error;
    signal.removeEventListener('abort', dispose);
    lifetime.removeEventListener('abort', dispose);
    pending?.reject(error);
    pending = undefined;
    void engine.terminate();
  }
  signal.addEventListener('abort', dispose, { once: true });
  lifetime.addEventListener('abort', dispose, { once: true });
  engine.on('error', fail);
  engine.on('exit', code => fail(new Error('Callback engine exited (' + code + ')')));
  engine.on('message', ({ id, result, error }) => {
    if (!pending || pending.id !== id) return;
    if (error) fail(new Error(error));
    else { pending.resolve(result); pending = undefined; }
  });
  function request<T>(message: ContextRequest) {
    return new Promise<T>((resolve, reject) => {
      if (failure) throw failure;
      if (pending) throw new Error('Concurrent callback context request');
      pending = { id: ++serial, resolve: value => resolve(value as T), reject };
      engine.postMessage({ ...message, id: serial });
    });
  }
  try {
    for (let i = 0; i < files.length; i += 32) {
      await request({ type: 'callback-files', snapshots: files.slice(i, i + 32).map(snapshot) });
    }
    const sites = await request<ContextSite[]>({ type: 'callback-sites', requested: requested && [...requested] });
    return { sites, dispose, context: ({key}, preferred) => request<CallbackContext>({ type: 'callback-context', key, preferred }) };
  } catch (error) { dispose(); throw error; }
}
