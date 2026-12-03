import { FileAnalysis, fileKey } from './model';
import { unpackRegistrations } from './registration-storage';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { copyFile, link, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { StringDecoder } from 'node:string_decoder';
import { createGunzip, createGzip } from 'node:zlib';
import { processHasExited } from './scratch-directory';

export interface CachedAnalysis { raw: FileAnalysis; derived: FileAnalysis; skip: boolean; expandMacros: boolean }
export interface CacheSaveResult { saved: boolean; reason?: string; limitReached?: true }
interface Entry { uri: string; name: string; digest: string; source: string; skip: boolean; expandMacros: boolean }
type StoredRecord = CachedAnalysis & { removed?: (keyof FileAnalysis)[] };
// Bump only when parsing, macro expansion, callback derivation or stored analysis
// semantics change. UI, packaging and other compatible releases keep this value.
export const ANALYSIS_CACHE_VERSION = 21;
export type CacheIncompatibility = 'analysis-version' | 'workspace-settings' | 'legacy-format';
interface Manifest { legacyRoots?: string[]; schema: 2; analysisVersion: number; key: string; generation: string; previous?: string; entries: Entry[]; callbackPolicy?: string; retryable?: boolean }
const workerFields = new Set(['packedRegistrations', 'text', 'programs', 'initializers', 'argumentPrograms', 'registrationPrograms', 'registrationInitializers', 'statementConditions']);
const maxFiles = 10_000, maxRecordBytes = 64 * 1024 * 1024, maxGenerationBytes = 1024 * 1024 * 1024;
const maxManifestBytes = 4 * 1024 * 1024;
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const digestPattern = /^[a-f0-9]{64}$/;
const generationPattern = /^generation-[a-f0-9-]{36}$/;
const pendingPattern = /^pending-([1-9][0-9]*)-([a-f0-9-]{36})$/;
class CacheSaveLimitError extends Error {}
async function boundedRead(filename: string, limit: number) {
  if ((await stat(filename)).size > limit) throw new Error('Analysis cache size limit');
  const data = await readFile(filename, 'utf8');
  if (Buffer.byteLength(data) > limit) throw new Error('Analysis cache size limit');
  return data;
}
async function readRecord(filename: string): Promise<{ record: StoredRecord; digest: string }> {
  if (filename.endsWith('.json')) {
    const data = await boundedRead(filename, maxRecordBytes);
    return { record: JSON.parse(data), digest: hash(data) };
  }
  if ((await stat(filename)).size > maxRecordBytes) throw new Error('Analysis cache size limit');
  const digest = createHash('sha256'), decoder = new StringDecoder('utf8');
  let parts: string[] = [], size = 0;
  const sections: unknown[] = [];
  // Each gzip record contains one JSON line for raw facts and one for derived facts and options.
  await pipeline(createReadStream(filename, { end: maxRecordBytes - 1 }), createGunzip(), async (input: AsyncIterable<Buffer>) => {
    for await (const bytes of input) {
      digest.update(bytes);
      for (let start = 0; start < bytes.length;) {
        const newline = bytes.indexOf(0x0a, start);
        const end = newline === -1 ? bytes.length : newline;
        size += end - start;
        if (size > maxRecordBytes || sections.length === 2) throw new Error('Analysis cache size limit');
        parts.push(decoder.write(bytes.subarray(start, end)));
        if (newline === -1) break;
        parts.push(decoder.end());
        sections.push(JSON.parse(parts.join('')));
        parts = []; size = 0; start = end + 1;
      }
    }
  });
  if (sections.length !== 2 || size) throw new Error('Invalid analysis cache record');
  const [raw, derived] = sections as [FileAnalysis, Omit<StoredRecord, 'raw'>];
  return { record: { ...derived, raw }, digest: digest.digest('hex') };
}
function validEntry(entry: Entry) {
  if (!entry || typeof entry.uri !== 'string' || !digestPattern.test(entry.digest) || !digestPattern.test(entry.source) ||
      typeof entry.skip !== 'boolean' || typeof entry.expandMacros !== 'boolean') return false;
  const prefix = hash(entry.uri);
  return entry.name === prefix + '.json' || entry.name === prefix + '.jsonl.gz';
}
function pendingSave(directory: string, pid: number, token: string) {
  const generation = `generation-${token}`;
  return { generation, directory: path.join(directory, generation),
    temporary: path.join(directory, `manifest-${token}.tmp`), marker: path.join(directory, `pending-${pid}-${token}`) };
}
async function removePendingSave(save: ReturnType<typeof pendingSave>, published: boolean) {
  await rm(save.temporary, { force: true });
  if (!published) await rm(save.directory, { recursive: true, force: true, maxRetries: 2 });
  await rm(save.marker, { force: true });
}
async function reclaimAbandonedSaves(directory: string) {
  const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
  const abandoned = entries.flatMap(entry => {
    const owner = entry.isFile() && pendingPattern.exec(entry.name);
    return owner && processHasExited(Number(owner[1])) ? [pendingSave(directory, Number(owner[1]), owner[2])] : [];
  });
  if (!abandoned.length) return;

  // Read the manifest after verifying the writers are gone. A writer could
  // have published successfully just before exiting and leaving its marker.
  let published: (string | undefined)[] = [];
  try {
    const manifest = JSON.parse(await boundedRead(path.join(directory, 'manifest.json'), maxManifestBytes)) as Manifest;
    if (!generationPattern.test(manifest.generation) ||
        (manifest.previous !== undefined && !generationPattern.test(manifest.previous))) return;
    published = [manifest.generation, manifest.previous];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return;
  }
  for (const save of abandoned)
    await removePendingSave(save, published.includes(save.generation)).catch(() => {});
}
function validFile(value: FileAnalysis, uri: string) {
  return !!value && fileKey(value) === uri && typeof value.text === 'string' && Array.isArray(value.symbols) &&
    Array.isArray(value.references) && Array.isArray(value.includes) && Array.isArray(value.issues);
}
// Analysis records contain plain JSON data, including nested function bodies.
function* cacheJson(value: unknown): Iterable<string> {
  if (Array.isArray(value)) {
    yield '[';
    let separator = '';
    for (const item of value) {
      yield separator;
      yield* cacheJson(item ?? null);
      separator = ',';
    }
    yield ']';
    return;
  }
  if (value === null || typeof value !== 'object') {
    yield JSON.stringify(value);
    return;
  }
  const fields = value as Record<string, unknown>;
  yield '{';
  let separator = '';
  for (const key of Object.keys(fields)) {
    const field = fields[key];
    if (field === undefined) continue;
    yield separator + JSON.stringify(key) + ':';
    yield* cacheJson(field);
    separator = ',';
  }
  yield '}';
}

async function writeCacheRecord(filename: string, record: Omit<CachedAnalysis, 'raw' | 'derived'> & {
  raw: object; derived: Partial<FileAnalysis>; removed: (keyof FileAnalysis)[];
}, limit: number, checkpoint?: () => void) {
  const digest = createHash('sha256');
  const { raw, ...derived } = record;
  let storedSize = 0;
  function* chunks() {
    for (const section of [raw, derived]) {
      const parts: string[] = [];
      let pending = 0, decodedSize = 0;
      for (const part of cacheJson(section)) {
        const bytes = Buffer.byteLength(part);
        decodedSize += bytes;
        if (decodedSize > maxRecordBytes) throw new CacheSaveLimitError('Analysis cache size limit');
        parts.push(part); pending += bytes;
        if (pending < 64 * 1024) continue;
        const chunk = parts.join('');
        digest.update(chunk);
        yield chunk;
        checkpoint?.();
        parts.length = 0; pending = 0;
      }
      parts.push('\n');
      const chunk = parts.join('');
      digest.update(chunk);
      yield chunk;
    }
  }
  async function* boundedOutput(output: AsyncIterable<Buffer>) {
    for await (const bytes of output) {
      storedSize += bytes.length;
      if (storedSize > limit) throw new CacheSaveLimitError('Analysis cache size limit');
      yield bytes;
    }
  }
  await pipeline(chunks(), createGzip({ level: 1 }), boundedOutput, createWriteStream(filename));
  return { size: storedSize, digest: digest.digest('hex') };
}

export class AnalysisCache {
  legacyRoots: string[] = [];
  state: 'missing' | 'ready' | 'incompatible' | 'invalid' = 'missing';
  reason?: CacheIncompatibility;
  savedVersion?: number;
  private manifest?: Manifest;
  private entries = new Map<string, Entry>();
  private constructor(private directory: string, private key: string, private analysisVersion: number) {}
  static async open(directory: string, key: string, analysisVersion = ANALYSIS_CACHE_VERSION) {
    const cache = new AnalysisCache(directory, key, analysisVersion);
    await reclaimAbandonedSaves(directory);
    try {
      const data = JSON.parse(await boundedRead(path.join(directory, 'manifest.json'), maxManifestBytes)) as Manifest;
      if (!Number.isSafeInteger(data.schema) || data.schema < 1 || typeof data.key !== 'string' || !generationPattern.test(data.generation) ||
        (data.previous !== undefined && (!generationPattern.test(data.previous) || data.previous === data.generation)) ||
        !Array.isArray(data.entries) || data.entries.length > maxFiles || data.entries.some(entry => !validEntry(entry)) ||
        new Set(data.entries.map(entry => entry.uri)).size !== data.entries.length) throw new Error('Invalid analysis cache');
      if (data.schema !== 2) { cache.state = 'incompatible'; cache.reason = 'legacy-format'; return cache; }
      if (!Number.isSafeInteger(data.analysisVersion) || data.analysisVersion < 1) throw new Error('Invalid analysis cache version');
      if (data.callbackPolicy !== undefined && typeof data.callbackPolicy !== 'string') throw new Error('Invalid callback policy');
      if (data.retryable !== undefined && typeof data.retryable !== 'boolean') throw new Error('Invalid callback retry state');
      cache.savedVersion = data.analysisVersion;
      if (data.analysisVersion !== analysisVersion || data.key !== key) {
        cache.state = 'incompatible'; cache.reason = data.analysisVersion !== analysisVersion ? 'analysis-version' : 'workspace-settings'; return cache;
      }
      cache.manifest = data; cache.entries = new Map(data.entries.map(entry => [entry.uri, entry])); cache.state = 'ready';
    } catch (error) { cache.state = (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'invalid'; }
    return cache;
  }
  async restore(uri: string, text: string, skip: boolean, expandMacros: boolean, propagateCallbacks = true): Promise<CachedAnalysis | undefined> {
    const entry = this.entries.get(uri);
    if (this.state !== 'ready' || !this.manifest || !entry || entry.source !== hash(text) || entry.skip !== skip || entry.expandMacros !== expandMacros) return;
    try {
      const { record, digest } = await readRecord(path.join(this.directory, this.manifest.generation, entry.name));
      if (digest !== entry.digest) throw new Error('Analysis cache checksum mismatch');
      if (record.raw?.context) { record.raw.text = text; record.raw.context.prepared.text = text; }
      record.derived = { ...record.raw, ...record.derived, text: record.raw?.text,
        programs: undefined, initializers: undefined, argumentPrograms: undefined, registrationPrograms: undefined, registrationInitializers: undefined, statementConditions: undefined };
      for (const key of record.removed ?? []) delete record.derived[key];
      if (!validFile(record.raw, uri) || !validFile(record.derived, uri) || record.raw.text !== text ||
        record.skip !== skip || record.expandMacros !== expandMacros || (record.raw.analysisPolicy?.propagateCallbacks ?? true) !== propagateCallbacks) throw new Error('Invalid analysis cache record');
      return record;
    } catch { this.state = 'invalid'; return; }
  }
  matches(uris: string[]) {
    // Recompute relationships from old fixed-deadline caches while retaining IR.
    return this.state === 'ready' && this.manifest?.callbackPolicy === 'manual-stop' && !this.manifest.retryable &&
      uris.length === this.entries.size && new Set(uris).size === uris.length && uris.every(uri => this.entries.has(uri));
  }
  async save(records: Iterable<CachedAnalysis>, reuseUris: ReadonlySet<string> = new Set(), checkpoint?: () => void): Promise<CacheSaveResult> {
    const pending = pendingSave(this.directory, process.pid, randomUUID());
    const { generation, directory, temporary, marker } = pending;
    const previous = this.manifest?.generation;
    const retired = this.manifest?.previous;
    let committed = false;
    try {
      await mkdir(this.directory, { recursive: true });
      await writeFile(marker, '', { flag: 'wx', mode: 0o600 });
      await mkdir(directory);
      const entries: Entry[] = [], seen = new Set<string>(); let bytes = 0, retryable = false;
      for (const record of records) {
        checkpoint?.();
        if (seen.has(fileKey(record.raw)) || seen.size >= maxFiles || fileKey(record.derived) !== fileKey(record.raw) || record.derived.text !== record.raw.text)
          throw new Error('Invalid analysis cache generation');
        seen.add(fileKey(record.raw));
        retryable ||= record.derived.callbackDiagnostics?.some(detail => ['cancelled', 'time', 'memory', 'work'].includes(detail.kind)) ?? false;
        retryable ||= record.derived.issues.some(issue => /analysis cancelled|memory budget|analysis (?:time )?budget|work limit/i.test(issue));
        const cached = this.entries.get(fileKey(record.raw));
        // The Worker proves that the compressed record's input and derived snapshot are unchanged.
        if (reuseUris.has(fileKey(record.raw)) && previous && cached?.name.endsWith('.gz') && cached.skip === record.skip && cached.expandMacros === record.expandMacros) {
          const source = path.join(this.directory, previous, cached.name), destination = path.join(directory, cached.name);
          const size = (await stat(source)).size; bytes += size;
          if (size > maxRecordBytes || bytes > maxGenerationBytes) throw new CacheSaveLimitError('Analysis cache size limit');
          await link(source, destination).catch(() => copyFile(source, destination));
          entries.push(cached); continue;
        }
        // Preserve shared arrays between raw and derived data when hydrating.
        const derived: Partial<FileAnalysis> = {}, removed: (keyof FileAnalysis)[] = [];
        for (const key of Object.keys(record.derived) as (keyof FileAnalysis)[]) {
          if (workerFields.has(key)) continue;
          const value = record.derived[key];
          if (value === record.raw[key]) continue;
          if (value === undefined) removed.push(key);
          else (derived as Record<string, unknown>)[key] = value;
        }
        const unpacked = unpackRegistrations(record.raw);
        const raw = unpacked.context ? {...unpacked, text:undefined, context:{...unpacked.context, prepared:{...unpacked.context.prepared, text:undefined}}} : unpacked;
        const name = hash(fileKey(record.raw)) + '.jsonl.gz';
        const { size, digest } = await writeCacheRecord(path.join(directory, name), { ...record, raw, derived, removed },
          Math.min(maxRecordBytes, maxGenerationBytes - bytes), checkpoint);
        bytes += size;
        entries.push({ uri: fileKey(record.raw), name, digest, source: hash(record.raw.text), skip: record.skip, expandMacros: record.expandMacros });
      }
      const manifest: Manifest = { legacyRoots: this.legacyRoots, schema: 2, analysisVersion: this.analysisVersion, key: this.key, generation, previous, entries, callbackPolicy: 'manual-stop', retryable };
      const serialized = JSON.stringify(manifest);
      if (Buffer.byteLength(serialized) > maxManifestBytes) throw new CacheSaveLimitError('Analysis cache manifest size limit');
      checkpoint?.();
      await writeFile(temporary, serialized);
      checkpoint?.();
      await rename(temporary, path.join(this.directory, 'manifest.json'));
      committed = true; this.manifest = manifest; this.entries = new Map(entries.map(entry => [entry.uri, entry])); this.state = 'ready';
      this.reason = undefined; this.savedVersion = this.analysisVersion;
      // Keep the previous published generation for readers. Abandoned saves
      // have their own markers and are recovered when opening the cache.
      if (retired) await rm(path.join(this.directory, retired), { recursive: true, force: true }).catch(() => {});
      return { saved: true };
    } catch (error) {
      return committed ? { saved: true } : { saved: false, reason: String(error),
        ...(error instanceof CacheSaveLimitError && { limitReached: true }) };
    }
    finally {
      await removePendingSave(pending, committed).catch(() => {});
    }
  }
}
