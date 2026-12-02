import { mkdtempSync } from 'node:fs';
import { readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

type ScratchKind = 'worker' | 'search' | 'navigation';

export function createScratchDirectory(kind: ScratchKind) {
  return mkdtempSync(path.join(tmpdir(), `dynsight-${kind}-${process.pid}-`));
}

export function processHasExited(pid: number) {
  if (!Number.isInteger(pid) || pid < 1 || pid > 0x7fffffff) return false;
  try { process.kill(pid, 0); }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH'; }
  return false;
}

export async function reclaimAbandonedScratchDirectories() {
  const root = tmpdir();
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const owner = /^dynsight-(?:worker|search|navigation)-([1-9][0-9]*)-[A-Za-z0-9]{6,}$/.exec(entry.name);
    if (!owner || !entry.isDirectory()) continue;
    if (!processHasExited(Number(owner[1]))) continue;
    await rm(path.join(root, entry.name), { recursive: true, force: true, maxRetries: 2 })
      .catch(error => console.warn('Dynsight could not remove abandoned scratch files', error));
  }
}
