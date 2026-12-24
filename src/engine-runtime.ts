import { createHash, type Hash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream } from 'node:stream/web';
import { createGunzip } from 'node:zlib';
import { releaseDownloadUrl } from './updates';

export interface EngineManifest {
  version: string;
  assets: Record<string, { sha256: string; bytes: number }>;
}
type EngineAsset = EngineManifest['assets'][string];
const supportedTarget = /^(win32|darwin|linux)-(x64|arm64)$/;
const maxBytes = 256 * 1024 * 1024;

async function verifiedCache(file: string, asset: EngineAsset): Promise<boolean> {
  try {
    const info = await lstat(file);
    if (!info.isFile() || info.size !== asset.bytes) return false;
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(file, { end: asset.bytes })) hash.update(chunk);
    if (hash.digest('hex') !== asset.sha256.toLowerCase()) return false;
    if (process.platform !== 'win32' && (info.mode & 0o7777) !== 0o700) await chmod(file, 0o700);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

function limitBytes(limit: number, hash?: Hash) {
  let size = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, next) {
      size += chunk.length;
      if (size > limit) return next(new Error('Engine download exceeds its size limit.'));
      hash?.update(chunk);
      next(null, chunk);
    },
    flush(next) {
      next(hash && size !== limit ? new Error('Engine executable size does not match the manifest.') : undefined);
    }
  });
}

export async function resolveEngineRuntime(storageRoot: string, version: string, manifest: EngineManifest,
  options: { platform?: string; arch?: string; fetcher?: typeof fetch; signal?: AbortSignal; offlineDirectory?: string } = {}): Promise<string> {
  if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version) || manifest?.version !== version)
    throw new Error('Engine manifest version does not match this extension.');
  const platform = options.platform ?? process.platform, key = `${platform}-${options.arch ?? process.arch}`;
  for (const [target, entry] of Object.entries(manifest.assets ?? {})) {
    if (!supportedTarget.test(target) || typeof entry?.sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(entry.sha256)
      || !Number.isSafeInteger(entry.bytes) || entry.bytes <= 0 || entry.bytes > maxBytes)
      throw new Error(`Invalid engine manifest asset for ${target}.`);
  }
  if (!supportedTarget.test(key) || !manifest.assets || !Object.hasOwn(manifest.assets, key))
    throw new Error(`No Dynsight engine is available for ${key}.`);
  const asset = manifest.assets[key];
  const directory = path.join(storageRoot, 'engines', version, key);
  const file = path.join(directory, platform === 'win32' ? 'node.exe' : 'node');
  if (await verifiedCache(file, asset)) return file;

  await mkdir(directory, { recursive: true, mode: 0o700 });
  const name = `dynsight-engine-${key}.gz`;
  const timeout = AbortSignal.timeout(180_000);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  const staging = await mkdtemp(path.join(directory, '.install-'));
  const candidate = path.join(staging, path.basename(file));
  try {
    const hash = createHash('sha256');
    let source: Readable;
    if (options.offlineDirectory) {
      if (!path.isAbsolute(options.offlineDirectory)) throw new Error('An absolute offline engine directory is required.');
      const archive = path.join(options.offlineDirectory, name);
      if (!(await lstat(archive)).isFile()) throw new Error('Expected a regular offline engine archive.');
      source = createReadStream(archive);
    } else {
      const response = await (options.fetcher ?? fetch)(releaseDownloadUrl(version, name), { signal });
      if (!response.ok || !response.body) {
        await response.body?.cancel();
        throw new Error(`Cannot download the Dynsight engine (HTTP ${response.status}).`);
      }
      source = Readable.fromWeb(response.body as ReadableStream<Uint8Array>);
    }
    await pipeline(source, limitBytes(maxBytes), createGunzip(), limitBytes(asset.bytes, hash),
      createWriteStream(candidate, { flags: 'wx', mode: 0o600 }), { signal });
    if (hash.digest('hex') !== asset.sha256.toLowerCase()) throw new Error('Engine executable checksum does not match the manifest.');
    if (process.platform !== 'win32') await chmod(candidate, 0o700);
    try { await rename(candidate, file); }
    catch (error) {
      // Windows can deny replacement of a binary already in use by another window.
      if (!(await verifiedCache(file, asset))) throw error;
    }
    return file;
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
