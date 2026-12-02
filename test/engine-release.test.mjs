import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createGunzip, gzipSync } from 'node:zlib';

const script = fileURLToPath(new URL('../scripts/package-engine.mjs', import.meta.url));

async function workspace(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'dynsight-engine-release-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(path.join(root, 'package.json'), '{"version":"9.8.7"}');
  return root;
}

test('offline packaging pins the decompressed native executable for this extension version', async t => {
  const cwd = await workspace(t);
  // CI may use a distribution whose license lives outside its Node prefix.
  const fixtureLicense = 'Node.js development license fixture\n';
  await writeFile(path.join(cwd, 'LICENSE.fixture'), fixtureLicense);
  const run = spawnSync(process.execPath, [script, '--local-node', process.execPath, '--local-license', 'LICENSE.fixture'], { cwd, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  const key = process.platform + '-' + process.arch;
  const original = createHash('sha256');
  await pipeline(createReadStream(process.execPath), original);
  const sha256 = original.digest('hex');
  const manifest = JSON.parse(await readFile(path.join(cwd, 'dist/engine-manifest.json'), 'utf8'));
  assert.deepEqual(manifest, { version: '9.8.7', assets: { [key]: { sha256, bytes: (await stat(process.execPath)).size } } });
  const decompressed = createHash('sha256');
  await pipeline(createReadStream(path.join(cwd, 'artifacts', 'dynsight-engine-' + key + '.gz')), createGunzip(), decompressed);
  assert.equal(decompressed.digest('hex'), sha256);
  const license = await readFile(path.join(cwd, 'dist/dynsight-engine-LICENSE.txt'), 'utf8');
  assert.equal(license, fixtureLicense);
  assert.equal(await readFile(path.join(cwd, 'artifacts/dynsight-engine-LICENSE.txt'), 'utf8'), license);
  await assert.rejects(stat(path.join(cwd, 'artifacts/.engine-release-cache.json')), { code: 'ENOENT' });
});

test('--ensure reuses six verified assets across extension versions and detects a replaced gzip', async t => {
  const cwd = await workspace(t);
  const directory = path.join(cwd, 'artifacts');
  await mkdir(directory);
  const license = 'Node release license fixture';
  await writeFile(path.join(directory, 'dynsight-engine-LICENSE.txt'), license);
  const digest = data => createHash('sha256').update(data).digest('hex');
  const assets = {};
  for (const key of ['win32-x64', 'win32-arm64', 'linux-x64', 'linux-arm64', 'darwin-x64', 'darwin-arm64']) {
    assets[key] = { sha256: digest(key), bytes: Buffer.byteLength(key) };
    await writeFile(path.join(directory, 'dynsight-engine-' + key + '.gz'), gzipSync(key));
  }
  await writeFile(path.join(directory, '.engine-release-cache.json'), JSON.stringify({
    nodeVersion: '22.23.5', assets, licenseSha256: digest(license),
  }));
  const inject = 'data:text/javascript,' + encodeURIComponent("globalThis.fetch = () => { throw new Error('upstream requested'); };");
  const ensure = () => spawnSync(process.execPath, ['--import', inject, script, '--ensure'], { cwd, encoding: 'utf8' });
  const reused = ensure();
  assert.equal(reused.status, 0, reused.stderr);
  assert.deepEqual(JSON.parse(await readFile(path.join(cwd, 'dist/engine-manifest.json'), 'utf8')), { version: '9.8.7', assets });
  assert.equal(await readFile(path.join(cwd, 'dist/dynsight-engine-LICENSE.txt'), 'utf8'), license);
  await writeFile(path.join(directory, 'dynsight-engine-linux-arm64.gz'), gzipSync('wrong-bytes'));
  const replaced = ensure();
  assert.notEqual(replaced.status, 0);
  assert.match(replaced.stderr, /upstream requested/);
});

test('a download with the wrong upstream checksum cannot generate a release manifest', async t => {
  const cwd = await workspace(t);
  const inject = 'data:text/javascript,' + encodeURIComponent("globalThis.fetch = async () => new Response('invalid archive');");
  const run = spawnSync(process.execPath, ['--import', inject, script], { cwd, encoding: 'utf8' });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /upstream SHA-256 mismatch/);
  await assert.rejects(stat(path.join(cwd, 'dist/engine-manifest.json')), { code: 'ENOENT' });
});
