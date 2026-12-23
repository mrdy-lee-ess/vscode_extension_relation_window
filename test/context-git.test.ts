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
  return { file, text, first, edit, deletion, run, commit, at: Number(run('show', '-s', '--format=%ct', deletion)) };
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

test('Context details follow the selected commit and include the full message and repository changes', async t => {
  const f = fixture(t);
  const message = '검사 조정 <trace>\n\nKeep the original value.\nSecond line.';
  writeFileSync(path.join(path.dirname(f.file), '..', 'limit.bin'), Buffer.from([0, 1]));
  const text = f.text.replace('return 2', 'return 7');
  const hash = f.commit(text, message);
  const git = await openContextGit(f.file, text, 'utf8', t.signal);
  assert.ok(git && git !== 'changed');
  const [selected] = await git.history(1, 4, 0, 1);
  assert.equal(selected.hash, hash);
  f.commit(f.text, 'Later commit');
  const detail = await git.details(selected.hash);
  assert.equal(detail.email, 'test@example.com');
  assert.equal(detail.date, f.run('show', '-s', '--format=%cI', hash));
  assert.equal(detail.message, message);
  assert.equal(detail.fileCount, 2);
  assert.deepEqual(detail.files, [
    { path: 'limit.bin', added: '-', removed: '-' },
    { path: 'src/-제어 [1].c', added: '1', removed: '1' }
  ]);
});

test('Context uses the same mailmap identity for history, blame and commit details', async t => {
  const f = fixture(t);
  const mailmap = path.join(path.dirname(f.file), '..', '.mailmap');
  writeFileSync(mailmap, 'Lee <lee@example.com> J Lee <test@example.com>\n');
  const git = await openContextGit(f.file, f.text, 'utf8', t.signal);
  assert.ok(git && git !== 'changed');
  const [entry] = await git.history(3, 3, 0, 1);
  const [line] = await git.blame(3, 3);
  assert.ok(line !== 'uncommitted');
  assert.equal(entry.hash, line.hash);
  const info = await git.details(entry.hash);
  assert.deepEqual([entry.author, line.author, info.author, info.email], ['Lee', 'Lee', 'Lee', 'lee@example.com']);
  writeFileSync(mailmap, 'J. Lee <new@example.com> J Lee <test@example.com>\n');
  const updated = await git.details(entry.hash);
  assert.deepEqual([updated.author, updated.email], ['J. Lee', 'new@example.com']);
});

test('Context blame identifies each hovered line independently of the latest function commit', async t => {
  const f = fixture(t);
  const cwd = path.dirname(f.file);
  writeFileSync(path.join(cwd, '.gitattributes'), '*.c diff=converted\n');
  execFileSync('git', ['config', 'diff.converted.textconv', 'git version'], { cwd });
  const git = await openContextGit(f.file, f.text, 'utf8', t.signal);
  assert.ok(git && git !== 'changed');
  const lines = await git.blame(2, 4);
  assert.deepEqual(lines.map(c => c === 'uncommitted' ? c : c.hash), [f.first, f.edit, f.first]);
  assert.ok(lines[1] !== 'uncommitted');
  assert.equal(lines[1].subject, '값 변경');
  assert.equal(lines[1].author, 'J Lee');
});

test('Context maps shifted previews to the committed function and keeps mixed line attribution', async t => {
  const f = fixture(t);
  const current = ('// local\n\n' + f.text).replace('  return 2;', '  check();\n  return 2;');
  const git = await openContextGit(f.file, current.replace(/\n/g, '\r\n'), 'utf8', t.signal);
  assert.ok(git && git !== 'changed');
  assert.equal((await git.history(3, 7, 0, 1))[0].hash, f.deletion);
  assert.equal((await git.history(3, 7, 1, 1))[0].hash, f.edit);
  assert.equal(await git.initialHash(3, 7), f.first);
  assert.match(await git.diff(3, 7, 0, f.deletion), /^-  debug\(\);/m);
  const lines = await git.blame(4, 7);
  assert.deepEqual(lines.map(c => c === 'uncommitted' ? c : c.hash), [f.first, 'uncommitted', f.edit, f.first]);
  assert.deepEqual(await git.blame(1, 2), ['uncommitted', 'uncommitted']);
});

test('Context compares the preview with HEAD including staged edits, unsaved replacements and deletions', async t => {
  const f = fixture(t);
  const staged = f.text.replace('return 2;', 'return 4;');
  writeFileSync(f.file, staged);
  f.run('add', '.');
  const stagedBefore = f.run('diff', '--cached');
  const changes = staged.replace('return 3;', 'return 5;');
  const git = await openContextGit(f.file, changes, 'utf8', t.signal);
  assert.ok(git && git !== 'changed');
  const lines = await git.blame(1, 5);
  assert.deepEqual(lines.map(c => c === 'uncommitted' ? c : c.hash), [f.first, f.first, 'uncommitted', f.first, 'uncommitted']);
  assert.equal((await git.history(1, 4, 0, 1))[0].hash, f.deletion);
  const removed = await openContextGit(f.file, f.text.replace('  return 2;\n', ''), 'utf8', t.signal);
  assert.ok(removed && removed !== 'changed');
  const after = await removed.blame(2, 4);
  assert.deepEqual(after.map(c => c === 'uncommitted' ? c : c.subject), ['Create task', 'Create task', 'Unrelated edit']);
  assert.equal((await removed.history(1, 3, 0, 1))[0].hash, f.deletion);
  assert.equal(f.run('diff', '--cached'), stagedBefore);
  assert.equal(f.run('diff'), '');
});

test('Context keeps existing history after an adjacent edit and never borrows it for an inserted function', async t => {
  const f = fixture(t);
  const current = 'int added(void) { return 8; }\n' + f.text.replace('return 3', 'return 9');
  const git = await openContextGit(f.file, current, 'utf8', t.signal);
  assert.ok(git && git !== 'changed');
  assert.deepEqual(await git.history(1, 1, 0, 1), []);
  assert.equal(await git.initialHash(1, 1), undefined);
  assert.deepEqual(await git.blame(1, 1), ['uncommitted']);
  assert.equal((await git.history(2, 5, 0, 1))[0].hash, f.deletion);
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

test('Editing the body of a one-line function retains its own history without attributing a replacement function', async t => {
  const f = fixture(t);
  const text = f.text.replace('return 3;', 'return 5;');
  const git = await openContextGit(f.file, text, 'utf8', t.signal);
  assert.ok(git && git !== 'changed');
  assert.deepEqual(await git.blame(5, 5), ['uncommitted']);
  assert.equal((await git.history(5, 5, 0, 1))[0]?.subject, 'Unrelated edit');
  assert.equal(await git.initialHash(5, 5), f.first);
  const replaced = await openContextGit(f.file, text.replace('other(void)', 'added(void)'), 'utf8', t.signal);
  assert.ok(replaced && replaced !== 'changed');
  assert.deepEqual(await replaced.history(5, 5, 0, 1), []);
});

test('Context treats a repeated line after a local insertion as a single edit and keeps the suffix', async t => {
  const f = fixture(t);
  const git = await openContextGit(f.file, f.text.replace('  return 2;', '  return 2;\n  return 2;'), 'utf8', t.signal);
  assert.ok(git && git !== 'changed');
  const lines = await git.blame(3, 6);
  assert.deepEqual(lines.map(c => c === 'uncommitted' ? c : c.subject), ['값 변경', 'uncommitted', 'Create task', 'Unrelated edit']);
});

test('A new multiline function does not borrow an adjacent identical return type or its history', async t => {
  const f = fixture(t);
  const existing = 'static void\nexisting(void)\n{\n  task();\n}\n';
  const added = 'static void\nadded(void)\n{\n  other();\n}\n';
  const prior = f.commit(existing + f.text, 'Create existing');
  const git = await openContextGit(f.file, added + existing + f.text, 'utf8', t.signal);
  assert.ok(git && git !== 'changed');
  assert.deepEqual(await git.history(1, 5, 0, 1), []);
  assert.deepEqual(await git.blame(1, 5), Array(5).fill('uncommitted'));
  const kept = await git.blame(6, 10);
  assert.ok(kept.every(c => c !== 'uncommitted' && c.hash === prior));
  f.commit(added + existing + f.text, 'Prepend added');
  const removed = await openContextGit(f.file, existing + f.text, 'utf8', t.signal);
  assert.ok(removed && removed !== 'changed');
  const fresh = await openContextGit(f.file, added + existing + f.text, 'utf8', t.signal);
  assert.ok(fresh && fresh !== 'changed');
  assert.deepEqual(await removed.history(1, 5, 0, 2), await fresh.history(6, 10, 0, 2));
  assert.deepEqual(await removed.blame(1, 5), await fresh.blame(6, 10));
  assert.equal((await git.history(6, 10, 0, 1))[0].hash, prior, 'the previous session stays pinned');
});

test('Context withholds uncertain attribution if a comparison exceeds the edit budget', async t => {
  const f = fixture(t);
  const large = f.text + 'added();\n'.repeat(4100);
  assert.equal(await openContextGit(f.file, large, 'utf8', t.signal), 'changed');
});

test('A moved return type never takes the blame of an intervening removed comment', async t => {
  const f = fixture(t);
  const existing = 'static void\nexisting(void)\n{\n  task();\n}\n';
  const prior = f.commit(existing + f.text, 'Create existing');
  f.commit(existing.replace('existing(void)', '/* old comment */\nexisting(void)') + f.text, 'Add comment');
  const preview = 'static void\nadded(void)\n{\n  other();\n}\n' + existing + f.text;
  const git = await openContextGit(f.file, preview, 'utf8', t.signal);
  assert.ok(git && git !== 'changed');
  const [type] = await git.blame(6, 6);
  assert.ok(type !== 'uncommitted');
  assert.equal(type.hash, prior);
});
