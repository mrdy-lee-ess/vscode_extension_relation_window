import {before, test} from 'node:test';
import assert from 'node:assert/strict';
import {createAnalyzer} from '../src/analyzer';
import {RelationIndex} from '../src/relations';
import {AnalysisWorkBudget} from '../src/analysis-budget';
import type {FileAnalysis} from '../src/model';

let parser: Awaited<ReturnType<typeof createAnalyzer>>;
before(async () => { parser = await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm', 'node_modules/tree-sitter-c/tree-sitter-c.wasm'); });
const table = 'static void one(void){} static void two(void){} static const struct Ops ops={.start=one,.stop=two};' +
  'const struct Ops *get_ops(void){return &ops;}';
const stage = 'static const struct Ops *saved; void install(const struct Ops *p){if(p){saved=p;set_stop(p->stop);}}' +
  'void run(void){if(saved && saved->start) saved->start();}';
const diag = 'static CB action;void set_stop(CB cb){if(cb) action=cb;}void end(void){if(action)action();}';
const start = 'void init(void){install(get_ops());}';
function sources(...texts: string[]) {
  return texts.map((text,n) => parser.analyze('file:///static/'+n+'.c',
    'typedef void(*CB)(void);struct Ops {CB start,stop;};' + text, true, {expandMacros:false,propagateCallbacks:false}));
}
function query(files: FileAnalysis[]) {
  const index = new RelationIndex();
  files.forEach(f=>index.update(f));
  const symbol = (name:string) => index.symbolsNamed(name).find(s=>s.definition && s.kind==='function')!;
  const sites = (name:string, mode:'callers'|'callees'='callees') => index.relations(symbol(name).id,mode)
    .flatMap(g=>g.sites.filter(r=>r.kind==='call' && r.callKind==='registered'));
  return {sites, targets:(name:string)=>sites(name).map(s=>s.name),index,symbol};
}

test('Level 2 follows a table getter, conditional installation and a forwarded field without pointer propagation',()=>{
  const files = sources(table, stage, diag, start);
  const budget = new AnalysisWorkBudget({functionWork:1,projectWork:1});
  const result = query(parser.basic(files,{workBudget:budget}));
  assert.deepEqual(result.targets('run'),['one']);
  assert.deepEqual(result.targets('end'),['two']);
  assert.equal(budget.usage().callbacks,0);
  for(const [name,target] of [['run','one'],['end','two']]){
    const [site] = result.sites(name);
    assert.ok(site.inference?.incomplete);
    assert.ok(new Set(site.inference.evidence.map(e=>e.location.uri)).size>=3);
    assert.equal(result.sites(target,'callers')[0].functionId,result.symbol(name).id);
    assert.ok(!result.index.relations(result.symbol(name).id,'callees','all','name',false,false,{directOnly:true})
      .some(g=>g.name===target));
  }
  const updated = query(parser.basic([...files.slice(0,3), ...sources('void unrelated(void){}').map(f=>parser.analyze(files[3].uri,f.text))]));
  assert.deepEqual(updated.targets('run'),[]);
  assert.deepEqual(updated.targets('end'),[]);
});

test('Level 2 follows a registered structure copy and distinct callback objects',()=>{
  const files=sources('static void first(void){} void start(void){struct Ops local;local.start=first;register_ops(&local);}',
    'static struct Ops active;void register_ops(const struct Ops *in){if(in)active=*in;} void run(void){active.start();}',
    'static struct Ops active;void other(void){active.start();}');
  const r=query(parser.basic(files));
  assert.deepEqual(r.targets('run'),['first']);
  assert.deepEqual(r.targets('other'),[]);
});

test('Level 2 keeps multiple explicit registrations distinct and excludes unrelated tables',()=>{
  const main='static CB selected; void set_cb(CB cb){ selected=cb; }void run(void){selected();}';
  const calls='void a(void){} void b(void){} void unused(void){} void init(void){set_cb(a);set_cb(b);other(unused);}';
  const r=query(parser.basic(sources(main,calls)));
  assert.deepEqual(r.targets('run').sort(),['a','b']);
  assert.ok(r.sites('run').every(site=>site.ambiguous));
});

test('Level 2 rejects missing, shadowed, overwritten and ambiguous registration paths',()=>{
  for(const action of [
    [table,stage,diag,'void init(void){void (*install)(const struct Ops*);install(get_ops());}'],
    [table,stage,diag,start,'const struct Ops *get_ops(void){return &other;}'],
    [table,stage.replace('saved=p;', 'saved=p;saved=0;'),diag,start],
    [table,stage.replace('saved=p;', 'p=0;saved=p;'),diag,start],
    [table,stage,diag,start.replace('install(get_ops())','install(unknown())')],
    [table.replace('return &ops;', 'mutate();return &ops;'),stage,diag,start]
  ]) assert.deepEqual(query(parser.basic(sources(...action))).targets('run'),[],action.join('\n'));
});

test('Level 2 survives an unrelated exhausted deep budget and avoids duplicate snapshots',()=>{
  const files=sources(table,stage,diag,start,'void heavy(int i){while(i) i=i+1;}')
    .map(f=>parser.analyze(f.uri, f.text));
  const budget=new AnalysisWorkBudget({functionWork:1,projectWork:1});
  const result=query(parser.derive(files,undefined,undefined,true,{workBudget:budget}));
  assert.ok(budget.projectExhausted);
  assert.deepEqual(result.targets('end'),['two']);
  assert.deepEqual(result.targets('run'),['one']);
});

test('a separate lifecycle reset permits a candidate while a clear in the calling function does not',()=>{
  const install = 'void go(void){} void setup(void){struct Ops ops;ops.start=go;set(&ops);}';
  const store = 'static struct Ops active;void set(const struct Ops *p){if(p)active=*p;}' +
    'void reset(void){active.start=NULL;} void run(void){active.start();}';
  const independent=query(parser.basic(sources(install,store)));
  assert.deepEqual(independent.targets('run'),['go']);
  assert.ok(independent.sites('run')[0].inference?.incomplete);
  const overwritten=query(parser.basic(sources(install,store.replace('active.start();','active.start=0;active.start();'))));
  assert.deepEqual(overwritten.targets('run'),[]);
});

const store='void a(void){} void b(void){} static CB selected; void set_cb(CB cb){selected=cb;}';
test('only an unambiguous definition in the current preprocessing context can extend a path',()=>{
  for(const files of [
    sources(table.replace('static void one(void){}','void one(void);'),stage,start),
    sources(table.replace('static void one(void){}','void one(void);'),stage,start,'void one(void){}','void one(void){}'),
    sources(store + 'void run(void){selected();}\n#define a b\nvoid init(void){set_cb(a);}'),
    sources(store + 'void run(void){selected();}\n#define IGNORE(x) ((void)0)\nvoid init(void){IGNORE(set_cb(a));}'),
    sources(store.replace('set_cb(CB cb)','set_cb(CB,CB cb)') + 'void run(void){selected();} void init(void){set_cb(a,b);}')
  ]) {
    for(const result of [parser.basic(files), parser.derive(files)]) assert.deepEqual(query(result).targets('run'),[],files[0].text);
  }
});

test('object writes through aliases and mutually exclusive branches invalidate local copies',()=>{
  for(const statements of [
    'struct Ops *alias=&o; o.start=a; alias->start=b; reg(&o);',
    'if(x){o.start=a;}else{reg(&o);}',
    'if(x){o.start=a; return; reg(&o);}',
    'o.start=a; clear(&o); reg(&o);'
  ]){
    const files=sources('void a(void){}void b(void){} static struct Ops active;void reg(const struct Ops*p){active=*p;}'+
      'void run(void){active.start();} void init(int x){struct Ops o={0};'+statements+'}');
    assert.deepEqual(query(parser.basic(files)).targets('run'),[],statements);
  }
});

test('a stored pointer cannot bypass an unknown change to its address',()=>{
  for(const statement of ['CB *ptr=&selected; *ptr=b;', 'clear(&selected);','selected=0;']){
    const files=sources(store+'void init(void){set_cb(a);} void run(void){'+statement+'selected();}');
    assert.ok(!query(parser.basic(files)).targets('run').includes('a'),statement);
  }
});

test('a static function in another file cannot shadow a stored callback, including explicit dereference',()=>{
  for(const call of ['selected()', '(*selected)()']){
    const files=sources(store+'void init(void){set_cb(a);}void run(void){'+call+';}','static void selected(void){}');
    assert.deepEqual(query(parser.basic(files)).targets('run'),['a']);
  }
});

test('a registered literal table address needs no getter and a hot setter cannot erase earlier candidates',()=>{
  const ops=table.slice(0,table.indexOf('const struct Ops *get_ops'));
  const main=ops+'void init(void){'+'install(&ops);'.repeat(40)+'}';
  const result=query(parser.basic(sources(main,stage,diag)));
  assert.deepEqual(result.targets('run'),['one']);
  assert.deepEqual(result.targets('end'),['two']);
  assert.ok(result.sites('run')[0].inference?.incomplete);
});

test('an include guard does not make the only definition of a registered function conditional',()=>{
  const files=sources(table, stage, diag, start);
  const header=parser.analyze('file:///static/ops.h','#ifndef OPS_H\n#define OPS_H\n'+files[0].text+'\n#endif\n');
  const setup=parser.analyze(files[3].uri,'#include "ops.h"\n'+start);
  assert.deepEqual(query(parser.basic([header,files[1],files[2],setup])).targets('run'),['one']);
});

test('static paths do not cross macro writes or mutually exclusive switch cases',()=>{
  for (const code of [
    '#define CLEAR(x) x=0\n'+store.replace('selected=cb;','CLEAR(cb);selected=cb;')+'void init(void){set_cb(a);}void run(void){selected();}',
    '#define CLEAR() selected=0\n'+store+'void init(void){set_cb(a);}void run(void){CLEAR();selected();}',
    'void a(void){}static struct Ops active;void reg(struct Ops *p){active=*p;} void run(void){active.start();}'+
    'void init(int i){struct Ops o={0};switch(i){case 1:o.start=a;break;case 2:reg(&o);break;}}'
  ]) {
    const files=sources(code);
    for(const result of [parser.basic(files), parser.derive(files)]) assert.deepEqual(query(result).targets('run'),[],code);
  }
});

test('independent fixed slot writes have linear registration work',()=>{
  const writes=Array.from({length:500},(_,n)=>'slots['+n+']=a;').join('');
  const files=sources('void a(void){}static CB slots[500];void run(void){'+writes+'slots[0]();}');
  let work=0;
  assert.deepEqual(query(parser.basic(files,{onProgress:p=>work=p.evaluations})).targets('run'),['a']);
  assert.ok(work < 40_000,'evaluations '+work);
});

test('a range designator clearing several slots cannot leave the previous callback behind',()=>{
  for (const propagateCallbacks of [true,false]) {
    const text='typedef void(*CB)(void);void a(void){} static CB slots[4]={[1]=a,[0 ... 2]=0};void run(void){slots[1]();}';
    const file=parser.analyze('file:///range.c',text,true,{expandMacros:false,propagateCallbacks});
    assert.deepEqual(query(parser.basic([file])).targets('run'),[]);
  }
});

test('only reachable and compatible registration inputs can reach a consumer',()=>{
  for(const code of [
    store + 'void run(void){\n#if OPT\nset_cb(a);\n#else\nselected();\n#endif\n}',
    store + 'void init(void){if(0)set_cb(a);} void run(void){selected();}',
    store + 'void init(int i){if(i)return;else return;set_cb(a);} void run(void){selected();}',
    store + '\n#if OPTION\nvoid init(void){set_cb(a);}\n#else\nvoid run(void){selected();}\n#endif',
    'void a(void){}void b(void){}static struct Ops active;void reg(struct Ops *p,CB ignored){active=*p;}'+
      'void init(void){struct Ops o;o.start=a;reg(&o,(o.start=b));}void run(void){active.start();}'
  ]) assert.deepEqual(query(parser.basic(sources(code))).targets('run'),[],code);
});

test('a field cleared before installation cannot reuse its initializer or obscure other fields',()=>{
  const files=sources(table.replace('static const struct Ops','static struct Ops')+start.replace('install(','ops.start=0; install('),stage,diag);
  const result=query(parser.basic(files));
  assert.deepEqual(result.targets('run'),[]);
  assert.deepEqual(result.targets('end'),['two']);
});

test('writes through a named helper invalidate an escaped global table',()=>{
  const code=table.replace('static const struct Ops','static struct Ops')+
    'void clear(struct Ops*p){p->start=0;}void init(void){clear(&ops);install(&ops);}';
  assert.deepEqual(query(parser.basic(sources(code,stage,diag))).targets('run'),[]);
});

test('a constant branch return or a non-entered loop cannot supply an argument',()=>{
  for(const [action,want] of [['if(1)return;set_cb(a);',[]],['if(1){}else set_cb(a);',[]],
    ['while(0){set_cb(a);}',[]],['do{set_cb(a);}while(0);',['a']]] as const){
    const files=sources(store+'void init(void){'+action+'} void run(void){selected();}');
    assert.deepEqual(query(parser.basic(files)).targets('run'),want,action);
  }
});

test('one analysis can reuse basic paths with the same full input and still prefer ordered evidence',()=>{
  const raw=sources(store+'void init(void){set_cb(a);} void run(void){selected();}void local(void){CB cb=b;cb();}')
    .map(f=>parser.analyze(f.uri,f.text));
  const session={};
  const run=(files:FileAnalysis[])=>{
    let reused=false;
    const result=parser.derive(files,undefined,undefined,true,{registrationSession:session,onProgress:p=>{
      if(p.stage==='registrations' && p.cached) reused=true;
    }});
    return {result,reused};
  };
  parser.basic(raw,{registrationSession:session});
  const warm=run(raw);
  assert.equal(warm.reused,true);
  assert.deepEqual(warm.result,parser.derive(raw));
  const calls=warm.result[0].references.filter(r=>r.kind==='call'&&r.targetId&&r.name==='b');
  assert.equal(calls.length,1);
  assert.equal(calls[0].callKind,'inferred');
  assert.equal(run(raw.map(f=>parser.analyze(f.uri,f.text.replace('set_cb(a)','set_cb(b)')))).reused,false);
});

test('a cancelled basic scan cannot supply a registration session',()=>{
  const files=sources(store+'void init(void){set_cb(a);}void run(void){selected();}');
  const registrationSession={};
  parser.basic(files,{registrationSession,shouldCancel:()=>true});
  const r=parser.derive(files,undefined,undefined,false,{registrationSession});
  assert.deepEqual(query(r).targets('run'),['a']);
});

test('registrations are recalculated when directives or an include can change the binding',()=>{
  for(const directive of ['#define HOOK a','#include "callbacks.h"','#include <callbacks.h>']){
    const files=[parser.analyze('file:///static/macro.c',directive+'\ntypedef void(*CB)(void);'+store+
      'void init(void){set_cb(HOOK);}void run(void){selected();}')];
    const registrationSession={};
    parser.basic(files,{registrationSession});
    let reused=false;
    const result=parser.derive(files,undefined,undefined,true,{registrationSession,onProgress:p=>{
      if(p.stage==='registrations' && p.cached)reused=true;
    }});
    assert.equal(reused,false,directive);
    assert.deepEqual(result,parser.derive(files),directive);
  }
});

for (const reason of ['cancelled','memory'] as const) for (const stage of ['registrations','queue'] as const)
  test('one queue stop reports its own checks · '+reason+' after '+stage,()=>{
    const raw=parser.analyze('file:///stop.c','typedef void(*CB)(void); struct Msg{CB cb;};static int q;'+
      'void a(void){} void post(void){struct Msg msg;msg.cb=a;xQueueSend(q,&msg,0);}'+
      'void handle(void){struct Msg msg;xQueueReceive(q,&msg,0);msg.cb();}');
    let stop=false, checks=-1;
    const completions: {stage:string; evaluations:number}[]=[];
    const [file]=parser.derive([raw],()=>stop&&reason==='memory',undefined,true,{
      shouldCancel:()=>stop&&reason==='cancelled',
      onProgress:p=>{
        if(p.stage===stage && (stage==='registrations' ? !!p.outcome : !p.outcome))stop=true;
        if(p.outcome===reason) completions.push({stage:p.stage,evaluations:p.evaluations});
      },
      onQueue:summary=>{checks=summary.checks;}
    });
    assert.ok(checks>=0);
    assert.deepEqual(completions,[{stage:'queue',evaluations:checks}]);
    const detail=file.callbackDiagnostics?.find(d=>d.kind===reason);
    assert.equal(detail?.stage,'queue');
    assert.equal(detail?.evaluations,checks);
  });
