import { inferPointerCalls } from '../src/pointer-targets';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AnalysisWorkBudget } from '../src/analysis-budget';
import { createAnalyzer } from '../src/analyzer';
test('work is cumulative across repeated evaluations of a function', () => {
  const budget = new AnalysisWorkBudget({functionWork:3,projectWork:20});
  assert.equal(budget.consume('run',2),'ok');
  assert.equal(budget.consume('other',1),'ok');
  assert.equal(budget.consume('run',2),'function-limit');
});

test('a larger bounded storage budget retains a 700-slot diagnostic table and late callback',async()=>{
  const parser=await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm','node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const source='typedef void(*CB)(void);void first(void){}void second(void){}struct Diag{CB check;};static struct Diag table[700];void configure(void){'+
    Array.from({length:700},(_,n)=>`table[${n}].check=second;`).join('')+'}void run(void){table[699].check=first;configure();table[699].check();}';
  const raw=parser.analyze('file:///large-diagnostic-table.c',source,true,{expandMacros:false,propagateCallbacks:true});
  const [result]=parser.derive([raw],undefined,undefined,true,{storageLimit:1024});
  assert.deepEqual(result.issues,[]);
  const site=result.references.filter(ref=>ref.kind==='call'&&ref.location.start===source.lastIndexOf('table[699].check()'));
  assert.deepEqual(site.map(ref=>[ref.name,ref.inference?.incomplete]),[['second',false]]);
  const [bounded]=parser.derive([raw],undefined,undefined,true,{storageLimit:256});
  assert.ok(bounded.issues.some(issue=>/mutation limit: 256/.test(issue)),'budget changes must invalidate completed propagation');
});

for (const cyclic of [false, true]) test(
  cyclic ? 'cyclic pointer forwarding reports an incomplete result at the alias work limit'
    : 'repeated pointer forwarding resolves a shared callback without rewalking every path', async () => {
  const parser = await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm', 'node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const depth = cyclic ? 18 : 24;
  const declaration = (n: number) => `static void forward_${n}(struct Ops *a, struct Ops *b)`;
  const prototypes = Array.from({length: depth + 1}, (_, n) => declaration(n) + ';');
  const forwarding = Array.from({length: depth}, (_, n) =>
    `${declaration(n)} { forward_${n + 1}(a, b); forward_${n + 1}(b, a); }`);
  const source = [
    'typedef void (*CB)(void); struct Ops { CB cb; };',
    'static void target(void) {} static struct Ops ops = { target };',
    ...prototypes, 'void start(void) { forward_0(&ops, &ops); }', ...forwarding,
    `${declaration(depth)} { ${cyclic ? 'forward_0(a, b); ' : ''}a->cb(); }`
  ].join('\n');
  const raw = parser.analyze('file:///shared-pointer-forwarding.c', source);
  const independent = parser.analyze('file:///independent-callback.c',
    'typedef void (*CB)(void); static void solo_target(void) {} void solo(void) { CB cb = solo_target; cb(); }');
  const started = process.cpuUsage();
  const [result, separate] = parser.derive([raw, independent]);
  assert.deepEqual(result.references.filter(ref => ref.callKind === 'inferred').map(ref =>
    [ref.name, ref.inference?.incomplete]), [['target', cyclic]]);
  assert.equal(result.issues.some(issue => issue.includes('alias work limit')), cyclic);
  assert.deepEqual(separate.references.filter(ref => ref.callKind === 'inferred' || ref.callKind === 'indirect')
    .map(ref => [ref.name, ref.callKind, ref.inference?.incomplete]), [['solo_target', 'inferred', false]]);
  const cpu = process.cpuUsage(started);
  assert.ok(cpu.user + cpu.system < 2_000_000, 'resolving repeated aliases should take less than two CPU seconds');
});

function deepForwardingSource(result: string, body: string, caller?: string, declarations = '') {
  const depth = 257;
  const declaration = (n: number) => `static ${n === depth ? result : 'void'} forward_${n}(struct Ops *x)`;
  const prototypes = Array.from({length: depth + 1}, (_, n) => declaration(n) + ';');
  const forwarding = Array.from({length: depth}, (_, n) => {
    const call = `forward_${n + 1}(x)`;
    const statement = n === depth - 1 && caller ? caller.replace('CALL', call) : call + ';';
    return `${declaration(n)} { ${statement} ${n === 1 ? 'forward_2(&fallback);' : ''} }`;
  });
  return [
    'typedef void (*CB)(void); struct Ops { CB cb; };',
    'static void target(void) {} static void alternate(void) {}',
    'static struct Ops primary = { target }; static struct Ops fallback = { alternate };',
    declarations,
    ...prototypes, 'void start(void) { forward_0(&primary); }', ...forwarding,
    `${declaration(depth)} { ${body} }`
  ].join('\n');
}

test('alias depth limit retains a later concrete callback and marks its forwarded result incomplete', async () => {
  const parser = await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm', 'node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const source = deepForwardingSource('CB', 'return x->cb;', 'CB cb = CALL; cb();');
  const [result] = parser.derive([parser.analyze('file:///deep-pointer-forwarding.c', source)]);
  const inferred = result.references.filter(ref => ref.callKind === 'inferred');
  assert.deepEqual(inferred.map(ref => [ref.name, ref.inference?.incomplete]), [['alternate', true]]);
  assert.ok(inferred[0].inference?.reasons.some(reason => reason.includes('alias work limit')));
});

for (const [route, write] of [
  ['direct', '*slot = replacement;'],
  ['helper', 'replace(slot);'],
  ['memset', 'memset(slot, 0, sizeof(*slot));']
]) test(`an alias-limited ${route} write preserves the old callback candidate`, async () => {
  const parser = await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm', 'node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const source = deepForwardingSource('CB *', 'return &x->cb;', `CB *slot = CALL; ${write} fallback.cb();`,
    'static void replacement(void) {} static void replace(CB *slot) { *slot = replacement; } extern void *memset(void *, int, unsigned long);');
  const [result] = parser.derive([parser.analyze('file:///deep-pointer-write.c', source)]);
  const inferred = result.references.filter(ref => ref.callKind === 'inferred' && ref.inference?.expression === 'fallback.cb');
  const expected = route === 'memset' ? ['alternate'] : ['alternate', 'replacement'];
  assert.deepEqual(inferred.map(ref => ref.name).sort(), expected);
  assert.ok(inferred.every(ref => ref.inference?.incomplete));
});

test('a project propagation limit does not attach a separate read alias limit to independent callbacks', async () => {
  const parser = await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm', 'node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const source = deepForwardingSource('void', 'saved = x->cb; saved();', undefined, 'static CB saved;');
  const independent = 'typedef void (*CB)(void); static void solo_target(void) {} void solo(void) { CB cb = solo_target; cb(); }';
  const [result, separate] = parser.derive([
    parser.analyze('file:///deep-pointer-saved.c', source), parser.analyze('file:///independent.c', independent)
  ]);
  const alias = result.references.find(ref => ref.callKind === 'inferred' && ref.name === 'alternate');
  const solo = separate.references.find(ref => ref.callKind === 'inferred' && ref.name === 'solo_target');
  assert.ok(alias?.inference?.reasons.some(reason => reason.includes('alias work limit')));
  assert.ok(solo?.inference);
  assert.ok(solo.inference.reasons.some(reason => reason.includes('propagation limit')));
  assert.equal(solo.inference.reasons.some(reason => reason.includes('alias work limit')), false);
});

test('the larger storage budget still reports omitted effects beyond its bound',async()=>{
  const parser=await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm','node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const source='typedef void(*CB)(void);void target(void){}struct Diag{CB check;};static struct Diag table[1025];void configure(void){'+
    Array.from({length:1025},(_,n)=>`table[${n}].check=target;`).join('')+'}void run(void){configure();table[1024].check();}';
  const [result]=parser.derive([parser.analyze('file:///bounded-diagnostic-table.c',source)],undefined,undefined,true,{storageLimit:1024});
  assert.ok(result.issues.some(issue=>/mutation limit: 1024/.test(issue)));
  assert.ok(result.references.some(ref=>ref.callKind==='indirect'&&ref.inference?.incomplete));
});
test('project budget covers many independent functions', () => {
  const budget = new AnalysisWorkBudget({functionWork:10,projectWork:3});
  assert.equal(budget.consume('a',2),'ok');
  assert.equal(budget.consume('b',2),'project-limit');
});
test('progressive batches retain cumulative function guards without starving the next phase', () => {
  const budget = new AnalysisWorkBudget({functionWork:10,projectWork:3}, true);
  assert.equal(budget.consume('macro-a',2,'macros'),'ok');
  assert.equal(budget.consume('macro-b',2,'macros'),'ok');
  assert.equal(budget.consume('callback',2),'ok');
  assert.equal(budget.batches,2);
  assert.equal(budget.consume('macro-a',9,'macros'),'function-limit');
  assert.equal(budget.usage().total,15);
});
test('callback propagation completes after macro work crosses multiple project batches',async()=>{
  const parser=await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm','node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const raw=parser.analyze('file:///batches.c','#define TARGET target\ntypedef void(*CB)(void);void target(void){}void run(void){CB cb=TARGET;cb();}');
  const budget=new AnalysisWorkBudget({functionWork:1000,projectWork:3},true);
  const [result]=parser.derive([raw],undefined,undefined,true,{workBudget:budget});
  assert.ok(budget.usage().macros>3);assert.ok(budget.usage().callbacks>0);
  assert.ok(result.references.some(ref=>ref.callKind==='inferred'&&ref.name==='target'&&ref.inference?.incomplete===false));
  assert.ok(!result.issues.some(issue=>/limit|cancelled/.test(issue)),result.issues.join('\n'));
});
test('hard project exhaustion skips macro environments and reparses in later files',async()=>{
  const parser=await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm','node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const raws=['first','later'].map(name=>parser.analyze(`file:///${name}.c`,'#define CALL target()\nvoid target(void){}void run(void){CALL;}'));
  let environments=0;const laterEvents=raws[1].preprocessor;
  Object.defineProperty(laterEvents,Symbol.iterator,{value:function(){environments++;return Array.prototype[Symbol.iterator].call(this);}});
  let reparses=0;const calls=parser.calls;parser.calls=(...args)=>{reparses++;return calls(...args);};
  const result=parser.derive(raws,undefined,undefined,true,{workLimits:{functionWork:100,projectWork:1}});
  assert.equal(reparses,0,'an exhausted environment must not produce a partial expansion');
  assert.equal(environments,0,'later files must not traverse includes after hard project exhaustion');
  assert.ok(result.every(file=>file.issues.some(issue=>/Macro analysis work limit/.test(issue))));
});
test('work accounting separates macro scans from callback evaluations',()=>{
  const budget=new AnalysisWorkBudget({functionWork:20,projectWork:40});
  budget.consume('run',3,'macros');budget.consume('run',2,'callbacks');budget.consume('other',4,'macros');
  assert.deepEqual(budget.usage('run'),{macros:3,callbacks:2,total:5});
  assert.deepEqual(budget.usage(),{macros:7,callbacks:2,total:9});
});

test('macro scanning does not spend the following callback phase function allowance',()=>{
  const budget=new AnalysisWorkBudget({functionWork:10,projectWork:100});
  assert.equal(budget.consume('run',9,'macros'),'ok');
  assert.equal(budget.consume('run',9,'callbacks'),'ok');
  assert.equal(budget.exhausted('run'),false);
  assert.equal(budget.consume('run',2,'callbacks'),'function-limit');
  assert.equal(budget.exhausted('run'),true);
  assert.deepEqual(budget.usage('run'),{macros:9,callbacks:11,total:20});
});
test('an exhausted body is not repeatedly evaluated while independent callbacks remain',async()=>{
  const parser=await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm','node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const budget=new AnalysisWorkBudget({functionWork:30,projectWork:100000});let exceeded=0;
  const consume=budget.consume.bind(budget);budget.consume=(id,n,phase)=>{const result=consume(id,n,phase);if(result==='function-limit')exceeded++;return result;};
  const source='typedef void(*CB)(void);void target(void){}void busy(CB cb){cb();'+ 'cb=cb;'.repeat(100)+'}void run(void){busy(target);}void good(void){CB cb=target;cb();}';
  const raw=parser.analyze('file:///work.c',source,true,{expandMacros:false,propagateCallbacks:true});
  const [result]=parser.derive([raw],undefined,undefined,true,{workBudget:budget});
  assert.equal(exceeded,1,'the exhausted body must stop spending work');
  const cost=result.callbackDiagnostics?.flatMap(detail=>detail.costs??[]).find(cost=>cost.symbol==='busy');
  assert.equal(cost?.runs,1,'later propagation rounds must not re-run an exhausted function');
  assert.ok(result.references.some(ref=>ref.callKind==='inferred'&&ref.name==='target'));
  assert.ok(result.issues.some(issue=>issue.includes('function work limit')));
});
test('engine retains direct calls and records partial reasons when project work is exhausted',async()=>{
  const parser=await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm','node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const raw=parser.analyze('file:///budget.c','typedef void(*CB)(void);void target(void){}void direct(void){}void run(CB cb){direct();cb();}');
  const [result]=parser.derive([raw],undefined,undefined,true,{workLimits:{functionWork:1,projectWork:1}});
  assert.ok(result.references.some(ref=>ref.kind==='call'&&ref.name==='direct'));
  assert.ok(result.issues.some(issue=>/work limit/.test(issue)));
  assert.ok(result.references.some(ref=>ref.analysis?.status==='work-limit'),'unresolved calls retain the work limit reason');
});
test('one expensive function does not remove an independent callback target',async()=>{
  const parser=await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm','node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const source='typedef void(*CB)(void);void target(void){}void busy(void){int i=0;'+('i=i+1;').repeat(100)+'}void good(void){CB cb=target;cb();}';
  const raw=parser.analyze('file:///independent.c',source,true,{expandMacros:false,propagateCallbacks:true});
  const [result]=parser.derive([raw],undefined,undefined,true,{workLimits:{functionWork:100,projectWork:10000}});
  assert.ok(result.issues.some(issue=>issue.includes('function work limit')));
  assert.ok(result.references.some(ref=>ref.callKind==='inferred'&&ref.name==='target'));
});

test('numeric compensation before a callback getter does not starve callback propagation',async()=>{
  const parser=await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm','node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const source=`typedef void(*CB)(void);void target(void){}struct Ops{CB cb;};
    static struct Ops ops={target};static struct Ops*non_safety_cb;static unsigned volts[200];
    static void get(struct Ops**out){*out=&ops;}void run(void){`+
    Array.from({length:200},(_,n)=>`volts[${n}]=volts[${n}]*2+1;`).join('')+
    'if(!non_safety_cb)get(&non_safety_cb);non_safety_cb->cb();}';
  const raw=parser.analyze('file:///compensation.c',source,true,{expandMacros:false,propagateCallbacks:true});
  const [result]=parser.derive([raw],undefined,undefined,true,{workLimits:{functionWork:600,projectWork:1000000}});
  assert.deepEqual(result.issues,[]);
  assert.ok(result.references.some(ref=>ref.callKind==='inferred'&&ref.name==='target'&&!ref.inference?.incomplete));
});

for (const effect of ['select()', '(selected=1)', 'volts[(selected=1)]', '(get(&non_safety_cb),0)'])
  test(`discarded numeric writes preserve callback dependencies and side effects: ${effect}`,async()=>{
    const parser=await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm','node_modules/tree-sitter-c/tree-sitter-c.wasm');
    const source=`typedef void(*CB)(void);void first(void){}void second(void){}
      struct Ops{CB cb;};static struct Ops ops={second};static struct Ops*non_safety_cb;
      static CB table[2]={first,second};static unsigned selected,volts[2];
      static unsigned select(void){selected=1;return 0;}static void get(struct Ops**out){*out=&ops;}
      void run(void){selected=0;volts[0]=${effect};`+
      (effect.includes('get(')?'non_safety_cb->cb();':'table[selected]();')+'}';
    const raw=parser.analyze('file:///numeric-side-effect.c',source,true,{expandMacros:false,propagateCallbacks:true});
    const [result]=parser.derive([raw]);
    const names=result.references.filter(ref=>ref.callKind==='inferred').map(ref=>ref.name);
    assert.deepEqual([...new Set(names)],['second']);
    assert.ok(result.references.filter(ref=>ref.callKind==='inferred').every(ref=>!ref.inference?.incomplete));
  });

test('photo compensation pattern retains the late callback under the unchanged default work limit',async()=>{
  const parser=await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm','node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const source=`typedef void(*CB)(void);void target(void){}struct Ops{CB cb;};static struct Ops ops={target};
    static unsigned volts[200];void run(void){`+
    Array.from({length:26000},(_,n)=>`volts[${n%200}]=volts[${n%200}]*2+1;`).join('')+'ops.cb();}';
  const raw=parser.analyze('file:///default-compensation.c',source,true,{expandMacros:false,propagateCallbacks:true});
  const budget=new AnalysisWorkBudget();
  const [result]=parser.derive([raw],undefined,undefined,true,{workBudget:budget});
  assert.equal(budget.maximum.functionWork,100000);
  assert.deepEqual(result.issues,[]);
  assert.ok(result.references.some(ref=>ref.callKind==='inferred'&&ref.name==='target'&&!ref.inference?.incomplete));
});

test('numeric compound assignments retain calls that configure callback selection',async()=>{
  const parser=await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm','node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const source='typedef void(*CB)(void);void first(void){}void second(void){}static CB table[2]={first,second};static unsigned selected,voltage;static unsigned select(void){selected=1;return 0;}void run(void){selected=0;voltage+=select();table[selected]();}';
  const raw=parser.analyze('file:///compound-selection.c',source,true,{expandMacros:false,propagateCallbacks:true});
  const [result]=parser.derive([raw]);
  assert.deepEqual([...new Set(result.references.filter(ref=>ref.callKind==='inferred').map(ref=>ref.name))],['second']);
});

test('compensation macros, nested loops and memcpy retain the following callback getter',async()=>{
  const parser=await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm','node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const source=`#define COMPENSATE(x) ((x)=((x)*2+1))
    typedef void(*CB)(void);void target(void){}struct Ops{CB cb;};static struct Ops ops={target};static struct Ops*non_safety_cb;
    static unsigned volts[200],temporary[200];void*memcpy(void*,const void*,unsigned);
    static void get(struct Ops**out){*out=&ops;}void run(void){memcpy(temporary,volts,sizeof(volts));
    for(unsigned i=0;i<4;i++){for(unsigned j=0;j<4;j++){`+
    Array.from({length:1000},(_,n)=>`COMPENSATE(temporary[${n%200}]);`).join('')+
    '}}memcpy(volts,temporary,sizeof(volts));if(!non_safety_cb)get(&non_safety_cb);non_safety_cb->cb();}';
  const [result]=parser.derive([parser.analyze('file:///macro-compensation.c',source)]);
  assert.deepEqual(result.issues,[]);
  assert.ok(result.references.some(ref=>ref.callKind==='inferred'&&ref.name==='target'&&!ref.inference?.incomplete));
});

test('discarded scalar destinations still execute callback selector side effects',async()=>{
  const parser=await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm','node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const source='typedef void(*CB)(void);void first(void){}void second(void){}static CB table[2]={first,second};static unsigned selected,voltage[2];void run(void){selected=0;voltage[(selected=1)]=0;table[selected]();}';
  const [result]=parser.derive([parser.analyze('file:///destination-effect.c',source)]);
  assert.deepEqual([...new Set(result.references.filter(ref=>ref.callKind==='inferred').map(ref=>ref.name))],['second']);
});

test('a single opaque call charges transitive pointer work to its own function', async () => {
  const parser = await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm', 'node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const source = 'typedef void(*CB)(void);void target(void){} struct Links{CB *link[96];};' +
    'static CB cb=target; static struct Links links={{' + '&cb,'.repeat(96) + '}};void opaque(struct Links*);' +
    'void busy(void){opaque(&links);}void good(void){CB local=target;local();}';
  const raw = parser.analyze('file:///fanout.c', source, true, {expandMacros:false,propagateCallbacks:true});
  const budget = new AnalysisWorkBudget({functionWork:64, projectWork:100000}, true);
  const [result] = parser.derive([raw], undefined, undefined, true, {workBudget:budget});
  assert.ok(result.callbackDiagnostics?.some(d => d.symbol === 'busy' && d.message.includes('function work limit')));
  assert.ok(result.references.some(ref => ref.callKind === 'inferred' && ref.name === 'target' && !ref.inference?.incomplete));
});

test('progressive propagation reaches callbacks beyond two million evaluations in one pass', async () => {
  const parser = await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm', 'node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const source = Array.from({ length: 21 }, (_, n) => 'void f' + n + '(void){1;}').join('\n') +
    'void target(void){} void late(void){void(*callback)(void)=target;callback();}';
  const raw = parser.analyze('file:///late.c', source, true, { expandMacros: false, propagateCallbacks: true });
  for (const program of raw.programs!.slice(0, 21)) program.body = Array(96_000).fill(program.body[0]);
  const budget = new AnalysisWorkBudget(undefined, true);
  const [result] = parser.derive([raw], undefined, undefined, true, { workBudget: budget });
  assert.ok(result.references.some(ref => ref.callKind === 'inferred' && ref.name === 'target' && !ref.inference?.incomplete));
  assert.ok(budget.usage().callbacks > 2_000_000);
  assert.deepEqual(result.issues, []);
});

test('large connected analysis reaches the far end of a cyclic chain without dropping callers', async () => {
  const parser = await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm','node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const chain = Array.from({length:21}, (_, i) => 'void step'+i+'(CB f){'+(i ? 'step'+(i-1)+'(f);':'f(); step20(f);')+'}').join('\n');
  const targets = Array.from({length:70}, (_, i) => 'void t'+i+'(void){} void send'+i+'(void){step20(t'+i+');}').join('\n');
  const file = parser.analyze('file:///wide.c','typedef void (*CB)(void);\n'+chain+'\n'+targets);
  const [result] = inferPointerCalls([file], undefined, {}, true, {workBudget:new AnalysisWorkBudget({functionWork:100000,projectWork:100},true)});
  assert.deepEqual(result.issues, []);
  assert.equal(new Set(result.references.filter(r=> r.callKind === 'inferred').map(r=>r.targetId)).size, 70);
});

async function sparseRefs(text:string) {
  const parser = await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm','node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const raw = parser.analyze('file:///fields.c','typedef void (*CB)(void);void first(void){}void other(void){}'+text);
  const [result] = inferPointerCalls([raw],undefined,{},true,{workBudget:new AnalysisWorkBudget({functionWork:100000,projectWork:1},true)});
  assert.deepEqual(result.issues,[]);
  return result.references.filter(r=>r.callKind==='inferred').map(r=>r.name).sort();
}
test('unrelated record fields with the same spelling stay separate through a common unused parameter',async()=>{
  assert.deepEqual(await sparseRefs('struct A{CB run;}; struct B{CB run;};void logp(void*p){} void go(void){struct A a={first}; struct B b={other}; logp(&a); logp(&b); a.run();}'), ['first']);
});
test('a callback written through a pointer to a slot can be read by its caller',async()=>{
  assert.deepEqual(await sparseRefs('void put(CB *p){*p=first;}void go(void){CB fn;put(&fn);fn();}'),['first']);
});
test('aggregate field writes and returns reach a call through a pointer',async()=>{
  assert.deepEqual(await sparseRefs('struct A{CB run;}; CB get(struct A *p){return p->run;} void go(void){struct A a; a.run=first;get(&a)();}'),['first']);
});

test('sparse callback slots survive address escapes and keep same-named locals independent', async () => {
  const parser = await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm','node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const caller = parser.analyze('file:///caller.c',
    'typedef void(*CB)(void);void write_slot(CB*);void second(void){}\n' +
    'void cross(void){static CB cb; write_slot(&cb); cb();}\n' +
    'void isolated(void){CB cb=second; cb();}');
  const callee = parser.analyze('file:///writer.c',
    'typedef void(*CB)(void);void first(void){}\nvoid write_slot(CB *cb){*cb=first;}');
  for (const files of [[caller, callee], [callee, caller]]) {
    const results = inferPointerCalls(files, undefined, {}, true,
      { workBudget: new AnalysisWorkBudget({functionWork:100000,projectWork:1},true) });
    const result = results.find(file => file.uri === caller.uri)!;
    const names = new Map(result.symbols.map(s => [s.id,s.name]));
    assert.deepEqual(result.references.filter(r => r.callKind === 'inferred').map(r => [names.get(r.functionId!),r.name]),
      [['cross','first'],['isolated','second']]);
  }
});
