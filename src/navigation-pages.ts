import { createHash } from 'node:crypto';
import { closeSync, constants, copyFileSync, existsSync, linkSync, openSync, readSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { deserialize, serialize } from 'node:v8';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import type { SearchRevision, SearchStore } from './search-store';
import { FileAnalysis, ReferenceRecord, SymbolRecord, inheritedMacroSummary } from './model';
import { createScratchDirectory } from './scratch-directory';
import { builtinTypeKeyword, identifier } from './c-tokens';
import { hasNonGuardCondition } from './preprocessor-branches';

type Row = SymbolRecord | ReferenceRecord;
// A tag or typedef can precede the first declarator on a page.
export function selectionStart(row: Row) {
  if ('extent' in row && row.type && !row.type.id &&
    (row.type.tag || (identifier.test(row.type.name) && !builtinTypeKeyword.test(row.type.name)))) return row.extent.start;
  return row.location.start;
}
export type Stored<T> = T | number;
export const navigationFields = ['symbols', 'references', 'functionArguments', 'callbackRegistrations'] as const;
type Field = typeof navigationFields[number];
const pageSize = 128, cacheBytes = 4 * 1024 * 1024, sourceThreshold = 4096;
interface SourceRange { start: number; end: number }
interface PageFile { filename: string }
interface Block { file: PageFile; offset: number; bytes: number; portable?: boolean }
interface Page extends SourceRange, Block { decodedBytes: number }
interface Table { field: Field; first: number; pages: Page[] }
export interface CallbackSnapshot { file: FileAnalysis; tables: Table[]; source?: Block }

type SymbolKey = Pick<SymbolRecord, 'id' | 'name' | 'kind' | 'definition' | 'memberOf' | 'anonymousMemberOf'>;
type RefKey = Pick<ReferenceRecord, 'name' | 'kind' | 'callKind' | 'access' | 'functionId'>;
export interface NavigationKeys {
  symbols: SymbolKey[]; references: RefKey[]; functionArguments?: RefKey[]; callbackRegistrations?: RefKey[];
}
export function removalKeys(file: NavigationKeys) {
  const names = (rows?: { name: string }[]) => new Set(rows?.map(row => row.name));
  return { ids: file.symbols.map(s => s.id), symbols: names(file.symbols), references: names(file.references),
    arguments: names(file.functionArguments), registrations: names(file.callbackRegistrations) };
}

type EncodedPage = SourceRange & { decodedBytes: number } & ({ data: Uint8Array } | { offset: number; bytes: number });
export interface NavigationPacket extends FileAnalysis {
  navigation: { keys?: Uint8Array; search?: SearchRevision; source?: Pick<Block, 'offset' | 'bytes' | 'portable'> & { snapshotPath?: string };
    pages: Partial<Record<Field, EncodedPage[]>>; portable?: boolean };
}
export function isNavigationPacket(file: { uri: string }): file is NavigationPacket { return 'navigation' in file; }

export function shouldPage(file: FileAnalysis) { return file.symbols.length + file.references.length >= pageSize; }

function readBlock(block: Block) {
  const fd = openSync(block.file.filename, 'r'), data = Buffer.allocUnsafe(block.bytes);
  try {
    let read = 0;
    while (read < data.length) {
      const count = readSync(fd, data, read, data.length - read, block.offset + read);
      if (!count) throw new Error('Incomplete Dynsight navigation page');
      read += count;
    }
  } finally { closeSync(fd); }
  const decoded = inflateRawSync(data);
  return block.portable ? JSON.parse(decoded.toString('utf8')) : deserialize(decoded);
}

export function recordsFromPacket<K extends Field>(packet: NavigationPacket, field: K, store?: SearchStore): FileAnalysis[K] {
  const blocks = packet.navigation.pages[field];
  return blocks ? blocks.flatMap(block => 'data' in block ? deserialize(inflateRawSync(block.data))
    : readBlock({ ...block, file: { filename: store!.pageFile(packet.navigation.search!.paged!) }, portable: packet.navigation.portable })) : packet[field];
}

// Definitions and includes already have navigation records. Keep only the
// missing undef positions, with a bounded fallback for generated headers.
export function navigationUndefs(file: FileAnalysis): FileAnalysis['macroUndefs'] {
  if (file.macroUndefs !== undefined) return file.macroUndefs;
  const rows: NonNullable<FileAnalysis['macroUndefs']> = [];
  for (const event of file.preprocessor ?? []) if (event.kind === 'undef') {
    if (rows.length >= 256 || event.name.length > 256) return null;
    rows.push([event.name, event.location.start, hasNonGuardCondition(file.guard, event.location.start, event.conditions)]);
  }
  return rows;
}

function queryPacket(packet: NavigationPacket, source?: Block) {
  const { uri, context, projectScoped, includes, systemIncludes, includeSites, guard } = packet;
  // The host view keeps this snapshot file alive while the revision is active.
  const navigation = !source ? packet.navigation : { ...packet.navigation, source: {
    offset: source.offset, bytes: source.bytes, portable: !!source.portable, snapshotPath: source.file.filename
  } };
  return JSON.stringify({ uri, projectScoped, includes, systemIncludes, includeSites, inactive:packet.inactive, guard, navigation, issues: [], macroUndefs: navigationUndefs(packet),
    text: navigation.source ? '' : packet.text, symbols: packet.symbols, references: packet.references,
    functionArguments: packet.functionArguments, callbackRegistrations: packet.callbackRegistrations,
    context: context && { ...context, macroSummary: undefined, prepared: { key: context.key, uri, text: '', maskedText: '',
      entryEnvironmentFingerprint: '', inactive: [], timeline: [], resolvedIncludes: context.prepared.resolvedIncludes } } } satisfies NavigationPacket);
}

export function navigationKeys({ symbols, references, functionArguments, callbackRegistrations }: NavigationKeys): NavigationKeys {
  const keysFor = ({ name, kind, access, callKind, functionId }: RefKey): RefKey => ({ name, kind, access, callKind, functionId });
  return {
    symbols: symbols.map(({ id, name, kind, definition, memberOf, anonymousMemberOf }) =>
      ({ id, name, kind, definition, memberOf, anonymousMemberOf })),
    references: references.map(keysFor), functionArguments: functionArguments?.map(keysFor),
    callbackRegistrations: callbackRegistrations?.map(keysFor)
  };
}

type DiskPage = Extract<EncodedPage, { offset: number }>;
interface PublishedSymbols {
  filename: string; pages: DiskPage[]; digest: Buffer; portable: boolean;
}
export type PublishedSymbolPages = WeakMap<SymbolRecord[], PublishedSymbols>;

// A complete revision owns its bytes. Copy only a validated, contiguous range
// from the preceding immutable revision, which the host may already have retired.
function readSymbolPages(entry: PublishedSymbols) {
  const first = entry.pages[0], last = entry.pages.at(-1)!;
  const size = last.offset + last.bytes - first.offset;
  if (size > cacheBytes) return;
  let fd: number | undefined;
  try {
    fd = openSync(entry.filename, 'r');
    const bytes = Buffer.allocUnsafe(size);
    let offset = 0;
    while (offset < size) {
      const read = readSync(fd, bytes, offset, size - offset, first.offset + offset);
      if (!read) return;
      offset += read;
    }
    if (createHash('sha256').update(bytes).digest().equals(entry.digest)) return bytes;
  } catch { /* Re-encode the definitions from the live snapshot. */ }
  finally { if (fd !== undefined) closeSync(fd); }
}

function compactNavigationContext(context: NonNullable<FileAnalysis['context']>) {
  if (context.macroSummary) return context;
  // Avoid reading paged preprocessing text. Navigation reads the file's own source.
  const { key, uri, entryEnvironmentFingerprint, inactive, resolvedIncludes, macrosOnly } = context.prepared;
  return { ...context, macroSummary: inheritedMacroSummary(context), prepared: {
    key, uri, entryEnvironmentFingerprint, inactive, resolvedIncludes, macrosOnly, text: '', maskedText: '', timeline: []
  } };
}

export function encodeNavigation(file: FileAnalysis, store?: SearchStore, symbolCache?: PublishedSymbolPages): FileAnalysis {
  const { text, symbols, references, functionArguments, callbackRegistrations, ...metadata } = file;
  if (metadata.context) metadata.context = compactNavigationContext(metadata.context);
  const records = { symbols, references, functionArguments, callbackRegistrations };
  const shared = !!store?.navigationFormat && store.filename !== ':memory:';
  // Across runtimes the host may write with a newer V8 format than the engine can read.
  const portable = shared && store.navigationFormat === 'portable';
  const encode = (value: string | Row[]) => portable ? Buffer.from(JSON.stringify(value), 'utf8') : serialize(value);
  const largeTable = symbols.length + references.length >= pageSize || shared && navigationFields.some(field => records[field]?.length);
  const pageSource = store && store.filename !== ':memory:' && (shared || !file.context) && text.length >= sourceThreshold;
  if (!largeTable && !pageSource) {
    if (!store) return metadata.context ? { ...metadata, text, ...records } : file;
    const packet: NavigationPacket = { ...metadata, text, ...records, navigation: { search: store.write(records), pages: {} } };
    return packet;
  }
  const keys = store ? undefined : navigationKeys(records);
  let source: NavigationPacket['navigation']['source'];
  const pages: NavigationPacket['navigation']['pages'] = {};
  const checksum = shared && symbolCache && symbols.length ? createHash('sha256') : undefined;
  let copiedDigest: Buffer | undefined;
  const encodePages = (stage?: (data: Uint8Array) => number) => {
    if (pageSource && stage) {
      const data = deflateRawSync(encode(text), { level: 1 });
      source = { offset: stage(data), bytes: data.length };
    }
    if (!largeTable) return;
    for (const field of navigationFields) {
      const rows = records[field];
      if (!rows?.length) continue;
      if (field === 'symbols' && stage && checksum) {
        const previous = symbolCache!.get(symbols);
        const bytes = previous?.portable === portable && readSymbolPages(previous);
        if (previous && bytes) {
          const shift = stage(bytes) - previous.pages[0].offset;
          pages.symbols = previous.pages.map(page => ({ ...page, offset: page.offset + shift }));
          copiedDigest = previous.digest;
          continue;
        }
      }
      const blocks = pages[field] = [] as EncodedPage[];
      for (let i = 0; i < rows.length; i += pageSize) {
        const chunk = rows.slice(i, i + pageSize), bytes = encode(chunk);
        let start = Infinity, end = -Infinity;
        for (const row of chunk) {
          start = Math.min(start, selectionStart(row)); end = Math.max(end, row.location.end);
        }
        const data = deflateRawSync(bytes, { level: 1 });
        if (field === 'symbols') checksum?.update(data);
        blocks.push({ ...(stage ? { offset: stage(data), bytes: data.length } : { data: Buffer.from(data) }), decodedBytes: bytes.length, start, end });
      }
    }
  };
  const search = store?.write(records, encodePages);
  if (!store) encodePages();
  const symbolBlocks = pages.symbols;
  if (search?.paged && checksum && symbolBlocks?.length && symbolBlocks.every((page): page is DiskPage => 'offset' in page)) {
    symbolCache!.set(symbols, { filename: store!.pageFile(search.paged), pages: symbolBlocks,
      digest: copiedDigest ?? checksum.digest(), portable });
  }
  const navigation = keys ? { keys: Buffer.from(deflateRawSync(serialize(keys), { level: 1 })), pages } : { search, pages, source, portable: portable || undefined };
  if (!largeTable) {
    const packet: NavigationPacket = { ...metadata, text: source ? '' : text, ...records, navigation };
    return packet;
  }
  const packet: NavigationPacket = { ...metadata, text: source ? '' : text, symbols: [], references: [], navigation };
  if (functionArguments) packet.functionArguments = [];
  if (callbackRegistrations) packet.callbackRegistrations = [];
  return packet;
}

// A snapshot can outlive its index entry (e.g. while Copilot inspects a saved revision).
// Its accessors own the page descriptors independently of the current lookup tables.
export class NavigationPages {
  private directory?: string;
  private nextFile = 0;
  private nextPage = 0;
  private pages = new Map<number, Page>();
  private tables = new WeakMap<FileAnalysis, { tables: Table[]; removal?: Block; source?: Block }>();
  private cachedSource?: { block: Block; text: string };
  private cached = new Map<Page, Row[]>();
  private cachedBytes = 0;
  private retired = new FinalizationRegistry<string>(filename => {
    try { unlinkSync(filename); } catch { /* The session may already be disposed. */ }
  });
  private cleanup = () => this.dispose();

  private damaged = false;
  get scratchMissing() { return this.damaged || !!this.directory && !existsSync(this.directory); }
  private readOwnedBlock(block: Block) {
    try { return readBlock(block); }
    catch (error) {
      // A session page can disappear independently of its parent folder.
      // Keep this distinct from failures reading the user's source on disk.
      if (this.directory === path.dirname(block.file.filename)) this.damaged = true;
      throw error;
    }
  }
  sourceFor(file: FileAnalysis) { return this.tables.get(file)?.source; }

  // Share the immutable files held by the host snapshot. Don't decode an
  // entire project just to pass references and symbols to the AI engine.
  callbackSnapshot(file: FileAnalysis): CallbackSnapshot {
    const { tables = [], source } = this.tables.get(file) ?? {};
    const { uri, context, projectScoped, includes, systemIncludes, includeSites, inactive, guard } = file;
    const selected = tables.filter(t => t.field === 'references' || t.field === 'symbols');
    return { tables: selected, source, file: { uri, context, projectScoped, includes, systemIncludes, includeSites, inactive, guard,
      issues: [], text: source ? '' : file.text,
      symbols: selected.some(t => t.field === 'symbols') ? [] : file.symbols,
      references: selected.some(t => t.field === 'references') ? [] : file.references } };
  }
  openCallbackSnapshot({ file, source, tables }: CallbackSnapshot) {
    if (source) this.installSource(file, source);
    for (const table of tables) this.install(file, table.field, table);
    return file;
  }

  pack(file: FileAnalysis, store?: SearchStore, borrow = false, sourceFrom?: FileAnalysis) {
    const reusedSource = sourceFrom && this.sourceFor(sourceFrom);
    const packet = isNavigationPacket(file) ? file : encodeNavigation(file, store);
    if (!isNavigationPacket(packet)) return;
    const { navigation, ...view } = packet;
    const keys: NavigationKeys | undefined = navigation.keys && deserialize(inflateRawSync(navigation.keys));
    const search = navigation.search ?? (store && keys ? store.write(keys) : undefined);
    const starts: Partial<Record<Field, number>> = {};
    const published = store?.navigationFormat === 'portable' ? queryPacket(packet, reusedSource) : undefined;
    const sourceDescriptor = navigation.source;
    const borrowedPath = borrow && sourceDescriptor?.snapshotPath;
    const inheritedSource = borrowedPath && sourceDescriptor ? {
      file: { filename: borrowedPath }, offset: sourceDescriptor.offset, bytes: sourceDescriptor.bytes, portable: sourceDescriptor.portable
    } : reusedSource;
    const localSource = borrowedPath ? undefined : sourceDescriptor;
    if (search && !localSource && !Object.keys(navigation.pages).length) {
      if (inheritedSource) {
        this.installSource(view, inheritedSource);
        this.tables.set(view, { tables: [], source: inheritedSource });
      }
      return { view, starts, keys, search, published };
    }
    if (!borrow && !this.directory) {
      this.directory = createScratchDirectory('navigation');
      process.once('exit', this.cleanup);
    }
    const original = search?.paged ? store!.pageFile(search.paged) : undefined;
    const filename = borrow ? original! : path.join(this.directory!, String(this.nextFile++));
    const backing = { filename };
    let fd: number | undefined;
    if (!borrow) {
      if (original) {
        try { linkSync(original, filename); }
        catch {
          // A separate volume or a filesystem without hard links still gets an independent snapshot.
          copyFileSync(original, filename, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
        }
      } else {
        fd = openSync(filename, 'wx', 0o600);
      }
    }
    const tables: Table[] = [];
    let offset = 0, complete = false;
    try {
      for (const field of navigationFields) {
        const blocks = navigation.pages[field];
        if (!blocks) continue;
        const table: Table = { field, first: this.nextPage, pages: [] };
        starts[field] = table.first * pageSize;
        tables.push(table);
        for (const block of blocks) {
          const { decodedBytes, start, end } = block;
          const address = 'data' in block ? { offset, bytes: block.data.length } : { offset: block.offset, bytes: block.bytes };
          if ('data' in block) { writeFileSync(fd!, block.data); offset += block.data.length; }
          const page = { file: backing, ...address, decodedBytes, start, end, portable: navigation.portable };
          table.pages.push(page);
          this.pages.set(this.nextPage++, page);
        }
        this.install(view, field, table);
      }
      let removal: Block | undefined;
      if (!search && keys) {
        const bytes = deflateRawSync(serialize(removalKeys(keys)), { level: 1 });
        writeFileSync(fd!, bytes);
        removal = { file: backing, offset, bytes: bytes.length };
      }
      const source = localSource ? {
        file: backing, offset: localSource.offset, bytes: localSource.bytes, portable: navigation.portable
      } : inheritedSource;
      if (source) this.installSource(view, source);
      this.tables.set(view, { tables, removal, source });
      complete = true;
    } catch (error) {
      this.releaseTables(tables);
      throw error;
    } finally {
      if (fd !== undefined) closeSync(fd);
      if (!complete && !borrow) rmSync(filename, { force: true });
    }
    // A relation revision can share the source block after the old view is collected.
    if (!borrow) this.retired.register(backing, filename);
    return { view, starts, keys, search, published };
  }
  private installSource(view: FileAnalysis, source: Block) {
    Object.defineProperty(view, 'text', { enumerable: true, configurable: true, get: () => this.readSource(source) });
  }
  private readSource(block: Block): string {
    if (this.cachedSource?.block === block) return this.cachedSource.text;
    const text = this.readOwnedBlock(block) as string;
    this.cachedSource = { block, text };
    return text;
  }
  private install(view: FileAnalysis, field: Field, table: Table) {
    Object.defineProperty(view, field, { enumerable: true, configurable: true,
      get: () => table.pages.flatMap(page => this.read(page)) });
  }
  removalKeys(file: FileAnalysis): ReturnType<typeof removalKeys> | undefined {
    const entry = this.tables.get(file);
    return entry?.removal && this.readOwnedBlock(entry.removal);
  }
  private read(page: Page): Row[] {
    const hit = this.cached.get(page);
    if (hit) { this.cached.delete(page); this.cached.set(page, hit); return hit; }
    const rows: Row[] = this.readOwnedBlock(page);
    while (this.cached.size && this.cachedBytes + page.decodedBytes > cacheBytes) {
      const oldest = this.cached.keys().next().value!;
      this.cached.delete(oldest); this.cachedBytes -= oldest.decodedBytes;
    }
    if (page.decodedBytes <= cacheBytes) { this.cached.set(page, rows); this.cachedBytes += page.decodedBytes; }
    return rows;
  }
  get<T extends Row>(id: number): T {
    return this.read(this.pages.get(Math.floor(id / pageSize))!)[id % pageSize] as T;
  }
  // Sampling via the array getter would inflate every page before slicing.
  prefix<K extends Field>(file: FileAnalysis, field: K, count: number): NonNullable<FileAnalysis[K]> | undefined {
    const table = this.tables.get(file)?.tables.find(t => t.field === field);
    if (!table) return;
    const rows: Row[] = [];
    for (const page of table.pages) {
      if (rows.length >= count) break;
      rows.push(...this.read(page).slice(0, count - rows.length));
    }
    return rows as NonNullable<FileAnalysis[K]>;
  }
  candidates<K extends 'symbols' | 'references'>(file: FileAnalysis, field: K, offset: number, end = offset + 1): FileAnalysis[K] | undefined {
    const table = this.tables.get(file)?.tables.find(table => table.field === field);
    if (!table) return;
    const rows: Row[] = [];
    for (const page of table.pages) {
      if (end <= page.start || offset >= page.end) continue;
      for (const row of this.read(page)) if (selectionStart(row) < end && offset < row.location.end) rows.push(row);
    }
    return rows as FileAnalysis[K];
  }
  private releaseTables(tables: Table[]) {
    for (const table of tables) for (const [i, page] of table.pages.entries()) {
      this.pages.delete(table.first + i);
      if (this.cached.delete(page)) this.cachedBytes -= page.decodedBytes;
    }
  }
  release(view: FileAnalysis) {
    const entry = this.tables.get(view);
    if (!entry) return;
    this.releaseTables(entry.tables);
    if (this.cachedSource?.block === entry.source) this.cachedSource = undefined;
    // A model picker or an in-flight upload may still hold this exact view.
    // Its WeakMap entry must live as long as the view's own page getters.
  }
  dispose() {
    process.off('exit', this.cleanup);
    this.damaged = false;
    this.cachedSource = undefined;
    this.cached.clear(); this.cachedBytes = 0; this.pages.clear();
    if (this.directory) rmSync(this.directory, { recursive: true, force: true });
    this.directory = undefined;
  }
}
