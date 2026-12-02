import { readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { deserialize, getHeapStatistics, serialize } from 'node:v8';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { FileAnalysis, ReferenceRecord, fileKey } from './model';

interface Table { filename: string; uri: string; key: string }
const backing = new WeakMap<FileAnalysis, { store: WorkerReferences; table?: Table }>();

// Analysis snapshots share immutable reference tables. Keep only the most
// recently scanned file decoded between passes over the project.
export class WorkerReferences {
  private sequence = 0;
  private cached?: { table: Table; rows: ReferenceRecord[] };
  private nextCheck = 0;
  private heapGrowth = 192 * 1024 ** 2;
  private externalGrowth = 64 * 1024 ** 2;
  private retired = new FinalizationRegistry<string>(filename => {
    try { unlinkSync(filename); } catch { /* The owning process may have closed. */ }
  });
  constructor(private directory: string) {}

  retain(file: FileAnalysis) {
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
    const table = { filename: path.join(this.directory, String(this.sequence++)), uri: file.uri, key: fileKey(file) };
    writeFileSync(table.filename, deflateRawSync(serialize(file.references), { level: 1 }), { flag: 'wx', mode: 0o600 });
    this.retired.register(table, table.filename);
    this.install(file, table);
    return file;
  }

  revise(file: FileAnalysis, patch: Partial<FileAnalysis>, table?: Table) {
    const descriptors = { ...Object.getOwnPropertyDescriptors(file), ...Object.getOwnPropertyDescriptors(patch) };
    const next = Object.defineProperties({}, descriptors) as FileAnalysis;
    if (patch.references && !(this.cached && this.cached.table === table && this.cached.rows === patch.references)) return this.retain(next);
    if (table) this.install(next, table);
    else backing.set(next, { store: this });
    return next;
  }

  private install(file: FileAnalysis, table: Table) {
    backing.set(file, { store: this, table });
    Object.defineProperty(file, 'references', { enumerable: true, configurable: true, get: () => this.read(table) });
  }

  private bufferReader(name: string) { return () => readFileSync(name); }
  clear() { this.cached = undefined; }
  trimMemory(idle = false) {
    if (idle) this.clear();
    if (!this.sequence || !global.gc) return;
    const now = performance.now();
    if (!idle && now < this.nextCheck) return;
    this.nextCheck = now + 250;
    const heap = getHeapStatistics();
    if (heap.used_heap_size < this.heapGrowth && heap.external_memory < this.externalGrowth &&
        !(idle && heap.used_heap_size > 192 * 1024 ** 2)) return;
    // Serialization and inflation allocate native buffers faster than V8's
    // normal old-space schedule on a large scan. Charge growth above live data.
    global.gc();
    const live = getHeapStatistics();
    this.heapGrowth = live.used_heap_size + 192 * 1024 ** 2;
    this.externalGrowth = live.external_memory + 64 * 1024 ** 2;
  }

  private read(table: Table) {
    if (this.cached?.table === table) return this.cached.rows;
    this.trimMemory();
    const rows: ReferenceRecord[] = deserialize(inflateRawSync(readFileSync(table.filename)));
    const owners = new Map<string, string>(), prefix = table.key + '@';
    for (const ref of rows) {
      if (ref.location.uri === table.uri) ref.location.uri = table.uri;
      if (ref.location.context === table.key) ref.location.context = table.key;
      if (ref.id.startsWith(prefix)) ref.id = prefix + ref.id.slice(prefix.length);
      for (const field of ['ownerId', 'functionId', 'targetId'] as const) {
        const id = ref[field];
        if (!id) continue;
        const shared = owners.get(id);
        if (shared) ref[field] = shared;
        else owners.set(id, id);
      }
    }
    this.cached = { table, rows };
    return rows;
  }
}

export function reviseAnalysis(file: FileAnalysis, patch: Partial<FileAnalysis>): FileAnalysis {
  const entry = backing.get(file);
  return entry ? entry.store.revise(file, patch, entry.table) : { ...file, ...patch };
}
