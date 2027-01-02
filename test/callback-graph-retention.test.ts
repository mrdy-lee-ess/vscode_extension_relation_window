import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AnalysisWorkBudget } from '../src/analysis-budget';
import { createAnalyzer } from '../src/analyzer';
import { callbackGraph, callbackTargetLimit } from '../src/callback-graph';
import { CallbackFields, CallbackLinks, CallbackSlots, CallbackStack } from '../src/callback-storage';
import { indexFlowPage } from '../src/flow-program-index';
import { IncrementalAnalysis } from '../src/incremental-analysis';
import { FunctionArguments } from '../src/function-arguments';
import type { FileAnalysis, FlowExpression, FlowStatement, Location } from '../src/model';
import { inferPointerCalls } from '../src/pointer-targets';
import { RelationIndex } from '../src/relations';

const create = () => createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm', 'node_modules/tree-sitter-c/tree-sitter-c.wasm');

for (const reason of ['memory', 'cancelled'] as const) test('sparse graph checks ' + reason + ' inside a single function', async () => {
  const parser = await create();
  const file = parser.analyze('file:///slow.c', [
    'typedef void (*CB)(void); extern CB dispatch;',
    'void run(void) {', 'dispatch();'.repeat(1500), '}'
  ].join('\n'));
  let at = 0, inspecting = false;
  const workBudget = new AnalysisWorkBudget({ functionWork: 100_000, projectWork: 1 }, true);
  const [result] = inferPointerCalls([file], () => inspecting && reason === 'memory', {}, true, {
    workBudget, archivedFlowWeight: 2, now: () => at += 600,
    onProgress: event => {
      if (event.stage === 'propagation' && !event.functionsDone && event.evaluations > 0) {
        assert.equal(event.symbol, 'run');
        inspecting = true;
      }
    },
    shouldCancel: () => inspecting && reason === 'cancelled'
  });
  assert.ok(inspecting, 'report evaluations before marking the only function complete');
  const incident = result.callbackDiagnostics?.find(detail => detail.kind === reason);
  assert.equal(incident?.symbol, 'run');
  assert.ok(incident.evaluations > 0 && incident.evaluations < 1500);
  assert.ok(result.references.some(ref => ref.name === 'dispatch' && ref.inference?.incomplete));
});

test('sparse graph checks slow header lookups before finishing an initializer', async () => {
  const parser = await create();
  const file = parser.analyze('file:///table.h',
    'void target(void); void (*table[])(void) = {' + 'target,'.repeat(100) + '};');
  const index = new RelationIndex('bindings');
  index.update(file);
  const args = new FunctionArguments([file], index);
  let lookups = 0;
  const resolve = index.resolveReference.bind(index);
  index.resolveReference = ref => { lookups++; return resolve(ref); };
  const complete = callbackGraph([file], index, args, { now: () => lookups * 1000 },
    force => !!force && lookups > 0, () => assert.fail('no function in this header'),
    () => assert.fail('no call in this header'), () => assert.fail('unexpected target limit'));
  assert.equal(complete, false);
  assert.ok(lookups > 0 && lookups < 100);
});

test('sparse graph bounds fast local work between checks even without a clock tick', async () => {
  const parser = await create();
  const file = parser.analyze('file:///local.c', 'void run(int x){' + 'x=x;'.repeat(1000) + '}');
  const index = new RelationIndex('bindings');
  index.update(file);
  const args = new FunctionArguments([file], index);
  let stoppedAt = 0;
  const complete = callbackGraph([file], index, args, { now: () => 0 }, (force, total) => {
    if (!force) return false;
    stoppedAt = total ?? 0;
    return true;
  }, () => assert.fail('expected to stop before finishing the function'), () => {}, () => {});
  assert.equal(complete, false);
  assert.ok(stoppedAt > 0 && stoppedAt <= 1024);
});

for (const width of [1, 4]) test('sparse graph retains compact field tables at width ' + width, { skip: !global.gc }, t => {
  const uri = 'file:///fields.c', objects = 80_000;
  const location: Location = { uri, start: 0, end: 1, line: 0, column: 0, endLine: 0, endColumn: 1 };
  const local = (name: string): FlowExpression => ({ kind: 'name', localId: name, name, location });
  const programs = Array.from({length: objects / 500}, (_, index) => ({
    id: uri + '#' + index, params: [], locals: [],
    get body(): FlowStatement[] {
      const body: FlowStatement[] = [];
      for (let i = 0; i < 500; i++) {
        const object = local('object' + (index * 500 + i));
        for (let n = 0; n < width; n++) body.push({ kind: 'expression',
          value: { kind: 'member', object, field: 'member' + n, arrow: false, location } });
      }
      // Reach the propagation checkpoint after the temporary name index has been released.
      if (index === 0) for (let i = 0; i < 1024; i++) body.push({ kind: 'expression',
        value: { kind: 'call', callee: local('cb'), key: 'call' + i, args: [], location } });
      return body;
    }
  }));
  const file: FileAnalysis = { uri, programs, references: [], symbols: [], includes: [], issues: [], text: '' };
  const index = new RelationIndex('bindings'), args = new FunctionArguments([], index);
  global.gc!();
  const before = process.memoryUsage(), started = performance.now();
  let measured = false, visited = 0;
  callbackGraph([file], index, args, {}, force => {
    if (!force || visited < programs.length) return false;
    const elapsed = performance.now() - started;
    global.gc!();
    const after = process.memoryUsage(), MiB = 1024 ** 2;
    const heap = (after.heapUsed - before.heapUsed) / MiB, buffers = (after.arrayBuffers - before.arrayBuffers) / MiB;
    t.diagnostic(objects + ' objects, heap ' + heap.toFixed(2) + ' MiB, array buffers ' + buffers.toFixed(2) +
      ' MiB, graph assembly ' + elapsed.toFixed(0) + ' ms');
    assert.ok(heap < 8, 'field tables retained ' + heap.toFixed(2) + ' MiB of heap');
    assert.ok(buffers < 24, 'field tables retained ' + buffers.toFixed(2) + ' MiB of array buffers');
    measured = true;
    return true;
  }, () => { visited++; }, () => assert.fail('expected to stop before reporting'), () => assert.fail('unexpected target limit'));
  assert.ok(measured);
});

test('field merges preserve insertion order, existing slots and flags across promotion', () => {
  const slots = new CallbackSlots(), fields = new CallbackFields(slots);
  const left = slots.add(), right = slots.add(), large = slots.add();
  slots.markData(left);
  const existing = Array.from({length: 15}, (_, n) => fields.field(left, 'f' + n));
  slots.markUsed(left);
  const keys = ['f5', '*', 'f1', 'new', 'f0', 'another'];
  const additions = keys.map(key => fields.field(right, key));
  slots.markUsed(right);
  const overlap: number[][] = [];
  fields.merge(left, right, (value, peer) => overlap.push([value, peer]));
  assert.deepEqual(overlap, [[additions[0], existing[5]], [additions[2], existing[1]], [additions[4], existing[0]]]);
  assert.equal(fields.size(left), 18);
  assert.equal(fields.size(right), 0);
  assert.ok(slots.used(left) && slots.data(left) && slots.used(right));
  assert.equal(fields.field(left, '*'), additions[1]);
  assert.equal(fields.field(left, 'another'), additions[5]);
  const next = Array.from({length: 25}, (_, n) => fields.field(large, 'f' + n));
  const order: number[][] = [];
  fields.merge(large, left, (value, peer) => order.push([value, peer]));
  assert.deepEqual(order, existing.map((value, n) => [value, next[n]]));
  assert.equal(fields.size(large), 28);
  assert.equal(fields.field(large, 'new'), additions[3]);
  assert.equal(fields.size(left), 0);
});

function sparse(files: FileAnalysis[]) {
  const workBudget = new AnalysisWorkBudget({ functionWork: 100_000, projectWork: 1 }, true);
  const results = inferPointerCalls(files, undefined, {}, true, { workBudget });
  for (const file of results) assert.deepEqual(file.issues, []);
  return results;
}

test('late pointer aliasing preserves field targets and their order across small and wide tables', async () => {
  const parser = await create();
  for (const count of [4, 16, 17, 40]) {
    const fields = Array.from({ length: count }, (_, i) => 'f' + i);
    const last = fields.at(-1)!;
    const code = [
      'typedef void (*CB)(void);',
      'struct Bag { CB ' + fields.join(',') + '; };',
      'void first(void){} void middle(void){} void last(void){} void fallback(void){}',
      'void dispatch(struct Bag *box) { box->f2=fallback;box->f0();box->f2();box->' + last + '(); }',
      'void setup(void) { struct Bag ops={' + fields.map(name =>
        '.' + name + '=' + (name === 'f0' ? 'first' : name === last ? 'last' : 'middle')).join(',') + '}; dispatch(&ops); }'
    ].join('\n');
    const [result] = sparse([parser.analyze('file:///fields.c', code)]);
    assert.deepEqual(result.references.filter(ref => ref.callKind === 'inferred').map(ref => [ref.inference?.expression, ref.name]),
      [['box->f0', 'first'], ['box->f2', 'fallback'], ['box->f2', 'middle'], ['box->' + last, 'last']]);
  }
});

test('sparse analysis shares a static local across macro variants through the end of its file', async () => {
  const parser = await create();
  const [file] = parser.expand([parser.analyze('file:///variants.c', [
    '#if ENABLE',
    '#define ACTION(cb) cb = target',
    '#else',
    '#define ACTION(cb) cb()',
    '#endif',
    'typedef void (*CB)(void);',
    'void target(void) {}',
    'void run(void) { static CB keep; ACTION(keep); }'
  ].join('\n'))]);
  const ids = file.programs!.flatMap(p => p.locals.filter(local => local.persistent).map(local => local.id));
  assert.equal(ids.length, 2);
  assert.equal(ids[0], ids[1]);
  const [result] = sparse([file]);
  assert.deepEqual(result.references.filter(ref => ref.callKind === 'inferred').map(ref => ref.name), ['target']);
});

test('sparse propagation keeps cross-file parameters, local edges and globals in either file order', async () => {
  const parser = await create();
  const dispatch = parser.analyze('file:///dispatch.c', [
    'typedef void (*CB)(void);',
    'CB shared;',
    'void invoke(CB cb) { CB local = cb; local(); }',
    'void run(void) { shared(); }'
  ].join('\n'));
  const caller = parser.analyze('file:///caller.c', [
    'typedef void (*CB)(void);',
    'extern CB shared;',
    'void invoke(CB cb);',
    'void first(void) {}',
    'void second(void) {}',
    'void setup(void) { CB a = first; invoke(a); shared = second; }'
  ].join('\n'));
  for (const order of [[dispatch, caller], [caller, dispatch]]) {
    const results = sparse(order);
    const calls = results.find(file => file.uri === dispatch.uri)!.references;
    assert.deepEqual(calls.filter(ref => ref.callKind === 'inferred').map(ref => [ref.inference?.expression, ref.name]),
      [['local', 'first'], ['shared', 'second']]);
    const given = results.find(file => file.uri === caller.uri)!.functionArguments;
    assert.deepEqual(given?.map(ref => [ref.argument?.callee, ref.name]), [['invoke', 'first']]);
  }
});

test('wide sparse joins keep every caller when 2,400 copies share the same candidate order', async () => {
  const parser = await create();
  const functions = Array.from({ length: 512 }, (_, i) => 'target' + i);
  for (const copies of [1, 2400]) {
    const source = [
      'typedef void (*CB)(void); void record(CB); CB shared;',
      ...functions.map(name => 'void ' + name + '(void){}'),
      'void setup(void){',
      ...functions.map(name => 'shared=' + name + ';record(' + name + ');'),
      ...Array.from({ length: copies }, (_, i) => 'CB copy' + i + ' = shared;'),
      'copy' + (copies - 1) + '(); }'
    ].join('\n');
    const file = parser.analyze('file:///many.c', source);
    const workBudget = new AnalysisWorkBudget({ functionWork: 100_000, projectWork: 1 }, true);
    const [result] = inferPointerCalls([file], undefined, {}, true, { workBudget });
    const inferred = result.references.filter(ref => ref.callKind === 'inferred');
    assert.equal(inferred.length, 512);
    assert.deepEqual(inferred.map(ref => ref.name), functions);
    assert.ok(inferred.every(ref => ref.inference?.incomplete));
    const explicit = result.functionArguments?.filter(ref => !ref.argument?.inferred);
    assert.deepEqual(explicit?.map(ref => ref.name), functions);
    assert.equal(result.issues.some(issue => issue.includes('Callback target limit')), false);
    const unresolved = result.references.find(ref => ref.callKind === 'indirect' && ref.name === 'copy' + (copies - 1));
    assert.ok(unresolved?.inference?.incomplete);
    assert.equal(unresolved.inference.reasons.some(reason => /target limit/.test(reason)), false);
  }
});

test('an edit freeing the project target allowance restores an unrelated truncated caller', async () => {
  const parser = await create(), cache = new IncrementalAnalysis();
  const source = (name: string, count: number, copies = 0) => parser.analyze('file:///' + name + '.c', [
    'typedef void (*CB)(void); CB shared_' + name + ';',
    ...Array.from({ length: count }, (_, i) => 'void ' + name + i + '(void){}'),
    'void setup_' + name + '(void){',
    ...Array.from({ length: count }, (_, i) => 'shared_' + name + '=' + name + i + ';'),
    // Different prefixes force distinct storage even with shared tails.
    ...Array.from({ length: copies }, (_, i) => 'CB copy' + i + '=' + name + (i % count) +
      '; copy' + i + '=' + name + (count - 1 - Math.floor(i / count)) + '; copy' + i + '=shared_' + name + ';'),
    'shared_' + name + '(); }'
  ].join('\n'));
  const first = source('first', 512, 2400), other = source('other', 70), edited = source('first', 1);
  const derive = (files: FileAnalysis[]) => inferPointerCalls(files, undefined, {}, true,
    { workBudget: new AnalysisWorkBudget({ functionWork: 100_000, projectWork: 1 }, true) });
  const count = (file: FileAnalysis) => file.references.filter(ref => ref.callKind === 'inferred').length;
  const initial = cache.derive([first, other], derive);
  assert.ok(initial[0].issues.includes(callbackTargetLimit));
  assert.equal(count(initial[1]), 64);
  const current = cache.derive([edited, other], derive);
  assert.equal(count(current[1]), 70);
  assert.deepEqual(current[1].references, derive([edited, other])[1].references);
});

test('a restored project target limit allows unchanged reuse but invalidates on removal or reordering', async () => {
  const parser = await create();
  const a = parser.analyze('file:///a.c', 'int alpha;'), b = parser.analyze('file:///b.c', 'int beta;');
  const limited = [{ ...a, issues: [callbackTargetLimit] }, { ...b }];
  for (const changed of [[b], [b, a]]) {
    const cache = new IncrementalAnalysis();
    cache.seed([a, b], limited);
    const same = cache.derive([a, b], () => assert.fail('unchanged restored snapshot was discarded'));
    assert.equal(same[1], limited[1]);
    const batches: string[][] = [];
    cache.derive(changed, dirty => { batches.push(dirty.map(file => file.uri)); return dirty; });
    assert.deepEqual(batches, [changed.map(file => file.uri)]);
  }
});

test('a restored project target limit tracks the first validated macro inputs across later edits', async () => {
  const parser = await create(), cache = new IncrementalAnalysis();
  const a = parser.analyze('file:///a.c', 'int alpha;'), b = parser.analyze('file:///b.c', 'int beta;');
  const raw = [a, b], prepared = [{ ...a, projectScoped: true }, b];
  cache.seed(raw, [{ ...a, issues: [callbackTargetLimit] }, b]);
  for (let i = 0; i < 2; i++)
    cache.derive(raw, () => assert.fail('unchanged validated inputs must be reused'), true, prepared.slice());
  const batches: string[][] = [];
  cache.derive(raw, dirty => { batches.push(dirty.map(file => file.uri)); return dirty; }, true,
    [parser.analyze(a.uri, 'int alpha = 1;'), b]);
  assert.deepEqual(batches, [[a.uri, b.uri]]);
});

test('a project target limit first reached during an incremental pass invalidates the next edit only', async () => {
  const parser = await create(), cache = new IncrementalAnalysis();
  const a = (value: number) => parser.analyze('file:///a.c', 'int alpha = ' + value + ';');
  const b = parser.analyze('file:///b.c', 'int beta;'), limited = a(1);
  const batches: string[][] = [];
  const run = (file: FileAnalysis) => cache.derive([file, b], dirty => {
    batches.push(dirty.map(input => input.uri));
    return dirty.map(input => input === limited ? { ...input, issues: [callbackTargetLimit] } : input);
  });
  run(a(0)); run(limited); run(limited); run(a(2)); run(a(3));
  assert.deepEqual(batches, [[limited.uri, b.uri], [limited.uri], [limited.uri, b.uri], [limited.uri]]);
});

test('a reused context file cannot hide the project target warning from the published snapshot', async () => {
  const parser = await create(), cache = new IncrementalAnalysis();
  const shared = parser.analyze('file:///shared.h', '#define VALUE 1\n');
  const source = (value: number) => parser.analyze('file:///a.c', '#include "shared.h"\nint alpha = VALUE + ' + value + ';');
  const b = parser.analyze('file:///b.c', 'int beta;'), edited = source(1);
  const batches: string[][] = [];
  const run = (file: FileAnalysis) => cache.derive([shared, file, b], dirty => {
    batches.push(dirty.map(input => input.uri));
    return dirty.map(input => dirty.includes(edited) && input === shared ? { ...input, issues: [callbackTargetLimit] } : input);
  });
  run(source(0));
  const published = run(edited);
  assert.ok(published[0].issues.includes(callbackTargetLimit));
  assert.equal(run(edited)[0], published[0]);
  run(source(2));
  const all = [shared.uri, edited.uri, b.uri];
  assert.deepEqual(batches, [all, [shared.uri, edited.uri], all, all]);
});

test('paged callback sites recover nested calls and argument evidence from one reloaded body', async () => {
  const parser = await create();
  const source = [
    'typedef void (*CB)(void);',
    'typedef void (*Apply)(CB);',
    'void target(void) {}',
    'CB pass(CB cb) { return cb; }',
    'void invoke(CB cb) { cb(); }',
    'struct Ops { Apply run; };',
    'void setup(void) { struct Ops ops = {invoke}; CB local = target; ops.run(pass(local)); ops.run(target); }'
  ].join('\n');
  const raw = () => parser.analyze('file:///paged-sites.c', source);
  const [baseline] = sparse([raw()]);
  const file = raw(), program = file.programs!.at(-1)!;
  indexFlowPage(file.programs!);
  const body = program.body;
  let reads = 0;
  Object.defineProperty(program, 'body', { get() { reads++; return structuredClone(body); } });
  const [result] = sparse([file]);
  assert.equal(reads, 3, 'one read for literal arguments, one for propagation and one for all reported sites');
  assert.deepEqual(result.references, baseline.references);
  assert.deepEqual(result.functionArguments, baseline.functionArguments);
  assert.deepEqual(result.functionArguments?.map(ref => [ref.name, ref.argument?.callee, !!ref.argument?.inferred]),
    [['target', 'ops.run', true], ['target', 'pass', true], ['target', 'ops.run', false]]);
});

test('callback links preserve insertion order through promotion and charge only new wide memberships', () => {
  const links = new CallbackLinks(65);
  let head = 0;
  for (let n = 1; n <= 127; n++) head = links.add(head, n)!;
  const seen: number[] = [];
  links.each(head, value => {
    seen.push(value);
    if (value === 3) {
      assert.equal(links.add(head, 128), head);
      assert.equal(links.add(head, 128), 0);
      assert.equal(links.add(head, 129), head);
    }
  });
  assert.deepEqual(seen, Array.from({ length: 129 }, (_, n) => n + 1));
  assert.equal(links.add(head, 129), 0);
  assert.equal(links.add(head, 130), undefined);
  let other = 0;
  for (let n = 1; n <= 64; n++) other = links.add(other, n)!;
  assert.equal(links.add(other, 64), 0);
  assert.equal(links.add(other, 65), other, 'an existing sequence can be reused at the limit');
  assert.equal(links.add(other, 999), undefined);
  const copy: number[] = [];
  links.each(other, id => copy.push(id));
  assert.deepEqual(copy, seen.slice(0,65), 'the shorter copy cannot see later additions');
});

test('shared wide prefixes fork independently during traversal and preserve duplicates and capacity', () => {
  const links = new CallbackLinks(6);
  function list() {
    let head = 0;
    for (let id = 1; id <= 65; id++) head = links.add(head, id)!;
    return head;
  }
  const a = list(), b = list(), c = list();
  assert.equal(links.add(a, 66), a);
  assert.equal(links.add(a, 67), a);
  const values: number[] = [];
  links.each(b, id => {
    values.push(id);
    if (id === 65) assert.equal(links.add(b, 67), b);
    if (id === 67) assert.equal(links.add(b, 68), b);
  });
  assert.deepEqual(values.slice(-3), [65,67,68]);
  assert.equal(links.add(c, 67), c);
  assert.equal(links.add(c, 67), 0);
  assert.equal(links.add(c, 68), c);
  assert.equal(links.add(c, 69), undefined);
  const original: number[] = [];
  links.each(a, id => original.push(id));
  assert.deepEqual(original.slice(-3), [65,66,67]);
});

test('rejected wide lists do not retain indexes after storage is full', () => {
  const links = new CallbackLinks(1);
  for (let n = 0; n < 100; n++) {
    let head = 0;
    for (let i = 1; i <= 64; i++) head = links.add(head, (n % 2 ? 0 : n * 64) + i)!;
    assert.equal(links.add(head, 9999 + n), n ? undefined : head);
  }
  assert.equal(links['prefixes'].size, 1);
  assert.equal(links['wide'].size, 1);
});

test('consecutive wide copies queue ranges, preserving LIFO order when a pop enqueues more IDs', () => {
  const links = new CallbackLinks(1000), stack = new CallbackStack();
  const heads = [0, 0, 0], expected: number[][] = [];
  const add = (slot: number, id: number) => {
    const head = heads[slot] = links.add(heads[slot], id)!;
    assert.ok(head);
    stack.push(slot, id, links.cursor(head));
    expected.push([slot, id]);
  };
  for (let s = 1; s <= 2; s++) for (let i = 1; i <= 512; i++) add(s, i * 3);
  assert.equal(stack['length'], 130);
  let pops = 0;
  while (stack.pop((slot, target) => {
    assert.deepEqual([slot, target], expected.pop());
    if (++pops === 2) { add(2, 1); add(2, 2); add(1, 4); add(1, 5); }
  })) {}
  assert.equal(expected.length, 0);
});

test('slot, edge and LIFO worklist records survive page boundaries and reentrant pushes', () => {
  const slots = new CallbackSlots(), links = new CallbackLinks(), stack = new CallbackStack();
  const count = 32_770;
  let head = 0;
  for (let id = 1; id <= count; id++) {
    assert.equal(slots.add(), id);
    slots.setParent(id, id - 1);
    if (id % 2) slots.markData(id);
    if (id % 3) slots.markUsed(id);
    head = links.add(head, id)!;
    slots.setEdges(id, head);
    slots.setTargets(id, -id);
    stack.push(id, count + id);
  }
  let next = 1;
  links.each(head, id => assert.equal(id, next++));
  assert.equal(next, count + 1);
  let remaining = count;
  assert.ok(stack.pop((slot, target) => stack.push(slot, target)));
  while (stack.pop((slot, target) => {
    assert.equal(slot, remaining--);
    assert.equal(target, count + slot);
    assert.equal(slots.parent(slot), slot - 1);
    assert.equal(!!slots.data(slot), !!(slot % 2));
    assert.equal(!!slots.used(slot), !!(slot % 3));
    assert.equal(slots.edges(slot), slot === 1 ? -1 : head);
    assert.equal(slots.targets(slot), -slot);
  })) { /* consume the stack */ }
  assert.equal(remaining, 0);
});

test('namespace blocks in mixed vendor headers never become callable C targets', async () => {
  const parser = await create();
  const header = 'namespace std { inline namespace v1 { void inner(void){ real(); } } }\n' +
    'namespace std _GLIBCXX_VISIBILITY(default) {\n_GLIBCXX_BEGIN_NAMESPACE_VERSION\nnamespace chrono { void tick(void) {} } }\n' +
    '_GLIBCXX_BEGIN_NAMESPACE_VERSION\nnamespace experimental { void another(void) {} }\n';
  const file = parser.analyze('file:///vendor.h', header + 'typedef int namespace; namespace ordinary(void){return 0;}');
  const names = file.symbols.filter(s => s.kind === 'function' && s.definition).map(s => s.name);
  assert.deepEqual(names, ['inner', 'tick', 'another', 'ordinary']);
  assert.deepEqual(file.programs?.map(p => file.symbols.find(s => s.id === p.id)?.name), names);
  assert.equal(parser.calls(file.uri, header).programs.length, 3);
  const call = parser.analyze('file:///caller.c', '#include "vendor.h"\nvoid (*hook)(void) = std; void run(void){hook();}');
  const [result] = parser.derive([call, file]);
  assert.ok(!result.references.some(r => r.callKind === 'inferred' && r.name === 'std'));
});

for (const [assignment,want] of [['0',[]],['late',['late']]] as const)
  test('a straight-line local assignment of '+assignment+' still applies to calls after a function cutoff',async()=>{
    const parser=await create();
    const raw=parser.analyze('file:///local-cutoff.c',
      'typedef void (*CB)(void);static void stale(void){}static void late(void){}static void take(CB fn){if(fn)fn();}'+
      'void busy(void){CB cb=stale;cb='+assignment+';if(cb)cb();'+'1;'.repeat(50)+'if(cb)cb();take(cb);}');
    const workBudget=new AnalysisWorkBudget(undefined,true);
    workBudget.consume(raw.symbols.find(s=>s.name==='busy')!.id,399980,'callbacks',()=>true);
    const [file]=parser.derive([raw],undefined,undefined,true,{workBudget});
    assert.ok(file.issues.some(m=>m.includes('function work limit')));
    const refs=file.references.filter(r=>r.callKind==='inferred');
    assert.deepEqual(refs.filter(r=>r.inference?.expression==='cb').map(r=>r.name),[...want,...want]);
    assert.deepEqual(refs.filter(r=>r.inference?.expression==='fn').map(r=>r.name),want);
    assert.deepEqual(file.functionArguments?.filter(r=>r.argument?.callee==='take').map(r=>r.name)??[],want);
  });

for (const [name,action] of [['branch','if(n)cb=late;'],['loop','while(n--){cb=late;}'],
  ['escaped address','change(&cb);'],['prior escape','CB *p=&cb;cb=0;*p=late;']])
  test('candidate recovery allows a new supply through '+name,async()=>{
    const parser=await create();
    const raw=parser.analyze('file:///local-cutoff.c',
      'typedef void (*CB)(void);static void late(void){}static void change(CB *p){*p=late;}'+
      'void busy(int n){CB cb=0;'+'1;'.repeat(50)+action+'if(cb)cb();}');
    const workBudget=new AnalysisWorkBudget(undefined,true);
    workBudget.consume(raw.symbols.find(s=>s.name==='busy')!.id,399980,'callbacks',()=>true);
    const [file]=parser.derive([raw],undefined,undefined,true,{workBudget});
    assert.ok(file.references.some(r=>r.callKind==='inferred' && r.name==='late'),action);
  });

for (const [assignment,between,call,arg,want] of [
  ['NULL','','cb','cb',[]], ['(CB)0','','cb','cb',[]], ['0x0u','','cb','cb',[]],
  ['&late','','cb','cb',['late']], ['0','','(*cb)','(CB)cb',[]],
  ['0','while(n--){1;}','cb','cb',[]], ['0','while(n--){if(cb)1;}','cb','cb',[]],
  ['0','/* goto */','cb','cb',[]]
] as const) test('private callback reaching a skipped call · '+[assignment,between,call].join(' '),async()=>{
  const parser=await create();
  const raw=parser.analyze('file:///literal.c','#define NULL ((void *)0)\ntypedef void (*CB)(void);'+
    'static void stale(void){}static void late(void){}static void take(CB fn){if(fn)fn();}'+
    'void busy(int n){CB cb=stale;cb='+assignment+';'+'1;'.repeat(50)+between+'if(cb)'+call+'();take('+arg+');}');
  const workBudget=new AnalysisWorkBudget(undefined,true);
  workBudget.consume(raw.symbols.find(s=>s.name==='busy')!.id,399980,'callbacks',()=>true);
  const [file]=parser.derive([raw],undefined,undefined,true,{workBudget});
  assert.deepEqual(file.references.filter(r=>r.callKind==='inferred').map(r=>r.name),[...want,...want]);
  assert.deepEqual(file.functionArguments?.filter(r=>r.argument?.callee==='take').map(r=>r.name)??[],want);
});

test('a jump around an overwrite retains the earlier candidate',async()=>{
  const parser=await create();
  const raw=parser.analyze('file:///jump.c','typedef void (*CB)(void);static void stale(void){}'+
    'static void take(CB fn){if(fn)fn();}void busy(int n){CB cb=stale;'+'1;'.repeat(50)+
    'if(n)goto use;cb=0;use:if(cb)cb();take(cb);}');
  const workBudget=new AnalysisWorkBudget(undefined,true);
  workBudget.consume(raw.symbols.find(s=>s.name==='busy')!.id,399980,'callbacks',()=>true);
  const [file]=parser.derive([raw],undefined,undefined,true,{workBudget});
  assert.deepEqual(file.references.filter(r=>r.callKind==='inferred').map(r=>r.name),['stale','stale']);
});
