import { inflateRawSync, zstdDecompressSync } from 'node:zlib';
import { AnalysisWorkBudget } from '../src/analysis-budget';
import { callbackGraph } from '../src/callback-graph';
import { FunctionArguments } from '../src/function-arguments';
import { visitArguments } from '../src/flow-program-index';
import { inferPointerCalls } from '../src/pointer-targets';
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
import { bindMacroReferences, environment, includedSignatures } from '../src/project-analysis';
import fs, { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { localNames, persistentLocals, readSymbolPage, reviseAnalysis, WorkerReferences, workerSymbolPageSize } from '../src/worker-references';
import { pagedFlow } from '../src/flow-program-index';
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
async function collect(until?: () => boolean, timeoutMs = 1_000) {
  assert.ok(global.gc, 'run with node --expose-gc --import tsx');
  const deadline = performance.now() + timeoutMs;
  do {
    // WeakRef targets stay alive until the end of the current JS job.
    for (let n = 0; n < 3; n++) { await new Promise<void>(resolve => setImmediate(resolve)); global.gc(); }
  } while (until && !until() && performance.now() < deadline);
}

async function assertCollected(refs: readonly WeakRef<object>[], message: string, timeoutMs?: number) {
  const liveCount = () => refs.filter(ref => ref.deref() !== undefined).length;
  await collect(() => liveCount() === 0, timeoutMs);
  // Comparing a retained analysis object with undefined can allocate gigabytes for the assertion diff.
  assert.equal(liveCount(), 0, message);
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
  await assertCollected([oldView], 'the reused source must not retain the old navigation view');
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
  await assertCollected([weak], 'the worker must release the cold registration buffer');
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
  assert.ok(samples.length >= 256);
  await assertCollected(samples, 'dependency facts pin decoded call records');
  assert.equal(incremental.derive(edited, () => assert.fail('unchanged files were analyzed again'))[0], caller);
});

test('callback context reads a paged symbol table once even when calls alternate between pages', async t => {
  const parser = await create(), paged = new RelationIndex('paged');
  t.after(() => paged.dispose());
  const uri = 'file:///bindings.c';
  const definitions = Array.from({ length: 260 }, (_, i) => 'void f' + i + '(void){}').join('\n');
  paged.update(parser.analyze(uri, definitions + '\nvoid run(void){' + 'f0();f259();'.repeat(8) + '}'));
  const file = paged.files.get(uri)!, read = Object.getOwnPropertyDescriptor(file, 'symbols')!.get!;
  let reads = 0;
  Object.defineProperty(file, 'symbols', { get() { reads++; return read.call(file); } });
  const context = new CallbackContextBuilder();
  context.addFile(file);
  context.collectSites(file);
  assert.equal(context.sites.length, 0);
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
  await assertCollected([symbol, ref], 'lookup tables must release the original symbol and reference');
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
  await assertCollected([target], 'cross-file lookup retained a decoded symbol');
  assert.equal(index.symbolsNamed('target')[0].id, model.id + '0');
});

test('reset releases macro and callback caches even when old source objects remain alive', async () => {
  const analyzer = await create(), other = await create();
  let first: ReturnType<typeof populate> | undefined = populate(analyzer, 'first');
  const raw = first.raw, weakResult = first.weakResult;
  const independent = populate(other, 'independent');
  first = undefined;
  analyzer.reset();
  await assertCollected([weakResult], 'reset must release the cached derived result, not just raw input');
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
  await assertCollected([weakResult], 'the project cache must retain only the current project');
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
  await assertCollected([oldSource], 'a file without bodies must not keep its previous macro cache alive');
});

test('an empty project releases the previous callback project cache', async () => {
  const analyzer = await create();
  let first: ReturnType<typeof populate> | undefined = populate(analyzer, 'removed');
  const oldSource = new WeakRef(first.raw[0]), oldResult = first.weakResult;
  first = undefined;
  assert.deepEqual(analyzer.derive([]), []);
  await assertCollected([oldSource, oldResult], 'the empty project retained the previous source or result');
});
test('basic macro binding releases replaced source even when the new lookup is stopped',async()=>{
  const analyzer=await create(),off={expandMacros:false,propagateCallbacks:false};
  const header=analyzer.analyze('file:///binding.h','#define CHECK(x) ((x)>0)',true,off);
  let old:ReturnType<typeof analyzer.analyze>|undefined=analyzer.analyze('file:///binding.c','#include "binding.h"\nvoid run(void){'+'CHECK(1);'.repeat(2000)+'}',true,off);
  const weak=new WeakRef(old);analyzer.basic([header,old]);old=undefined;
  const current=analyzer.analyze('file:///binding.c','void replacement(void);',true,off);
  analyzer.basic([header,current],{shouldCancel:()=>true});
  await assertCollected([weak], 'a cancelled new lookup must not retain the previous binding input');
});

test('shrinking detailed scope releases full programs and old derived results', async () => {
  const analyzer=await create();
  const source='typedef void(*CB)(void);void target(void){}void run(void){CB cb=target;cb();}';
  let full:ReturnType<typeof analyzer.analyze>|undefined=analyzer.analyze('file:///scope.c',source,true,{expandMacros:true,propagateCallbacks:true});
  const oldProgram=new WeakRef(full.programs!);
  let derived:ReturnType<typeof analyzer.derive>|undefined=analyzer.derive([full]);
  const oldResult=new WeakRef(derived[0]);full=undefined;derived=undefined;
  const basic=analyzer.analyze('file:///scope.c',source,true,{expandMacros:false,propagateCallbacks:false});
  analyzer.derive([basic]);
  assert.equal(basic.programs,undefined);
  await assertCollected([oldProgram, oldResult], 'reduced scope retained the full program or derived result');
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
  await assertCollected([raw], 'packed registrations retained the raw program');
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
  await assertCollected([weak, fromDerived, last], 'idle must release all decoded rows from raw and derived snapshots');
  assert.deepEqual(actual.map(file => file.references), expected.map(file => file.references));
  assert.ok(actual[0].references.some(ref => ref.name === 'LIMIT' && ref.macroIds?.length));
});

test('callback setup stops reading reference pages once an indirect site is known', async () => {
  const parser = await create();
  const first = parser.analyze('file:///first.c', 'void target(void){} void run(void){void (*cb)(void)=target;(*cb)();}');
  const other = parser.analyze('file:///other.c', 'int n;');
  let reads = 0, setupReads = -1;
  const last = { ...other, get references() { reads++; return other.references; } };
  const result = inferPointerCalls([first, last], undefined, {}, true, {
    onProgress: value => { if (value.stage === 'setup' && setupReads < 0) setupReads = reads; }
  });
  assert.ok(result[0].references.some(ref => ref.name === 'target' && ref.callKind === 'inferred'));
  assert.equal(setupReads, 0);
});

test('static lookup reuses include edges and refreshes them when headers change', async () => {
  const parser = await create(), index = new RelationIndex('bindings');
  const header = parser.analyze('file:///defs.h', 'static void handler(void){}');
  const caller = parser.analyze('file:///caller.c', '#include "defs.h"\nvoid run(void){' + 'handler();'.repeat(100) + '}');
  let reads = 0;
  index.update({ ...caller, get includes() { reads++; return caller.includes; } });
  index.update(header);
  const refs = caller.references.filter(ref => ref.kind === 'call');
  assert.equal(refs.length, 100);
  for (const ref of refs) assert.equal(index.resolveReference(ref)[0]?.location.uri, header.uri);
  assert.ok(reads <= 2, 'include edges traversed ' + reads + ' times');
  index.remove(header.uri);
  assert.deepEqual(index.resolveReference(refs[0]), []);
  index.update(header);
  assert.equal(index.resolveReference(refs[0])[0]?.location.uri, header.uri);
});

test('consecutive definitions in one included branch reuse its resolved condition', async () => {
  const parser = await create();
  const header = parser.analyze('file:///regs.h', '#ifdef BOARD\n' +
    Array.from({ length: 256 }, (_, i) => '#define REG_' + i + ' ' + i).join('\n') + '\n#else\n#define REG_0 99\n#endif');
  const caller = parser.analyze('file:///run.c', '#include "regs.h"\nint run(void){return REG_0;}');
  const first = header.preprocessor![0].branches![0];
  let reads = 0;
  const key = first.key;
  Object.defineProperty(first, 'key', { get: () => { reads++; return key; } });
  const [expanded] = parser.expand([caller, header]);
  assert.equal(expanded.programs?.length, 2);
  assert.ok(reads < 10, 'resolved the same branch key ' + reads + ' times');
});

test('ambiguous headers index unused definitions once across callers', async () => {
  const parser = await create();
  const a = parser.analyze('file:///a/defs.h', '#define UNUSED 0\n#define VALUE 1');
  const b = parser.analyze('file:///b/defs.h', '#define VALUE 2');
  const unused = a.preprocessor![0];
  assert.equal(unused.kind, 'define');
  let reads = 0;
  Object.defineProperty(unused.macro, 'name', { get: () => { reads++; return 'UNUSED'; } });
  const sources = Array.from({ length: 32 }, (_, i) => parser.analyze('file:///' + i + '.c', '#include <defs.h>\nint x = VALUE;'));
  const results = bindMacroReferences([a, b, ...sources], parser.analyze);
  for (const file of results.slice(2)) assert.equal(file.references.find(ref => ref.name === 'VALUE')?.macroIds?.length, 2);
  assert.ok(reads <= 2, 'unused directive visited ' + reads + ' times');
});

test('repeated numeric initializers keep compact callback state and retain selector values', async () => {
  const parser = await create(), count = 32000;
  const file = parser.analyze('file:///table.c', 'int table[32000]={0,1};void a(void){} void b(void){}' +
    'void (*targets[])(void)={a,b};void run(void){targets[table[31999]]();}');
  const init = file.initializers![0].value;
  assert.equal(init.kind, 'initializer');
  const pair = init.entries;
  init.entries = Array.from({ length: count }, (_, n) => pair[n % 2]);
  let before = 0, bytes = Infinity;
  const [result] = inferPointerCalls([file], undefined, {}, true, {
    onProgress: value => {
      if (value.stage === 'initializers' && !before) { global.gc!(); before = process.memoryUsage().heapUsed; }
      if (value.stage === 'propagation' && bytes === Infinity) { global.gc!(); bytes = (process.memoryUsage().heapUsed - before) / count; }
    }
  });
  assert.deepEqual(result.references.filter(ref => ref.callKind === 'inferred').map(ref => ref.name), ['b']);
  assert.ok(bytes < 350, 'retained bytes per initialized slot: ' + bytes.toFixed(1));
});

test('incomplete bodies share one bounded scan of global storage', async t => {
  const parser = await create();
  const file = parser.analyze('file:///omitted.c', 'void target(void){} void (*cb)(void)=target;' +
    Array.from({ length: 24 }, (_, i) => 'void f' + i + '(void){cb();}').join('\n'));
  for (const program of file.programs!) program.incomplete = ['Macro expansion work limit'];
  const scans = t.mock.method(RelationIndex.prototype, 'symbolRecords');
  const [result] = inferPointerCalls([file]);
  assert.ok(result.references.some(ref => ref.callKind === 'indirect' && ref.inference?.incomplete));
  assert.equal(scans.mock.callCount(), 1);
});

test('opaque calls do not reread every scalar field and still reach a later pointer supply', async () => {
  const parser = await create();
  const counts: number[] = [];
  for (const width of [4, 512]) {
    const fields = Array.from({ length: width }, (_, i) => 'int n' + i + ';').join('');
    const source = 'typedef void(*CB)(void);void target(void){}struct Box{' + fields + 'CB *link;};' +
      'static CB selected;static struct Box box={' + '0,'.repeat(width) + '0};void opaque(struct Box*);' +
      'void run(void){selected=target;' + 'opaque(&box);'.repeat(20) + 'selected();}void connect(void){box.link=&selected;}';
    const file = parser.analyze('file:///pointees.c', source);
    let checks = 0, tracing = false;
    const [result] = inferPointerCalls([file], undefined, {}, true, {
      onProgress: p => { tracing = p.stage === 'propagation' && p.symbol === 'run'; },
      shouldCancel: () => { if (tracing) checks++; return false; }
    });
    assert.ok(result.references.some(ref => ref.callKind === 'indirect' && ref.name === 'selected'));
    counts.push(checks);
  }
  assert.ok(counts[1] < counts[0] * 3, 'opaque traversal checks ' + counts.join(' vs '));
});

test('overlapping ambiguous includes share the common header directive index', async () => {
  const parser = await create();
  const common = parser.analyze('file:///common.h', '#define UNUSED 0\n#define VALUE 1');
  const unused = common.preprocessor![0];
  assert.equal(unused.kind, 'define');
  let reads = 0;
  Object.defineProperty(unused.macro, 'name', { get: () => { reads++; return 'UNUSED'; } });
  const inputs = [common];
  for (let n = 0; n < 32; n++) {
    inputs.push(parser.analyze('file:///a/' + n + '.h', '#include "../common.h"'),
      parser.analyze('file:///b/' + n + '.h', '#define VALUE 2'),
      parser.analyze('file:///' + n + '.c', '#include <' + n + '.h>\nint x = VALUE;'));
  }
  for (const file of bindMacroReferences(inputs, parser.analyze).filter(file => file.uri.endsWith('.c'))) {
    assert.equal(file.references.find(ref => ref.name === 'VALUE')?.macroIds?.length, 2);
  }
  assert.ok(reads <= 2, 'common directive was reindexed ' + reads + ' times');
});

test('basic lookup skips overwritten missing headers and can seek backwards', () => {
  const location = locationIn('x', 'file:///unknown.c')(0, 1);
  let reads = 0;
  const events = Array.from({ length: 2048 }, (_, offset) => ({ offset, value: {
    kind: 'include' as const, path: 'missing.h', system: false, location, conditions: [],
    get branches() { reads++; return [{ key: String(offset), value: true, condition: 'Unknown header: missing.h' }]; }
  } }));
  const lookup = environment(events, new Set(), true);
  reads = 0;
  for (const offset of [1000, 2047, 700]) assert.equal(lookup('F', offset)[0].branches[0].key, String(offset));
  assert.ok(reads < 10, 'read ' + reads + ' superseded bindings');
});

test('repeat signature scans reuse a stable include limit and retry after a header edit', async () => {
  const parser = await create();
  const pending = parser.analyze('file:///test.c', '#include "defs.h"\n');
  pending.pendingSignatures = { skipInactive: true };
  const header = parser.analyze('file:///defs.h', '#define VALUE 1');
  const directive = header.preprocessor![0];
  header.preprocessor = Array(40001).fill(directive);
  let checks = 0, parsed = 0;
  const resolve = includedSignatures(file => { parsed++; return file; });
  const scan = () => resolve([pending, header], undefined, () => { checks++; return false; });
  scan();
  assert.equal(parsed, 0);
  checks = 0; scan();
  assert.ok(checks <= 2, 'repeated timeline checks ' + checks);
  resolve([pending, parser.analyze(header.uri, '#define VALUE 2')]);
  assert.equal(parsed, 1);
});

test('opaque traversal queues a shared pointee only once per call', async () => {
  const parser = await create(), width = 300;
  const fields = Array.from({ length: width }, (_, n) => 'CB *p' + n + ';').join('');
  const file = parser.analyze('file:///fan-in.c', 'typedef void(*CB)(void);void target(void){}static CB selected;' +
    'struct Links{' + fields + '};static struct Links links={' + '&selected,'.repeat(width) + '};' +
    'void opaque(struct Links*);void run(void){selected=target;opaque(&links);selected();}');
  let active = false, checks = 0;
  const [result] = inferPointerCalls([file], undefined, {}, true, {
    onProgress: p => { active = p.stage === 'propagation' && p.round === 1 && p.symbol === 'run'; },
    shouldCancel: () => { if (active) checks++; return false; }
  });
  assert.ok(result.references.some(ref => ref.callKind === 'indirect' && ref.name === 'selected'));
  assert.ok(checks < width + 64, 'repeated queue visits: ' + checks);
});

test('paged program hints and parameter IDs do not retain the source behind identifier slices', async t => {
  const parser = await create(), folder = mkdtempSync(path.join(tmpdir(), 'dynsight-flow-names-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const store = new WorkerReferences(folder, true);
  function retainProgram() {
    const text = '/*' + 'x'.repeat(6 * 1024 ** 2) + '*/\nvoid run(int long_parameter_name){' +
      'static int persistent_variable_name; int ordinary_variable_name;' + 'register_handler(long_callback_name);'.repeat(140) + '}';
    const file = store.retain(parser.analyze('file:///retained.c', text));
    return file.programs![0];
  }
  await collect();
  const before = process.memoryUsage().heapUsed;
  const program = retainProgram();
  store.clear();
  const limit = 3 * 1024 ** 2;
  await collect(() => process.memoryUsage().heapUsed - before < limit);
  const retained = process.memoryUsage().heapUsed - before;
  assert.deepEqual(localNames(program), ['long_parameter_name', 'persistent_variable_name', 'ordinary_variable_name']);
  assert.deepEqual(pagedFlow.get(program)?.arguments, ['long_callback_name']);
  assert.equal(persistentLocals(program)[0].name, 'persistent_variable_name');
  assert.equal(program.params[0], program.locals[0].id);
  assert.ok(retained < limit, 'program hints retained ' + retained + ' bytes');
});

test('paged programs share accessors while retaining independent bodies and locals', async t => {
  const parser = await create(), folder = mkdtempSync(path.join(tmpdir(), 'dynsight-flow-readers-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const store = new WorkerReferences(folder, true);
  const file = parser.analyze('file:///readers.c', 'void first(int a){' + 'f(a);'.repeat(100) + '}void second(int b){g(b);}');
  const [first, second] = file.programs!;
  const expected = structuredClone(file.programs!);
  store.retain(file);
  for (const field of ['body', 'locals'] as const) {
    const get = Object.getOwnPropertyDescriptor(first, field)!.get;
    assert.ok(get);
    assert.equal(get, Object.getOwnPropertyDescriptor(second, field)!.get);
  }
  store.clear();
  assert.deepEqual(file.programs, expected);
});

test('raw and expanded flow pages release bodies, locals and large initializers without changing callbacks', async t => {
  const parser = await create(), folder = mkdtempSync(path.join(tmpdir(), 'dynsight-flow-pages-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const store = new WorkerReferences(folder);
  const text = '#define RUN(cb) cb()\ntypedef void (*CB)(void); void target(void){} CB slot=target;' +
    'int values[]={' + '17,'.repeat(2048) + '}; void invoke(void){CB cb=target;' + 'RUN(cb);'.repeat(140) + 'slot();}';
  const input = () => parser.analyze('file:///paged.c', text, true, {expandMacros:true, propagateCallbacks:true});
  const source = input(), rawBody = new WeakRef(source.programs!.at(-1)!.body);
  const locals = new WeakRef(source.programs!.at(-1)!.locals), initializers = new WeakRef(source.initializers!);
  const file = store.retain(source), [expanded] = parser.expand([file]);
  const body = new WeakRef(expanded.programs!.at(-1)!.body);
  const revision = reviseAnalysis(expanded, { issues:['edited'] });
  store.trimMemory(true);
  await assertCollected([rawBody, locals, initializers, body], 'retained a decoded flow page');
  assert.equal(revision.programs![0], file.programs![0], 'unexpanded program identity must survive a reload');
  const expected = input();
  assert.deepEqual(file.programs, expected.programs);
  assert.deepEqual(file.initializers, expected.initializers);
  assert.deepEqual(revision.programs, parser.expand([expected])[0].programs);
  const actual = parser.derive([file], undefined, undefined, true, {}, [expanded])[0], baseline = parser.derive([expected])[0];
  assert.ok(actual.references.some(ref => ref.callKind === 'inferred' && ref.name === 'target'));
  assert.deepEqual(actual.references, baseline.references);
  assert.deepEqual(actual.callbackRegistrations, baseline.callbackRegistrations);
});

test('sparse callback inference can emit saved argument evidence after releasing a decoded call', async () => {
  const parser = await create(), uri = 'file:///saved-call.c';
  const file = parser.analyze(uri, 'typedef void (*CB)(void); void target(void){} void install(CB fn);' +
    'void entry(void){ CB local = target; install(local); }');
  const index = new RelationIndex('bindings'); index.update(file);
  const args = new FunctionArguments([file], index, true), program = file.programs!.at(-1)!;
  let retired = false, releases = 0;
  const add = args.addSite.bind(args);
  args.addSite = (...values) => {
    assert.equal(releases, 1, 'published evidence before releasing the graph and decoded flow pages');
    return add(...values);
  };
  visitArguments(program.body, call => {
    const values = call.args;
    Object.defineProperty(call, 'args', { get() {
      assert.equal(retired, false, 'reused the decoded call after the function was wired');
      return values;
    } });
  });
  assert.ok(callbackGraph([file], index, args, {}, () => false, id => { retired = id === program.id; }, () => {}, () => assert.fail('unexpected target limit'), () => { releases++; }));
  assert.equal(releases, 1);
  assert.ok(retired);
  const [row] = args.forFile(uri);
  assert.equal(row.name, 'target');
  assert.equal(row.argument?.callee, 'install');
  assert.equal(row.inference?.expression, 'local');
  assert.equal(file.text.slice(row.location.start, row.location.end), 'local');
});

test('sparse callback setup reuses parameter reads from argument extraction for each macro variant', async t => {
  const parser = await create(), folder = mkdtempSync(path.join(tmpdir(), 'dynsight-formals-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const store = new WorkerReferences(folder);
  const source = '#if FEATURE\n#define CALL(a,b) a()\n#else\n#define CALL(a,b) b()\n#endif\n' +
    'typedef void (*CB)(void);void first(void){}void second(void){}' +
    'void invoke(CB a,CB b){' + 'int x=0;' + 'x++;'.repeat(120) + 'CALL(a,b);}void run(void){invoke(first,second);}';
  const raw = store.retain(parser.analyze('file:///formals.c', source));
  const [file] = parser.expand([raw]);
  const id = file.symbols.find(s => s.name === 'invoke')!.id;
  const variants = file.programs!.filter(p => p.id === id);
  assert.equal(variants.length, 2);
  let reads = 0;
  for (const program of variants) {
    const get = Object.getOwnPropertyDescriptor(program, 'body')!.get!;
    Object.defineProperty(program, 'body', { get() { reads++; return get.call(program); } });
  }
  const [result] = inferPointerCalls([file], undefined, {}, true, { workBudget: new AnalysisWorkBudget({ functionWork: 100000, projectWork: 1 }, true) });
  const inferred = result.references.filter(r => r.callKind === 'inferred').map(r => r.name).sort();
  assert.deepEqual(inferred, ['first', 'second']);
  assert.equal(reads, variants.length, 'only propagation decodes bodies that pass no function literals');
});

test('sparse setup uses paged local names and keeps static registrations without scanning all local records', async t => {
  const parser = await create(), folder = mkdtempSync(path.join(tmpdir(), 'dynsight-flow-locals-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const store = new WorkerReferences(folder);
  const file = store.retain(parser.analyze('file:///sparse.c', 'typedef void (*CB)(void); void target(void){}' +
    'void run(void){static CB ptr=target;' + 'ptr();'.repeat(160) + '}'));
  const fn = file.programs!.at(-1)!;
  const read = Object.getOwnPropertyDescriptor(fn, 'locals')!.get!;
  let reads = 0;
  Object.defineProperty(fn, 'locals', { get() { reads++; return read.call(fn); } });
  const basic = parser.basic([file]);
  assert.ok(basic[0].callbackRegistrations?.some(r => r.name === 'target'));
  assert.equal(reads, 0, 'basic registrations loaded all flow locals');
  let trimmed = 0;
  const trim = store.trimMemory.bind(store);
  store.trimMemory = idle => { if (idle) trimmed++; trim(idle); };
  const [result] = inferPointerCalls([file], undefined, {}, true, { workBudget: new AnalysisWorkBudget({ functionWork: 100000, projectWork: 1 }, true) });
  assert.ok(result.references.some(r => r.callKind === 'inferred' && r.name === 'target'));
  assert.equal(reads, 1, 'one scan of locals per sparse function');
  assert.equal(trimmed, 1, 'release the graph before rebuilding reference tables');
});

test('cancelled sparse analysis releases its pages once before or after finishing the graph', async t => {
  const parser = await create(), folder = mkdtempSync(path.join(tmpdir(), 'dynsight-cancel-graph-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const store = new WorkerReferences(folder), trim = store.trimMemory.bind(store);
  const source = 'typedef void (*CB)(void);void target(void){}void run(void){CB fn=target;' + 'fn();'.repeat(1100) + '}';
  for (const beforeGraph of [true, false]) {
    let releases = 0, cancelled = false;
    const file = store.retain(parser.analyze('file:///cancel.c', source));
    store.trimMemory = idle => {
      if (idle) { releases++; if (!beforeGraph) cancelled = true; }
      trim(idle);
    };
    const [result] = inferPointerCalls([file], undefined, {}, true, {
      workBudget:new AnalysisWorkBudget({functionWork:100000,projectWork:1},true),
      shouldCancel:() => cancelled, onProgress:p => { if (beforeGraph && p.stage === 'propagation') cancelled = true; }
    });
    assert.equal(releases, 1);
    assert.ok(result.issues.some(issue => /cancel/i.test(issue)));
  }
});

test('sharing conditional flow nodes does not repeatedly serialize source paths as JSON keys', async t => {
  const parser = await create(), uri = 'file:///flow:with,|delimiters.c';
  const file = parser.analyze(uri, '#if BOARD\n#define PICK 0\n#else\n#define PICK 1\n#endif\n' +
    'int result;void run(void){' + 'result=7;'.repeat(200) + 'int local=PICK;result=local;}');
  const stringify = JSON.stringify;
  let pathKeys = 0;
  t.mock.method(JSON, 'stringify', (...args: Parameters<typeof stringify>) => {
    const text = stringify(...args);
    if (text?.includes(uri)) pathKeys++;
    return text;
  });
  const [result] = parser.expand([file]);
  const [first, second] = result.programs!;
  assert.equal(first.body[0], second.body[0]);
  assert.notEqual(first.body[0], first.body[1], 'different source ranges');
  assert.notEqual(first.body[200], second.body[200], 'different choices');
  assert.notEqual(first.locals[0].id, second.locals[0].id, 'different local identities');
  assert.ok(pathKeys < 20, 'serialized the same source URI ' + pathKeys + ' times');
});

test('interleaved source and expanded programs share one file scan even above the flow cache budget', async t => {
  const parser = await create(), folder = mkdtempSync(path.join(tmpdir(), 'dynsight-flow-scan-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const store = new WorkerReferences(folder);
  function input(uri: string) {
    const file = parser.analyze(uri, 'void run(void){}');
    file.programs![0].body = [{ kind: 'return', value: { kind: 'unknown', location: file.symbols[0].location, reason: 'x'.repeat(9 * 1024 ** 2) } }];
    return file;
  }
  const source = store.retain(input('file:///large.c')), raw = source.programs![0];
  const expanded = reviseAnalysis(source, { programs: [raw, input(source.uri).programs![0]] }).programs![1];
  const first = raw.body, second = expanded.body;
  assert.ok(raw.body === first && expanded.body === second, 'reloaded alternating programs from the same file');
  const other = store.retain(input('file:///other.c')).programs![0];
  assert.ok(other.body.length);
  assert.ok(raw.body !== first && expanded.body !== second, 'kept both pages after moving to another file');
});

test('each binding pass resolves a shared include and checks its header text once across consumers', async () => {
  const parser = await create();
  const shared = parser.analyze('file:///shared.h', '#include "config.h"\n');
  const directive = shared.preprocessor![0];
  assert.equal(directive.kind, 'include');
  let paths = 0, scans = 0;
  const source = shared.text;
  Object.defineProperty(shared, 'text', { get() { scans++; return source; } });
  Object.defineProperty(directive, 'path', { get() { paths++; return 'config.h'; } });
  const consumers = Array.from({ length: 32 }, (_, i) => parser.analyze('file:///' + i + '.c', '#include "shared.h"\nint x = VALUE;'));
  const config = parser.analyze('file:///config.h', '#define VALUE 1\n');
  const first = bindMacroReferences([shared, config, ...consumers], parser.analyze);
  for (const file of first.slice(2)) assert.deepEqual(file.references.find(ref => ref.name === 'VALUE')?.macroIds, [config.symbols[0].id]);
  assert.ok(paths <= 2 && scans <= 2, 'repeated include lookups ' + paths + ', header scans ' + scans);
  const edited = parser.analyze(config.uri, '\n#define VALUE 2\n');
  const next = bindMacroReferences([shared, edited, ...consumers], parser.analyze);
  for (const file of next.slice(2)) assert.deepEqual(file.references.find(ref => ref.name === 'VALUE')?.macroIds, [edited.symbols[0].id]);
});

test('worker reference pages share repeated source prefixes without changing external targets', async t => {
  const parser = await create(), folder = mkdtempSync(path.join(tmpdir(), 'dynsight-reference-size-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const store = new WorkerReferences(folder);
  const uri = 'file:///' + '한글/long-directory/'.repeat(22) + 'caller.c';
  const file = parser.analyze(uri, 'void run(void){' + 'other();'.repeat(256) + '}');
  const rows = file.references;
  rows[0] = { ...rows[0], id: '\0ref', flowKey: '\0call', targetId: 'file:///other.c#2', location: {...rows[0].location, uri:'file:///other.c'} };
  const initial = serialize(rows).length;
  const retained = store.retain(file);
  store.clear();
  assert.deepEqual(retained.references, rows);
  const stored = fs.readFileSync(path.join(folder, fs.readdirSync(folder).find(name => /^\d+$/.test(name))!));
  const unpack = zstdDecompressSync ?? inflateRawSync;
  assert.ok(unpack(stored).length < initial / 2, 'each row repeated the source path');
});

test('a raw and derived reference comparison decodes each table only once per file', async t => {
  const parser = await create(), folder = mkdtempSync(path.join(tmpdir(), 'dynsight-reference-pair-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const store = new WorkerReferences(folder);
  const input = (uri: string) => store.retain(parser.analyze(uri, 'void run(void){' + 'other();'.repeat(160) + '}'));
  const file = input('file:///a.c'), rows = file.references;
  const derived = reviseAnalysis(file, { references: rows.slice(0, 150) });
  const edited = derived.references;
  assert.ok(file.references === rows);
  assert.ok(derived.references === edited);
  const retained = fs.readdirSync(folder).length;
  assert.equal(reviseAnalysis(file, {references: rows, issues: ['one warning']}).references, rows);
  assert.equal(fs.readdirSync(folder).length, retained, 'rewrote the paired source page for a metadata change');
  void input('file:///b.c').references;
  assert.ok(file.references !== rows);
});

test('a binding index releases layouts of discarded flow locals and still caches live symbols', async () => {
  const parser = await create(), index = new RelationIndex('bindings');
  const file = parser.analyze('file:///layout.c', 'int global; void run(int x){int y=x;}');
  index.update(file);
  const symbol = file.symbols.find(s => s.name === 'global')!;
  const live = index.layout(symbol);
  function temporaryLocal() {
    const local = { ...symbol, id: 'temp', storage: 'local' as const, type: { ...symbol.type! } };
    const layout = index.layout(local);
    assert.equal(layout, index.layout(local));
    return new WeakRef(layout);
  }
  const discarded = temporaryLocal();
  await assertCollected([discarded], 'the binding index retained a discarded layout');
  assert.equal(index.layout(symbol), live);
  index.update(file);
  assert.notEqual(index.layout(symbol), live);
});

test('a large translation unit can decode one group of programs independently', async t => {
  const parser = await create(), dir = mkdtempSync(path.join(tmpdir(), 'dynsight-flow-groups-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = parser.analyze('file:///large.c', Array.from({ length: 20 }, (_, n) => 'int f'+n+'(void){return '+n+';}').join(''));
  for (const [i, program] of file.programs!.entries()) program.body = [{ kind: 'return',
    value: { kind: 'unknown', reason: 'x'.repeat(64 * 1024) + i, location: file.symbols[i].location } }];
  new WorkerReferences(dir).retain(file);
  const pages = fs.readdirSync(dir).filter(name => name.startsWith('flow-'));
  assert.ok(pages.length >= 2);
  const first = file.programs![0].body[0], last = file.programs!.at(-1)!.body[0];
  assert.equal(first.kind === 'return' && first.value.kind === 'unknown' && first.value.reason?.slice(-1), '0');
  assert.equal(last.kind === 'return' && last.value.kind === 'unknown' && last.value.reason?.slice(-2), '19');
});

test('binding layouts share the ordered fields of one aggregate and refresh after an edit', async () => {
  const parser = await create(), index = new RelationIndex('bindings');
  const analyze = (members: string) => {
    const file = parser.analyze('file:///fields.c', 'struct S {' + members + '}; struct S a, b;');
    index.update(file);
    return ['a', 'b'].map(name => index.layout(file.symbols.find(symbol => symbol.name === name)!)![0].fields);
  };
  const [first, same] = analyze('int one, two;');
  assert.deepEqual(first.map(field => field.name), ['one', 'two']);
  assert.equal(first, same);
  const [updated, again] = analyze('int two, three;');
  assert.deepEqual(updated.map(field => field.name), ['two', 'three']);
  assert.equal(updated, again);
  assert.notEqual(first, updated);
});

test('paged analysis releases medium reference and initializer tables and reloads callback evidence', async t => {
  const parser = await create(), folder = mkdtempSync(path.join(tmpdir(), 'dynsight-medium-tables-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const store = new WorkerReferences(folder, true), uri = 'file:///registry.c';
  const text = 'void handle(void){}\n' + Array.from({ length: 32 }, (_, i) =>
    'void (*slot' + i + ')(void) = handle;').join('\n') + '\nvoid run(void){slot0();}';
  const expected = parser.analyze(uri, text), actual = store.retain(parser.analyze(uri, text));
  assert.ok(actual.references.length >= 24 && actual.references.length < 128);
  for (const field of ['references', 'initializers'] as const) {
    assert.ok(Object.getOwnPropertyDescriptor(actual, field)?.get, field);
    store.clear();
    assert.deepEqual(actual[field], expected[field]);
  }
  const [ordinary] = parser.derive([expected]);
  const [paged] = parser.derive([actual]);
  store.clear();
  assert.deepEqual(paged.references, ordinary.references);
  assert.deepEqual(paged.callbackRegistrations, ordinary.callbackRegistrations);
});

test('included signature reparsing keeps worker source and reference pages across analysis passes', async t => {
  const parser = await create(), folder = mkdtempSync(path.join(tmpdir(), 'dynsight-worker-signatures-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const store = new WorkerReferences(folder, true), uri = 'file:///main.c';
  const text = '#include "decl.h"\nvoid regular(void){' + 'target();'.repeat(300) +
    '}\nFN(int, run) { ' + 'target();'.repeat(200) + ' return 1; }\n';
  const header = parser.analyze('file:///decl.h', '#define FN(ret,name) static ret name(void)\n');
  const [expected] = parser.basic([parser.analyze(uri, text), header]);
  assert.equal(Object.getOwnPropertyDescriptor(expected, 'references')?.get, undefined);
  const raw = store.retain(parser.analyze(uri, text));
  assert.equal(raw.references.length, 300);
  const [basic] = parser.basic([raw, header]), [expanded] = parser.expand([raw, header]);
  store.clear();
  for (const file of [basic, expanded]) {
    assert.equal(file.references.length, 500);
    assert.ok(Object.getOwnPropertyDescriptor(file, 'references')?.get, 'reparsed references stayed resident');
    assert.ok(Object.getOwnPropertyDescriptor(file, 'text')?.get, 'reparsed source stayed resident');
    assert.equal(file.text, text);
    assert.deepEqual(file.symbols, expected.symbols);
  }
  assert.deepEqual(basic.references, expected.references);
  assert.equal(parser.basic([raw, header])[0], basic);
});

test('warm bindings skip unchanged worker pages but a new header can still change the result', async t => {
  const parser = await create(), folder = mkdtempSync(path.join(tmpdir(), 'dynsight-warm-bindings-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const store = new WorkerReferences(folder, true);
  const header = (type: string, target: string) => store.retain(parser.analyze('file:///defs.h',
    Array.from({ length: 256 }, (_, i) => '#define FLAG_' + i + ' ' + i + '\n').join('') +
    'typedef int Fn' + type + ';\n#define RUN() ' + target + '()\n'));
  const caller = store.retain(parser.analyze('file:///caller.c',
    '#include "defs.h"\nFn target; void fire(void){' + 'RUN();'.repeat(150) + '}'));
  const first = header('(void)', 'one'), initial = parser.bindBasic([caller, first]);
  assert.ok(initial[0].symbols.some(s => s.name === 'target' && s.kind === 'function'));
  const decoded = new WeakRef(first.symbols);
  store.clear();
  await assertCollected([decoded], 'binding facts retained all decoded symbols');
  const reads = t.mock.method(fs, 'readFileSync');
  const warm = parser.bindBasic([caller, first]);
  assert.ok(warm[0] === initial[0]);
  // Looking up include guards can still read text and preprocessor events.
  const pages = reads.mock.calls.map(call => path.basename(String(call.arguments[0])));
  assert.deepEqual(pages.filter(name => /^(symbols-|\d+$)/.test(name)), []);
  const changed = header('', 'longer');
  const result = parser.bindBasic([caller, changed]);
  assert.ok(result[0].symbols.some(s => s.name === 'target' && s.kind === 'variable'));
  assert.deepEqual(result, (await create()).bindBasic([caller, changed]));
});

test('paged headers still bind function types and macros beyond the summary limit', async t => {
  const parser = await create(), folder = mkdtempSync(path.join(tmpdir(), 'dynsight-binding-limit-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const store = new WorkerReferences(folder, true);
  const text = Array.from({ length: workerSymbolPageSize + 1 }, (_, i) => 'typedef int T' + i + ';\n').join('') +
    'typedef int Fn(void);\n#define RUN() target()\n';
  const files = () => [parser.analyze('file:///caller.c', '#include "defs.h"\nFn target; void fire(void){RUN();}'),
    parser.analyze('file:///defs.h', text)];
  const expected = parser.bindBasic(files());
  assert.ok(expected[0].symbols.some(s => s.name === 'target' && s.kind === 'function'));
  assert.deepEqual(expected[0].references.find(r => r.name === 'RUN')?.macroIds, ['file:///defs.h#' + text.indexOf('RUN')]);
  const input = files().map(file => store.retain(file));
  assert.deepEqual(parser.bindBasic(input), expected);
  store.clear();
  assert.deepEqual(parser.bindBasic(input), expected);
});

test('worker source pages release parsed tables and preserve macros, arguments and callbacks through revisions', async t => {
  const parser = await create(), folder = mkdtempSync(path.join(tmpdir(), 'dynsight-worker-sources-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const store = new WorkerReferences(folder, true), uri = 'file:///경로/caller.c';
  const text = '#if BOARD\n' + Array.from({ length: 96 }, (_, i) => '#define FLAG_' + i + ' ' + i).join('\n') +
    '\n#endif\n#define RUN(x) x()\ntypedef void (*CB)(void); void accept(CB); void target(void){}\n' +
    Array.from({ length: 64 }, (_, i) => 'void run_' + i + '(void){\n#if BOARD\naccept(target);\n#endif\nCB cb=target;RUN(cb);}\n').join('');
  const input = () => parser.analyze(uri, text);
  const expected = input(), file = input(), first = file.programs![0];
  const fields = ['symbols', 'preprocessor', 'functions', 'directives', 'statementConditions'] as const;
  const original = fields.map(key => new WeakRef(file[key]!));
  store.retain(file);
  const revision = reviseAnalysis(file, { issues: ['edited'] });
  for (const key of [...fields, 'text'] as const) {
    const get = Object.getOwnPropertyDescriptor(file, key)?.get;
    assert.ok(get, key + ' was not paged');
    assert.equal(Object.getOwnPropertyDescriptor(revision, key)?.get, get);
  }
  await assertCollected(original, 'kept the parsed table alive');
  const loaded = fields.map(key => new WeakRef(file[key]!));
  assert.equal(file.preprocessor![0].branches, file.preprocessor![1].branches);
  assert.equal(file.symbols, revision.symbols);
  assert.equal(file.programs![0], first);
  store.clear();
  await assertCollected(loaded, 'kept a decoded table after clear');
  for (const key of fields) assert.deepEqual(revision[key], expected[key]);
  const navigation = Object.defineProperties({}, Object.getOwnPropertyDescriptors(revision)) as typeof file;
  navigation.text = '';
  assert.equal(navigation.text, '');
  assert.equal(file.text, text);
  assert.equal(revision.text, text);
  const [actual] = parser.derive([file]);
  assert.ok(Object.getOwnPropertyDescriptor(actual, 'functionArguments')?.get);
  store.clear();
  const [baseline] = parser.derive([expected]);
  assert.deepEqual(actual.references, baseline.references);
  assert.deepEqual(actual.functionArguments, baseline.functionArguments);
  assert.deepEqual(actual.callbackRegistrations, baseline.callbackRegistrations);
});

test('worker source revisions do not reopen unchanged pages or overwrite previous symbols', async t => {
  const parser = await create(), folder = mkdtempSync(path.join(tmpdir(), 'dynsight-worker-revisions-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const store = new WorkerReferences(folder, true);
  const raw = store.retain(parser.analyze('file:///before.c', 'int variable;\n'.repeat(256)));
  const symbols = raw.symbols.map(s => ({ ...s, name: 'updated' }));
  store.clear();
  const reads = t.mock.method(fs, 'readFileSync');
  const edited = reviseAnalysis(raw, { symbols });
  const derived = reviseAnalysis(edited, { issues: ['new notice'] });
  assert.equal(reads.mock.callCount(), 0);
  assert.ok(Object.getOwnPropertyDescriptor(edited, 'symbols')?.get);
  assert.notEqual(Object.getOwnPropertyDescriptor(raw, 'symbols')?.get, Object.getOwnPropertyDescriptor(edited, 'symbols')?.get);
  assert.equal(derived.symbols, edited.symbols);
  assert.equal(reads.mock.callCount(), 1);
  assert.equal(raw.symbols[0].name, 'variable');
  assert.deepEqual(derived.symbols, symbols);
  const tiny = parser.analyze('file:///small.c', 'int x;');
  const original = tiny.symbols;
  assert.equal(store.retain(tiny).symbols, original);
});

test('worker bindings read one symbol block and keep shared pages alive after replacing a file', async t => {
  const parser = await create(), folder = mkdtempSync(path.join(tmpdir(), 'dynsight-worker-symbol-blocks-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const store = new WorkerReferences(folder, true);
  const count = 3 * workerSymbolPageSize + 2;
  function revise() {
    const file = store.retain(parser.analyze('file:///symbols.h', Array.from({ length: count }, (_, i) => 'int f' + i + ';').join('\n')));
    return { revised: reviseAnalysis(file, { issues: ['edited'] }), original: new WeakRef(file) };
  }
  const { revised, original } = revise();
  await assertCollected([original], 'the revision retained the original file');
  const bindings = new RelationIndex('bindings'), decoded = revised.symbols;
  bindings.update(revised, decoded);
  store.clear();
  const reads = t.mock.method(fs, 'readSync');
  assert.deepEqual(bindings.symbol(decoded.at(-1)!.id), decoded.at(-1));
  assert.equal(reads.mock.callCount(), 1, 'worker lookup retained the whole decoded table');
  const last = readSymbolPage(revised, 3 * workerSymbolPageSize)!;
  assert.deepEqual(last.map(row => row.name), ['f' + (count - 2), 'f' + (count - 1)]);
  assert.equal(readSymbolPage(revised, 3 * workerSymbolPageSize), last);
  assert.equal(reads.mock.callCount(), 1);
  assert.equal(readSymbolPage(revised, 0)![0].name, 'f0');
  assert.equal(reads.mock.callCount(), 2);
  assert.deepEqual(last, revised.symbols.slice(-2));
});

test('worker source cache evicts old decoded tables by uncompressed size', async t => {
  const parser = await create(), folder = mkdtempSync(path.join(tmpdir(), 'dynsight-worker-eviction-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const store = new WorkerReferences(folder, true);
  const file = store.retain(parser.analyze('file:///saved.h', 'int variable;\n'.repeat(32)));
  const initial = file.symbols;
  for (let i = 0; i < 4; i++) {
    const large = reviseAnalysis(file, { text: String(i).repeat(7 * 1024 ** 2) });
    assert.equal(large.text[0], String(i));
  }
  assert.ok(file.symbols !== initial);
  assert.deepEqual(file.symbols, initial);
});

test('worker source pages preserve guard conditions and quoted and system include paths', async t => {
  const parser = await create(), folder = mkdtempSync(path.join(tmpdir(), 'dynsight-worker-includes-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const store = new WorkerReferences(folder, true);
  const text = '#ifndef HEADER_INCLUDED\n#define HEADER_INCLUDED\n#include "설정/configuration.h"\n' +
    '#include <vendor/board_specific.h>\n/*' + '긴 설명'.repeat(1500) + '*/\n#endif\n';
  const input = () => parser.analyze('file:///config.h', text);
  const expected = input(), file = store.retain(input());
  store.clear();
  assert.equal(file.text, text);
  assert.equal(file.guard?.name, 'HEADER_INCLUDED');
  assert.deepEqual(file.guard, expected.guard);
  assert.deepEqual(file.includes, ['설정/configuration.h', 'vendor/board_specific.h']);
  assert.deepEqual(file.systemIncludes, ['vendor/board_specific.h']);
});

test('collection checks retry when a reference is released after the first GC batch', async () => {
  const held = [{}], ref = new WeakRef(held[0]);
  async function releaseLater() {
    for (let turn = 0; turn < 4; turn++) await new Promise<void>(resolve => setImmediate(resolve));
    held.pop();
  }
  await Promise.all([assertCollected([ref], 'the temporary reference should be released'), releaseLater()]);
});

test('collection checks report a count instead of the retained object on timeout', async () => {
  const held = {}, ref = new WeakRef(held);
  await assert.rejects(assertCollected([ref], 'still live', 0), { code: 'ERR_ASSERTION', actual: 1, expected: 0 });
  assert.ok(ref.deref() === held);
});
