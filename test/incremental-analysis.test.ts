import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createAnalyzer } from '../src/analyzer';
import { IncrementalAnalysis } from '../src/incremental-analysis';
import { analysisNotices } from '../src/analysis-notices';
import { FileAnalysis } from '../src/model';

let parser: Awaited<ReturnType<typeof createAnalyzer>>;
before(async () => { parser = await createAnalyzer(path.resolve('node_modules/web-tree-sitter/web-tree-sitter.wasm'), path.resolve('node_modules/tree-sitter-c/tree-sitter-c.wasm')); });
const source = (name: string, text: string) => parser.analyze('file:///incremental/' + name, text);
function harness() {
  const cache = new IncrementalAnalysis(), batches: string[][] = [];
  const derive = (files: FileAnalysis[], callbacks = true) => cache.derive(files, dirty => {
    batches.push(dirty.map(file => file.uri));
    return parser.derive(dirty, undefined, undefined, callbacks);
  }, callbacks);
  return { cache, batches, derive };
}

function preparedHarness() {
  const cache = new IncrementalAnalysis(), batches: string[][] = [];
  const derive = (files: FileAnalysis[]) => {
    const expanded = parser.expand(files), byKey = new Map(expanded.map(file => [file.uri, file]));
    return cache.derive(files, dirty => {
      batches.push(dirty.map(file => file.uri));
      return parser.derive(dirty, undefined, undefined, true, {}, dirty.map(file => byKey.get(file.uri)!));
    }, true, expanded);
  };
  return { cache, batches, derive };
}

test('cold indexing defers the dependency graph until an edit needs component reuse', () => {
  const cache = new IncrementalAnalysis(), a = source('a.c', 'int a(void){return 1;}'), b = source('b.c', 'int b(void){return 2;}');
  const symbols = b.symbols;
  let reads = 0;
  Object.defineProperty(b, 'symbols', { get() { reads++; return symbols; } });
  const batches: string[][] = [];
  const run = (files: FileAnalysis[]) => cache.derive(files, input => { batches.push(input.map(file => file.uri)); return input; });
  run([a, b]); run([a, b]);
  assert.equal(reads, 0, 'cold and unchanged snapshots do not build a dependency index');
  const edit = source('a.c', 'int a(void){return 3;}');
  assert.deepEqual(run([edit, b]), [edit, b]);
  assert.deepEqual(batches, [[a.uri, b.uri], [a.uri]]);
});

test('unrelated edits reuse derived objects and batch all dirty components under one analysis budget', () => {
  const { derive, batches } = harness();
  const a = source('a.c', 'int alpha(void){return 1;}'), b = source('b.c', 'int beta(void){return 2;}');
  const first = derive([a, b]);
  assert.equal(batches.length, 1);
  assert.deepEqual(batches[0], [a.uri, b.uri]);
  assert.deepEqual(derive([a, b]), first);
  assert.equal(batches.length, 1, 'unchanged inputs do not derive again');
  const changed = source('a.c', 'int alpha(void){return 3;}');
  const next = derive([changed, b]);
  assert.deepEqual(batches[1], [a.uri]);
  assert.equal(next[1], first[1]);
  assert.equal(next[0].text, changed.text);
});

test('an incremental merge reserves the new cancellation and caps reused callback samples across components', () => {
  const cache = new IncrementalAnalysis();
  const a = source('a.c', 'int alpha;'), b = source('b.c', 'int beta;');
  const message = 'Callback mutation limit: 1 slots per function';
  const detail = {kind:'mutation' as const, stage:'propagation' as const, message, location:a.symbols[0].location,
    elapsedMs:1, scopeElapsedMs:1, evaluations:1, scopeEvaluations:1};
  const old = {...a, issues:[message], callbackDiagnostics:Array(64).fill(detail)};
  cache.seed([a,b], [old,b], true);
  const edited = source('b.c', 'int beta=1;');
  const stopped = {...detail, kind:'cancelled' as const, message:'Callback analysis cancelled', location:edited.symbols[0].location};
  const merged = cache.derive([a,edited], dirty => {
    assert.deepEqual(dirty.map(file => file.uri), [b.uri]);
    return [{...edited, issues:[stopped.message], callbackDiagnostics:[stopped]}];
  });
  assert.equal(merged.flatMap(file => file.callbackDiagnostics ?? []).length, 64);
  assert.equal(merged[1].callbackDiagnostics?.[0].kind, 'cancelled');
  assert.equal(old.callbackDiagnostics.length, 64);
  const summary = analysisNotices(merged, uri => uri);
  assert.equal(summary.limits.find(group => group.cause === 'Callback propagation')?.samplesOmitted, true);
});

test('header edits invalidate quoted and system include consumers', () => {
  const { derive, batches } = harness();
  const header = source('include/api.h', '#define ANSWER 1\n');
  const quoted = source('a.c', '#include "include/api.h"\nint alpha(void){return ANSWER;}');
  const system = source('b.c', '#include <api.h>\nint beta(void){return ANSWER;}');
  const other = source('c.c', 'int gamma(void){return 1;}');
  derive([header, quoted, system, other]);
  derive([source('include/api.h', '#define ANSWER 2\n'), quoted, system, other]);
  assert.deepEqual(batches[1], [header.uri, quoted.uri, system.uri]);
});

test('callback registrations, getters, argument consumers and field writes share an invalidation component', () => {
  const { derive, batches } = harness();
  const table = source('table.c', 'struct Ops{void(*cb)(void);};void foo(void){}void bar(void){}static const struct Ops table={foo};const struct Ops *get(void){return &table;}');
  const install = source('install.c', 'struct Ops{void(*cb)(void);};static const struct Ops *saved;void install(const struct Ops *p){saved=p;}void run(void){saved->cb();}');
  const start = source('start.c', 'void start(void){install(get());}');
  const other = source('other.c', 'int independent(void){return 1;}');
  derive([table, install, start, other]);
  const changed = source('table.c', table.text.replace('table={foo}', 'table={bar}'));
  const next = derive([changed, install, start, other]);
  assert.deepEqual(batches[1], [table.uri, install.uri, start.uri]);
  assert.deepEqual(next, parser.derive([changed, install, start, other]));
});

test('adding a formerly unresolved definition and deleting it invalidate consumers', () => {
  const { derive, batches } = harness();
  const caller = source('caller.c', 'void run(void){missing();}'), other = source('other.c', 'int independent(void){return 1;}');
  derive([caller, other]);
  const definition = source('definition.c', 'void missing(void){}');
  derive([caller, other, definition]);
  assert.deepEqual(batches[1], [caller.uri, definition.uri]);
  derive([caller, other]);
  assert.deepEqual(batches[2], [caller.uri]);
});

test('macro bodies connect generated uses to providers', () => {
  const { derive, batches } = harness();
  const macro = source('macro.h', '#define INVOKE() target()\n');
  const use = source('use.c', '#include "macro.h"\nvoid run(void){INVOKE();}');
  const target = source('target.c', 'void target(void){}'), other = source('other.c', 'int independent;');
  derive([macro, use, target, other]);
  derive([macro, use, source('target.c', 'void target(void){int local=1;}'), other]);
  assert.deepEqual(batches[1], [macro.uri, use.uri, target.uri]);
});

test('an unused token-pasting definition does not invalidate unrelated source files', () => {
  const { derive, batches } = harness();
  const macro = source('macro.h', '#define JOIN(a,b) a##b\n'), a = source('a.c', 'int alpha;'), b = source('b.c', 'int beta;');
  derive([macro, a, b]);
  const first = derive([macro, a, b]);
  const next = derive([macro, source('a.c', 'int alpha=1;'), b]);
  assert.deepEqual(batches[1], [a.uri]);
  assert.equal(next[0], first[0]);
  assert.equal(next[2], first[2]);
});

test('editing a source reuses other consumers of an unchanged common header', () => {
  const { derive, batches } = harness();
  const header = source('common.h', 'typedef unsigned int Value;\n#define ANSWER 1\n');
  const a = source('a.c', '#include "common.h"\nValue alpha(void){return ANSWER;}');
  const b = source('b.c', '#include "common.h"\nValue beta(void){return ANSWER;}');
  const first = derive([header, a, b]);
  const changed = source('a.c', a.text.replace('return ANSWER;', 'return ANSWER+1;'));
  const next = derive([header, changed, b]);
  assert.deepEqual(batches[1], [header.uri, a.uri]);
  assert.equal(next[0], first[0], 'header output is reused while its declarations supply context');
  assert.equal(next[2], first[2], 'the other consumer is not analyzed');
  assert.deepEqual(next, parser.derive([header, changed, b]));
});

test('same-named private functions and locals do not connect independent files', () => {
  const { derive, batches } = harness();
  const a = source('a.c', 'static void helper(void){}void alpha(void){int state=1;helper();}');
  const b = source('b.c', 'static void helper(void){}int state;void beta(void){helper();}');
  const first = derive([a, b]);
  const changed = source('a.c', a.text.replace('state=1', 'state=2'));
  const next = derive([changed, b]);
  assert.deepEqual(batches[1], [a.uri]);
  assert.equal(next[1], first[1]);
  assert.deepEqual(next, parser.derive([changed, b]));
});

test('identical private typedef names in independent source files do not force both to reanalyze', () => {
  const { derive, batches } = harness();
  const a = source('a.c', 'typedef void(*CB)(void);static void alpha_target(void){}void alpha(void){CB cb=alpha_target;cb();}');
  const b = source('b.c', 'typedef void(*CB)(void);static void beta_target(void){}void beta(void){CB cb=beta_target;cb();}');
  const first = derive([a, b]);
  const changed = source('a.c', a.text.replace('cb();', 'cb();int n=1;')), next = derive([changed, b]);
  assert.deepEqual(batches[1], [a.uri]);
  assert.equal(next[1], first[1]);
  assert.deepEqual(next, parser.derive([changed, b]));
});

test('comments and string contents do not connect unrelated providers', () => {
  const { derive, batches } = harness();
  const a = source('a.c', 'void alpha(void){/* beta ## */const char *message="beta";}');
  const b = source('b.c', 'void beta(void){}');
  const first = derive([a, b]);
  const next = derive([source('a.c', a.text.replace('message=', 'text=')), b]);
  assert.deepEqual(batches[1], [a.uri]);
  assert.equal(next[1], first[1]);
});

test('an unrelated edit retains a limited component until that component changes or is explicitly retried', () => {
  const cache = new IncrementalAnalysis(), a = source('a.c', 'int alpha;'), b = source('b.c', 'int beta;');
  const batches: string[][] = [];
  const derive = (files: FileAnalysis[]) => cache.derive(files, dirty => {
    batches.push(dirty.map(file => file.uri));
    return dirty.map(file => file.uri === b.uri ? { ...file, issues: ['Callback analysis work limit reached'] } : file);
  });
  const first = derive([a, b]);
  const changed = source('a.c', 'int alpha=1;');
  const next = derive([changed, b]);
  assert.deepEqual(batches[1], [a.uri]);
  assert.equal(next[1], first[1]);
  derive([changed, b]);
  assert.deepEqual(batches[2], [b.uri], 'an explicit retry with unchanged inputs retries the limited component');
});

test('prepared macro dependencies follow target changes, additions and deletions without touching unrelated outputs', () => {
  const { derive, batches } = preparedHarness();
  const header = source('select.h', '#define PICK(name) name##1\n');
  const consumer = source('consumer.c', '#include "select.h"\ntypedef void(*CB)(void);void run(void){CB cb=PICK(target);cb();}');
  const first = source('first.c', 'void target1(void){}'), second = source('second.c', 'void target2(void){}');
  const other = source('other.c', 'void unrelated(void){}');
  const original = derive([header, consumer, first, second, other]);
  const changedFirst = source('first.c', 'void target1(void){int edited=1;}');
  let files = [header, consumer, changedFirst, second, other], next = derive(files);
  assert.equal(next[4], original[4]);
  assert.equal(batches[1].includes(other.uri), false);
  assert.deepEqual(next, parser.derive(files));
  const changedHeader = source('select.h', '#define PICK(name) name##2\n');
  for (const candidates of [[changedHeader, consumer, changedFirst, second, other], [changedHeader, consumer, changedFirst, other], [changedHeader, consumer, changedFirst, second, other]]) {
    files = candidates; next = derive(files);
    assert.equal(next.at(-1), original[4]);
    assert.equal(batches.at(-1)!.includes(other.uri), false);
    assert.deepEqual(next, parser.derive(files));
  }
});

test('a prepared complete edit reuses generated references without rescanning macro bodies', () => {
  const header = source('select.h', '#define PICK(name) name##1\n');
  const consumer = source('consumer.c', '#include "select.h"\nvoid run(void){PICK(target)();}');
  const target = source('target.c', 'void target1(void){}');
  const edit = source('target.c', 'void target1(void){int n;}');
  const before = [header, consumer, target], after = [header, consumer, edit];
  const expanded = parser.expand(before), next = parser.expand(after);
  const event = header.preprocessor![0];
  assert.equal(event.kind, 'define');
  const body = event.macro.body;
  let reads = 0;
  Object.defineProperty(event.macro, 'body', { get() { reads++; return body; } });
  const cache = new IncrementalAnalysis();
  cache.derive(before, files => files, true, expanded);
  cache.derive(after, files => files, true, next);
  assert.equal(reads, 0);
});

test('an unrelated macro limit does not join prepared token-paste consumers to every edit', () => {
  const header = source('select.h', '#define PICK(name) name##1\n');
  const consumer = source('consumer.c', '#include "select.h"\nvoid run(void){void (*cb)(void)=PICK(target);cb();}');
  const target = source('target.c', 'void target1(void){}');
  const limited = source('limited.c', 'void limited(void){other();}');
  limited.issues.push('Macro include/event limit reached');
  const unrelated = source('unrelated.c', 'int value(void){return 1;}');
  const { derive, batches } = preparedHarness();
  const original = derive([header, consumer, target, limited, unrelated]);
  const edit = source('unrelated.c', 'int value(void){return 2;}');
  const next = [header, consumer, target, limited, edit], result = derive(next);
  assert.deepEqual(batches.at(-1), [edit.uri]);
  assert.equal(result[1], original[1]);
  assert.equal(result[3], original[3]);
  assert.deepEqual(result, parser.derive(next));
  const removed = [header, consumer, limited, edit];
  assert.deepEqual(derive(removed), parser.derive(removed));
  assert.ok(batches.at(-1)!.includes(consumer.uri));
});

test('an opaque consumer can reach a paste through a wrapper in another header', () => {
  const paste = source('paste.h', '#define JOIN(a,b) a##b\n');
  const wrapper = source('wrapper.h', '#include "paste.h"\n#define PICK(a) JOIN(a,1)\n');
  const consumer = source('consumer.c', '#include "wrapper.h"\nvoid run(void){void (*cb)(void)=PICK(target);cb();}');
  consumer.issues.push('Macro include/event limit reached');
  const target = source('target.c', 'void target1(void){}');
  const cache = new IncrementalAnalysis(), batches: string[][] = [];
  const run = (files: FileAnalysis[]) => cache.derive(files, dirty => {
    batches.push(dirty.map(file => file.uri));
    return dirty;
  }, true, files.slice());
  run([paste, wrapper, consumer]);
  run([paste, wrapper, consumer, target]);
  assert.ok(batches.at(-1)!.includes(consumer.uri));
});

test('basic relation groups do not follow function names that occur only in a shared macro definition', () => {
  const cache = new IncrementalAnalysis(), batches: string[][] = [];
  const header = source('api.h', '#define TARGET target\ntypedef void(*CB)(void);\n');
  const a = source('a.c', '#include "api.h"\nvoid alpha(void){CB cb=TARGET;cb();}');
  const b = source('b.c', '#include "api.h"\nvoid beta(void){}');
  const target = source('target.c', 'void target(void){}');
  const derive = (files: FileAnalysis[]) => cache.derive(files, dirty => { batches.push(dirty.map(file => file.uri)); return parser.basic(dirty); }, false);
  const first = derive([header, a, b, target]);
  const changed = source('a.c', a.text.replace('cb();', 'cb();int edited=1;'));
  const next = derive([header, changed, b, target]);
  assert.deepEqual(batches[1], [header.uri, a.uri]);
  assert.equal(next[2], first[2]);
  assert.equal(next[3], first[3]);
  assert.deepEqual(next, parser.basic([header, changed, b, target]));
});

test('configuration changes and clear discard previous derived generations', () => {
  const { cache, derive, batches } = harness();
  const files = [source('a.c', 'int alpha;'), source('b.c', 'int beta;')];
  derive(files); derive(files, false);
  assert.equal(batches.length, 2);
  cache.clear(); derive(files, false);
  assert.equal(batches.length, 3);
});

test('validated restored results seed reuse on the first subsequent file edit', () => {
  const { cache, derive, batches } = harness();
  const a = source('a.c', 'int alpha;'), b = source('b.c', 'int beta;');
  const restored = parser.derive([a, b]);
  cache.seed([a, b], restored);
  assert.equal(derive([a, b])[1], restored[1]);
  assert.equal(batches.length, 0);
  const result = derive([source('a.c', 'int alpha=1;'), b]);
  assert.deepEqual(batches, [[a.uri]]);
  assert.equal(result[1], restored[1]);
});

for (const [kind, definition] of [
  ['token-pasted', '#define INIT() sl##ot=ri##ght'],
  ['ordinary', '#define INIT() slot=right'],
  ['forwarded', '#define SET(fn) slot=fn\n#define INIT() SET(right)'],
] as const) test(`a restored snapshot without flow cannot hide a removed ${kind} write`, () => {
  const api = source('shared.h', 'extern void (*slot)(void);');
  const helpers = source('paste.h', '#include "shared.h"\n' + definition);
  const writer = source('writer.c', '#include "paste.h"\nvoid setup(void){INIT();}');
  const target = source('target.c', 'void right(void){}');
  const caller = source('caller.c', '#include "shared.h"\nvoid run(void){right();slot();}');
  const files = [api, helpers, writer, target, caller];
  const restored = parser.derive(files).map(file => ({ ...file, programs: undefined, initializers: undefined,
    argumentPrograms: undefined, registrationPrograms: undefined, registrationInitializers: undefined }));
  assert.ok(restored[4].references.some(ref => ref.callKind === 'inferred' && ref.name === 'right'));
  const { cache, derive } = preparedHarness();
  cache.seed(files, restored);
  const edit = source('writer.c', writer.text.replace('INIT();', ''));
  const after = [api, helpers, edit, target, caller];
  const next = derive(after);
  assert.deepEqual(next[4].references, parser.derive(after)[4].references);
});

test('removed components are not retained as reusable old generations', () => {
  const { derive, batches } = harness();
  const a = source('a.c', 'int alpha;'), b = source('b.c', 'int beta;');
  derive([a, b]); derive([a]); derive([a, b]);
  assert.deepEqual(batches, [[a.uri, b.uri], [b.uri]]);
});

test('independent component reorder preserves output order without unnecessary analysis', () => {
  const { derive, batches } = harness();
  const a = source('a.c', 'int alpha;'), b = source('b.c', 'int beta;');
  const first = derive([a, b]), second = derive([b, a]);
  assert.deepEqual(second, [first[1], first[0]]);
  assert.equal(batches.length, 1);
});

test('transient analysis limits are retried instead of freezing a partial result', () => {
  for (const issue of ['Callback analysis memory budget reached', 'Callback analysis budget: 10 seconds', 'Callback analysis work limit reached']) {
    const cache = new IncrementalAnalysis(), a = source('a.c', 'int alpha;');
    let calls = 0;
    const derive = (files: FileAnalysis[]) => { calls++; return files.map(file => ({ ...file, issues: [issue] })); };
    cache.derive([a], derive); cache.derive([a], derive);
    assert.equal(calls, 2, issue);
  }
});

import { affectedSources, snapshotDependencies } from '../src/snapshot-dependencies';
import { deserialize, serialize } from 'node:v8';

function archived(files: FileAnalysis[], updates: (FileAnalysis | string)[]) {
  const derived = parser.derive(files);
  const saved = new Map(files.map((f, i) => [f.uri, snapshotDependencies(f, derived[i])]));
  const edits = new Map(updates.map(f => typeof f === 'string' ? [f, undefined] : [f.uri, snapshotDependencies(f)]));
  return [...affectedSources(deserialize(serialize(saved)), edits)].sort();
}

test('cold dependency summaries distinguish common context from changed header consumers', () => {
  const api = source('inc/api.h', '#define VALUE 42\n');
  const nested = source('local.h', '#include <api.h>\n');
  const a = source('a.c', '#include "local.h"\nint alpha(void){return VALUE;}');
  const b = source('b.c', '#include "local.h"\nint beta(void){return VALUE;}');
  const other = source('other.c', 'int other(void){return 42;}');
  const files = [a, b, api, nested, other];
  assert.deepEqual(archived(files, [source('a.c', a.text.replace('VALUE', 'VALUE+1'))]), [a.uri, api.uri, nested.uri].sort());
  assert.deepEqual(archived(files, [api.uri]), [a.uri, b.uri, api.uri, nested.uri].sort());
  assert.deepEqual(archived(files, []), []);
});

test('cold dependency selection follows removed, added and previously unresolved names', () => {
  const a = source('app.c', 'void app(void){first();}');
  const b = source('missing.c', 'void consumer(void){second();}');
  const other = source('other.c', 'int unrelated;');
  const first = source('impl.c', 'void first(void){}'), second = source('impl.c', 'void second(void){}');
  assert.deepEqual(archived([a,b,first,other], [second]), [a.uri,b.uri,first.uri].sort());
  assert.deepEqual(archived([a,b,other], [first]), [a.uri,first.uri].sort());
  assert.deepEqual(archived([a,b,first,other], [first.uri]), [a.uri,first.uri].sort());
});

test('cold dependency selection joins callback callers and matching member accesses', () => {
  const ops = source('ops.c', 'void first(void){} void second(void){} void run(void){install(first);}');
  const set = source('set.c', 'void install(void (*f)(void)){table->notify=f;}');
  const call = source('call.c', 'void dispatch(void){state->notify();}');
  const other = source('other.c', 'void other(void){state->poll();}');
  assert.deepEqual(archived([ops,set,call,other], [source('ops.c',ops.text.replace('install(first)','install(second)'))]),
    [ops.uri,set.uri,call.uri].sort());
});

test('cold selection finds a provider through a generated target and fails closed on new token pastes', () => {
  const header = source('api.h', '#define INVOKE() target()\n');
  const caller = source('caller.c', '#include "api.h"\nvoid caller(void){INVOKE();}');
  const target = source('target.c', 'void target(void){}');
  const alternate = source('alt.c', 'void foo_bar(void){}');
  const files = [header,caller,target,alternate];
  assert.deepEqual(archived(files,[source('target.c','void target(void){int n;}')]), [caller.uri,header.uri,target.uri].sort());
  assert.deepEqual(archived(files,[source('api.h','#define JOIN(a,b) a##b\n#define INVOKE() JOIN(foo,_bar)()\n')]),
    files.map(f => f.uri).sort());
});

test('cold snapshots include weakly resolved types, omit inactive consumers and follow new include candidates', () => {
  const type = source('types.h', 'typedef void (*Task)(void);');
  const a = source('a.c', '#include "config.h"\nTask start;');
  const config = source('new/config.h', '#define ON 1\n');
  const other = source('other.c', 'int plain;');
  assert.deepEqual(archived([type,a,other],[config]), [type.uri,a.uri,config.uri].sort());
});

test('a changed invocation loads providers that occur only in an included macro body', () => {
  const api = source('api.h', '#define INSTALL() register_cb(on_start)\n');
  const app = source('app.c', '#include "api.h"\nvoid start(void){}');
  const handler = source('handler.c', 'void on_start(void){}');
  const install = source('install.c', 'void register_cb(void (*fn)(void)){fn();}');
  const edited = source('app.c', '#include "api.h"\nvoid start(void){INSTALL();}');
  const other = source('other.c', 'void other(void){}');
  assert.deepEqual(archived([api, app, handler, install, other], [edited]), [api.uri,app.uri,handler.uri,install.uri].sort());
});

test('adding a previously unresolved pasted callback cannot reuse its consumer', () => {
  const api = source('api.h', '#define PICK(name) name##1\n');
  const app = source('app.c', '#include "api.h"\ntypedef void (*CB)(void);void start(void){CB cb=PICK(target);cb();}');
  const handler = source('handler.c', 'void target1(void){}');
  assert.ok(archived([api,app], [handler]).includes(app.uri));
});

test('inert shared token-pasting helpers do not force reloading every independent consumer', () => {
  const api = source('common.h', '#define JOIN(a,b) a##b\n');
  const app = source('app.c', '#include "common.h"\nvoid start(void){}');
  const other = source('other.c', '#include "common.h"\nvoid other(void){}');
  assert.deepEqual(archived([api,app,other],[source('app.c',app.text.replace('{}','{ int n; }'))]), [api.uri,app.uri].sort());
});

test('a private macro with a common name does not pull unrelated source files into an edit', () => {
  const left = source('left.c', '#define VALUE 1\nint left(void){return VALUE;}');
  const right = source('right.c', '#define VALUE 2\nint right(void){return VALUE;}');
  const edit = source('left.c', left.text.replace('VALUE 1', 'VALUE 3'));
  assert.deepEqual(archived([left,right],[edit]), [left.uri]);
});

test('cold edits retain all translation units supplying private callbacks to a shared header', () => {
  const shared = source('run.h', 'static void run(void){cb();}');
  const wrapper = source('include.h', '#include "run.h"\n');
  const provider = (name: string) => `static void ${name}(void){} static void (*cb)(void)=${name};\n#include "include.h"`;
  const a = source('a.c', provider('left')), b = source('b.c', provider('right'));
  const other = source('other.c', 'static void (*cb)(void); void unrelated(void){cb();}');
  const edit = source('a.c', provider('changed'));
  const affected = archived([shared, wrapper, a, b, other], [edit]);
  const next = [shared, wrapper, edit, b, other];
  const inferred = (files: FileAnalysis[]) => parser.derive(files)[0].references.filter(ref => ref.callKind === 'inferred').map(ref => ref.name).sort();
  assert.deepEqual(inferred(next), ['changed', 'right']);
  assert.deepEqual(inferred(next.filter(file => affected.includes(file.uri))), inferred(next));
  assert.ok(!affected.includes(other.uri));
});

test('cold edits follow shared extern callback storage even before the first assignment', () => {
  const api = source('shared.h', 'extern void (*slot)(void);');
  const setup = source('write.c', '#include "shared.h"\nstatic void left(void){} static void right(void){} void setup(void){slot=left;}');
  const caller = source('read.c', '#include "shared.h"\nvoid run(void){slot();}');
  const other = source('other.c', '#include "shared.h"\nvoid other(void){}');
  const changed = source('write.c', setup.text.replace('slot=left;', 'slot=right;'));
  for (const previous of [setup, source('write.c', setup.text.replace('slot=left;', ''))]) {
    assert.deepEqual(archived([api, previous, caller, other], [changed]), [api.uri, setup.uri, caller.uri].sort());
  }
});

test('cold edits follow extern callback writes introduced by included macros', () => {
  const api = source('shared.h', 'extern void (*slot)(void);');
  const helpers = source('setup.h', '#include "shared.h"\n#define SET(fn) slot=fn');
  const writer = source('writer.c', '#include "setup.h"\nstatic void right(void){} void setup(void){}');
  const caller = source('caller.c', '#include "shared.h"\nvoid run(void){slot();}');
  const changed = source('writer.c', writer.text.replace('setup(void){}', 'setup(void){SET(right);}'));
  const next = parser.derive([api, helpers, changed, caller]);
  assert.ok(next[3].references.some(ref => ref.callKind === 'inferred' && ref.name === 'right'));
  assert.ok(archived([api, helpers, writer, caller], [changed]).includes(caller.uri));
});

test('a newly expanded signature can satisfy an unresolved callback in an archived caller', () => {
  const header = source('sig.h', '#define FN(name) void name(void)');
  const old = source('impl.c', '#include "sig.h"\nFN(alpha){}');
  const edit = source('impl.c', '#include "sig.h"\nFN(beta){}');
  const caller = source('caller.c', 'void use(void){void (*cb)(void)=beta; cb();}');
  assert.ok(parser.derive([header, edit, caller])[2].references.some(ref => ref.callKind === 'inferred' && ref.name === 'beta'));
  assert.ok(archived([header, old, caller], [edit]).includes(caller.uri));
});

test('a new callback reader loads an archived macro writer even without a previous call edge', () => {
  const api = source('shared.h', 'extern void (*slot)(void);');
  const helpers = source('setup.h', '#include "shared.h"\n#define SET(fn) slot=fn');
  const writer = source('writer.c', '#include "setup.h"\nstatic void right(void){} void setup(void){SET(right);}');
  const caller = source('caller.c', '#include "shared.h"\nvoid run(void){}');
  const changed = source('caller.c', caller.text.replace('run(void){}', 'run(void){slot();}'));
  const other = source('unrelated.c', '#include "shared.h"\nvoid unused(void){}');
  const selected = archived([api, helpers, writer, caller, other], [changed]);
  const result = parser.derive([api, helpers, writer, changed, other].filter(file => selected.includes(file.uri)));
  assert.ok(result.find(file => file.uri === caller.uri)!.references.some(ref => ref.callKind === 'inferred' && ref.name === 'right'));
  assert.ok(!selected.includes(other.uri));
});

test('an archived paste can write a shared variable absent from every previous reference', () => {
  const api = source('shared.h', 'extern void (*slot)(void);');
  const helpers = source('setup.h', '#include "shared.h"\n#define SET(fn) sl##ot=fn');
  const writer = source('writer.c', '#include "setup.h"\nstatic void right(void){} void setup(void){SET(right);}');
  const caller = source('caller.c', '#include "shared.h"\nvoid run(void){}');
  const edit = source('caller.c', caller.text.replace('run(void){}', 'run(void){slot();}'));
  const other = source('other.c', 'int other(void){return 1;}');
  const files = [api, helpers, writer, caller, other];
  assert.ok(archived(files, [edit]).includes(writer.uri));
  assert.deepEqual(archived(files, [source('other.c', 'int other(void){return 2;}')]), [other.uri]);
});

test('the capped worker avoids building two dependency graphs for the large edit workload', async () => {
  const { fitsIncrementalGraphs } = await import('../src/analysis-heap');
  const guard = 1404 * 1024 ** 2;
  assert.equal(fitsIncrementalGraphs({ sourceChars: 229_400_398, references: 2_517_947 }, guard), false);
  assert.equal(fitsIncrementalGraphs({ sourceChars: 4_000_000, references: 40_000 }, guard), true);
});
