import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createAnalyzer } from '../src/analyzer';
import { RelationIndex } from '../src/relations';

let analyzer: Awaited<ReturnType<typeof createAnalyzer>>;
before(async () => { analyzer = await createAnalyzer(path.resolve('node_modules/web-tree-sitter/web-tree-sitter.wasm'), path.resolve('node_modules/tree-sitter-c/tree-sitter-c.wasm')); });

const header = `typedef void (*Finish)(void *channel, void *cookie);
typedef int (*Submit)(void *cookie, int timeout, Finish done);
struct Request { Submit send; void (*parse)(void); };
struct Slot { const struct Request *request; };
int transport(void *cookie, int timeout, Finish done);`;
const source = `#include "api.h"
static void parse_a(void){}
static void parse_b(void){}
static const struct Request a = {transport, parse_a};
static const struct Request b = {transport, parse_b};
static struct Slot first, second;
static void completed(void *channel, void *cookie) {
  struct Slot *restored = (struct Slot *)(uintptr_t)cookie;
  const struct Request *request = restored->request;
  request->parse();
}
static void start(struct Slot *slot) {
  const struct Request *req = slot->request;
  req->send(slot, 10, completed);
}
void run(void) { first.request = &a; second.request = &b; start(&first); }`;

function lookup(api: string, code: string) {
  const index = new RelationIndex();
  const files = [analyzer.analyze('file:///api.h', api), analyzer.analyze('file:///task.c', code)];
  analyzer.derive(files).forEach(file => index.update(file));
  return index.callbackAt('file:///task.c', code.indexOf('parse();'));
}

test('opaque dispatch carries the named context back to the callback as an uncertain candidate', () => {
  const result = lookup(header, source);
  assert.deepEqual(result?.targets.map(symbol => symbol.name), ['parse_a']);
  assert.equal(result?.incomplete, true);
  assert.ok(result?.reasons.some(reason => /context/i.test(reason)));
});

test('a different context name does not connect an opaque call to the stored request', () => {
  const result = lookup(header.replace('Submit)(void *cookie', 'Submit)(void *other'), source);
  assert.deepEqual(result?.targets, []);
});

test('an incompatible completion parameter type cannot carry the submitted pointer', () => {
  const code = source.replace('void *cookie) {', 'unsigned long cookie) {');
  assert.deepEqual(lookup(header, code)?.targets, []);
});

test('a mismatched restored struct cannot carry the context', () => {
  const code = source.replace('Slot *restored = (struct Slot *', 'Other *restored = (struct Other *');
  assert.deepEqual(lookup(header + '\nstruct Other { const struct Request *request; };', code)?.targets, []);
});

test('an indexed dispatch body takes precedence over the matching parameter names', () => {
  const code = source + '\nint transport(void *cookie, int timeout, Finish done) { done(cookie, &second); return 0; }';
  assert.deepEqual(lookup(header, code)?.targets.map(symbol => symbol.name), ['parse_b']);
});

test('the address of one object is still reachable at an unknown pointer offset that may be zero', () => {
  const code = `#include "api.h"
static void parse_a(void){}
static const struct Request one = {transport, parse_a};
void run(int index) {
  const struct Request *base = &one;
  const struct Request *req = &base[index];
  req->parse();
}`;
  assert.deepEqual(lookup(header, code)?.targets.map(symbol => symbol.name), ['parse_a']);
});

test('a shared dispatch site retains both the original and fallthrough contexts', () => {
  const code = source.replace('req->send(slot, 10, completed);', `
    switch (mode) {
      case 1: slot = &second;
      case 2: req->send(slot, 10, completed); break;
    }`).replace('static struct Slot first', 'extern int mode; static struct Slot first');
  assert.deepEqual(lookup(header, code)?.targets.map(s => s.name).sort(), ['parse_a', 'parse_b']);
});

test('an explicitly null dispatch function never supplies a callback argument', () => {
  for (const value of ['0', 'NULL']) {
    const code = source.replace(/\{transport,/g, '{' + value + ',');
    assert.deepEqual(lookup(header, code)?.targets, [], value);
  }
});
