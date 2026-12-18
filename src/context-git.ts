import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import { diffArrays } from 'diff';
import { sourceDecoder } from './source-encoding';

export interface ContextCommit { hash: string; author: string; time: number; subject: string }

export type ContextLine = ContextCommit | 'uncommitted';

const run = promisify(execFile);

// One-based preview -> HEAD coordinates. Zero denotes an inserted or replaced row.
function mapLines(head: string, preview: string) {
  const limit = 250_000;
  const before = head.split('\n', limit + 1), after = preview.split('\n', limit + 1);
  if (before.length > limit || after.length > limit) return;
  if (before.at(-1) === '') before.pop();
  if (after.at(-1) === '') after.pop();
  const changes = diffArrays(before, after, { timeout: 80, maxEditLength: 4096 });
  if (!changes) return;
  const rows = new Uint32Array(after.length + 1);
  let oldLine = 1, newLine = 1;
  for (const change of changes) {
    if (change.removed) oldLine += change.count;
    else if (change.added) newLine += change.count;
    else for (let i = 0; i < change.count; i++) rows[newLine++] = oldLine++;
  }
  return rows;
}

export async function openContextGit(file: string, text: string, encoding: string, signal: AbortSignal) {
  const name = path.basename(file);
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0' };
  // Electron can omit empty environment values. Git requires a value for every supplied key.
  for (const key of Object.keys(env)) {
    if (/^GIT_CONFIG_KEY_\d+$/.test(key)) env[key.replace('_KEY_', '_VALUE_')] ??= '';
  }
  const git = async (...args: string[]) => (await run('git', ['--no-pager', '--no-optional-locks', '--literal-pathspecs', ...args], {
    cwd: path.dirname(file), windowsHide: true, signal, encoding: 'buffer', timeout: 8000, maxBuffer: 8 * 1024 * 1024, env
  })).stdout;
  const decode = (bytes: Buffer) => {
    const decoder = sourceDecoder(bytes, encoding);
    return decoder.write(bytes) + (decoder.end() ?? '');
  };
  let head: string, rows: Uint32Array | undefined;
  try {
    head = (await git('rev-parse', '--verify', 'HEAD')).toString().trim();
    const source = await git('cat-file', 'blob', head + ':./' + name);
    const original = decode(source).replace(/\r\n/g, '\n'), preview = text.replace(/\r\n/g, '\n');
    if (original !== preview) {
      rows = mapLines(original, preview);
      if (!rows) return 'changed' as const;
    }
  } catch { return undefined; }

  // Follow the same range from a pinned revision, even if a later commit moved the function.
  const headLine = (line: number) => rows ? rows[line] : line;
  const log = async (first: number, last: number, ...format: string[]) => {
    while (first <= last && !headLine(first)) first++;
    while (last >= first && !headLine(last)) last--;
    if (first > last) return Buffer.alloc(0);
    return git('log', '--no-color', '--no-ext-diff', '--no-textconv', '--no-show-signature', '-L',
      headLine(first) + ',' + headLine(last) + ':' + name, ...format, head);
  };
  return {
    isUncommitted: (line: number) => headLine(line) === 0,
    async initialHash(first: number, last: number) {
      const hashes = await log(first, last, '--no-patch', '--format=%H');
      return hashes.toString().trim().split('\n').at(-1) || undefined;
    },
    async history(first: number, last: number, skip: number, count: number): Promise<ContextCommit[]> {
      const data = await log(first, last, '--skip=' + skip, '-n', String(count), '--no-patch', '--encoding=UTF-8', '--format=%H%x00%an%x00%ct%x00%s');
      return data.toString().split('\n').filter(Boolean).map(row => {
        const [hash, author, time, subject] = row.split('\0');
        return { hash, author, time: Number(time), subject };
      });
    },
    async diff(first: number, last: number, offset: number, hash: string) {
      const data = await log(first, last, '--skip=' + offset, '-n1', '--format=%H');
      const split = data.indexOf(10);
      if (split < 0 || data.subarray(0, split).toString() !== hash) throw new Error('History changed');
      const patch = decode(data.subarray(split + 1));
      return patch.slice(Math.max(0, patch.search(/^@@ /m))).trimEnd();
    },
    async blame(first: number, last: number): Promise<ContextLine[]> {
      // Skip deleted spans even if a large deletion falls inside the small visible preview.
      const lines = Array.from({ length: last - first + 1 }, (_, i) => headLine(first + i));
      const retained = lines.filter(Boolean);
      if (!retained.length) return lines.map(() => 'uncommitted');
      const ranges: string[] = [];
      for (let i = 0; i < retained.length; i++) {
        const start = retained[i];
        while (retained[i + 1] === retained[i] + 1) i++;
        ranges.push('-L', start + ',' + retained[i]);
      }
      const data = await git('blame', '--no-textconv', '--line-porcelain', '--encoding=UTF-8', ...ranges, head, '--', name);
      const commits: ContextCommit[] = [];
      let hash = '', author = '', time = 0, subject = '';
      for (const row of data.toString().split('\n')) {
        if (row.startsWith('\t')) commits.push({ hash, author, time, subject });
        else if (row.startsWith('author ')) author = row.slice(7);
        else if (row.startsWith('committer-time ')) time = Number(row.slice(15));
        else if (row.startsWith('summary ')) subject = row.slice(8);
        else if (/^[0-9a-f]{40,64} /.test(row)) hash = row.split(' ', 1)[0];
      }
      if (commits.length !== retained.length) throw new Error('Incomplete Git blame');
      let index = 0;
      return lines.map(line => line ? commits[index++] : 'uncommitted');
    }
  };
}
