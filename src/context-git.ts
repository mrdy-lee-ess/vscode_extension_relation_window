import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import { diffArrays } from 'diff';
import { sourceDecoder } from './source-encoding';

export interface ContextCommit { hash: string; author: string; time: number; subject: string }

export interface ContextCommitDetails {
  author: string; email: string; date: string; message: string; fileCount: number;
  files: { path: string; added: string; removed: string }[];
}

export type ContextLine = ContextCommit | 'uncommitted';

const run = promisify(execFile);

// Map preview lines to one-based HEAD coordinates. Insertions and replacements
// have no blame. A retained signature can still anchor a one-line function's log.
function mapLines(head: string, preview: string) {
  const limit = 250_000;
  const before = head.split('\n', limit + 1), after = preview.split('\n', limit + 1);
  if (before.length > limit || after.length > limit) return;
  if (before.at(-1) === '') before.pop();
  if (after.at(-1) === '') after.pop();
  const changes = diffArrays(before, after, { timeout: 80, maxEditLength: 4096 });
  if (!changes) return;
  const rows = new Uint32Array(after.length + 1);
  const signatures = new Map<number, number>();
  let oldLine = 1, newLine = 1;
  for (const [index, change] of changes.entries()) {
    if (!change.added && !change.removed) {
      for (let i = 0; i < change.count; i++) rows[newLine++] = oldLine++;
      continue;
    }
    const next = changes[index + 1];
    if (change.removed && next?.added && next.count === change.count) {
      for (const [i, line] of change.value.entries()) {
        const signature = line.slice(0, line.indexOf('{') + 1);
        if (signature.includes(')') && next.value[i].startsWith(signature)) signatures.set(newLine + i, oldLine + i);
      }
    }
    // A repeated return type can align with a newly inserted definition.
    // Keep it with the unchanged name immediately after the edit.
    const preceding = newLine - 1;
    if (change.added) newLine += change.count;
    else oldLine += change.count;
    const last = change.value[change.count - 1];
    if (rows[preceding] && next && !next.added && !next.removed && last === after[preceding - 1] &&
        /^[\w \t*]+$/.test(last) && /^\s*\w+\s*\(/.test(next.value[0])) {
      if (change.added) {
        rows[newLine - 1] = rows[preceding];
        rows[preceding] = 0;
      } else rows[preceding] = oldLine - 1;
    }
  }
  return { rows, signatures };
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
  let head: string, mapping: ReturnType<typeof mapLines>;
  try {
    head = (await git('rev-parse', '--verify', 'HEAD')).toString().trim();
    const source = await git('cat-file', 'blob', head + ':./' + name);
    const original = decode(source).replace(/\r\n/g, '\n'), preview = text.replace(/\r\n/g, '\n');
    if (original !== preview) {
      mapping = mapLines(original, preview);
      if (!mapping) return 'changed' as const;
    }
  } catch { return undefined; }

  // Follow the same range from a pinned revision, even if a later commit moved the function.
  const headLine = (line: number) => mapping ? mapping.rows[line] : line;
  const historyLine = (line: number) => headLine(line) || mapping?.signatures.get(line);
  const log = async (first: number, last: number, ...format: string[]) => {
    while (first <= last && !historyLine(first)) first++;
    while (last >= first && !historyLine(last)) last--;
    if (first > last) return Buffer.alloc(0);
    return git('log', '--no-color', '--no-ext-diff', '--no-textconv', '--no-show-signature', '-L',
      historyLine(first) + ',' + historyLine(last) + ':' + name, ...format, head);
  };
  return {
    isUncommitted: (line: number) => headLine(line) === 0,
    async initialHash(first: number, last: number) {
      const hashes = await log(first, last, '--no-patch', '--format=%H');
      return hashes.toString().trim().split('\n').at(-1) || undefined;
    },
    async history(first: number, last: number, skip: number, count: number): Promise<ContextCommit[]> {
      const data = await log(first, last, '--skip=' + skip, '-n', String(count), '--no-patch', '--encoding=UTF-8', '--format=%H%x00%aN%x00%ct%x00%s');
      return data.toString().split('\n').filter(Boolean).map(row => {
        const [hash, author, time, subject] = row.split('\0');
        return { hash, author, time: Number(time), subject };
      });
    },
    async details(hash: string): Promise<ContextCommitDetails> {
      const data = await git('-c', 'core.quotePath=false', 'show', '--no-color', '--no-ext-diff', '--no-textconv',
        '--no-show-signature', '--no-notes', '--encoding=UTF-8', '--format=%H%x00%aN%x00%aE%x00%cI%x00%B%x00',
        '--first-parent', '--numstat', '--no-relative', hash, '--');
      const [id, author, email, date, message, stats] = data.toString().split('\0');
      if (id !== hash) throw new Error('Unexpected commit');
      // Git quotes tabs and newlines in paths. Keep its rename notation and binary markers.
      const rows = stats.split('\n').filter(Boolean);
      const files = rows.slice(0, 100).map(row => {
        const [added, removed, path] = row.split('\t');
        return { path, added, removed };
      });
      return { author, email, date, message: message.trimEnd(), files, fileCount: rows.length };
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
