import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { chmod, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { resolveEngineRuntime, type EngineManifest } from '../src/engine-runtime';

const version = '0.2.3';
const raw = Buffer.from('test runtime executable bytes');
const zipped = gzipSync(raw);
const asset = { sha256: createHash('sha256').update(raw).digest('hex'), bytes: raw.length };
const manifest: EngineManifest = { version, assets: { 'linux-x64': asset, 'win32-arm64': asset } };
const linux = { platform: 'linux', arch: 'x64' };
const offline: typeof fetch = async () => { throw new Error('unexpected network access'); };

test('first install from a local release archive never fetches or trusts corrupt bytes', async t => {
  const root=await storage(t), offlineDirectory=path.join(root,'offline');
  await fs.mkdir(offlineDirectory);
  const file=path.join(offlineDirectory,'dynsight-engine-linux-x64.gz');
  const options={ ...linux, offlineDirectory, fetcher:offline };
  await assert.rejects(resolveEngineRuntime(root, version, manifest, options),/ENOENT/);
  await writeFile(file,gzipSync(Buffer.alloc(raw.length)));
  await assert.rejects(resolveEngineRuntime(root, version, manifest, options),/checksum/);
  await writeFile(file,zipped);
  assert.deepEqual(await readFile(await resolveEngineRuntime(root, version, manifest, options)),raw);
});

async function storage(t: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), 'dynsight-installer-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('installs the verified raw executable and reuses the cache offline', async t => {
  const root = await storage(t);
  const result = await resolveEngineRuntime(root, version, manifest, { ...linux, fetcher: async url => {
    assert.equal(url, `https://github.com/mrdy-lee-ess/dyTools/releases/download/dynsight-v${version}/dynsight-engine-linux-x64.gz`);
    return new Response(zipped);
  } });
  assert.equal(result, path.join(root, 'engines', version, 'linux-x64', 'node'));
  assert.deepEqual(await readFile(result), raw);
  if (process.platform !== 'win32') {
    assert.equal((await stat(result)).mode & 0o777, 0o700);
    await chmod(result, 0o600);
  }
  assert.equal(await resolveEngineRuntime(root, version, manifest, { ...linux, fetcher: offline }), result);
  if (process.platform !== 'win32') assert.equal((await stat(result)).mode & 0o777, 0o700);
});

test('repairs a same-size corrupt cache only after verifying replacement contents', async t => {
  const root = await storage(t);
  const install = (bytes: Buffer) => resolveEngineRuntime(root, version, manifest,
    { ...linux, fetcher: async () => new Response(gzipSync(bytes)) });
  const file = await install(raw), corrupt = Buffer.alloc(raw.length, 0x61);
  await writeFile(file, corrupt);
  await assert.rejects(install(corrupt), /checksum/i);
  assert.deepEqual(await readFile(file), corrupt);
  assert.equal(await install(raw), file);
  assert.deepEqual(await readFile(file), raw);
  assert.deepEqual(await readdir(path.dirname(file)), ['node']);
});

test('rejects a mismatched version, unknown target, or malformed asset before using disk or network', async t => {
  const root = await storage(t);
  let attempts = 0;
  const fetcher: typeof fetch = async () => { attempts++; return new Response(zipped); };
  for (const bad of [
    { ...manifest, version: '0.2.2' }, { version, assets: {} },
    { version, assets: { 'linux-x64': { ...asset, sha256: 'no' } } },
    ...[0, 1.5, Number.MAX_SAFE_INTEGER].map(bytes => ({ version, assets: { 'linux-x64': { ...asset, bytes } } })),
    { version, assets: { ...manifest.assets, '../outside-x64': asset } }
  ]) await assert.rejects(resolveEngineRuntime(root, version, bad, { ...linux, fetcher }));
  for (const platform of ['../linux', 'solaris']) {
    const bad = { version, assets: { [`${platform}-x64`]: asset } };
    await assert.rejects(resolveEngineRuntime(root, version, bad, { platform, arch: 'x64', fetcher }));
  }
  const traversal = '../0.2.3';
  await assert.rejects(resolveEngineRuntime(root, traversal, { ...manifest, version: traversal }, { ...linux, fetcher }));
  assert.equal(attempts, 0);
  assert.deepEqual(await readdir(root), []);
});

test('short, oversized, invalid, interrupted and HTTP-error downloads leave no installed or partial binary', async t => {
  const root = await storage(t);
  const directory = path.join(root, 'engines', version, 'linux-x64');
  const interrupted = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(zipped.subarray(0, 12)); },
    pull(controller) { controller.error(new Error('network connection lost')); }
  });
  for (const response of [new Response(gzipSync(raw.subarray(1))), new Response(gzipSync(Buffer.alloc(2 ** 20))),
    new Response('invalid gzip'), new Response(interrupted), new Response('offline', { status: 503 })]) {
    await assert.rejects(resolveEngineRuntime(root, version, manifest, { ...linux, fetcher: async () => response }));
    assert.deepEqual(await readdir(directory), []);
  }
});

test('deactivation can cancel a started engine download and remove its staging file', { timeout: 3000 }, async t => {
  const root = await storage(t), abort = new AbortController();
  let began!: () => void;
  let cancelled = false;
  const streaming = new Promise<void>(resolve => { began = resolve; });
  let pulls = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (++pulls === 1) controller.enqueue(zipped.subarray(0, 12));
      else { began(); return new Promise<void>(() => {}); }
    },
    cancel() { cancelled = true; }
  });
  const installing = resolveEngineRuntime(root, version, manifest, { ...linux, signal: abort.signal,
    fetcher: async () => new Response(body) });
  await streaming;
  abort.abort();
  await assert.rejects(installing, { name: 'AbortError' });
  assert.ok(cancelled);
  assert.deepEqual(await readdir(path.join(root, 'engines', version, 'linux-x64')), []);
});

test('concurrent Windows-target installs publish one complete node.exe', async t => {
  const root = await storage(t);
  const install = () => resolveEngineRuntime(root, version, manifest,
    { platform: 'win32', arch: 'arm64', fetcher: async () => new Response(zipped) });
  const [first, second] = await Promise.all([install(), install()]);
  assert.equal(first, path.join(root, 'engines', version, 'win32-arm64', 'node.exe'));
  assert.equal(first, second);
  assert.deepEqual(await readFile(first), raw);
  assert.deepEqual(await readdir(path.dirname(first)), ['node.exe']);
});

test('when Windows locks the destination, only accept a verified winner', async t => {
  const root = await storage(t);
  let winner = Buffer.alloc(raw.length);
  t.mock.method(fs, 'rename', async (_from: string, to: string) => {
    await writeFile(to, winner);
    throw Object.assign(new Error('destination in use'), { code: 'EPERM' });
  });
  const install = () => resolveEngineRuntime(root, version, manifest,
    { platform: 'win32', arch: 'arm64', fetcher: async () => new Response(zipped) });
  await assert.rejects(install(), /destination in use/);
  winner = raw;
  const file = await install();
  assert.deepEqual(await readFile(file), raw);
  assert.deepEqual(await readdir(path.dirname(file)), ['node.exe']);
});

test('stops consuming a download as soon as its expanded data exceeds the manifest size', { timeout: 3000 }, async t => {
  const root = await storage(t);
  let cancelled = false;
  const unending = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(gzipSync(Buffer.alloc(1024 * 1024))); },
    pull() { return new Promise<void>(() => {}); },
    cancel() { cancelled = true; }
  });
  await assert.rejects(resolveEngineRuntime(root, version, manifest,
    { ...linux, fetcher: async () => new Response(unending) }), /size/i);
  assert.equal(cancelled, true);
});
