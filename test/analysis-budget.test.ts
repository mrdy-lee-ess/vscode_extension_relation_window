import { inferPointerCalls } from '../src/pointer-targets';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AnalysisWorkBudget, defaultWorkLimits } from '../src/analysis-budget';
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

test('an alias limit alone can recover an empty pointer member before a full project batch', async () => {
  const parser = await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm', 'node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const source = deepForwardingSource('void', 'x->cb();').replace('forward_2(&fallback);', '');
  const budget = new AnalysisWorkBudget(undefined, true);
  const [result] = parser.derive([parser.analyze('file:///deep-empty.c', source)], undefined, undefined, true, {workBudget: budget});
  assert.ok(budget.usage().callbacks < defaultWorkLimits.projectWork);
  assert.equal(result.callbackFallback?.added, 1);
  assert.deepEqual(result.references.filter(r => r.callKind === 'inferred').map(r => [r.name, r.inference?.incomplete]), [['target', true]]);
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

test('selective callback batches continue only the busy function and leave macro and sparse thresholds unchanged', () => {
  const budget = new AnalysisWorkBudget(undefined, true);
  let checks = 0;
  const allow = () => { checks++; return true; };
  assert.equal(budget.consume('busy', 100_000, 'callbacks', allow), 'ok');
  assert.equal(checks, 0);
  assert.equal(budget.callbackRecovery, undefined);
  assert.equal(budget.consume('busy', 4, 'callbacks', allow), 'ok');
  assert.equal(budget.exhausted('busy'), false);
  assert.equal(budget.consume('busy', 99_996, 'callbacks', allow), 'ok');
  assert.equal(checks, 1);
  assert.equal(budget.consume('busy', 1, 'callbacks', allow), 'ok');
  assert.equal(checks, 2);
  assert.equal(budget.callbackMaximum('busy'), 300_000);
  assert.equal(budget.consume('busy', 100_001, 'macros'), 'function-limit');
  assert.equal(budget.exhausted('busy'), false);
  assert.equal(budget.callbackMaximum('other'), 100_000);
  assert.equal(budget.maximum.functionWork, 100_000);
  assert.deepEqual(budget.callbackRecovery, { functions: 1, batches: 2, work: 100_001 });
  assert.deepEqual(budget.usage('busy'), { callbacks: 200_001, macros: 100_001, total: 300_002 });
});

test('selective callback batches respect explicit limits, non-progressive budgets and unguarded setup work', () => {
  for (const budget of [new AnalysisWorkBudget(), new AnalysisWorkBudget(defaultWorkLimits, true),
    new AnalysisWorkBudget({ ...defaultWorkLimits }, true)]) {
    assert.equal(budget.selective, false);
    assert.equal(budget.consume('busy', 100_001, 'callbacks', () => assert.fail('unexpected batch')), 'function-limit');
    assert.equal(budget.exhausted('busy'), true);
    assert.equal(budget.callbackRecovery, undefined);
  }
  const budget = new AnalysisWorkBudget(undefined, true);
  assert.equal(budget.selective, true);
  assert.equal(budget.consume('setup', 100_001), 'function-limit');
  assert.equal(budget.consume('setup', 1, 'callbacks', () => true), 'function-limit');
  assert.equal(budget.callbackRecovery, undefined);
  assert.equal(budget.consume('body', 100_001, 'callbacks', () => true), 'ok');
  assert.deepEqual(budget.callbackRecovery, { functions: 1, batches: 1, work: 1 });
});

test('a cancelled callback batch never consumes extra work or reports function exhaustion', () => {
  const budget = new AnalysisWorkBudget(undefined, true);
  assert.equal(budget.consume('busy', 100_000), 'ok');
  assert.equal(budget.consume('busy', 4, 'callbacks', () => false), 'stopped');
  assert.equal(budget.exhausted('busy'), false);
  assert.equal(budget.callbackRecovery, undefined);
  assert.equal(budget.usage().callbacks, 100_000);
  assert.equal(budget.callbackMaximum('busy'), 100_000);
});

test('selective callback batches stop at the per-function cap and exclude exhausted functions from recovery', () => {
  const budget = new AnalysisWorkBudget(undefined, true);
  assert.equal(budget.consume('huge', 400_000, 'callbacks', () => true), 'ok');
  assert.deepEqual(budget.callbackRecovery, { functions: 1, batches: 3, work: 300_000 });
  assert.equal(budget.consume('huge', 4, 'callbacks', () => true), 'function-limit');
  assert.equal(budget.exhausted('huge'), true);
  assert.equal(budget.callbackMaximum('huge'), 400_000);
  assert.equal(budget.usage('huge').callbacks, 400_004);
  assert.deepEqual(budget.callbackRecovery, { functions: 0, batches: 3, work: 300_000 });
  assert.equal(budget.consume('other', 100_004, 'callbacks', () => true), 'ok');
});

test('selective callback batches share only actual extra work and keep independent base allowances', () => {
  const budget = new AnalysisWorkBudget(undefined, true);
  const charge = (id: string, units: number) => budget.consume(id, units, 'callbacks', () => true);
  assert.equal(budget.consumeProject(2_000_000), 'ok');
  assert.equal(charge('small', 100_004), 'ok');
  for (const name of ['a', 'b', 'c']) assert.equal(charge(name, 400_000), 'ok');
  assert.equal(charge('last', 199_995), 'ok');
  assert.equal(budget.callbackMaximum('small'), 100_005);
  assert.equal(charge('small', 2), 'function-limit');
  assert.equal(budget.callbackMaximum('small'), 100_005);
  assert.equal(charge('last', 1), 'ok');
  assert.equal(budget.callbackMaximum('small'), 100_005, 'the failure cap remains attached to the original charge');
  assert.equal(charge('last', 1), 'function-limit');
  assert.equal(budget.callbackMaximum('last'), 199_996);
  assert.equal(charge('other', 100_000), 'ok');
  assert.equal(charge('other', 1), 'function-limit');
  assert.equal(budget.projectExhausted, false);
  assert.deepEqual(budget.callbackRecovery, { functions: 3, batches: 11, work: 1_000_000 });
});

test('default propagation reaches a late callback in place and still honors an explicit budget on the same input', async () => {
  const parser = await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm', 'node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const raw = parser.analyze('file:///late-batch.c',
    'typedef void(*CB)(void);void target(void){}void busy(void){1;CB cb=target;cb();}',
    true, { expandMacros: false, propagateCallbacks: true });
  const id = raw.symbols.find(symbol => symbol.name === 'busy')!.id;
  const busy = raw.programs!.find(program => program.id === id)!;
  busy.body = Array(100_000).fill(busy.body[0]).concat(busy.body.slice(1));
  const budget = new AnalysisWorkBudget(undefined, true);
  const [result] = parser.derive([raw], undefined, undefined, true, { workBudget: budget });
  assert.deepEqual(result.issues, []);
  assert.deepEqual(result.references.filter(ref => ref.callKind === 'inferred').map(ref =>
    [ref.name, ref.inference?.incomplete]), [['target', false]]);
  const work = budget.usage(id).callbacks;
  assert.ok(work > 100_000 && work < 101_000, 'the first 100,000 expressions must not be replayed');
  assert.deepEqual(budget.callbackRecovery, { functions: 1, batches: 1, work: work - 100_000 });
  const [bounded] = parser.derive([raw], undefined, undefined, true, { workLimits: { ...defaultWorkLimits } });
  assert.ok(bounded.issues.some(issue => issue.includes('function work limit')));

  const explicit = new AnalysisWorkBudget({ ...defaultWorkLimits, functionWork: 200_000 }, true);
  const [wide] = parser.derive([raw], undefined, undefined, true, { workBudget: explicit });
  assert.deepEqual(wide.issues, []);
  assert.equal(explicit.callbackRecovery, undefined);
  let recovery;
  const [restored] = parser.derive([raw], undefined, undefined, true, {
    onProgress: progress => { if (progress.outcome === 'completed') recovery = progress.callbackRecovery; }
  });
  assert.deepEqual(restored.issues, []);
  assert.deepEqual(recovery, budget.callbackRecovery, 'custom success must not hide the default continuation');
  const [fixed] = parser.derive([raw], undefined, undefined, true, { workBudget: new AnalysisWorkBudget(defaultWorkLimits, true) });
  assert.ok(fixed.issues.some(issue => issue.includes('function work limit')));
});

test('a failed continuation reports the effective callback cap and preserves independent targets', async () => {
  const parser = await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm', 'node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const raw = parser.analyze('file:///hard-batch.c',
    'typedef void(*CB)(void);void target(void){}void busy(void){1;1;}void good(void){CB cb=target;cb();}',
    true, { expandMacros: false, propagateCallbacks: true });
  const id = raw.symbols.find(symbol => symbol.name === 'busy')!.id;
  const budget = new AnalysisWorkBudget(undefined, true);
  assert.equal(budget.consume(id, 399_999, 'callbacks', () => true), 'ok');
  const stages = new Set<string>();
  const [result] = parser.derive([raw], undefined, undefined, true, {
    workBudget: budget, onProgress: p => stages.add(p.stage)
  });
  assert.equal(stages.has('candidates'), false, 'no indirect call depends on the stopped function');
  const detail = result.callbackDiagnostics?.find(d => d.symbol === 'busy' && d.message.includes('function work limit'));
  assert.equal(detail?.work?.limits.functionWork, 400_000);
  assert.equal(detail?.work?.scope.callbacks, 400_001);
  assert.deepEqual(budget.callbackRecovery, { functions: 0, batches: 3, work: 300_000 });
  assert.ok(result.references.some(ref => ref.callKind === 'inferred' && ref.name === 'target' && !ref.inference?.incomplete));
});

test('memory pressure at the continuation boundary stops propagation without adding a work limit', async () => {
  const parser = await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm', 'node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const raw = parser.analyze('file:///memory-batch.c',
    'typedef void(*CB)(void);void busy(CB cb){cb();}', true, { expandMacros: false, propagateCallbacks: true });
  const id = raw.symbols.find(symbol => symbol.name === 'busy')!.id;
  const budget = new AnalysisWorkBudget(undefined, true);
  budget.consume(id, 100_000);
  let pressure = false;
  const [result] = parser.derive([raw], () => pressure, undefined, true, {
    workBudget: budget, onProgress: value => { if (value.stage === 'propagation' && value.symbol === 'busy') pressure = true; }
  });
  assert.ok(result.callbackDiagnostics?.some(detail => detail.kind === 'memory'));
  assert.ok(!result.issues.some(issue => issue.includes('work limit')));
  assert.equal(budget.exhausted(id), false);
  assert.equal(budget.callbackRecovery, undefined);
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

  const progressive = new AnalysisWorkBudget(undefined, true);
  const id = raw.symbols.find(symbol => symbol.name === 'busy')!.id;
  progressive.consume(id, 99_936);
  const [continued] = parser.derive([raw], undefined, undefined, true, {workBudget: progressive});
  assert.ok(!continued.issues.some(issue => issue.includes('work limit')), continued.issues.join('\n'));
  assert.equal(progressive.callbackRecovery?.functions, 1);
  assert.equal(progressive.callbackRecovery?.work, progressive.usage(id).callbacks - 100_000);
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

test('a stopped consumer can still see new supplies for the same pointer member after convergence', async()=>{
  const parser=await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm','node_modules/tree-sitter-c/tree-sitter-c.wasm');
  for(const mutation of ['', 'p->fn=other;', 'p=&otherObj;']){
    // Exhaust the first visit after observing the call. A rebound pointer
    // no longer needs another visit when a supply arrives for the old one.
    const text='typedef void(*CB)(void);static void late(void){}static void other(void){}struct N{CB fn;};'+
      'static struct N obj={late},otherObj={other};static void run(struct N*p){1;'+mutation+'p->fn();'+'1;'.repeat(14)+'}void feed(void){run(&obj);}';
    const raw=parser.analyze('file:///late-field.c',text,true,{expandMacros:false,propagateCallbacks:true});
    const id=raw.symbols.find(s=>s.name==='run')!.id;
    const budget=new AnalysisWorkBudget(undefined,true);
    budget.consume(id,100_000);
    budget.consume(id,299_988,'callbacks',()=>true);
    const [file]=parser.derive([raw],undefined,undefined,true,{workBudget:budget});
    assert.ok(budget.exhausted(id));
    const candidates=file.references.filter(r=>r.callKind==='inferred');
    assert.deepEqual(candidates.map(r=>r.name),[mutation?'other':'late']);
    assert.ok(candidates.every(r=>r.inference?.incomplete));
    assert.ok(file.references.some(r=>r.callKind==='indirect'));
  }
});

test('a late supply reruns only the consumers that read that parameter', async () => {
  const parser = await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm', 'node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const raw = parser.analyze('file:///parameter-reads.c', `
    typedef void (*CB)(void);
    struct Ops { CB cb; };
    static void late(void) {} static void local(void) {}
    static struct Ops object = { late };
    static void ignored(struct Ops *unused) { ${'1;'.repeat(100)} CB fn=local; fn(); }
    static void direct(struct Ops *p) { p->cb(); }
    static void copy(struct Ops v) { v.cb(); }
    static void relay(struct Ops *p) { direct(p); }
    void start(void) { ignored(&object); relay(&object); copy(object); }
  `, true, {expandMacros:false, propagateCallbacks:true});
  const budget = new AnalysisWorkBudget(undefined, true);
  const [result] = parser.derive([raw], undefined, undefined, true, {workBudget:budget});
  const names = new Map(raw.symbols.map(s => [s.id,s.name]));
  assert.deepEqual(result.references.filter(r => r.callKind === 'inferred')
    .map(r => [names.get(r.functionId!),r.name]), [['ignored','local'], ['direct','late'], ['copy','late']]);
  const used = budget.usage(raw.symbols.find(s => s.name === 'ignored')!.id).callbacks;
  assert.ok(used >= 100 && used < 200, 'the independent body ran more than once, work=' + used);
});

test('a second caller follows a shared pointer table without rescanning its duplicate links', async () => {
  const parser = await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm', 'node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const raw = parser.analyze('file:///stable-links.c', `
    typedef void (*CB)(void); static void target(void){}
    static CB selected=target; struct Row { CB *link; };
    static struct Row rows[64]={${Array(64).fill('{&selected}').join(',')}};
    extern void opaque(void *);
    void first(void){ opaque(rows); }
    void second(void){ opaque(rows); selected(); }
  `, true, {expandMacros:false, propagateCallbacks:true});
  const budget = new AnalysisWorkBudget(undefined,true);
  const [file] = parser.derive([raw], undefined, undefined, true, {workBudget:budget});
  assert.ok(file.references.some(r => r.callKind === 'indirect' && r.inference?.expression === 'selected'));
  const work = budget.usage(raw.symbols.find(s => s.name === 'second')!.id).callbacks;
  // Keep the 64 logical pointer edges in the safety budget, but avoid
  // another 64 field lookups, wildcard scans and candidate unions.
  assert.ok(work >= 64 && work < 96, 'unexpected shared graph work=' + work);
});

test('a new link updates shared readers while local replacements and clears still mask it', async () => {
  const parser = await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm', 'node_modules/tree-sitter-c/tree-sitter-c.wasm');
  for (const mutation of ['', 'row.link=&a;', 'memset(&row,0,sizeof(row));', 'opaque(&row); b=other; memset(&row,0,sizeof(row));']) {
    const raw = parser.analyze('file:///changed-links.c', `
      typedef void (*CB)(void); static void first(void){} static void other(void){}
      static CB a=first,b=other; struct Row { CB *link; }; static struct Row row={&a};
      extern void opaque(void *); extern void *memset(void *,int,unsigned);
      void warm(void){ opaque(&row); }
      void reader(void){ b=other; ${mutation} opaque(&row); b(); }
      void late(void){ row.link=&b; }
    `, true, {expandMacros:false, propagateCallbacks:true});
    const [file] = parser.derive([raw], undefined, undefined, true, {workBudget:new AnalysisWorkBudget(undefined,true)});
    assert.deepEqual(file.references.filter(r => r.callKind === 'inferred' || r.callKind === 'indirect')
      .map(r => [r.callKind,r.name,r.inference?.incomplete]),
      mutation ? [['inferred','other',false]] : [['indirect','b',true]], mutation);
  }
});

test('passing pointers to independent helpers keeps the cached chain for a repeated field read', async () => {
  const parser = await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm', 'node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const helpers = Array.from({length:35}, (_, i) => `static void other${i}(struct Ops *p){}`);
  const links = Array.from({length:75}, (_, i) => `static void fn${i}(struct Ops *p){fn${i+1}(p);}`);
  const raw = parser.analyze('file:///repeated-supply.c', `
    typedef void (*CB)(void); static void first(void){} struct Ops{ CB cb; }; static struct Ops obj={first};
    ${helpers.join('\n')}
    ${Array.from({length:76}, (_, i) => `static void fn${i}(struct Ops *p);`).join('\n')}
    void begin(void){ fn0(&obj); }
    ${links.join('\n')}
    static void fn75(struct Ops *p){ ${helpers.map((_, i) => `p->cb(); other${i}(p);`).join('\n')} }
  `, true, {expandMacros:false, propagateCallbacks:true});
  const budget = new AnalysisWorkBudget(undefined, true);
  const [file] = parser.derive([raw], undefined, undefined, true, { workBudget:budget });
  const targets = file.references.filter(r => r.callKind === 'inferred');
  assert.equal(targets.length, helpers.length);
  assert.ok(targets.every(r => r.name === 'first' && !r.inference?.incomplete));
  const work = budget.usage(raw.symbols.find(s => s.name === 'fn75' && s.definition)!.id).callbacks;
  assert.ok(work < 800, 'unrelated supplies caused repeated traversal, work=' + work);
});

test('a recursive supply refreshes the second read in the same bounded visit', async () => {
  const parser = await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm', 'node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const source = `
    typedef void (*CB)(void); static void first(void){} static void late(void){}
    struct Ops{ CB cb; }; static struct Ops a={first}, b={late};
    static void read_cb(struct Ops *p);
    void start(void){ read_cb(&a); }
    static void read_cb(struct Ops *p){ p->cb(); read_cb(&b); p->cb(); ${'1;'.repeat(150)} }
  `;
  const raw = parser.analyze('file:///recursive-supply.c', source, true, {expandMacros:false, propagateCallbacks:true});
  const budget = new AnalysisWorkBudget({functionWork:100, projectWork:10_000}, true);
  const [file] = parser.derive([raw], undefined, undefined, true, {workBudget:budget});
  const at = (start: number) => file.references.filter(r => r.location.start === start && r.callKind === 'inferred').map(r => r.name);
  assert.deepEqual(at(source.indexOf('p->cb')), ['first']);
  assert.deepEqual(at(source.lastIndexOf('p->cb')), ['first','late']);
  assert.ok(file.issues.some(r => r.includes('function work limit')));
});

test('a discarded return does not replay the caller, but later effects still reach it', async () => {
  const parser = await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm', 'node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const raw = parser.analyze('file:///discarded-return.c', `
    typedef void (*CB)(void); static void first(void){} static void other(void){}
    static CB saved=first; static CB provide(void); static CB change(void);
    void unused(void){ ${'1;'.repeat(100)} provide(); }
    void consumed(void){ CB fn=provide(); fn(); }
    void written(void){ change(); saved(); }
    static CB provide(void){ return first; }
    static CB change(void){ saved=other; return first; }
  `, true, {expandMacros:false, propagateCallbacks:true});
  const budget = new AnalysisWorkBudget(undefined,true);
  const [file] = parser.derive([raw], undefined, undefined, true, {workBudget:budget});
  assert.deepEqual(file.references.filter(r => r.callKind === 'inferred').map(r => [r.inference?.expression,r.name]),
    [['fn','first'],['saved','other']]);
  const work = budget.usage(raw.symbols.find(s => s.name === 'unused')!.id).callbacks;
  assert.ok(work >= 100 && work < 200, 'caller replayed for an unused return, work=' + work);
});

for (const large of [false, true]) for (const stop of ['none','memory','cancelled','explicit'] as const) test(
  `callback candidate continuation ${large ? 'after' : 'before'} a full project batch · ${stop}`, async () => {
  const parser = await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm','node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const source = [
    'typedef void (*CB)(void); static void hit(void){} static void stale(void){}',
    'void independent(void){ CB fn=stale; fn=hit; fn(); }',
    'void busy(void){ 1; 1; CB cb=hit; cb(); }',
    'void missing(CB maybe){ 1; 1; maybe(); }'
  ].join('\n');
  const raw = parser.analyze('file:///candidates.c',source,true,{expandMacros:false,propagateCallbacks:true});
  const budget = new AnalysisWorkBudget(stop === 'explicit' ? defaultWorkLimits : undefined,true);
  if (large) budget.consumeProject(defaultWorkLimits.projectWork,'callbacks');
  for (const name of ['busy', 'missing']) {
    const id = raw.symbols.find(symbol => symbol.name === name)!.id;
    budget.consume(id,100_000);
    if (budget.selective) budget.consume(id,299_999,'callbacks',()=>true);
  }
  let started = false;
  const [file] = parser.derive([raw], () => started && stop === 'memory', undefined, true, {
    workBudget:budget, shouldCancel: () => started && stop === 'cancelled',
    onProgress: p => { if (p.stage === 'candidates') started = true; }
  });
  assert.equal(started, stop !== 'explicit');
  if (!large) assert.ok(budget.usage().callbacks < defaultWorkLimits.projectWork);
  assert.equal(budget.usage(raw.symbols.find(s => s.name === 'busy')!.id).callbacks, stop === 'explicit' ? 100_001 : 400_001);
  const at = (expr:string) => file.references.filter(ref => ref.location.start === source.indexOf(expr) && ref.kind === 'call');
  assert.deepEqual(at('fn()').map(r=>[r.name,r.inference?.incomplete]),[['hit',false]]);
  assert.ok(file.callbackDiagnostics?.some(d=>d.kind==='work'));
  assert.ok(at('maybe()').some(r=>r.callKind==='indirect' && r.inference?.incomplete));
  if (stop !== 'none') {
    assert.equal(file.callbackFallback,undefined);
    assert.ok(!at('cb()').some(r=>r.callKind==='inferred'));
    if (stop !== 'explicit') assert.ok(file.callbackDiagnostics?.some(d=>d.kind===stop));
    return;
  }
  assert.deepEqual(file.callbackFallback,{sites:2,withTargets:1,added:1});
  assert.ok(at('cb()').some(r=>r.callKind==='indirect' && r.inference?.incomplete));
  const hit = at('cb()').find(r=>r.callKind==='inferred');
  assert.equal(hit?.name,'hit');
  assert.ok(hit?.inference?.incomplete && hit.inference.reasons?.some(s=>s.includes('Flow-insensitive')));
});

async function limitedCaller(source:string,used = 399_999) {
  const parser = await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm','node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const raw = parser.analyze('file:///supplies.c',
    'typedef void (*CB)(void); static void hit(void){} static void stale(void){}\n'+source,
    true,{expandMacros:true,propagateCallbacks:true});
  const budget = new AnalysisWorkBudget(undefined,true);
  budget.consumeProject(defaultWorkLimits.projectWork,'callbacks');
  budget.consume(raw.symbols.find(symbol=>symbol.name==='busy')!.id,used,'callbacks',()=>true);
  return parser.derive([raw],undefined,undefined,true,{workBudget:budget})[0];
}

test('candidate continuation identifies a write skipped by a helper without joining unrelated opaque writes', async () => {
  const file = await limitedCaller(`
    CB global; void busy(void){1;1;global=hit;}
    void opaque(CB *); void use(void){busy();global();}
    void other(void){CB x=stale;opaque(&x);x();}
  `);
  const found = file.references.filter(r=>r.callKind==='inferred');
  assert.ok(found.some(r=>r.name==='hit' && r.inference?.expression==='global' && r.inference.incomplete));
  assert.ok(!found.some(r=>r.inference?.expression==='x' && r.inference.reasons.some(s=>s.includes('Flow-insensitive'))));
});

test('candidate continuation preserves an ordered callback argument that had an earlier assignment', async () => {
  const file = await limitedCaller('void take(CB fn);void busy(void){CB cb=stale;cb=hit;take(cb);cb();'+'1;'.repeat(48)+'}',399_985);
  assert.ok(file.callbackFallback);
  assert.deepEqual(file.functionArguments?.filter(row=>row.argument?.callee==='take').map(row=>row.name),['hit']);
  assert.deepEqual(file.references.filter(r=>r.callKind==='inferred').map(r=>r.name),['hit']);
});

test('candidate continuation counts nested and macro-expanded callbacks at the same offset separately',async()=>{
  for (const body of [
    'typedef CB(*Factory)(void); CB factory(void); void busy(void){1;1; Factory p=factory; p()();}',
    '#define DO() cb();maybe()\nvoid busy(CB maybe){1;1; CB cb=hit; DO();}'
  ]) {
    const file=await limitedCaller(body);
    assert.deepEqual(file.callbackFallback,{sites:2,withTargets:1,added:1},body);
  }
});

test('candidate continuation never revives a callback cleared before reaching the limit', async () => {
  const file=await limitedCaller('void busy(void){CB cb=stale;cb=0;if(cb)cb();'+'1;'.repeat(48)+'}',399_973);
  assert.ok(file.references.some(r=>r.callKind==='indirect' && r.inference?.reasons.some(s=>s.includes('null'))));
  assert.equal(file.references.some(r=>r.callKind==='inferred'),false);
});

test('candidate continuation honors memory pressure while assembling the published results',async()=>{
  const parser=await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm','node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const raw=parser.analyze('file:///late-stop.c','typedef void (*CB)(void);void hit(void){}void busy(){1;1;CB cb=hit;cb();}');
  const workBudget=new AnalysisWorkBudget(undefined,true);
  workBudget.consumeProject(defaultWorkLimits.projectWork,'callbacks');
  workBudget.consume(raw.symbols.find(s=>s.name==='busy')!.id,399_999,'callbacks',()=>true);
  let started=false, files=0;
  const [file]=parser.derive([raw],()=>files>=2,undefined,true,{workBudget,
    onProgress:p=>{if(p.stage==='candidates')started=true;}, onFileProgress:()=>{if(started)files++;}});
  assert.ok(file.issues.some(i=>i.includes('memory budget')));
  assert.equal(file.callbackFallback,undefined);
  assert.equal(file.references.some(r=>r.callKind==='inferred'),false);
});

test('candidate continuation recovers a late loop supply even with an initially null target',async()=>{
  const slots=Array.from({length:16},(_,i)=>'c'+i+'='+(i===15?'hit':'0')).join(',');
  const moves=Array.from({length:15},(_,i)=>'c'+i+'=c'+(i+1)+';').join('');
  const file=await limitedCaller('void busy(int again){CB '+slots+';while(again){'+moves+'}c0();}',0);
  assert.ok(file.issues.some(i=>i.includes('loop propagation')));
  assert.ok(file.references.some(r=>r.name==='hit'&&r.callKind==='inferred'&&r.inference?.incomplete));
});

test('candidate continuation traces a skipped write back through an output parameter',async()=>{
  const file=await limitedCaller('void busy(CB *out){1;1;*out=hit;}void use(void){CB x=0;busy(&x);x();}');
  assert.ok(file.references.some(r=>r.callKind==='inferred'&&r.name==='hit'&&r.inference?.expression==='x'));
});

test('candidate continuation traces a skipped indirect supply into its receiver',async()=>{
  const file=await limitedCaller('void use(CB cb){cb();}void busy(void){1;1;void(*fn)(CB)=use;fn(hit);}');
  assert.ok(file.references.some(r=>r.callKind==='inferred'&&r.name==='use'&&r.inference?.expression==='fn'));
  assert.ok(file.references.some(r=>r.callKind==='inferred'&&r.name==='hit'&&r.inference?.expression==='cb'));
});

test('an independent callback supplied to a queue receiver keeps its own candidate', async () => {
  const file=await limitedCaller(`
    static int q; struct Msg {CB run;};
    void post(void){struct Msg m;m.run=hit;xQueueSend(q,&m,0);}
    void busy(CB cb){1;1;cb();}
    void receive(void){struct Msg msg;xQueueReceive(q,&msg,0);busy(msg.run);}
    void other(void){busy(stale);}
  `);
  const targets=file.references.filter(r=>r.callKind==='inferred' && r.inference?.expression==='cb');
  assert.deepEqual(targets.map(r=>r.name).sort(),['hit','stale']);
  assert.ok(targets.find(r=>r.name==='hit')?.inference?.evidence.some(frame=>/xQueueSend/.test(frame.reason)));
  assert.equal(file.callbackFallback?.added,1);
});

test('a cleared callback argument cannot supply an earlier target to another function',async()=>{
  for(const other of ['', 'void other(void){take(hit);}']) {
    const file = await limitedCaller('static void take(CB fn){if(fn)fn();}void busy(void){CB cb=stale;cb=0;take(cb);'+'1;'.repeat(48)+'}'+other,399_973);
    const calls = file.references.filter(r=>r.callKind==='inferred').map(r=>r.name);
    const args = (file.functionArguments??[]).filter(r=>r.argument?.callee==='take').map(r=>r.name);
    assert.deepEqual({calls,args},other ? {calls:['hit'],args:['hit']} : {calls:[],args:[]});
  }
});

test('candidate argument recovery preserves distinct macro alternatives at one source location', async()=>{
  const file = await limitedCaller('#if ENABLED\n#define INIT stale\n#else\n#define INIT hit\n#endif\nvoid take(CB fn); void busy(void){CB cb=INIT; take(cb);cb();}',399_990);
  assert.deepEqual(file.functionArguments?.filter(r=>r.argument?.callee==='take').map(r=>r.name).sort(),['hit','stale']);
});

test('an indirect supply reaches an unsupplied member or a forwarded formal argument',async()=>{
  for(const body of [
    'struct Msg {CB cb;};void use(struct Msg*m){m->cb();}void busy(void){1;1;struct Msg m={hit};void(*fn)(struct Msg*)=use;fn(&m);}',
    'void use(CB cb){cb();}void wrap(CB cb){use(cb);}void busy(void){1;1;void(*fn)(CB)=wrap;fn(hit);}'
  ]) {
    const file=await limitedCaller(body);
    assert.ok(file.references.some(r=>r.callKind==='inferred'&&r.name==='hit'&&r.inference?.incomplete),body);
  }
});

test('macro calls sharing a target keep both queue evidence and an independent candidate',async()=>{
  const file=await limitedCaller(`static int q;struct Msg {CB run;};void post(void){struct Msg m;m.run=hit;xQueueSend(q,&m,0);}
#define CALL() msg.run(); cb()
void busy(void){1;1;struct Msg msg;xQueueReceive(q,&msg,0); CB cb=hit; CALL();}`);
  const targets=file.references.filter(r=>r.callKind==='inferred'&&r.name==='hit');
  assert.deepEqual(targets.map(r=>r.inference!.expression.replaceAll(' ','')).sort(),['cb','msg.run']);
  assert.ok(targets.some(r=>r.inference?.evidence.some(frame=>/xQueueSend/.test(frame.reason))));
});

test('forwarded pointer parameters do not consume the alias cap twice for one object',async()=>{
  const parser = await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm','node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const source = 'typedef void (*CB)(void); struct Ops {CB cb;}; static void hit(void){} static struct Ops table={hit};'+
    'static void dispatch(void *p){ ((struct Ops*)p)->cb(); }'+
    Array.from({length:9},(_,i)=>'static void mid'+i+'(void *p){dispatch(p);}'+
      Array.from({length:9},(_,j)=>'static void forward'+i+'_'+j+'(void *p){mid'+i+'(p);}'+
        'void start'+i+'_'+j+'(void){forward'+i+'_'+j+'(&table);}').join('')).join('');
  const [file] = parser.derive([parser.analyze('file:///fan-in.c',source)]);
  const targets = file.references.filter(ref=>ref.callKind==='inferred');
  assert.deepEqual(targets.map(ref=>ref.name),['hit']);
  assert.equal(targets[0].inference?.incomplete,false);
});

const slowChain='static CB chain[18];'+Array.from({length:17},(_,i)=>
  'void step'+i+'(void){chain['+i+']=chain['+(i+1)+'];}').join('')+'void setup(void){chain[17]=hit;}';

test('a separate propagation limit still permits a single skipped callback candidate',async()=>{
  const file=await limitedCaller('static CB cb; void busy(void){1;1;cb=hit;}void invoke(void){cb();}'+slowChain);
  assert.ok(file.issues.some(s=>s.startsWith('Callback propagation limit')));
  const calls=file.references.filter(r=>r.callKind==='inferred');
  assert.deepEqual(calls.map(r=>r.name),['hit']);
  assert.ok(calls[0].inference?.incomplete && calls[0].inference.reasons.some(r=>r.includes('Flow-insensitive')));
  assert.ok(file.references.some(r=>r.callKind==='indirect'));
});

test('a project propagation stop cannot select competing assignments or bypass an explicit clear',async()=>{
  for(const source of [
    'static CB cb; void busy(void){1;1;cb=hit;cb=0;}void invoke(void){cb();}',
    'static CB cb; void busy(void){1;1;cb=hit;CB *p=&cb;*p=0;}void invoke(void){cb();}',
    'static CB cb; void busy(void){1;1;cb=hit;cb=stale;}void invoke(void){cb();}',
    'static CB cb; void busy(void){1;1;cb=hit;}void invoke(void){cb=0;cb();}'
  ]) {
    const file=await limitedCaller(source+slowChain);
    assert.ok(file.issues.some(s=>s.startsWith('Callback propagation limit')));
    assert.deepEqual(file.references.filter(r=>r.callKind==='inferred').map(r=>r.name),[]);
  }
});

test('two cached tables reaching one destination expand the shared region only once per walk',async()=>{
  const links = '{'+'&cb,'.repeat(64)+'}';
  const file = await limitedCaller('static CB cb=hit; struct Group{CB *links[64];};'+
    'static struct Group a={'+links+'}, b={'+links+'};'+
    'struct Root{struct Group *a,*b;}; static struct Root root={&a,&b};'+
    'extern void opaque(void*); void warm(void){opaque(&root);}'+
    'void busy(void){opaque(&root);CB local=hit;local();}',399_900);
  assert.ok(!file.issues.some(s=>s.includes('function work limit')),file.issues.join());
  assert.ok(file.references.some(r=>r.callKind==='inferred' && r.name==='hit'));
});

test('after a propagation stop, indexed copies keep the source table and the receiver path',async()=>{
  const source='struct Entry{CB cb;}; struct Owner{struct Entry a[2],b[2];};'+
    'static void also(void){} static CB left[]={hit,also},right[]={stale}; static struct Owner obj;'+
    'void run(struct Owner *p,int i){p->a[i].cb();p->b[i].cb();}'+
    'void start(int i){run(&obj,i);}';
  for(const extra of ['', 'obj.a[i].cb=0;', 'obj.a[i].cb=right[i];',
    'struct Entry *e=&obj.a[i];e->cb=0;', 'struct Entry *e=&obj.a[i];e->cb=stale;']) {
    const file=await limitedCaller(source+
      'void busy(int i){1;1;obj.a[i].cb=left[i];obj.b[i].cb=right[i];'+extra+'}'+slowChain);
    const at=(expr:string)=>file.references.filter(r=>r.callKind==='inferred'&&r.location.start===file.text.indexOf(expr));
    assert.deepEqual(at('p->a').map(r=>r.name).sort(),extra?[]:['also','hit']);
    assert.deepEqual(at('p->b').map(r=>r.name),['stale']);
    assert.ok(at('p->b')[0].inference?.evidence.some(e=>e.location.start===file.text.indexOf('obj.b')));
  }
});

test('a bounded candidate graph cannot replace registration evidence for the same call',async()=>{
  const file=await limitedCaller('static CB cb;void busy(CB p){1;1;cb=p;}void install(void){busy(hit);}void invoke(void){cb();}'+slowChain);
  const calls=file.references.filter(r=>r.kind==='call'&&r.targetId&&r.location.start===file.text.indexOf('cb();'));
  assert.deepEqual(calls.map(r=>r.callKind),['registered']);
});
