import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createAnalyzer } from '../src/analyzer';
import { AnalysisWorkBudget } from '../src/analysis-budget';
import { RelationIndex } from '../src/relations';

let analyzer: Awaited<ReturnType<typeof createAnalyzer>>;
before(async () => {
  analyzer = await createAnalyzer(path.resolve('node_modules/web-tree-sitter/web-tree-sitter.wasm'), path.resolve('node_modules/tree-sitter-c/tree-sitter-c.wasm'));
});
function project(source: string) {
  const index = new RelationIndex();
  for (const file of analyzer.derive([analyzer.analyze('file:///callback-index/main.c', source)])) index.update(file);
  return index;
}
function calls(index: RelationIndex) {
  const run = index.symbols().find(symbol => symbol.kind === 'function' && symbol.definition && symbol.name === 'run')!;
  return index.relations(run.id, 'callees');
}
const prelude = 'typedef void(*CB)(void);void foo(void){}void bar(void){}';

function ordered(source: string, functionWork: number, storageLimit?: number) {
  const raw = analyzer.analyze('file:///callback-index/work.c', prelude + source, true, {expandMacros: false, propagateCallbacks: true});
  const workBudget = new AnalysisWorkBudget({functionWork, projectWork: 1_000_000}, true);
  const [result] = analyzer.derive([raw], undefined, undefined, true, {workBudget, storageLimit});
  const run = raw.symbols.find(symbol => symbol.name === 'run' && symbol.definition)!;
  return {result, work: workBudget.usage(run.id).callbacks};
}

test('a declaration without a body stays stable when an unrelated callback changes', () => {
  const {result} = ordered('void external(void);static CB other;void seed(void){other=bar;}' +
    'void run(void){external();' + '1;'.repeat(40) + 'CB local=foo;local();}', 60);
  assert.deepEqual(result.issues, []);
  assert.ok(result.references.some(ref => ref.callKind === 'inferred' && ref.name === 'foo' && !ref.inference?.incomplete));
});

test('new arguments refresh callback consumers without replaying unaffected callers', () => {
  const {result} = ordered('static void accept(CB cb){cb();}' +
    'void run(void){accept(foo);' + '1;'.repeat(40) + 'CB local=foo;local();}void later(void){accept(bar);}', 60);
  assert.deepEqual(result.issues, []);
  const targets = result.references.filter(ref => ref.callKind === 'inferred');
  assert.deepEqual(targets.filter(ref => ref.inference?.expression === 'cb').map(ref => ref.name).sort(), ['bar', 'foo']);
  assert.ok(targets.some(ref => ref.inference?.expression === 'local' && !ref.inference.incomplete));
});

test('a repeated write beyond the same target cap does not exhaust an unchanged reader', () => {
  const functions = Array.from({length: 65}, (_, i) => 'f' + i);
  const {result, work} = ordered('static CB selected;' +
    functions.map(name => `static void ${name}(void){}`).join('') +
    'static void seed(void){' + functions.map(name => `selected=${name};`).join('') + '}' +
    'void run(void){selected();' + '1;'.repeat(800) + 'CB local=foo;local();}void repeat(void){seed();}', 1200);
  assert.deepEqual(result.issues, []);
  assert.ok(work < 1200);
  const selected = result.references.filter(ref => ref.inference?.expression === 'selected');
  assert.equal(selected.filter(ref => ref.callKind === 'inferred').length, 64);
  assert.ok(selected.some(ref => ref.callKind === 'indirect' &&
    ref.inference?.reasons.some(reason => reason.includes('Target limit'))));
  assert.ok(result.references.some(ref => ref.callKind === 'inferred' && ref.name === 'foo' && !ref.inference?.incomplete));
});

test('opaque calls follow external pointers without rereading every numeric array element', () => {
  const {result, work} = ordered('void opaque(void*);static CB selected=foo;' +
    'struct Data{unsigned values[128];CB *next;};static struct Data data={{' + '1,'.repeat(128) + '},&selected};' +
    'void run(void){opaque(&data);selected();CB local=bar;local();}', 160);
  assert.deepEqual(result.issues, []);
  assert.ok(work < 100, 'only pointer-bearing fields can reach other storage');
  assert.deepEqual(result.references.filter(ref => ref.callKind === 'inferred').map(ref => ref.name), ['bar']);
  assert.ok(result.references.some(ref => ref.callKind === 'indirect' && ref.inference?.expression === 'selected'));
});

test('opaque writes to a table traverse outward links without following each element back to itself', () => {
  const {result, work} = ordered('void opaque(void*);static CB linked=foo;' +
    'struct Row{CB cb;CB *link;};static struct Row rows[128]={' + '{foo,0},'.repeat(127) + '{foo,&linked}};' +
    'void run(void){opaque(rows);rows[0].cb();linked();CB independent=bar;independent();}', 500);
  assert.deepEqual(result.issues, []);
  assert.ok(work < 200, `traversing a single outgoing pointer cost ${work} units`);
  assert.deepEqual(result.references.filter(ref => ref.callKind === 'indirect').map(ref => ref.inference?.expression),
    ['rows[0].cb', 'linked']);
  assert.deepEqual(result.references.filter(ref => ref.callKind === 'inferred').map(ref => ref.name), ['bar']);
});

test('a late wildcard link refreshes the entire table traversal', () => {
  const {result} = ordered('void opaque(void*);static CB linked=foo;struct Row{CB *link;};' +
    'static struct Row rows[3]={{0},{0},{0}};void run(void){opaque(rows);linked();CB local=bar;local();}' +
    'void supply(int i){rows[i].link=&linked;}', 1000);
  assert.deepEqual(result.issues, []);
  assert.deepEqual(result.references.filter(ref => ref.callKind === 'indirect' || ref.callKind === 'inferred')
    .map(ref => [ref.callKind, ref.name, ref.inference?.incomplete]),
    [['indirect', 'linked', true], ['inferred', 'bar', false]]);
});

test('one incomplete call traverses shared storage once while preserving its uncertainty', () => {
  const globals = Array.from({length: 30}, (_, n) => `static struct Links *p${n}=&links;`).join('');
  const {result, work} = ordered('static CB selected=foo;struct Links{CB *items[20];};static struct Links links={{' +
    '&selected,'.repeat(20) + '}};' + globals + 'void opaque(void);void busy(void){opaque();' +
    '1;'.repeat(800) + '}void run(void){busy();selected();CB local=bar;local();}', 450);
  assert.deepEqual(result.callbackDiagnostics?.map(d => d.symbol), ['busy']);
  assert.ok(work < 450);
  assert.ok(result.references.some(ref => ref.callKind === 'indirect' && ref.inference?.expression === 'selected'));
  assert.ok(result.references.some(ref => ref.callKind === 'inferred' && ref.name === 'bar' && !ref.inference?.incomplete));
});

test('possible writes to separate arguments keep independent callbacks precise', () => {
  const {result} = ordered('void opaque(void*);void busy(CB *x,CB *y){' + '1;'.repeat(800) +
    'opaque(x);opaque(y);}void run(int i){CB a=foo,b=bar,c=foo,d=bar;busy(i?&a:&b,i?&c:&d);' +
    'a();b();c();d();CB solo=foo;solo();}', 400, 2);
  const solo = result.references.filter(ref => ref.kind === 'call' && ref.inference?.expression === 'solo');
  assert.deepEqual(solo.map(ref => [ref.name, ref.inference?.incomplete]), [['foo', false]]);
  assert.equal(result.references.filter(ref => ref.callKind === 'indirect').length, 4);
});

for (const init of ['={{0},{0}}', '']) test(`a late wildcard pointer invalidates concrete traversal (initializers=${!!init})`, () => {
  const {result} = ordered('void opaque(void*);static CB selected=foo;' +
    `struct Box{CB *link;};static struct Box boxes[2]${init};` +
    'void run(void){opaque(&boxes[0]);selected();}void setup(int i){boxes[i].link=&selected;}', 500);
  assert.deepEqual(result.issues, []);
  assert.ok(result.references.some(ref => ref.callKind === 'indirect' && ref.inference?.expression === 'selected'));
  assert.equal(result.references.some(ref => ref.callKind === 'inferred' && ref.name === 'foo'), false);
});

test('a local wildcard pointer also reaches an uninitialized concrete array element', () => {
  const {result} = ordered('void opaque(void*);struct Box{CB *link;};' +
    'void run(int i){CB selected=foo;struct Box boxes[2];boxes[i].link=&selected;opaque(&boxes[0]);selected();}', 500);
  assert.deepEqual(result.issues, []);
  assert.ok(result.references.some(ref => ref.callKind === 'indirect' && ref.inference?.expression === 'selected'));
  assert.equal(result.references.some(ref => ref.callKind === 'inferred' && ref.name === 'foo'), false);
});

for (const storage of ['local', 'static', 'late']) test(`a wildcard argument follows concrete pointer fields (${storage})`, () => {
  const prefix = storage === 'local' ? '' : 'static ';
  const declarations = prefix + 'CB a=foo,b=bar;' + prefix + 'struct Box boxes[2]' + (storage === 'late' ? ';' : '={{&a},{&b}};');
  const {result} = ordered('void opaque(void*);struct Box{CB *link;};' +
    (storage === 'local' ? 'void run(int i){' + declarations : declarations + 'void run(int i){') +
    'CB independent=foo;opaque(&boxes[i]);a();b();independent();}' +
    (storage === 'late' ? 'void setup(void){boxes[0].link=&a;boxes[1].link=&b;}' : ''), 500);
  assert.deepEqual(result.issues, []);
  assert.deepEqual(result.references.filter(ref => ref.callKind === 'indirect').map(ref => ref.inference?.expression), ['a', 'b']);
  assert.deepEqual(result.references.filter(ref => ref.callKind === 'inferred').map(ref =>
    [ref.inference?.expression, ref.name, ref.inference?.incomplete]), [['independent', 'foo', false]]);
});

test('wildcard traversal respects fixed dimensions and sibling fields', () => {
  const {result} = ordered('void opaque(void*);struct Box{CB *link;};struct Row{struct Box cells[2];CB *other;};' +
    'static CB a=foo,b=bar,c=foo;static struct Row rows[2]={{{{&a},{&a}},&c},{{{&b},{&b}},&c}};' +
    'void run(int i){opaque(&rows[0].cells[i]);a();b();c();}', 500);
  assert.deepEqual(result.issues, []);
  assert.deepEqual(result.references.filter(ref => ref.callKind === 'indirect').map(ref => ref.inference?.expression), ['a']);
  assert.deepEqual(result.references.filter(ref => ref.callKind === 'inferred').map(ref => ref.inference?.expression), ['b', 'c']);
});

test('repeated callback reads reuse region matches until a new overlapping write', () => {
  const {result} = ordered('struct Leaf{CB cb,other;};struct Branch{struct Leaf leaf;};struct Node{struct Branch branch;};' +
    'void opaque(void*);void run(void){struct Node box;opaque(&box.branch.leaf.other);box.branch.leaf.cb=foo;' +
    'box.branch.leaf.cb();'.repeat(64) + 'opaque(&box.branch.leaf);box.branch.leaf.cb();}', 2400);
  assert.deepEqual(result.issues, []);
  assert.equal(result.references.filter(ref => ref.callKind === 'inferred' && ref.name === 'foo' && !ref.inference?.incomplete).length, 64);
  assert.equal(result.references.filter(ref => ref.callKind === 'indirect').length, 1);
});

test('branches preserve untouched callback fields without re-evaluating their effects', () => {
  const fields = Array.from({length: 64}, (_, n) => `CB field${n};`).join('');
  const writes = Array.from({length: 64}, (_, n) => `box.field${n}=foo;`).join('');
  const {result} = ordered(`struct Box{${fields}};static struct Box box;void run(int c){${writes}` +
    'if(c){box.field0=bar;}'.repeat(20) + 'box.field0();box.field63();}', 1000);
  assert.deepEqual(result.issues, []);
  assert.deepEqual(result.references.filter(ref => ref.callKind === 'inferred').map(ref => [ref.inference?.expression, ref.name]).sort(),
    [['box.field0', 'bar'], ['box.field0', 'foo'], ['box.field63', 'foo']]);
});

test('wide branch merges still consume the enclosing function budget even when fields are shared', () => {
  const fields = Array.from({length: 128}, (_, n) => `CB field${n};`).join('');
  const writes = Array.from({length: 128}, (_, n) => `box.field${n}=foo;`).join('');
  const {result} = ordered(`struct Box{${fields}};static struct Box box;void run(int c){${writes}` +
    'if(c){box.field0=foo;}'.repeat(160) + '}void good(void){CB cb=bar;cb();}', 3000);
  assert.ok(result.callbackDiagnostics?.some(d => d.kind === 'work' && d.symbol === 'run'));
  assert.ok(result.references.some(ref => ref.callKind === 'inferred' && ref.name === 'bar' && !ref.inference?.incomplete));
});

test('strong array writes remain current across branches until a later wildcard assignment', () => {
  const writes = Array.from({length: 32}, (_, n) => `box[${n}]=foo;`).join('');
  const {result} = ordered('void opaque(void*);static CB box[32];void run(int i){opaque(box);' +
    writes + 'if(i){box[0]=foo;}'.repeat(20) + 'box[31]();box[i]=bar;box[31]();}', 1100);
  assert.deepEqual(result.issues, []);
  assert.deepEqual(result.references.filter(ref => ref.callKind === 'inferred').map(ref => ref.name).sort(), ['bar', 'foo', 'foo']);
});

test('a wildcard array read uses its own broad value once across all concrete elements', () => {
  const {result} = ordered('static CB table[24]={' + 'foo,'.repeat(24) + '};void run(int i){' +
    'table[i]=bar;'.repeat(12) + 'table[3]();}', 1300);
  assert.deepEqual(result.issues, []);
  assert.deepEqual(result.references.filter(ref => ref.callKind === 'inferred').map(ref => ref.name).sort(), ['bar', 'foo']);
});

for (const variant of ['callee effect', 'returned address', 'wrapper forwarding', 'local alias']) test(`element addresses compose offsets through ${variant}`, () => {
  const helper = variant === 'returned address' ? 'static CB*next(CB*p){return &p[1];}' :
    'static void set(CB*p){p[1]=bar;}' + (variant === 'wrapper forwarding' ? 'static void wrapper(CB*p){set(p);}' : '');
  const invocation = variant === 'returned address' ? '*next(&table[1])=bar;' : variant === 'wrapper forwarding' ? 'wrapper(&table[1]);' :
    variant === 'local alias' ? 'CB*p=&table[1];p[1]=bar;' : 'set(&table[1]);';
  const index = project(prelude + 'static CB table[3]={foo,foo,foo};' + helper + `void run(void){${invocation}table[2]();}`);
  assert.ok(calls(index).some(group => group.callKind === 'inferred' && group.name === 'bar'));
});

for (const variant of ['decay', 'row address', 'whole array address']) test(`real multidimensional arrays keep their dimensions (${variant})`, () => {
  const helper = variant === 'whole array address' ? 'static void set(CB(*p)[2][2]){p[0][1][0]=bar;}' : 'static void set(CB(*p)[2]){p[1][0]=bar;}';
  const invocation = variant === 'whole array address' ? 'set(&table);' : variant === 'row address' ? 'set(&table[0]);' : 'set(table);';
  const index = project(prelude + 'static CB table[2][2]={{foo,foo},{foo,foo}};' + helper + `void run(void){${invocation}table[1][0]();}`);
  assert.ok(calls(index).some(group => group.callKind === 'inferred' && group.name === 'bar'));
});

test('zero indexing a pointer to a scalar callback uses the same storage', () => {
  const index = project(prelude + 'static void set(CB*p){p[0]=bar;}void run(void){CB cb=foo;set(&cb);cb();}');
  assert.ok(calls(index).some(group => group.callKind === 'inferred' && group.name === 'bar'));
});

test('dynamic element addresses retain possible callback writes at known elements', () => {
  const index = project(prelude + 'static CB table[3]={foo,foo,foo};static void set(CB*p){p[1]=bar;}void run(unsigned i){set(&table[i]);table[2]();}');
  assert.ok(calls(index).some(group => group.callKind === 'inferred' && group.name === 'bar'));
  assert.ok(calls(index).some(group => group.callKind === 'inferred' && group.name === 'foo'), 'an unknown offset must not become a definite overwrite');
});

test('opaque helper regions compose element offsets without invalidating neighboring objects', () => {
  const index = project(prelude + 'struct Ops{CB cb;};static struct Ops slots[3]={{foo},{foo},{foo}};void opaque(void*);' +
    'static void clear(struct Ops*p){opaque(&p[1]);}void run(void){clear(&slots[1]);slots[0].cb();slots[2].cb();}');
  const groups = calls(index);
  assert.ok(groups.some(group => group.callKind === 'inferred' && group.sites.some(site => site.inference?.expression === 'slots[0].cb' && !site.inference.incomplete)));
  assert.ok(groups.some(group => group.callKind === 'indirect' && group.sites.some(site => site.inference?.expression === 'slots[2].cb')));
  assert.equal(groups.some(group => group.callKind === 'inferred' && group.sites.some(site => site.kind === 'call' && site.inference?.expression === 'slots[2].cb' && !site.inference.incomplete)), false);
});

for (const order of ['reader-first', 'writer-first']) test(`later wildcard assignments invalidate cached array reads (${order})`, () => {
  const reader = 'void run(void){table[0]();}', writer = 'void set(int i){table[i]=bar;}';
  const index = project(prelude + 'CB table[2]={foo,foo};' +
    (order === 'reader-first' ? reader + writer : writer + reader) + 'void start(void){set(0);run();}');
  assert.deepEqual(calls(index).filter(group => group.callKind === 'inferred').map(group => group.name).sort(), ['bar', 'foo']);
  const target = index.symbols().find(symbol => symbol.kind === 'function' && symbol.definition && symbol.name === 'bar')!;
  assert.deepEqual(index.relations(target.id, 'callers').map(group => group.name), ['run', 'set']);
});

test('late wildcard writes invalidate nested array callback reads', () => {
  const index = project(prelude + 'CB table[2][2]={{foo,foo},{foo,foo}};' +
    'void run(void){table[0][1]();}void set(int i){table[i][1]=bar;}void start(void){set(0);run();}');
  assert.deepEqual(calls(index).filter(group => group.callKind === 'inferred').map(group => group.name).sort(), ['bar', 'foo']);
});

test('many sibling array regions preserve the untouched element callback', () => {
  const count = 128;
  const index = project(prelude + 'struct Object{CB callback;};void opaque(void*);' +
    `static struct Object objects[${count + 1}]={` + Array.from({ length: count + 1 }, () => '{foo}').join(',') + '};' +
    'void run(void){' + Array.from({ length: count }, (_, n) => `opaque(&objects[${n}]);objects[${n}].callback();`).join('') +
    `objects[${count}].callback();}`);
  const inferred = calls(index).filter(group => group.callKind === 'inferred');
  assert.deepEqual(inferred.map(group => group.name), ['foo']);
  assert.equal(inferred[0].sites.length, 1);
  assert.equal(inferred[0].sites[0].inference?.incomplete, false);
  assert.equal(calls(index).filter(group => group.callKind === 'indirect').length, count);
});

test('nested array region matching includes wildcard ancestors without matching sibling fields', () => {
  const index = project(prelude + 'struct Leaf{CB left;CB right;};struct Outer{struct Leaf leaves[2];};void opaque(void*);' +
    'void run(int i){struct Outer objects[2]={{{{foo,bar},{foo,bar}}},{{{foo,bar},{foo,bar}}}};' +
    'opaque(&objects[0].leaves[i].left);objects[0].leaves[1].left();objects[0].leaves[1].right();objects[1].leaves[1].left();}');
  assert.deepEqual(calls(index).filter(group => group.callKind === 'inferred').map(group => group.name).sort(), ['bar', 'foo']);
  assert.equal(calls(index).filter(group => group.callKind === 'indirect').length, 1);
  assert.ok(calls(index).filter(group => group.callKind === 'inferred').every(group => group.sites.every(site => site.inference?.incomplete === false)));
});

test('unrelated heap growth and invalidation do not re-evaluate cached callback readers', () => {
  const fields = Array.from({ length: 257 }, (_, n) => `CB cb${n};`).join('');
  const escapes = Array.from({ length: 257 }, (_, n) => `opaque(&unrelated.cb${n});`).join('');
  const writes = Array.from({ length: 270 }, (_, n) => `bytes[${n}]=0;`).join('');
  const index = project(prelude + `static CB selected=foo,table[1]={foo};static unsigned char bytes[270];
    struct Wide{${fields}};static struct Wide unrelated;void opaque(void*);
    void read_one(void){selected();}void read_array(int i){table[i]();}
    void grow_unrelated(void){${writes}${escapes}}
    void run(void){read_one();read_array(0);grow_unrelated();}`);
  const costs = [...index.files.values()].flatMap(file => file.callbackDiagnostics ?? []).flatMap(detail => detail.costs ?? []);
  for (const name of ['read_one', 'read_array']) {
    const cost = costs.find(cost => cost.symbol === name);
    assert.ok(cost, name);
    assert.equal(cost.runs, 1, name + ' should depend only on the storage it reads');
    assert.ok(cost.cacheHits >= 1, name);
  }
});

test('adding a matching global invalidation still refreshes a cached callback read', () => {
  const index = project(prelude + `struct Ops{CB cb;};static struct Ops source={foo};void opaque(void*);
    void run(void){source.cb();}void clear(void){opaque(&source);}void start(void){clear();run();}`);
  assert.ok(calls(index).some(group => group.callKind === 'indirect'));
  assert.equal(calls(index).some(group => group.callKind === 'inferred' && group.sites.some(site => !site.inference?.incomplete)), false);
});

test('adding another concrete array element refreshes a cached unknown-index read', () => {
  const index = project(prelude + `static CB table[2]={foo};void run(int i){table[i]();}
    void add(void){table[1]=bar;}void start(void){add();run(0);}`);
  assert.deepEqual(calls(index).filter(group => group.callKind === 'inferred').map(group => group.name).sort(), ['bar', 'foo']);
});

test('exporting many regions reads local declarations once per function pass', () => {
  const count = 60;
  const source = prelude + 'void opaque(void*);' + Array.from({length: count}, (_, i) => `static CB slot${i}=bar;`).join('') +
    'void run(void){CB local=foo;' + Array.from({length: count}, (_, i) => `opaque(&slot${i});`).join('') +
    'local();}';
  const raw = analyzer.analyze('file:///callback-index/shared.c', source, true, {expandMacros: false, propagateCallbacks: true});
  const program = raw.programs!.find(p => p.locals.some(q => q.name === 'local'))!;
  const locals = program.locals;
  let reads = 0;
  Object.defineProperty(program, 'locals', {get() { ++reads; return locals; }});
  const [result] = analyzer.derive([raw]);
  assert.ok(result.references.some(ref => ref.name === 'foo' && ref.callKind === 'inferred'));
  assert.ok(reads < count, `local table read ${reads} times while checking exported regions`);
});

test('ordered propagation compares pointer values without serializing each storage path', t => {
  const uri = 'file:///nested/source.c';
  const source = prelude + 'static CB *table[64], a=foo, b=bar;' +
    'void run(int pick){' + Array.from({length: 64}, (_, i) => `table[${i}]=&a;table[${i}]=pick?&a:&b;`).join('') +
    '(*table[7])();}';
  const raw = analyzer.analyze(uri, source, true, {expandMacros: false, propagateCallbacks: true});
  const stringify = JSON.stringify;
  let copies = 0;
  t.mock.method(JSON, 'stringify', (...args: Parameters<typeof stringify>) => {
    const value = stringify(...args);
    if (value?.includes(uri)) copies++;
    return value;
  });
  const [result] = analyzer.derive([raw]);
  const targets = result.references.filter(ref => ref.callKind === 'inferred').map(ref => ref.name);
  assert.deepEqual(targets.sort(), ['bar', 'foo']);
  assert.ok(copies < 32, `created ${copies} serialized values containing source paths`);
});

test('collecting callback parameters does not reload a paged local table for each argument', () => {
  const params = Array.from({length: 32}, (_, n) => 'CB cb' + n);
  const source = prelude + 'static void call(' + params.join(',') + '){cb31();}' +
    'void run(void){call(' + [...params.slice(1).map(() => 'foo'), 'bar'].join(',') + ');}';
  const raw = analyzer.analyze('file:///callback-index/params.c', source, true, {expandMacros:false, propagateCallbacks:true});
  const program = raw.programs!.find(p => p.params.length === params.length)!;
  const locals = program.locals;
  let reads = 0;
  Object.defineProperty(program, 'locals', {get() { reads++; return locals; }});
  const [result] = analyzer.derive([raw]);
  assert.deepEqual(result.references.filter(r => r.callKind === 'inferred').map(r => r.name), ['bar']);
  assert.ok(reads < 12, 'loaded the local table ' + reads + ' times');
});

test('repeated pointer reads observe later callers without losing callback evidence', () => {
  const code = 'struct Slot{CB cb;};static struct Slot a={foo},b={bar};' +
    'static void dispatch(struct Slot *p){p->cb();p->cb();}' +
    'static void relay(struct Slot *p){dispatch(p);}' +
    'void run(void){dispatch(&a);relay(&b);}';
  const {result} = ordered(code, 100_000);
  const calls = result.references.filter(r => r.callKind === 'inferred');
  assert.deepEqual(calls.map(r => r.name).sort(), ['bar','bar','foo','foo']);
  assert.equal(new Set(calls.map(r => r.location.start)).size, 2);
  assert.ok(calls.every(r => r.inference?.evidence.length));
});

test('a late supply changes a forwarded opaque write from definite to possible', () => {
  const depth = 9;
  const declaration = (i: number) => `static void forward_${i}(struct Slot *p)`;
  const source = [
    'struct Slot{CB cb;};static struct Slot one={foo},two={bar};void opaque(void*);',
    ...Array.from({length: depth + 1}, (_, i) => declaration(i) + ';'),
    'void run(void){forward_0(&one);}',
    ...Array.from({length: depth}, (_, i) => `${declaration(i)}{forward_${i + 1}(p);}`),
    `${declaration(depth)}{opaque(p);p->cb();}`,
    'void late(void){forward_0(&two);}'
  ].join('\n');
  const {result} = ordered(source, 100_000);
  assert.deepEqual(result.issues, []);
  const calls = result.references.filter(ref => ref.inference?.expression === 'p->cb');
  assert.deepEqual(calls.filter(r => r.callKind === 'inferred').map(r => r.name).sort(), ['bar', 'foo']);
  assert.ok(calls.some(r => r.callKind === 'indirect'));
  assert.ok(calls.every(r => r.inference?.incomplete && r.inference.reasons.some(reason => reason.includes('may modify'))));
});

test('reusing aliases still charges repeated opaque calls against the function work limit', () => {
  const source = 'struct Slot{CB cb;};static struct Slot object={foo};void opaque(void*);' +
    'static void run(struct Slot *p){' + 'opaque(p);'.repeat(8) + 'p->cb();}void caller(void){run(&object);}';
  const limited = ordered(source, 128);
  assert.ok(limited.work > 128);
  assert.ok(limited.result.issues.some(issue => issue.includes('function work limit')));
  const full = ordered(source, 100_000);
  assert.ok(full.result.issues.every(issue => !issue.includes('function work limit')));
});

test('many reads through a forwarding cycle retain later supplies and the alias warning', () => {
  const depth = 18, reads = 300;
  const name = (n: number) => n === depth ? 'run' : 'forward_' + n;
  const declaration = (n: number) => `static void ${name(n)}(struct Slot *a,struct Slot *b)`;
  const source = [
    'struct Slot{CB cb;};static struct Slot one={foo},two={bar};',
    ...Array.from({length: depth + 1}, (_, n) => declaration(n) + ';'),
    'void entry(void){forward_0(&one,&one);}',
    ...Array.from({length: depth}, (_, n) => `${declaration(n)}{${name(n+1)}(a,b);${name(n+1)}(b,a);}`),
    `${declaration(depth)}{forward_0(a,b);${'a->cb();'.repeat(reads)}}`,
    'void late(void){forward_0(&two,&two);}'
  ].join('\n');
  const started = process.cpuUsage();
  const {result, work} = ordered(source, 10_000_000);
  const cpu = process.cpuUsage(started);
  assert.ok(result.issues.some(issue => issue.includes('alias work limit')));
  assert.ok(work > reads * 4096, 'each traversal must still count against the function budget');
  for (const target of ['foo', 'bar']) {
    const sites = result.references.filter(r => r.callKind === 'inferred' && r.name === target);
    assert.equal(new Set(sites.map(site => site.location.start)).size, reads);
    assert.ok(sites.every(site => site.inference?.incomplete));
  }
  assert.ok(cpu.user + cpu.system < 2_000_000, 'a repeated cycle should take less than two CPU seconds');
});
