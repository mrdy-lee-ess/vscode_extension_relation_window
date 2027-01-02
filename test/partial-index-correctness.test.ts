import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createAnalyzer} from '../src/analyzer';
import {AnalysisWorkBudget} from '../src/analysis-budget';
import {RelationIndex} from '../src/relations';
import {AnalysisCache} from '../src/analysis-cache';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';

async function analyze(source: string, work?: number) {
  const analyzer = await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm', 'node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const uri = 'file:///fix-review.c';
  const raw=analyzer.analyze(uri, source, true, {expandMacros: work === undefined, propagateCallbacks: true});
  const [file] = analyzer.derive([raw], undefined, undefined, true,
    work === undefined ? {} : {workBudget: new AnalysisWorkBudget({functionWork: work, projectWork: 1000000}, true)});
  const index = new RelationIndex(); index.update(file);
  return {raw,file, at: (call: string) => index.callbackAt(uri, source.indexOf(call) + Math.max(0, call.indexOf('(')-1))!};
}
const isolation = 'typedef void (*CB)(void);static void first(void){}static void second(void){}void solo_run(void){CB solo=second;solo();}\n';
function delayedLoop(n:number, share=false) {
  const slots=Array.from({length:n},(_,i)=>'c'+i+'='+(i===n-1?'second':'first')).join(',');
  const moves=Array.from({length:n-1},(_,i)=>'c'+i+'=c'+(i+1)+';').join('');
  return isolation+(share?'static CB shared=first;':'')+'void affected(int again){CB '+slots+';while(again){'+moves+
    '}c0();'+(share?'shared=c0;}void reader(void){shared();':'')+'}';
}
test('a loop that still makes progress after four passes reaches the late callback',async()=>{
  const result=await analyze(delayedLoop(7));
  assert.deepEqual(result.at('c0();').targets.map(t=>t.name).sort(),['first','second']);
  assert.equal(result.at('c0();').incomplete,false);
  assert.ok(!result.file.issues.some(m=>m.includes('loop propagation')));
});
test('loop uncertainty follows shared results without marking a separate local call',async()=>{
  const result=await analyze(delayedLoop(40,true));
  assert.ok(result.file.issues.some(m=>m.includes('loop propagation')));
  assert.equal(result.at('c0();').incomplete,true);
  assert.equal(result.at('shared();').incomplete,true);
  assert.equal(result.at('solo();').incomplete,false);
});
test('distinct small caller supplies can share bounded traversal bookkeeping',async()=>{
  const n=35;
  const source=isolation+'struct Node {CB fn;}; void opaque(struct Node*,struct Node*);'+
    Array.from({length:n*2},(_,i)=>'static struct Node n'+i+'={first};').join('')+
    'static void inspect(struct Node*a,struct Node*b){opaque(a,b);a->fn();b->fn();}void fill(void){'+
    Array.from({length:n},(_,i)=>'inspect(&n'+i+',&n'+(n+i)+');').join('')+'}';
  const result=await analyze(source);
  assert.equal(result.at('solo();').incomplete,false);
  assert.ok(!result.file.issues.some(m=>m.includes('caller-context')));
  assert.equal(result.at('a->fn();').incomplete,true);
  assert.equal(result.at('b->fn();').incomplete,true);
});

function macroSource(bits: number, context: string) {
  const targets = Array.from({length: 2 ** bits}, (_, n) => 'target_' + n.toString(2).padStart(bits, '0'));
  const definitions = Array.from({length: bits}, (_, n) => `#if FLAG${n}\n#define B${n} 0\n#else\n#define B${n} 1\n#endif\n`).join('');
  const args = Array.from({length: bits}, (_, n) => 'p' + n).join(','), values = Array.from({length: bits}, (_, n) => 'B' + n).join(',');
  const cat = '#define CAT_(' + args + ') target_##' + args.split(',').join('##') + '\n#define CAT(' + args + ') CAT_(' + args + ')\n';
  const value = `CAT(${values})`;
  const body = context === 'getter' ? `void get(CB*out){*out=${value};}void run(void){CB cb;get(&cb);cb();}` :
    context === 'global' ? `static CB cb=${value};void run(void){cb();}` : `void run(void){CB cb=${value};cb();}`;
  return 'typedef void(*CB)(void);\n' + targets.map(name => `void ${name}(void){}`).join('\n') + '\n' + definitions + cat + body;
}
test('all32macro targets inside the bound remain complete', async () => {
  const result = await analyze(macroSource(5, 'local'));
  assert.equal(result.at('cb();').targets.length, 32);
  assert.equal(result.at('cb();').incomplete, false);
});
for (const context of ['local', 'global', 'getter']) test(`truncated macro candidates remain incomplete through ${context}`, async () => {
  const limit = context === 'global' ? 64 : 32;
  const result = await analyze(macroSource(context === 'global' ? 7 : 6, context));
  assert.ok(result.file.issues.some(issue => /alternative limit/.test(issue)));
  assert.equal(result.at('cb();').targets.length, limit, 'candidates beyond the context allowance were omitted');
  assert.equal(result.at('cb();').incomplete, true, 'bounded candidates cannot establish a complete target set');
});
test('aggregate initializer expansion retains all 64 candidates inside its separate bound', async () => {
  const result = await analyze(macroSource(6, 'global'));
  assert.ok(!result.file.issues.some(issue => /limit|budget/.test(issue)));
  assert.equal(result.at('cb();').targets.length, 64);
  assert.equal(result.at('cb();').incomplete, false);
});
const workSource = 'typedef void(*CB)(void);void first(void){}void second(void){}static CB cb=first,noise;void setup(void){noise=first;' +
  'noise=noise;'.repeat(50) + 'cb=second;}void run(void){setup();cb();}void independent(void){CB local=second;local();}';
test('a work-limited helper cannot prove its caller retained the old callback', async () => {
  const result = await analyze(workSource, 100);
  assert.ok(result.file.issues.some(issue => /function work limit/.test(issue)));
  assert.equal(result.at('cb();').incomplete, true, 'the omitted late write must invalidate completeness in the caller');
});
test('an independent callback remains complete despite another helper work limit', async () => {
  const result = await analyze(workSource, 100);
  assert.deepEqual(result.at('local();').targets.map(target => target.name), ['second']);
  assert.equal(result.at('local();').incomplete, false);
});
test('the full helper reaches the replacement callback', async () => {
  const result = await analyze(workSource, 10000);
  assert.deepEqual(result.at('cb();').targets.map(target => target.name), ['second']);
  assert.equal(result.at('cb();').incomplete, false);
});
test('a truncated helper invalidates omitted output-pointer writes in its caller',async()=>{
  const source='typedef void(*CB)(void);void first(void){}void second(void){}static CB cb=first,noise;void setup(CB*out){noise=first;'+'noise=noise;'.repeat(50)+'*out=second;}void run(void){setup(&cb);cb();}';
  const result=await analyze(source,100);
  assert.ok(result.file.issues.some(issue=>/function work limit/.test(issue)));
  assert.equal(result.at('cb();').incomplete,true);
});
test('omitted transitive writes invalidate their globals while independent globals remain complete',async()=>{
  const source='typedef void(*CB)(void);void first(void){}void second(void){}static CB cb=first,noise,other=second;void replace(void){cb=second;}void setup(void){noise=first;'+'noise=noise;'.repeat(50)+'replace();}void run(void){setup();cb();}void independent(void){other();}';
  const result=await analyze(source,100);
  assert.equal(result.at('cb();').incomplete,true);
  assert.deepEqual(result.at('other();').targets.map(target=>target.name),['second']);
  assert.equal(result.at('other();').incomplete,false);
});
test('more globals than the storage bound do not make a local callback depend on an opaque write',async()=>{
  const source=isolation+'static int '+Array.from({length:260},(_,i)=>'g'+i).join(',')+';static CB shared=first, noise;'+
    'void writer(CB *out){noise=first;'+'noise=noise;'.repeat(50)+'*out=second;shared=second;}'+
    'void run(void){CB dst=first;writer(&dst);dst();shared();}';
  const result=await analyze(source,100);
  assert.ok(result.file.issues.some(issue=>/function work limit/.test(issue)));
  assert.equal(result.at('dst();').incomplete,true);
  assert.equal(result.at('shared();').incomplete,true);
  assert.equal(result.at('solo();').incomplete,false);
});

test('loop and work cutoffs preserve uncertainty at the callback consumer',async()=>{
  const consume='static void consume(CB cb){cb();}';
  const loop=delayedLoop(20).replace('void affected',consume+'void affected').replace('}c0();','consume(c0);}');
  const work=isolation+consume+'void affected(void){consume(first);'+'1;'.repeat(200)+'consume(second);}';
  const indirect=loop.replace('CB c0=', 'void (*send)(CB)=consume;CB c0=').replace('consume(c0);','send(c0);');
  for(const result of [await analyze(loop),await analyze(work,100),await analyze(indirect)]) {
    assert.equal(result.at('cb();').incomplete,true);
    assert.equal(result.at('solo();').incomplete,false);
  }
});
test('an omitted caller can supply the callback through a structure pointer',async()=>{
  const slots=Array.from({length:20},(_,i)=>'*c'+i+'=&'+(i===19?'late':'early')).join(',');
  const moves=Array.from({length:19},(_,i)=>'c'+i+'=c'+(i+1)+';').join('');
  const source=isolation+'struct Node{CB fn;};static void consume(struct Node*p){p->fn();}'+
    'void affected(int n){struct Node early={first},late={second};struct Node '+slots+';while(n--){'+moves+'consume(c0);}}';
  const result=await analyze(source);
  assert.equal(result.at('p->fn();').incomplete,true);
  assert.equal(result.at('solo();').incomplete,false);
});
test('a delayed pointer can reach a different shared callback after the loop cutoff',async()=>{
  const source=delayedLoop(20).replace('void affected','static CB early=first,late=first;void affected')
    .replace(/(c\d+)=(first|second)/g,(_,slot,name)=>'*'+slot+'=&'+(name==='first'?'early':'late'))
    .replace('c0();}', '*c0=second;}void reader(void){late();}');
  const result=await analyze(source);
  assert.equal(result.at('late();').incomplete,true);
  assert.equal(result.at('solo();').incomplete,false);
});
test('omitted writes invalidate escaped locals and override partial strong effects',async()=>{
  const globals='static int '+Array.from({length:260},(_,i)=>'g'+i).join(',')+';';
  for (const [arg, call] of [['CB *out','&dst'],['void','']]) {
    const source=isolation+globals+'static CB *out,shared;static void writer('+arg+'){shared=first;*out=first;'+
      '1;'.repeat(200)+'*out=second;shared=second;}void run(void){CB dst=first;out=&dst;writer('+call+');dst();shared();}';
    const result=await analyze(source,100);
    assert.equal(result.at('dst();').incomplete,true);
    assert.equal(result.at('shared();').incomplete,true);
    assert.equal(result.at('solo();').incomplete,false);
    const full=await analyze(source,1000);
    assert.deepEqual(full.at('dst();').targets.map(t=>t.name),['second']);
    assert.equal(full.at('dst();').incomplete,false);
  }
});
test('omitted reachable local objects make exported writes incomplete',async()=>{
  const chain=Array.from({length:257},(_,i)=>'n'+i+'={first,'+(i?'&n'+(i-1):'0')+'}').join(',');
  const source=isolation+'struct Node{CB fn;struct Node*next;};void opaque(struct Node*);'+
    'static void affected(CB *dst){struct Node '+chain+';opaque(&n256);*dst=n0.fn;}void run(void){CB dst=first;affected(&dst);dst();}';
  const result=await analyze(source);
  assert.equal(result.at('dst();').incomplete,true);
  assert.equal(result.at('solo();').incomplete,false);
});
test('an omitted pointer supply cannot turn 64 observed equal targets into proof',async()=>{
  const source=isolation+'struct Node{CB fn;};'+Array.from({length:65},(_,i)=>'static struct Node n'+i+'={'+(i===64?'second':'first')+'};').join('')+
    'static void consume(struct Node *node){node->fn();}void feed(void){'+
    Array.from({length:65},(_,i)=>'consume(&n'+i+');').join('')+'}';
  const result=await analyze(source);
  assert.equal(result.at('node->fn();').incomplete,true);
  assert.equal(result.at('solo();').incomplete,false);
});

test('truncated macro candidates retain their uncertainty after disk restoration',async()=>{
  const source=macroSource(6,'getter'),result=await analyze(source),directory=await mkdtemp(join(tmpdir(),'dynsight-partial-'));
  try {
    const cache=await AnalysisCache.open(directory,'partial-test');
    assert.equal((await cache.save([{raw:result.raw,derived:result.file,skip:true,expandMacros:true}])).saved,true);
    const restored=await (await AnalysisCache.open(directory,'partial-test')).restore(result.file.uri,source,true,true);
    assert.ok(restored);
    const index=new RelationIndex();index.update(restored.derived);
    const site=index.callbackAt(result.file.uri,source.indexOf('cb();')+1)!;
    assert.equal(site.targets.length,32);assert.equal(site.incomplete,true);
  }finally{await rm(directory,{recursive:true,force:true});}
});

test('a local callback after an exhausted statement still explains why no target is available',async()=>{
  const source=isolation+'void affected(void){CB late=second;'+'1;'.repeat(200)+'late();}';
  const result=await analyze(source,100);
  const late=result.at('late();');
  assert.ok(late?.incomplete);
  assert.ok(late.reasons.some(r=>r.includes('function work limit')));
  assert.equal(result.at('solo();').incomplete,false);
});

test('a truncated second pass keeps the callback already found on the first pass',async()=>{
  const source=isolation+'struct Node { CB fn; };static struct Node current={first};void run(void){'+
    '1;'.repeat(18)+'current.fn();}void later(void){current.fn=second;}';
  const limited=await analyze(source,31);
  assert.deepEqual(limited.at('current.fn();').targets.map(t=>t.name),['first']);
  assert.equal(limited.at('current.fn();').incomplete,true);
  assert.equal(limited.at('solo();').incomplete,false);
  const complete=await analyze(source,100);
  assert.deepEqual(complete.at('current.fn();').targets.map(t=>t.name).sort(),['first','second']);
  assert.equal(complete.at('current.fn();').incomplete,false);
});
