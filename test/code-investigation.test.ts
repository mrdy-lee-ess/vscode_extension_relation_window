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

test('local symbol search ranks a phrase in order without building callers or value paths', t => {
  const index=project('int command_start_tick; void handle_start_command(void){} void start_motor(void){handle_start_command();}');
  const relations=t.mock.method(index,'relations');
  const result=runNavigation(index,{kind:'question',question:'start command 시작위치 알려줘',symbolsOnly:true});
  assert.deepEqual(result.terms,['start','command']);
  assert.equal(result.hits[0]?.name,'handle_start_command');
  assert.equal(relations.mock.callCount(),0);
  assert.deepEqual(result.links,[]);
  assert.equal(runNavigation(index,{kind:'question',question:'handle_start_command',symbolsOnly:true}).hits[0]?.name,'handle_start_command');
});

test('combined names stay discoverable beyond the per-word candidate budget',()=>{
  const crowded=Array.from({length:180},(_,n)=>`int start_unit_${n}; int command_set_${n};`).join('\n');
  const index=project(crowded+'\nvoid handle_start_command(void){} void processStartCommand(void){}');
  for (const symbolsOnly of [true,false]) {
    const {hits}=runNavigation(index,{kind:'question',question:'start command 시작위치 알려줘',symbolsOnly});
    assert.deepEqual(hits.slice(0,2).map(h=>h.name),['handle_start_command','processStartCommand']);
  }
});

test('a Korean start question keeps its subject even when generic starts and fields fill the budget',()=>{
  const noise=Array.from({length:175},(_,n)=>`void driver_start_${n}(void){} int diag_flag_${n};`).join('\n');
  const index=project(noise, 'void run_diag(void){} void runStageDiagnostics(void){}',
    'void run_diag(void); void periodic(void){ run_diag(); }');
  for (const symbolsOnly of [true,false]) {
    const result=runNavigation(index,{kind:'question',question:'진단 시작하는 코드 찾아줄래?',symbolsOnly});
    assert.deepEqual(result.terms,['diag','start']);
    assert.deepEqual(result.hits.slice(0,2).map(h=>h.name).sort(),['runStageDiagnostics','run_diag']);
    assert.ok(!result.hits.some(h=>h.name.startsWith('driver_start')));
    if (!symbolsOnly) assert.ok(result.hits.some(h=>h.name==='periodic'));
  }
  assert.equal(runNavigation(index,{kind:'question',question:'driver_start_1'}).hits[0].name,'driver_start_1');
});

test('diagnostic subject is required and explicit folder scope excludes similar paths',()=>{
  const index=project('void network_start(void){} void boot(void){}');
  const ask=(question:string)=>runNavigation(index,{kind:'question',question});
  assert.deepEqual(ask('진단 시작하는 코드 찾아줄래?').hits,[]);
  index.update(analyzer.analyze('file:///app/unit/task.c','void run_diagnostic(void){}'));
  index.update(analyzer.analyze('file:///app/unit2/task.c','void diag_start(void){}'));
  assert.equal(ask('진단을 시작하는 코드').hits[0].name,'diag_start');
  assert.deepEqual(ask('app/unit 에서 진단 시작하는 코드 찾아줄래?').hits.map(h=>h.name),['run_diagnostic']);
  assert.deepEqual(ask('app/missing 에서 진단 시작하는 코드').hits,[]);
});

test('generic command symbols cannot replace a missing receiver subject',()=>{
  const index=project('void decode_command(int key){ switch(key){ case CMD_SLEEP: idle(); break; } }');
  const ask=(question:string)=>runNavigation(index,{kind:'question',question});
  assert.deepEqual(ask('ZXQ73 명령 수신부 코드를 알려줘').hits,[]);
  assert.deepEqual(ask('command ZXQ73 수신부').hits,[]);
  assert.equal(ask('SLEEP 명령 수신부').hits[0]?.name,'decode_command');
});

test('a macro definition is a source candidate when looking for a command',()=>{
  const index=project('#define START_COMMAND 123\n');
  assert.equal(runNavigation(index,{kind:'question',question:'start command',symbolsOnly:true}).hits[0]?.name,'START_COMMAND');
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

test('direct navigation ignores a previous macro expansion and follows the current header and ordinary calls',()=>{
  const index=new RelationIndex(), header='file:///wrapper.h', uri='file:///control.c';
  const caller='#include "wrapper.h"\nint value; void control(void){value=DISPATCH(); log_call();}';
  for (const file of analyzer.derive([
    analyzer.analyze(header,'#define DISPATCH() start_command()\n'),
    analyzer.analyze(uri,caller),
    analyzer.analyze('file:///targets.c','int start_command(void){return 0;} int stop_command(void){return 1;} void log_call(void){}')
  ])) index.update(file);
  const {id,name}=index.symbolsNamed('control')[0], start=index.symbolsNamed('start_command')[0];
  const graph={kind:'graph',root:{id,name,uri},mode:'callees',depth:2,expanded:{},filter:'all',sort:'source',includeFunctionArguments:true} as const;
  assert.ok(runNavigation(index,graph).graph!.root.children.some(n=>n.name==='start_command'));
  index.update(analyzer.analyze(header,'#define UNRELATED 0\n#define DISPATCH() stop_command()\n'));
  const items=runNavigation(index,{kind:'investigate',id,directOnly:true})!.items;
  assert.ok(!items.some(item=>item.name==='start_command'));
  assert.ok(items.some(item=>item.kind==='call' && item.name==='log_call'));
  const value=runNavigation(index,{kind:'investigate',id:index.symbolsNamed('value')[0].id,directOnly:true})!;
  assert.ok(value.items.some(item=>item.kind==='write' && item.name==='control'));
  assert.ok(!value.items.some(item=>item.kind==='input' && item.name==='start_command'));
  const children=runNavigation(index,{...graph,directOnly:true}).graph!.root.children;
  assert.ok(!children.some(n=>n.name==='start_command'));
  assert.ok(children.some(n=>n.name==='log_call'));
  const flow=runNavigation(index,{kind:'contextFlow',location:index.symbol(id)!.location,directOnly:true})!;
  assert.deepEqual(flow.children.map(n=>n.name),['log_call']);
  assert.deepEqual(runNavigation(index,{kind:'contextFlow',location:start.location,directOnly:true})!.parents,[]);
  const selection=runNavigation(index,{kind:'selection',key:uri,uri,offset:caller.indexOf('DISPATCH'),directOnly:true});
  assert.deepEqual(selection.candidates.map(symbol=>[symbol.name,symbol.location.line]),[['DISPATCH',1]]);
  for (const mode of ['callers','references'] as const) {
    const incoming=runNavigation(index,{kind:'salgu',id:start.id,mode,filter:'all',sort:'name',directOnly:true});
    assert.deepEqual(incoming.items,[]);
  }
});

test('direct selection keeps the pointer reference without carrying a previous callback target across an edit',()=>{
  const caller='extern void (*select_command)(void); void control(void){select_command();}';
  const targets='void start_command(void){} void stop_command(void){} void (*select_command)(void)=start_command;';
  const index=project(caller,targets), uri='file:///demo/0.c';
  const selection={kind:'selection',key:uri,uri,offset:caller.lastIndexOf('select_command')} as const;
  assert.deepEqual(runNavigation(index,selection).callback?.targets.map(t=>t.name),['start_command']);
  index.update(analyzer.analyze('file:///demo/1.c',targets.replace('=start_command','=stop_command')));
  const result=runNavigation(index,{...selection,directOnly:true});
  assert.deepEqual(result.callback?.targets ?? [],[]);
  assert.deepEqual(result.candidates.map(t=>[t.name,t.definition]),[['select_command',true]]);
  const id=index.symbolsNamed('control')[0].id;
  const items=runNavigation(index,{kind:'investigate',id,directOnly:true})!.items;
  assert.ok(!items.some(item=>item.name==='start_command'));
  assert.ok(items.some(item=>item.name==='select_command' && item.next===result.candidates[0].id));
  const stop=runNavigation(index,{kind:'investigate',id:index.symbolsNamed('stop_command')[0].id,directOnly:true})!;
  assert.ok(stop.items.some(item=>item.kind==='reference' && item.next===result.candidates[0].id));
});

test('direct navigation checks that a macro did not supply the call parentheses',()=>{
  const index=new RelationIndex(), header='file:///wrapper.h', uri='file:///caller.c';
  const text='#include "wrapper.h"\nvoid run(void){start_command OPEN; log_call /* keep */ ();}';
  for (const file of analyzer.derive([
    analyzer.analyze(header,'#define OPEN ()\n'),
    analyzer.analyze(uri,text),
    analyzer.analyze('file:///targets.c','void start_command(void){} void log_call(void){}')
  ])) index.update(file);
  const id=index.symbolsNamed('run')[0].id;
  const query={kind:'salgu',mode:'callees',id,filter:'all',sort:'source'} as const;
  assert.deepEqual(runNavigation(index,query).items.map(item=>item.name),['start_command','log_call']);
  index.update(analyzer.analyze(header,'#define OPEN\n'));
  assert.deepEqual(runNavigation(index,{...query,directOnly:true}).items.map(item=>item.name),['log_call']);
});

test('direct callers and callees recover the source invocation after its header macro disappears',()=>{
  const index=new RelationIndex(), header='file:///h.h', uri='file:///caller.c';
  const text='#include "h.h"\nvoid caller(void){DISPATCH();}';
  for (const file of analyzer.derive([
    analyzer.analyze(header,'#define DISPATCH() bar()\n'),
    analyzer.analyze(uri,text),
    analyzer.analyze('file:///x.c','void DISPATCH(void){} void bar(void){}')
  ])) index.update(file);
  const caller=index.symbolsNamed('caller')[0], target=index.symbolsNamed('DISPATCH').find(s=>s.kind==='function')!;
  const selector={kind:'selection',uri,key:uri,offset:text.indexOf('DISPATCH'),directOnly:true} as const;
  const query={kind:'salgu',mode:'callees',id:caller.id,filter:'all',sort:'source',directOnly:true} as const;
  assert.deepEqual(runNavigation(index,selector).candidates.map(s=>s.kind),['macro']);
  index.update(analyzer.analyze(header,''));
  assert.deepEqual(runNavigation(index,selector).candidates.map(s=>s.id),[target.id]);
  assert.deepEqual(runNavigation(index,query).items.map(item=>item.name),['DISPATCH']);
  assert.deepEqual(runNavigation(index,{...query,id:target.id,mode:'callers'}).items.map(item=>item.name),['caller']);
  const trace=runNavigation(index,{kind:'investigate',id:caller.id,directOnly:true})!;
  assert.deepEqual(trace.items.filter(item=>item.name==='DISPATCH').map(item=>item.kind),['call']);
});

test('repeated includes respect header guards and an explicit guard reset',()=>{
  const index=new RelationIndex(), main='file:///caller.c', wrapper='file:///wrapper.h';
  const source='#include "h.h"\n#undef DISPATCH\n#include "wrapper.h"\nvoid caller(void){DISPATCH();}';
  for (const file of analyzer.derive([
    analyzer.analyze('file:///h.h','#ifndef H_H\n#define H_H\n#define DISPATCH() bar()\n#endif\n'),
    analyzer.analyze(wrapper,''),analyzer.analyze(main,source),
    analyzer.analyze('file:///other.c','void DISPATCH(void){} void bar(void){}')
  ])) index.update(file);
  const select=()=>runNavigation(index,{kind:'selection',key:main,uri:main,offset:source.lastIndexOf('DISPATCH'),directOnly:true})
    .candidates.map(s=>s.kind);
  assert.deepEqual(select(),['function']);
  index.update(analyzer.analyze(wrapper,'#include "h.h"\n'));
  assert.deepEqual(select(),['function']);
  index.update(analyzer.analyze(wrapper,'#undef H_H\n#include "h.h"\n'));
  assert.deepEqual(select(),['macro']);
});

test('guarded include paths share one definition without exhausting the traversal limit',()=>{
  const index=new RelationIndex();
  for (let i=0;i<16;i++) {
    const body=i===0 ? '#define DISPATCH() bar()' : '#include "h'+(i-1)+'.h"'+(i>1?'\n#include "h'+(i-2)+'.h"':'');
    index.update(analyzer.analyze('file:///h'+i+'.h','#ifndef GUARD_'+i+'\n#define GUARD_'+i+'\n'+body+'\n#endif\n'));
  }
  const key='file:///main.c',source='#include "h15.h"\nvoid caller(void){DISPATCH();}';
  index.update(analyzer.analyze(key,source));
  index.update(analyzer.analyze('file:///other.c','void DISPATCH(void){}'));
  const result=runNavigation(index,{kind:'selection',key,uri:key,offset:source.indexOf('DISPATCH'),directOnly:true});
  assert.deepEqual(result.candidates.map(s=>s.kind),['macro']);
});

test('direct navigation observes source order for a macro definition and undef',()=>{
  const text=['void before(void){DISPATCH();}', '#define DISPATCH() bar()', 'void during(void){DISPATCH();}',
    '#undef DISPATCH', 'void after(void){DISPATCH();}'].join('\n');
  const index=project(text,'void DISPATCH(void){} void bar(void){}'), uri='file:///demo/0.c';
  for (const [name,kind] of [['before','function'],['during','macro'],['after','function']]) {
    const offset=text.indexOf('DISPATCH',text.indexOf(name));
    const selection=runNavigation(index,{kind:'selection',uri,key:uri,offset,directOnly:true});
    assert.deepEqual(selection.candidates.map(s=>s.kind),[kind],name);
  }
  const id=index.symbolsNamed('DISPATCH').find(s=>s.kind==='function')!.id;
  const query={kind:'salgu',mode:'callers',id,filter:'all',sort:'source',directOnly:true} as const;
  assert.deepEqual(runNavigation(index,query).items.map(item=>item.name),['after','before']);
});

test('an included undef cancels a macro from a nested or previous include',()=>{
  const wrapper='file:///w.h', header='file:///h.h', uri='file:///caller.c';
  for (const nested of [true,false]) {
    const index=new RelationIndex(), include='#include "h.h"\n';
    const text=(nested?'':include)+'#include "w.h"\nvoid caller(void){DISPATCH();}';
    for (const file of analyzer.derive([
      analyzer.analyze(header,'#define DISPATCH() bar()\n'),
      analyzer.analyze(wrapper,(nested?include:'')+'#undef DISPATCH\n'),
      analyzer.analyze(uri,text),
      analyzer.analyze('file:///x.c','void DISPATCH(void){} void bar(void){}')
    ])) index.update(file);
    const selection=runNavigation(index,{kind:'selection',uri,key:uri,offset:text.indexOf('DISPATCH'),directOnly:true});
    assert.deepEqual(selection.candidates.map(s=>s.kind),['function']);
  }
});

test('a newly included macro can shadow a static function and a conditional undef leaves both candidates',()=>{
  const index=new RelationIndex(), header='file:///w.h', uri='file:///caller.c';
  const text='static void DISPATCH(void){}\n#include "w.h"\nvoid caller(void){DISPATCH();}';
  for (const file of analyzer.derive([analyzer.analyze(header,''),analyzer.analyze(uri,text)])) index.update(file);
  const query={kind:'selection',uri,key:uri,offset:text.lastIndexOf('DISPATCH'),directOnly:true} as const;
  const definition='#define DISPATCH() bar()\n';
  index.update(analyzer.analyze(header,definition));
  assert.deepEqual(runNavigation(index,query).candidates.map(s=>s.kind),['macro']);
  index.update(analyzer.analyze(header,definition+'#if OPTIONAL\n#undef DISPATCH\n#endif\n'));
  assert.deepEqual(runNavigation(index,query).candidates.map(s=>s.kind).sort(),['function','macro']);
  const id=index.symbolsNamed('DISPATCH').find(s=>s.kind==='function')!.id;
  const {items}=runNavigation(index,{kind:'salgu',id,mode:'callers',filter:'all',sort:'source',directOnly:true});
  assert.deepEqual(items.map(i=>[i.name,i.candidate]),[['caller',true]]);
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

test('a Korean folder containing 에서 is not silently shortened to a different directory',()=>{
  const index=project('');
  for (const dir of ['M7','M7에서수신']) {
    index.update(analyzer.analyze('file:///work/app/'+encodeURIComponent(dir)+'/task.c','void emit(void){}'));
  }
  assert.deepEqual(runNavigation(index,{kind:'question',question:'./app/M7에서수신에서emit 호출부',roots:['file:///work']}).hits,[]);
  for (const sep of [' 에서 ','에서 ']) {
    const query='./app/M7에서수신'+sep+'emit 호출부';
    const r=runNavigation(index,{kind:'question',question:query,roots:['file:///work']});
    assert.deepEqual(r.hits.map(hit=>decodeURI(hit.location.uri)),['file:///work/app/M7에서수신/task.c']);
  }
});
