import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deserialize, serialize } from 'node:v8';
import { createAnalyzer } from '../src/analyzer';
import { compactIndexFile } from '../src/analysis-process';
import { cIdentifierNames, identifier, locationIn, tokenizeC } from '../src/c-tokens';
import { ReferenceRecord } from '../src/model';
import { RelationIndex } from '../src/relations';
import { SearchStore } from '../src/search-store';
import * as registration from '../src/registration-storage';
import { bindMacroReferences, environment } from '../src/project-analysis';
import fs, { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { reviseAnalysis, WorkerReferences } from '../src/worker-references';
import { IncrementalAnalysis } from '../src/incremental-analysis';
import { CallbackContextBuilder } from '../src/copilot-context';

const create = () => createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm', 'node_modules/tree-sitter-c/tree-sitter-c.wasm');
test('a register header retains one branch path per conditional arm', async () => {
  const parser = await create();
  const registers = Array.from({ length: 512 }, (_, i) => '#define REG_' + i + ' ' + i).join('\n');
  const file = parser.analyze('file:///registers.h', '#ifdef BOARD\n' + registers + '\n#else\n#define FALLBACK 1\n#endif\n');
  const definitions = file.preprocessor!.filter(event => event.kind === 'define');
  assert.equal(definitions.length, 513);
  assert.equal(new Set(definitions.slice(0, 512).map(event => event.branches)).size, 1);
  assert.equal(definitions[0].branches![0].value, true);
  assert.equal(definitions[512].branches![0].value, false);
});

test('macro lookup shares the stored references when no names match', async t => {
  const parser = await create(), directory = mkdtempSync(path.join(tmpdir(), 'dynsight-macro-lookup-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const store = new WorkerReferences(directory);
  const caller = store.retain(parser.analyze('file:///caller.c', 'void run(void){' + 'target();'.repeat(256) + '}'));
  const header = parser.analyze('file:///defs.h', '#define OTHER() 1\n');
  const [bound] = bindMacroReferences([caller, header], parser.analyze);
  assert.equal(bound.projectScoped, true);
  assert.ok(bound.references === caller.references, 'a negative lookup wrote a second reference table');
  const changed = parser.analyze(header.uri, '#define target() 1\n');
  const [updated] = bindMacroReferences([caller, changed], parser.analyze);
  assert.ok(updated.references.some(ref => ref.name === 'target' && ref.macroIds !== undefined));
});
async function collect() {
  assert.ok(global.gc, 'run with node --expose-gc --import tsx');
  // WeakRef targets stay alive until the end of the current JS job.
  for (let n = 0; n < 3; n++) { await new Promise<void>(resolve => setImmediate(resolve)); global.gc(); }
}
function populate(analyzer: Awaited<ReturnType<typeof create>>, name: string) {
  const raw = [analyzer.analyze(`file:///${name}.h`, '#define CALL(cb) cb()\ntypedef void (*CB)(void);'),
    analyzer.analyze(`file:///${name}.c`, `#include "${name}.h"\nvoid target(void){}void svc(CB);void run(void){CB cb=target;CALL(cb);svc(cb);}`)];
  const result = analyzer.derive(raw);
  assert.ok(result[1].references.some(ref => ref.name === 'target' && ref.callKind === 'inferred'));
  assert.deepEqual(result[1].functionArguments?.map(ref => ref.name), ['target']);
  return { raw, result, weakResult: new WeakRef(result[1]) };
}

test('only macro expansion retains body ranges and basic callers survive an incremental edit', async () => {
  const parser = await create(), uri = 'file:///caller.c';
  const text = '#define START() target()\nvoid target(void){} void run(void){target(); START();}';
  const analyze = (expandMacros: boolean, input = text) => parser.analyze(uri, input, true, { expandMacros, propagateCallbacks: false });
  const basic = analyze(false), expanded = analyze(true);
  assert.equal(basic.directives, undefined, 'basic macro lookup does not consume expansion mask ranges');
  assert.ok(expanded.directives?.length);
  assert.equal(basic.preprocessor?.[0].kind, 'define');
  assert.equal(basic.functions, undefined);
  assert.equal(expanded.functions?.length, 2);
  assert.ok(parser.derive([expanded])[0].references.some(ref => ref.name === 'target' && ref.expansion));
  const cache = new IncrementalAnalysis();
  const edited = analyze(false, text.replace('target(); START();', 'target(); target();'));
  cache.derive([basic], files => parser.basic(files), false);
  const [result] = cache.derive([edited], files => parser.basic(files), false);
  assert.equal(result.references.filter(ref => ref.kind === 'call' && ref.name === 'target').length, 2);
});

test('a relation revision keeps a shared source page after the old view is collected', { skip: !SearchStore.supported }, async t => {
  const parser = await create(), store = SearchStore.temporary(), index = new RelationIndex('paged', store);
  t.after(() => { index.dispose(); store.cleanup(); });
  const uri = 'file:///shared-source.c', text = '/*' + '한글 '.repeat(2000) + '*/\nint target(void){return 0;}';
  function reviseRelations() {
    index.update(parser.analyze(uri, text));
    const file = index.files.get(uri)!;
    index.updateRelations(file, { issues: ['Updated relations'] });
    return new WeakRef(file);
  }
  const oldView = reviseRelations();
  await collect();
  assert.equal(oldView.deref(), undefined, 'the reused source must not retain the old navigation view');
  assert.equal(index.files.get(uri)!.text, text);
});

test('worker snapshots share hot include and symbol records and release cold registration buffers across revisions', async t => {
  const parser = await create(), directory = mkdtempSync(path.join(tmpdir(), 'dynsight-worker-inputs-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const store = new WorkerReferences(directory);
  const text = Array.from({ length: 256 }, (_, n) => '#define K' + n + ' ' + n).join('\n') +
    '\nvoid accept(void (*cb)(void));void target(void){} void run(void){' + 'accept(target);'.repeat(160) + '}';
  const input = () => registration.packRegistrations(parser.analyze('file:///inputs.c', text, true, {expandMacros:false, propagateCallbacks:false}));
  const file = input(), expected = input();
  const symbols = file.symbols, directives = file.preprocessor;
  const weak = new WeakRef(file.packedRegistrations!.registrationPrograms!);
  store.retain(file);
  const revision = reviseAnalysis(file, { issues: ['edited'] });
  store.clear();
  await collect();
  assert.equal(!!weak.deref(), false);
  assert.ok(revision.symbols === symbols, 'repeated binding passes must share the parsed symbol table');
  assert.ok(revision.preprocessor === directives, 'shared headers must reuse their parsed directives');
  assert.deepEqual(registration.registrationField(revision, 'registrationPrograms'), registration.registrationField(expected, 'registrationPrograms'));
  assert.deepEqual(parser.basic([file])[0].functionArguments, parser.basic([expected])[0].functionArguments);
});

test('the first incremental edit releases decoded references while the component cache stays live', async t => {
  const parser = await create(), directory = mkdtempSync(path.join(tmpdir(), 'dynsight-test-edit-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const store = new WorkerReferences(directory), incremental = new IncrementalAnalysis();
  const caller = store.retain(parser.analyze('file:///caller.c', 'void run(void){' + 'target();'.repeat(256) + '}'));
  const read = Object.getOwnPropertyDescriptor(caller, 'references')!.get!;
  const samples: WeakRef<ReferenceRecord>[] = [];
  Object.defineProperty(caller, 'references', { get() {
    const rows = read.call(caller) as ReferenceRecord[];
    for (const row of rows) if (row.kind === 'call') samples.push(new WeakRef(row));
    return rows;
  } });
  const target = (body: string) => parser.analyze('file:///target.c', 'void target(void){' + body + '}');
  incremental.derive([caller, target('')], files => files);
  const edited = [caller, target('return;')];
  incremental.derive(edited, dirty => { assert.deepEqual(dirty.map(file => file.uri), edited.map(file => file.uri)); return dirty; });
  store.clear();
  await collect();
  assert.ok(samples.length >= 256);
  assert.equal(samples.filter(ref => ref.deref()).length, 0, 'dependency facts pin decoded call records');
  assert.equal(incremental.derive(edited, () => assert.fail('unchanged files were analyzed again'))[0], caller);
});

test('callback context reads a paged symbol table once per file', async t => {
  const parser = await create(), paged = new RelationIndex('paged');
  t.after(() => paged.dispose());
  const uri = 'file:///bindings.h';
  paged.update(parser.analyze(uri, Array.from({ length: 512 }, (_, i) => 'int g' + i + ';').join('\n')));
  const file = paged.files.get(uri)!, read = Object.getOwnPropertyDescriptor(file, 'symbols')!.get!;
  let reads = 0;
  Object.defineProperty(file, 'symbols', { get() { reads++; return read.call(file); } });
  new CallbackContextBuilder().addFile(file);
  assert.equal(reads, 1, 'bindings and context should share decoded symbol objects');
});

test('cursor lookup reads only overlapping pages and preserves callback and definition selection', async t => {
  const parser = await create(), paged = new RelationIndex('paged'), ordinary = new RelationIndex();
  t.after(() => paged.dispose());
  const uri = 'file:///positions.c';
  const text = 'void target(void){} void run(void (*cb)(void)){cb();target();}\n' +
    Array.from({ length: 1024 }, (_, i) => 'void f' + i + '(void){target();}').join('\n');
  const file = parser.analyze(uri, text);
  // Analysis passes may append rows from earlier source locations.
  file.references.reverse();
  paged.update(file); ordinary.update(file);
  assert.equal(ordinary.callbackAt(uri, text.indexOf('cb();'))?.expression, 'cb');
  assert.equal(ordinary.resolveAt(uri, text.indexOf('target();'))[0]?.name, 'target');
  const reads = t.mock.method(fs, 'readSync');
  for (const offset of [text.indexOf('cb();'), text.indexOf('target'), text.indexOf('target();'), text.indexOf('f1023')]) {
    reads.mock.resetCalls();
    assert.deepEqual(paged.callbackAt(uri, offset), ordinary.callbackAt(uri, offset));
    assert.deepEqual(paged.resolveAt(uri, offset), ordinary.resolveAt(uri, offset));
    assert.ok(reads.mock.callCount() <= 4, 'cursor read ' + reads.mock.callCount() + ' pages at ' + offset);
  }
});

test('paged navigation releases input records and preserves historical file snapshots across edits', async t => {
  const analyzer = await create(), uri = 'file:///paged.c';
  const input = (name: string) => analyzer.analyze(uri,
    'void target(void){} void ' + name + '(void){' + 'target();'.repeat(300) + '}');
  const paged = new RelationIndex('paged'), ordinary = new RelationIndex();
  t.after(() => paged.dispose());
  function install() {
    const file = input('first');
    paged.update(file);
    return { symbol: new WeakRef(file.symbols[0]), ref: new WeakRef(file.references[100]), id: file.symbols[0].id };
  }
  const { symbol, ref, id } = install();
  await collect();
  assert.equal(symbol.deref(), undefined, 'lookup tables must release the original symbol');
  assert.equal(ref.deref(), undefined, 'lookup tables must release the original reference');
  ordinary.update(input('first'));
  const previous = paged.files.get(uri)!;
  assert.deepEqual(paged.graph(id, 'both', 2), ordinary.graph(id, 'both', 2));
  paged.update(input('second')); ordinary.update(input('second'));
  assert.deepEqual(paged.graph(id, 'both', 2), ordinary.graph(id, 'both', 2));
  assert.ok(previous.symbols.some(s => s.name === 'first'));
  paged.remove(uri);
  assert.equal(paged.symbol(id), undefined);
  assert.equal(previous.references.length, input('first').references.length);
});

test('replacing a paged file removes old lookup keys without reopening its records', async t => {
  const parser = await create(), uri = 'file:///replace.c', index = new RelationIndex('paged');
  t.after(() => index.dispose());
  const input = (name: string) => parser.analyze(uri, 'int ' + name + '(void){return 1;} void run(void){' + (name + '();').repeat(150) + '}');
  index.update(input('before'));
  const old = index.files.get(uri)!;
  for (const field of ['symbols', 'references']) Object.defineProperty(old, field, { get() { throw new Error('removed page opened'); } });
  index.update(input('after'));
  assert.equal(index.symbols().some(symbol => symbol.name === 'before'), false);
  assert.equal(index.relations(index.files.get(uri)!.symbols[0].id, 'callers')[0].name, 'run');
});

test('paged file removal reads its saved key list once and preserves other files with the same names', async t => {
  const parser = await create(), index = new RelationIndex('paged');
  t.after(() => index.dispose());
  for (const name of ['first', 'second']) index.update(parser.analyze('file:///' + name + '.c',
    'static void target(void){} static void run(void){' + 'target();'.repeat(250) + '}'));
  const reads = t.mock.method(fs, 'readSync');
  index.remove('file:///first.c');
  assert.equal(reads.mock.callCount(), 1);
  assert.deepEqual(index.symbolsNamed('target').map(symbol => symbol.location.uri), ['file:///second.c']);
});

test('function picker and exact name lookup query indexed rows without materializing the complete symbol table', async () => {
  const parser = await create(), index = new RelationIndex();
  index.update(parser.analyze('file:///names.c', 'void myOne(void){} void myTwo(void){} void myDecl(void);'));
  index.symbols = () => { throw new Error('all symbol rows opened'); };
  assert.deepEqual(index.findFunctions('my', 1).map(s => s.name), ['myOne']);
  assert.deepEqual(index.symbolsNamed('myDecl').map(s => s.definition), [false]);
  index.remove('file:///names.c');
  assert.deepEqual(index.findFunctions('my', 3), []);
});

test('cross-file lookup does not pin a decoded symbol after its page has been evicted', async t => {
  const parser = await create(), index = new RelationIndex('paged');
  t.after(() => index.dispose());
  const file = parser.analyze('file:///globals.c', 'int target;');
  const model = file.symbols[0];
  file.symbols = Array.from({length:128}, (_, n) => ({...model, id: model.id + n, name: n ? 'g' + n : 'target',
    conditions: ['X'.repeat(34 * 1024)] }));
  index.update(file);
  const loc = { ...model.location, uri: 'file:///other.c' };
  const target = new WeakRef(index.resolveReference({ id: '', name: 'target', location: loc, kind: 'reference', conditions: [] })[0]);
  await collect();
  assert.equal(target.deref(), undefined);
  assert.equal(index.symbolsNamed('target')[0].id, model.id + '0');
});

test('reset releases macro and callback caches even when old source objects remain alive', async () => {
  const analyzer = await create(), other = await create();
  let first: ReturnType<typeof populate> | undefined = populate(analyzer, 'first');
  const raw = first.raw, weakResult = first.weakResult;
  const independent = populate(other, 'independent');
  first = undefined;
  analyzer.reset();
  await collect();
  assert.equal(weakResult.deref(), undefined, 'reset must release the cached derived result, not just raw input');
  assert.equal(other.derive(independent.raw)[1], independent.result[1], 'reset must not invalidate another analyzer');
  const rebuilt = analyzer.derive(raw);
  assert.ok(rebuilt[1].references.some(ref => ref.name === 'target' && ref.callKind === 'inferred'));
  assert.deepEqual(rebuilt[1].functionArguments?.map(ref => ref.name), ['target']);
});

test('successive projects release old callback results while a caller still holds their raw files', async () => {
  const analyzer = await create();
  let first: ReturnType<typeof populate> | undefined = populate(analyzer, 'first');
  const raw = first.raw, weakResult = first.weakResult;
  first = undefined;
  const second = populate(analyzer, 'second');
  await collect();
  assert.equal(weakResult.deref(), undefined, 'the project cache must retain only the current project');
  assert.equal(analyzer.derive(second.raw)[1], second.result[1]);
  assert.ok(raw[0].symbols.length, 'keep original source objects live through the collection check');
});

test('removing all function bodies from a file releases its old macro input', async () => {
  const analyzer = await create();
  let first: ReturnType<typeof populate> | undefined = populate(analyzer, 'edited');
  const header = first.raw[0], oldSource = new WeakRef(first.raw[1]);
  first = undefined;
  const replacement = analyzer.analyze('file:///edited.c', '#include "edited.h"\nvoid target(void);');
  const result = analyzer.derive([header, replacement]);
  assert.equal(result[1], replacement);
  await collect();
  assert.equal(oldSource.deref(), undefined, 'a file without bodies must not keep its previous macro cache alive');
});

test('an empty project releases the previous callback project cache', async () => {
  const analyzer = await create();
  let first: ReturnType<typeof populate> | undefined = populate(analyzer, 'removed');
  const oldSource = new WeakRef(first.raw[0]), oldResult = first.weakResult;
  first = undefined;
  assert.deepEqual(analyzer.derive([]), []);
  await collect();
  assert.equal(oldSource.deref(), undefined);
  assert.equal(oldResult.deref(), undefined);
});
test('basic macro binding releases replaced source even when the new lookup is stopped',async()=>{
  const analyzer=await create(),off={expandMacros:false,propagateCallbacks:false};
  const header=analyzer.analyze('file:///binding.h','#define CHECK(x) ((x)>0)',true,off);
  let old:ReturnType<typeof analyzer.analyze>|undefined=analyzer.analyze('file:///binding.c','#include "binding.h"\nvoid run(void){'+'CHECK(1);'.repeat(2000)+'}',true,off);
  const weak=new WeakRef(old);analyzer.basic([header,old]);old=undefined;
  const current=analyzer.analyze('file:///binding.c','void replacement(void);',true,off);
  analyzer.basic([header,current],{shouldCancel:()=>true});await collect();
  assert.equal(weak.deref(),undefined,'a cancelled new lookup must not retain the previous binding input');
});

test('shrinking detailed scope releases full programs and old derived results', async () => {
  const analyzer=await create();
  const source='typedef void(*CB)(void);void target(void){}void run(void){CB cb=target;cb();}';
  let full:ReturnType<typeof analyzer.analyze>|undefined=analyzer.analyze('file:///scope.c',source,true,{expandMacros:true,propagateCallbacks:true});
  const oldProgram=new WeakRef(full.programs!);
  let derived:ReturnType<typeof analyzer.derive>|undefined=analyzer.derive([full]);
  const oldResult=new WeakRef(derived[0]);full=undefined;derived=undefined;
  const basic=analyzer.analyze('file:///scope.c',source,true,{expandMacros:false,propagateCallbacks:false});
  analyzer.derive([basic]);await collect();
  assert.equal(basic.programs,undefined);
  assert.equal(oldProgram.deref(),undefined);
  assert.equal(oldResult.deref(),undefined);
});

test('basic macro bindings reuse candidate arrays until the definition changes', async () => {
  const analyzer = await create();
  const file = analyzer.analyze('file:///binding.c', '#define LIMIT 1\nint a=LIMIT+LIMIT;\n#undef LIMIT\n#define LIMIT 2\nint b=LIMIT+LIMIT;', true,
    { expandMacros: false, propagateCallbacks: false });
  const bindings = analyzer.basic([file])[0].references.filter(ref => ref.name === 'LIMIT' && ref.kind !== 'declaration');
  assert.equal(bindings.length, 4);
  assert.equal(bindings[0].macroIds?.length, 1);
  assert.equal(bindings[0].macroIds, bindings[1].macroIds);
  assert.equal(bindings[2].macroIds, bindings[3].macroIds);
  assert.notDeepEqual(bindings[0].macroIds, bindings[2].macroIds);
});

test('decoded index files share repeated URI and owner strings', async () => {
  const analyzer = await create();
  const uri = 'file:///source/' + 'long-directory/'.repeat(8) + 'calls.c';
  const file = analyzer.analyze(uri, 'void target(void); void caller(void){target();}');
  const source = file.references.find(ref => ref.kind === 'call')!;
  const count = 75_000;
  const references: ReferenceRecord[] = Array.from({ length: count }, (_, n) => ({ ...source, id: `${uri}@${n}`, location: { ...source.location } }));
  const bytes = serialize({ ...file, references });
  const before = deserialize(bytes) as typeof file;
  await collect();
  const beforeHeap = process.memoryUsage().heapUsed;
  const after = compactIndexFile(before);
  await collect();
  const afterHeap = process.memoryUsage().heapUsed;
  assert.ok(beforeHeap - afterHeap > 8 * 1024 ** 2, 'repeated IPC strings should be collected');
  assert.deepEqual(after, deserialize(bytes));
});

test('a worker binding index resolves symbols without reading navigation reference tables', async () => {
  const analyzer = await create(), file = analyzer.analyze('file:///bindings.c', 'void target(void){} void run(void){target();}');
  const ref = file.references.find(row => row.kind === 'call')!;
  const index = new RelationIndex('bindings');
  const source = { ...file, get references(): ReferenceRecord[] { throw new Error('binding lookup should not index incoming calls'); } };
  index.update(source);
  assert.equal(index.resolveReference(ref)[0].name, 'target');
  index.remove(file.uri);
  assert.deepEqual(index.resolveReference(ref), []);
});

test('filtering function argument and registration candidates does not materialize the whole symbol index', async t => {
  const parser = await create(), index = t.mock.method(RelationIndex.prototype, 'symbols');
  const file = parser.analyze('file:///candidates.c', 'void target(void);void accept(void (*cb)(void));void run(void){accept(target);}');
  assert.ok(parser.basic([file])[0].functionArguments?.some(ref => ref.name === 'target'));
  assert.equal(index.mock.callCount(), 0);
});

test('literal callback registration skips initializers whose name cannot designate a function', async t => {
  const parser = await create(), calls = t.mock.method(RelationIndex.prototype, 'resolveReference');
  const file = parser.analyze('file:///initializers.c', 'extern int source; int *ptr=&source; void target(void); void (*cb)(void)=target;');
  assert.ok(parser.basic([file])[0].callbackRegistrations?.some(ref => ref.name === 'target'));
  assert.equal(calls.mock.calls.filter(call => call.arguments[0].name === 'source').length, 0);
});

test('single-file names use less than 260 bytes of binding-index overhead per symbol', async () => {
  const parser = await create(), file = parser.analyze('file:///names.h', '#define BASE 1');
  const model = file.symbols[0], count = 45000;
  file.symbols = Array.from({ length: count }, (_, n) => ({ ...model, name: 'NAME_' + n, id: 'id' + n }));
  const index = new RelationIndex('bindings');
  await collect();
  const before = process.memoryUsage().heapUsed;
  index.update(file);
  await collect();
  const overhead = (process.memoryUsage().heapUsed - before) / count;
  assert.ok(overhead < 260, 'binding-index bytes per unique name: ' + overhead.toFixed(1));
  assert.equal(index.symbolsNamed('NAME_123')[0], file.symbols[123]);
});

test('the basic pass indexes each file once across argument and registration analysis', async t => {
  const parser = await create();
  const files = [parser.analyze('file:///a.c', 'void target(void){}'),
    parser.analyze('file:///b.c', 'void target(void); void sink(void(*cb)(void)); void run(void){sink(target);}')];
  const update = t.mock.method(RelationIndex.prototype, 'update');
  assert.ok(parser.basic(files)[1].functionArguments?.some(ref => ref.name === 'target'));
  assert.equal(update.mock.callCount(), files.length);
});

test('dependency scanning sees the same identifiers as full C tokenization', () => {
  const source = '#define NAME(a,b) a ## b\nint spl\\\r\niced; // ignored\\\n also_ignored\n' +
    'u8"literal" "escaped\\\"quote" /* hidden */ L\'x\' 0xAB 1e+2 NAME(spliced, suffix)';
  const tokens = tokenizeC(source, locationIn(source, 'file:///dependencies.c'));
  assert.deepEqual(cIdentifierNames(source), new Set(tokens.filter(token => identifier.test(token.text)).map(token => token.text)));
});

test('packed worker registration facts release raw IR and preserve cross-file callback results and cache contents', async () => {
  const parser = await create(), policy = { expandMacros: false, propagateCallbacks: false };
  const files = [parser.analyze('file:///target.c', 'void target(void){}', true, policy),
    parser.analyze('file:///register.c', 'void target(void); typedef void(*CB)(void); CB slot=target; void run(void){slot();}', true, policy)];
  const expected = structuredClone(files), basic = parser.basic(files);
  const raw = new WeakRef(files[1].registrationPrograms!);
  const compressed = files.map(file => registration.packRegistrations(file));
  const graph = new RelationIndex();
  parser.basic(compressed).forEach(file => graph.update(file));
  const id = files[0].symbols[0].id;
  assert.ok(graph.relations(id, 'callers').some(g => g.name === 'run'));
  for (let i = 0; i < compressed.length; i++) assert.deepEqual(registration.unpackRegistrations(compressed[i]), expected[i]);
  basic.length = files.length = 0; parser.reset();
  await collect();
  assert.equal(raw.deref(), undefined);
  assert.ok(compressed[1].uri.endsWith('register.c'));
});

test('the parser shares source spans across symbols, preprocessor definitions and declaration references', async () => {
  const parser = await create(), uri = 'file:///spans.c';
  const file = parser.analyze(uri, '#define LIMIT 1\nextern int x; int y=LIMIT; void f(void){}');
  const named = (name: string) => file.symbols.find(symbol => symbol.name === name)!;
  const event = file.preprocessor!.find(event => event.kind === 'define')!;
  assert.equal(event.location, named('LIMIT').extent);
  assert.equal(event.macro.location, named('LIMIT').location);
  assert.equal(file.functions![0].location, named('f').extent);
  for (const name of ['x', 'y']) assert.equal(file.references.find(ref => ref.name === name)!.location, named(name).location);
});

test('many macro names share one unresolved-header timeline', async () => {
  const locate = locationIn('x', 'file:///includes.c'), location = locate(0, 1);
  const unknown = Array.from({ length: 1200 }, (_, offset) => ({ offset, value: { kind: 'include' as const, location,
    conditions: [], system: false, path: 'missing.h', branches: [{ key: 'missing', value: true, condition: 'Unknown header: missing.h' }] } }));
  const definitions = Array.from({ length: 1400 }, (_, n) => ({ offset: 1300, value: { kind: 'define' as const, location,
    conditions: [], macro: { name: 'NAME_' + n, location, conditions: [], body: '1' } } }));
  const lookup = environment([...unknown, ...definitions], new Set(), true);
  await collect();
  const before = process.memoryUsage().heapUsed;
  for (const { value } of definitions) assert.equal(lookup(value.macro.name, 1300)[0].macro, value.macro);
  await collect();
  assert.ok(process.memoryUsage().heapUsed - before < 4_000_000, 'lookup retained a copy of unresolved headers for every macro');
  assert.equal(lookup('NAME_0', 100).some(choice => !!choice.macro), false);
});

test('worker raw and derived snapshots release large reference rows while preserving exact cross-file bindings', async t => {
  const parser = await create(), directory = mkdtempSync(path.join(tmpdir(), 'dynsight-test-refs-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const store = new WorkerReferences(directory);
  const policy = { expandMacros: false, propagateCallbacks: false };
  const source = (uri: string) => parser.analyze(uri, '#define LIMIT 1\nvoid target(void);int run(void){'
    + 'target();'.repeat(150) + 'return LIMIT;}', true, policy);
  const ordinary = source('file:///first.c'), second = source('file:///second.c');
  const expected = parser.derive([ordinary, second], undefined, undefined, false);
  const raw = source(ordinary.uri), weak = new WeakRef(raw.references[50]);
  const files = [store.retain(raw), store.retain(source(second.uri))];
  const actual = parser.derive(files, undefined, undefined, false);
  const fromDerived = new WeakRef(actual[0].references[50]);
  void actual[1].references;
  const last = new WeakRef(actual[1].references[50]);
  store.trimMemory(true);
  parser.reset();
  await collect();
  assert.equal(weak.deref(), undefined);
  assert.equal(fromDerived.deref(), undefined, 'a derived snapshot must also release decoded rows');
  assert.equal(last.deref(), undefined, 'idle must release the final decoded table');
  assert.deepEqual(actual.map(file => file.references), expected.map(file => file.references));
  assert.ok(actual[0].references.some(ref => ref.name === 'LIMIT' && ref.macroIds?.length));
});
