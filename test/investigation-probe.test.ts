import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createAnalyzer } from '../src/analyzer';
import { contextualizeFacts } from '../src/build-analysis';
import { applyCallbackHints } from '../src/copilot-relations';
import { RelationIndex } from '../src/relations';
import { runNavigation } from '../src/navigation-query';
import { observationParser } from '../src/source-observations';
import { SearchStore } from '../src/search-store';
import type { ProbeRequest } from '../src/investigation-probe';

let analyzer: Awaited<ReturnType<typeof createAnalyzer>>, parser: Awaited<ReturnType<typeof observationParser>>;
before(async () => {
  const runtime = 'node_modules/web-tree-sitter/web-tree-sitter.wasm', grammar = 'node_modules/tree-sitter-c/tree-sitter-c.wasm';
  analyzer = await createAnalyzer(runtime, grammar);
  parser = await observationParser(runtime, grammar);
});
after(() => parser.delete());

function project(source: string, other?: string, index = new RelationIndex()) {
  const files = [analyzer.analyze('file:///app/unit/test.c', source)];
  if (other) files.unshift(analyzer.analyze('file:///app/other/test.c', other));
  for (const f of analyzer.derive(files)) index.update(f);
  return index;
}
function probe(index: RelationIndex, request: ProbeRequest, directOnly = false) {
  return runNavigation(index, {kind:'probe', request, directOnly}, parser);
}
function symbol(index: RelationIndex, name: string) {
  return index.symbolsNamed(name).find(s => s.definition && s.location.uri.includes('/unit/'))!.id;
}

test('probe searches all active symbols, applying source folder before the result cap', () => {
  const index = project('#define LIMIT 9\n#if 0\nint LIMIT_HIDDEN;\n#endif\nint limit;',
    Array.from({length: 32}, (_, i) => 'int LIMIT' + i + ';').join('\n'));
  const all = probe(index, {op:'search', text:'LIMIT'});
  assert.equal(all?.facts.length, 16);
  assert.equal(all.truncated, true);
  const scoped = probe(index, {op:'search', text:'LIMIT', folder:'/app/unit/'});
  assert.deepEqual(scoped.facts.map(f => [f.name, f.source]), [['LIMIT','#define LIMIT 9'], ['limit','int limit;']]);
  assert.equal(scoped.truncated, false);
  assert.equal(scoped.facts[0].symbolId, symbol(index,'LIMIT'));
  assert.deepEqual(probe(index, {op:'trace', id:'stale'}), {facts:[], truncated:false});
  assert.deepEqual(probe(index, {op:'search', text:'../test.c'}).facts, []);
});

test('data operations keep read-modify-write, scopes, addresses and static symbols separate', () => {
  const index = project([
    'static int value; int source;', 'void load(void){ value=source; }',
    'void bump(void){ value++; }', 'int get(void){ return value; }', 'int *address(void){ return &value; }'
  ].join('\n'), 'static int value; void unrelated(void){ value=0; }');
  const id = symbol(index,'value');
  const reads = probe(index,{op:'reads',id}).facts;
  assert.deepEqual(reads?.map(f=>[f.kind,f.scope,f.name]), [['readwrite','bump','value'],['read','get','value']]);
  const writes = probe(index,{op:'writes',id}).facts;
  assert.deepEqual(writes.map(f=>[f.kind,f.scope,f.location.line]).sort(), [['readwrite','bump',2],['write','load',1]]);
  assert.ok(writes.every(f=>!f.candidate && f.symbolId===id && f.relatedId===symbol(index,f.scope)));
  const load = probe(index,{op:'trace',id:symbol(index,'load')}).facts;
  assert.ok(load.some(f=>f.kind==='read' && f.name==='source' && f.relatedId===symbol(index,'source')));
  assert.ok(load.some(f=>f.kind==='write' && f.name==='value' && f.relatedId===id));
  assert.ok(probe(index,{op:'trace',id}).facts.some(f=>f.kind==='address' && f.scope==='address'));
  assert.deepEqual(probe(index,{op:'writes',id,folder:'/app/other/'}).facts, []);
});

test('indexing and adjacent statements cannot become inputs, only the actual RHS is followed', () => {
  const index = project([
    'int dest[8], i, extra, raw;', 'int scale(int n){return n*2;}',
    'void copy(void){', '  dest[i] =', '      scale(raw), extra++;', '}'
  ].join('\n'));
  const id = symbol(index,'dest');
  const inputs = probe(index,{op:'inputs',id}).facts;
  assert.deepEqual(inputs?.map(f=>f.name), ['scale','raw']);
  assert.ok(inputs.every(f=>f.candidate && f.scope==='copy' && f.relatedId===symbol(index,f.name)));
  assert.equal(probe(index,{op:'writes',id}).facts[0]?.kind,'elementWrite');
  assert.deepEqual(probe(index,{op:'inputs',id:symbol(index,'i')}).facts, []);
});

test('only syntax enclosing the active use or belonging to the selected function contributes branches', () => {
  const index = project([
    'int flag, state, unrelated;', 'void tick(void){',
    ' if (unrelated) unrelated++;', ' if (flag) {', '   state=1;', ' }',
    '#if 0', ' if (flag == 9) state=0;', '#endif',
    ' switch(state){case 1: flag++; break;}', '}'
  ].join('\n'));
  const branches = probe(index,{op:'branches',id:symbol(index,'state')}).facts;
  assert.deepEqual(branches?.map(f=>[f.kind,f.source]), [['branch','if (flag) {'],['switch','switch(state){case 1: flag++; break;}']]);
  assert.ok(branches.every(f=>f.candidate && f.scope==='tick'));
  const fn = probe(index,{op:'branches',id:symbol(index,'tick')}).facts;
  assert.deepEqual(fn.map(f=>f.location.line), [2,3,9]);
  assert.ok(fn.some(f=>f.relatedId===symbol(index,'flag')));
});

test('direct calls, callback registrations, arguments and indirect dispatches remain distinct', () => {
  const index = project([
    'typedef void (*Cb)(void); static Cb run;', 'void attach(Cb cb){run=cb;}',
    'void send(void){}', 'void done(void){send();}', 'void start(void){attach(done);}',
    'void tick(void){if(run) run();}', 'void setup(void){run=done;}', 'void direct(void){done();}'
  ].join('\n'));
  const id = symbol(index,'done');
  const incoming = probe(index,{op:'callers',id}).facts;
  assert.deepEqual(incoming?.map(f=>[f.kind,f.name,f.scope,f.candidate]), [['caller','done','direct',false]]);
  assert.equal(incoming[0].relatedId,symbol(index,'direct'));
  assert.deepEqual(probe(index,{op:'callees',id}).facts.map(f=>[f.kind,f.name,f.scope]), [['call','send','done']]);
  const callbacks = probe(index,{op:'callbacks',id}).facts;
  assert.ok(callbacks.every(f=>f.candidate));
  for (const kind of ['argument','registration','indirect']) assert.ok(callbacks.some(f=>f.kind===kind),kind);
  assert.ok(!probe(index,{op:'callbacks',id},true).facts.some(f=>f.kind==='indirect'));
  assert.ok(!probe(index,{op:'callees',id:symbol(index,'setup')}).facts.length);
});

test('AI target suggestions cannot appear as source facts even on a detailed index', () => {
  const index = project('void suggested(void){} void f(void (*cb)(void)){cb();}');
  const id = symbol(index,'f'), targetId = symbol(index,'suggested');
  const callsite = [...index.files.values()][0].references.find(r=>r.kind==='call')!.location;
  applyCallbackHints(index,[{key:'1',callsite,expression:'cb',status:'candidates',cached:false,
    candidates:[{targetId,evidence:[],reason:'suggestion'}]}]);
  for (const op of ['trace','callees','callbacks'] as const) {
    assert.ok(!probe(index,{op,id}).facts.some(f=>f.relatedId===targetId || f.name==='suggested'));
  }
  assert.deepEqual(probe(index,{op:'callbacks',id:targetId}).facts,[]);
});

test('paged snapshots preserve preprocessor conditions and revision-specific source lines', {skip:!SearchStore.supported}, t => {
  const store = SearchStore.temporary('portable'), index = new RelationIndex('paged',store);
  t.after(()=>{index.dispose(); store.cleanup();});
  project('int output;\nvoid f(void){\n#if FEATURE\n output = 4;\n#endif\n}', undefined, index);
  const id = symbol(index,'output');
  const fact = probe(index,{op:'writes',id}).facts[0];
  assert.equal(fact?.source,'output = 4;');
  assert.ok(!fact.candidate && fact.conditions.some(c=>c.includes('FEATURE')));
  project('int output;\nvoid f(void){\n output = 5;\n}', undefined, index);
  assert.equal(probe(index,{op:'writes',id}).facts[0]?.source,'output = 5;');
});

test('conditions retain the actual guard and distinguish both arms without tracing nearby unrelated guards', () => {
  const index = project([
    'int enabled, out;', 'void step(void){}', 'void tick(void){', '  if (enabled) {',
    '    step();', '  } else {', '    out = 0;', '  }', '  out++;', '}'
  ].join('\n'));
  const [call] = probe(index,{op:'callers',id:symbol(index,'step')}).facts;
  assert.deepEqual(call.conditions,['if (enabled)']);
  assert.equal(call.candidate,false);
  const [write,bump] = probe(index,{op:'writes',id:symbol(index,'out')}).facts;
  assert.deepEqual(write.conditions,['else of if (enabled)']);
  assert.deepEqual(bump.conditions,[]);
});

test('pointer assignment is not callback registration without a function value', () => {
  const index = project('int *data, n; void (*cb)(void); void done(void){} void set(void){data=&n; cb=done;}');
  assert.deepEqual(probe(index,{op:'callbacks',id:symbol(index,'data')}).facts,[]);
  const registration = probe(index,{op:'callbacks',id:symbol(index,'cb')}).facts[0];
  assert.equal(registration.kind,'registration');
  assert.equal(registration.relatedId,symbol(index,'done'));
});

test('follow a parameter through the same argument position in direct calls only', () => {
  const index = project([
    'int actual, unrelated, out;', 'void apply(int n, int input){ out=input; }',
    'void call(void){ apply(unrelated, actual); }', 'void pass(void){ void (*p)(int,int)=apply; p(actual, unrelated); }'
  ].join('\n'));
  const facts = probe(index,{op:'inputs',id:symbol(index,'input')}).facts;
  assert.deepEqual(facts.map(f=>[f.kind,f.name,f.scope,f.relatedId,f.candidate]),[['input','actual','call',symbol(index,'actual'),true]]);
});

test('folder restriction covers related IDs, projected conditions and targets', () => {
  const index = project('void caller(void){ external(); }', '#if PRIVATE_ONLY\nvoid external(void){}\n#endif');
  const folder='/app/unit/';
  const facts = probe(index,{op:'callees',id:symbol(index,'caller'),folder}).facts;
  assert.ok(facts.every(f=>f.candidate && !f.relatedId && !f.conditions.some(c=>c.includes('PRIVATE_ONLY'))));
});

test('the same header URI in two compilation contexts retains distinct locations, symbols and related IDs', () => {
  const uri='file:///app/unit/common.h', text='static int a;\nstatic void set(void){a++;}';
  const index = new RelationIndex();
  for (const key of ['unit-a','unit-b']) {
    index.update(contextualizeFacts(analyzer.analyze(uri,text),{key,profileId:'p',unitId:key,
      prepared:{key,uri,text,maskedText:text,entryEnvironmentFingerprint:'',inactive:[],timeline:[],resolvedIncludes:[]}}));
  }
  const hits = probe(index,{op:'search',text:'a',folder:'/app/unit/'}).facts;
  assert.equal(hits.length,2);
  assert.notEqual(hits[0].symbolId,hits[1].symbolId);
  for (const hit of hits) {
    const result = probe(index,{op:'writes',id:hit.symbolId!},true);
    assert.deepEqual(result.facts.map(f=>f.location.context),[hit.location.context]);
    assert.equal(index.symbol(result.facts[0].relatedId!)?.location.context,hit.location.context);
  }
});

test('macro invocation in direct mode cannot become an inferred callback or a direct target', () => {
  const index = project('#define DISPATCH() done()\nvoid done(void){}\nvoid poll(void){DISPATCH();}');
  const id = symbol(index,'poll');
  assert.deepEqual(probe(index,{op:'callbacks',id},true).facts, []);
  assert.deepEqual(probe(index,{op:'callees',id},true).facts, []);
});

test('switch guards retain the case containing the write and omit preprocessor pseudo-guards', () => {
  const index = project('int mode, output;\nvoid f(void){\n#if DEBUG\n switch(mode){case 2: output = 3; break;}\n#endif\n}');
  const [write] = probe(index,{op:'writes',id:symbol(index,'output')}).facts;
  assert.ok(write.conditions.includes('case 2'));
  assert.ok(!write.conditions.some(c=>c.startsWith('preproc ')));
});

test('a host without syntax safely omits syntax-dependent results and reports incomplete coverage', () => {
  const index = project('int gate,target; void f(void){if(gate)target=gate;}');
  const id = symbol(index,'target');
  for (const op of ['inputs','branches'] as const) {
    assert.deepEqual(runNavigation(index,{kind:'probe',request:{op,id}}),{facts:[],truncated:true});
  }
});

test('body yields active statements, literal returns, controls and calls from one function', () => {
  const index = project([
    'const char* before(void){return "outside";}', 'int compute(void){', '  int value = 7;',
    '  if (value) {', '    process(value);', '    value++;', '  }', '#if 0', '  return 99;', '#endif',
    '  /* return 70; */', '  return 42;', '}', 'int after(void){/* outside */ return 53;}'
  ].join('\n'));
  const id = symbol(index,'compute');
  const result = probe(index,{op:'body',id});
  assert.deepEqual(result.facts.map(f=>[f.kind,f.source]),[
    ['statement','int value = 7;'],['branch','if (value) {'],['statement','process(value);'],
    ['statement','value++;'],['return','return 42;']
  ]);
  assert.equal(result.truncated,false);
  assert.ok(result.facts.every(f=>f.candidate && f.scope==='compute' && f.symbolId===id));
  assert.deepEqual(probe(index,{op:'body',id,folder:'/app/other/'}).facts,[]);
  assert.deepEqual(runNavigation(index,{kind:'probe',request:{op:'body',id}}),{facts:[],truncated:true});
});

test('body skips shared lines and never includes comments, strings or code from adjacent functions', () => {
  const index = project([
    'const char* before(void){return "outside";} int chosen(void){ int local=3;',
    '  local++;',
    '  return local;} void after(void){/* outside */}'
  ].join('\n'));
  const result = probe(index,{op:'body',id:symbol(index,'chosen')});
  assert.deepEqual(result.facts.map(f=>f.source),['local++;']);
  assert.equal(result.truncated,true);
});

test('body caps statements and refuses variables or stale IDs', () => {
  const index = project(['int a;','void update(void){',...Array(32).fill(' a++;'),'}'].join('\n'));
  const result = probe(index,{op:'body',id:symbol(index,'update')});
  assert.equal(result.facts.length,16);
  assert.equal(result.truncated,true);
  for (const id of [symbol(index,'a'),'stale']) assert.deepEqual(probe(index,{op:'body',id}),{facts:[],truncated:false});
});

test('macro expansion and its alternate spelling cannot expose header names or conditions from outside a scoped probe', () => {
  const index = new RelationIndex();
  const files = [
    analyzer.analyze('file:///app/unit/test.c','#include "../other/test.h"\nvoid tick(void){WRAP();}'),
    analyzer.analyze('file:///app/other/test.h','#if PRIVATE\n#define WRAP() HiddenExternal()\n#endif')
  ];
  for (const f of analyzer.derive(files)) index.update(f);
  const id = symbol(index,'tick'), folder = '/app/unit/';
  const refs = index.files.get('file:///app/unit/test.c')!.references;
  assert.ok(refs.some(r=>r.expansion && r.name === 'HiddenExternal'));
  assert.ok(refs.some(r=>!r.expansion && r.flowKey?.includes(':variant:') && r.conditions.some(c=>c.includes('PRIVATE'))));
  for (const op of ['trace','callees'] as const) {
    for (const directOnly of [false,true]) {
      const result = probe(index,{op,id,folder},directOnly);
      assert.doesNotMatch(JSON.stringify(result), /HiddenExternal|PRIVATE|\/other\//);
      if (!directOnly) assert.equal(result.truncated,true);
      if (op === 'trace') assert.ok(result.facts.some(f=>f.source.includes('WRAP()')));
    }
  }
});

test('direct operations preserve short-circuit polarity and do not guard the for initializer or the condition itself', () => {
  const index = project([
    'int enabled,out;', 'int step(void){return 1;}', 'void tick(void){',
    ' if(enabled && step()){}', ' enabled || (out=1);', ' for(out=0; enabled; out++){}', '}'
  ].join('\n'));
  const call = probe(index,{op:'callers',id:symbol(index,'step')}).facts[0];
  assert.deepEqual(call.conditions,['if (enabled)']);
  const writes = probe(index,{op:'writes',id:symbol(index,'out')}).facts;
  assert.deepEqual(writes.map(f=>f.conditions),[['if (!(enabled))'],[],['for enabled']]);
  const tests = probe(index,{op:'reads',id:symbol(index,'enabled')}).facts;
  assert.ok(tests.every(f=>!f.conditions.length));
});

test('ternary arms retain opposite conditions and an inner short-circuit keeps its own guard', () => {
  const index = project([
    'int enabled, gate, out;', 'void tick(void){',
    ' enabled ? (gate && (out=1)) : (out=2);', ' enabled & (out=3);', '}'
  ].join('\n'));
  const writes = probe(index,{op:'writes',id:symbol(index,'out')}).facts;
  assert.deepEqual(writes.map(f=>f.conditions),[['if (enabled)','if (gate)'],['if (!(enabled))'],[]]);
});

test('a source excerpt ending partway through the referenced identifier cannot substantiate a fact', () => {
  const index = project([
    'int outputValue;', 'void tick(void){',
    '  /*' + 'a'.repeat(234) + '*/outputValue=2;',
    '  /*' + 'a'.repeat(225) + '*/outputValue=3;', '}'
  ].join('\n'));
  for (const selected of ['tick','outputValue']) {
    const result = probe(index,{op:'writes',id:symbol(index,selected)});
    assert.deepEqual(result.facts.map(f=>f.location.line),[3]);
    assert.equal(result.truncated,true);
  }
});

test('callback arguments copied from reparsed calls cannot expose header conditions after their variant keys are lost', () => {
  const index = new RelationIndex();
  for (const f of analyzer.derive([
    analyzer.analyze('file:///app/unit/test.c','#include "../other/test.h"\nvoid done(void){}\nvoid tick(void){WRAP(); attach(done);}'),
    analyzer.analyze('file:///app/other/test.h','#if PRIVATE\n#define WRAP() HiddenExternal()\n#endif')
  ])) index.update(f);
  const result = probe(index,{op:'callbacks',id:symbol(index,'done'),folder:'/app/unit/'});
  assert.doesNotMatch(JSON.stringify(result), /HiddenExternal|PRIVATE|\/other\//);
  assert.equal(result.truncated,true);
});

const unitOnly = {roots:['file:///app'],folder:'/unit/'};
function signatureProject(expansion:string, body:string) {
  const index = new RelationIndex();
  const files = [
    analyzer.analyze('file:///app/unit/test.c','#include "../other/test.h"\nint out, source;\nint step(void){return 1;}\nTASK(tick){'+body+'}'),
    analyzer.analyze('file:///app/other/test.h','#define TASK(arg) static void '+expansion)
  ];
  for (const file of analyzer.derive(files)) index.update(file);
  return index;
}

test('signature token pasting cannot expose a generated function name, owner or source handle', () => {
  const index = signatureProject('PRIVATE_##arg(void)','int local; if (source) out=source; step();');
  const generated = symbol(index,'PRIVATE_tick');
  const requests:ProbeRequest[] = [
    {op:'search',text:'tick'}, {op:'search',text:'local'}, {op:'body',id:generated}, {op:'trace',id:generated},
    {op:'callers',id:symbol(index,'step')}, {op:'writes',id:symbol(index,'out')},
    {op:'inputs',id:symbol(index,'out')}, {op:'branches',id:symbol(index,'out')}
  ];
  for (const request of requests) for (const directOnly of [false,true]) {
    assert.deepEqual(probe(index,{...request,...unitOnly},directOnly),{facts:[],truncated:true},request.op);
  }
  const safe = probe(index,{op:'search',text:'step',...unitOnly});
  assert.equal(safe.facts[0]?.name,'step');
});

test('a generated formal and unresolved array bound must not leak under a literal function name', () => {
  const index = signatureProject('arg(int PRIVATE_PARAMETER[PRIVATE_SIZE])','out=source;');
  const parameter = symbol(index,'PRIVATE_PARAMETER'), fn = symbol(index,'tick');
  const requests:ProbeRequest[] = [
    {op:'search',text:'PARA'}, {op:'trace',id:parameter}, {op:'reads',id:fn}, {op:'trace',id:fn}
  ];
  for (const request of requests) {
    const result = probe(index,{...request,...unitOnly});
    assert.doesNotMatch(JSON.stringify(result),/PRIVATE|\/other\//);
    assert.equal(result.truncated,true);
  }
  const reads = probe(index,{op:'reads',id:fn,...unitOnly});
  assert.deepEqual(reads.facts.map(f=>[f.name,f.scope]),[['source','tick']]);
});

test('generated parameter-bound calls cannot assert a direct call to a literal target', () => {
  const index = signatureProject('arg(int storage[step()])','out=1;');
  assert.ok([...index.files.values()][0].references.some(r=>r.name==='step' && r.kind==='call'));
  for (const request of [{op:'callers',id:symbol(index,'step')},{op:'callees',id:symbol(index,'tick')}] as const) {
    assert.deepEqual(probe(index,{...request,...unitOnly}),{facts:[],truncated:true});
  }
});

test('a callback inferred from another file carries that provenance and stays out of narrower scopes', () => {
  const index = project('typedef void(*Cb)(void); extern Cb cb; void step(void){} void tick(void){cb();}',
    'typedef void(*Cb)(void); void step(void); Cb cb=step;');
  const id = symbol(index,'step');
  const all = probe(index,{op:'callbacks',id});
  assert.deepEqual(all.facts.find(f=>f.kind==='indirect')?.origins,['file:///app/other/test.c']);
  assert.deepEqual(probe(index,{op:'callbacks',id,...unitOnly}),{facts:[],truncated:true});
});

test('following a parameter acknowledges a discarded invocation from a generated signature', () => {
  const index = new RelationIndex();
  for (const file of analyzer.derive([
    analyzer.analyze('file:///app/unit/test.c','#include "../other/test.h"\nint sample; int step(int n){return n;}\nTASK(tick){step(sample);}'),
    analyzer.analyze('file:///app/other/test.h','#define TASK(arg) static void arg(int storage[step(10)])')
  ])) index.update(file);
  const result = probe(index,{op:'inputs',id:symbol(index,'n'),...unitOnly});
  assert.deepEqual(result.facts.map(f=>f.name),['sample']);
  assert.equal(result.truncated,true);
});
