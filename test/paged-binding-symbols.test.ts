import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createAnalyzer } from '../src/analyzer';
import type { FileAnalysis, SymbolRecord } from '../src/model';
import { RelationIndex } from '../src/relations';
import { WorkerReferences } from '../src/worker-references';

const create = () => createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm', 'node_modules/tree-sitter-c/tree-sitter-c.wasm');
function cold(file: FileAnalysis): FileAnalysis {
  return { ...file, get symbols() { return structuredClone(file.symbols); } };
}

test('repeated lookups through a shared header keep earlier include closures until a file changes', () => {
  const index = new RelationIndex('bindings');
  const add = (name: string, includes: string[]) => index.update(cold({
    uri: 'file:///' + name, text: '', includes, symbols: [], references: [], issues: []
  }));
  const headers = Array.from({length: 512}, (_, i) => i + '.h');
  headers.forEach(name => add(name, []));
  add('shared.h', headers);
  for (let i = 0; i < 520; i++) add(i + '.c', ['shared.h']);
  const lookup = (i: number) => (index as unknown as {
    visibleFiles(uri: string): Pick<Set<string>, 'has'>
  }).visibleFiles('file:///' + i + '.c');
  const first = lookup(0);
  for (let i = 0; i < 520; i++) {
    const visible = lookup(i);
    assert.ok(visible.has('file:///' + i + '.c'));
    for (const n of [0, 31, 32, 511]) assert.ok(visible.has('file:///' + n + '.h'));
    assert.equal(visible.has('file:///' + (i + 1) + '.c'), false);
  }
  assert.equal(lookup(0) === first, true);
  index.remove('file:///31.h');
  assert.equal(lookup(0).has('file:///31.h'), false);
  add('31.h', ['shared.h']);
  assert.ok(lookup(0).has('file:///31.h'));
  add('shared.h', []);
  assert.equal(lookup(0).has('file:///31.h'), false);
});

test('paged bindings match ordinary bindings for linkage, scopes, macro and aggregate fields', async () => {
  const parser = await create();
  const header = parser.analyze('file:///api.h', [
    '#define LIMIT 3', 'typedef void (*Callback)(void);', 'typedef struct Box {',
    '  union { Callback notify; Callback alternate; };',
    '  int x;', '  Callback finish;', '} Box;', 'extern Box shared;', 'static void internal(void);',
  ].join('\n'));
  const files = [
    parser.analyze('file:///before.c', 'void done(void) {}'),
    header,
    parser.analyze('file:///run.c', [
      '#include "api.h"', 'void internal(void) {}', 'void done(void);', 'void run(Box *b) {',
      '  int shared = LIMIT;', '  b->notify();', '  b->x = shared;', '  internal();', '  done();', '}',
      'void use(void) { shared.finish(); }'
    ].join('\n')),
    parser.analyze('file:///other.c', 'static void internal(void) {} void other(void) { internal(); }')
  ];
  const normal = new RelationIndex('bindings'), paged = new RelationIndex('bindings');
  files.forEach((file, i) => { normal.update(file); paged.update(i % 2 ? cold(file) : file); });
  assert.equal(paged.symbolCount, normal.symbolCount);
  assert.deepEqual(paged.symbols(), normal.symbols());
  assert.deepEqual(paged.functionIdentifiers(), normal.functionIdentifiers());
  for (const file of files) {
    for (const symbol of file.symbols) {
      assert.deepEqual(paged.symbol(symbol.id), symbol);
      assert.deepEqual(paged.symbolsNamed(symbol.name), normal.symbolsNamed(symbol.name));
      assert.deepEqual(paged.layout(symbol), normal.layout(symbol));
    }
    for (const ref of file.references) assert.deepEqual(paged.resolveReference(ref), normal.resolveReference(ref));
  }
  assert.ok(files[2].references.some(ref => ref.member && paged.resolveReference(ref).some(s => s.name === 'notify')));
});

test('hash collisions, replacements, removal and clear preserve ordered binding lookups', async () => {
  const parser = await create(), paged = new RelationIndex('bindings');
  const first = parser.analyze('file:///a.c', 'int binding_az4ct9; int same; void before(void){}');
  const second = parser.analyze('file:///b.c', 'int binding_7t4rnz; int same;');
  paged.update(cold(first)); paged.update(cold(second));
  for (const file of [first, second]) assert.deepEqual(paged.symbolsNamed(file.symbols[0].name), [file.symbols[0]]);
  const changed = parser.analyze(first.uri, 'int same; void after(void){}');
  paged.update(cold(changed));
  assert.deepEqual(paged.symbolsNamed('same').map(s => s.location.uri), [first.uri, second.uri]);
  assert.deepEqual(paged.functionIdentifiers(), new Set(['after']));
  assert.equal(paged.symbolsNamed('binding_az4ct9').length, 0);
  paged.remove(first.uri);
  assert.deepEqual(paged.symbols(), second.symbols);
  paged.clear();
  assert.equal(paged.symbolCount, 0);
  assert.equal(paged.symbol(second.symbols[0].id), undefined);
  paged.update(first);
  assert.deepEqual(paged.symbols(), first.symbols);
});

test('a worker symbol lookup reads a page without decoding the whole table', async t => {
  const parser = await create(), directory = mkdtempSync(path.join(tmpdir(), 'dynsight-binding-pages-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const store = new WorkerReferences(directory, true), paged = new RelationIndex('bindings');
  const file = parser.analyze('file:///large.c', Array.from({length: 520}, (_, i) => 'int value' + i + ';').join('\n'));
  const original = file.symbols;
  store.retain(file);
  paged.update(file, original);
  store.clear();
  const fs = await import('node:fs');
  const read = t.mock.method(fs.default, 'readFileSync');
  for (const index of [0, 127, 128, 511, 519]) {
    const expected = original[index];
    assert.deepEqual(paged.symbol(expected.id), expected);
    assert.deepEqual(paged.symbolsNamed(expected.name), [expected]);
  }
  assert.equal(read.mock.calls.length, 0);
});

function generated(uri: string, index: number): SymbolRecord {
  const location = { uri, start: index, end: index + 1, line: index, column: 0, endLine: index, endColumn: 1 };
  return { id: uri + '#' + index, name: 'decl_' + index, location, extent: location, kind: 'variable',
    storage: 'global', definition: true, conditions: [], pointer: false };
}

test('an index with one million generated symbols keeps the source tables off the heap', { skip: !global.gc }, t => {
  const MiB = 1024 ** 2, paged = new RelationIndex('bindings');
  global.gc!();
  const before = process.memoryUsage();
  for (let i = 0; i < 1000; i++) {
    const uri = 'file:///workspace/modules/dispatch/source_' + i + '.c';
    paged.update({ uri, text: '', includes: [], issues: [], references: [],
      get symbols() { return Array.from({length: 1000}, (_, n) => generated(uri, i * 1000 + n)); } });
  }
  assert.equal(paged.symbolCount, 1_000_000);
  for (let i = 0; i < 1000; i++) {
    const uri = 'file:///workspace/modules/dispatch/source_' + i + '.c';
    const symbol = generated(uri, i * 1000 + 876);
    assert.deepEqual(paged.symbolsNamed(symbol.name), [symbol]);
    assert.deepEqual(paged.symbol(symbol.id), symbol);
  }
  global.gc!();
  const after = process.memoryUsage();
  t.diagnostic('Retained heap ' + ((after.heapUsed - before.heapUsed) / MiB).toFixed(1) +
    ' MiB, array buffers ' + ((after.arrayBuffers - before.arrayBuffers) / MiB).toFixed(1) + ' MiB');
  assert.ok(after.heapUsed - before.heapUsed < 180 * MiB);
  assert.equal(paged.symbolCount, 1_000_000);
});

test('registration storage skips function-only names but resolves a same-named pointer in another file', async () => {
  const { suggestExplicitCallbacks } = await import('../src/explicit-callbacks');
  const parser = await create(), index = new RelationIndex('bindings');
  const helper = parser.analyze('file:///helper.h', [
    '#ifndef HELPER_H', '#define HELPER_H', 'static void dispatch(void) {}',
    'static void wrapper(void) { dispatch(); }', '#endif'
  ].join('\n'));
  const driver = parser.analyze('file:///driver.c', [
    'static void target(void) {}', 'static void (*dispatch)(void) = target;',
    'void run(void) { dispatch(); }'
  ].join('\n'));
  const calls: string[] = [], resolve = index.resolveReference.bind(index);
  index.resolveReference = ref => { calls.push(ref.name); return resolve(ref); };
  index.update(cold(helper));
  suggestExplicitCallbacks([helper], [helper], {}, [], index);
  assert.equal(calls.length, 0);

  index.update(cold(driver));
  const [result] = suggestExplicitCallbacks([driver], [driver], {}, [], index);
  assert.ok(calls.includes('dispatch'));
  assert.ok(result.references.some(ref => ref.callKind === 'registered' && ref.name === 'target'));
});

test('callback lookup skips inactive macros and external prototypes when a definition exists', async () => {
  const parser = await create(), index = new RelationIndex('bindings');
  const caller = parser.analyze('file:///main.c', 'void run(void){hook();}');
  const definition = parser.analyze('file:///impl.c', 'void hook(void){}');
  index.update(cold(caller));
  let reads = 0;
  for (let i = 0; i < 64; i++) {
    const file = parser.analyze('file:///h' + i + '.h', i % 2 ? '#define hook() test()\n' : 'void hook(void);');
    index.update({ ...file, get symbols() { reads++; return structuredClone(file.symbols); } });
  }
  index.update(cold(definition));
  reads = 0;
  const ref = caller.references.find(r => r.name === 'hook')!;
  const plain = { ...ref, macroIds: [] };
  assert.deepEqual(index.resolveReference(plain), definition.symbols);
  assert.equal(reads, 0);
  assert.equal(index.resolveReference({ ...ref, macroIds: undefined }).filter(s => s.kind === 'macro').length, 32);
  assert.deepEqual(index.resolveReference(plain), definition.symbols);
  index.remove(definition.uri);
  assert.equal(index.resolveReference(plain).length, 32);
  assert.ok(index.resolveReference(plain).every(s => s.kind === 'function' && !s.definition));
});

test('paged type lookup reads only the declaration and visible headers for that unit', async () => {
  const parser = await create(), index = new RelationIndex('bindings');
  const reads = new Set<number>();
  for (let i = 0; i < 32; i++) {
    const file = parser.analyze('file:///types' + i + '.h', 'typedef struct { int field' + i + '; } Shared;');
    index.update({ ...file, get symbols() { reads.add(i); return structuredClone(file.symbols); } });
  }
  const units = [2, 7].map(i => parser.analyze('file:///u' + i + '.c', '#include "types' + i + '.h"\nShared instance;'));
  for (const unit of units) index.update(cold(unit));
  reads.clear();
  for (const [n, unit] of units.entries()) {
    const layouts = index.layout(unit.symbols.find(s => s.name === 'instance')!);
    assert.deepEqual(layouts.flatMap(l => l.fields.map(f => f.name)), ['field' + (n ? 7 : 2)]);
  }
  assert.deepEqual([...reads].sort(), [2, 7]);
});
