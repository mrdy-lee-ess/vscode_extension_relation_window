import assert from 'node:assert/strict';
import { before, test } from 'node:test';
import { createAnalyzer } from '../src/analyzer';
import { derivePrivateEdit, privateFunctionEdit, scalarBodyEdit } from '../src/private-function-edit';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AnalysisCache } from '../src/analysis-cache';
import { FileAnalysis } from '../src/model';
import { fileCounts, flowWeight, ResidentAnalysis } from '../src/resident-analysis';
import { snapshotDependencies } from '../src/snapshot-dependencies';
import { callbackTargetLimit } from '../src/callback-graph';

let parser: Awaited<ReturnType<typeof createAnalyzer>>;
before(async () => { parser = await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm', 'node_modules/tree-sitter-c/tree-sitter-c.wasm'); });
const file = (text: string) => parser.analyze('file:///project/source.c', text, true);
const base = '#include "api.h"\nint original(int x) { return x * 3; }\n';
const prepend = 'static int twice(int x) { return x + x; }\n';
const append = 'static int value(void) { return twice(4); }\n';

test('checks isolated private functions anywhere in a translation unit', () => {
  const changed = file(prepend + base + append);
  assert.deepEqual([...privateFunctionEdit(file(base), changed)!.names].sort(), ['twice','value']);
  assert.deepEqual([...privateFunctionEdit(changed, file(base))!.names].sort(), ['twice','value']);
  const edit = file(prepend.replace('x + x', 'x * 3') + base);
  assert.deepEqual([...privateFunctionEdit(file(prepend + base), edit)!.names], ['twice']);
});

test('rejects changes that can affect a caller, a callback or preprocessing', () => {
  const before = file(base);
  for (const text of [
    base.replace('x * 3','x * 4'),
    '#define TRIPLE 3\n'+base+append,
    base+'static int value(void){return external();}\n',
    base+'static void install(void){slot=handler;}\n',
    base+'static void install(int x){((void(*)(void))x)();}\n',
    base+'static int read(int x){return *(int*)x;}\n',
    base+'void value(void){}\n',
    base+'static int value(void){ return __LINE__; }\n',
    base+'#if FEATURE\nstatic int value(void){return 1;}\n#endif\n',
    base+'static int value(void){ static int n; return ++n; }\n'
  ]) assert.equal(privateFunctionEdit(before,file(text)), undefined,text);
  assert.equal(privateFunctionEdit(file(prepend+base+append),file(prepend.replace('x + x','1')+base+append)),undefined);
});

test('recognizes callback-equivalent arithmetic inside a public function with callers', () => {
  const calculate = (expression: string) => file('int calculate(int x){return '+expression+';}\nint use(void){return calculate(3); }');
  assert.ok(scalarBodyEdit(calculate('x * 10'), calculate('x + 200'), true));
  assert.ok(scalarBodyEdit(calculate('x * 10'), calculate('x + 20'), false));
  assert.ok(scalarBodyEdit(calculate('10'), calculate('2'), true));
  assert.equal(scalarBodyEdit(calculate('10'), calculate('2'), false), undefined);
  assert.equal(scalarBodyEdit(calculate('x'), calculate('12'), true), undefined);
  assert.equal(scalarBodyEdit(calculate('x'), calculate('callback()'), true), undefined);
});

const facts = (f: FileAnalysis) => JSON.parse(JSON.stringify([f.symbols, f.references, f.functionArguments, f.callbackRegistrations, f.issues, f.callbackDiagnostics, f.projectScoped]));
async function compareEdit(oldText: string, newText: string, others: Record<string, string>, shouldReuse: boolean,
  memoryPressure: (reserve?: number) => boolean = () => false, sharedLimit = false) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'dynsight-edit-'));
  const archive = new ResidentAnalysis();
  const parse = (name: string, text: string) => Object.assign(parser.analyze('file:///project/' + name, text, true), { expandMacros: true });
  const before = [parse('source.c', oldText), ...Object.entries(others).map(([name, text]) => parse(name, text))];
  const after = parse('source.c', newText);
  try {
    parser.reset();
    const first = parser.derive(before);
    if (sharedLimit) first[1] = { ...first[1], issues: [callbackTargetLimit] };
    const cache = await AnalysisCache.open(directory, 'test');
    const saved = await cache.save(before.map((raw, i) => ({ raw, derived: first[i], skip: true, expandMacros: true, flowWeight: flowWeight(first[i]) })));
    assert.ok(saved.saved);
    const pins = archive.pin(cache, directory, () => {})!;
    const versions: [string, number, number][] = before.map((f, i) => [f.uri, i, 1]);
    for (let i = 1; i < before.length; i++) {
      const f = before[i];
      archive.files.set(f.uri, { id: i, stamp: 1, counts: fileCounts(f), page: pins.get(f.uri)!, weight: flowWeight(first[i]) });
      archive.dependencies.set(f.uri, snapshotDependencies(f, first[i]));
    }
    parser.reset();
    const result = await derivePrivateEdit(parser, archive, after, versions, true, true, {}, memoryPressure, () => {});
    if (!shouldReuse) { assert.equal(result, undefined); return; }
    assert.ok(result, 'can reuse cached relations when one source differs after restart');
    parser.reset();
    const fresh = parser.derive([after, ...before.slice(1)]);
    if (sharedLimit) fresh[1] = { ...fresh[1], issues: [callbackTargetLimit] };
    assert.deepEqual([result, ...first.slice(1)].map(facts), fresh.map(facts), 'all files match full recomputation');
    assert.equal(flowWeight(result), flowWeight(fresh[0]), 'future runs retain the full solver weight');
    assert.equal(result.text, newText);
    return result;
  } finally {
    parser.reset();
    await archive.clear();
    await rm(directory, { recursive: true, force: true });
  }
}

test('under a shared callback limit only equivalent private edits may reuse other files', async () => {
  const other = { 'independent.c': 'int unrelated(void){return 7;}' };
  const text = 'int calculate(int a){return a + 8;}';
  await compareEdit(text, text + prepend, other, false, undefined, true);
  await compareEdit(text, text.replace('a + 8', 'a - 9'), other, true, undefined, true);
});

test('private edits respect large-source reservations for the previous C file and included headers', async () => {
  const padding = '/*' + 'x'.repeat(2_000_000) + '*/\n';
  const edited = base.replace('* 3', '+ 4');
  for (const isHeader of [true, false]) {
    const prefix = isHeader ? '' : padding;
    const header = (isHeader ? padding : '') + '#define READY 1\n';
    const requested: number[] = [];
    await compareEdit(prefix + base, prefix + edited, { 'api.h': header }, false, (reserve = 0) => {
      if (reserve) requested.push(reserve);
      return reserve > 0;
    });
    assert.deepEqual(requested, [(isHeader ? header : prefix + base).length * 128]);
  }
});

test('reuses an ordinary arithmetic edit in a called function while retaining cross-file callback results', async () => {
  const source = 'int calculate(int a){return a + 8;}\nextern void (*slot)(void); void dispatch(void){slot();}';
  const other = 'void target(void){} void (*slot)(void)=target; int calculate(int); int use(int x){return calculate(x);}';
  const result = await compareEdit(source, source.replace('a + 8','a - 9'), { 'caller.c': other }, true);
  assert.ok(result!.references.some(r => r.name === 'target' && r.targetId));
});

test('isolated private functions preserve the full project and edits of shared inputs fall back', async () => {
  await compareEdit(base, (prepend + base + append).replaceAll('value','private_sum_value').replaceAll('twice','private_twice'), { 'api.h': '#define READY 1\n', 'other.c': 'int separate(void){return 1;}' }, true);
  const shared = '#define PICK(n) target##n\nvoid target1(void); void target2(void); void run(void){PICK(1)();}';
  await compareEdit(shared, shared.replace('PICK(1)()', 'PICK(2)()'), { 'other.c': 'void target1(void){} void target2(void){}' }, false);
});

test('edits an implementation included through a relative parent path by recomputing its consumers', async () => {
  const source = 'int calculate(int a){return a + 8;}';
  await compareEdit(source, source.replace('a + 8', 'a - 9'), { 'sub/caller.c': '#include "../source.c"\nint run(void){return calculate(1);}' }, false);
});

test('rejects edits to shared declarations, storage and callback assignments', async () => {
  const source = 'void target(void){} void (*slot)(void)=target; int state; int public_api(int x){return x + 1;}';
  const consumer = { 'caller.c': 'extern void (*slot)(void); int public_api(int); void caller(void){slot(); public_api(1);}' };
  for (const changed of [source.replace('int public_api(int x)', 'long public_api(long x)'),
    source.replace('int state;', 'int state[3];'), source.replace('=target;', '=0;')]) {
    await compareEdit(source, changed, consumer, false);
  }
  await compareEdit(source, 'static int isolated_edit(void){return 1;}\n' + source, consumer, false);
});
