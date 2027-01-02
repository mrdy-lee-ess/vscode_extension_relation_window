import { createHash, randomUUID } from 'node:crypto';
import { closeSync, openSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { navigationFields, type NavigationKeys } from './navigation-pages';
import { FileAnalysis, ReferenceRecord, SymbolRecord } from './model';
import { createScratchDirectory } from './scratch-directory';
import type { HeaderIndexRef, readBuildHeaders } from './build-input-history';

type SearchField = typeof navigationFields[number];
export interface SearchRevision { id: number; hints: boolean; paged?: string }
export interface NavigationViewVersion { id: string; version: number }
interface RowAddress { rev: number; field: number; pos: number }
type Parameter = string | number | null;

function sqlite() {
  try { return process.getBuiltinModule?.('node:sqlite') as typeof import('node:sqlite') | undefined; }
  catch { return undefined; }
}

// The analyzer writes immutable revisions. Only the host changes view membership.
export class SearchStore {
  static get supported() { return !!sqlite()?.StatementSync?.prototype.iterate; }
  private directory?: string;
  private identity?: { dev: number; ino: number; schema: number };
  static temporary(navigationFormat?: 'portable') {
    const dir = createScratchDirectory('search');
    try {
      const store = new SearchStore(path.join(dir, 'lookup.sqlite'), navigationFormat);
      const { dev, ino } = statSync(store.filename);
      store.identity = { dev, ino, schema: store.schemaVersion() };
      store.directory = dir; process.once('exit', store.cleanup);
      return store;
    } catch (error) { rmSync(dir, { recursive: true, force: true }); throw error; }
  }
  cleanup = () => {
    if (this.directory) {
      process.off('exit', this.cleanup);
      this.close();
      try { rmSync(this.directory, { recursive: true, force: true, maxRetries: 3 }); } catch (error) { console.warn('Dynsight search cleanup failed', error); }
      this.directory = undefined;
    }
  };
  private schemaVersion() { return Number(this.db.prepare('PRAGMA schema_version').get()?.schema_version); }
  get scratchMissing() {
    try {
      const current = statSync(this.filename);
      return !this.identity || current.dev !== this.identity.dev || current.ino !== this.identity.ino;
    } catch { return true; }
  }
  usableForRebuild() {
    try {
      if (this.scratchMissing || this.schemaVersion() !== this.identity?.schema) return false;
      return this.db.prepare('PRAGMA quick_check(1)').get()?.quick_check === 'ok';
    } catch { return false; }
  }
  rollback() {
    // FULL and IOERR can end the transaction before control returns to JS.
    try { this.db.exec('ROLLBACK'); } catch { /* Preserve the original write error. */ }
  }
  readonly db: DatabaseSync;
  private statements = new Map<string, StatementSync>();
  private paths = new Map<string, number>();
  private abandoned = new FinalizationRegistry<number>(rev => {
    if (!this.open) return;
    try { this.drop(rev); }
    catch { /* Session cleanup also removes abandoned, unpublished revisions. */ }
  });
  private open = true;
  constructor(readonly filename: string, readonly navigationFormat?: 'portable' | 'native', readOnly = false) {
    this.db = new (sqlite()!.DatabaseSync)(filename, { readOnly });
    this.db.function('fold_symbol_name', { deterministic: true }, name => String(name).toLowerCase());
    if (readOnly) {
      this.db.exec('PRAGMA busy_timeout=10000; PRAGMA cache_size=-4096');
      return;
    }
    this.db.exec(`
      PRAGMA busy_timeout=10000; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;
      PRAGMA cache_size=-4096; PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS paths(id INTEGER PRIMARY KEY, uri TEXT UNIQUE);
      CREATE TABLE IF NOT EXISTS revisions(id INTEGER PRIMARY KEY AUTOINCREMENT, paged TEXT);
      CREATE TABLE IF NOT EXISTS field_groups(id INTEGER PRIMARY KEY, field INTEGER NOT NULL, digest BLOB NOT NULL, UNIQUE(field,digest));
      CREATE TABLE IF NOT EXISTS revision_fields(rev INTEGER REFERENCES revisions ON DELETE CASCADE, field INTEGER NOT NULL,
        gid INTEGER NOT NULL REFERENCES field_groups, PRIMARY KEY(rev,field)) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS revisions_per_group ON revision_fields(gid,field,rev);
      CREATE TABLE IF NOT EXISTS group_rows(gid INTEGER REFERENCES field_groups ON DELETE CASCADE,
        field INTEGER, pos INTEGER, name TEXT, sid INTEGER, owner INTEGER, member INTEGER, anon INTEGER, folded TEXT,
        PRIMARY KEY(gid,field,pos)) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS names ON group_rows(name,field);
      CREATE INDEX IF NOT EXISTS ids ON group_rows(sid) WHERE sid IS NOT NULL;
      CREATE INDEX IF NOT EXISTS owners ON group_rows(owner,field) WHERE owner IS NOT NULL;
      CREATE INDEX IF NOT EXISTS members ON group_rows(member,name) WHERE member IS NOT NULL;
      CREATE INDEX IF NOT EXISTS anonymous ON group_rows(anon) WHERE anon IS NOT NULL;
      CREATE INDEX IF NOT EXISTS functions ON group_rows(folded) WHERE folded IS NOT NULL;
      CREATE VIEW IF NOT EXISTS rows AS
        SELECT rf.rev,r.field,r.pos,r.name,r.sid,r.owner,r.member,r.anon,r.folded
        FROM group_rows r JOIN revision_fields rf ON rf.gid=r.gid AND rf.field=r.field;
      CREATE TRIGGER IF NOT EXISTS unused_search_group AFTER DELETE ON revision_fields BEGIN
        DELETE FROM field_groups WHERE id=OLD.gid AND NOT EXISTS(SELECT 1 FROM revision_fields WHERE gid=OLD.gid);
      END;
      CREATE TABLE IF NOT EXISTS active(view TEXT, rev INTEGER, position INTEGER, arrival INTEGER,
        file_key TEXT, packet TEXT, PRIMARY KEY(view,rev)) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS active_revision ON active(rev);
      CREATE TABLE IF NOT EXISTS navigation_versions(view TEXT PRIMARY KEY, version INTEGER) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS build_snapshot(key TEXT PRIMARY KEY) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS build_files(id INTEGER PRIMARY KEY, name TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS build_headers(source TEXT, object TEXT, ids TEXT NOT NULL,
        PRIMARY KEY(source,object)) WITHOUT ROWID;
    `);
  }
  statement(sql: string) {
    let statement = this.statements.get(sql);
    if (!statement) { statement = this.db.prepare(sql); this.statements.set(sql, statement); }
    return statement;
  }
  // A dependency describes compiler membership, not a direct include site or
  // a macro definition. Never merge it into the parsed include graph.
  indexBuildHeaders(ref: HeaderIndexRef | undefined, read: typeof readBuildHeaders) {
    const current = this.statement('SELECT key FROM build_snapshot').get()?.key;
    if (current === ref?.key) return;
    const data = ref && read(ref);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.exec('DELETE FROM build_snapshot; DELETE FROM build_files; DELETE FROM build_headers');
      if (ref && data) {
        const file = this.statement('INSERT INTO build_files VALUES(?,?)');
        data.files.forEach((name, id) => file.run(id, name));
        const unit = this.statement('INSERT INTO build_headers VALUES(?,?,?)');
        for (const {source,object,headers} of data.units) unit.run(source, object, JSON.stringify(headers));
        this.statement('INSERT INTO build_snapshot VALUES(?)').run(ref.key);
      }
      this.db.exec('COMMIT');
    } catch (error) { this.rollback(); throw error; }
  }
  // Only units with a complete recorded header set can retain compiler
  // evidence across edits. Unknown paths may change include resolution.
  independentBuildUnits(key: string, changed: ReadonlySet<string>, canonical = (path: string) => path): {source: string; object: string}[] {
    if (this.statement('SELECT key FROM build_snapshot').get()?.key !== key) return [];
    const ids = new Set<number>(), missing = new Set(changed);
    for (const row of this.statement('SELECT id, name FROM build_files').all()) {
      const path = canonical(String(row.name));
      if (changed.has(path)) { ids.add(Number(row.id)); missing.delete(path); }
    }
    if (missing.size) return [];
    return this.statement('SELECT source, object, ids FROM build_headers').all().flatMap(row => {
      const source = String(row.source);
      if (changed.has(canonical(source)) || JSON.parse(String(row.ids)).some((id: number) => ids.has(id))) return [];
      return [{ source, object: String(row.object) }];
    });
  }
  buildHeaders(key: string, source: string, object: string): string[] | undefined {
    const rows = this.statement(`SELECT f.name FROM build_headers h
      LEFT JOIN json_each(h.ids) j ON TRUE LEFT JOIN build_files f ON f.id=j.value
      WHERE h.source=? AND h.object=? AND EXISTS(SELECT 1 FROM build_snapshot WHERE key=?)
      ORDER BY j.key`).all(source, object, key);
    return rows.length ? rows.flatMap(row => typeof row.name === 'string' ? [row.name] : []) : undefined;
  }
  // Canonical source IDs repeat a long URI followed by a numeric byte offset.
  // Keep one URI per file and fit both components into an exact JS integer.
  key(id: string, create = false): number | string {
    const separator = id.lastIndexOf('#'), suffix = id.slice(separator + 1);
    const offset = Number(suffix);
    if (separator < 0 || !Number.isInteger(offset) || offset < 0 || offset >= 2 ** 32 || String(offset) !== suffix) return '@' + id;
    const uri = id.slice(0, separator);
    let file = this.paths.get(uri);
    if (file === undefined) {
      if (create) this.statement('INSERT OR IGNORE INTO paths(uri) VALUES(?)').run(uri);
      const row = this.statement('SELECT id FROM paths WHERE uri=?').get(uri);
      if (!row) return '@' + id;
      file = Number(row.id); this.paths.set(uri, file);
    }
    const key = file * 2 ** 32 + offset;
    return Number.isSafeInteger(key) ? key : '@' + id;
  }
  write(file: NavigationKeys, encodePages?: (stage?: (data: Uint8Array) => number) => void): SearchRevision {
    const add = this.statement('INSERT INTO group_rows VALUES(?,?,?,?,?,?,?,?,?)');
    let paged: string | undefined;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const rev = Number(this.statement('INSERT INTO revisions DEFAULT VALUES').run().lastInsertRowid);
      let hints = false;
      for (const [field, key] of navigationFields.entries()) {
        const records = file[key];
        if (!records?.length) continue;
        // SQL search keys are independent of text offsets, evidence, and other
        // navigation fields. Materialize only a bounded chunk while hashing.
        const digest = createHash('sha256');
        let chunk = '';
        for (const row of records) {
          let tuple;
          if (key === 'symbols') {
            const s = row as NavigationKeys['symbols'][number];
            tuple = [s.name, s.id, s.memberOf ?? null, s.anonymousMemberOf ?? null, s.kind === 'function' && s.definition ? s.name.toLowerCase() : null];
          } else {
            const r = row as NavigationKeys['references'][number];
            const outgoing = key === 'functionArguments' || r.callKind === 'registered' || (r.kind === 'call' && r.access);
            tuple = [r.name, outgoing && r.functionId ? r.functionId : null];
            if (key === 'references' && (r.callKind === 'ai-candidate' || r.callKind === 'user-confirmed')) hints = true;
          }
          chunk += JSON.stringify(tuple);
          if (chunk.length >= 16384) { digest.update(chunk); chunk = ''; }
        }
        const hash = digest.update(chunk).digest();
        const created = this.statement('INSERT OR IGNORE INTO field_groups(field,digest) VALUES(?,?)').run(field,hash);
        const gid = Number(created.changes ? created.lastInsertRowid : this.statement('SELECT id FROM field_groups WHERE field=? AND digest=?').get(field,hash)!.id);
        this.statement('INSERT INTO revision_fields VALUES(?,?,?)').run(rev,field,gid);
        if (!created.changes) continue;
        if (key === 'symbols') {
          for (const [i, s] of file.symbols.entries()) add.run(gid, 0, i, s.name, this.key(s.id, true), null, s.memberOf ? this.key(s.memberOf, true) : null,
            s.anonymousMemberOf ? this.key(s.anonymousMemberOf, true) : null, s.kind === 'function' && s.definition ? s.name.toLowerCase() : null);
        } else {
          for (const [i, ref] of file[key]!.entries()) {
            const outgoing = key === 'functionArguments' || ref.callKind === 'registered' || (ref.kind === 'call' && ref.access);
            add.run(gid, field, i, ref.name, null, outgoing && ref.functionId ? this.key(ref.functionId, true) : null, null, null, null);
          }
        }
      }
      if (encodePages && this.filename !== ':memory:') {
        const token = randomUUID();
        const fd = openSync(this.pageFile(token), 'wx', 0o600);
        paged = token;
        let offset = 0;
        try {
          encodePages(data => {
            const start = offset;
            writeFileSync(fd, data); offset += data.length;
            return start;
          });
        } finally { closeSync(fd); }
        this.statement('UPDATE revisions SET paged=? WHERE id=?').run(paged, rev);
      } else encodePages?.();
      this.db.exec('COMMIT');
      return paged ? { id: rev, hints, paged } : { id: rev, hints };
    } catch (error) {
      this.rollback(); this.paths.clear();
      if (paged) this.unlinkPages(paged);
      throw error;
    }
  }
  pageFile(token: string) { return this.filename + '.pages-' + token; }
  unlinkPages(token: string) {
    try { rmSync(this.pageFile(token), { force: true }); }
    catch (error) { console.warn('Dynsight could not remove retired navigation pages', error); }
  }
  newView(readPage: (id: number) => SymbolRecord | ReferenceRecord, id = randomUUID() as string) { return new SearchView(this, id, readPage); }
  navigationVersion(id: string) {
    return Number(this.statement('SELECT version FROM navigation_versions WHERE view=?').get(id)?.version ?? 0);
  }
  track(packet: object, revision: number) { this.abandoned.register(packet, revision, packet); }
  accepted(packet: object) { this.abandoned.unregister(packet); }
  drop(rev: number) {
    const paged = this.deleteUnused(rev);
    if (paged) this.unlinkPages(paged);
  }
  deleteUnused(rev: number) {
    return this.statement('DELETE FROM revisions WHERE id=? AND NOT EXISTS(SELECT 1 FROM active WHERE rev=?) RETURNING paged').get(rev, rev)?.paged as string | undefined;
  }
  close() { if (!this.open) return; this.open = false; this.statements.clear(); this.db.close(); }
}

export class SearchView {
  private arrival = 0;
  private version = 0;
  private files = new Map<number, { file: FileAnalysis; first: Partial<Record<SearchField, number>> }>();
  private versions = new Map<string, number>();
  constructor(private store: SearchStore, private view: string, private readPage: (id: number) => SymbolRecord | ReferenceRecord) { }
  get navigationView(): NavigationViewVersion | undefined {
    if (this.store.navigationFormat === 'portable') return { id: this.view, version: this.version };
  }
  private publishVersion() {
    if (this.store.navigationFormat === 'portable') {
      this.store.statement(`INSERT INTO navigation_versions VALUES(?,?)
        ON CONFLICT(view) DO UPDATE SET version=excluded.version`).run(this.view, this.version + 1);
    }
  }
  attach(key: string, rev: number, file: FileAnalysis, first: Partial<Record<SearchField, number>>, order: number, packet?: string) {
    const previous = this.versions.get(key);
    let retired: string | undefined;
    this.store.db.exec('BEGIN IMMEDIATE');
    try {
      const inserted = this.store.statement('INSERT INTO active SELECT ?, id, ?, ?, ?, ? FROM revisions WHERE id=?')
        .run(this.view, order, ++this.arrival, key, packet ?? null, rev);
      if (!inserted.changes) throw new Error('Dynsight search revision is unavailable');
      if (previous !== undefined) retired = this.detach(previous);
      this.publishVersion();
      this.store.db.exec('COMMIT');
    } catch (error) { this.store.rollback(); throw error; }
    this.version++;
    if (retired) this.store.unlinkPages(retired);
    this.observe(key, rev, file, first);
  }
  entries() {
    return this.store.statement('SELECT file_key AS key,rev FROM active WHERE view=? ORDER BY position').all(this.view) as unknown as { key: string; rev: number }[];
  }
  packet(rev: number) {
    return this.store.statement('SELECT packet FROM active WHERE view=? AND rev=?').get(this.view, rev)?.packet as string | undefined;
  }
  observe(key: string, rev: number, file: FileAnalysis, first: Partial<Record<SearchField, number>>) {
    this.forget(key);
    this.files.set(rev, { file, first }); this.versions.set(key, rev);
  }
  forget(key: string) {
    const rev = this.versions.get(key);
    if (rev !== undefined) this.files.delete(rev);
    this.versions.delete(key);
  }
  private detach(rev: number) {
    this.store.statement('DELETE FROM active WHERE view=? AND rev=?').run(this.view, rev);
    return this.store.deleteUnused(rev);
  }
  remove(key: string) {
    const rev = this.versions.get(key);
    if (rev === undefined) return;
    let retired: string | undefined;
    this.store.db.exec('BEGIN IMMEDIATE');
    try { retired = this.detach(rev); this.publishVersion(); this.store.db.exec('COMMIT'); }
    catch (error) { this.store.rollback(); throw error; }
    this.version++;
    if (retired) this.store.unlinkPages(retired);
    this.forget(key);
  }
  clear(prune: boolean) {
    if (!this.versions.size) return;
    this.store.db.exec('BEGIN IMMEDIATE');
    let retired;
    try {
      if (prune) retired = this.store.statement('DELETE FROM revisions WHERE id IN (SELECT rev FROM active WHERE view=?) AND NOT EXISTS(SELECT 1 FROM active b WHERE b.rev=revisions.id AND b.view<>?) RETURNING paged').all(this.view, this.view);
      this.store.statement('DELETE FROM active WHERE view=?').run(this.view);
      this.publishVersion();
      this.store.db.exec('COMMIT');
    } catch (error) { this.store.rollback(); throw error; }
    this.version++;
    for (const row of retired ?? []) if (typeof row.paged === 'string') this.store.unlinkPages(row.paged);
    this.files.clear(); this.versions.clear();
  }
  private rows<T extends SymbolRecord | ReferenceRecord>(where: string, args: Parameter[], order = 'a.position,r.field,r.pos') {
    // Drive point/substring searches from the on-disk key index. Driving from
    // active files makes even a unique symbol pay for every file in the workspace.
    const sql = 'SELECT r.rev,r.field,r.pos FROM rows r CROSS JOIN active a ON a.rev=r.rev WHERE a.view=? AND ' + where + ' ORDER BY ' + order;
    const rows = this.store.statement(sql).all(this.view, ...args) as unknown as RowAddress[];
    return rows.map(row => this.load<T>(row));
  }
  private load<T extends SymbolRecord | ReferenceRecord>(row: RowAddress) {
    const entry = this.files.get(row.rev)!, field = navigationFields[row.field], first = entry.first[field];
    return (first === undefined ? entry.file[field]![row.pos] : this.readPage(first + row.pos)) as T;
  }
  symbol(id: string) { return this.rows<SymbolRecord>('r.sid=?', [this.store.key(id)], 'a.arrival DESC,r.pos DESC LIMIT 1')[0]; }
  symbolsNamed(name: string, key?: string) {
    return key === undefined ? this.rows<SymbolRecord>('r.field=0 AND r.name=?', [name])
      : this.rows<SymbolRecord>('r.rev=? AND r.field=0 AND r.name=?', [this.inFile(key), name]);
  }
  *symbols(): IterableIterator<SymbolRecord> {
    // Preserve Map insertion order and last-value semantics for duplicate IDs.
    // A cursor keeps full-project enumeration out of the host's JS heap.
    const cursor = this.store.db.prepare(`
      SELECT rev,field,pos FROM (
        SELECT r.rev,r.field,r.pos,
          MIN((a.arrival << 32) + r.pos) OVER (PARTITION BY r.sid) AS first,
          ROW_NUMBER() OVER (PARTITION BY r.sid ORDER BY a.arrival DESC,r.pos DESC) AS choice
        FROM active a JOIN rows r ON r.rev=a.rev AND r.field=0 WHERE a.view=?
      ) WHERE choice=1 ORDER BY first`);
    for (const row of cursor.iterate(this.view)) yield this.load<SymbolRecord>(row as unknown as RowAddress);
  }
  functions(text: string, limit: number) {
    return this.rows<SymbolRecord>('r.folded IS NOT NULL AND instr(r.folded,?)>0', [text, limit], 'a.arrival,r.pos LIMIT ?');
  }
  *matchingSymbols(text: string, folded: string) {
    // SQLite's built-in lower() handles ASCII only. Keep ASCII names on the SQL fast path.
    const cursor = this.store.statement(`WITH symbols AS (
      SELECT r.rev,r.field,r.pos,a.arrival,r.name,COALESCE(r.folded,
        CASE WHEN length(r.name)=length(CAST(r.name AS BLOB)) THEN lower(r.name) ELSE fold_symbol_name(r.name) END) AS folded
      FROM active a CROSS JOIN rows r ON r.rev=a.rev AND r.field=0 WHERE a.view=?
    ) SELECT rev,field,pos FROM symbols WHERE instr(folded,?)>0
      ORDER BY CASE WHEN name=? THEN 0 WHEN folded=? THEN 1 WHEN instr(folded,?)=1 THEN 2 ELSE 3 END,arrival DESC,pos`);
    for (const row of cursor.iterate(this.view, folded, text, folded, folded)) yield this.load<SymbolRecord>(row as unknown as RowAddress);
  }
  members(id: string, name?: string) {
    return name === undefined ? this.rows<SymbolRecord>('r.member=?', [this.store.key(id)]) : this.rows<SymbolRecord>('r.member=? AND r.name=?', [this.store.key(id), name]);
  }
  anonymous(id: string) { return this.rows<SymbolRecord>('r.anon=?', [this.store.key(id)]); }
  incoming(field: Exclude<SearchField, 'symbols'>, name: string) {
    return this.rows<ReferenceRecord>('r.name=? AND r.field=?', [name, navigationFields.indexOf(field)]);
  }
  outgoing(id: string, includeArguments: boolean) {
    return this.rows<ReferenceRecord>(includeArguments ? 'r.owner=?' : 'r.owner=? AND r.field<>2', [this.store.key(id)]);
  }
  inFile(key: string) { return this.versions.get(key) ?? -1; }
  get symbolCount() {
    return Number(this.store.statement('SELECT COUNT(DISTINCT r.sid) AS n FROM active a JOIN rows r ON r.rev=a.rev AND r.field=0 WHERE a.view=?').get(this.view)!.n);
  }
}
