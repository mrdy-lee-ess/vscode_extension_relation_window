import { callbackCandidate } from '../src/callback-graph';
import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createAnalyzer } from '../src/analyzer';
import { AnalysisWorkBudget } from '../src/analysis-budget';
import { BuildAnalysis } from '../src/build-analysis';
import { normalizeCompileContext } from '../src/build-context';
import { buildFixture } from './build-fixtures';
import { IncrementalAnalysis } from '../src/incremental-analysis';
import { FileAnalysis } from '../src/model';
import { RelationIndex } from '../src/relations';
import { suggestQueueCallbacks } from '../src/queue-callbacks';

let analyzer: Awaited<ReturnType<typeof createAnalyzer>>;
before(async () => {
  analyzer = await createAnalyzer(path.resolve('node_modules/web-tree-sitter/web-tree-sitter.wasm'), path.resolve('node_modules/tree-sitter-c/tree-sitter-c.wasm'));
});
function source(body: string, file = 'main.c', propagateCallbacks = true) {
  return analyzer.analyze('file:///queue/' + file, body, true, {expandMacros: true, propagateCallbacks});
}
function targets(files: FileAnalysis[], expression: string) {
  return files.flatMap(file => file.references).filter(ref =>
    ref.callKind === 'inferred' && ref.inference?.expression.replaceAll(' ', '') === expression);
}
const channel = `
typedef void (*CB)(void);
struct Msg {CB run; CB skip;};
struct Other {CB run;};
static void first(void){} static void second(void){}
static int a,b;
void post(void){
  struct Msg m,unsent;
  unsent.run=second;
  m.run=second; m.run=first; m.skip=second;
  xQueueSend(a,&m,0);
  m.run=second;
  xQueueSendFromISR(b,&m,0);
}
void receiveA(void){
  struct Msg fromA;
  if(xQueueReceive(a,&fromA,0)) fromA.run();
}
void receiveB(void){
  struct Msg fromB;
  xQueueReceive(b,&fromB,0);
  fromB.run();
}
void mismatch(void){
  struct Other another;
  xQueueReceive(a,&another,0);
  another.run();
}
`;

test('queues bind only the matching object, copied payload type and field at the send site', () => {
  const files = analyzer.derive([source(channel)]);
  assert.deepEqual(targets(files, 'fromA.run').map(ref => ref.name), ['first']);
  assert.deepEqual(targets(files, 'fromB.run').map(ref => ref.name), ['second']);
  assert.deepEqual(targets(files, 'another.run'), []);
  const [match] = targets(files, 'fromA.run');
  assert.equal(match.inference?.incomplete, true);
  assert.equal(match.analysis?.status, 'unresolved');
  assert.ok(files[0].references.some(ref => ref.indirect && ref.location.start === match.location.start));
  assert.match(match.inference!.reasons.join(' '), /queue/i);
  const index = new RelationIndex();
  files.forEach(file => index.update(file));
  assert.deepEqual(index.relations(match.targetId!, 'callers').map(group => [group.name,group.sites[0].callKind]),
    [['post','registered'],['receiveA','inferred']]);
});

const service = `
typedef void (*CB)(void);
struct Packet;
struct Mail;
struct Mail { int inbox; int unused; };
union Payload { struct { CB fn; } event; struct { CB fn; } call; };
struct Packet { union Payload data; void (*dispatch)(struct Packet*); };
#define SAVE(obj, member, value) do { (obj).member.fn=(value); } while(0)
#define xQueueSend(q,m,t) MPU_xQueueGenericSend(q,m,t,0)
static void handleEvent(struct Packet *item){
  CB local=item->data.event.fn;
  local();
}
static void handleCall(struct Packet *item){ item->data.call.fn(); }
static void detached(struct Packet *item){ item->data.event.fn(); }
static void setEvent(struct Packet *item){ item->dispatch=handleEvent; }
static void set(struct Packet *item,void (*proc)(struct Packet*)){ item->dispatch=proc; }
static void setCall(struct Packet *item){ void (*p)(struct Packet*)=handleCall; set(item,p); }
static void fill(struct Packet **out,union Payload *payload){
  struct Packet *p=allocate();
  if(p){
    p->data=*payload;
    *out=p;
  }
}
static void transmit(struct Mail *to,union Payload *payload,void (*setup)(struct Packet*)){
  struct Packet *p;
  fill(&p,payload);
  setup(p);
  xQueueSend(to->inbox,&p,0);
}
static void wrap(struct Mail *to,CB fn){
  union Payload event;
  SAVE(event,event,fn);
  transmit(to,&event,setEvent);
}
void post(struct Mail *to,CB fn){wrap(to,fn);}
void request(struct Mail *to,CB fn){
  union Payload call;
  SAVE(call,call,fn);
  transmit(to,&call,setCall);
}
void consume(void *param){
  struct Mail *mail=(struct Mail*)param;
  struct Packet *got;
  do {
    if(xQueueReceive(mail->inbox,&got,100)){
      if(got->dispatch) got->dispatch(got);
    }
  } while(1);
}
`;
const app = `
struct Mail;
void post(struct Mail*,void (*)(void));
void request(struct Mail*,void (*)(void));
static void first(void){}
static void second(void){}
void send(struct Mail *to){ post(to,first); request(to,second); }
`;
test('a copied request and its registered dispatcher stay paired through wrappers, output parameters and macros', () => {
  const files = analyzer.derive([source(service), source(app, 'app.c')]);
  const [event] = targets(files, 'local');
  assert.deepEqual(targets(files, 'local').map(ref => ref.name), ['first']);
  assert.deepEqual(targets(files, 'item->data.call.fn').map(ref => ref.name), ['second']);
  assert.deepEqual(targets(files, 'item->data.event.fn'), []);
  assert.deepEqual(targets(files, 'got->dispatch').map(ref => ref.name).sort(), ['handleCall','handleEvent']);
  const evidence = event.inference!.evidence.map(frame => files.find(f => f.uri === frame.location.uri)!.text.split('\n')[frame.location.line]);
  for (const step of ['post(to,first)', 'wrap(to,fn)', 'SAVE(event', 'transmit(to,&event', 'setup(p)', 'p->data=*payload', 'item->dispatch=handleEvent',
    'xQueueSend(to->inbox', 'xQueueReceive(mail->inbox', 'got->dispatch(got)', 'local=item->data.event.fn']) {
    assert.ok(evidence.some(line => line.includes(step)), step);
  }
});

test('a received callback in an unevaluated local call keeps its variable reference and an unresolved call', () => {
  const files = [source(service),source(app,'app.c')];
  const expanded = analyzer.expand(files);
  const derived = analyzer.derive(files,undefined,undefined,true,{},expanded);
  const local = expanded[0].references.find(ref => ref.kind==='call' && ref.name==='local')!;
  assert.ok(local.flowKey && !local.indirect && !local.inference);
  const pending = [{...derived[0],references:[...derived[0].references.filter(ref =>
    ref.flowKey!==local.flowKey && !ref.id.includes(':queue:')),local]}, derived[1]];
  const result = suggestQueueCallbacks(expanded,pending);
  const site = result[0].references.filter(ref=>ref.flowKey===local.flowKey);
  assert.ok(site.some(ref=>ref.kind==='reference' && ref.name==='local'));
  assert.ok(site.some(ref=>ref.kind==='call' && ref.indirect && ref.inference?.incomplete));
  assert.deepEqual(targets(result,'local').map(ref=>ref.name),['first']);
  assert.equal(local.indirect,undefined);
});

test('a changed queue, payload or dispatcher breaks the path even when the request field names match', () => {
  const sender = source(app, 'app.c');
  const inputs = [source(service), sender];
  assert.equal(targets(analyzer.derive(inputs), 'local').length, 1);
  for (const changed of [
    service.replace('mail->inbox','mail->unused'),
    service.replace('setup(p);', ''),
    service.replace('p->data=*payload;', ''),
    service.replace('setup(p);', 'struct Packet *elsewhere; setup(elsewhere);'),
    service.replace('got->dispatch(got)', 'got->dispatch(0)'),
    service.replace('got->dispatch(got)', 'got->dispatch=0'),
    service.replace('local();', 'local=0; local();'),
    service.replace('SAVE(event,event,fn)', 'SAVE(event,call,fn)'),
  ]) {
    const files = analyzer.derive([source(changed), sender]);
    assert.deepEqual(targets(files, 'local').map(ref => ref.name), [], changed);
  }
});
test('a queue pass respects scope, cancellation and memory pressure', () => {
  const both = [source(service),source(app,'app.c')];
  assert.equal(targets(analyzer.derive(both), 'local').length, 1);
  for (const files of [
    analyzer.derive([both[0],source(app,'app.c',false)]),
    analyzer.derive(both, undefined, undefined, false),
    analyzer.derive(both, undefined, undefined, true, {shouldCancel: () => true}),
    analyzer.derive(both, () => true),
  ]) assert.deepEqual(targets(files, 'local'), []);
});

test('another receive or a pointer overwrite removes the old queued payload', () => {
  for (const replacement of ['got=0;', 'xQueueReceive(mail->unused,&got,0);', 'got=allocate();']) {
    const changed = service.replace('if(got->dispatch)',replacement + ' if(got->dispatch)');
    const files = analyzer.derive([source(changed), source(app,'app.c')]);
    assert.deepEqual(targets(files,'local').map(ref => ref.name), [], replacement);
  }
});

test('a receive through an alias invalidates the previous item even without a known layout', () => {
  for (const pointer of ['slot', '(void *)slot', '&*slot']) {
    const changed = channel.replace('if(xQueueReceive(a,&fromA,0)) fromA.run();', `
      xQueueReceive(a,&fromA,0);
      struct Msg *slot = &fromA;
      if(xQueueReceive(b,${pointer},0)) fromA.run();
    `);
    const files = analyzer.derive([source(changed)]);
    assert.ok(!targets(files,'fromA.run').some(ref => ref.name === 'first'), pointer);
  }
});

test('a byte write invalidates the received callback unless its size is zero', () => {
  for (const operation of ['memset','memcpy','memmove']) for (const size of ['sizeof fromA','0']) {
    const changed = channel.replace('fromA.run();', `{
      struct Msg empty = {0};
      ${operation}(&fromA,${operation === 'memset' ? '0' : '&empty'},${size});
      fromA.run();
    }`);
    assert.deepEqual(targets(analyzer.derive([source(changed)]),'fromA.run').map(ref => ref.name),
      size === '0' ? ['first'] : [], operation);
  }
});

test('only a shared external queue connects different files using a common payload header', () => {
  const header = source('typedef void (*CB)(void); struct Event { CB cb; };','event.h');
  const producer = source(`#include "event.h"
    int channel; static int local;
    static void run(void) {}
    void insert(void) { struct Event e = {.cb=run}; xQueueSend(channel,&e,0); xQueueSend(local,&e,0); }`, 'send.c');
  const consumer = source(`#include "event.h"
    extern int channel; static int local;
    void process(void){ struct Event a,b;
      xQueueReceive(channel,&a,0); a.cb();
      xQueueReceive(local,&b,0); b.cb();
    }`, 'receive.c');
  const files = analyzer.derive([header,producer,consumer]);
  assert.deepEqual(targets(files,'a.cb').map(ref => ref.name),['run']);
  assert.deepEqual(targets(files,'b.cb'),[]);
});

test('a registration that always returns before the send is not forwarded', () => {
  const files = analyzer.derive([source(channel.replace('m.run=second; m.run=first;', 'if(test()){m.run=first;return;}'))]);
  assert.deepEqual(targets(files, 'fromA.run').map(ref => ref.name), []);
});

test('different sender and receiver contexts must not match on just the struct and field name', () => {
  const code = `
    struct Port {int queue;}; struct Item {void (*fn)(void);};
    static struct Port left, right;
    static void event(void) {}
    static void write(struct Port *p) {
      struct Item m; m.fn=event; xQueueSend(p->queue,&m,0);
    }
    static void read(struct Port *p) {
      struct Item received; xQueueReceive(p->queue,&received,0); received.fn();
    }
    void run(void) {write(&left); read(&right);}
  `;
  assert.deepEqual(targets(analyzer.derive([source(code)]),'received.fn').map(ref => ref.name),[]);
  assert.deepEqual(targets(analyzer.derive([source(code.replace('read(&right)','read(&left)'))]),'received.fn').map(ref => ref.name),['event']);
});

test('the caller in another translation unit binds the sender and receiver to separate objects', () => {
  const api = source('struct Port {int queue;}; void write(struct Port*); void read(struct Port*);','api.h');
  const worker = source(`#include "api.h"
    struct Item {void (*fn)(void);};
    static void event(void) {}
    void write(struct Port *p) {struct Item m; m.fn=event; xQueueSend(p->queue,&m,0);}
    void read(struct Port *p) {struct Item next; xQueueReceive(p->queue,&next,0); next.fn();}
  `,'worker.c');
  const caller = (port: string) => source(`#include "api.h"
    static struct Port left, right;
    void run(void) {write(&left); read(&${port});}
  `,'app.c');
  const cache = new IncrementalAnalysis();
  for (const port of ['left','right','left']) {
    const files = [api,worker,caller(port)];
    const incremental = cache.derive(files, dirty => analyzer.derive(dirty));
    for (const result of [incremental,analyzer.derive(files)])
      assert.deepEqual(targets(result,'next.fn').map(ref=>ref.name),port === 'left' ? ['event'] : []);
  }
});

test('a call to a different static receiver never suppresses a task on incremental or full analysis', () => {
  const worker = source(service.replace('void consume(', 'static void consume('));
  const producer = source(app,'app.c');
  const cache = new IncrementalAnalysis();
  for (const call of ['', 'consume();']) {
    const other = source(`
      static int q;
      static void consume(void) {}
      void unrelated(void) {int x; xQueueSend(q,&x,0); ${call}}
    `, 'other.c');
    const inputs = [worker,producer,other];
    const incremental = cache.derive(inputs, dirty => analyzer.derive(dirty));
    for (const result of [incremental,analyzer.derive(inputs)])
      assert.deepEqual(targets(result,'local').map(ref=>ref.name),['first']);
  }
});

test('two receives from one queue must not swap the dispatcher and argument', () => {
  const changed = service.replace('if(got->dispatch) got->dispatch(got);',
    'struct Packet *other; xQueueReceive(mail->inbox,&other,0); got->dispatch(other);');
  const files = analyzer.derive([source(changed),source(app,'app.c')]);
  assert.deepEqual(targets(files,'local').map(ref => ref.name),[]);
});

test('an extra argument from the original message cannot authorize another message’s callback', () => {
  const input = `
    struct Msg { void (*fn)(void); void (*dispatch)(struct Msg*, struct Msg*); };
    int q;
    static void handler(void) {}
    static void process(struct Msg* actual, struct Msg* extra) {actual->fn();}
    void send(void) {struct Msg m; m.fn=handler; m.dispatch=process; xQueueSend(q,&m,0);}
    void receive(void) {
      struct Msg first,second; xQueueReceive(q,&first,0); xQueueReceive(q,&second,0);
      first.dispatch(&second,&first);
    }
  `;
  assert.deepEqual(targets(analyzer.derive([source(input)]),'actual->fn'),[]);
  const paired = input.replace('(&second,&first)','(&first,&second)');
  assert.deepEqual(targets(analyzer.derive([source(paired)]),'actual->fn').map(ref => ref.name),['handler']);
});

test('the pass stops before reading unrelated flow pages and drops partial additions on cancellation', () => {
  const files = [source(channel),source('void unrelated(void) { foo(); }','outside.c')];
  const expanded = analyzer.expand(files);
  const derived = analyzer.derive(files,undefined,undefined,true,{},expanded).map(file => ({...file,
    references:file.references.filter(ref => ref.callKind !== 'inferred')}));
  Object.defineProperty(expanded[1].programs![0],'body',{get(){throw Error('irrelevant flow page');}});
  const complete = suggestQueueCallbacks(expanded,derived);
  assert.equal(targets(complete,'fromA.run').length,1);
  let checks=0;
  assert.equal(suggestQueueCallbacks(expanded,derived,{shouldCancel:()=>++checks>5}),derived);
  assert.equal(suggestQueueCallbacks(expanded,derived,{},()=>true),derived);
});

test('queue work has its own bounded automatic pass and honors explicit hard limits', () => {
  const files = [source(channel)];
  const expanded = analyzer.expand(files);
  const unresolved = analyzer.derive(files,undefined,undefined,true,{},expanded).map(file => ({...file,
    references:file.references.filter(ref => ref.callKind !== 'inferred')}));
  const id = files[0].symbols.find(s=>s.name==='post')!.id;
  const automatic = new AnalysisWorkBudget(undefined,true);
  automatic.consume(id,automatic.maximum.functionWork+1);
  assert.equal(automatic.exhausted(id),true);
  const previous = automatic.usage().callbacks;
  const complete = suggestQueueCallbacks(expanded,unresolved,{workBudget:automatic});
  assert.deepEqual(targets(complete,'fromA.run').map(ref=>ref.name),['first']);
  const work = automatic.usage().callbacks - previous;
  assert.ok(work > 1);
  assert.equal(automatic.usage(id).callbacks,previous);
  for (const limits of [{projectWork:work-1,functionWork:work}, {projectWork:work,functionWork:1}]) {
    const budget = new AnalysisWorkBudget(limits);
    assert.equal(suggestQueueCallbacks(expanded,unresolved,{workBudget:budget}),unresolved);
    assert.ok(budget.usage().callbacks > 0);
    if (limits.projectWork < work) assert.equal(budget.projectExhausted,true);
  }
  for (const kind of ['shouldCancel','memoryPressure']) {
    const budget = new AnalysisWorkBudget(undefined,true);
    const stop = () => budget.usage().callbacks >= work-1;
    const result = suggestQueueCallbacks(expanded,unresolved,
      {workBudget:budget,shouldCancel:kind === 'shouldCancel' ? stop : undefined},kind === 'memoryPressure' ? stop : undefined);
    assert.equal(result,unresolved);
  }
});

test('a queue and worker defined in a shared header retain independent build contexts', async () => {
  const f = buildFixture({
    'a.c':'#include "private.h"\nstatic void left(void){} void a(void){submit(left);}',
    'b.c':'#include "private.h"\nstatic void right(void){} void b(void){submit(right);}',
    'private.h':`
      struct Task { void (*cb)(void); };
      static int inbox;
      static void submit(void (*fn)(void)) {
        struct Task item; item.cb=fn; xQueueSend(inbox,&item,0);
      }
      static void worker(void) {
        struct Task job; xQueueReceive(inbox,&job,0); job.cb();
      }
    `
  });
  const raw = [...f.texts].map(([uri,text]) => analyzer.analyze(uri,text));
  const units = await Promise.all(['a.c','b.c'].map(name => normalizeCompileContext({
    profileId:'test', sourceUri:'file:///p/'+name, cwdUri:'file:///p', dialect:'posix',
    argv:['gcc','-c',name], evidence:[]
  }, f.fs)));
  const entry = { id:'test', rootUri:'file:///p', entryUri:'file:///p/Makefile', cwdUri:'file:///p',
    dialect:'make' as const, args:[], evidence:[] };
  const prepared = await new BuildAnalysis().prepare(analyzer,raw,{
    id:'test',entry,fingerprint:'test',units,coverage:'partial',dependencies:[],relevantEnvironment:[],issues:[]
  },new AnalysisWorkBudget());
  const files = analyzer.derive(prepared);
  const headers = files.filter(file => file.uri.endsWith('/private.h'));
  assert.equal(headers.length,2);
  assert.deepEqual(headers.map(file => targets([file],'job.cb').map(ref => ref.name)),[['left'],['right']]);
});

test('a forwarded queue handle keeps the original global identity', () => {
  const files = analyzer.derive([source(`
    int a,b;
    struct Event {void (*cb)(void);};
    static void left(void) {}
    static void right(void) {}
    static void insert(int q,void (*fn)(void)) {
      struct Event e; e.cb=fn; xQueueSend(q,&e,0);
    }
    void submit(void) { insert(a,left); insert(b,right); }
    void consumer(void) { struct Event next; xQueueReceive(a,&next,0); next.cb(); }
  `)]);
  assert.deepEqual(targets(files,'next.cb').map(ref=>ref.name),['left']);
});

test('editing only the registering function replaces the queue candidate and keeps other dispatchers intact', () => {
  const transport = source(service);
  const cache = new IncrementalAnalysis();
  for (const name of ['first', 'second', '', 'first']) {
    const client = source(app.replace('post(to,first);', name ? `post(to,${name});` : ''), 'app.c');
    const files = cache.derive([transport,client], dirty => analyzer.derive(dirty));
    assert.deepEqual(targets(files, 'local').map(r=>r.name), name ? [name] : []);
    assert.deepEqual(targets(files, 'item->data.call.fn').map(r=>r.name), ['second']);
  }
});

test('queue evidence takes priority over joined callback candidates at the same call', () => {
  const files = [source(channel)];
  const expanded = analyzer.expand(files);
  const [derived] = analyzer.derive(files,undefined,undefined,true,{},expanded);
  const [exact] = targets([derived], 'fromA.run');
  const joined = {...exact,id:'joined',inference:{...exact.inference!,reasons:[callbackCandidate],evidence:[]}};
  const input = {...derived,callbackFallback:{sites:1,withTargets:1,added:1},
    references:derived.references.map(ref=>ref.id===exact.id?joined:ref)};
  const result = suggestQueueCallbacks(expanded,[input]);
  const rows = targets(result,'fromA.run');
  assert.equal(rows.length,1);
  assert.ok(rows[0].inference?.evidence.some(frame=>/queue/i.test(frame.reason)));
  assert.equal(result[0].callbackFallback?.added,0);
});

for (const stop of ['memory','cancelled'] as const) test('a stop after registrations stays retryable during queue recovery · '+stop,()=>{
  const raw = source(channel + '\nvoid busy(void){1;1;}');
  const workBudget=new AnalysisWorkBudget(undefined,true);
  workBudget.consumeProject(1_000_000,'callbacks');
  workBudget.consume(raw.symbols.find(s=>s.name==='busy')!.id,399_999,'callbacks',()=>true);
  let registered=false, outcome:string|undefined;
  const [file]=analyzer.derive([raw],()=>registered&&stop==='memory',undefined,true,{workBudget,
    shouldCancel:()=>registered&&stop==='cancelled',onProgress:p=>{
      if(p.stage==='registrations' && p.outcome)registered=true;
      if(p.outcome)outcome=p.outcome;
    }});
  assert.equal(outcome,stop);
  assert.ok(file.callbackDiagnostics?.some(d=>d.kind===stop));
  assert.equal(targets([file],'fromA.run').length,0);
});
