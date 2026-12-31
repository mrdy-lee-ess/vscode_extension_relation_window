import { parentPort } from 'node:worker_threads';
import { serialize } from 'node:v8';
import { prepareCallbackContexts, type CallbackSite } from './copilot-context';
import type { FileAnalysis } from './model';
import { NavigationPages, type CallbackSnapshot } from './navigation-pages';

export type ContextRequest =
  | { type: 'callback-files'; snapshots: CallbackSnapshot[] }
  | { type: 'callback-sites'; requested?: string[] }
  | { type: 'callback-context'; key: string; preferred?: string };

// A short-lived engine owns one saved snapshot. Only keys and one bounded
// context cross back into VS Code. Provider selection and requests stay there.
const pages = new NavigationPages(), files: FileAnalysis[] = [];
let builder: Awaited<ReturnType<typeof prepareCallbackContexts>>;
const sites = new Map<string, CallbackSite>();
async function handle(request: ContextRequest) {
  switch (request.type) {
    case 'callback-files':
      for (const snapshot of request.snapshots) files.push(pages.openCallbackSnapshot(snapshot));
      return;
    case 'callback-sites': {
      let next = 0;
      builder = await prepareCallbackContexts(files, () => {
        if (Date.now() >= next) {
          parentPort!.postMessage({ workProgress: true });
          next = Date.now() + 1000;
        }
        return true;
      }, request.requested && new Set(request.requested));
      return builder.sites.map(site => {
        sites.set(site.key, site);
        return { key: site.key, file: { uri: site.file.uri } };
      });
    }
    case 'callback-context': {
      const site = sites.get(request.key);
      if (!site) throw new Error('Callback site no longer available');
      return builder.context(site, request.preferred);
    }
  }
}
parentPort!.on('message', async (request: ContextRequest & { id: number }) => {
  const id = request.id;
  let bytes;
  try { bytes = serialize({ id, result: await handle(request) }); }
  catch (error) { bytes = serialize({ id, error: String(error) }); }
  parentPort!.postMessage({ id, bytes }, [bytes.buffer as ArrayBuffer]);
});
