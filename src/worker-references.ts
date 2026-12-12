import { readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { deserialize, getHeapStatistics, serialize } from 'node:v8';
import { constants, deflateRawSync, inflateRawSync, zstdCompressSync, zstdDecompressSync } from 'node:zlib';
import { indexFlowPage, pagedFlow } from './flow-program-index';
import { FileAnalysis, FlowProgram, ReferenceRecord, fileKey } from './model';

// Scratch pages live only for this process. Earlier Node versions use deflate.
const compressPage = zstdCompressSync
  ? (bytes: Buffer) => zstdCompressSync(bytes, { params: { [constants.ZSTD_c_compressionLevel]: 1 } })
  : (bytes: Buffer) => deflateRawSync(bytes, { level: 1 });
const decompressPage = zstdDecompressSync ?? inflateRawSync;
const flowPageBudget = 8 * 1024 ** 2;
export function localNames(program: FlowProgram) { return pagedFlow.get(program)?.locals ?? program.locals.map(local => local.name); }
export function persistentLocals(program: FlowProgram) { return pagedFlow.get(program)?.persistent ?? program.locals.filter(local => local.persistent); }
type FlowRow = Pick<FlowProgram, 'body' | 'locals'>;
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
  private nextCheck = 0;
  private heapGrowth = 144 * 1024 ** 2;
  private externalGrowth = 48 * 1024 ** 2;
  compactCallbackScratch = false;
  private retired = new FinalizationRegistry<string>(filename => {
    try { unlinkSync(filename); } catch { /* The owning process may have closed. */ }
  });
  constructor(private directory: string) {}

  retain(file: FileAnalysis) {
    this.retainFlows(file);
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
    if (file.references.length < 128) { backing.set(file, { store: this }); return file; }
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
    if (table) this.install(next, table);
    else backing.set(next, { store: this });
    return next;
  }

  // Program identity lets explicit registrations distinguish source bodies from
  // macro-generated ones. Keep the shells and page only their expensive fields.
  private retainFlows(file: FileAnalysis) {
    const programs = file.programs?.filter(p => Object.getOwnPropertyDescriptor(p, 'body')?.value);
    if (programs?.length) {
      const key = fileKey(file), rows = programs.map(({ body, locals }) => ({ body, locals }));
      let bytes: Buffer | undefined = serialize(rows);
      if (bytes.length >= 32 * 1024) {
        indexFlowPage(programs);
        // Read sparse functions without inflating a whole large translation
        // unit. Keep variants of the same source function together.
        const perPage = bytes.length > 512 * 1024 ? Math.max(1, Math.ceil(programs.length * 256 * 1024 / bytes.length)) : programs.length;
        if (perPage < programs.length) bytes = undefined;
        for (let start = 0; start < programs.length;) {
          let end = Math.min(start + perPage, programs.length);
          while (end < programs.length && programs[end].id === programs[end - 1].id) end++;
          const read = this.storedFlow<FlowRow[]>(bytes ?? serialize(rows.slice(start, end)), key);
          for (let i = start; i < end; i++) this.installBody(programs[i], i - start, read);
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

  private installBody(program: FlowProgram, i: number, read: () => FlowRow[]) {
    Object.defineProperties(program, {
      body: { enumerable: true, configurable: true, get: () => read()[i].body },
      locals: { enumerable: true, configurable: true, get: () => read()[i].locals },
    });
  }

  private flowPage<T>(data: T) {
    const bytes = serialize(data);
    if (bytes.length < 32 * 1024) return;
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
  clear() { this.cached = this.paired = undefined; this.flowPages.clear(); this.flowBytes = 0; }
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
    // Leave less dead scratch between collections while a large callback graph
    // is resident. Analysis budgets and the live graph are independent of this.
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

export function reviseAnalysis(file: FileAnalysis, patch: Partial<FileAnalysis>): FileAnalysis {
  const entry = backing.get(file);
  return entry ? entry.store.revise(file, patch, entry.table) : { ...file, ...patch };
}
