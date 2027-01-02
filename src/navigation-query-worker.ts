import path from 'node:path';
import { observationParser, observations } from './source-observations';
import { parentPort, workerData } from 'node:worker_threads';
import { serialize } from 'node:v8';
import { runNavigation, type NavigationReply, type NavigationRequest } from './navigation-query';
import { RelationIndex } from './relations';
import { SearchStore } from './search-store';
import { buildInvestigationContext } from './investigation-context';
import { createEvidenceSearch } from './evidence-search';

const store = new SearchStore(workerData.searchPath, undefined, true);
const foreground = new Int32Array(workerData.foreground);
const indexes = new Map<string, RelationIndex>();

let parser:ReturnType<typeof observationParser> | undefined;
let evidence: { view: NavigationRequest['view']; directOnly: boolean; search: ReturnType<typeof createEvidenceSearch> } | undefined;
let release: ReturnType<typeof setTimeout> | undefined;
function query(request: NavigationRequest, syntax?:Awaited<ReturnType<typeof observationParser>>): NavigationReply {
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
    if (evidence && (evidence.view.id!==view.id || evidence.view.version!==view.version)) evidence=undefined;
    index.observeNavigation(view.version);
    if (operation.kind==='investigationContext')
      return {value:buildInvestigationContext(index,operation.request)};
    if (operation.kind==='evidence' && syntax) {
      const directOnly=!!operation.directOnly;
      if (evidence?.directOnly!==directOnly)
        evidence={view,directOnly,search:createEvidenceSearch(index,syntax,directOnly)};
      clearTimeout(release);
      release=setTimeout(()=>{ evidence=undefined; },90_000);
      return {value:evidence.search(operation.question,operation.answers,operation.candidateUris,operation.roots)};
    }
    if (operation.kind==='investigate' && syntax) {
      const value=runNavigation(index,operation);
      if (value) value.observations=observations(syntax,index,value);
      return {value};
    }
    return { value: runNavigation(index, operation, syntax) };
  } finally { store.db.exec('ROLLBACK'); }
}

parentPort!.on('message', async (request: NavigationRequest) => {
  let reply;
  try {
    // Load the C grammar only for an explicit investigation, before opening
    // the database snapshot. Ordinary navigation pays no parsing cost.
    const syntax=request.operation.kind==='investigate' || request.operation.kind==='evidence' ||
      (request.operation.kind==='probe' && request.operation.request.op!=='search') ?
      await (parser ??= observationParser(path.join(__dirname,'web-tree-sitter.wasm'),path.join(__dirname,'tree-sitter-c.wasm'))) : undefined;
    reply = { id: request.id, result: query(request,syntax) };
  }
  catch (error) {
    // A replaced revision can retire a page after the SQLite read snapshot started.
    if (store.navigationVersion(request.view.id) !== request.view.version) reply = { id: request.id, result: { stale: true } };
    else reply = { id: request.id, error: String(error) };
  }
  const bytes = serialize(reply);
  parentPort!.postMessage({ bytes }, [bytes.buffer as ArrayBuffer]);
});
