import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs, { existsSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createAnalyzer } from '../src/analyzer';
import { RelationIndex } from '../src/relations';
import { encodeNavigation, isNavigationPacket, recordsFromPacket } from '../src/navigation-pages';
import { SearchStore } from '../src/search-store';
import { runNavigation } from '../src/navigation-query';

const options = { skip: !SearchStore.supported };

test('symbol search prioritizes case-exact C identifiers before other case variants', options, async t => {
  const store = SearchStore.temporary(), paged = new RelationIndex('paged', store), memory = new RelationIndex();
  t.after(() => { paged.dispose(); memory.dispose(); store.cleanup(); });
  const parser = await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm', 'node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const file = parser.analyze('file:///case.c', 'int LIMIT; int Limit; int limits; int limit;');
  for (const index of [paged, memory]) {
    index.update(file);
    assert.equal(runNavigation(index, { kind: 'symbols', text: ' limit ', limit: 1 })[0]?.name, 'limit');
    assert.equal(runNavigation(index, { kind: 'symbols', text: 'Limit', limit: 1 })[0]?.name, 'Limit');
  }
});

test('symbol search uses the same Unicode case folding in SQLite and in memory', options, async t => {
  const store = SearchStore.temporary(), paged = new RelationIndex('paged', store), memory = new RelationIndex();
  t.after(() => { paged.dispose(); memory.dispose(); store.cleanup(); });
  const parser = await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm', 'node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const file = parser.analyze('file:///unicode.c', 'int État; void Φ_Init(void){} int Kelvin; int 상태;');
  paged.update(file); memory.update(file);
  for (const [text, name] of [['état', 'État'], ['φ_init', 'Φ_Init'], ['kel', 'Kelvin'], ['상태', '상태']]) {
    const query = { kind: 'symbols', text, limit: 30 } as const;
    assert.deepEqual(runNavigation(memory, query).map(symbol => symbol.name), [name]);
    assert.deepEqual(runNavigation(paged, query).map(symbol => symbol.name), [name]);
  }
});

test('paged symbol search ranks exact, prefix, and partial names across files', options, async t => {
  const store = SearchStore.temporary(), index = new RelationIndex('paged', store);
  t.after(() => { index.dispose(); store.cleanup(); });
  const parser = await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm', 'node_modules/tree-sitter-c/tree-sitter-c.wasm');
  index.update(parser.analyze('file:///first.c', 'int before_count; int counter; void count(void){}'));
  index.update(parser.analyze('file:///second.c', '#define COUNT 5\nstatic int count; void example(void){int later_count;}'));
  const results = runNavigation(index, { kind: 'symbols', text: ' COUNT ', limit: 5 });
  assert.deepEqual(results?.map(({ name }) => name).slice(0, 3), ['count', 'count', 'counter']);
  assert.deepEqual(new Set(results.map(({ name }) => name)), new Set(['count', 'counter', 'before_count', 'later_count']));
  assert.equal(new Set(results.filter(({ name }) => name === 'count').map(({ location }) => location.uri)).size, 2);
  assert.equal(runNavigation(index, { kind: 'symbols', text: 'count', limit: 2 }).length, 2);
  assert.deepEqual(runNavigation(index, { kind: 'symbols', text: ' ', limit: 5 }), []);
});

test('shared page packets carry descriptors and retained snapshots survive replacement and writer exit', options, async t => {
  const reader = SearchStore.temporary(), writer = new SearchStore(reader.filename);
  const source = new RelationIndex('paged', reader), build = new RelationIndex('paged', reader);
  t.after(() => { source.dispose(); build.dispose(); writer.close(); reader.cleanup(); });
  const parser = await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm', 'node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const uri = 'file:///large.c';
  const parse = (name: string) => parser.analyze(uri, `void ${name}(void){} void run(void){` + `${name}();`.repeat(300) + '}');
  const oldFile = parse('old_target'), newFile = parse('new_target');
  const packet = structuredClone(encodeNavigation(oldFile, writer));
  assert.ok(isNavigationPacket(packet));
  const blocks = packet.navigation.pages.references!;
  assert.ok(blocks.length > 1);
  assert.ok(blocks.every(block => !('data' in block)), 'compressed page bytes must stay outside IPC');
  const pageFile = reader.pageFile(packet.navigation.search!.paged!);
  assert.ok(existsSync(pageFile), 'the engine must publish one immutable page file');
  assert.deepEqual(recordsFromPacket(packet, 'references', reader), oldFile.references, 'basic patch can inspect a pending revision');
  source.update(packet); build.update(structuredClone(packet));
  assert.equal(statSync(pageFile).nlink, 3, 'both same-volume views hardlink the original without copying its bytes');
  const snapshot = source.files.get(uri)!;
  const edited = structuredClone(encodeNavigation(newFile, writer));
  writer.close();
  source.update(edited);
  assert.equal(source.findFunctions('new_target', 1)[0]?.name, 'new_target');
  const end = oldFile.text.lastIndexOf('old_target();');
  assert.equal(build.resolveAt(uri, end)[0]?.name, 'old_target');
  build.clear();
  assert.equal(existsSync(pageFile), false, 'last active view retires the revision pathname');
  assert.equal(reader.statement('SELECT count(*) AS n FROM revisions').get()!.n, 1);
  assert.deepEqual(snapshot.references, oldFile.references);
  assert.deepEqual(source.files.get(uri)!.references, newFile.references);
});

test('large source text stays off the wire and each accepted snapshot keeps its own source', options, async t => {
  const store = SearchStore.temporary(), index = new RelationIndex('paged', store);
  t.after(() => { index.dispose(); store.cleanup(); });
  const parser = await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm', 'node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const uri = 'file:///versioned.c', another = 'file:///another.c';
  const source = (name: string) => '/*' + '한글🙂 '.repeat(2000) + '*/\r\nvoid ' + name + '(void){}\r\n';
  const publish = (key: string, name: string) => {
    const file = parser.analyze(key, source(name));
    const packet = structuredClone(encodeNavigation(file, store));
    assert.ok(isNavigationPacket(packet));
    assert.equal(packet.text.length, 0, 'the source must not be serialized in the navigation packet');
    index.update(packet);
    const accepted = index.files.get(key)!;
    assert.equal(typeof Object.getOwnPropertyDescriptor(accepted, 'text')?.get, 'function');
    assert.equal(index.findFunctions(name, 1)[0]?.name, name);
    return accepted;
  };
  const previous = publish(uri, 'original');
  const secondFile = publish(another, 'other_source');
  const current = publish(uri, 'edited');
  assert.equal(index.findFunctions('original', 1).length, 0);
  assert.equal(current.text, source('edited'));
  assert.equal(secondFile.text, source('other_source'));
  index.remove(uri);
  assert.equal(previous.text, source('original'));
});

test('portable relation revisions publish the existing source without reading the block', options, async t => {
  const store = SearchStore.temporary('portable'), host = new RelationIndex('paged', store);
  const writer = new SearchStore(store.filename), reader = new SearchStore(store.filename, undefined, true);
  const view = host.navigationView!;
  const observed = new RelationIndex('paged', reader, view.id);
  t.after(() => { reader.close(); writer.close(); host.dispose(); store.cleanup(); });
  const parser = await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm', 'node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const uri = 'file:///portable-source.c';
  const text = '/*' + 'source padding '.repeat(512) + '*/\r\nint target(void){return 0;}\r\n';
  const packet = encodeNavigation(parser.analyze(uri, text), writer);
  assert.ok(isNavigationPacket(packet));
  const original = writer.pageFile(packet.navigation.search!.paged!);
  host.update(packet);
  const reads = t.mock.method(fs, 'readSync');
  host.updateRelations(host.files.get(uri)!, { issues: ['Updated relations'] });
  assert.equal(reads.mock.callCount(), 0, 'relation publication should keep the source block without copying bytes');
  assert.equal(existsSync(original), false, 'the shared pathname of the original relation revision was retired');
  assert.deepEqual(host.files.get(uri)!.issues, ['Updated relations']);
  observed.observeNavigation(host.navigationView!.version);
  assert.equal(observed.findFunctions('target', 1)[0]?.name, 'target');
  assert.equal(observed.files.get(uri)!.text, text, 'the query reader can still read the reused source block');
});

test('source text paging preserves full references for a large navigation table', options, async t => {
  const store = SearchStore.temporary(), index = new RelationIndex('paged', store);
  t.after(() => { index.dispose(); store.cleanup(); });
  const parser = await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm', 'node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const text = 'static void target(void){} void run(void){' + 'target();'.repeat(600) + '}';
  const file = parser.analyze('file:///paged-source.c', text);
  const packet = structuredClone(encodeNavigation(file, store));
  assert.equal(packet.text.length, 0, 'disk-backed source must also work with multiple relation pages');
  index.update(packet);
  const target = index.findFunctions('target', 1)[0];
  assert.equal(index.relations(target.id, 'callers')[0].sites.length, 600);
  assert.equal(index.files.get(file.uri)?.text, text);
});

test('a published file survives a writer restart and cross-volume adoption; session disposal reclaims interrupted files', options, async t => {
  const store = SearchStore.temporary(), index = new RelationIndex('paged', store);
  const directory = path.dirname(store.filename);
  t.after(() => { index.dispose(); store.cleanup(); assert.equal(existsSync(directory), false); });
  const parser = await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm', 'node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const file = parser.analyze('file:///restart.c', 'void target(void){} void run(void){' + 'target();'.repeat(300) + '}');
  const packet = encodeNavigation(file, store);
  assert.ok(isNavigationPacket(packet));
  const published = store.pageFile(packet.navigation.search!.paged!);
  const orphan = store.pageFile('interrupted-test-writer');
  writeFileSync(orphan, 'partial file without a committed revision');
  new SearchStore(store.filename).close();
  const links = t.mock.method(fs, 'linkSync', () => { throw Object.assign(new Error('cross-device link'), { code: 'EXDEV' }); });
  index.update(packet);
  assert.equal(links.mock.callCount(), 1);
  assert.equal(statSync(published).nlink, 1);
  const snapshot = index.files.get(file.uri)!;
  index.remove(file.uri);
  assert.equal(existsSync(published), false);
  assert.deepEqual(snapshot.references, file.references);
});

test('failed page publication rolls back lookup rows and page bytes, and a discarded retry can be reclaimed', options, async t => {
  const store = SearchStore.temporary();
  t.after(() => store.cleanup());
  const parser = await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm', 'node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const file = parser.analyze('file:///retry.c', 'void target(void){} void run(void){' + 'target();'.repeat(300) + '}');
  const counts = () => ['revisions', 'rows'].map(table => store.db.prepare('SELECT count(*) AS n FROM ' + table).get()!.n);
  const pages = () => readdirSync(path.dirname(store.filename)).filter(name => name.includes('.pages-'));
  store.db.exec("CREATE TEMP TRIGGER fail_page BEFORE UPDATE OF paged ON revisions BEGIN SELECT RAISE(ABORT,'injected failure'); END");
  assert.throws(() => encodeNavigation(file, store), /injected failure/);
  assert.deepEqual(counts(), [0, 0]);
  assert.deepEqual(pages(), []);
  store.db.exec('DROP TRIGGER fail_page');
  const retry = encodeNavigation(file, store);
  assert.ok(isNavigationPacket(retry));
  assert.equal(pages().length, 1);
  store.drop(retry.navigation.search!.id);
  assert.deepEqual(counts(), [0, 0]);
  assert.deepEqual(pages(), []);
});

test('host queries worker-written search keys and only exposes accepted revisions', options, async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dynsight-shared-test-')), db = path.join(dir, 'search.sqlite');
  const writer = new SearchStore(db);
  const reader = new SearchStore(db);
  const index = new RelationIndex('paged', reader), legacy = new RelationIndex();
  t.after(() => { index.dispose(); reader.close(); writer.close(); rmSync(dir, { recursive: true, force: true }); });
  const parser = await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm', 'node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const parse = (name: string, text: string) => parser.analyze('file:///' + name, text);
  const target = parse('target.c', 'void target(void){} void other(void){}');
  const source = parse('caller.c', 'void target(void);void run(void){' + 'target();'.repeat(150) + '}');
  const add = (file: typeof source) => {
    const packet = encodeNavigation(file, writer);
    assert.ok('navigation' in packet && !('keys' in (packet.navigation as object)), 'search keys must stay in the shared store');
    index.update(structuredClone(packet));
    legacy.update(file);
  };
  add(target); add(source);
  const root = index.findFunctions('target', 10)[0];
  assert.deepEqual(root, legacy.findFunctions('target', 10)[0]);
  assert.equal(index.symbolCount, legacy.symbolCount);
  assert.ok(index.symbolCount > 0);
  assert.deepEqual(index.symbolsNamed('target'), legacy.symbolsNamed('target'));
  assert.deepEqual(index.relations(root.id, 'callers'), legacy.relations(root.id, 'callers'));
  const edit = parse('caller.c', 'void other(void);void edited(void){other();}');
  const pending = structuredClone(encodeNavigation(edit, writer));
  assert.deepEqual(index.findFunctions('edited', 10), []);
  assert.equal(index.findFunctions('run', 1).length, 1);
  index.update(pending); legacy.update(edit);
  index.update(structuredClone(pending));
  assert.deepEqual(index.findFunctions('edited', 10), legacy.findFunctions('edited', 10));
  assert.deepEqual(index.relations(root.id, 'callers'), legacy.relations(root.id, 'callers'));
  assert.deepEqual(index.findFunctions('run', 1), []);
  index.remove(target.uri);
  assert.equal(index.symbol(root.id), undefined);
});

test('substring search and exact symbol lookup start with their disk key index', options, async t => {
  const store = new SearchStore(':memory:'), index = new RelationIndex('paged', store);
  t.after(() => { index.dispose(); store.close(); });
  const parser = await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm', 'node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const file = parser.analyze('file:///f.c', 'void target(void){}');
  index.update(file);
  const statements = t.mock.method(store, 'statement');
  index.findFunctions('arge', 50);
  index.symbol(file.symbols[0].id);
  const selects = statements.mock.calls.map(c => c.arguments[0]).filter(sql => sql.startsWith('SELECT r.rev'));
  assert.equal(selects.length, 2);
  for (const [n, sql] of selects.entries()) {
    const args = Array.from(sql.matchAll(/\?/g), () => 1);
    const plan = store.db.prepare('EXPLAIN QUERY PLAN ' + sql).all(...args).map(row => row.detail);
    assert.match(String(plan[0]), n === 0 ? /INDEX functions/ : /INDEX ids/, String(plan));
  }
});

test('a failed disk replacement keeps the previous searchable revision', options, async t => {
  const store = new SearchStore(':memory:'), index = new RelationIndex('paged', store);
  t.after(() => { index.dispose(); store.close(); });
  const parser = await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm', 'node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const original = parser.analyze('file:///edit.c', 'void old_name(void){}');
  index.update(original);
  const previous = index.files.get(original.uri);
  const next = encodeNavigation(parser.analyze(original.uri, 'void new_name(void){}'), store);
  store.db.exec("CREATE TEMP TRIGGER fail_update BEFORE INSERT ON active BEGIN SELECT RAISE(ABORT, 'injected failure'); END");
  assert.throws(() => index.update(next), /injected failure/);
  assert.equal(index.files.get(original.uri) === previous, true);
  assert.equal(index.findFunctions('old_name', 1)[0]?.name, 'old_name');
  assert.deepEqual(index.findFunctions('new_name', 1), []);
});

test('source and build views keep independent versions in one disk store', options, async t => {
  const store = new SearchStore(':memory:');
  const source = new RelationIndex('paged', store), build = new RelationIndex('paged', store);
  t.after(() => { source.dispose(); build.dispose(); store.close(); });
  const parser = await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm', 'node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const uri = 'file:///shared.c';
  const initial = encodeNavigation(parser.analyze(uri, 'void initial(void){}'), store);
  source.update(initial); build.update(initial);
  source.update(encodeNavigation(parser.analyze(uri, 'void updated(void){}'), store));
  assert.deepEqual(source.findFunctions('', 10).map(s => s.name), ['updated']);
  assert.deepEqual(build.findFunctions('', 10).map(s => s.name), ['initial']);
  build.clear();
  assert.deepEqual(source.findFunctions('', 10).map(s => s.name), ['updated']);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM revisions').get()?.n, 1);
});

test('disk rows share a numeric file identity for ordinary source offsets', options, async t => {
  const parser = await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm', 'node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const store = new SearchStore(':memory:'), index = new RelationIndex('paged', store);
  t.after(() => { index.dispose(); store.close(); });
  const file = parser.analyze('file:///' + 'directory/'.repeat(24) + 'many.c', 'void target(void){} void run(void){target();}');
  index.update(file);
  const rows = store.db.prepare("SELECT DISTINCT typeof(sid) AS t FROM rows WHERE sid IS NOT NULL").all();
  assert.deepEqual(rows.map(row => row.t), ['integer']);
  assert.equal(index.symbol(file.symbols[0].id)?.name, 'target');
  assert.equal(index.relations(file.symbols[1].id, 'callees')[0]?.name, 'target');
});

test('iterating one shared symbol only loads that row', options, async t => {
  const store = new SearchStore(':memory:'), index = new RelationIndex('paged', store);
  t.after(() => { index.dispose(); store.close(); });
  const parser = await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm', 'node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const file = parser.analyze('file:///many.h', Array.from({ length: 500 }, (_, n) => 'int value_' + n + ';').join('\n'));
  index.update(file);
  const pages = (index as unknown as { pages: { get(id: number): unknown } }).pages;
  const reads = t.mock.method(pages, 'get');
  for (const symbol of index.symbolRecords()) { assert.equal(symbol.name, 'value_0'); break; }
  assert.equal(reads.mock.callCount(), 1);
});

for (const phase of ['adoption', 'publication'] as const) {
  test(`a host-authored relation replacement reclaims its staged revision after failed ${phase}`, options, async t => {
    const store = SearchStore.temporary('portable'), index = new RelationIndex('paged', store);
    t.after(() => { index.dispose(); store.cleanup(); });
    const parser = await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm', 'node_modules/tree-sitter-c/tree-sitter-c.wasm');
    const uri = 'file:///retained-revision.c';
    index.update(parser.analyze(uri, '/*' + 'source padding '.repeat(512) + '*/\nvoid target(void){} void use(void){target();}'));
    const current = index.files.get(uri)!;
    const stats = () => ({
      revisions: store.db.prepare('SELECT count(*) AS n FROM revisions').get()!.n,
      pageCount: readdirSync(path.dirname(store.filename)).filter(name => name.includes('.pages-')).length
    });
    assert.deepEqual(stats(), { revisions: 1, pageCount: 1 });
    const fail = () => { throw new Error('injected failure'); };
    if (phase === 'adoption') {
      t.mock.method(fs, 'linkSync', fail, { times: 1 });
      t.mock.method(fs, 'copyFileSync', fail, { times: 1 });
    } else {
      store.db.exec("CREATE TEMP TRIGGER fail_host_update BEFORE INSERT ON active BEGIN SELECT RAISE(ABORT, 'injected failure'); END");
    }
    assert.throws(() => index.updateRelations(current, { issues: ['replacement'] }), /injected failure/);
    assert.equal(index.files.get(uri), current);
    assert.equal(index.findFunctions('target', 1)[0]?.name, 'target');
    assert.deepEqual(stats(), { revisions: 1, pageCount: 1 }, 'a rejected host revision and its page remained allocated');
    if (phase === 'publication') store.db.exec('DROP TRIGGER fail_host_update');
    index.updateRelations(current, { issues: ['replacement'] });
    assert.deepEqual(index.files.get(uri)!.issues, ['replacement']);
    assert.equal(index.files.get(uri)!.text, current.text);
    assert.deepEqual(stats(), { revisions: 1, pageCount: 1 });
  });
}

test('a popular cross-file call graph does not scan all same-name declarations per call site', options, async t => {
  const store = SearchStore.temporary('portable'), index = new RelationIndex('paged', store);
  t.after(() => { index.dispose(); store.cleanup(); });
  const parser = await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm', 'node_modules/tree-sitter-c/tree-sitter-c.wasm');
  index.update(parser.analyze('file:///shared-target.c', 'void shared_target(void){}'));
  for (let n = 0; n < 16; n++) {
    index.update(parser.analyze(`file:///shared-caller-${n}.c`,
      'void shared_target(void); static void use_target(void){' + 'shared_target();'.repeat(10) + '}'));
  }
  const [target] = index.findFunctions('shared_target', 1);
  const statements = t.mock.method(store, 'statement');
  const graph = index.graph(target.id, 'callers', 1)!;
  assert.equal(graph.root.children.length, 16);
  assert.equal(graph.root.children.flatMap(node => node.sites).length, 160);
  const scans = statements.mock.calls.filter(call =>
    String(call.arguments[0]).includes('WHERE a.view=? AND r.field=0 AND r.name=?')).length;
  assert.equal(scans, 1, 'reused global definitions must not scan every cross-file declaration for each call');
});
