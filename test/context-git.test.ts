import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openContextGit } from '../src/context-git';

function fixture(t: TestContext) {
  const cwd = mkdtempSync(path.join(tmpdir(), 'dynsight git '));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const run = (...args: string[]) => execFileSync('git', ['-c', 'user.name=J Lee', '-c', 'user.email=test@example.com',
    '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8' }).trim();
  run('init', '-q');
  mkdirSync(path.join(cwd, 'src'));
  const file = path.join(cwd, 'src', '-제어 [1].c');
  const commit = (text: string, subject: string) => {
    writeFileSync(file, text);
    run('add', '.'); run('commit', '-qm', subject);
    return run('rev-parse', 'HEAD');
  };
  const base = 'int task(void)\n{\n  debug();\n  return 1;\n}\nint other(void) { return 0; }\n';
  const first = commit(base, 'Create task');
  const body = base.replace('return 1', 'return 2');
  const edit = commit(body, '값 변경');
  const shorter = body.replace('  debug();\n', '');
  const deletion = commit(shorter, 'Remove debug <trace>');
  const text = shorter.replace('return 0', 'return 3');
  commit(text, 'Unrelated edit');
  return { file, text, first, edit, deletion, at: Number(run('show', '-s', '--format=%ct', deletion)) };
}

test('Context history follows the whole function, including a deletion, without the adjacent edit', async t => {
  const f = fixture(t);
  const git = await openContextGit(f.file, f.text.replace(/\n/g, '\r\n'), 'utf8', t.signal);
  assert.ok(git && git !== 'changed');
  const page = await git.history(1, 4, 0, 2);
  assert.equal(await git.initialHash(1, 4), f.first);
  assert.deepEqual(page[0], { hash: f.deletion, author: 'J Lee', time: f.at, subject: 'Remove debug <trace>' });
  assert.equal(page[1].subject, '값 변경');
  assert.equal(page.length, 2);
  assert.deepEqual((await git.history(1, 4, 2, 2)).map(c => c.hash), [f.first]);
  const patch = await git.diff(1, 4, 0, f.deletion);
  assert.match(patch, /^-  debug\(\);/m);
  assert.doesNotMatch(patch, /other\(/);
  assert.match(await git.diff(1, 4, 1, f.edit), /^\+  return 2;/m);
  assert.match(await git.diff(1, 4, 2, f.first), /^\+int task/m);
  await assert.rejects(git.diff(1, 4, 0, f.first));
});

test('Context blame identifies each hovered line independently of the latest function commit', async t => {
  const f = fixture(t);
  const cwd = path.dirname(f.file);
  writeFileSync(path.join(cwd, '.gitattributes'), '*.c diff=converted\n');
  execFileSync('git', ['config', 'diff.converted.textconv', 'git version'], { cwd });
  const git = await openContextGit(f.file, f.text, 'utf8', t.signal);
  assert.ok(git && git !== 'changed');
  const lines = await git.blame(2, 4);
  assert.deepEqual(lines.map(c => c.hash), [f.first, f.edit, f.first]);
  assert.equal(lines[1].subject, '값 변경');
  assert.equal(lines[1].author, 'J Lee');
});

test('Context refuses mismatched source offsets and omits controls for untracked files', async t => {
  const f = fixture(t);
  assert.equal(await openContextGit(f.file, '\n' + f.text, 'utf8', t.signal), 'changed');
  assert.equal(await openContextGit(f.file + '.new', f.text, 'utf8', t.signal), undefined);
});

test('Context still reads Git when Electron drops an empty Git configuration value', async t => {
  const f = fixture(t);
  const original = process.env;
  try {
    process.env = { ...original, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'credential.helper' };
    delete process.env.GIT_CONFIG_VALUE_0;
    const git = await openContextGit(f.file, f.text, 'utf8', t.signal);
    assert.ok(git && git !== 'changed');
    assert.equal((await git.history(1, 4, 0, 1))[0].hash, f.deletion);
    assert.equal(process.env.GIT_CONFIG_VALUE_0, undefined);
  } finally { process.env = original; }
});
