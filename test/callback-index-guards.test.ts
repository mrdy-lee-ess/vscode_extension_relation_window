import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createAnalyzer } from '../src/analyzer';

let analyzer: Awaited<ReturnType<typeof createAnalyzer>>;
before(async () => {
  analyzer = await createAnalyzer(path.resolve('node_modules/web-tree-sitter/web-tree-sitter.wasm'), path.resolve('node_modules/tree-sitter-c/tree-sitter-c.wasm'));
});

function targets(body: string, constants = 'enum { FIRST = 0, MIDDLE, LAST, COUNT };') {
  const header = analyzer.analyze('file:///test/indices.h', '#ifndef INDICES_H\n#define INDICES_H\n' + constants + '\n#endif');
  const other = analyzer.analyze('file:///other.c', 'enum { FIRST = 2, MIDDLE, LAST };');
  const source = analyzer.analyze('file:///test/main.c', `#include "indices.h"
    typedef void (*CB)(void);
    void one(void){} void two(void){} void three(void){}
    static CB table[] = {one, two, three};
    static struct Entry { CB cb; } items[3];
    ${body}`);
  const [file] = analyzer.derive([source, header, other], undefined, undefined, true);
  const calls = new Map<number, string[]>();
  for (const ref of file.references) if (ref.callKind === 'inferred') {
    const values = calls.get(ref.location.start) ?? [];
    values.push(ref.name);
    calls.set(ref.location.start, values);
  }
  return [...calls].sort(([a], [b]) => a - b).map(([, names]) => names.sort());
}

test('case labels select enum-indexed callbacks and preserve shared fallthrough', () => {
  assert.deepEqual(targets(`
    void setup(void) {
      items[FIRST].cb = table[FIRST];
      items[MIDDLE].cb = table[MIDDLE];
      items[LAST].cb = table[LAST];
    }
    void run(int i) {
      switch (i) {
        case FIRST:
        case MIDDLE: items[i].cb(); break;
        case LAST: items[i].cb(); break;
      }
      items[i].cb();
    }`), [['one', 'two'], ['three'], ['one', 'three', 'two']]);
});

test('copying a table in a bounded loop keeps element addresses and guarded reads distinct', () => {
  assert.deepEqual(targets(`
    void setup(void) {
      int i;
      for (i = 0; i < COUNT; i++) items[i].cb = table[i];
    }
    void run(int i, int enabled) {
      if ((i != FIRST) && (i != LAST) && enabled) items[i].cb();
      items[LAST].cb();
      items[i].cb();
    }`), [['two'], ['three'], ['one', 'three', 'two']]);
});

test('unknown labels, disjunctions and selector changes keep all possible targets', () => {
  const all = ['one', 'three', 'two'];
  assert.deepEqual(targets(`
    void run(int i, int j, int enabled) {
      if (i != FIRST || enabled) table[i]();
      if (i != FIRST) { i = j; table[i](); }
      switch (i) { case UNKNOWN: table[i](); break; }
      table[MIDDLE]();
    }`, 'enum { FIRST = 0, MIDDLE = EXTERNAL, LAST };'), [all, all, all, all]);
});
