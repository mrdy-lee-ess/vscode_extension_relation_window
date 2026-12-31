import { mkdtempSync, readlinkSync } from 'node:fs';
import { readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

type ScratchKind = 'worker' | 'search' | 'navigation';

// Linux containers can share /tmp while seeing different processes. ESRCH
// proves exit only for an owner in the caller's own PID namespace.
function namespaceTag() {
  if (process.platform !== 'linux') return '';
  try {
    const id = /^pid:\[(\d+)\]$/.exec(readlinkSync('/proc/self/ns/pid'))?.[1];
    if (id) return '-ns' + id;
  } catch { /* Without procfs we can still clean up our own files on exit. */ }
  return '-unknown';
}
let namespace: string | undefined;
export const processOwner = (pid = process.pid) => pid + (namespace ??= namespaceTag());

export function createScratchDirectory(kind: ScratchKind) {
  return mkdtempSync(path.join(tmpdir(), `dynsight-${kind}-${processOwner()}-`));
}

export function processHasExited(owner: string) {
  const pid = Number.parseInt(owner, 10);
  if (owner !== processOwner(pid) || namespace === '-unknown' || !Number.isInteger(pid) || pid < 1 || pid > 0x7fffffff) return false;
  try { process.kill(pid, 0); }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH'; }
  return false;
}

export async function reclaimAbandonedScratchDirectories() {
  const root = tmpdir();
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const owner = /^dynsight-(?:worker|search|navigation)-([1-9][0-9]*(?:-ns\d+)?)-[A-Za-z0-9]{6,}$/.exec(entry.name);
    if (!owner || !entry.isDirectory()) continue;
    if (!processHasExited(owner[1])) continue;
    await rm(path.join(root, entry.name), { recursive: true, force: true, maxRetries: 2 })
      .catch(error => console.warn('Dynsight could not remove abandoned scratch files', error));
  }
}
