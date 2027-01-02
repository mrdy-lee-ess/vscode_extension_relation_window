import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createWriteStream, readdirSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createGzip, gunzipSync, gzipSync } from 'node:zlib';
import { AnalysisCache, ANALYSIS_CACHE_VERSION } from '../src/analysis-cache';
import { FileAnalysis, FlowStatement, ReferenceRecord } from '../src/model';

const file = (uri: string, text: string): FileAnalysis => ({ uri, text, symbols: [], references: [], includes: [], issues: [],
  programs: [{ id: uri + '#0', locals: [], params: [], body: [] }] });
const entry = (uri = 'file:///main.c', text = 'void main(void){}') => {
  const raw = file(uri, text);
  return { raw, derived: { ...raw, programs: undefined, issues: ['Callback propagation limit: partial result'] }, skip: true, expandMacros: false };
};
async function temporary(run: (directory: string) => Promise<void>) {
  const directory = await mkdtemp(path.join(tmpdir(), 'dynsight-cache-'));
  try { await run(directory); } finally { await rm(directory, { recursive: true, force: true }); }
}

test('disk cache restores raw flow and partial derived notices after reopening', async () => temporary(async directory => {
  const first = await AnalysisCache.open(directory, 'workspace-v1');
  assert.equal(first.state, 'missing');
  assert.equal((await first.save([entry()])).saved, true);
  const second = await AnalysisCache.open(directory, 'workspace-v1');
  assert.equal(second.state, 'ready');
  const restored = await second.restore('file:///main.c', 'void main(void){}', true, false);
  assert.deepEqual(restored?.raw.programs, entry().raw.programs);
  assert.equal(restored?.raw.symbols, restored?.derived.symbols, 'unchanged symbol arrays are shared after hydration');
  assert.equal(restored?.derived.programs, undefined, 'raw flow does not leak into the host snapshot');
  assert.deepEqual(restored?.derived.issues, entry().derived.issues);
  assert.equal(restored?.derived.text, entry().raw.text);
  assert.equal(second.matches(['file:///main.c']), true);
  assert.equal(second.matches([]), false, 'deleting a dependency invalidates the derived generation');
  assert.equal(second.matches(['file:///main.c', 'file:///added.c']), false);
}));

test('cached programs recover direct registrations and arguments without a new analysis', async () => temporary(async directory => {
  const { createAnalyzer } = await import('../src/analyzer');
  const { RelationIndex } = await import('../src/relations');
  const parser = await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm', 'node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const text = 'void target(void){} struct Ops{void (*cb)(void);};static const struct Ops ops={.cb=target};' +
    'void setup(void){send(0,target);ops.cb();}';
  for (const legacy of [true, false]) {
    const raw = parser.analyze('file:///cached.c', text, true, { expandMacros: false, propagateCallbacks: false });
    if (legacy) {
      delete raw.writtenRoles;
      for (const ref of raw.references) delete ref.written;
    }
    const [derived] = parser.basic([raw]);
    const cache = await AnalysisCache.open(directory, 'cached-callbacks');
    assert.ok((await cache.save([{ raw, derived, skip: true, expandMacros: false }])).saved);
    const reopened = await AnalysisCache.open(directory, 'cached-callbacks');
    assert.equal(reopened.matches([raw.uri]), true);
    const restored = await reopened.restore(raw.uri, text, true, false, false);
    assert.ok(restored);
    for (const file of [restored.raw, restored.derived]) {
      const index = new RelationIndex();
      index.update(file);
      const groups = index.relations(index.symbolsNamed('target')[0].id, 'callers', 'all', 'name', true, false, {directOnly: true});
      assert.deepEqual(groups.map(g => [g.name, g.sites.length, g.sites[0].argument?.position ?? g.sites[0].inference?.expression]),
        [['ops', 1, 'ops.cb'], ['setup', 1, 2]]);
    }
  }
}));

test('large repetitive analysis records take less disk space and restore from a new cache instance', async () => temporary(async directory => {
  const cache = await AnalysisCache.open(directory, 'workspace-v1'), record = entry();
  const define = 'PIN_가'.repeat(128);
  record.raw.includes = Array(1024).fill(define);
  record.derived.includes = record.raw.includes;
  assert.equal((await cache.save([record])).saved, true);
  const manifest = JSON.parse(await readFile(path.join(directory, 'manifest.json'), 'utf8'));
  const filename = path.join(directory, manifest.generation, manifest.entries[0].name);
  assert.ok((await stat(filename)).size < 64 * 1024, 'disk size must reflect compression of repeated analysis data');
  const reopened = await AnalysisCache.open(directory, 'workspace-v1');
  const restored = await reopened.restore(record.raw.uri, record.raw.text, true, false);
  assert.deepEqual(restored?.raw, record.raw);
  assert.equal(restored?.derived.includes, restored?.raw.includes);
}));

test('raw facts and related results can together exceed one decoded section limit', async () => temporary(async directory => {
  const cache = await AnalysisCache.open(directory, 'workspace-v1'), record = entry();
  record.raw.includes = Array(33).fill('a'.repeat(1024 * 1024));
  record.derived.issues = Array(32).fill('b'.repeat(1024 * 1024));
  assert.equal((await cache.save([record])).saved, true);
  const reopened = await AnalysisCache.open(directory, 'workspace-v1');
  const restored = await reopened.restore(record.raw.uri, record.raw.text, true, false);
  assert.deepEqual(restored?.raw.includes, record.raw.includes);
  assert.deepEqual(restored?.derived.issues, record.derived.issues);
}));

function tableRecord(conditions: string[]) {
  const record = entry('file:///generated/communication/registers.c'), uri = record.raw.uri;
  record.raw.references = Array.from({ length: 2049 }, (_, i) => ({
    id: uri + '@' + i, name: 'REG_' + i, kind: 'reference', conditions,
    location: { uri, start: i, end: i + 1, line: i, column: 0, endLine: i, endColumn: 1 }
  }));
  record.derived.references = record.raw.references;
  return record;
}

test('one large table spans bounded pages and survives a pinned save with its derived rows in order', async () => temporary(async directory => {
  const record = tableRecord(['x'.repeat(32 * 1024)]), uri = record.raw.uri;
  record.derived.references = record.raw.references.map(ref => ({ ...ref, conditions: ['한글🙂'], access: 'read' }));
  const cache = await AnalysisCache.open(directory, 'large');
  assert.deepEqual(await cache.save([record]), { saved: true });
  const page = cache.pin(directory)!.get(uri)!;
  assert.deepEqual(await cache.save([{ reuse: page }]), { saved: true });
  const reopened = await AnalysisCache.open(directory, 'large');
  assert.ok(reopened.matches([uri]));
  const restored = await reopened.restore(uri, record.raw.text, true, false);
  assert.deepEqual(restored?.raw.references, record.raw.references);
  assert.deepEqual(restored?.derived.references, record.derived.references);
  assert.equal(record.raw.references.length, 2049, 'saving must leave the live analysis intact');
}));

test('a paged table rejects missing, extra or malformed rows even with a recomputed digest', async () => temporary(async directory => {
  const record = tableRecord([]), uri = record.raw.uri;
  const cache = await AnalysisCache.open(directory, 'pages');
  assert.deepEqual(await cache.save([record]), { saved: true });
  const page = cache.pin(directory)!.get(uri)!;
  const lines = gunzipSync(await readFile(page.filename)).toString().trimEnd().split('\n');
  const rows = JSON.parse(lines.at(-1)!);
  const malformed = [null, {}, { id: 'x', name: 'missing location', kind: 'reference' }].map(value => {
    rows[1] = value;
    return [...lines.slice(0, -1), JSON.stringify(rows)];
  });
  for (const altered of [lines.slice(0, -1), [...lines, lines.at(-1)!], ...malformed]) {
    const data = altered.join('\n') + '\n';
    await writeFile(page.filename, gzipSync(data));
    await assert.rejects(AnalysisCache.loadPinned({ ...page,
      entry: { ...page.entry, digest: createHash('sha256').update(data).digest('hex') } }), /Invalid analysis cache record/);
  }
}));

test('paged analysis tables reject incomplete symbol, directive, function and flow records', async () => temporary(async directory => {
  const record = entry(), { raw } = record, uri = raw.uri;
  const location = { uri, start: 0, end: 1, line: 0, column: 0, endLine: 0, endColumn: 1 };
  raw.symbols = Array(1024).fill({ id: 'x', name: 'A', kind: 'macro', location, extent: location,
    definition: true, storage: 'global', pointer: false, conditions: [] });
  raw.preprocessor = Array(1024).fill({ kind: 'undef', location, name: 'A', conditions: [] });
  raw.functions = Array(1024).fill({ id: 'main', location, body: location });
  raw.programs = Array(1024).fill(raw.programs![0]);
  raw.initializers = Array(1024).fill({ id: 'x', location, value: { kind: 'unknown', location } });
  raw.statementConditions = Array(1024).fill({ start: 0, conditions: [] });
  const cache = await AnalysisCache.open(directory, 'flow-pages');
  assert.ok((await cache.save([record])).saved);
  const page = cache.pin(directory)!.get(uri)!;
  assert.deepEqual((await AnalysisCache.loadPinned(page)).raw, raw);
  const lines = gunzipSync(await readFile(page.filename)).toString().trimEnd().split('\n');
  assert.equal(lines.length, 8);
  for (let i = 2; i < lines.length; ++i) {
    const rows = JSON.parse(lines[i]);
    if (i === 2) delete rows[0].extent;
    else rows[0] = {};
    const data = lines.map((line, n) => n === i ? JSON.stringify(rows) : line).join('\n') + '\n';
    await writeFile(page.filename, gzipSync(data));
    await assert.rejects(AnalysisCache.loadPinned({ ...page,
      entry: { ...page.entry, digest: createHash('sha256').update(data).digest('hex') } }), /Invalid analysis cache record/);
  }
}));

test('the cumulative decoded limit still applies across all pages and before the next row', async () => temporary(async directory => {
  const record = tableRecord(['x'.repeat(64 * 1024)]);
  Object.defineProperty(record.raw.references, 2048, { get: () => { throw new Error('read past the decoded limit'); } });
  const cache = await AnalysisCache.open(directory, 'aggregate');
  assert.deepEqual(await cache.save([record]), { saved: false, reason: 'Error: Analysis cache size limit', limitReached: true });
}));

test('an existing versioned JSON cache remains readable and is compressed when saved again', async () => temporary(async directory => {
  const record = entry();
  const hash = (text: string) => createHash('sha256').update(text).digest('hex');
  const generation = 'generation-00000000-0000-0000-0000-000000000001';
  const name = hash(record.raw.uri) + '.json';
  const data = JSON.stringify({ ...record, derived: { issues: record.derived.issues }, removed: [] });
  await mkdir(path.join(directory, generation));
  await writeFile(path.join(directory, generation, name), data);
  await writeFile(path.join(directory, 'manifest.json'), JSON.stringify({ schema: 2, analysisVersion: ANALYSIS_CACHE_VERSION,
    key: 'workspace-v1', generation, callbackPolicy: 'manual-stop', entries: [{ uri: record.raw.uri, name,
      digest: hash(data), source: hash(record.raw.text), skip: true, expandMacros: false }] }));

  const legacy = await AnalysisCache.open(directory, 'workspace-v1');
  assert.equal(legacy.state, 'ready');
  const restored = await legacy.restore(record.raw.uri, record.raw.text, true, false);
  assert.deepEqual(restored?.raw, record.raw);
  assert.deepEqual(restored?.derived.issues, record.derived.issues);
  assert.equal((await legacy.save([restored!], new Set([record.raw.uri]))).saved, true);
  const manifest = JSON.parse(await readFile(path.join(directory, 'manifest.json'), 'utf8'));
  assert.equal(manifest.entries[0].name, hash(record.raw.uri) + '.jsonl.gz');
  const reopened = await AnalysisCache.open(directory, 'workspace-v1');
  assert.deepEqual(await reopened.restore(record.raw.uri, record.raw.text, true, false), restored);
}));

test('a compressed cache entry still obeys the decoded record size limit', async () => temporary(async directory => {
  const cache = await AnalysisCache.open(directory, 'workspace-v1'), record = entry();
  assert.equal((await cache.save([record])).saved, true);
  const manifestPath = path.join(directory, 'manifest.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  const cached = manifest.entries[0];
  assert.ok(cached.name.endsWith('.jsonl.gz'));
  const digest = createHash('sha256');
  function* expandedRecord() {
    const data = JSON.stringify(record.raw);
    digest.update(data);
    yield data;
    const padding = ' '.repeat(1024 * 1024);
    for (let n = 0; n < 64; n++) { digest.update(padding); yield padding; }
    const derived = '\n' + JSON.stringify({ skip: record.skip, expandMacros: record.expandMacros, derived: { issues: record.derived.issues } }) + '\n';
    digest.update(derived);
    yield derived;
  }
  await pipeline(expandedRecord(), createGzip({ level: 1 }), createWriteStream(path.join(directory, manifest.generation, cached.name)));
  cached.digest = digest.digest('hex');
  await writeFile(manifestPath, JSON.stringify(manifest));
  const reopened = await AnalysisCache.open(directory, 'workspace-v1');
  assert.equal(reopened.state, 'ready');
  assert.equal(await reopened.restore(record.raw.uri, record.raw.text, true, false), undefined);
  assert.equal(reopened.state, 'invalid');
}));

test('old deadline caches retain parsed sources but recompute relationships under manual stop', async () => temporary(async directory => {
  const cache = await AnalysisCache.open(directory, 'workspace-v1');
  await cache.save([entry()]);
  const filename = path.join(directory, 'manifest.json');
  const manifest = JSON.parse(await readFile(filename, 'utf8'));
  delete manifest.callbackPolicy;
  await writeFile(filename, JSON.stringify(manifest));
  const reopened = await AnalysisCache.open(directory, 'workspace-v1');
  assert.equal(reopened.state, 'ready');
  assert.ok(await reopened.restore('file:///main.c', entry().raw.text, true, false));
  assert.equal(reopened.matches(['file:///main.c']), false);
}));

for (const issue of ['Callback analysis cancelled; targets may be incomplete.', 'Callback analysis budget: 10 seconds; targets may be incomplete',
  'Callback analysis memory budget reached', 'Callback analysis cancelled after a work limit'])
test(`transient results retain raw input but are never validated as a finished cache: ${issue}`, async () => temporary(async directory => {
  const cache = await AnalysisCache.open(directory, 'workspace-v1');
  const record = entry(); record.derived = { ...record.derived, issues: [issue] };
  await cache.save([record]);
  const reopened = await AnalysisCache.open(directory, 'workspace-v1');
  assert.ok(await reopened.restore('file:///main.c', record.raw.text, true, false));
  assert.equal(reopened.matches(['file:///main.c']), false);
}));

test('content, file options and workspace configuration invalidate cached input', async () => temporary(async directory => {
  const cache = await AnalysisCache.open(directory, 'workspace-v1');
  await cache.save([entry()]);
  assert.equal(await cache.restore('file:///main.c', 'void changed(void){}', true, false), undefined);
  assert.equal(await cache.restore('file:///main.c', 'void main(void){}', false, false), undefined);
  assert.equal(await cache.restore('file:///main.c', 'void main(void){}', true, true), undefined);
  const different = await AnalysisCache.open(directory, 'workspace-v2');
  assert.equal(different.state, 'incompatible');
  assert.equal(different.reason, 'workspace-settings');
  assert.equal(await different.restore('file:///main.c', 'void main(void){}', true, false), undefined);
  assert.equal((await different.save([entry()])).saved, true, 'manual rebuild can replace incompatible data');
  assert.equal((await AnalysisCache.open(directory, 'workspace-v2')).state, 'ready');
}));

test('analysis compatibility changes are distinct from damage and manual rebuild adopts the new version', async () => temporary(async directory => {
  const old = await AnalysisCache.open(directory, 'same-settings');
  await old.save([entry()]);
  const next = await AnalysisCache.open(directory, 'same-settings', ANALYSIS_CACHE_VERSION + 1);
  assert.equal(next.state, 'incompatible');
  assert.equal(next.reason, 'analysis-version');
  assert.equal(next.savedVersion, ANALYSIS_CACHE_VERSION);
  assert.equal(await next.restore('file:///main.c', 'void main(void){}', true, false), undefined);
  assert.equal((await next.save([entry()])).saved, true);
  assert.equal(next.reason, undefined);
  assert.equal((await AnalysisCache.open(directory, 'same-settings', ANALYSIS_CACHE_VERSION + 1)).state, 'ready');
  assert.equal((await AnalysisCache.open(directory, 'same-settings')).reason, 'analysis-version', 'downgrades also need compatible analysis');
}));

test('legacy unversioned generations require migration while malformed version metadata is damaged', async () => temporary(async directory => {
  const cache = await AnalysisCache.open(directory, 'settings'); await cache.save([entry()]);
  const filename = path.join(directory, 'manifest.json');
  const manifest = JSON.parse(await readFile(filename, 'utf8'));
  const { analysisVersion, ...legacy } = manifest;
  await writeFile(filename, JSON.stringify({ ...legacy, schema: 1 }));
  const old = await AnalysisCache.open(directory, 'settings');
  assert.equal(old.state, 'incompatible'); assert.equal(old.reason, 'legacy-format');
  await rm(path.join(directory, 'manifest.backup.json'));
  await writeFile(filename, JSON.stringify({ ...manifest, analysisVersion: 'broken' }));
  assert.equal((await AnalysisCache.open(directory, 'settings')).state, 'invalid');
  await writeFile(filename, JSON.stringify({ ...manifest, key: 'different', entries: [{}] }));
  assert.equal((await AnalysisCache.open(directory, 'settings')).state, 'invalid', 'corruption is not hidden by a settings mismatch');
}));

test('truncated records are cache misses and corrupt manifests require rebuilding', async () => temporary(async directory => {
  const cache = await AnalysisCache.open(directory, 'workspace-v1');
  await cache.save([entry()]);
  const manifest = JSON.parse(await readFile(path.join(directory, 'manifest.json'), 'utf8'));
  await writeFile(path.join(directory, manifest.generation, manifest.entries[0].name), '{');
  const reopened = await AnalysisCache.open(directory, 'workspace-v1');
  assert.equal(await reopened.restore('file:///main.c', 'void main(void){}', true, false), undefined);
  assert.equal(reopened.state, 'invalid', 'record corruption is distinct from an ordinary changed-file cache miss');
  await writeFile(path.join(directory, 'manifest.json'), '{');
  await writeFile(path.join(directory, 'manifest.backup.json'), '{');
  assert.equal((await AnalysisCache.open(directory, 'workspace-v1')).state, 'invalid');
}));

test('failed generation leaves the last complete manifest usable', async () => temporary(async directory => {
  const cache = await AnalysisCache.open(directory, 'workspace-v1');
  await cache.save([entry()]);
  function* interrupted() { yield entry('file:///new.c', 'void new(void){}'); throw new Error('interrupted'); }
  assert.equal((await cache.save(interrupted())).saved, false);
  const reopened = await AnalysisCache.open(directory, 'workspace-v1');
  assert.ok(await reopened.restore('file:///main.c', 'void main(void){}', true, false));
  assert.equal(await reopened.restore('file:///new.c', 'void new(void){}', true, false), undefined);
}));

test('cache stops serializing oversized record rows and keeps the previous generation', async () => temporary(async directory => {
  const cache = await AnalysisCache.open(directory, 'workspace-v1');
  assert.equal((await cache.save([entry()])).saved, true);
  const large = entry('file:///large.c');
  const reference: ReferenceRecord = { id: 'ref', name: 'x'.repeat(256 * 1024), kind: 'reference',
    location: { uri: large.raw.uri, start: 0, end: 1, line: 0, column: 0, endLine: 0, endColumn: 1 }, conditions: [] };
  const rows = Array<ReferenceRecord>(768).fill(reference);
  Object.defineProperty(rows, 767, { get: () => { throw new Error('serialized beyond the byte limit'); } });
  large.raw.references = rows;
  large.derived.references = rows;
  const result = await cache.save([large]);
  assert.deepEqual(result, { saved: false, reason: 'Error: Analysis cache size limit', limitReached: true });
  const reopened = await AnalysisCache.open(directory, 'workspace-v1');
  assert.deepEqual((await reopened.restore('file:///main.c', entry().raw.text, true, false))?.derived.issues, entry().derived.issues);
  assert.equal(await reopened.restore(large.raw.uri, large.raw.text, true, false), undefined);
  assert.equal((await readdir(directory)).filter(name => name.startsWith('generation-')).length, 1);
}));

test('an oversized file leaves the other records restorable in a partial generation', async () => temporary(async directory => {
  const first = entry('file:///first.c'), last = entry('file:///last.c'), large = entry('file:///large.c');
  large.raw.includes = Array(65).fill('a'.repeat(1024 * 1024));
  large.derived.includes = large.raw.includes;
  const cache = await AnalysisCache.open(directory, 'workspace-v1');
  const result = await cache.save([first, large, last]);
  assert.deepEqual(result, { saved: true, skipped: 1, limitReached: true });

  const reopened = await AnalysisCache.open(directory, 'workspace-v1');
  assert.equal(reopened.state, 'ready');
  assert.equal(reopened.matches([first.raw.uri, last.raw.uri]), false, 'a subset cannot validate a graph computed using an omitted file');
  for (const record of [first, last]) assert.ok(await reopened.restore(record.raw.uri, record.raw.text, true, false));
  assert.equal(await reopened.restore(large.raw.uri, large.raw.text, true, false), undefined);
  const manifest = JSON.parse(await readFile(path.join(directory, 'manifest.json'), 'utf8'));
  assert.equal((await readdir(path.join(directory, manifest.generation))).length, 2);
}));

test('a generation spanning 12,144 long source paths preserves all entries and restores the last file', async () => temporary(async directory => {
  const prefix = 'file:///project/' + 'generated/platform/'.repeat(8);
  const uris = Array.from({ length: 12_144 }, (_, i) => prefix + i + '.h');
  const cache = await AnalysisCache.open(directory, 'full-workspace');
  function* records() { for (const uri of uris) yield entry(uri); }
  assert.deepEqual(await cache.save(records()), { saved: true });
  assert.ok((await stat(path.join(directory, 'manifest.json'))).size > 4 * 1024 * 1024);
  const reopened = await AnalysisCache.open(directory, 'full-workspace');
  assert.equal(reopened.matches(uris), true);
  assert.deepEqual(reopened.publishedOrder, uris);
  const last = entry(uris.at(-1)!);
  assert.ok(await reopened.restore(last.raw.uri, last.raw.text, true, false));
}));

test('an overlong URI is skipped without displacing the following record', async () => temporary(async directory => {
  const large = entry('file:///' + 'a'.repeat(4 * 1024 * 1024) + '.c'), small = entry();
  const cache = await AnalysisCache.open(directory, 'workspace-v1');
  assert.deepEqual(await cache.save([large, small]), { saved: true, skipped: 1, limitReached: true });
  const reopened = await AnalysisCache.open(directory, 'workspace-v1');
  assert.ok(await reopened.restore(small.raw.uri, small.raw.text, true, false));
  assert.equal(reopened.matches([small.raw.uri]), false);
}));

test('cache enforces the record size limit inside one function body', async () => temporary(async directory => {
  const cache = await AnalysisCache.open(directory, 'workspace-v1'), record = entry();
  const location = { uri: record.raw.uri, start: 0, end: 1, line: 0, column: 0, endLine: 0, endColumn: 1 };
  const statement: FlowStatement = { kind: 'expression', value: { kind: 'name', name: 'x'.repeat(64 * 1024), location } };
  const body = Array<FlowStatement>(1200).fill(statement);
  Object.defineProperty(body, body.length - 1, { get: () => { throw new Error('serialized past the nested byte limit'); } });
  record.raw.programs![0].body = body;
  assert.deepEqual(await cache.save([record]), { saved: false, reason: 'Error: Analysis cache size limit', limitReached: true });
}));

test('oversized derived references preserve shared expansion previews and distinct provenance', async () => temporary(async directory => {
  const record = entry('file:///long-project-folder/large-unity.c');
  const location = { uri: record.raw.uri, start: 0, end: 1, line: 0, column: 0, endLine: 0, endColumn: 1 };
  const preview = 'long expansion '.padEnd(4000, 'x');
  const expansion = { text: preview, chain: [{name:'EXPAND',location:{...location,uri:'file:///foreign.h'}}] };
  const other = { ...expansion, chain: [{name:'OTHER',location}] };
  const reference: ReferenceRecord = {id:'r', name:'fn', kind:'call', location, conditions:[], expansion};
  record.derived.references = Array<ReferenceRecord>(17000).fill(reference);
  record.derived.references[2] = {...reference, expansion:other};
  const unique = Array.from({length:4097},(_,n)=>({...reference,expansion:{text:String(n),chain:[]}}));
  record.derived.references.push(...unique,unique.at(-1)!,reference);
  const cache = await AnalysisCache.open(directory, 'workspace-v1');
  assert.deepEqual(await cache.save([record]), {saved:true});
  const reopened = await AnalysisCache.open(directory, 'workspace-v1');
  const restored = await reopened.restore(record.raw.uri,record.raw.text,true,false);
  assert.ok(restored);
  assert.equal(restored.derived.references.length,record.derived.references.length);
  assert.deepEqual(restored.derived.references[0].expansion,expansion);
  assert.deepEqual(restored.derived.references[2].expansion,other);
  assert.deepEqual(restored.derived.references.at(-2)?.expansion,unique.at(-1)!.expansion);
  assert.equal(restored.derived.references[0].expansion,restored.derived.references.at(-1)?.expansion);
  const pinned = reopened.pin(directory)!.get(record.raw.uri)!;
  assert.ok(AnalysisCache.pinnedMentions(pinned,[Buffer.from('file:///foreign.h')]));
  assert.ok(AnalysisCache.pinnedMentions(pinned,[Buffer.from('long expansion')]));
}));

test('forward, cyclic and invalid cached expansion row references are rejected', async () => temporary(async directory => {
  const record=entry(), cache=await AnalysisCache.open(directory,'workspace-v1');
  assert.equal((await cache.save([record])).saved,true);
  const filename=path.join(directory,'manifest.json'), manifest=JSON.parse(await readFile(filename,'utf8'));
  const saved=manifest.entries[0], compressed=path.join(directory,manifest.generation,saved.name);
  for (const ids of [[0], [1,0], [9], [-1], [0.5]]) {
    const payload=JSON.stringify(record.raw)+'\n'+JSON.stringify({derived:{references:ids.map(expansion=>({expansion}))},
      skip:true,expandMacros:false,sharedExpansions:true})+'\n';
    await pipeline([payload],createGzip(),createWriteStream(compressed));
    saved.digest=createHash('sha256').update(payload).digest('hex');
    await writeFile(filename,JSON.stringify(manifest));
    const reopened=await AnalysisCache.open(directory,'workspace-v1');
    assert.equal(await reopened.restore(record.raw.uri,record.raw.text,true,false),undefined);
    assert.equal(reopened.state,'invalid');
  }
}));

test('chunked records preserve Unicode, reference order and removed fields', async () => temporary(async directory => {
  const cache = await AnalysisCache.open(directory, 'workspace-v1'), record = entry('file:///chunked.c', '/*한글🙂*/\r\n');
  record.raw.references = Array.from({ length: 640 }, (_, n): ReferenceRecord => ({
    id: 'ref-' + n, name: '심볼🙂'.repeat(45), kind: 'reference',
    location: { uri: record.raw.uri, start: n, end: n + 1, line: 0, column: n, endLine: 0, endColumn: n + 1 },
    conditions: ['#if OPTION']
  }));
  const location = record.raw.references[0].location;
  record.raw.programs![0].body = record.raw.references.map(ref => ({
    kind: 'expression', value: { kind: 'name', location, name: ref.name }
  }));
  record.raw.systemIncludes = ['stdlib.h'];
  record.derived.references = record.raw.references.map(ref => ({ ...ref, access: 'write' }));
  record.derived.systemIncludes = undefined;
  assert.equal((await cache.save([record])).saved, true);
  const reopened = await AnalysisCache.open(directory, 'workspace-v1');
  const restored = await reopened.restore(record.raw.uri, record.raw.text, true, false);
  assert.deepEqual(restored?.raw, record.raw);
  assert.deepEqual(restored?.derived.references, record.derived.references);
  assert.equal(restored?.derived.systemIncludes, undefined);
}));

test('each source has a separate record and completed generations remain bounded', async () => temporary(async directory => {
  const cache = await AnalysisCache.open(directory, 'workspace-v1');
  for (let revision = 0; revision < 4; revision++) {
    assert.equal((await cache.save([entry('file:///a.c', `void a${revision}(void){}`), entry('file:///b.c')])).saved, true);
  }
  const manifest = JSON.parse(await readFile(path.join(directory, 'manifest.json'), 'utf8'));
  assert.equal(manifest.entries.length, 2);
  assert.ok((await readdir(directory)).filter(name => name.startsWith('generation-')).length <= 2);
  assert.equal(new Set(manifest.entries.map((record: { name: string }) => record.name)).size, 2);
}));

test('proven unchanged records are reused without serialization while affected derived data is rewritten', async () => temporary(async directory => {
  const cache = await AnalysisCache.open(directory, 'workspace-v1');
  const a = entry('file:///a.c'), b = entry('file:///b.c');
  await cache.save([a, b]);
  const before = JSON.parse(await readFile(path.join(directory, 'manifest.json'), 'utf8'));
  const unchanged = { ...a, derived: new Proxy(a.derived, { ownKeys() { throw new Error('unchanged snapshot serialized'); } }) };
  const changed = { ...b, derived: { ...b.derived, issues: ['Changed dependent callback result'] } };
  assert.equal((await cache.save([unchanged, changed], new Set([a.raw.uri]))).saved, true);
  const after = JSON.parse(await readFile(path.join(directory, 'manifest.json'), 'utf8'));
  assert.equal(before.entries[0].digest, after.entries[0].digest);
  assert.notEqual(before.entries[1].digest, after.entries[1].digest);
  assert.notEqual((await stat(path.join(directory, before.generation, before.entries[0].name))).ino,
    (await stat(path.join(directory, after.generation, after.entries[0].name))).ino, 'independent files isolate damage between generations');
}));

test('cleanup never removes another window staging a generation', async () => temporary(async directory => {
  const cache = await AnalysisCache.open(directory, 'workspace-v1');
  await cache.save([entry()]);
  const staging = path.join(directory, 'generation-00000000-0000-0000-0000-000000000001');
  await mkdir(staging); await writeFile(path.join(staging, 'pending.json'), '{}');
  assert.equal((await cache.save([entry()])).saved, true);
  assert.equal(await readFile(path.join(staging, 'pending.json'), 'utf8'), '{}');
}));

test('a cache-save checkpoint can suspend a large record between write chunks', async () => temporary(async directory => {
  const cache = await AnalysisCache.open(directory, 'workspace-v1');
  const prior = entry();
  assert.equal((await cache.save([prior])).saved, true);
  const record = entry('file:///new.c');
  const row: FlowStatement = { kind: 'expression', value: {
    kind: 'number', value: '0', location: { uri: record.raw.uri, start: 0, end: 1, line: 0, column: 0, endLine: 0, endColumn: 1 }
  } };
  let firstChunkStarted = false;
  Object.defineProperty(row.value, 'value', { get: () => { firstChunkStarted = true; return '0'.repeat(70_000); } });
  const body = record.raw.programs![0].body;
  body.push(row, row);
  Object.defineProperty(body, 1, { get: () => { throw new Error('serialization continued without checking whether the panel was hidden'); } });
  const result = await cache.save([record], new Set(), () => {
    if (firstChunkStarted) throw new Error('suspended at the next write chunk');
  });
  assert.deepEqual(result, { saved: false, reason: 'Error: suspended at the next write chunk' });
  assert.ok(await cache.restore(prior.raw.uri, prior.raw.text, true, false));
}));

test('a cancellation immediately before publication preserves both previous manifests', async () => temporary(async directory => {
  const cache = await AnalysisCache.open(directory, 'workspace-v1');
  assert.equal((await cache.save([entry()])).saved, true);
  const published = await readdir(directory);
  const manifests = published.filter(name => name.endsWith('.json'));
  const previous = await Promise.all(manifests.map(name => readFile(path.join(directory, name))));
  const result = await cache.save([entry('file:///new.c')], new Set(), undefined, () => {
    assert.ok(readdirSync(directory).some(name => name.endsWith('.tmp.backup')));
    throw new Error('cancelled before publication');
  });
  assert.deepEqual(result, { saved: false, reason: 'Error: cancelled before publication' });
  assert.deepEqual(await Promise.all(manifests.map(name => readFile(path.join(directory, name)))), previous);
  assert.deepEqual(await readdir(directory), published);
}));

test('reused records recover from corruption, truncation or removal and survive loss of the primary manifest', async () => temporary(async directory => {
  const cache = await AnalysisCache.open(directory, 'settings'), record = entry();
  const manifest = path.join(directory, 'manifest.json');
  await cache.save([record]);
  for (const damage of ['truncate', 'corrupt', 'remove']) {
    const before = JSON.parse(await readFile(manifest, 'utf8'));
    const filename = path.join(directory, before.generation, before.entries[0].name);
    if (damage === 'truncate') await writeFile(filename, 'truncated');
    else if (damage === 'corrupt') {
      const data = await readFile(filename);
      data[0] ^= 1;
      await writeFile(filename, data);
    } else await rm(filename);
    assert.equal((await cache.save([record], new Set([record.raw.uri]))).saved, true);
    const next = await AnalysisCache.open(directory, 'settings');
    assert.ok(await next.restore(record.raw.uri, record.raw.text, true, false));
  }
  await rm(manifest);
  const recovered = await AnalysisCache.open(directory, 'settings');
  assert.ok(await recovered.restore(record.raw.uri, record.raw.text, true, false));
}));

test('a slow reader survives retirement and settings changes keep only two published generations', async () => temporary(async directory => {
  const writer = await AnalysisCache.open(directory, 'settings'), record = entry();
  await writer.save([record]);
  const reader = await AnalysisCache.open(directory, 'settings');
  await writer.save([record]);
  await writer.save([record]);
  assert.ok(await reader.restore(record.raw.uri, record.raw.text, true, false));
  for (let i = 0; i < 5; i++) {
    const changed = await AnalysisCache.open(directory, 'settings-' + i);
    assert.equal((await changed.save([record])).saved, true);
  }
  assert.equal((await readdir(directory)).filter(name => name.startsWith('generation-')).length, 2);
}));

test('overlapping publishers retain the actual predecessor and an independently readable record', async () => temporary(async directory => {
  const first = await AnalysisCache.open(directory, 'settings'), second = await AnalysisCache.open(directory, 'settings');
  const record = entry();
  const results = await Promise.all([first.save([record]), second.save([record])]);
  assert.ok(results.every(result => result.saved));
  const current = JSON.parse(await readFile(path.join(directory, 'manifest.json'), 'utf8'));
  assert.ok(current.previous);
  await writeFile(path.join(directory, current.generation, current.entries[0].name), 'broken');
  const restored = await AnalysisCache.open(directory, 'settings');
  assert.ok(await restored.restore(record.raw.uri, record.raw.text, true, false));
  assert.equal(restored.matches([record.raw.uri]), false, 'repair requires republication');
}));

test('valid JSON with a missing entry table recovers from the backup but still enforces the workspace key', async () => temporary(async directory => {
  const cache = await AnalysisCache.open(directory, 'settings'), record = entry();
  await cache.save([record]);
  await writeFile(path.join(directory, 'manifest.json'), '{}');
  const recovered = await AnalysisCache.open(directory, 'settings');
  assert.ok(await recovered.restore(record.raw.uri, record.raw.text, true, false));
  assert.equal((await AnalysisCache.open(directory, 'different')).state, 'incompatible');
}));

test('a retired reader treats a different derived record as a miss and never mixes snapshots', async () => temporary(async directory => {
  const writer = await AnalysisCache.open(directory, 'settings'), original = entry();
  await writer.save([original]);
  const slow = await AnalysisCache.open(directory, 'settings');
  const changed = { ...original, derived: { ...original.derived, issues: ['different relationships'] } };
  await writer.save([changed]);
  await writer.save([changed]);
  assert.equal(await slow.restore(original.raw.uri, original.raw.text, true, false), undefined);
  assert.equal(slow.state, 'ready');
  assert.equal(slow.matches([original.raw.uri]), false);
}));

test('file-local URIs share storage on disk and restore identifiers without changing literals', async () => temporary(async directory => {
  const uri = 'file:///' + 'folder/'.repeat(280) + 'main.c';
  const record = entry(uri, 'void call(void){}');
  record.raw.references = Array.from({length:9000}, (_, n) => ({
    id:uri+'@'+n, ownerId:uri+'#1', functionId:uri+'#1', name:'call', kind:'call',
    location:{uri,start:n,end:n+1,line:1,endLine:1,column:n,endColumn:n+1}, conditions:[]
  }));
  record.derived.references = [...record.raw.references];
  record.derived.issues = ['\0@0', '\0#1', '\0', uri + 'x', 'foreign.h', 'file:///other.h'];
  const cache = await AnalysisCache.open(directory, 'long-path');
  assert.deepEqual(await cache.save([record]), {saved:true});
  const reopened = await AnalysisCache.open(directory, 'long-path');
  assert.ok(reopened.matches([uri]));
  const restored = await reopened.restore(uri,record.raw.text,true,false);
  assert.deepEqual(restored?.raw.references, record.raw.references);
  assert.deepEqual(restored?.derived.references, record.derived.references);
  assert.deepEqual(restored?.derived.issues, record.derived.issues);
}));

test('a header with only macro symbols fits after sharing the local URI across declarations', async () => temporary(async directory => {
  const uri = 'file:///' + 'vendor/'.repeat(320) + 'registers.h';
  const record = entry(uri, '#define FLAG 1\n');
  const location = { uri, start: 8, end: 12, line: 0, column: 8, endLine: 0, endColumn: 12 };
  // Three copies of the path per declaration alone exceed a 64 MiB section.
  record.raw.symbols = Array.from({ length: 10_000 }, (_, i) => ({
    id: uri + '#' + i, name: 'FLAG_' + i, kind: 'macro', location, extent: location, definition: true,
    storage: 'global', conditions: ['\0u', 'BOARD'], pointer: false
  }));
  record.derived.symbols = record.raw.symbols;
  const cache = await AnalysisCache.open(directory, 'headers');
  assert.deepEqual(await cache.save([record]), { saved: true });
  const reopened = await AnalysisCache.open(directory, 'headers');
  assert.ok(reopened.matches([uri]));
  const page = reopened.pin(directory)!.get(uri)!;
  assert.ok(!gunzipSync(await readFile(page.filename), { maxOutputLength: 8 * 1024 * 1024 }).includes(uri));
  const restored = await reopened.restore(uri, record.raw.text, true, false);
  assert.deepEqual(restored?.raw.symbols, record.raw.symbols);
  assert.equal(restored?.derived.symbols, restored?.raw.symbols);
}));

test('a pinned snapshot outlives competing publications and reuses only verified bytes', async () => temporary(async directory => {
  const uri = 'file:///held.c', first = await AnalysisCache.open(directory, 'pin');
  const scratch = await mkdtemp(path.join(directory, 'worker-'));
  assert.equal((await first.save([entry(uri, 'old')])).saved, true);
  const pinned = first.pin(scratch)!;
  const other = await AnalysisCache.open(directory, 'pin');
  for (const text of ['new', 'newer']) assert.equal((await other.save([entry(uri, text)])).saved, true);
  const page = pinned.get(uri)!;
  assert.equal((await AnalysisCache.loadPinned(page)).raw.text, 'old');
  assert.equal((await other.save([{ reuse: page }])).saved, true);
  assert.equal((await other.restore(uri, 'old', true, false))?.raw.text, 'old');
  await writeFile(page.filename, 'bad');
  await assert.rejects(AnalysisCache.loadPinned(page));
  assert.equal((await other.save([{ reuse: page }])).saved, false);
  assert.equal((await other.restore(uri, 'old', true, false))?.raw.text, 'old');
}));

for (const issue of ['Callback function work limit reached', 'Macro analysis work limit reached'])
test(`fixed limits restore the warning without replacing the working set: ${issue}`, async () => temporary(async directory => {
  const cache = await AnalysisCache.open(directory, 'retry');
  const record = entry(); record.derived.issues = [issue];
  assert.equal((await cache.save([record])).saved, true);
  assert.equal(cache.pin(directory), undefined);
  const reopened = await AnalysisCache.open(directory, 'retry');
  assert.equal(reopened.matches([record.raw.uri]), true);
  assert.deepEqual((await reopened.restore(record.raw.uri, record.raw.text, true, false))?.derived.issues, [issue]);
  assert.equal(reopened.pin(directory), undefined);
  assert.equal(await reopened.restore(record.raw.uri, 'void changed(void){}', true, false), undefined);
}));

test('repeated cache rows reuse encoded field names and preserve escaped values', async () => temporary(async directory => {
  const uri = 'file:///' + '문서/'.repeat(32) + 'a"b.c';
  const record = entry(uri, '/*\\n 가🙂\uD800*/');
  record.raw.references = Array.from({ length: 250 }, (_, i) => ({
    id: uri + '@' + i, name: 'quoted"\\\0\n\t🙂', kind: 'call',
    location: { uri, start: i, end: i + 1, line: 3, column: i, endColumn: i + 1, endLine: 3 },
    conditions: ['\0u', '\0\0u', 'prefix' + uri, uri + '\n', '\\u0000', '\uD800']
  }));
  record.derived.references = record.raw.references;
  const cache = await AnalysisCache.open(directory, 'shared-keys');
  let encoded = 0;
  const stringify = JSON.stringify;
  JSON.stringify = ((value: unknown, ...rest: []) => {
    if (value === 'endColumn') encoded++;
    return stringify(value, ...rest);
  }) as typeof JSON.stringify;
  try { assert.deepEqual(await cache.save([record]), { saved: true }); }
  finally { JSON.stringify = stringify; }
  const restored = await (await AnalysisCache.open(directory, 'shared-keys')).restore(uri, record.raw.text, true, false);
  assert.deepEqual(restored?.raw.references, record.raw.references);
  assert.ok(encoded <= 2, 're-encoded the same field name ' + encoded + ' times');
}));

test('a nested cancellation checkpoint runs before accessing the next property of a row', async () => temporary(async directory => {
  const record = entry(), cache = await AnalysisCache.open(directory, 'cancel-row');
  let started = false;
  const location = { uri: record.raw.uri, start: 0, end: 1, line: 0, endLine: 0, column: 0, endColumn: 1 };
  const row: FlowStatement = { kind: 'expression', value: { kind: 'name', name: '', location } };
  Object.defineProperty(row.value, 'name', { get: () => { started = true; return '한'.repeat(23000); } });
  Object.defineProperty(row.value, 'location', { get: () => { throw new Error('read a property past the checkpoint'); } });
  record.raw.programs![0].body = [row];
  const saved = await cache.save([record], new Set(), () => { if (started) throw new Error('stopped'); });
  assert.deepEqual(saved, { saved: false, reason: 'Error: stopped' });
}));

test('legacy plain records stay resident until a compressed generation is published', async () => temporary(async directory => {
  const cache = await AnalysisCache.open(directory, 'plain');
  const input = entry();
  await cache.save([input]);
  const filename = path.join(directory, 'manifest.json');
  const manifest = JSON.parse(await readFile(filename, 'utf8'));
  const page = manifest.entries[0];
  page.name = page.name.replace(/\.jsonl\.gz$/, '.json');
  const contents = JSON.stringify(input);
  page.digest = createHash('sha256').update(contents).digest('hex');
  await writeFile(path.join(directory, manifest.generation, page.name), contents);
  await writeFile(filename, JSON.stringify(manifest));
  await writeFile(path.join(directory, 'manifest.backup.json'), JSON.stringify(manifest));
  const reopened = await AnalysisCache.open(directory, 'plain');
  assert.ok(await reopened.restore(input.raw.uri, input.raw.text, true, false));
  assert.equal(reopened.pin(directory), undefined);
}));

test('a damaged UTF-8 sequence cannot silently change a cached identifier', async () => temporary(async directory => {
  const cache = await AnalysisCache.open(directory, 'encoding'), record = entry();
  assert.equal((await cache.save([record])).saved, true);
  const manifestPath = path.join(directory, 'manifest.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8')), cached = manifest.entries[0];
  record.raw.programs![0].id = 'invalid-identifier';
  const metadata = { derived: { issues: [] }, skip: true, expandMacros: false };
  const data = Buffer.from(JSON.stringify(record.raw) + '\n' + JSON.stringify(metadata) + '\n');
  data[data.indexOf('invalid-identifier')] = 0xff;
  cached.digest = createHash('sha256').update(data).digest('hex');
  await pipeline([data], createGzip(), createWriteStream(path.join(directory, manifest.generation, cached.name)));
  await writeFile(manifestPath, JSON.stringify(manifest));
  const reopened = await AnalysisCache.open(directory, 'encoding');
  assert.equal(await reopened.restore(record.raw.uri, record.raw.text, true, false), undefined);
  assert.equal(reopened.state, 'invalid');
}));

test('a small final gzip member does not truncate a large cache record', async () => temporary(async directory => {
  const cache = await AnalysisCache.open(directory, 'multi-member'), record = entry();
  assert.equal((await cache.save([record])).saved, true);
  const manifestPath = path.join(directory, 'manifest.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8')), cached = manifest.entries[0];
  const filename = path.join(directory, manifest.generation, cached.name);
  const metadata = { derived: { issues: ['한글'] }, skip: true, expandMacros: false };
  const raw = JSON.stringify(record.raw), tail = '\n' + JSON.stringify(metadata) + '\n';
  // Split a Korean code point at both a gzip member and an output buffer boundary.
  const split = 2 * 1024 * 1024;
  const padding = split - Buffer.byteLength(raw) - Buffer.from(tail).indexOf('한글') - 1;
  const data = Buffer.from(raw + ' '.repeat(padding) + tail);
  await writeFile(filename, Buffer.concat([gzipSync(data.subarray(0, split)), gzipSync(data.subarray(split))]));
  cached.digest = createHash('sha256').update(data).digest('hex');
  await writeFile(manifestPath, JSON.stringify(manifest));
  const reopened = await AnalysisCache.open(directory, 'multi-member');
  assert.deepEqual((await reopened.restore(record.raw.uri, record.raw.text, true, false))?.derived.issues, ['한글']);
}));

test('pin checks the size of every record before making a private copy', async () => temporary(async directory => {
  const cache = await AnalysisCache.open(directory, 'size'), first = entry();
  assert.equal((await cache.save([first, entry('file:///next.c')])).saved, true);
  const manifest = JSON.parse(await readFile(path.join(directory, 'manifest.json'), 'utf8'));
  await truncate(path.join(directory, manifest.generation, manifest.entries[1].name), 64 * 1024 ** 2 + 1);
  assert.ok(await cache.restore(first.raw.uri, first.raw.text, true, false));
  assert.equal(cache.pin(directory), undefined);
}));

test('reloading private flow pages restores shared macro conditions and spans without merging different branches', async () => temporary(async directory => {
  const { createAnalyzer } = await import('../src/analyzer');
  const parser = await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm', 'node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const raw = parser.analyze('file:///registers.h', '#if BOARD\n#define A 1\n#define B 2\n#else\n#define C 3\n#endif\n');
  const cache = await AnalysisCache.open(directory, 'share');
  assert.equal((await cache.save([{ raw, derived: raw, skip: true, expandMacros: false }])).saved, true);
  const page = cache.pin(directory)!.get(raw.uri)!;
  const restored = (await AnalysisCache.loadPinned(page)).raw;
  assert.deepEqual(restored, JSON.parse(JSON.stringify(raw)));
  const [a, b, c] = restored.preprocessor!.filter(e => e.kind === 'define');
  assert.equal(a.branches, b.branches);
  assert.equal(a.branches, a.macro.branches);
  assert.notEqual(a.branches, c.branches);
  assert.notEqual(a.conditions, c.conditions);
  const symbol = restored.symbols.find(s => s.name === 'A')!;
  assert.equal(a.conditions, symbol.conditions);
  assert.equal(a.macro.location, symbol.location);
  assert.equal(a.location, symbol.extent);
}));

test('a restored header keeps the same macro event count as a fresh parse without private pages', async () => temporary(async directory => {
  const { createAnalyzer } = await import('../src/analyzer');
  const parser = await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm', 'node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const header = parser.analyze('file:///large.h', '#if BOARD\n' +
    Array.from({ length: 512 }, (_, i) => '#define VALUE_' + i + ' ' + i + '\n').join('') + '#endif\n');
  const source = parser.analyze('file:///main.c', '#include "large.h"\n'.repeat(80) + 'int run(void){return 1;}');
  const cache = await AnalysisCache.open(directory, 'headers');
  assert.equal((await cache.save([{ raw: header, derived: header, skip: true, expandMacros: true }])).saved, true);
  const restored = await cache.restore(header.uri, header.text, true, true);
  const fresh = parser.expand([source, header])[0];
  assert.ok(!fresh.issues.includes('Macro include/event limit reached'));
  assert.deepEqual(parser.expand([source, restored!.raw])[0].issues, fresh.issues);
}));

test('old work-limit caches reuse parsed sources and refresh relations once', async () => temporary(async directory => {
  const first = await AnalysisCache.open(directory,'ordered');
  const record = entry();
  record.derived.issues = ['Callback function work limit reached'];
  assert.ok((await first.save([record])).saved);
  const filename = path.join(directory,'manifest.json');
  const prior = JSON.parse(await readFile(filename,'utf8'));
  delete prior.callbackPass;
  await writeFile(filename, JSON.stringify(prior));
  await writeFile(path.join(directory,'manifest.backup.json'), JSON.stringify(prior));
  const upgrade = await AnalysisCache.open(directory,'ordered');
  assert.equal(upgrade.state,'ready');
  assert.equal(upgrade.canValidateRelations,false);
  assert.deepEqual(upgrade.publishedOrder,[record.raw.uri]);
  const restored = await upgrade.restore(record.raw.uri,record.raw.text,true,false);
  assert.deepEqual(restored?.raw.programs,record.raw.programs);
  const callbackFallback = {sites:2,withTargets:1,added:1};
  assert.ok((await upgrade.save([{...record,derived:{...record.derived,callbackFallback}}])).saved);
  const next = await AnalysisCache.open(directory,'ordered');
  assert.ok(next.canValidateRelations);
  assert.deepEqual((await next.restore(record.raw.uri,record.raw.text,true,false))?.derived.callbackFallback,callbackFallback);
}));

for(const pass of [2,3,5]) test('callback pass '+pass+' keeps source facts but refreshes relations once',async()=>temporary(async directory=>{
  const cache=await AnalysisCache.open(directory,'levels'), record=entry();
  const compact=entry('file:///compact.c');
  compact.raw.analysisPolicy={expandMacros:false,propagateCallbacks:false};
  compact.raw.registrationPrograms=compact.raw.programs;
  delete compact.raw.programs;
  const records=[record,compact], uris=records.map(r=>r.raw.uri);
  assert.ok((await cache.save(records)).saved);
  const pathName=path.join(directory,'manifest.json');
  const previous=JSON.parse(await readFile(pathName,'utf8'));
  previous.callbackPass=pass;
  await writeFile(pathName,JSON.stringify(previous));
  await writeFile(path.join(directory,'manifest.backup.json'),JSON.stringify(previous));
  const upgrade=await AnalysisCache.open(directory,'levels');
  assert.ok(!upgrade.workLimited);
  assert.ok(!upgrade.matches(uris));
  assert.deepEqual((await upgrade.restore(record.raw.uri,record.raw.text,true,false))?.raw,record.raw);
  assert.deepEqual((await upgrade.restore(compact.raw.uri,compact.raw.text,true,false,false))?.raw.registrationPrograms,
    compact.raw.registrationPrograms);
  assert.ok((await upgrade.save(records)).saved);
  assert.ok((await AnalysisCache.open(directory,'levels')).matches(uris));
}));

test('old compact programs without slot positions or pointer updates need fresh syntax',async()=>temporary(async directory=>{
  const cache=await AnalysisCache.open(directory,'compact'), record=entry();
  record.raw.analysisPolicy={expandMacros:false, propagateCallbacks:false};
  record.raw.registrationPrograms=record.raw.programs;
  delete record.raw.programs;
  const range=entry('file:///range.c','static CB list[]={[1 /* index */ ... 4]=target};');
  const loop=entry('file:///loop.c','void init(void){while(0)set_cb(a);}');
  const at={uri:loop.raw.uri,start:22,end:23,line:0,column:22,endLine:0,endColumn:23};
  loop.raw.programs![0].body=[{kind:'loop',condition:{kind:'number',value:'0',location:at},body:[]}];
  assert.ok((await cache.save([record,range,loop])).saved);
  const filename=path.join(directory,'manifest.json');
  const previous=JSON.parse(await readFile(filename,'utf8'));
  previous.callbackPass=1;
  await writeFile(filename,JSON.stringify(previous));
  await writeFile(path.join(directory,'manifest.backup.json'),JSON.stringify(previous));
  const upgrade=await AnalysisCache.open(directory,'compact');
  assert.equal(await upgrade.restore(record.raw.uri,record.raw.text,true,false,false),undefined);
  assert.equal(await upgrade.restore(range.raw.uri,range.raw.text,true,false),undefined);
  assert.equal(await upgrade.restore(loop.raw.uri,loop.raw.text,true,false),undefined);
  assert.equal(upgrade.state,'ready');
}));

test('pass 3 reparses only compact flows that can omit a member increment',async()=>temporary(async directory=>{
  const {createAnalyzer} = await import('../src/analyzer');
  const parser = await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm','node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const cache=await AnalysisCache.open(directory,'updates');
  const records=['compact','unsupported','generic','full'].map(kind=>{
    const statement=kind==='unsupported'?'(i+0)->ops++;':kind==='generic'?
      '_Generic(x+1,int: i->ops++,default: i->ops);':'++i->ops;';
    const raw=parser.analyze('file:///updates-'+kind+'.c',
      'struct Init{int *ops;};void advance(struct Init *i,int x){'+statement+'}',true,{expandMacros:false,propagateCallbacks:kind==='full'});
    return {raw,derived:parser.basic([raw])[0],skip:true,expandMacros:false};
  });
  const previous=structuredClone(records);
  for(const {raw} of previous) if(raw.registrationPrograms) raw.registrationPrograms[0].body=[];
  assert.ok((await cache.save(previous)).saved);
  const filename=path.join(directory,'manifest.json');
  const prior=JSON.parse(await readFile(filename,'utf8'));
  prior.callbackPass=3;
  for(const name of ['manifest.json','manifest.backup.json'])
    await writeFile(path.join(directory,name),JSON.stringify(prior));
  const old=await AnalysisCache.open(directory,'updates');
  const restore=(cache:AnalysisCache,raw:FileAnalysis)=>cache.restore(raw.uri,raw.text,true,false,raw.analysisPolicy?.propagateCallbacks);
  assert.ok(await restore(old,records.at(-1)!.raw));
  for (const {raw} of records.slice(0,-1)) assert.equal(await restore(old,raw),undefined,raw.uri);
  assert.ok((await old.save(records)).saved);
  const current=await AnalysisCache.open(directory,'updates');
  for (const {raw} of records.slice(0,-1)) assert.equal((await restore(current,raw))?.raw.registrationPrograms?.[0].body.length,1);
}));

test('pass 4 refreshes relation results and reparses previously opaque table writes',async()=>temporary(async directory=>{
  const {createAnalyzer}=await import('../src/analyzer');
  const parser=await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm','node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const cache=await AnalysisCache.open(directory,'replacements');
  const records=['p->cb=0;', 'p[0]=(struct Ops){.cb=0};', '*(p+0)=*q;'].map((write,n)=>{
    const raw=parser.analyze('file:///store'+n+'.c','struct Ops{void (*cb)(void);};void set(struct Ops *p,struct Ops *q){'+write+'}',
      true,{expandMacros:false,propagateCallbacks:n===2});
    return {raw,derived:parser.basic([raw])[0],skip:true,expandMacros:false};
  });
  assert.ok((await cache.save(records)).saved);
  const old=JSON.parse(await readFile(path.join(directory,'manifest.json'),'utf8'));
  old.callbackPass=4;
  for (const name of ['manifest.json','manifest.backup.json']) await writeFile(path.join(directory,name),JSON.stringify(old));
  const upgrade=await AnalysisCache.open(directory,'replacements');
  assert.equal(upgrade.canValidateRelations,false);
  for(const [n,{raw}] of records.entries())
    assert.equal(!!await upgrade.restore(raw.uri,raw.text,true,false,n===2),n===0,raw.uri);
}));
