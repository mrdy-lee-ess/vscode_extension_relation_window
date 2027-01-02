import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import fs, { existsSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createAnalyzer } from '../src/analyzer';
import { applyCallbackHints } from '../src/copilot-relations';
import { RelationIndex } from '../src/relations';
import { encodeNavigation, isNavigationPacket, recordsFromPacket } from '../src/navigation-pages';
import { SearchStore } from '../src/search-store';
import { runNavigation } from '../src/navigation-query';

const options = { skip: !SearchStore.supported };

test('paged member graphs read a shared tag once while preserving file scope and header updates', options, async t => {
  const store = SearchStore.temporary('portable'), index = new RelationIndex('paged', store);
  t.after(() => { index.dispose(); store.cleanup(); });
  const parser = await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm', 'node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const header = 'file:///one.h', declaration = 'struct Frame { int status; };';
  index.update(parser.analyze(header, declaration));
  index.update(parser.analyze('file:///two.h', declaration));
  for (const name of ['one', 'two']) {
    const text = `#include "${name}.h"\nvoid ${name}(struct Frame *Frame) {` + 'Frame->status++;'.repeat(150) + '}';
    index.update(parser.analyze(`file:///${name}.c`, text));
  }
  const [field] = index.resolveAt(header, declaration.indexOf('status'));
  const reads = t.mock.method(index, 'symbolsNamed');
  const children = index.graph(field.id, 'both', 1)!.root.children;
  assert.deepEqual(children.map(node => [node.name, node.sites.length]), [['one', 150]]);
  assert.equal(reads.mock.calls.filter(call => call.arguments[0] === 'Frame').length, 1);

  const moved = 'struct Other { int ignored; }; ' + declaration;
  index.update(parser.analyze(header, moved));
  const [replacement] = index.resolveAt(header, moved.indexOf('status'));
  assert.notEqual(field.id, replacement.id);
  assert.deepEqual(index.relations(replacement.id, 'references').map(group => group.name), ['one']);
  index.remove(header);
  assert.deepEqual(index.relations(replacement.id, 'references'), []);
});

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
  assert.equal(index.findSymbols('COUNT', 1, undefined, true)[0]?.kind, 'macro');
});

test('direct queries on the host and observed pages omit projections and rebind calls against the current definitions', options, async t => {
  const store = SearchStore.temporary('portable'), host = new RelationIndex('paged', store);
  const reader = new SearchStore(store.filename, undefined, true), observed = new RelationIndex('paged', reader, host.navigationView!.id);
  t.after(() => { reader.close(); host.dispose(); store.cleanup(); });
  const parser = await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm', 'node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const uri = 'file:///control.c', other = 'file:///targets.c';
  const targets = 'void first(void){} void second(void){} void (*select_command)(void)=first; void send(void){}';
  const source = 'extern void (*select_command)(void); void control(void){select_command(); send(); attach(first);}';
  for (const file of parser.basic([parser.analyze(uri, source), parser.analyze(other, targets)])) host.update(file);
  const site = host.files.get(uri)!.references.find(r => r.name === 'select_command' && r.kind === 'call')!;
  applyCallbackHints(host, [{ key: 'one', callsite: site.location, expression: site.name, status: 'candidates', cached: false,
    candidates: [{ targetId: host.symbolsNamed('second')[0].id, evidence: [], reason: 'candidate' }] }]);
  const { id, name } = host.symbolsNamed('control')[0];
  const graph = { kind: 'graph', root: { id, name, uri }, mode: 'both', depth: 2, expanded: {},
    filter: 'all', sort: 'source', includeFunctionArguments: true } as const;
  const before = runNavigation(host, graph).graph!.root.children.flatMap(node => node.sites);
  assert.ok(before.some(site => site.callKind === 'registered'));
  assert.ok(before.some(site => site.callKind === 'ai-candidate'));
  assert.ok(before.some(site => site.argument));
  observed.observeNavigation(host.navigationView!.version);
  host.update(parser.analyze(other, targets.replace('=first;', '=second;\n')));
  observed.observeNavigation(host.navigationView!.version);
  const send = host.symbolsNamed('send')[0];
  for (const index of [host, observed]) {
    const children = runNavigation(index, { ...graph, directOnly: true }).graph!.root.children;
    assert.deepEqual(children.find(n => n.name === 'send')?.location, send.location);
    assert.deepEqual(children.find(n => n.name === 'first')?.sites.map(s => [s.kind, s.argument?.callee]), [['reference', 'attach']]);
    assert.ok(!children.some(n => n.name === 'second'));
    assert.ok(!children.some(n => n.sites.some(s => s.callKind === 'registered' || s.callKind === 'ai-candidate')));
    const trace = runNavigation(index, { kind: 'investigate', id, directOnly: true })!;
    assert.ok(!trace.items.some(t => t.kind === 'registration' || t.name === 'second'));
    assert.ok(trace.items.some(t => t.name === 'first' && t.kind === 'argument'));
    assert.ok(trace.items.some(t => t.name === 'first' && t.kind === 'read'), 'retain the source argument as a reference');
    const request = { kind: 'salgu', mode: 'callers', id: send.id, filter: 'all', sort: 'name', directOnly: true } as const;
    assert.deepEqual(runNavigation(index, request).items.map(i => i.name), ['control']);
    assert.ok(runNavigation(index, graph).graph!.root.children.some(n => n.callKind === 'ai-candidate'), 'a direct query must not mutate the published view');
  }
});

test('direct navigation restores source calls on later pages and honors include and undef order', options, async t => {
  const store = SearchStore.temporary('portable'), host = new RelationIndex('paged', store);
  const reader = new SearchStore(store.filename, undefined, true), index = new RelationIndex('paged', reader, host.navigationView!.id);
  t.after(() => { reader.close(); host.dispose(); store.cleanup(); });
  const parser = await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm', 'node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const uri = 'file:///calls.c', header = 'file:///wrapper.h';
  const source = ['void before(void){DISPATCH();}', '#include "wrapper.h"',
    'void filler(void){' + 'tick();'.repeat(300) + '}', 'void during(void){DISPATCH();}', '#undef DISPATCH',
    'void after(void){DISPATCH();}'].join('\n');
  for (const file of parser.derive([parser.analyze(uri, source), parser.analyze(header, '#define DISPATCH() bar()\n'),
    parser.analyze('file:///targets.c', 'void DISPATCH(void){} void bar(void){}')])) host.update(file);
  index.observeNavigation(host.navigationView!.version);
  const { id, name } = index.symbolsNamed('during')[0];
  const graph = { kind: 'graph', root: { id, name, uri }, mode: 'callees', depth: 1, expanded: {},
    filter: 'all', sort: 'source', includeFunctionArguments: false, directOnly: true } as const;
  const callers = { kind: 'salgu', id: index.symbolsNamed('DISPATCH').find(s => s.kind === 'function')!.id,
    mode: 'callers', filter: 'all', sort: 'source', directOnly: true } as const;
  assert.deepEqual(runNavigation(index, callers).items.map(row => row.name), ['after', 'before']);
  assert.deepEqual(runNavigation(index, graph).graph!.root.children.map(node => node.kind), ['macro']);
  host.remove(header);
  index.observeNavigation(host.navigationView!.version);
  assert.deepEqual(runNavigation(index, graph).graph!.root.children.map(node => node.kind), ['function']);
  assert.deepEqual(runNavigation(index, callers).items.map(row => row.name), ['after', 'before', 'during']);
});

test('an omitted undef list keeps both macro and function candidates on portable pages', options, async t => {
  const store = SearchStore.temporary('portable'), host = new RelationIndex('paged', store);
  const reader = new SearchStore(store.filename, undefined, true), observed = new RelationIndex('paged', reader, host.navigationView!.id);
  t.after(() => { reader.close(); host.dispose(); store.cleanup(); });
  const parser = await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm', 'node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const uri = 'file:///calls.c', header = 'file:///wrapper.h';
  const source = 'static void DISPATCH(void){}\n#include "wrapper.h"\nvoid caller(void){DISPATCH();}';
  host.update(parser.analyze(uri, source));
  host.update(parser.analyze(header, '#define DISPATCH() bar()\n' + '#undef OTHER\n'.repeat(256) + '#undef DISPATCH\n'));
  observed.observeNavigation(host.navigationView!.version);
  assert.equal(observed.files.get(header)!.macroUndefs, null);
  assert.equal(observed.files.get(header)!.preprocessor, undefined);
  for (const index of [host, observed]) {
    const query = { kind: 'selection', uri, key: uri, offset: source.lastIndexOf('DISPATCH'), directOnly: true } as const;
    assert.deepEqual(runNavigation(index, query).candidates.map(s => s.kind).sort(), ['function', 'macro']);
    const id = index.symbolsNamed('DISPATCH').find(s => s.kind === 'function')!.id;
    const calls = runNavigation(index, { kind: 'salgu', mode: 'callers', id, filter: 'all', sort: 'source', directOnly: true });
    assert.deepEqual(calls.items.map(item => [item.name, item.candidate]), [['caller', true]]);
  }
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

for (const [prefix, definition] of [['struct ', 'struct Safety { int state; };'], ['union ', 'union Safety { int state; };'],
  ['enum ', 'enum Safety { SAFE };'], ['', 'typedef int Safety;']])
test(`portable selection resolves the ${prefix.trim() || 'typedef'} name before the first member on the second symbol page`, options, async t => {
  const store = SearchStore.temporary('portable'), host = new RelationIndex('paged', store);
  const reader = new SearchStore(store.filename, undefined, true), observed = new RelationIndex('paged', reader, host.navigationView!.id);
  t.after(() => { reader.close(); host.dispose(); store.cleanup(); });
  const parser = await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm', 'node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const uri = 'file:///command.h', visible = parser.analyze('file:///visible.h', definition);
  const padding = Array.from({ length: 127 }, (_, i) => `int generated_variable_for_page_${i};\n`).join('');
  const text = '#include "visible.h"\n' + padding + `struct __attribute__((packed)) Command { ${prefix}Safety control; };`;
  const file = parser.analyze(uri, text);
  assert.equal(file.symbols[128].name, 'control');
  host.update(parser.analyze('file:///unrelated.h', definition));
  host.update(visible);
  host.update(file);
  observed.observeNavigation(host.navigationView!.version);
  for (const index of [host, observed]) {
    const select = (word: string) => runNavigation(index, { kind: 'selection', uri, key: uri, offset: text.indexOf(word) }).candidates.map(s => s.id);
    assert.deepEqual(select('control'), [file.symbols[128].id]);
    assert.deepEqual(select('Safety'), [visible.symbols[0].id]);
  }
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

test('paged navigation applies MAP evidence within its workspace folder only', options, async t => {
  const store = SearchStore.temporary('portable'), index = new RelationIndex('paged', store);
  t.after(() => { index.dispose(); store.cleanup(); });
  const parser = await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm', 'node_modules/tree-sitter-c/tree-sitter-c.wasm');
  for (const folder of ['app2','app']) {
    index.update(parser.analyze(`file:///${folder}/task.c`, 'void run(void){report();}'));
    index.update(parser.analyze(`file:///${folder}/svc.c`, 'void report(void){}'));
  }
  const root = 'file:///app', sources = [root + '/task.c',root + '/svc.c'];
  const links = { root, sources, symbols: [['run',sources[0]],['report',sources[1]]] as [string,string][] };
  const query = (folder: string) => {
    const uri = `file:///${folder}/task.c`;
    const { id, name } = index.symbolsNamed('run').find(s => s.location.uri === uri)!;
    return runNavigation(index, {kind:'graph',root:{id,name,uri},mode:'both',depth:1,expanded:{},
      filter:'all',sort:'source',includeFunctionArguments:false,links:structuredClone(links)}).graph!.root.children;
  };
  assert.deepEqual(query('app').map(row => row.location.uri), [sources[1]]);
  assert.deepEqual(query('app2').map(row => row.definitionCandidates?.length), [2]);
});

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
  assert.equal(graph.root.children.length, 1);
  assert.equal(graph.root.children[0].definitionCandidates?.length, 16);
  assert.equal(graph.root.children.flatMap(node => node.sites).length, 160);
  const scans = statements.mock.calls.filter(call =>
    String(call.arguments[0]).includes('WHERE a.view=? AND r.field=0 AND r.name=?')).length;
  assert.equal(scans, 1, 'reused global definitions must not scan every cross-file declaration for each call');
  assert.equal(index.relations(target.id, 'callers').length, 16);
});

test('SQLite automatic rollback preserves the capacity error and forgets provisional path IDs', options, async t => {
  const store = SearchStore.temporary(), index = new RelationIndex('paged', store);
  t.after(() => { index.dispose(); store.cleanup(); });
  const parser = await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm', 'node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const first = parser.analyze('file:///first.c', 'void first(void){}');
  const other = parser.analyze('file:///other.c', 'void other(void){}');
  const pages = store.db.prepare('PRAGMA page_count').get()!.page_count;
  store.db.exec('PRAGMA max_page_count=' + pages);
  assert.throws(() => store.write({ symbols: [{ ...first.symbols[0], name: 'x'.repeat(40000) }], references: [] }), /full/i);
  store.db.exec('PRAGMA max_page_count=10000');
  index.update(other);
  assert.equal(index.symbol(first.symbols[0].id), undefined);
  index.update(first);
  assert.equal(index.symbol(first.symbols[0].id)?.name, 'first');
  assert.equal(index.symbol(other.symbols[0].id)?.name, 'other');
});

test('a killed SQLite writer preserves committed pages and session cleanup removes staged files', options, t => {
  const store = SearchStore.temporary();
  t.after(store.cleanup);
  const prior = store.write({ symbols: [], references: [] }, stage => stage!(Buffer.from('committed')));
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { writeSync } from 'node:fs';
    import { require as requireTs } from 'tsx/cjs/api';
    const { SearchStore } = requireTs('./src/search-store.ts', import.meta.url);
    const writer = new SearchStore(process.argv[1]);
    writer.write({ symbols: [], references: [] }, stage => {
      stage(Buffer.from('uncommitted'));
      writeSync(1, 'staged');
      process.kill(process.pid, 'SIGKILL');
    });
  `, store.filename], { encoding: 'utf8', timeout: 10000 });
  assert.equal(child.stdout, 'staged', child.stderr);
  assert.ok(child.signal === 'SIGKILL' || (process.platform === 'win32' && child.status !== 0));
  assert.equal(store.db.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok');
  assert.deepEqual(store.db.prepare('SELECT id FROM revisions').all().map(row => row.id), [prior.id]);
  assert.equal(fs.readFileSync(store.pageFile(prior.paged!), 'utf8'), 'committed');
  store.cleanup();
  assert.equal(existsSync(path.dirname(store.filename)), false);
});

for (const disk of [false, true]) test(`header calls bind to the including translation unit and survive edits (disk=${disk})`, { skip: disk && !SearchStore.supported }, async t => {
  const store = disk ? SearchStore.temporary('portable') : undefined;
  const index = new RelationIndex(disk ? 'paged' : undefined, store);
  t.after(() => { index.dispose(); store?.cleanup(); });
  const parser = await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm', 'node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const add = (name: string, source: string) => index.update(parser.analyze('file:///p/' + name, source));
  add('other.c', 'int helper(void){return 99;}');
  add('wrap.h', 'static inline int wrapper(void){return helper();}');
  add('bridge.h', '#include "wrap.h"');
  add('a.c', 'static int helper(void){return 1;}\n#include "bridge.h"');
  add('unrelated.c', 'static int helper(void){return 0;}');
  const wrapper = index.symbolsNamed('wrapper')[0];
  const destinations = () => index.relations(wrapper.id, 'callees').map(g => g.symbol?.location.uri).sort();
  const callers = (filename: string) => index.relations(index.symbolsNamed('helper').find(s =>
    s.definition && s.location.uri.endsWith('/' + filename))!.id, 'callers').map(g => g.name);
  assert.deepEqual(destinations(), ['file:///p/a.c']);
  assert.deepEqual(callers('a.c'), ['wrapper']);
  assert.deepEqual(callers('other.c'), []);
  add('b.c', 'static int helper(void);\n#include "wrap.h"\nstatic int helper(void){return 2;}');
  assert.deepEqual(destinations(), ['file:///p/a.c', 'file:///p/b.c']);
  assert.ok(index.relations(wrapper.id, 'callees').every(g => g.sites.every(s => s.ambiguous)));
  add('b.c', 'int helper(void);\n#include "wrap.h"');
  assert.deepEqual(destinations(), ['file:///p/a.c', 'file:///p/other.c']);
  index.remove('file:///p/b.c');
  add('a.c', 'int helper(void);\n#include "bridge.h"');
  assert.deepEqual(destinations(), ['file:///p/other.c']);
});

test('a directly included C source sees the including test harness private helper', async () => {
  const parser = await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm', 'node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const index = new RelationIndex();
  index.update(parser.analyze('file:///p/test.c', 'static void stub(void){}\n#include "module.c"'));
  index.update(parser.analyze('file:///p/module.c', 'extern void stub(void); void run(void){stub();}'));
  const run = index.symbolsNamed('run')[0];
  const stub = index.symbolsNamed('stub').find(s => s.storage === 'static')!;
  assert.deepEqual(index.relations(stub.id, 'callers').map(g => g.symbol?.id), [run.id]);
  // The same module can also be compiled independently of the test harness.
  index.update(parser.analyze('file:///p/other.c', 'void stub(void){}'));
  const standalone = index.symbolsNamed('stub').find(s => s.location.uri.endsWith('other.c'))!;
  const calls = index.relations(run.id, 'callees');
  assert.deepEqual(new Set(calls.map(g => g.symbol?.id)), new Set([stub.id, standalone.id]));
  assert.ok(calls.every(g => g.sites.every(site => site.ambiguous)));
  assert.deepEqual(index.relations(standalone.id, 'callers').map(g => g.symbol?.id), [run.id]);
});

test('a header static prototype binds the later private implementation, never an unrelated global', options, async t => {
  const store = SearchStore.temporary('portable'), index = new RelationIndex('paged', store);
  t.after(() => { index.dispose(); store.cleanup(); });
  const parser = await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm', 'node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const add = (name: string, source: string) => index.update(parser.analyze('file:///p/' + name, source));
  add('inc/w.h', 'static int helper(void); static inline int wrapper(void){return helper();}');
  add('a.c', '#include <inc/./w.h>\nstatic int helper(void){return 1;}\nint run(void){return wrapper();}');
  add('other.c', 'int helper(void){return 2;}');
  const wrapper = index.symbolsNamed('wrapper')[0];
  assert.deepEqual(index.relations(wrapper.id, 'callers').map(g => g.name), ['run']);
  assert.deepEqual(index.relations(wrapper.id, 'callees').map(g => g.symbol?.location.uri), ['file:///p/a.c']);
  const prototype = index.symbolsNamed('helper').find(s => !s.definition)!;
  assert.deepEqual(index.relations(prototype.id, 'callers').map(g => g.name), ['wrapper']);
  index.remove('file:///p/a.c');
  assert.deepEqual(index.relations(wrapper.id, 'callees').map(g => g.symbol?.id), [prototype.id]);
});

test('declaration queries follow only a unique definition and retain standalone declarations', async () => {
  const parser = await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm', 'node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const index = new RelationIndex();
  const add = (name: string, source: string) => index.update(parser.analyze('file:///p/' + name, source));
  add('a.h', 'int A(void); extern int data;');
  add('a.c', 'int data; int B(void){return data;} int A(void){return B();} int Caller(void){return A();}');
  const prototype = index.symbolsNamed('A').find(s => !s.definition)!;
  const variable = index.symbolsNamed('data').find(s => !s.definition)!;
  assert.deepEqual(index.relations(prototype.id, 'callees').map(g => g.name), ['B']);
  assert.deepEqual(index.relations(prototype.id, 'callers').map(g => g.name), ['Caller']);
  assert.deepEqual(index.relations(variable.id, 'references').map(g => g.name), ['B']);
  add('other.c', 'int A(void){return 0;}');
  assert.deepEqual(index.relations(prototype.id, 'callees'), []);
});

test('graph prioritizes both sets of direct neighbours and shares unused capacity across directions', async () => {
  const parser = await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm', 'node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const index = new RelationIndex();
  const leaves = Array.from({ length: 301 }, (_, i) => 'leaf' + i);
  const calls = (count: number) => leaves.slice(0, count).map(name => name + '();').join('');
  const defs = leaves.map(name => 'void ' + name + '(void){}').join('');
  function graph(source: string, depth: number, mode: 'both' | 'callees' = 'both') {
    index.update(parser.analyze('file:///p/g.c', defs + source));
    return index.graph(index.symbolsNamed('root')[0].id, mode, depth)!;
  }
  const nested = 'void First(void){' + calls(301) + '}void Last(void){}void root(void){First();Last();}void Caller(void){root();}';
  for (const mode of ['both', 'callees'] as const) {
    const g = graph(nested, 2, mode);
    assert.deepEqual(g.root.children.map(n => n.name), ['First', 'Last']);
    if (mode === 'both') assert.deepEqual(g.callers!.map(n => n.name), ['Caller']);
    assert.equal(g.truncated, true);
  }
  for (const count of [150, 151, 299, 300]) {
    const g = graph('void root(void){' + calls(count) + '}', 1);
    assert.equal(g.root.children.length, Math.min(299, count));
    assert.equal(g.truncated, count > 299);
  }
  const wide = 'void root(void){' + calls(200) + '}' + leaves.slice(0, 200).map(name => 'void in_' + name + '(void){root();}').join('');
  assert.deepEqual(graph(wide, 1).omittedDirect, { callers: 51, callees: 50 });
  assert.deepEqual(graph('void root(void){' + calls(301) + '}', 1, 'callees').omittedDirect, { callees: 2 });
});


test('include guards and inherited internal linkage cannot redirect a header call to another translation unit', async () => {
  const parser = await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm', 'node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const index = new RelationIndex();
  const add = (name: string, source: string) => index.update(parser.analyze('file:///p/' + name, source));
  add('private.h', '#ifndef PRIVATE_H\n#define PRIVATE_H\nstatic int helper(void);\nstatic inline int wrapper(void){return helper();}\n#endif');
  add('a.c', '#include "private.h"\nint helper(void){return 1;}');
  add('b.c', 'int helper(void){return 2;} int public_call(void){return helper();}');
  add('c.c', 'int helper(void); int external_call(void){return helper();}');
  const callers = (name: string) => index.relations(index.symbolsNamed('helper').find(s => s.location.uri.endsWith('/' + name) && s.definition)!.id,
    'callers').map(g => g.name);
  const wrapper = index.symbolsNamed('wrapper')[0];
  assert.deepEqual(index.relations(wrapper.id, 'callees').map(g => g.symbol?.location.uri), ['file:///p/a.c']);
  assert.deepEqual(callers('a.c'), ['wrapper']);
  assert.deepEqual(callers('b.c'), ['external_call', 'public_call']);
});

test('a definition in a later include inherits the private prototype of its translation unit', options, async t => {
  const store = SearchStore.temporary('portable'), index = new RelationIndex('paged', store);
  t.after(() => { index.dispose(); store.cleanup(); });
  const parser = await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm', 'node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const add = (name: string, source: string) => index.update(parser.analyze('file:///p/' + name, source));
  add('a.c', 'static int helper(void);\n#include "caller.h"\n#include "impl.h"');
  add('caller.h', 'static int wrapper(void){return helper();}');
  add('impl.h', 'int helper(void){return 1;}');
  add('b.c', 'int helper(void){return 2;}');
  add('c.c', 'int helper(void); int external_call(void){return helper();}');
  const wrapper = index.symbolsNamed('wrapper')[0], external = index.symbolsNamed('external_call')[0];
  const implementation = index.symbolsNamed('helper').find(s => s.location.uri.endsWith('/impl.h'))!;
  assert.deepEqual(index.relations(wrapper.id, 'callees').map(g => g.symbol?.id), [implementation.id]);
  assert.deepEqual(index.relations(implementation.id, 'callers').map(g => g.symbol?.id), [wrapper.id]);
  assert.deepEqual(index.relations(external.id, 'callees').map(g => g.symbol?.location.uri), ['file:///p/b.c']);

  add('b.c', '#include "impl.h"\n#include "caller.h"');
  const calls = index.relations(wrapper.id, 'callees');
  assert.deepEqual(calls.map(g => g.symbol?.id), [implementation.id]);
  assert.deepEqual(calls[0].sites.map(site => site.candidates), [[implementation.id]]);
  assert.deepEqual(index.relations(external.id, 'callees').map(g => g.symbol?.id), [implementation.id]);
});

test('a later private definition is invisible to an earlier header without a private declaration', async () => {
  const parser = await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm', 'node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const index = new RelationIndex();
  index.update(parser.analyze('file:///p/h.h', 'static inline int wrapper(void){return helper();}'));
  index.update(parser.analyze('file:///p/a.c', '#include "h.h"\nstatic int helper(void){return 1;}'));
  const wrapper = index.symbolsNamed('wrapper')[0];
  assert.equal(index.relations(wrapper.id, 'callees')[0].symbol, undefined);
});

test('a private prototype is never resolved to an unrelated public definition when its implementation is missing', async () => {
  const parser = await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm', 'node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const index = new RelationIndex();
  index.update(parser.analyze('file:///p/a.c', 'static void helper(void); void use(void){helper();}'));
  index.update(parser.analyze('file:///p/b.c', 'void helper(void){}'));
  const declaration = index.symbolsNamed('helper').find(s => !s.definition)!;
  assert.deepEqual(index.relations(declaration.id, 'callers').map(g => g.name), ['use']);
  assert.deepEqual(index.relations(index.symbolsNamed('helper').find(s => s.definition)!.id, 'callers'), []);
});

test('a conditional private include keeps both possible targets and a definite include hides the global', async () => {
  const parser = await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm', 'node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const index = new RelationIndex();
  const add = (name: string, source: string) => index.update(parser.analyze('file:///p/' + name, source));
  add('private.h', 'static int helper(void){return 1;}');
  add('nested.h', '#include "private.h"');
  add('public.c', 'int helper(void){return 2;}');
  for (const conditional of [true, false]) {
    add('a.c', (conditional ? '#if PRIVATE\n#include "nested.h"\n#else\nint helper(void);\n#endif' : '#include "nested.h"') +
      '\nint use(void){return helper();}');
    const use = index.symbolsNamed('use')[0];
    const helpers = index.symbolsNamed('helper').filter(s => s.definition && (conditional || s.storage === 'static'));
    const ids = index.relations(use.id, 'callees').flatMap(g => g.sites.flatMap(s => s.candidates));
    assert.deepEqual(new Set(ids), new Set(helpers.map(s => s.id)));
    for (const helper of helpers) assert.deepEqual(index.relations(helper.id, 'callers').map(g => g.name), ['use']);
  }
});

test('two revisions share lookup rows while retaining their own function locations', options, async t => {
  const store = SearchStore.temporary();
  t.after(() => store.cleanup());
  const parser = await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm', 'node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const uri = 'file:///shared.c', file = parser.analyze(uri, 'void run(void){}');
  const symbol = file.symbols.find(s => s.name === 'run')!;
  const revised = { ...file, symbols: file.symbols.map(s => ({ ...s, location: { ...s.location, line: s.location.line + 2 } })) };
  const first = store.write(file), next = store.write(revised);
  assert.notEqual(first.id, next.id);
  const source = store.newView(() => { throw new Error('unexpected page'); });
  const build = store.newView(() => { throw new Error('unexpected page'); });
  source.attach(uri, first.id, file, {}, 1);
  build.attach(uri, next.id, revised, {}, 1);
  assert.equal(source.symbol(symbol.id)?.location.line, symbol.location.line);
  assert.equal(build.symbol(symbol.id)?.location.line, symbol.location.line + 2);
  const count = () => store.statement('SELECT count(*) AS n FROM group_rows WHERE field=0').get()!.n;
  assert.equal(count(), file.symbols.length);
  source.clear(true);
  assert.equal(count(), file.symbols.length);
  assert.equal(build.symbol(symbol.id)?.location.line, symbol.location.line + 2);
  build.clear(true);
  assert.equal(count(), 0);
});

test('detail revisions copy immutable symbol pages and recover when the old file has retired', options, async t => {
  const store = SearchStore.temporary('portable');
  t.after(() => store.cleanup());
  const parser = await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm','node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const file = parser.analyze('file:///shared-symbols.c', 'int x; void run(void){' + 'x++;'.repeat(300) + '}');
  const original = file.symbols[0].extent;
  let reads = 0;
  Object.defineProperty(file.symbols[0], 'extent', { enumerable: true, get: () => { reads++; return original; } });
  const cache = new WeakMap();
  const encode = () => {
    const packet = encodeNavigation(file, store, cache);
    assert.ok(isNavigationPacket(packet) && packet.navigation.search?.paged);
    return packet;
  };
  const first = encode();
  assert.ok(reads > 0);
  reads = 0;
  const second = encode();
  assert.equal(reads, 0, 'serialized unchanged definitions again');
  assert.deepEqual(recordsFromPacket(second, 'symbols', store), recordsFromPacket(first, 'symbols', store));
  const filename = store.pageFile(second.navigation.search!.paged!);
  const block = second.navigation.pages.symbols![0];
  assert.ok('offset' in block);
  const damaged = fs.readFileSync(filename);
  damaged[block.offset] ^= 1;
  fs.writeFileSync(filename, damaged);
  reads = 0;
  const repaired = encode();
  assert.ok(reads > 0);
  assert.deepEqual(recordsFromPacket(repaired, 'symbols', store), recordsFromPacket(first, 'symbols', store));
  store.unlinkPages(repaired.navigation.search!.paged!);
  reads = 0;
  const third = encode();
  assert.ok(reads > 0);
  assert.deepEqual(recordsFromPacket(third, 'symbols', store), recordsFromPacket(first, 'symbols', store));
});
