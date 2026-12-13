import { closeSync, openSync, readFileSync, readSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { deserialize, getHeapStatistics, serialize } from 'node:v8';
import { constants, deflateRawSync, inflateRawSync, zstdCompressSync, zstdDecompressSync } from 'node:zlib';
import { detachText, FlowRow, indexFlowPage, pagedFlow } from './flow-program-index';
import { FileAnalysis, FlowProgram, ReferenceRecord, SymbolRecord, fileKey } from './model';
import { packRegistrations } from './registration-storage';
import type { PreparedOccurrence } from './preprocessor-context';

// Scratch pages live only for this process. Earlier Node versions use deflate.
const compressPage = zstdCompressSync
  ? (bytes: Buffer) => zstdCompressSync(bytes, { params: { [constants.ZSTD_c_compressionLevel]: 1 } })
  : (bytes: Buffer) => deflateRawSync(bytes, { level: 1 });
const decompressPage = zstdDecompressSync ?? inflateRawSync;
const flowPageBudget = 8 * 1024 ** 2;
// Header walks revisit the same include chain while scanning unrelated files.
// Charge the uncompressed payload and keep sequential symbol scans separate.
class SourcePages {
  private pages = new Map<string, { bytes: number; value: unknown }>();
  private used = 0;
  constructor(private budget: number) {}
  clear() { this.pages.clear(); this.used = 0; }
  get<T>(key: string): T | undefined {
    const hit = this.pages.get(key);
    if (!hit) return;
    this.pages.delete(key);
    this.pages.set(key, hit);
    return hit.value as T;
  }
  put<T>(key: string, bytes: number, value: T): T {
    if (bytes > this.budget) return value;
    for (const [old, page] of this.pages) {
      if (this.used + bytes <= this.budget) break;
      this.pages.delete(old);
      this.used -= page.bytes;
    }
    this.pages.set(key, { bytes, value });
    this.used += bytes;
    return value;
  }
}

export const workerSymbolPageSize = 128;
const symbolReaders = new WeakMap<() => SymbolRecord[], (start: number) => SymbolRecord[]>();
export function hasWorkerSymbolPages(file: FileAnalysis) {
  const get = Object.getOwnPropertyDescriptor(file, 'symbols')?.get;
  return !!get && symbolReaders.has(get);
}
export function readSymbolPage(file: FileAnalysis, start: number) {
  if (!Number.isSafeInteger(start) || start < 0 || start % workerSymbolPageSize) return;
  const get = Object.getOwnPropertyDescriptor(file, 'symbols')?.get;
  return get && symbolReaders.get(get)?.(start);
}
// Navigation can clear its own copy without editing the worker snapshot.
function setSourceText(this: FileAnalysis, value: string) {
  Object.defineProperty(this, 'text', { value, writable: true, enumerable: true, configurable: true });
}
export function localNames(program: FlowProgram) { return pagedFlow.get(program)?.locals ?? program.locals.map(local => local.name); }
export function persistentLocals(program: FlowProgram) { return pagedFlow.get(program)?.persistent ?? program.locals.filter(local => local.persistent); }
// All programs use the same pair of accessors. The existing index identifies
// the row, so each function can release its individual getter closures.
function flowRow(program: FlowProgram) {
  const index = pagedFlow.get(program)!;
  return index.page!()[index.row];
}
const flowProperties = {
  body: { enumerable: true, configurable: true, get(this: FlowProgram) { return flowRow(this).body; } },
  locals: { enumerable: true, configurable: true, get(this: FlowProgram) { return flowRow(this).locals; } }
};
interface Table { filename: string; uri: string; key: string; calls: boolean; boundCalls: boolean; unresolvedCalls: boolean }
export function mayHaveCalls(file: FileAnalysis, kind: 'calls' | 'boundCalls' | 'unresolvedCalls' = 'calls') {
  return backing.get(file)?.table?.[kind] ?? true;
}
// Worker-only pages have one source key. Store local ID suffixes and
// reference repeated owners by number instead of decoding the path per row.
const ownerFields = ['ownerId', 'functionId', 'targetId'] as const;
function packRows(references: ReferenceRecord[], table: Table) {
  const ids = new Map<string, number>();
  function local(id: string) {
    return id.startsWith(table.key) ? '\0' + id.slice(table.key.length) : '\x01' + id;
  }
  const rows = references.map(ref => {
    if (ref.kind === 'call') {
      table.calls = true;
      if (ref.access && (ref.targetId || ref.callKind === 'inferred' && !ref.inference?.incomplete)) table.boundCalls = true;
      if (ref.access && (ref.indirect || ref.inference?.incomplete)) table.unresolvedCalls = true;
    }
    const row = { ...ref, location: { ...ref.location }, id: local(ref.id) };
    row.location.uri = row.location.uri === table.uri ? '' : '\x01' + row.location.uri;
    if (row.location.context) row.location.context = local(row.location.context);
    if (row.flowKey) row.flowKey = local(row.flowKey);
    for (const field of ownerFields) {
      const id = ref[field];
      if (!id) continue;
      let pos = ids.get(id);
      if (pos === undefined) { pos = ids.size; ids.set(id, pos); }
      (row as Record<string, unknown>)[field] = pos;
    }
    return row;
  });
  return serialize({ rows, ids: [...ids.keys()] });
}

const backing = new WeakMap<FileAnalysis, { store: WorkerReferences; table?: Table }>();

// Analysis snapshots share immutable reference tables. Keep only the most
// recently scanned file's raw and derived rows decoded during comparisons.
export class WorkerReferences {
  private sequence = 0;
  private cached?: { table: Table; rows: ReferenceRecord[] };
  private paired?: { table: Table; rows: ReferenceRecord[] };
  private flowPages = new Map<string, { bytes: number; value: unknown; programFile?: string }>();
  private flowBytes = 0;
  private sources = new SourcePages(24 * 1024 ** 2);
  private headers = new SourcePages(48 * 1024 ** 2);
  private nextCheck = 0;
  private heapGrowth = 144 * 1024 ** 2;
  private externalGrowth = 48 * 1024 ** 2;
  compactCallbackScratch = false;
  private retired = new FinalizationRegistry<string>(filename => {
    try { unlinkSync(filename); } catch { /* The owning process may have closed. */ }
  });
  constructor(private directory: string, private pageSources = false) {}

  retain(file: FileAnalysis) {
    this.retainFlows(file);
    if (this.pageSources) this.retainSources(file);
    const packed = file.packedRegistrations;
    if (packed) for (const field of ['registrationPrograms', 'registrationInitializers', 'statementConditions'] as const) {
      const bytes = Object.getOwnPropertyDescriptor(packed, field)?.value as Uint8Array | undefined;
      if (!bytes || bytes.length < 512) continue;
      const name = path.join(this.directory, 'registration-' + this.sequence++);
      writeFileSync(name, bytes, { flag: 'wx', mode: 0o600 });
      const get = this.bufferReader(name);
      Object.defineProperty(packed, field, { enumerable: true, configurable: true, get });
      this.retired.register(get, name);
    }
    if (file.references.length < (this.pageSources ? 24 : 128)) { backing.set(file, { store: this }); return file; }
    this.trimMemory();
    const table = { filename: path.join(this.directory, String(this.sequence++)), uri: file.uri, key: fileKey(file), calls: false, boundCalls: false, unresolvedCalls: false };
    writeFileSync(table.filename, compressPage(packRows(file.references, table)), { flag: 'wx', mode: 0o600 });
    this.retired.register(table, table.filename);
    this.install(file, table);
    return file;
  }

  revise(file: FileAnalysis, patch: Partial<FileAnalysis>, table?: Table) {
    const descriptors = { ...Object.getOwnPropertyDescriptors(file), ...Object.getOwnPropertyDescriptors(patch) };
    const next = Object.defineProperties({}, descriptors) as FileAnalysis;
    if (patch.references) {
      const decoded = this.cached?.table === table ? this.cached : this.paired?.table === table ? this.paired : undefined;
      if (decoded?.rows !== patch.references) return this.retain(next);
    }
    if (patch.programs || patch.initializers) this.retainFlows(next);
    if (this.pageSources) this.retainSources(next);
    if (table) this.install(next, table);
    else backing.set(next, { store: this });
    return next;
  }

  private retainSources(file: FileAnalysis) {
    // Revisions copy descriptors, so unchanged fields already own a reader.
    for (const field of ['symbols', 'text', 'preprocessor', 'functions', 'directives', 'statementConditions',
      'functionArguments', 'callbackRegistrations'] as const) {
      const data = Object.getOwnPropertyDescriptor(file, field)?.value;
      if (!data || data.length < (field === 'text' ? 4096 : 16)) continue;
      this.trimMemory();
      if (field === 'text') {
        // Tree-sitter substrings in the include list or guard can keep the
        // entire input string alive even after the source page is evicted.
        file.includes = file.includes.map(detachText);
        if (file.systemIncludes) file.systemIncludes = file.systemIncludes.map(detachText);
        if (file.guard) file.guard = { ...file.guard, name: detachText(file.guard.name), condition: detachText(file.guard.condition) };
      }
      const name = path.join(this.directory, field + '-' + this.sequence++);
      const get = field === 'symbols' ? this.storeSymbols(name, data, file.uri) :
        this.storeSource(name, data, field === 'preprocessor' ? file.uri : undefined);
      Object.defineProperty(file, field, { enumerable: true, configurable: true, get, set: field === 'text' ? setSourceText : undefined });
      this.retired.register(get, name);
    }
    // Each compilation unit sees a different macro environment, even for the
    // same physical header. Keep the include edges resident for navigation,
    // and page the immutable input of the macro pass like the syntax tables.
    const prepared = file.context?.prepared;
    if (!prepared) return;
    const text = Object.getOwnPropertyDescriptor(file, 'text')?.get;
    if (text && Object.getOwnPropertyDescriptor(prepared, 'text')?.value !== undefined) {
      if (prepared.maskedText === prepared.text)
        Object.defineProperty(prepared, 'maskedText', { enumerable: true, configurable: true, get: text });
      Object.defineProperty(prepared, 'text', { enumerable: true, configurable: true, get: text });
    }
    this.retainTimeline(prepared);
    for (const field of ['maskedText', 'inactive'] as const) {
      const data = Object.getOwnPropertyDescriptor(prepared, field)?.value;
      if (!data || data.length < (field === 'maskedText' ? 4096 : 16)) continue;
      this.trimMemory();
      const name = path.join(this.directory, field + '-' + this.sequence++);
      const get = this.storeSource(name, data);
      Object.defineProperty(prepared, field, { enumerable: true, configurable: true, get });
      this.retired.register(get, name);
    }
  }

  retainTimeline(prepared: PreparedOccurrence) {
    const events = Object.getOwnPropertyDescriptor(prepared, 'timeline')?.value;
    if (!this.pageSources || !events || events.length < 16) return;
    this.trimMemory();
    const name = path.join(this.directory, 'timeline-' + this.sequence++);
    const get = this.storeSource(name, events);
    Object.defineProperty(prepared, 'timeline', { enumerable: true, configurable: true, get });
    this.retired.register(get, name);
  }

  private storeSource(name: string, data: unknown, headerUri?: string) {
    writeFileSync(name, compressPage(serialize(data)), { flag: 'wx', mode: 0o600 });
    const cache = headerUri === undefined ? this.sources : this.headers;
    return () => {
      const hit = cache.get(name);
      if (hit !== undefined) return hit;
      this.trimMemory();
      const bytes = decompressPage(readFileSync(name));
      const value = deserialize(bytes);
      // Macro lookup can hold individual definitions beyond cache eviction.
      // Reuse the path instead of keeping two new URI strings per definition.
      if (headerUri !== undefined) for (const event of value as NonNullable<FileAnalysis['preprocessor']>) {
        if (event.location.uri === headerUri) event.location.uri = headerUri;
        if (event.kind === 'define' && event.macro.location.uri === headerUri) event.macro.location.uri = headerUri;
      }
      return cache.put(name, bytes.length, value);
    };
  }

  // One backing file supports both ordered analysis passes and the binding
  // index's random lookups. A revised file shares the reader and its lifetime.
  private storeSymbols(name: string, rows: SymbolRecord[], uri: string) {
    const blocks: Buffer[] = [], offsets = [0];
    let size = 0;
    for (let i = 0; i < rows.length; i += workerSymbolPageSize) {
      const bytes = serialize(rows.slice(i, i + workerSymbolPageSize));
      const block = compressPage(bytes);
      blocks.push(block);
      size += bytes.length;
      offsets.push(offsets.at(-1)! + block.length);
    }
    writeFileSync(name, Buffer.concat(blocks), { flag: 'wx', mode: 0o600 });
    const decode = (bytes: Buffer) => {
      const symbols = deserialize(bytes) as SymbolRecord[];
      for (const s of symbols) {
        if (s.location.uri === uri) s.location.uri = uri;
        if (s.extent.uri === uri) s.extent.uri = uri;
      }
      return symbols;
    };
    const get = () => {
      const hit = this.sources.get<SymbolRecord[]>(name);
      if (hit) return hit;
      this.trimMemory();
      const data = readFileSync(name), result: SymbolRecord[] = [];
      for (let i = 1; i < offsets.length; i++) {
        result.push(...decode(decompressPage(data.subarray(offsets[i - 1], offsets[i]))));
      }
      return this.sources.put(name, size, result);
    };
    symbolReaders.set(get, start => {
      const table = this.sources.get<SymbolRecord[]>(name);
      if (table) return table.slice(start, start + workerSymbolPageSize);
      const key = name + ':' + start, hit = this.sources.get<SymbolRecord[]>(key);
      if (hit) return hit;
      this.trimMemory();
      const page = start / workerSymbolPageSize;
      if (page >= offsets.length - 1) return [];
      const offset = offsets[page], length = offsets[page + 1] - offset;
      const data = Buffer.allocUnsafe(length), fd = openSync(name, 'r');
      try {
        let pos = 0;
        while (pos < length) {
          const n = readSync(fd, data, pos, length - pos, offset + pos);
          if (!n) throw new Error('Incomplete worker symbol page');
          pos += n;
        }
      } finally { closeSync(fd); }
      const bytes = decompressPage(data);
      return this.sources.put(key, bytes.length, decode(bytes));
    });
    return get;
  }

  // Program identity lets explicit registrations distinguish source bodies from
  // macro-generated ones. Keep the shells and page only their expensive fields.
  private retainFlows(file: FileAnalysis) {
    const programs = file.programs?.filter(p => Object.getOwnPropertyDescriptor(p, 'body')?.value);
    if (programs?.length) {
      const key = fileKey(file), rows = programs.map(({ body, locals }) => ({ body, locals }));
      let bytes: Buffer | undefined = serialize(rows);
      if (bytes.length >= 32 * 1024) {
        // Read sparse functions without inflating a whole large translation
        // unit. Keep variants of the same source function together.
        const perPage = bytes.length > 512 * 1024 ? Math.max(1, Math.ceil(programs.length * 256 * 1024 / bytes.length)) : programs.length;
        if (perPage < programs.length) bytes = undefined;
        for (let start = 0; start < programs.length;) {
          let end = Math.min(start + perPage, programs.length);
          while (end < programs.length && programs[end].id === programs[end - 1].id) end++;
          const read = this.storedFlow<FlowRow[]>(bytes ?? serialize(rows.slice(start, end)), key);
          indexFlowPage(programs.slice(start, end), read);
          for (let i = start; i < end; i++) Object.defineProperties(programs[i], flowProperties);
          start = end;
        }
      }
    }
    const initializers = Object.getOwnPropertyDescriptor(file, 'initializers')?.value;
    if (initializers?.length) {
      const read = this.flowPage(initializers);
      if (read) Object.defineProperty(file, 'initializers', { enumerable: true, configurable: true, get: read });
    }
  }

  private flowPage<T>(data: T) {
    const bytes = serialize(data);
    if (bytes.length < (this.pageSources ? 4 : 32) * 1024) return;
    return this.storedFlow<T>(bytes);
  }

  private storedFlow<T>(bytes: Buffer, programFile?: string) {
    this.trimMemory();
    const filename = path.join(this.directory, 'flow-' + this.sequence++);
    writeFileSync(filename, compressPage(bytes), { flag: 'wx', mode: 0o600 });
    const read = () => this.readFlow<T>(filename, programFile);
    this.retired.register(read, filename);
    return read;
  }

  private readFlow<T>(filename: string, programFile?: string): T {
    const hit = this.flowPages.get(filename);
    if (hit) return hit.value as T;
    this.trimMemory();
    const bytes = decompressPage(readFileSync(filename));
    // A scan can alternate source and expanded functions hundreds of times.
    // Allow one companion program page for this file, even above the budget.
    let companion = false;
    for (const [key, page] of this.flowPages) {
      if (this.flowBytes + bytes.length <= flowPageBudget) break;
      if (programFile && page.programFile === programFile && !companion) { companion = true; continue; }
      this.flowBytes -= page.bytes;
      this.flowPages.delete(key);
    }
    const value = deserialize(bytes) as T;
    this.flowPages.set(filename, { bytes: bytes.length, value, programFile });
    this.flowBytes += bytes.length;
    return value;
  }

  private install(file: FileAnalysis, table: Table) {
    backing.set(file, { store: this, table });
    Object.defineProperty(file, 'references', { enumerable: true, configurable: true, get: () => this.read(table) });
  }

  private bufferReader(name: string) { return () => readFileSync(name); }
  clear() {
    this.cached = this.paired = undefined; this.flowPages.clear(); this.flowBytes = 0;
    this.sources.clear(); this.headers.clear();
  }
  trimMemory(idle = false) {
    if (idle) this.clear();
    if (!this.sequence || !global.gc) return;
    const now = performance.now();
    if (!idle && now < this.nextCheck) return;
    this.nextCheck = now + 250;
    const heap = getHeapStatistics();
    // Large translation units add callback facts alongside temporary decoded pages.
    // Reclaim that scratch sooner, retaining the same analysis inputs and budgets.
    const heapGrowth = this.heapGrowth - (this.compactCallbackScratch ? 80 * 1024 ** 2 : 0);
    const externalGrowth = this.externalGrowth - (this.compactCallbackScratch ? 24 * 1024 ** 2 : 0);
    if (heap.used_heap_size < heapGrowth && heap.external_memory < externalGrowth &&
        !(idle && heap.used_heap_size > 192 * 1024 ** 2)) return;
    if (!idle) {
      global.gc({ type: 'minor', execution: 'sync' });
      const young = getHeapStatistics();
      if (young.used_heap_size < heapGrowth && young.external_memory < externalGrowth) return;
    }
    // Serialization and inflation allocate native buffers faster than V8's
    // normal old-space schedule on a large scan. Charge growth above live data.
    global.gc();
    const live = getHeapStatistics();
    const large = live.used_heap_size >= 768 * 1024 ** 2;
    this.heapGrowth = live.used_heap_size + (large ? 112 : 144) * 1024 ** 2;
    this.externalGrowth = live.external_memory + (large ? 32 : 48) * 1024 ** 2;
  }

  private read(table: Table) {
    if (this.cached?.table === table) return this.cached.rows;
    if (this.paired?.table === table) {
      [this.cached, this.paired] = [this.paired, this.cached];
      return this.cached.rows;
    }
    this.paired = this.cached?.table.key === table.key ? this.cached : undefined;
    this.cached = undefined;
    this.trimMemory();
    const { rows, ids }: { rows: ReferenceRecord[]; ids: string[] } = deserialize(decompressPage(readFileSync(table.filename)));
    const full = (id: string) => id.charCodeAt(0) === 0 ? table.key + id.slice(1) : id.slice(1);
    for (const ref of rows) {
      ref.location.uri = ref.location.uri ? ref.location.uri.slice(1) : table.uri;
      if (ref.location.context) ref.location.context = full(ref.location.context);
      ref.id = full(ref.id);
      if (ref.flowKey) ref.flowKey = full(ref.flowKey);
      for (const field of ownerFields) {
        const pos: unknown = ref[field];
        if (typeof pos === 'number') ref[field] = ids[pos];
      }
    }
    this.cached = { table, rows };
    return rows;
  }
}

// Drop graph storage before materializing the final reference tables.
export function releaseFlowPages(file: FileAnalysis) {
  backing.get(file)?.store.trimMemory(true);
}

// A signature reparse replaces all syntax, so it needs its own tables in
// the original worker store. An unchanged file already owns its readers.
export function retainReparsedAnalysis(file: FileAnalysis, parsed: FileAnalysis) {
  const store = backing.get(file)?.store;
  return store && parsed !== file ? store.retain(packRegistrations(parsed)) : parsed;
}

export function reviseAnalysis(file: FileAnalysis, patch: Partial<FileAnalysis>): FileAnalysis {
  const entry = backing.get(file);
  return entry ? entry.store.revise(file, patch, entry.table) : { ...file, ...patch };
}
