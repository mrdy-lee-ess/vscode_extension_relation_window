import { parentPort, workerData } from 'node:worker_threads';
import { serialize } from 'node:v8';
import { runNavigation, type NavigationReply, type NavigationRequest } from './navigation-query';
import { RelationIndex } from './relations';
import { SearchStore } from './search-store';

const store = new SearchStore(workerData.searchPath, undefined, true);
const foreground = new Int32Array(workerData.foreground);
const indexes = new Map<string, RelationIndex>();

function query(request: NavigationRequest): NavigationReply {
  const { view, operation } = request;
  if (!Atomics.load(foreground, 0)) return { stale: true };
  store.db.exec('BEGIN');
  try {
    if (store.navigationVersion(view.id) !== view.version) return { stale: true };
    let index = indexes.get(view.id);
    if (!index) {
      index = new RelationIndex('paged', store, view.id);
      indexes.set(view.id, index);
    }
    index.observeNavigation(view.version);
    return { value: runNavigation(index, operation) };
  } finally { store.db.exec('ROLLBACK'); }
}

parentPort!.on('message', (request: NavigationRequest) => {
  let reply;
  try { reply = { id: request.id, result: query(request) }; }
  catch (error) {
    // A replaced revision can retire a page after the SQLite read snapshot started.
    if (store.navigationVersion(request.view.id) !== request.view.version) reply = { id: request.id, result: { stale: true } };
    else reply = { id: request.id, error: String(error) };
  }
  const bytes = serialize(reply);
  parentPort!.postMessage({ bytes }, [bytes.buffer as ArrayBuffer]);
});
