import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createAnalyzer } from '../src/analyzer';
import { RelationIndex } from '../src/relations';

let analyzer: Awaited<ReturnType<typeof createAnalyzer>>;
before(async () => { analyzer = await createAnalyzer(path.resolve('node_modules/web-tree-sitter/web-tree-sitter.wasm'), path.resolve('node_modules/tree-sitter-c/tree-sitter-c.wasm')); });

function resolve(dispatch: string, declaration = '') {
  const uri = 'file:///dispatch.c';
  const source = `
    typedef unsigned long uintptr_t;
    typedef uintptr_t Word;
    ${declaration}
    struct Item { void (*call)(void); };
    struct Group { struct Item items[2]; };
    static struct Group selected, other;
    static void right(void) {}
    static void wrong(void) {}
    static void configure(Word raw) {
      struct Group *group = (struct Group *)(uintptr_t)raw;
      group->items[0].call = wrong;
      group->items[1].call = right;
    }
    static void setup(int ctx, Word a, Word b) { configure(b); }
    static void run(void *arg) {
      const struct Item *entry = (const struct Item *)(uintptr_t)arg;
      entry->call();
    }
    static void worker(int ctx, Word a, Word b) {
      struct Group *group = (struct Group *)(uintptr_t)a;
      run((void *)(&group->items[1]));
    }
    static void send(void *ptr) {
      submit(0, 0, 0, (Word)ptr, setup);
      ${dispatch}
    }
    void start(void) {
      other.items[1].call = wrong;
      send(&selected);
    }`;
  const index = new RelationIndex();
  index.update(analyzer.derive([analyzer.analyze(uri, source)])[0]);
  return index.callbackAt(uri, source.indexOf('call();'))!;
}

test('an unindexed dispatcher can carry an object address through a matching cast and scalar relay to one callback element', () => {
  const callback = resolve('submit(0, 0, (Word)ptr, (Word)&other, worker);');
  assert.deepEqual(callback.targets.map(s => s.name), ['right']);
  assert.equal(callback.incomplete, true);
  assert.ok(callback.reasons.some(reason => /context/i.test(reason)));
});

test('a different cast or an uncast argument is not evidence for dispatching an object address', () => {
  for (const cast of ['(uintptr_t)', '']) {
    const callback = resolve(`submit(0, 0, ${cast}ptr, 0, worker);`);
    assert.deepEqual(callback.targets, []);
  }
});

test('an indexed dispatcher body takes precedence over possible argument forwarding', () => {
  const declaration = 'void submit(int id, int ctx, Word a, Word b, void (*cb)(int, Word, Word))';
  const dispatch = 'submit(0, 0, (Word)ptr, 0, worker);';
  assert.deepEqual(resolve(dispatch, declaration + ';').targets.map(s => s.name), ['right']);
  assert.deepEqual(resolve(dispatch, declaration + ' {}').targets, []);
});
