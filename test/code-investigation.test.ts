import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createAnalyzer } from '../src/analyzer';
import { RelationIndex } from '../src/relations';
import { runNavigation } from '../src/navigation-query';

let analyzer: Awaited<ReturnType<typeof createAnalyzer>>;
before(async () => { analyzer = await createAnalyzer(path.resolve('node_modules/web-tree-sitter/web-tree-sitter.wasm'), path.resolve('node_modules/tree-sitter-c/tree-sitter-c.wasm')); });
function project(...sources:string[]) {
  const index = new RelationIndex();
  for (const file of analyzer.derive(sources.map((text,i)=>analyzer.analyze('file:///demo/'+i+'.c',text)))) index.update(file);
  return index;
}
function trace(index:RelationIndex,name:string) {
  const symbol=index.symbolsNamed(name).find(s=>s.definition && s.location.uri.endsWith('0.c'))!;
  return runNavigation(index,{kind:'investigate',id:symbol.id})!;
}
test('trace resolves the actual write, input, read and update and keeps file-static names separate',()=>{
  const index=project([
    'static int limit; int saved, unrelated;',
    'void load(void){ unrelated++; limit =',
    '  saved * 10; unrelated = 0; }',
    'int check(void){ return limit; }',
    'void adjust(void){ limit++; }'
  ].join('\n'),'static int limit; void wrong(void){ limit=0; }');
  const {items}=trace(index,'limit');
  assert.ok(items.every(t=>t.location.uri.endsWith('0.c')));
  assert.deepEqual(items.filter(t=>t.kind==='write').map(t=>t.location.line),[1,4]);
  assert.deepEqual(items.filter(t=>t.kind==='input').map(t=>[t.name,t.location.line]),[['saved',2]]);
  assert.equal(items.find(t=>t.kind==='read')?.name,'check');
  assert.equal(runNavigation(index,{kind:'investigate',id:'old'}),undefined);
});
test('function arguments, a callback invocation and a direct call stay distinct',()=>{
  const index=project([
    'typedef void (*Cb)(void); static Cb run;',
    'void attach(Cb cb) { run=cb; }',
    'void send(void){}',
    'static void done(void){ send(); }',
    'void init(void){ attach(done); }',
    'void tick(void){ if (run) run(); }'
  ].join('\n'));
  const {items}=trace(index,'done');
  assert.ok(items.some(t=>t.kind==='argument' && t.location.line===4));
  assert.ok(items.some(t=>t.kind==='indirect' && t.location.line===5 && t.candidate));
  assert.ok(items.some(t=>t.kind==='call' && t.name==='send'));
  assert.ok(!items.some(t=>t.kind==='caller' && t.name==='init'));
});
test('a function shows the data it actually reads including struct fields',()=>{
  const index=project('struct Setup { int max; }; struct Setup cfg;\nvoid init(int value){ cfg.max=value; }\nint check(void){return cfg.max;}');
  const member=trace(index,'check').items.find(t=>t.name==='max' && t.kind==='read');
  assert.ok(member?.next);
  const origin=runNavigation(index,{kind:'investigate',id:member.next})!;
  assert.equal(origin.items.find(t=>t.kind==='write')?.location.line,1);
});

test('a handler table is a reference, never a direct call or evidence of execution',()=>{
  const index=project('void done(void){}\nvoid (*handlers[])(void)={done};');
  const {items}=trace(index,'done');
  assert.ok(items.some(t=>t.kind==='reference' && t.location.line===1));
  assert.ok(!items.some(t=>t.kind==='caller'));
});
test('an indexed write excludes the index and a subsequent comma expression from its inputs',()=>{
  const index=project('int dest[8], src, i, extra;\nvoid copy(void){ dest[i] = src, extra++; }');
  assert.deepEqual(trace(index,'dest').items.filter(t=>t.kind==='input').map(t=>t.name),['src']);
});

test('a mixed-language question finds separate entry, persisted settings and decision candidates without naming a function',()=>{
  const index=project([
    'int savedLimit, flashLimit, fanSpeed;',
    'void startPumpMotor(void){}',
    'void read_settings(void){savedLimit = flashLimit;}',
    'int is_load_ok(void){return fanSpeed < savedLimit;}',
    'void unrelated(void){ /* start pump motor flash */ }'
  ].join('\n'));
  const ask=(question:string)=>runNavigation(index,{kind:'question',question});
  const result=ask('pump 모터를 시작하면 NV 읽은 값으로 load 확인하나?');
  assert.equal(result.hits[0].name,'startPumpMotor');
  assert.ok(result.hits.some(t=>t.name==='read_settings' && t.bodyMatches.includes('nv') && !t.matches.includes('nv')));
  assert.ok(result.hits.some(t=>t.name==='is_load_ok'));
  assert.ok(!result.hits.some(t=>t.name==='unrelated'));
  assert.equal(ask('fanSpeed').hits[0].name,'fanSpeed');
  assert.deepEqual(ask('존재하지 않는 xyzneverfound 상태?').hits,[]);
  assert.deepEqual(ask('a'.repeat(600)).hits,[]);
});
test('acronyms can match successive identifier words and a short token never matches a substring',()=>{
  const index=project('void start_bus_access_control(void){} void invalid(void){} void init_flash(void){}');
  const {hits}=runNavigation(index,{kind:'question',question:'BAC bus NV'});
  assert.deepEqual(hits[0]?.matches.sort(),['bac','bus']);
  assert.ok(!hits.some(t=>t.name==='invalid'));
  assert.equal(runNavigation(index,{kind:'question',question:'BAC'}).hits[0]?.name,'start_bus_access_control');
});

test('a multi-term question can lead through a shared value to the matching decision and favors bodies over declarations',()=>{
  const index=project('int value, flashWord;\nvoid motor_load(void);\nvoid motor_load(void){ value=flashWord; }\nint valve_test(void){return value>2;}',
    'static int value; int valve_other(void){return value;}');
  const r=runNavigation(index,{kind:'question',question:'motor NV valve'});
  assert.equal(r.hits[0].definition,true);
  assert.equal(r.links.length,1);
  const link=r.links[0];
  assert.deepEqual([link.name,link.from,link.to,link.write.line,link.read.line],['value','motor_load','valve_test',2,3]);
});

test('conditional but uniquely resolved struct fields carry an uncertainty marker across a value path',()=>{
  const index=project('#if FEATURE\nstruct Cfg { int threshold; };\n#endif\nstruct Cfg cfg; int flashWord;\nvoid motor_load(void){cfg.threshold=flashWord;}\nint valve_check(void){return cfg.threshold>1;}');
  const result=runNavigation(index,{kind:'question',question:'motor NV valve'});
  assert.equal(result.links[0]?.conditional,true);
});

test('a numbered peripheral and an ISR using both devices outrank enabling a single interrupt',()=>{
  const index=project('void spi_disable_tx_interrupt(void){}\nvoid spi2_isr(void){ gpio_toggle(); spi_send(); }');
  const r=runNavigation(index,{kind:'question',question:'SPI 인터럽트로 전송 GPIO'});
  assert.equal(r.hits[0]?.name,'spi2_isr');
});
test('a caller combining startup, hardware and worker evidence is visible even if its name has no search term',()=>{
  const index=project('void deviceInit(void){}\nvoid Worker2(void){}\nvoid bootloader(void){deviceInit(); launch(Worker2);}');
  const r=runNavigation(index,{kind:'question',question:'worker 시작 device init'});
  assert.ok(r.hits.slice(0,3).some(h=>h.name==='bootloader' && h.bodyMatches.includes('worker')));
});

test('an external SDK can be searched by call names and macros in local code even without SDK definitions',()=>{
  const index=project('void unrelated(void){ /* UART buffer */ }\nvoid handler(void){ uart_write(BUFFER_EMPTY); }');
  assert.equal(runNavigation(index,{kind:'question',question:'UART buffer'}).hits[0]?.name,'handler');
  assert.equal(runNavigation(index,{kind:'question',question:'UART'}).hits[0]?.name,'handler');
});
test('interrupt synonyms work in both directions while preserving the original identifier for exact matches',()=>{
  const index=project('void uart1_isr(void){gpio_set(); uart_recv(); uart_send();}');
  assert.equal(runNavigation(index,{kind:'question',question:'수신한 뒤 보내는 IRQ GPIO'}).hits[0]?.name,'uart1_isr');
});

test('context diagram traces the enclosing function, keeps siblings together and stops at competing callers',()=>{
  const index=project([
    'static int sink(int a) { return a; }',
    'static int gate(int a) { int local=a; return sink(local); }',
    'static void run(void) { gate(1); }',
    'void first(void) { run(); }',
    'void second(void) { run(); }',
    'void start(void) { first(); }'
  ].join('\n'),'static void gate(void) {} void wrong(void) { gate(); }');
  const local=index.symbolsNamed('gate').find(s=>s.location.uri.endsWith('0.c'))!;
  const location={...local.location,start:local.location.start+18};
  const flow=runNavigation(index,{kind:'contextFlow',location})!;
  assert.deepEqual(flow.parents.map(level=>level.map(n=>n.name).sort()),[['first','second'],['run']]);
  assert.equal(flow.parents[1][0].site?.line,2);
  assert.equal(flow.current.name,'gate');
  assert.deepEqual(flow.children.map(n=>n.name),['sink']);
  assert.equal(flow.children[0].site?.line,1);
  assert.equal(runNavigation(index,{kind:'contextFlow',location:{...location,uri:'file:///missing.c'}}),undefined);
});

test('context diagram bounds recursion and never draws a callback argument as a direct call',()=>{
  const index=project('void again(void) { again(); }\nvoid attach(void (*cb)(void)){}\nvoid reg(void){ attach(again); }');
  const location=index.symbolsNamed('again')[0].location;
  const flow=runNavigation(index,{kind:'contextFlow',location})!;
  assert.equal(flow.stop,'cycle');
  assert.equal(flow.parents.length,0);
  assert.deepEqual(flow.children.map(n=>n.name),['again']);
});

test('context diagram retains uncertain direct edges and marks them without inventing an entry point',()=>{
  const index=project('void gate(void) {}\nvoid pass(void) { gate(); }\nvoid run(void){ pass(); }');
  const actual=index.guideRelations.bind(index);
  index.guideRelations=(...args)=>actual(...args).map(g=>({...g,sites:g.sites.map(s=>({...s,ambiguous:true}))}));
  const location=index.symbolsNamed('gate')[0].location;
  const flow=runNavigation(index,{kind:'contextFlow',location})!;
  assert.deepEqual(flow.parents.flat().map(n=>[n.name,n.candidate]),[['run',true],['pass',true]]);
  assert.equal(flow.parents[1][0].site?.line,1);
  assert.equal(flow.parents[1][0].location.line,1);
});
