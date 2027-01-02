import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createAnalyzer } from '../src/analyzer';
import { suggestExplicitCallbacks } from '../src/explicit-callbacks';
import { RelationIndex } from '../src/relations';
import { CallbackProgress } from '../src/model';
import { AnalysisWorkBudget } from '../src/analysis-budget';

let analyzer: Awaited<ReturnType<typeof createAnalyzer>>;
before(async () => { analyzer = await createAnalyzer(path.resolve('node_modules/web-tree-sitter/web-tree-sitter.wasm'), path.resolve('node_modules/tree-sitter-c/tree-sitter-c.wasm')); });
const prelude = 'struct xxx {void (*cb_preprocess)(void);void (*cb_process)(void);};static void example_preprocess(void){}static void example_process(void){}';
const table = 'static const struct xxx bbb={.cb_preprocess=example_preprocess,.cb_process=example_process};';

test('a cancelled registration pass returns before scanning source and retains existing facts', () => {
  const raw = analyzer.analyze('file:///explicit-stop/early.c', prelude + 'void run(void){void(*cb)(void)=example_preprocess;cb();}');
  const complete = suggestExplicitCallbacks([raw], [raw]);
  const stopped = suggestExplicitCallbacks([raw], complete, { shouldCancel: () => true });
  assert.deepEqual(stopped[0].callbackRegistrations, complete[0].callbackRegistrations);
  assert.equal(stopped[0].references, complete[0].references);
  assert.ok(stopped[0].callbackDiagnostics?.some(detail => detail.kind === 'cancelled' && detail.stage === 'registrations'));
});

test('Stop within registration collection retains its prefix without caching it as complete', () => {
  const text = prelude + 'void(*cb)(void);void setup(void){' + 'cb=example_preprocess;'.repeat(10000) + '}';
  const raw = analyzer.analyze('file:///explicit-stop/middle.c', text);
  let cancelled = false, clock = 0;
  const stopped = suggestExplicitCallbacks([raw], [raw], {
    now: () => clock += 1000,
    shouldCancel: () => cancelled,
    onProgress: progress => { if (progress.symbol === 'setup' && progress.scopeEvaluations > 0) cancelled = true; }
  });
  const retained = stopped[0].callbackRegistrations ?? [];
  assert.equal(cancelled, true);
  assert.ok(retained.length > 0 && retained.length < 10000, String(retained.length));
  assert.ok(stopped[0].callbackDiagnostics?.some(detail => detail.kind === 'cancelled'));
  const retried = suggestExplicitCallbacks([raw], [raw]);
  assert.equal(retried[0].callbackRegistrations?.length, 10000);
  assert.ok(!retried[0].issues.some(issue => /cancelled/.test(issue)));
  assert.ok(retried[0].callbackRegistrations?.some(ref => ref.id === retained[0].id));
});
test('registration scans do not retain the next file’s call table while processing the first', () => {
  const files = ['one', 'two'].map(name => analyzer.analyze('file:///' + name + '.c',
    'static void target(void){} void run_' + name + '(void){void(*cb)(void)=target;cb();}'));
  const second = files[1], references = second.references;
  let reads = 0, readsAtFirstBody: number | undefined;
  Object.defineProperty(second, 'references', { get: () => { reads++; return references; } });
  const derived = suggestExplicitCallbacks(files, files, { onProgress: progress => {
    if (progress.symbol === 'run_one') readsAtFirstBody ??= reads;
  } });
  assert.equal(readsAtFirstBody, 1, 'only the existing-candidate scan should read the next file');
  for (const file of derived) {
    const call = file.references.find(ref => ref.callKind === 'registered');
    assert.ok(call?.targetId?.startsWith(file.uri + '#'));
  }
});

test('large registration passes bound progress notifications and report the final count', () => {
  const count = 256;
  const raw = analyzer.analyze('file:///progress.c', Array.from({ length: count }, (_, n) => 'void run_' + n + '(void){svc();}').join('\n'));
  const progress: CallbackProgress[] = [];
  suggestExplicitCallbacks([raw], [raw], { now: () => 0, onProgress: update => progress.push(update) });
  assert.ok(progress.length <= 3, 'expected at most start, first body and completion, got ' + progress.length);
  assert.equal(progress.at(-1)?.outcome, 'completed');
  assert.equal(progress.at(-1)?.functionsDone, count);
});

function project(sources: Record<string, string>, callbacks = false) {
  const raw = Object.entries(sources).map(([name, text]) => ({ ...analyzer.analyze('file:///demo/' + name, text), expandMacros: false }));
  const derived = analyzer.derive(raw, undefined, undefined, callbacks);
  const files = derived, index = new RelationIndex();
  files.forEach(file => index.update(file));
  return { raw, derived, files, index, refs: files.flatMap(file => file.references.filter(ref => ref.callKind === 'registered')) };
}

for (const callbacks of [false, true]) {
  test(`assignments without calls appear as registrations (full analysis ${callbacks})`, () => {
    const source = prelude + 'void run(void){void (*fp)(void)=example_preprocess;struct xxx local;local.cb_process=&example_process;}';
    const { files, index } = project({ 'main.c': source }, callbacks);
    const registrations = files[0].callbackRegistrations ?? [];
    assert.deepEqual(registrations.map(ref => ref.name), ['example_preprocess', 'example_process']);
    assert.ok(registrations.every(ref => ref.kind === 'reference' && ref.callKind === 'registered'));
    assert.deepEqual(registrations.map(ref => source.slice(ref.location.start, ref.location.end)), ['example_preprocess', '&example_process']);
    const run = index.symbols().find(symbol => symbol.name === 'run')!;
    const groups = index.relations(run.id, 'callees');
    assert.deepEqual(groups.map(group => group.name), ['example_preprocess', 'example_process']);
    assert.ok(groups.every(group => group.callKind === 'registered' && group.sites.every(site => site.kind !== 'call')));
    for (const name of ['example_preprocess', 'example_process']) {
      const target = index.symbols().find(symbol => symbol.name === name)!;
      assert.deepEqual(index.relations(target.id, 'callers').map(group => group.name), ['run']);
      assert.equal(index.graph(target.id, 'both', 1)?.callers?.[0].sites[0].kind, 'reference');
    }
  });
}

test('global pointer and aggregate initializers retain registration owners without calls', () => {
  const { files, index } = project({ 'main.c': prelude + table + 'static void (*fp)(void)=&example_preprocess;' });
  assert.deepEqual(files[0].callbackRegistrations?.map(ref => ref.name), ['example_preprocess', 'example_process', 'example_preprocess']);
  const target = index.symbols().find(symbol => symbol.name === 'example_preprocess')!;
  assert.deepEqual(index.relations(target.id, 'callers').map(group => group.name), ['bbb', 'fp']);
});

test('direct navigation retains written registrations and arguments independently of callback work', () => {
  const text = prelude + table + 'void setup(void){void (*fp)(void)=&example_preprocess;' +
    'svc_send_event(0,0,0,0,0,example_process);fp();}';
  const raw = analyzer.analyze('file:///direct/level1.c', text);
  const budget = new AnalysisWorkBudget({ functionWork: 1, projectWork: 1 });
  const limited = analyzer.derive([raw], undefined, undefined, true, { workBudget: budget });
  assert.ok(budget.projectExhausted);
  for (const files of [analyzer.basic([raw]), limited, [raw]]) {
    const index = new RelationIndex();
    files.forEach(file => index.update(file));
    const graph = (name: string, args = true) => index.graph(index.symbolsNamed(name)[0].id,
      'both', 1, {}, 'all', 'source', args, undefined, true)!;
    const registrations = graph('example_preprocess').callers!;
    assert.deepEqual(registrations.map(node => node.name), ['bbb', 'setup']);
    assert.deepEqual(registrations.flatMap(node => node.sites.map(site => [site.kind, site.callKind])),
      [['reference', 'registered'], ['reference', 'registered']]);
    assert.equal(registrations[0].sites[0].inference?.expression, 'bbb.cb_preprocess');
    assert.deepEqual(graph('example_process', false).callers!.map(node => node.name), ['bbb']);
    const incoming = graph('example_process').callers!.find(node => node.name === 'setup')!.sites;
    assert.deepEqual(incoming.map(site => [site.kind, site.argument?.callee, site.argument?.position]),
      [['reference', 'svc_send_event', 6]]);
    const outgoing = graph('setup').root.children;
    assert.deepEqual(outgoing.find(n => n.name === 'example_process')?.sites, incoming);
    assert.deepEqual(outgoing.find(n => n.name === 'example_preprocess')?.sites.map(s => s.kind), ['reference']);
    assert.ok(!graph('setup', false).root.children.some(n => n.name === 'example_process'));
    const refs = index.relations(index.symbolsNamed('example_process')[0].id, 'references', 'all', 'name', true, false, {directOnly: true});
    assert.equal(refs.flatMap(group => group.sites).length, 2);
    assert.ok(refs.every(group => group.sites.every(site => !site.callKind && !site.argument)));
  }
});

test('direct callback facts follow current definitions, including removal and local shadowing', () => {
  const {index} = project({
    'control.c': 'void setup(void){void (*slot)(void)=target;send(target);} void shadow(int target){send(target);}',
    'targets.c': 'void target(void){}'
  });
  const replace = (text: string) => index.update(analyzer.analyze('file:///demo/targets.c', text));
  const outgoing = () => index.relations(index.symbolsNamed('setup')[0].id, 'callees', 'all', 'name', true, false, {directOnly: true});
  replace('void reused(void){} void target(void){}');
  const target = index.symbolsNamed('target').find(symbol => symbol.kind === 'function')!;
  const sites = outgoing().find(group => group.symbol?.id === target.id)?.sites;
  assert.deepEqual(sites?.map(site => site.argument?.position ?? site.callKind), ['registered', 1]);
  assert.ok(sites?.every(site => !site.targetId || site.targetId === target.id));
  assert.deepEqual(index.relations(target.id, 'callers', 'all', 'name', true, false, {directOnly: true}).map(g => g.name), ['setup']);
  for (const text of ['void reused(void){}', 'int target;']) {
    replace(text);
    assert.deepEqual(outgoing().map(group => group.name), ['send']);
  }
});

test('static locals, array entries and conditional registrations survive the transition to detailed navigation', () => {
  const text = 'void first(void){} void second(void){} static void (*table[3])(void)={[2]=first};' +
    'static void (*list[])(void)={first,second}; void setup(int mode){static void (*sf)(void)=first;' +
    'void (*fp)(void)=mode?first:second; send(mode?first:second);}';
  const {index} = project({'entry.c': text});
  for (const directOnly of [true, false]) {
    const incoming = (name: string) => index.relations(index.symbolsNamed(name)[0].id, 'callers',
      'all', 'source', true, false, {directOnly}).flatMap(group => group.sites);
    const first = incoming('first');
    assert.deepEqual(first.filter(s => s.callKind === 'registered').map(s => s.inference?.expression).sort(),
      ['fp', 'list', 'sf', 'table[2]']);
    assert.equal(first.find(s => s.inference?.expression === 'table[2]')?.ambiguous, false);
    assert.ok(first.find(s => s.inference?.expression === 'list')?.inference?.reasons.some(r => r.includes('index is unknown')));
    for (const name of ['first', 'second']) {
      const sites = incoming(name);
      assert.ok(sites.every(site => site.kind === 'reference'));
      assert.equal(sites.find(s => s.inference?.expression === 'fp')?.ambiguous, true);
      assert.equal(sites.find(s => s.argument?.position === 1)?.ambiguous, true);
    }
  }
});

test('positional struct entries remain references while declared local arrays show storage', () => {
  const { index } = project({'positional.c': 'void target(void){} struct Ops {void (*cb)(void);};' +
    'void setup(void){struct Ops ops={target};void (*slots[])(void)={target};}'});
  const id = index.symbolsNamed('target')[0].id;
  for (const directOnly of [true, false]) {
    const sites = (mode: 'callers' | 'references') => index.relations(id, mode, 'all', 'name', false, false, {directOnly})
      .flatMap(group => group.sites);
    assert.deepEqual(sites('callers').map(s => s.inference?.expression), ['slots']);
    assert.equal(sites('references').length, 2);
  }
});

test('direct callback facts exclude unevaluated expressions and previous macro and pointer projections', () => {
  const header = 'file:///direct/attach.h';
  const code = '#include "attach.h"\nvoid handler(void){} void setup(void){void (*fp)(void);' +
    'ATTACH(fp,handler); sizeof(fp=handler); sizeof(send(handler)); send(fp); fp();}';
  const files = analyzer.derive([analyzer.analyze(header, '#define ATTACH(p,fn) p=fn\n'),
    analyzer.analyze('file:///direct/attach.c', code)]);
  const index = new RelationIndex();
  files.forEach(file => index.update(file));
  const id = index.symbolsNamed('handler')[0].id;
  assert.ok(index.relations(id, 'callers').length);
  const callers = () => index.relations(id, 'callers', 'all', 'source', true, false, {directOnly:true});
  assert.deepEqual(callers(), []);
  index.update(analyzer.analyze(header, '#define ATTACH(p,fn) p=0\n'));
  assert.deepEqual(callers(), []);
});

test('simple local/global pointers and local struct members resolve with full analysis off', () => {
  for (const body of [
    'void (*fp)(void)=example_preprocess;fp();',
    'void (*fp)(void);fp=&example_preprocess;fp();',
    'global=example_preprocess;global();',
    'struct xxx local={.cb_preprocess=example_preprocess};local.cb_preprocess();',
    'struct xxx local;local.cb_preprocess=example_preprocess;local.cb_preprocess();',
    'struct xxx local;struct xxx *p=&local;p->cb_preprocess=example_preprocess;p->cb_preprocess();'
  ]) {
    const { refs } = project({ 'main.c': prelude + 'void (*global)(void);void run(void){' + body + '}' });
    assert.deepEqual(refs.map(ref => ref.name), ['example_preprocess'], body);
  }
});

const arrayPrelude = 'typedef void (*CB)(void);void first(void){}void second(void){}';

test('fixed array slots use their object, numeric index and field at the invocation', () => {
  const text = arrayPrelude + 'static CB slots[4]={[2]=first,[3]=second};' +
    'struct Entry{CB cb;};static struct Entry rows[4]={[2].cb=second};' +
    'void run(int i){slots[2u]();slots[0]();slots[i]();rows[0x2].cb();' +
    'static CB local[3]={[2]=second};local[02]();CB other[3];other[2]=first;other[2]();}';
  const { refs } = project({'main.c':text});
  assert.deepEqual(refs.map(r => [r.inference?.expression, r.name]),
    [['slots[2u]', 'first'], ['rows[0x2].cb', 'second'], ['local[02]', 'second'], ['other[2]', 'first']]);
  assert.ok(refs.every(r => r.inference?.incomplete && r.inference.reasons.some(reason => /not proof/i.test(reason))));
});

test('positional callbacks retain their true array indices in compact and ordinary syntax', () => {
  const text = arrayPrelude + 'static CB slots[]={0,first,0,second};' +
    'void run(void){CB local[]={0,second,first};slots[0]();slots[1]();slots[2]();slots[3]();local[0]();local[1]();local[2]();}';
  for (const propagateCallbacks of [false, true]) {
    const raw = analyzer.analyze('file:///positions.c', text, true, {expandMacros:false, propagateCallbacks});
    const [file] = analyzer.basic([raw]);
    assert.deepEqual(file.references.filter(r => r.callKind === 'registered').map(r => [r.inference?.expression, r.name]),
      [['slots[1]', 'first'], ['slots[3]', 'second'], ['local[1]', 'second'], ['local[2]', 'first']]);
  }
});

test('sparse callback tables stay compact and old filtered entries without positions are never renumbered', () => {
  const text = arrayPrelude + 'static CB slots[]={' + '0,'.repeat(2000) + 'first};void run(void){slots[0]();slots[2000]();}';
  const raw = analyzer.analyze('file:///sparse.c', text, true, {expandMacros:false, propagateCallbacks:false});
  const init = raw.registrationInitializers![0].value;
  assert.equal(init.kind, 'initializer');
  assert.equal(init.entries.length, 1);
  const calls = () => analyzer.basic([raw])[0].references.filter(r => r.callKind === 'registered').map(r => r.inference?.expression);
  assert.deepEqual(calls(), ['slots[2000]']);
  delete init.entries[0].position;
  assert.deepEqual(calls(), []);
});

test('sparse numeric designators do not retain thousands of unrelated zero entries', () => {
  const zeros = Array.from({length:2000}, (_, n) => '[' + (n + 1) + ']=0');
  const text = arrayPrelude + 'static CB slots[]={[0]=first,' + zeros.join(',') + '};void run(void){slots[0]();}';
  const raw = analyzer.analyze('file:///sparse-designators.c', text, true, {expandMacros:false, propagateCallbacks:false});
  const init = raw.registrationInitializers![0].value;
  assert.equal(init.kind, 'initializer');
  assert.equal(init.entries.length, 1);
  assert.deepEqual(analyzer.basic([raw])[0].references.filter(r => r.callKind === 'registered').map(r => r.name), ['first']);
});

test('pointer updates invalidate the alias and subsequent writes invalidate the affected array', () => {
  for (const update of ['p++', '(p)++', '++(p)', 'p+=1']) {
    const text = arrayPrelude + 'void run(void){CB slots[]={first,second};CB *p=slots;' + update +
      ';p[0]();slots[0]();*p=first;slots[1]();}';
    for (const propagateCallbacks of [false, true]) {
      const raw = analyzer.analyze('file:///pointer-update.c', text, true, {expandMacros:false, propagateCallbacks});
      const refs = analyzer.basic([raw])[0].references.filter(r => r.callKind === 'registered');
      assert.deepEqual(refs.map(r => [r.inference?.expression,r.name]), [['slots[0]', 'first']], update);
    }
  }
});

test('array decay applies to dereferencing, member arrays and subarrays', () => {
  for (const body of [
    'CB slots[]={first};*slots=second;slots[0]();',
    'CB slots[]={first};slots[0]=second;(*slots)();',
    'struct X{CB t[2];};struct X x={.t[0]=first};CB *p=x.t;p[0]=second;x.t[0]();',
    'struct X{CB a;};struct X rows[2]={[0].a=first};rows->a=second;rows[0].a();',
    'CB slots[]={first};CB *p,*q;q=p=slots;q[0]=second;slots[0]();',
    'CB slots[]={first};CB *p=slots,*q;*(q=p)=second;slots[0]();',
    'CB slots[2][2]={[0][0]=first};CB *p=slots[0];p[0]=second;slots[0][0]();'
  ]) {
    const text = arrayPrelude + 'void run(void){' + body + '}';
    assert.deepEqual(project({'main.c':text}).refs.map(r => r.name), ['second'], body);
  }
});

test('pointer typedef updates and compound pointer arguments cannot retain stale array callbacks', () => {
  for (const action of ['p++;p[0]();', 'mutate(p++);slots[0]();', '(p++)[0]=second;slots[0]();',
    'mutate((i,p));slots[0]();', 'CB *s=p++;s[0]=second;slots[0]();', '*p++=second;slots[0]();',
    '*++p=first;slots[1]();', 'CB *q;mutate(q=p);slots[0]();']) {
    const text = arrayPrelude + 'typedef CB *CBP;void run(int i){CB slots[]={first,second};CBP p=slots;' + action + '}';
    for (const propagateCallbacks of [false, true]) {
      const raw = analyzer.analyze('file:///alias-argument.c', text, true, {expandMacros:false, propagateCallbacks});
      const refs = analyzer.basic([raw])[0].references.filter(r => r.callKind === 'registered');
      assert.deepEqual(refs.map(r => r.name), [], action);
    }
  }
});

test('a callback copied out of a fixed slot keeps the earlier value after the table changes', () => {
  const text = arrayPrelude + 'void run(int i){CB slots[]={first,second};CB *p=slots;CB saved=p[1];' +
    'slots[1]=first;saved();slots[1]();saved=slots[i];saved();}';
  const { refs } = project({'main.c':text});
  assert.deepEqual(refs.map(r => [r.inference?.expression,r.name]), [['saved', 'second'], ['slots[1]', 'first']]);
  assert.ok(refs[0].inference!.evidence.some(e => text.slice(e.location.start,e.location.end).includes('p[1]')));
});

test('a later whole element initializer replaces earlier explicit fields in that row', () => {
  const text = arrayPrelude + 'struct Row{CB a,b;};struct Row rows[3]={[2].a=first,[2]={.b=second}};' +
    'void run(void){rows[2].a();rows[2].b();}';
  const { refs } = project({'main.c':text});
  assert.deepEqual(refs.map(r => [r.inference?.expression,r.name]), [['rows[2].b', 'second']]);
});

test('fixed writes through local array aliases replace only the selected callback', () => {
  const text = arrayPrelude + 'void run(void){CB slots[]={first,second};CB *p=slots;CB *q=&slots[1];' +
    'p[0]();(*q)();p[1]=first;slots[1]();*q=second;p[1]();slots[0]=0;p[0]();}';
  const { refs } = project({'main.c':text});
  assert.deepEqual(refs.map(r => [r.inference?.expression, r.name]),
    [['p[0]', 'first'], ['(*q)', 'second'], ['slots[1]', 'first'], ['p[1]', 'second']]);
  assert.ok(refs.filter(r => r.inference?.expression.startsWith('p')).every(r => r.inference!.evidence.length > 1));
});

test('unknown writes and address escapes invalidate overlapping array registrations only', () => {
  for (const change of ['slots[i]=second;', 'mutate(&slots[i]);', 'mutate(&slots[1]);', 'mutate(slots);',
    'CB *p=slots;p[i]=second;', 'CB *p=slots;mutate(p);', 'CB *p=&slots[1];mutate(p);', 'escaped=&slots[1];',
    'CB *p=slots;p++;p[0]=0;', 'CB *p=slots;mutate(&p);']) {
    const text = arrayPrelude + 'static CB slots[2]={first,first}, *escaped;' +
      'void run(int i){CB independent=second;' + change + 'slots[1]();independent();slots[1]=first;slots[1]();}';
    const { refs } = project({'main.c':text});
    assert.deepEqual(refs.map(r => [r.inference?.expression, r.name]), [['independent', 'second'], ['slots[1]', 'first']], change);
  }
});

test('variable writes to an array of structures discard the affected field and preserve its sibling', () => {
  const text = arrayPrelude + 'struct Row{CB keep,change;};struct Row rows[3]={[2].keep=first,[2].change=second};' +
    'void run(int i){rows[i].change=0;rows[2].change();rows[2].keep();}';
  const { refs } = project({'main.c':text});
  assert.deepEqual(refs.map(r => [r.inference?.expression, r.name]), [['rows[2].keep', 'first']]);
});

test('overlapping, computed and mixed array designators cannot resurrect overwritten entries', () => {
  for (const elements of ['[1]=first,[1]=0', '[1]=first,[IDX]=0', '[1]=first,[0]=second,0', '[1]=first,[IDX]=second']) {
    const text = arrayPrelude + 'static CB slots[3]={' + elements + '};void run(void){slots[1]();}';
    for (const propagateCallbacks of [false, true]) {
      const raw = analyzer.analyze('file:///overlap.c', text, true, {expandMacros:false, propagateCallbacks});
      const [file] = analyzer.basic([raw]);
      assert.deepEqual(file.references.filter(r => r.callKind === 'registered').map(r => r.name), [], elements);
      assert.ok(file.callbackRegistrations?.some(r => r.name === 'first'));
    }
  }
});

test('an identifier matching a C integer suffix is not an index of zero', () => {
  const text = arrayPrelude + 'enum { U=1 };static CB slots[2]={[U]=first};void run(void){slots[0]();}';
  assert.deepEqual(project({'main.c':text}).refs.map(r => r.name), []);
});

test('ternary callback values give distinct conditional candidates until the next assignment', () => {
  const text = arrayPrelude + 'void run(int mode){CB cb=(CB)(mode ? &first : second);cb();' +
    'cb=mode ? second : 0;cb();cb=mode ? first : first;cb();cb=0;cb();}';
  const { refs, files } = project({'main.c':text});
  assert.deepEqual(refs.map(r => r.name), ['first','second','second','first']);
  assert.ok(refs.every(r => r.inference?.incomplete && r.inference.reasons.some(reason => /conditional/i.test(reason))));
  assert.equal(refs[0].location.start, refs[1].location.start);
  assert.equal(files[0].callbackRegistrations?.length, 5);
  assert.ok(files[0].callbackRegistrations?.every(r => r.kind === 'reference'));
  const call = arrayPrelude + 'CB select(CB arg);void run(int mode){CB cb=(select)(mode ? first : second);cb();}';
  assert.deepEqual(project({'main.c':call}).refs, []);
});

test('ternary writes keep the selected alias, unrelated slots and nested callback alternatives', () => {
  const text = arrayPrelude + 'void run(int mode,int alt){CB slots[]={first,second};CB *p=&slots[1];' +
    '*p=mode == 1 ? first : (alt ? second : 0);slots[0]();slots[1]();}';
  const { refs } = project({'main.c':text});
  assert.deepEqual(refs.map(r => [r.inference?.expression, r.name]),
    [['slots[0]', 'first'], ['slots[1]', 'first'], ['slots[1]', 'second']]);
});

test('chained assignments retain conditional results at both array destinations', () => {
  const text = arrayPrelude + 'void run(int mode){CB slots[2];CB *p=slots,*q=slots;p[0]=q[1]=mode?first:second;' +
    'slots[0]();slots[1]();p[0]=q[1]=0;slots[0]();slots[1]();}';
  const { refs } = project({'main.c':text});
  assert.deepEqual(refs.map(r => [r.inference?.expression,r.name]),
    [['slots[0]', 'first'], ['slots[0]', 'second'], ['slots[1]', 'first'], ['slots[1]', 'second']]);
});

test('a ternary call expression is a candidate at that site without introducing a registration elsewhere', () => {
  const text = arrayPrelude + 'void run(int mode){(mode ? first : &second)();}';
  const { refs, files } = project({'main.c':text});
  assert.deepEqual(refs.map(r => r.name), ['first', 'second']);
  assert.ok(refs.every(r => r.inference?.incomplete && r.inference.evidence.length));
  assert.deepEqual(files[0].callbackRegistrations ?? [], []);
});

test('written registrations survive branches and loops without asserting later call targets', () => {
  const source = prelude + 'void run(int flag){void (*fp)(void);if(flag)fp=example_preprocess;while(flag){fp=&example_process;break;}fp();}';
  const { files, refs } = project({ 'main.c': source });
  assert.deepEqual(files[0].callbackRegistrations?.map(ref => ref.name), ['example_preprocess', 'example_process']);
  assert.deepEqual(refs, []);
});

test('direct writes through a structure pointer parameter are traceable without full analysis', () => {
  const source = prelude + 'void run(struct xxx *p){p->cb_preprocess=example_preprocess;p->cb_preprocess();}';
  const { refs } = project({ 'main.c': source });
  assert.deepEqual(refs.map(ref => ref.name), ['example_preprocess']);
});

test('static local initializers and pointers to local aggregate storage remain traceable', () => {
  for (const body of [
    'static void (*fp)(void)=example_preprocess;fp();',
    'struct xxx local={.cb_preprocess=example_preprocess};struct xxx *p=&local;p->cb_preprocess();'
  ]) {
    const { files, refs } = project({ 'main.c': prelude + 'void run(void){' + body + '}' });
    assert.deepEqual(refs.map(ref => ref.name), ['example_preprocess']);
    assert.deepEqual(files[0].callbackRegistrations?.map(ref => ref.name), ['example_preprocess']);
  }
});

test('unknown writes and address escapes remove simple pointer candidates but retain registration facts', () => {
  for (const middle of ['fp=0;', 'fp=get_unknown();', 'mutate(&fp);', 'if(flag)fp=0;']) {
    const source = prelude + 'void run(void){void (*fp)(void)=example_preprocess;' + middle + 'fp();}';
    const { files, refs } = project({ 'main.c': source });
    assert.deepEqual(files[0].callbackRegistrations?.map(ref => ref.name), ['example_preprocess']);
    assert.deepEqual(refs, [], middle);
  }
});

test('RHS calls, local shadows, inactive and unevaluated assignments are not literal registrations', () => {
  const source = prelude + 'void run(void){void (*fp)(void);fp=example_preprocess();fp=0;sizeof(fp=example_process);\n#if 0\nfp=example_process;\n#endif\n{int example_process=0;fp=example_process;}}';
  const { files } = project({ 'main.c': source });
  assert.deepEqual(files[0].callbackRegistrations ?? [], []);
});

test('registration projection is idempotent and removing a file removes its graph relationships', () => {
  const { raw, files, index } = project({ 'main.c': prelude + 'void run(void){void (*fp)(void)=example_preprocess;}' });
  assert.equal(suggestExplicitCallbacks(raw, files)[0], files[0]);
  const target = index.symbols().find(symbol => symbol.name === 'example_preprocess')!;
  assert.equal(index.relations(target.id, 'callers').length, 1);
  index.update({ ...files[0], callbackRegistrations: undefined });
  assert.deepEqual(index.relations(target.id, 'callers'), []);
});

test('literal registrations resolve the original bbb/ccc example without static propagation', () => {
  const source = prelude + table + 'static void run_callbacks(void){const struct xxx *ccc=&bbb;ccc->cb_preprocess();ccc->cb_process();}';
  const { files, index, refs } = project({ 'callback_example.c': source });
  assert.deepEqual(refs.map(ref => ref.name), ['example_preprocess', 'example_process']);
  assert.ok(refs.every(ref => ref.inference?.incomplete));
  assert.ok(refs.every(ref => ref.inference!.evidence.length >= 2));
  assert.ok(refs.every(ref => ref.inference!.reasons.some(reason => /not proof/i.test(reason))));
  assert.ok(files[0].references.some(ref => ref.indirect && ref.name === 'ccc->cb_preprocess'));
  assert.deepEqual(files[0].issues, []);
  const target = index.symbols().find(symbol => symbol.name === 'example_preprocess')!;
  assert.deepEqual(index.relations(target.id, 'callers').map(group => group.name), ['bbb', 'run_callbacks']);
  assert.deepEqual(index.callbackAt(files[0].uri, source.indexOf('ccc->cb_preprocess') + 5)?.targets.map(symbol => symbol.name), ['example_preprocess']);
});

test('the simple pass respects actual worker memory pressure', () => {
  const raw = { ...analyzer.analyze('file:///demo/pressure.c', prelude + table + 'void run(void){bbb.cb_preprocess();}'), expandMacros: false };
  assert.equal(analyzer.derive([raw], () => true, undefined, false).flatMap(file => file.references).some(ref => ref.callKind === 'registered'), false);
});

test('exact objects and static linkage isolate identical field and function names', () => {
  const { refs } = project({
    'one.c': prelude + table + 'static const struct xxx other={.cb_preprocess=example_process};void run(void){const struct xxx *p=&bbb;p->cb_preprocess();p=&other;p->cb_preprocess();}',
    'two.c': 'struct xxx {void (*cb_preprocess)(void);};static void example_preprocess(void){}static const struct xxx bbb={.cb_preprocess=example_preprocess};'
  });
  assert.deepEqual(refs.map(ref => ref.name), ['example_preprocess', 'example_process']);
  assert.ok(refs.every(ref => ref.targetId?.startsWith('file:///demo/one.c')));
});

test('shadowed, unknown, conditional and escaped aliases never reuse a stale object', () => {
  for (const body of [
    'struct xxx bbb;const struct xxx *p=&bbb;p->cb_preprocess();',
    'const struct xxx *p=&bbb;p=get_unknown();p->cb_preprocess();',
    'const struct xxx *p=&bbb;if(flag)p=0;p->cb_preprocess();',
    'const struct xxx *p=&bbb;mutate(&p);p->cb_preprocess();',
    'const struct xxx *p=&bbb;mutate((void*)&p);p->cb_preprocess();'
  ]) assert.deepEqual(project({ 'main.c': prelude + table + 'void run(void){' + body + '}' }).refs, [], body);
});

test('an explicit reassignment restores a pointer after a cast-wrapped address escape', () => {
  const source = prelude + table + 'void run(void){const struct xxx *p=&bbb;mutate((void*)&p);p=&bbb;p->cb_preprocess();}';
  assert.deepEqual(project({ 'main.c': source }).refs.map(ref => ref.name), ['example_preprocess']);
});

test('pointer-storage escapes through assignments and nested evaluated expressions invalidate aliases', () => {
  for (const middle of [
    'const struct xxx **pp=&p;*pp=&other;',
    'const struct xxx **slots[]={&p};*slots[0]=&other;',
    'get_object(&p)->field;',
    'values[change(&p)];',
    'values[change(&p)]=0;',
    '(*get_callback(&p))();'
  ]) {
    const source = prelude + table + 'static const struct xxx other={.cb_preprocess=example_process};void run(void){const struct xxx *p=&bbb;' + middle + 'p->cb_preprocess();}';
    assert.deepEqual(project({ 'main.c': source }).refs, [], middle);
  }
});

test('addressing pointer storage and excessive dereferences never reuse its pointee', () => {
  for (const body of [
    'const struct xxx *p=&bbb;const struct xxx *q=(const struct xxx *)&p;q->cb_preprocess();',
    'const struct xxx *p=&bbb;(**(const struct xxx **)p).cb_preprocess();',
    'const struct xxx *p=&bbb;const struct xxx copy=bbb;copy.cb_preprocess();',
    'void (*q)(void)=(void(*)(void))&bbb.cb_preprocess;q();'
  ]) assert.deepEqual(project({ 'main.c': prelude + table + 'void run(void){' + body + '}' }).refs, [], body);
});

test('a pointer to a callback slot requires dereferencing before invoking its registered value', () => {
  const source = prelude + table + 'void run(void){void (**q)(void)=&bbb.cb_preprocess;(*q)();}';
  assert.deepEqual(project({ 'main.c': source }).refs.map(ref => ref.name), ['example_preprocess']);
});

test('ordinary pointer casts, one dereference and address-of-dereference preserve exact aliases', () => {
  const source = prelude + table + 'void run(void){const struct xxx *p=&bbb;const struct xxx *q=(const struct xxx *)p;(*q).cb_preprocess();q=&*p;q->cb_process();}';
  assert.deepEqual(project({ 'main.c': source }).refs.map(ref => ref.name), ['example_preprocess', 'example_process']);
});

test('known writes replace registrations and unknown writes remove them at later calls', () => {
  const { refs } = project({ 'main.c': prelude + table.replace('const ', '') + 'void run(void){const struct xxx *p=&bbb;bbb.cb_preprocess=example_process;p->cb_preprocess();bbb.cb_preprocess=0;p->cb_preprocess();}' });
  assert.deepEqual(refs.map(ref => ref.name), ['example_process']);
});

test('unevaluated and inactive calls produce no registration candidates', () => {
  const source = prelude + table + 'void run(void){const struct xxx *p=&bbb;sizeof(p->cb_preprocess());\n#if 0\np->cb_process();\n#endif\n}';
  assert.deepEqual(project({ 'main.c': source }).refs, []);
});

test('unrelated objects do not exhaust the simple registration pass', () => {
  const unrelated = Array.from({ length: 350 }, (_, n) => `static const struct xxx other${n}={.cb_preprocess=example_process};`).join('');
  const { files, refs } = project({ 'main.c': prelude + table + unrelated + 'void run(void){const struct xxx *p=&bbb;p->cb_preprocess();}' });
  assert.deepEqual(refs.map(ref => ref.name), ['example_preprocess']);
  assert.deepEqual(files.flatMap(file => file.issues), []);
});

test('overlong alias chains are skipped without suppressing independent short registrations', () => {
  const aliases = Array.from({ length: 2200 }, (_, n) => `const struct xxx *p${n}=${n ? `p${n - 1}` : '&bbb'};`).join('');
  const source = prelude + table + `void run(void){${aliases}p0->cb_preprocess();p15->cb_preprocess();p16->cb_preprocess();p2199->cb_preprocess();const struct xxx *fresh=&bbb;fresh->cb_process();}`;
  const { refs, files } = project({ 'main.c': source });
  assert.deepEqual(refs.map(ref => ref.inference?.expression), ['p0->cb_preprocess', 'p15->cb_preprocess', 'fresh->cb_process']);
  assert.ok(refs.every(ref => ref.inference!.evidence.length <= 17));
  assert.deepEqual(files.flatMap(file => file.issues), []);
});

test('existing static edges and repeated projection never duplicate candidates', () => {
  const source = prelude + table + 'void run(void){const struct xxx *p=&bbb;p->cb_preprocess();}';
  const full = project({ 'main.c': source }, true);
  assert.deepEqual(full.refs, []);
  const basic = project({ 'main.c': source });
  assert.equal(suggestExplicitCallbacks(basic.raw, basic.files)[0], basic.files[0]);
});

test('conditional scalar fields preserve unconditional registrations and simple member calls', () => {
  for (const local of [false, true]) for (const callbacks of [false, true]) {
    const declaration = 'struct Ops ops={.cb=target,\n#if BOARD\n.flag=1,\n#else\n.flag=2,\n#endif\n};';
    const source = 'void target(void){}struct Ops{void(*cb)(void);int flag;};' +
      (local ? 'void run(void){' + declaration + 'ops.cb();}' : declaration + 'void run(void){ops.cb();}');
    const {files,index} = project({'main.c':source}, callbacks);
    assert.deepEqual(files.flatMap(file=>file.issues), []);
    assert.deepEqual(files[0].callbackRegistrations?.map(ref=>ref.name), ['target']);
    const run = index.symbols().find(symbol=>symbol.name==='run')!;
    assert.ok(index.relations(run.id,'callees').some(group=>group.name==='target' && group.sites.some(site=>site.kind==='call')), `${local}/${callbacks}`);
  }
});

test('conditional aggregate alternatives retain branch-specific registrations without inventing definite basic bindings', () => {
  const source = 'void first(void){}void second(void){}struct Ops{void(*cb)(void);};struct Ops ops={\n#if BOARD\n.cb=first,\n#else\n.cb=second,\n#endif\n};void run(void){ops.cb();}';
  const {files} = project({'main.c':source});
  const registrations = files[0].callbackRegistrations ?? [];
  assert.deepEqual(registrations.map(ref=>ref.name).sort(), ['first','second']);
  assert.ok(registrations.every(ref=>ref.conditions.length === 1));
});

for(const callbacks of [false,true])test(`macro callback assignments are registrations without requiring propagation (${callbacks})`,()=>{
  const header='#define SET_TASK_PARAM(p,name,cb) (p).on_create=cb; (p).memory=mem_##name;\n';
  const source='#include "task.h"\nstruct Param{void(*on_create)(void);void*memory;};static char mem_LOG[16];static void handler(void){}void service(struct Param*);void create(void){struct Param p;SET_TASK_PARAM(p,LOG,handler);service(&p);}';
  const raw=[analyzer.analyze('file:///macro-registration/task.h',header),analyzer.analyze('file:///macro-registration/main.c',source,true,{expandMacros:true,propagateCallbacks:callbacks})];
  const budget=new AnalysisWorkBudget();
  const files=analyzer.derive(raw,undefined,undefined,callbacks,{workBudget:budget}),index=new RelationIndex();
  if(!callbacks)assert.equal(budget.usage().callbacks,0);files.forEach(file=>index.update(file));
  const owner=index.symbols().find(symbol=>symbol.name==='create')!;
  const registration=index.relations(owner.id,'callees').find(group=>group.name==='handler');
  assert.equal(registration?.callKind,'registered');
  assert.equal(registration?.sites.length,1);
  assert.equal(registration?.sites[0].kind,'reference');
  assert.equal(source.slice(registration!.sites[0].location.start,registration!.sites[0].location.end),'handler');
  assert.ok(!files.flatMap(file=>file.references).some(ref=>ref.name==='handler'&&ref.kind==='call'));
  assert.deepEqual(files.flatMap(file=>file.issues),[]);
});

test('macro registration follows header changes and warm reuse without inventing invocations',()=>{
  const source='#include "assign.h"\nstruct Ops{void(*cb)(void);};void first(void){}void second(void){}void setup(void){struct Ops ops;ASSIGN(ops);}';
  const raw=analyzer.analyze('file:///registration-edit/main.c',source,true,{expandMacros:true,propagateCallbacks:false});
  for(const name of ['first','second','first']){
    const header=analyzer.analyze('file:///registration-edit/assign.h',`#define ASSIGN(p) (p).cb=${name};\n`);
    const result=analyzer.derive([raw,header],undefined,undefined,false);
    const refs=result[0].callbackRegistrations??[];
    assert.deepEqual(refs.map(ref=>ref.name),[name]);
    assert.ok(refs.every(ref=>ref.kind==='reference'&&ref.callKind==='registered'&&ref.location.uri===raw.uri));
    assert.equal(source.slice(refs[0].location.start,refs[0].location.end),'ASSIGN');
    assert.deepEqual(analyzer.derive([raw,header],undefined,undefined,false)[0].callbackRegistrations,refs);
    assert.ok(!result[0].references.some(ref=>ref.kind==='call'&&(ref.name==='first'||ref.name==='second')));
  }
});

test('macro registration remains distinct from a real local callback invocation',()=>{
  const source='#define SET(p,cb) (p).fn=cb\nstruct Ops{void(*fn)(void);};void target(void){}void run(void){struct Ops ops;SET(ops,target);ops.fn();}';
  const [result]=analyzer.derive([analyzer.analyze('file:///macro-register-call.c',source)]);
  assert.equal(result.callbackRegistrations?.filter(ref=>ref.name==='target'&&ref.kind==='reference').length,1);
  const call=result.references.find(ref=>ref.name==='target'&&ref.kind==='call'&&ref.callKind==='inferred');
  assert.ok(call);
  assert.equal(source.slice(call.location.start,call.location.end),'ops.fn');
});

test('typedef arrays decay and a dereference replaces offset zero of a pointer parameter',()=>{
  for (const code of [
    'typedef CB Slots[2];void run(void){Slots slots={[0]=first};CB *q=slots;q[0]=second;slots[0]();}',
    'typedef CB Slots[2];void run(void){Slots slots={second,first};CB *q=slots;q[0]();}',
    'void run(CB *p){p[0]=first;*p=second;p[0]();}'
  ]) for (const propagateCallbacks of [true,false]){
    const raw=analyzer.analyze('file:///offset.c',arrayPrelude+code,true,{expandMacros:false,propagateCallbacks});
    assert.deepEqual(analyzer.basic([raw])[0].references.filter(r=>r.callKind==='registered').map(r=>r.name),['second'],code);
  }
});

test('guarded header fields retain array identity across alias writes',()=>{
  const header=analyzer.analyze('file:///a.h','#ifndef A_H\n#define A_H\ntypedef void(*CB)(void);typedef struct Row{CB field[2];}Row;\n#endif');
  const source=analyzer.analyze('file:///b.c','#include "a.h"\nvoid first(void){}void second(void){}'+
    'void run(void){Row x={.field[0]=first};CB *q=x.field;q[0]=second;x.field[0]();}');
  assert.deepEqual(analyzer.basic([header,source])[1].references.filter(r=>r.callKind==='registered').map(r=>r.name),['second']);
});
