import { FileAnalysis, FlowStatement, Location, MacroBranch, SymbolRecord, fileKey } from './model';
import { unpackRegistrations } from './registration-storage';
import { markWrittenRoles } from './flow-program-index';
import { isUtf8 } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, openSync, readSync, copyFileSync, mkdtempSync, constants, createReadStream, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { copyFile, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createGunzip, gzip, gunzipSync } from 'node:zlib';
import { processHasExited, processOwner } from './scratch-directory';
import { largeSourceReservation, maxSourceChars } from './source-encoding';
import { maxIndexEntries, maxIndexMetadataBytes } from './index-budget';

export interface CachedAnalysis { flowWeight?: number; raw: FileAnalysis; derived: FileAnalysis; skip: boolean; expandMacros: boolean; rebuildContext?: boolean }
export interface CacheSaveResult { saved: boolean; reason?: string; limitReached?: true; skipped?: number }
interface Entry { uri: string; name: string; digest: string; compressedDigest?: string; source: string; largeSourceChars?: number; skip: boolean; expandMacros: boolean }
export interface PinnedRecord { filename: string; entry: Entry; bytes: number; workLimited?: boolean }
type StoredRecord = CachedAnalysis & {
  localIds?: true; removed?: (keyof FileAnalysis)[]; contextDigest?: string;
  sharedExpansions?: true; sharedReferenceFields?: true;
};
// Bump only when parsing, macro expansion, callback derivation or stored analysis
// semantics change. UI, packaging and other compatible releases keep this value.
// Version 37 preserves visible enum macros and nested initializer alternatives.
// Version 38 retains bodies of uniquely token-pasted functions.
// Version 39 binds calls in build-selected function signatures split by directives.
// Version 40 retains conditional macro definitions across repeated includes.
// Version 41 scopes callback omissions and includes queue handoffs.
export const ANALYSIS_CACHE_VERSION = 41;
// Pass 2 fixed compact slot positions. Pass 4 also keeps member increments.
// Pass 5 preserves compound literal assignments and zero-offset dereferences.
// Pass 6 refreshes callback relations without changing stored syntax.
const callbackPass = 6;

function needsPointerReparse(text: string) {
  if (!/[=*]\s*[(\/]/.test(text)) return false;
  const code = text.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, ' ');
  return /=\s*\([^;{}]*\)\s*\{|\*\s*\([^;{}]*[+-]\s*0/.test(code);
}

// Older flows don't distinguish a skipped while(0) from a do-while(0).
// Reparse just the files with ambiguous loops during a callback pass upgrade.
function ambiguousZeroLoop(statement: FlowStatement): boolean {
  if (statement.kind === 'branch') return statement.then.some(ambiguousZeroLoop) || statement.otherwise.some(ambiguousZeroLoop);
  return statement.kind === 'loop' && (statement.condition.kind === 'number' && /^0[uUlL]*$/.test(statement.condition.value) ||
    statement.body.some(ambiguousZeroLoop));
}
export type CacheIncompatibility = 'analysis-version' | 'workspace-settings' | 'legacy-format';
interface Manifest { legacyRoots?: string[]; legacyAnalysis?: boolean; schema: number; analysisVersion: number; key: string; generation: string; previous?: string; entries: Entry[]; callbackPolicy?: string; callbackPass?: number; retryable?: boolean }
export const workerFields = new Set(['packedRegistrations', 'text', 'enumValues', 'programs', 'initializers', 'argumentPrograms', 'registrationPrograms', 'registrationInitializers', 'statementConditions']);
const maxRecordBytes = 64 * 1024 * 1024;
export const maxGenerationBytes = 1024 * 1024 * 1024;
// Keep the original two-line record budget, including the newlines. Only
// structured tables may span lines. A single nested value must still fit.
const maxDecodedBytes = 2 * (maxRecordBytes + 1), pageBytes = 8 * 1024 * 1024;
const minPagedRows = 1024;
const tableFields = ['symbols', 'references', 'preprocessor', 'functions', 'programs', 'initializers', 'argumentPrograms',
  'registrationPrograms', 'registrationInitializers', 'statementConditions', 'functionArguments', 'callbackRegistrations'] as const;
// One final (possibly short) page per table, plus pages of at least pageBytes.
const maxSections = 2 + 2 * tableFields.length + Math.floor(maxDecodedBytes / pageBytes);
// Keep the per-URI bound independent of the total workspace inventory.
const maxEntryUriBytes = 4 * 1024 * 1024;
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
// BuildAnalysis prepares each occurrence before looking up its syntax. Bind
// the cache to that exact input without storing a second copy of the timeline.
// Hash bounded blocks to avoid materializing a translation unit as one string.
function contextDigest(context: NonNullable<FileAnalysis['context']>) {
  const { prepared, ...identity } = context;
  const { timeline, ...metadata } = prepared;
  const digest = createHash('sha256').update(JSON.stringify([identity, metadata]));
  for (let i = 0; i < timeline.length; i += 128)
    digest.update(JSON.stringify(timeline.slice(i, i + 128)));
  return digest.digest('hex');
}
const digestPattern = /^[a-f0-9]{64}$/;
const generationPattern = /^generation-[a-f0-9-]{36}$/;
const pendingPattern = /^pending-([1-9][0-9]*(?:-ns\d+)?)-([a-f0-9-]{36})$/;
class CacheSaveLimitError extends Error {}
class ExpansionSectionLimitError extends CacheSaveLimitError {}
// The host also needs legacy policy before it can compute the workspace key.
export function readPublishedManifest(directory: string, allowLegacyPolicy = false) {
  function read(name: string): Manifest {
    const filename = path.join(directory, name);
    if (statSync(filename).size > maxIndexMetadataBytes) throw new Error('Analysis cache size limit');
    const data = JSON.parse(readFileSync(filename, 'utf8')) as Manifest;
    if (allowLegacyPolicy && (data.legacyAnalysis || data.schema === 1 || data.analysisVersion < 5)) return data;
    if (!Number.isSafeInteger(data.schema) || data.schema < 1 || typeof data.key !== 'string' ||
        typeof data.generation !== 'string' || !generationPattern.test(data.generation) ||
        (data.previous !== undefined && (typeof data.previous !== 'string' || !generationPattern.test(data.previous) || data.previous === data.generation)) ||
        !Array.isArray(data.entries) || data.entries.length > maxIndexEntries || data.entries.some(entry => !validEntry(entry)) ||
        new Set(data.entries.map(entry => entry.uri)).size !== data.entries.length) throw new Error('Invalid analysis cache');
    if (data.schema === 2 && (!Number.isSafeInteger(data.analysisVersion) || data.analysisVersion < 1)) throw new Error('Invalid analysis cache version');
    if (data.callbackPolicy !== undefined && typeof data.callbackPolicy !== 'string') throw new Error('Invalid callback policy');
    if (data.retryable !== undefined && typeof data.retryable !== 'boolean') throw new Error('Invalid callback retry state');
    return data;
  }
  try { return { manifest: read('manifest.json'), recovered: false }; }
  catch (primary) {
    const code = (primary as NodeJS.ErrnoException).code;
    if (code && code !== 'ENOENT') throw primary;
    try { return { manifest: read('manifest.backup.json'), recovered: true }; }
    catch (backup) {
      const backupCode = (backup as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || (backupCode && backupCode !== 'ENOENT')) throw backup;
      throw primary;
    }
  }
}
async function boundedRead(filename: string, limit: number) {
  if ((await stat(filename)).size > limit) throw new Error('Analysis cache size limit');
  const data = await readFile(filename, 'utf8');
  if (Buffer.byteLength(data) > limit) throw new Error('Analysis cache size limit');
  return data;
}
// Large arrays are represented by their row count. Pages follow the two
// ordinary JSON lines in tableFields order, raw tables before derived tables.
function separateTables(file: Partial<FileAnalysis>, tables: object[][]) {
  let core: Record<string, unknown> | undefined;
  for (const field of tableFields) {
    const rows = file[field];
    if (!rows || rows.length < minPagedRows) continue;
    core ??= { ...file };
    core[field] = rows.length;
    tables.push(rows);
  }
  return core ?? file;
}
function validLocation(value: unknown) {
  const loc = value as Partial<Location> | undefined;
  return typeof loc?.uri === 'string' && Number.isSafeInteger(loc.start) && Number.isSafeInteger(loc.end);
}
function validTableRow(field: typeof tableFields[number], row: unknown) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return false;
  const value = row as Record<string, unknown>;
  switch (field) {
    case 'preprocessor': {
      if (!validLocation(value.location) || !Array.isArray(value.conditions)) return false;
      if (value.kind === 'include') return typeof value.path === 'string' && typeof value.system === 'boolean';
      if (value.kind === 'undef') return typeof value.name === 'string';
      const macro = value.macro as Record<string, unknown> | undefined;
      return value.kind === 'define' && typeof macro?.name === 'string' && typeof macro.body === 'string' &&
        validLocation(macro.location) && Array.isArray(macro.conditions);
    }
    case 'functions':
      return typeof value.id === 'string' && validLocation(value.location) && validLocation(value.body);
    case 'programs': case 'argumentPrograms': case 'registrationPrograms':
      return typeof value.id === 'string' && Array.isArray(value.locals) && Array.isArray(value.params) && Array.isArray(value.body);
    case 'initializers': case 'registrationInitializers':
      return typeof value.id === 'string' && validLocation(value.location) && typeof (value.value as {kind?: unknown})?.kind === 'string';
    case 'statementConditions':
      return Number.isSafeInteger(value.start) && Array.isArray(value.conditions);
    case 'symbols': case 'references': case 'functionArguments': case 'callbackRegistrations':
      return typeof value.id === 'string' && typeof value.name === 'string' && typeof value.kind === 'string' &&
        validLocation(value.location) && (field !== 'symbols' || validLocation(value.extent)) && Array.isArray(value.conditions);
  }
}
// A generated macro can repeat the same conditions and expansion chain on
// thousands of references. These fields are objects or arrays, never numbers.
// In a flagged build table a number points to the first row with that field.
const sharedFields = ['conditions', 'expansion', 'location', 'analysis', 'inference', 'macroIds'] as const;
function shareReferenceFields() {
  const dictionaries = sharedFields.map(() => new Map<string, number>());
  let remaining = 16 * 1024 ** 2;
  return (row: Record<string, unknown>, index: number) => {
    let copy: Record<string, unknown> | undefined;
    for (const [n, field] of sharedFields.entries()) {
      const value = row[field];
      if (!value || typeof value !== 'object') continue;
      const key = JSON.stringify(value);
      const previous = dictionaries[n].get(key);
      if (previous !== undefined) {
        (copy ??= { ...row })[field] = previous;
      } else if (remaining >= 2 * key.length + 64) {
        dictionaries[n].set(key, index);
        remaining -= 2 * key.length + 64;
      }
    }
    return copy ?? row;
  };
}
function restoreReferenceFields(page: Record<string, unknown>[], previous?: unknown[]) {
  const offset = previous?.length ?? 0;
  for (const [i, row] of page.entries()) {
    for (const field of sharedFields) {
      const index = row[field];
      if (typeof index !== 'number') continue;
      if (!Number.isSafeInteger(index) || index < 0 || index >= offset + i)
        throw new Error('Invalid analysis reference field index');
      const first = index < offset ? previous![index] as Record<string, unknown> : page[index - offset];
      const value = first[field];
      if (!value || typeof value !== 'object') throw new Error('Invalid shared analysis reference field');
      row[field] = value;
    }
  }
}
function restoreTables(raw: FileAnalysis, derived: Partial<FileAnalysis>, sections: unknown[], shared?: true) {
  let next = 2;
  for (const file of [raw, derived]) {
    for (const field of tableFields) {
      const count: unknown = file[field];
      if (typeof count !== 'number') continue;
      if (!Number.isSafeInteger(count) || count < minPagedRows) throw new Error('Invalid analysis cache record');
      // Never preallocate from an unverified count or spread a whole page
      // onto the call stack. Reuse the first page for the hydrated table.
      let rows: unknown[] | undefined;
      while (!rows || rows.length < count) {
        const page = sections[next++];
        if (!Array.isArray(page) || !page.length || page.length > count - (rows?.length ?? 0))
          throw new Error('Invalid analysis cache record');
        if (shared && file === derived && field === 'references') restoreReferenceFields(page, rows);
        if (page.some(row => !validTableRow(field, row)))
          throw new Error('Invalid analysis cache record');
        if (!rows) rows = page;
        else for (const row of page) rows.push(row);
      }
      (file as Record<string, unknown>)[field] = rows;
    }
  }
  if (next !== sections.length) throw new Error('Invalid analysis cache record');
}
async function readRecord(filename: string): Promise<{ record: StoredRecord; digest: string }> {
  if (filename.endsWith('.json')) {
    const data = await boundedRead(filename, maxRecordBytes);
    return { record: JSON.parse(data), digest: hash(data) };
  }
  const compressedSize = statSync(filename).size;
  if (compressedSize > maxRecordBytes) throw new Error('Analysis cache size limit');
  const digest = createHash('sha256');
  let decoder: TextDecoder | undefined;
  let parts: string[] = [], size = 0, inflated = 0;
  const sections: unknown[] = [];
  function consume(bytes: Buffer) {
    inflated += bytes.length;
    if (inflated > maxDecodedBytes) throw new Error('Analysis cache size limit');
    digest.update(bytes);
    for (let start = 0; start < bytes.length;) {
      const newline = bytes.indexOf(0x0a, start);
      const end = newline === -1 ? bytes.length : newline;
      size += end - start;
      if (size > maxRecordBytes || sections.length >= maxSections) throw new Error('Analysis cache size limit');
      const part = bytes.subarray(start, end);
      // A multibyte sequence may span consecutive gzip output buffers.
      if (!decoder && !isUtf8(part)) decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
      parts.push(decoder ? decoder.decode(part, { stream: newline === -1 }) : part.toString('utf8'));
      if (newline === -1) break;
      sections.push(JSON.parse(parts.join('')));
      decoder = undefined; parts = []; size = 0; start = end + 1;
    }
  }
  // Keep both compressed and inflated allocations bounded. Gzip's trailer is
  // only a hint, as it describes just the final member of a concatenated file.
  let decoded: Buffer | undefined;
  if (compressedSize >= 18 && compressedSize <= 128 * 1024) {
    const compressed = Buffer.allocUnsafe(compressedSize + 1);
    const fd = openSync(filename, 'r');
    let read: number;
    try { read = readSync(fd, compressed); }
    finally { closeSync(fd); }
    // Short reads and files that grew since stat follow the bounded stream path.
    const maxOutputLength = 1024 * 1024;
    const advertised = read === compressedSize ? compressed.readUInt32LE(compressedSize - 4) : Infinity;
    if (advertised <= maxOutputLength) {
      try {
        decoded = gunzipSync(compressed.subarray(0, compressedSize), { maxOutputLength, chunkSize: Math.max(1024, advertised + 1) });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ERR_BUFFER_TOO_LARGE') throw error;
      }
    }
  }
  if (decoded) consume(decoded);
  else await pipeline(createReadStream(filename, { end: maxRecordBytes - 1 }),
    createGunzip({ chunkSize: 32 * 1024 }), async (input: AsyncIterable<Buffer>) => {
      for await (const bytes of input) consume(bytes);
    });
  if (sections.length < 2 || size) throw new Error('Invalid analysis cache record');
  const [raw, derived] = sections as [FileAnalysis, Omit<StoredRecord, 'raw'>];
  restoreTables(raw, derived.derived, sections, derived.sharedReferenceFields);
  return { record: { ...derived, raw }, digest: digest.digest('hex') };
}
function validEntry(entry: Entry) {
  if (!entry || typeof entry.uri !== 'string' || Buffer.byteLength(entry.uri) > maxEntryUriBytes ||
      !digestPattern.test(entry.digest) || !digestPattern.test(entry.source) ||
      typeof entry.skip !== 'boolean' || typeof entry.expandMacros !== 'boolean') return false;
  const chars = entry.largeSourceChars;
  if (chars !== undefined && (!Number.isSafeInteger(chars) || !largeSourceReservation(chars) || chars > maxSourceChars)) return false;
  const prefix = hash(entry.uri);
  return entry.name === prefix + '.json' || entry.name === prefix + '.jsonl.gz';
}
function pendingSave(directory: string, owner: string, token: string) {
  const generation = `generation-${token}`;
  return { generation, directory: path.join(directory, generation),
    temporary: path.join(directory, `manifest-${token}.tmp`), marker: path.join(directory, `pending-${owner}-${token}`) };
}
async function removePendingSave(save: ReturnType<typeof pendingSave>, published: boolean) {
  await rm(save.temporary, { force: true });
  await rm(save.temporary + '.backup', { force: true });
  if (!published) await rm(save.directory, { recursive: true, force: true, maxRetries: 2 });
  await rm(save.marker, { force: true });
}
// SQLite releases the publication lock on process exit. Never await while holding
// it, since a second writer on the same event loop could block the lock owner.
function withPublicationLock<T>(directory: string, publish: () => T): T {
  const sqlite = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite');
  const lock = new sqlite.DatabaseSync(path.join(directory, 'publication.lock'));
  try {
    lock.exec('PRAGMA busy_timeout=10000; BEGIN IMMEDIATE');
    return publish();
  } finally { lock.close(); }
}
async function reclaimAbandonedSaves(directory: string) {
  const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
  const abandoned = entries.flatMap(entry => {
    const owner = entry.isFile() && pendingPattern.exec(entry.name);
    return owner && processHasExited(owner[1]) ? [pendingSave(directory, owner[1], owner[2])] : [];
  });
  if (!abandoned.length) return;

  // Read the manifest after verifying the writers are gone. A writer could
  // have published successfully just before exiting and leaving its marker.
  const published = new Set<string>();
  let retired: string | undefined;
  try {
    withPublicationLock(directory, () => {
      const { manifest, recovered } = readPublishedManifest(directory);
      published.add(manifest.generation);
      if (manifest.previous) published.add(manifest.previous);
      const interrupted = abandoned.find(save => save.generation === manifest.generation);
      if (!interrupted || recovered) return;
      // Finish a publication interrupted between the two renames or before retirement.
      const backup = interrupted.temporary + '.backup';
      writeFileSync(backup, JSON.stringify(manifest), { flush: true });
      renameSync(backup, path.join(directory, 'manifest.backup.json'));
      if (statSync(interrupted.marker).size <= 64) retired = readFileSync(interrupted.marker, 'utf8');
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return;
  }
  if (retired && generationPattern.test(retired) && !published.has(retired))
    await rm(path.join(directory, retired), { recursive: true, force: true }).catch(() => {});
  for (const save of abandoned)
    await removePendingSave(save, published.has(save.generation)).catch(() => {});
}
function validFile(value: FileAnalysis, uri: string) {
  return !!value && fileKey(value) === uri && typeof value.text === 'string' && Array.isArray(value.symbols) &&
    Array.isArray(value.references) && Array.isArray(value.includes) && Array.isArray(value.issues);
}
// Analysis records contain plain JSON data, including nested function bodies.
function* cacheJson(section: object, budget: { remaining: number }, uri?: string, checkpoint?: () => void,
  references?: FileAnalysis['references'], shareExpansions = false,
  share?: ReturnType<typeof shareReferenceFields>): Iterable<string> {
  // Walk one field at a time, yielding whole chunks instead of passing each
  // punctuation mark through a stack of recursive generators.
  type Frame = { fields: Record<string, unknown>; keys?: string[]; index: number; comma: boolean };
  const stack: Frame[] = [], names: Record<string, { text: string; bytes: number }> = Object.create(null);
  // Only an oversized derived section retries. Keep the first spelling and
  // provenance on disk, then refer back to that row by object identity.
  const expansions = shareExpansions && references ? new Map<object, number>() : undefined;
  let chunk = '', pending = 0, total = 0, value: unknown = section;
  let limit = Math.min(maxRecordBytes, budget.remaining - 1);
  function append(token: string, bytes = token.length) {
    pending += bytes;
    if (pending + total > limit) {
      if (!expansions && names.expansion && references?.some(row => row.expansion)) throw new ExpansionSectionLimitError('Analysis cache size limit');
      throw new CacheSaveLimitError('Analysis cache size limit');
    }
    chunk += token;
  }
  function finishLine() {
    budget.remaining -= total + pending + 1;
    limit = Math.min(maxRecordBytes, budget.remaining - 1);
    return chunk + '\n';
  }
  function* flush() {
    yield chunk;
    checkpoint?.();
    total += pending; chunk = ''; pending = 0;
  }
  while (true) {
    if (value && typeof value === 'object') {
      const keys = Array.isArray(value) ? undefined : Object.keys(value);
      const location = value as Location;
      // Source spans dominate the stored rows. Their local URI is represented by
      // the same marker as other local strings, and all offsets are integers.
      if (keys?.length === 7 && keys[0] === 'uri' && keys[1] === 'start' && keys[2] === 'end' &&
          keys[3] === 'line' && keys[4] === 'column' && keys[5] === 'endLine' && keys[6] === 'endColumn' &&
          uri && location.uri === uri && Number.isSafeInteger(location.start) && Number.isSafeInteger(location.end) &&
          Number.isSafeInteger(location.line) && Number.isSafeInteger(location.column) &&
          Number.isSafeInteger(location.endLine) && Number.isSafeInteger(location.endColumn)) {
        append('{"uri":"\\u0000u","start":' + location.start + ',"end":' + location.end +
          ',"line":' + location.line + ',"column":' + location.column + ',"endLine":' + location.endLine +
          ',"endColumn":' + location.endColumn + '}');
      } else {
        stack.push({ fields: value as Record<string, unknown>, keys, index: 0, comma: false });
        append(keys ? '{' : '[');
      }
    } else {
      if (typeof value === 'number' && Number.isFinite(value)) append(String(value));
      else if (typeof value === 'string' && value === uri) append('"\\u0000u"');
      else {
        if (uri && typeof value === 'string') {
          if (value.startsWith(uri)) value = '\0u' + value.slice(uri.length);
          else if (value.startsWith('\0')) value = '\0' + value;
        }
        // The printable ASCII shortcut excludes both JSON escape characters.
        if (typeof value === 'string' && !/[^\x20-\x21\x23-\x5b\x5d-\x7e]/.test(value)) append('"' + value + '"');
        else {
          const token = JSON.stringify(value);
          append(token, Buffer.byteLength(token));
        }
      }
    }
    for (;;) {
      if (pending >= 64 * 1024) yield* flush();
      if (!stack.length) { yield finishLine(); return; }
      const frame = stack[stack.length - 1];
      const { keys, fields, index } = frame;
      if (index === (keys ? keys.length : fields.length)) {
        stack.pop(); append(keys ? '}' : ']'); continue;
      }
      // Only a top-level table has row boundaries suitable for paging.
      if (!keys && stack.length === 1 && total + pending >= pageBytes) {
        append(']');
        yield finishLine();
        checkpoint?.();
        chunk = ''; total = 0; pending = 0; frame.comma = false;
        append('[');
      }
      frame.index++;
      if (keys) {
        const key = keys[index];
        value = fields[key];
        if (value === undefined) continue;
        if (expansions && key === 'expansion' && value && typeof value === 'object') {
          const rows = stack[stack.length - 2];
          if (rows && Object.is(rows.fields, references)) {
            const first = expansions.get(value);
            if (first !== undefined) value = first;
            else if (expansions.size < 4096) expansions.set(value, rows.index - 1);
          }
        }
        let encoded = names[key];
        if (!encoded) {
          const text = JSON.stringify(key) + ':';
          names[key] = encoded = { text, bytes: Buffer.byteLength(text) };
        }
        if (frame.comma) append(',');
        append(encoded.text, encoded.bytes);
      } else if (frame.comma) append(',');
      frame.comma = true;
      if (pending >= 64 * 1024) yield* flush();
      if (!keys) value = share && stack.length === 1 ? share(fields[index] as Record<string, unknown>, index) : fields[index] ?? null;
      break;
    }
  }
}

// A location, owner and flow key often repeat the same long path. Keep that
// prefix in the manifest and reconstruct it only after verifying the digest.
function restoreLocalIds(value: object, uri: string) {
  const fields = value as Record<string, unknown>;
  const keys = Array.isArray(value) ? undefined : Object.keys(fields);
  const count = keys ? keys.length : (value as unknown[]).length;
  for (let i = 0; i < count; i++) {
    const name = keys ? keys[i] : i;
    const item = fields[name];
    if (typeof item === 'string' && item.charCodeAt(0) === 0) {
      fields[name] = item.startsWith('\0u') ? uri + item.slice(2) : item.slice(1);
    } else if (item && typeof item === 'object') restoreLocalIds(item, uri);
  }
}

// JSON loses the parser's sharing across declarations in the same #if arm.
// The macro timeline counts adjacent definitions in one arm as a single
// event, including after a partial restore or a failed private copy.
function shareMacroContext(file: FileAnalysis) {
  if (!file.preprocessor?.length) return;
  const conditions = new Map<string, string[]>(), branches = new Map<string, MacroBranch[]>();
  const definitions = new Map<number, SymbolRecord>();
  function share<T>(table: Map<string, T>, value: T) {
    const key = JSON.stringify(value), previous = table.get(key);
    if (previous) return previous;
    table.set(key, value);
    return value;
  }
  for (const symbol of file.symbols) {
    symbol.conditions = share(conditions, symbol.conditions);
    if (symbol.kind === 'macro') definitions.set(symbol.location.start, symbol);
  }
  for (const event of file.preprocessor) {
    event.conditions = share(conditions, event.conditions);
    if (event.branches) event.branches = share(branches, event.branches);
    if (event.kind !== 'define') continue;
    const macro = event.macro, symbol = definitions.get(macro.location.start);
    macro.conditions = share(conditions, macro.conditions);
    if (macro.branches) macro.branches = share(branches, macro.branches);
    if (!symbol) continue;
    if (JSON.stringify(macro.location) === JSON.stringify(symbol.location)) macro.location = symbol.location;
    if (JSON.stringify(event.location) === JSON.stringify(symbol.extent)) event.location = symbol.extent;
  }
}

async function writeCacheRecord(filename: string, record: Omit<CachedAnalysis, 'raw' | 'derived'> & {
  contextDigest?: string;
  raw: FileAnalysis | Omit<FileAnalysis, 'text' | 'context'>; derived: Partial<FileAnalysis>; removed: (keyof FileAnalysis)[]; localIds?: true; sharedExpansions?: true;
}, limit: number, checkpoint?: () => void): Promise<{size: number; digest: string; compressedDigest: string}> {
  const digest = createHash('sha256'), compressed = createHash('sha256');
  const { raw, ...derived } = record;
  let storedSize = 0;
  function* chunks() {
    const budget = { remaining: maxDecodedBytes };
    const tables: object[][] = [];
    const facts = separateTables(raw, tables);
    const options = { ...derived, derived: separateTables(derived.derived, tables) };
    const references = derived.derived.references;
    // Build pages already share expansion chains along with their locations
    // and conditions. Use one row-index encoding per table.
    const paged = typeof options.derived.references === 'number';
    const shared = paged && record.contextDigest ? references : undefined;
    if (shared) Object.assign(options, { sharedReferenceFields: true });
    else if (paged) options.sharedExpansions = true;
    for (const section of [facts, options, ...tables]) {
      const referenceSection = paged ? section === references : section === options;
      const share = section === shared ? shareReferenceFields() : undefined;
      for (const chunk of cacheJson(section, budget, record.localIds ? raw.uri : undefined, checkpoint,
        referenceSection && !share ? references : undefined, options.sharedExpansions, share)) {
        const bytes = Buffer.from(chunk);
        digest.update(bytes);
        yield bytes;
      }
    }
  }
  // Gzip supports concatenated members. Limit outstanding compression jobs to
  // overlap serialization and deflate while keeping the memory cost bounded.
  const fd = openSync(filename, 'w');
  const pending: Promise<Buffer>[] = [];
  async function flush() {
    const bytes = await pending.shift()!;
    storedSize += bytes.length;
    if (storedSize > limit) throw new CacheSaveLimitError('Analysis cache size limit');
    compressed.update(bytes);
    writeFileSync(fd, bytes);
  }
  function schedule(parts: Buffer[], length: number) {
    const bytes = parts.length === 1 ? parts[0] : Buffer.concat(parts, length);
    const job = new Promise<Buffer>((resolve, reject) => {
      gzip(bytes, { level: 1 }, (error, output) => error ? reject(error) : resolve(output));
    });
    job.catch(() => {});
    pending.push(job);
  }
  let retry = false;
  try {
    let parts: Buffer[] = [], length = 0;
    for (const bytes of chunks()) {
      parts.push(bytes); length += bytes.length;
      if (length >= 256 * 1024) {
        if (length > 1024 * 1024) while (pending.length) await flush();
        schedule(parts, length);
        if (length > 1024 * 1024) await flush();
        parts = []; length = 0;
        if (pending.length === 3) await flush();
      }
    }
    if (length) schedule(parts, length);
    while (pending.length) await flush();
  } catch (error) {
    if (!(error instanceof ExpansionSectionLimitError)) throw error;
    retry = true;
  } finally {
    await Promise.allSettled(pending);
    closeSync(fd);
  }
  if (retry) return writeCacheRecord(filename, {...record, sharedExpansions:true}, limit, checkpoint);
  const logical = digest.digest('hex');
  return { size: storedSize, digest: logical, compressedDigest: compressed.update(logical).digest('hex') };
}

// Bind the exact compressed bytes to the logical digest checked by legacy readers.
const verificationChunk = Buffer.allocUnsafe(64 * 1024);
function verifyCompressed(filename: string, entry: Entry, checkpoint?: () => void) {
  const hash = createHash('sha256');
  const fd = openSync(filename, 'r');
  let size = 0;
  try {
    for (;;) {
      const n = readSync(fd, verificationChunk);
      if (!n) break;
      size += n;
      if (size > maxRecordBytes) return;
      hash.update(verificationChunk.subarray(0, n));
      checkpoint?.();
    }
  } finally { closeSync(fd); }
  if (hash.update(entry.digest).digest('hex') === entry.compressedDigest) return size;
}

async function copyVerified(source: string, destination: string, entry: Entry, checkpoint?: () => void) {
  try {
    const length = statSync(source).size;
    if (length > maxRecordBytes) return;
    // In the analysis worker, verify and publish small unchanged pages from the same bytes.
    // Never link generations together. Larger records keep the streaming/clone path.
    if (entry.compressedDigest && length < verificationChunk.length) {
      const fd = openSync(source, 'r');
      let bytes: number;
      try { bytes = readSync(fd, verificationChunk); } finally { closeSync(fd); }
      const chunk = verificationChunk.subarray(0, bytes);
      if (bytes === length && createHash('sha256').update(chunk).update(entry.digest).digest('hex') === entry.compressedDigest) {
        writeFileSync(destination, chunk, { flag: 'wx', mode: 0o600 });
        checkpoint?.();
        return { size: bytes, compressedDigest: entry.compressedDigest };
      }
    }
    // A clone can share disk blocks while isolating future writes to either generation.
    await copyFile(source, destination, constants.COPYFILE_FICLONE);
    if (entry.compressedDigest) {
      const verifiedSize = verifyCompressed(destination, entry, checkpoint);
      if (verifiedSize !== undefined) return { size: verifiedSize, compressedDigest: entry.compressedDigest };
    }
    const size = (await stat(destination)).size;
    const digest = createHash('sha256'), compressed = createHash('sha256');
    let decoded = 0;
    async function* compressedInput() {
      for await (const bytes of createReadStream(destination, { end: maxRecordBytes - 1 })) {
        compressed.update(bytes);
        yield bytes;
      }
    }
    await pipeline(compressedInput(), createGunzip(), async input => {
      for await (const chunk of input) {
        checkpoint?.();
        decoded += chunk.length;
        if (decoded > maxDecodedBytes) throw new CacheSaveLimitError('Invalid cached record size');
        digest.update(chunk);
      }
    });
    if (size <= maxRecordBytes && digest.digest('hex') === entry.digest)
      return { size, compressedDigest: compressed.update(entry.digest).digest('hex') };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (!(error instanceof CacheSaveLimitError) && code !== 'ENOENT' && code !== 'Z_DATA_ERROR' && code !== 'Z_BUF_ERROR') throw error;
  }
  await rm(destination, { force: true });
}

export class AnalysisCache {
  legacyRoots: string[] = [];
  state: 'missing' | 'ready' | 'incompatible' | 'invalid' = 'missing';
  reason?: CacheIncompatibility;
  savedVersion?: number;
  private manifest?: Manifest;
  private needsRepair = false;
  private replacementGeneration?: string;
  private entries = new Map<string, Entry>();
  private constructor(private directory: string, private key: string, private analysisVersion: number) {}
  static async open(directory: string, key: string, analysisVersion = ANALYSIS_CACHE_VERSION) {
    const cache = new AnalysisCache(directory, key, analysisVersion);
    await reclaimAbandonedSaves(directory);
    try {
      const { manifest: data, recovered } = readPublishedManifest(directory);
      if (data.schema !== 2) { cache.state = 'incompatible'; cache.reason = 'legacy-format'; return cache; }
      cache.savedVersion = data.analysisVersion;
      if (data.analysisVersion !== analysisVersion || data.key !== key) {
        cache.state = 'incompatible'; cache.reason = data.analysisVersion !== analysisVersion ? 'analysis-version' : 'workspace-settings'; return cache;
      }
      // Republish only after checking the source inventory and the records.
      const backup = path.join(directory, 'manifest.backup.json');
      try {
        cache.needsRepair = recovered || statSync(backup).size > maxIndexMetadataBytes ||
          readFileSync(backup, 'utf8') !== JSON.stringify(data);
      } catch { cache.needsRepair = true; }
      cache.manifest = data; cache.entries = new Map(data.entries.map(entry => [entry.uri, entry])); cache.state = 'ready';
    } catch (error) { cache.state = (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'invalid'; }
    return cache;
  }
  // A session can outlive two publications by another window. Preserve
  // immutable bytes privately before dropping the in-memory source snapshot.
  pin(scratch: string, checkpoint?: () => void, forNavigation = false) {
    // A fixed work limit is safe for reading an unchanged snapshot. Only
    // navigation knows how to reopen those inputs before another analysis.
    if (!this.canValidateRelations || (this.workLimited && !forNavigation) || [...this.entries.values()].some(entry => !entry.name.endsWith('.gz'))) return;
    if (!this.entries.size) return new Map<string, PinnedRecord>();
    let directory: string | undefined;
    try {
      directory = mkdtempSync(path.join(scratch, 'snapshot-'));
      const pages = new Map<string, PinnedRecord>();
      let remaining = maxGenerationBytes;
      for (const entry of this.entries.values()) {
        checkpoint?.();
        const filename = path.join(directory, entry.name);
        const source = path.join(this.directory, this.manifest!.generation, entry.name);
        const size = statSync(source).size;
        if (size > maxRecordBytes || size > remaining) throw new CacheSaveLimitError('Analysis cache size limit');
        copyFileSync(source, filename, constants.COPYFILE_FICLONE);
        if (statSync(filename).size !== size) throw new Error('Analysis snapshot changed');
        remaining -= size;
        pages.set(entry.uri, { filename, entry, bytes: size, workLimited: this.workLimited });
      }
      return pages;
    } catch {
      if (directory) void rm(directory, { recursive: true, force: true }).catch(() => {});
      // Low disk space must not invalidate a usable resident index.
      return;
    }
  }
  verifyPinned(page: PinnedRecord, text: string, skip: boolean, expandMacros: boolean) {
    const { entry } = page, current = this.entries.get(entry.uri);
    if (!this.canValidateRelations || !entry.compressedDigest || !current ||
        entry.digest !== current.digest || entry.compressedDigest !== current.compressedDigest ||
        entry.source !== current.source || entry.source !== hash(text) ||
        entry.skip !== current.skip || entry.expandMacros !== current.expandMacros ||
        current.skip !== skip || current.expandMacros !== expandMacros) return false;
    try { return verifyCompressed(page.filename, current) !== undefined; }
    catch { return false; }
  }
  private static async readPage({ filename, entry }: Pick<PinnedRecord, 'filename' | 'entry'>) {
    const { record, digest } = await readRecord(filename);
    if (digest !== entry.digest) throw new Error('Analysis cache checksum mismatch');
    if (record.localIds) {
      restoreLocalIds(record, entry.uri);
      delete record.localIds;
    }
    if (record.sharedExpansions) {
      const rows = record.derived.references;
      if (!Array.isArray(rows)) throw new Error('Invalid cached expansion references');
      for (let i = 0; i < rows.length; i++) {
        const first: unknown = rows[i].expansion;
        if (typeof first !== 'number') continue;
        const original = Number.isSafeInteger(first) && first >= 0 && first < i ? rows[first].expansion : undefined;
        if (!original || typeof original.text !== 'string' || !Array.isArray(original.chain)) throw new Error('Invalid cached expansion reference');
        rows[i].expansion = original;
      }
      delete record.sharedExpansions;
    }
    return record;
  }
  // A private edit can shift unrelated symbol IDs in the same file. Search the
  // canonical bytes for foreign IDs and evidence locations before reusing them.
  static pinnedMentions({ filename, entry }: PinnedRecord, needles: readonly Buffer[]) {
    const size = statSync(filename).size;
    if (size > maxRecordBytes || size < 18) throw new Error('Invalid pinned record size');
    const data = Buffer.allocUnsafe(size + 1), fd = openSync(filename, 'r');
    let n: number;
    try { n = readSync(fd, data); } finally { closeSync(fd); }
    if (n !== size) throw new Error('Analysis snapshot changed');
    const bytes = gunzipSync(data.subarray(0, size), { maxOutputLength: maxDecodedBytes });
    if (createHash('sha256').update(bytes).digest('hex') !== entry.digest) throw new Error('Analysis cache checksum mismatch');
    return needles.some(needle => bytes.includes(needle));
  }
  static async loadPinned(page: PinnedRecord) {
    const record = await AnalysisCache.readPage(page);
    if (record.raw.context || hash(record.raw.text) !== page.entry.source) throw new Error('Analysis snapshot changed');
    return AnalysisCache.hydrate(record, page.entry, record.raw.text);
  }
  private async verifiedRecord(entry: Entry) {
    const manifest = this.manifest!;
    const read = (generation: string) => AnalysisCache.readPage({ filename: path.join(this.directory, generation, entry.name), entry });
    if (this.replacementGeneration) return read(this.replacementGeneration).catch(() => undefined);
    try { return await read(manifest.generation); }
    catch {
      this.needsRepair = true;
      const { manifest: current } = readPublishedManifest(this.directory);
      if (current.generation !== manifest.generation) {
        // A slow reader may outlive retention. Never combine different derived snapshots.
        this.replacementGeneration = current.generation;
        return read(current.generation).catch(() => undefined);
      }
      if (manifest.previous) return read(manifest.previous);
      throw new Error('Damaged analysis cache record');
    }
  }
  async restore(uri: string, text: string, skip: boolean, expandMacros: boolean, propagateCallbacks = true,
    context?: FileAnalysis['context']): Promise<CachedAnalysis | undefined> {
    const entry = this.entries.get(uri);
    if (this.state !== 'ready' || !this.manifest || !entry || entry.source !== hash(text) || entry.skip !== skip || entry.expandMacros !== expandMacros) return;
    try {
      const record = await this.verifiedRecord(entry);
      if (!record) return;
      // Pre-pass-5 trees lost these expressions. Keep other source pages
      // and recompute their relations once with the new alias rules.
      if ((this.manifest.callbackPass ?? 0) < 5 && (record.raw.programs?.length || record.raw.registrationPrograms?.length) &&
          needsPointerReparse(text)) return;
      // Compact programs used to omit member updates. Unresolved receivers
      // and generic selections can lack a classified read/write reference.
      if ((this.manifest.callbackPass ?? 0) < 4 && record.raw.registrationPrograms?.length &&
          /\+\+|--/.test(text) && (record.raw.issues.length ||
            record.raw.references.some(ref => ref.member && (!ref.access || ref.access === 'readwrite')))) return;
      // Earlier compact flows dropped array positions, numeric overwrites and
      // pointer updates. Previous full flows also mistook GNU ranges and
      // identifiers made up of integer suffix letters for single indices.
      if ((this.manifest.callbackPass ?? 0) < 2 &&
          (record.raw.registrationPrograms?.length || record.raw.registrationInitializers?.length ||
           record.raw.programs?.some(program => program.body.some(ambiguousZeroLoop)) ||
           /\[\s*(?:[uUlL]+\b|[0-9]\w*\s*(?:\.\.\.|\/[*/]))/.test(text))) return;
      if (record.contextDigest !== undefined) {
        if (!context || context.key !== uri || context.prepared.text !== text || contextDigest(context) !== record.contextDigest) return;
        record.raw.context = context;
        record.raw.text = text;
      }
      return AnalysisCache.hydrate(record, entry, text, propagateCallbacks);
    } catch { this.state = 'invalid'; return; }
  }
  private static hydrate(record: StoredRecord, { uri, skip, expandMacros }: Entry, text: string, propagateCallbacks = record.raw.analysisPolicy?.propagateCallbacks ?? true) {
    if (record.raw?.context && !record.contextDigest) { record.raw.text = text; record.raw.context.prepared.text = text; }
    record.derived = { ...record.raw, ...record.derived, text: record.raw?.text,
      enumValues: undefined, programs: undefined, initializers: undefined, argumentPrograms: undefined, registrationPrograms: undefined, registrationInitializers: undefined, statementConditions: undefined };
    for (const key of record.removed ?? []) delete record.derived[key];
    if (!validFile(record.raw, uri) || !validFile(record.derived, uri) || record.raw.text !== text ||
      record.skip !== skip || record.expandMacros !== expandMacros || (record.raw.analysisPolicy?.propagateCallbacks ?? true) !== propagateCallbacks) throw new Error('Invalid analysis cache record');
    // Old records already contain the parsed source programs. Upgrade their
    // navigation facts without re-parsing the project or rerunning callbacks.
    if (!record.raw.writtenRoles && !record.raw.context) markWrittenRoles(record.raw, record.derived);
    shareMacroContext(record.raw);
    return record;
  }
  get publishedOrder() {
    // Keep the same traversal and budget allocation during a policy refresh.
    return this.hasPublishedInputs ? [...this.entries.keys()] : undefined;
  }
  get publishedDirectory() {
    return this.canValidateRelations ? path.join(this.directory, this.manifest!.generation) : undefined;
  }
  get workLimited() { return this.manifest?.callbackPolicy === 'work-limit'; }
  private get hasPublishedInputs() {
    return !this.needsRepair && this.state === 'ready' && !!this.manifest && !this.manifest.retryable &&
      (this.manifest.callbackPolicy === 'manual-stop' || this.workLimited);
  }
  get canValidateRelations() {
    // Reuse parsed inputs across callback algorithm changes. The derived
    // snapshot, including previously complete results, needs one refresh.
    return this.hasPublishedInputs && this.manifest?.callbackPass === callbackPass;
  }
  matches(uris: string[]) {
    return this.canValidateRelations && uris.length === this.entries.size &&
      new Set(uris).size === uris.length && uris.every(uri => this.entries.has(uri));
  }
  async save(records: Iterable<CachedAnalysis | { reuse: PinnedRecord }>, reuseUris: ReadonlySet<string> = new Set(),
    checkpoint?: () => void, beforePublish?: () => void): Promise<CacheSaveResult> {
    const pending = pendingSave(this.directory, processOwner(), randomUUID());
    const { generation, directory, temporary, marker } = pending;
    const previous = this.manifest?.generation;
    let retired: string | undefined;
    let committed = false;
    try {
      await mkdir(this.directory, { recursive: true });
      await writeFile(marker, '', { flag: 'wx', mode: 0o600 });
      await mkdir(directory);
      const entries: Entry[] = [], seen = new Set<string>(), compressedDigests = new Map<Entry, string>();
      const base = { legacyRoots: this.legacyRoots, schema: 2, analysisVersion: this.analysisVersion,
        key: this.key, generation, entries, callbackPolicy: 'manual-stop', callbackPass };
      // Reserve space for a previous generation ID and the longer boolean spelling.
      let manifestBytes = Buffer.byteLength(JSON.stringify({ ...base, previous: generation, retryable: false }));
      let bytes = 0, retryable = false, skipped = 0;
      let batch = 0;
      for (const record of records) {
        // Yield to incoming worker messages even when every reuse hits the small-page path.
        if (++batch % 32 === 0) await new Promise<void>(resolve => setImmediate(resolve));
        checkpoint?.();
        if ('reuse' in record) {
          if (record.reuse.workLimited) base.callbackPolicy = 'work-limit';
          const { entry, filename } = record.reuse;
          if (seen.has(entry.uri) || seen.size >= maxIndexEntries || !validEntry(entry) || !entry.name.endsWith('.gz'))
            throw new Error('Invalid pinned analysis entry');
          seen.add(entry.uri);
          const saved = { ...entry };
          delete saved.compressedDigest;
          const entryBytes = Buffer.byteLength(JSON.stringify(saved)) + (entries.length ? 1 : 0);
          if (manifestBytes + entryBytes > maxIndexMetadataBytes) { skipped++; continue; }
          const copied = await copyVerified(filename, path.join(directory, entry.name), entry, checkpoint);
          if (!copied) throw new Error('Cannot verify pinned analysis entry');
          const { size, compressedDigest } = copied;
          if (size > maxGenerationBytes - bytes) {
            await rm(path.join(directory, entry.name), { force: true }); skipped++; continue;
          }
          bytes += size;
          manifestBytes += entryBytes;
          compressedDigests.set(saved, compressedDigest);
          entries.push(saved);
          continue;
        }
        if (seen.has(fileKey(record.raw)) || seen.size >= maxIndexEntries || fileKey(record.derived) !== fileKey(record.raw) || record.derived.text !== record.raw.text)
          throw new Error('Invalid analysis cache generation');
        seen.add(fileKey(record.raw));
        const { callbackDiagnostics, issues } = record.derived;
        retryable ||= callbackDiagnostics?.some(detail => ['cancelled', 'time', 'memory'].includes(detail.kind)) ?? false;
        retryable ||= issues.some(issue => /analysis cancelled|memory budget|analysis (?:time )?budget/i.test(issue));
        if (callbackDiagnostics?.some(detail => detail.kind === 'work') || issues.some(issue => /work limit/i.test(issue)))
          base.callbackPolicy = 'work-limit';
        const uri = fileKey(record.raw);
        if (Buffer.byteLength(uri) > maxEntryUriBytes) { skipped++; continue; }
        const name = hash(uri) + '.jsonl.gz', source = hash(record.raw.text);
        const entry: Entry = { uri, name, digest: '', source, skip: record.skip, expandMacros: record.expandMacros };
        // A private edit can reopen the old source even when its replacement is small.
        if (largeSourceReservation(record.raw.text.length)) entry.largeSourceChars = record.raw.text.length;
        const entryBytes = Buffer.byteLength(JSON.stringify(entry)) + 64 + (entries.length ? 1 : 0);
        if (manifestBytes + entryBytes > maxIndexMetadataBytes || bytes === maxGenerationBytes) { skipped++; continue; }
        const filename = path.join(directory, name);
        try {
          const cached = this.entries.get(uri);
          let size: number | undefined;
          // The Worker proves that the compressed record's input and derived snapshot are unchanged.
          if (this.canValidateRelations && reuseUris.has(uri) && previous && cached?.name.endsWith('.gz') && cached.source === source &&
              cached.skip === record.skip && cached.expandMacros === record.expandMacros) {
            const copied = await copyVerified(path.join(this.directory, previous, cached.name), filename, cached, checkpoint);
            if (copied) {
              size = copied.size;
              entry.digest = cached.digest;
              compressedDigests.set(entry, copied.compressedDigest);
            }
          }
          if (size === undefined) {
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
            const fingerprint = record.rebuildContext && unpacked.context && unpacked.context === record.derived.context
              ? contextDigest(unpacked.context) : undefined;
            const raw = !unpacked.context ? unpacked : fingerprint ? { ...unpacked, text: undefined, context: undefined }
              : { ...unpacked, text: undefined, context: { ...unpacked.context, prepared: { ...unpacked.context.prepared, text: undefined } } };
            // Generated headers repeat their URI in symbol IDs and spans even without any references.
            const localIds = !unpacked.context && uri.length >= 32 && unpacked.symbols.length + unpacked.references.length >= 128 ? true : undefined;
            const written = await writeCacheRecord(filename, { ...record, raw, derived, removed, localIds, contextDigest: fingerprint },
              Math.min(maxRecordBytes, maxGenerationBytes - bytes), checkpoint);
            size = written.size;
            entry.digest = written.digest;
            compressedDigests.set(entry, written.compressedDigest);
          }
          if (size > maxGenerationBytes - bytes) throw new CacheSaveLimitError('Analysis cache size limit');
          bytes += size;
          manifestBytes += entryBytes;
          entries.push(entry);
        } catch (error) {
          if (!(error instanceof CacheSaveLimitError)) throw error;
          await rm(filename, { force: true });
          skipped++;
        }
      }
      if (skipped && !entries.length) throw new CacheSaveLimitError('Analysis cache size limit');
      // Optional acceleration data must never displace a usable record.
      const digestBytes = Buffer.byteLength(',"compressedDigest":""') + 64;
      for (const [entry, digest] of compressedDigests) {
        if (manifestBytes + digestBytes > maxIndexMetadataBytes) break;
        entry.compressedDigest = digest;
        manifestBytes += digestBytes;
      }
      checkpoint?.();
      withPublicationLock(this.directory, () => {
        let prior: Manifest | undefined;
        try { prior = readPublishedManifest(this.directory).manifest; }
        catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code && code !== 'ENOENT') throw error;
        }
        const previous = prior?.generation;
        retired = prior?.previous;
        // Omitted files may affect relationships in every saved record.
        const manifest: Manifest = { ...base, previous, retryable: retryable || skipped > 0 };
        const serialized = JSON.stringify(manifest);
        if (Buffer.byteLength(serialized) > maxIndexMetadataBytes) throw new CacheSaveLimitError('Analysis cache manifest size limit');
        writeFileSync(temporary, serialized, { flush: true });
        writeFileSync(temporary + '.backup', serialized, { flush: true });
        if (retired) writeFileSync(marker, retired);
        // A cancellation check can run here, but a foreground wait would hold the lock.
        beforePublish?.();
        renameSync(temporary, path.join(this.directory, 'manifest.json'));
        committed = true;
        renameSync(temporary + '.backup', path.join(this.directory, 'manifest.backup.json'));
        this.manifest = manifest; this.entries = new Map(entries.map(entry => [entry.uri, entry])); this.state = 'ready';
        this.needsRepair = false; this.replacementGeneration = undefined; this.reason = undefined; this.savedVersion = this.analysisVersion;
      });
      if (retired) await rm(path.join(this.directory, retired), { recursive: true, force: true }).catch(() => {});
      return skipped ? { saved: true, skipped, limitReached: true } : { saved: true };
    } catch (error) {
      return { saved: false, reason: String(error),
        ...(error instanceof CacheSaveLimitError && { limitReached: true }) };
    }
    finally {
      await removePendingSave(pending, committed).catch(() => {});
    }
  }
}
