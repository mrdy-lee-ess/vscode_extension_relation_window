import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import { sourceDecoder } from './source-encoding';

export interface ContextCommit { hash: string; author: string; time: number; subject: string }

const run = promisify(execFile);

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
  let head: string;
  try {
    head = (await git('rev-parse', '--verify', 'HEAD')).toString().trim();
    const source = await git('cat-file', 'blob', head + ':./' + name);
    if (decode(source).replace(/\r\n/g, '\n') !== text.replace(/\r\n/g, '\n')) return 'changed' as const;
  } catch { return undefined; }

  // Follow the same range from a pinned revision, even if a later commit moved the function.
  const log = (first: number, last: number, ...format: string[]) =>
    git('log', '--no-color', '--no-ext-diff', '--no-textconv', '--no-show-signature', '-L', first + ',' + last + ':' + name,
      ...format, head);
  return {
    async initialHash(first: number, last: number) {
      const hashes = await log(first, last, '--no-patch', '--format=%H');
      return hashes.toString().trim().split('\n').at(-1);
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
    async blame(first: number, last: number): Promise<ContextCommit[]> {
      const data = await git('blame', '--no-textconv', '--line-porcelain', '--encoding=UTF-8', '-L', first + ',' + last, head, '--', name);
      const commits: ContextCommit[] = [];
      let hash = '', author = '', time = 0, subject = '';
      for (const row of data.toString().split('\n')) {
        if (row.startsWith('\t')) commits.push({ hash, author, time, subject });
        else if (row.startsWith('author ')) author = row.slice(7);
        else if (row.startsWith('committer-time ')) time = Number(row.slice(15));
        else if (row.startsWith('summary ')) subject = row.slice(8);
        else if (/^[0-9a-f]{40,64} /.test(row)) hash = row.split(' ', 1)[0];
      }
      return commits;
    }
  };
}
