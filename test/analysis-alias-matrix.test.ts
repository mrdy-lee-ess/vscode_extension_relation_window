import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { AnalysisCache } from '../src/analysis-cache';
import { createAnalyzer } from '../src/analyzer';
import type { FileAnalysis } from '../src/model';

const wasm = ['node_modules/web-tree-sitter/web-tree-sitter.wasm', 'node_modules/tree-sitter-c/tree-sitter-c.wasm'] as const;
const aliasLimit = 'Callback alias work limit';
const independentSource = 'typedef void (*CB)(void); static void solo_target(void) {} void solo(void) { CB independent = solo_target; independent(); }';
const memoryDeclarations = `extern void *memset(void *, int, unsigned long);
extern void *memcpy(void *, const void *, unsigned long);
extern void *memmove(void *, const void *, unsigned long);`;
let parser: Awaited<ReturnType<typeof createAnalyzer>>;
let count = 0;
before(async () => { parser = await createAnalyzer(...wasm); });

function scenario(group: string, name: string, verify: (uri: string) => void | Promise<void>) {
  const id = String(++count).padStart(3, '0');
  test(`${id} [${group}] ${name}`, () => verify(`file:///alias-matrix-${id}.c`));
}

function checkCall(file: FileAnalysis, expression: string, targets: string[], partial?: boolean) {
  const sites = file.references.filter(ref => ref.inference?.expression === expression &&
    (ref.callKind === 'inferred' || ref.callKind === 'indirect'));
  if (!sites.length) {
    const other = file.references.filter(ref => ref.callKind === 'inferred' || ref.callKind === 'indirect')
      .map(ref => `${ref.inference?.expression} → ${ref.name}`).join(', ');
    assert.fail(`${expression} has no callback evidence (actual sites: ${other})`);
  }
  const inferred = sites.filter(ref => ref.callKind === 'inferred');
  const actual = [...new Set(inferred.map(ref => ref.name))].sort();
  assert.deepEqual(actual, [...targets].sort(), `${expression} inferred targets`);
  if (partial !== undefined) {
    assert.equal(sites.some(ref => ref.callKind === 'indirect'), partial, `${expression} unresolved alternative`);
    assert.ok(inferred.every(ref => ref.inference?.incomplete === partial), `${expression} target completeness`);
  }
  return sites;
}

interface Forwarding {
  body: string;
  expression: string;
  result?: string;
  consume?: string;
  declarations?: string;
}

function forwardSource(route: Forwarding, depth: number, fallbackFirst = false) {
  const declare = (n: number) => `static ${n === depth ? route.result ?? 'void' : 'void'} forward_${n}(struct Ops *x)`;
  const prototypes = Array.from({ length: depth + 1 }, (_, n) => declare(n) + ';');
  const alternateAt = depth >= 257 ? depth - 256 : 1;
  const bridges = Array.from({ length: depth }, (_, n) => {
    const call = `forward_${n + 1}(x)`;
    const invoke = n === depth - 1 && route.consume ? route.consume.replace('INVOKE', call) : call + ';';
    const alternate = n === alternateAt ? `forward_${n + 1}(&fallback);` : '';
    return `${declare(n)} { ${fallbackFirst ? alternate + invoke : invoke + alternate} }`;
  });
  return [
    'typedef void (*CB)(void); struct Inner { CB cb; };',
    'struct Ops { CB cb; struct Inner inner; CB table[2]; };',
    'static void primary_cb(void) {} static void alternate(void) {} static void replacement(void) {}',
    route.declarations ?? '',
    'static struct Ops primary = { primary_cb, { primary_cb }, { primary_cb, primary_cb } };',
    'static struct Ops fallback = { alternate, { alternate }, { alternate, alternate } };',
    ...prototypes, 'void entry(void) { forward_0(&primary); }', ...bridges,
    `${declare(depth)} { ${route.body} }`
  ].join('\n');
}

const scopes = [
  { name: 'shallow', depth: 8, capped: false, first: false },
  { name: 'just below depth guard', depth: 255, capped: false, first: false },
  { name: 'capped branch before concrete candidate', depth: 257, capped: true, first: false },
  { name: 'concrete candidate before capped branch', depth: 257, capped: true, first: true }
];

const memberRead = { body: 'x->cb();', expression: 'x->cb' };
const returnedPointer = { result: 'CB *', body: 'return &x->cb;' };
const readRoutes: [string, Forwarding][] = [
  ['member', memberRead],
  ['nested member', { body: 'x->inner.cb();', expression: 'x->inner.cb' }],
  ['member array', { body: 'x->table[1]();', expression: 'x->table[1]' }],
  ['indexed pointer', { body: 'x[0].cb();', expression: 'x[0].cb' }],
  ['returned callback', { result: 'CB', body: 'return x->cb;', consume: 'CB cb = INVOKE; cb();', expression: 'cb' }],
  ['returned storage passed through helper', { ...returnedPointer, declarations: 'static CB *identity(CB *slot) { return slot; }',
    consume: 'CB *slot = identity(INVOKE); (*slot)();', expression: '*slot' }],
  ['aggregate copy', { body: 'struct Ops local; local = *x; local.cb();', expression: 'local.cb' }],
  ['aggregate by-value argument', { declarations: 'static void read(struct Ops local) { local.cb(); }', body: 'read(*x);', expression: 'local.cb' }]
];

for (const [name, route] of readRoutes) for (const scope of scopes) {
  scenario('read', `${name} / ${scope.name}`, uri => {
    const source = forwardSource(route, scope.depth, scope.first);
    const [file, independent] = parser.derive([parser.analyze(uri, source), parser.analyze(uri + '-solo.c', independentSource)]);
    const sites = checkCall(file, route.expression, scope.capped ? ['alternate'] : ['alternate', 'primary_cb'], scope.capped);
    assert.equal(file.issues.some(issue => issue.includes(aliasLimit)), scope.capped);
    assert.equal(sites.some(ref => ref.inference?.reasons.some(reason => reason.includes(aliasLimit))), scope.capped);
    checkCall(independent, 'independent', ['solo_target'], false);
  });
}

const memoryOperations = ['memset', 'memcpy', 'memmove'] as const;
type MemoryOperation = (typeof memoryOperations)[number];
function memoryCall(operation: MemoryOperation, destination: string, bytes: string, source = '&source') {
  return `${operation}(${destination}, ${operation === 'memset' ? '0' : source}, ${bytes});`;
}
const writeRoutes: [string, Forwarding, string[]][] = [
  ['scalar assignment', { ...returnedPointer, consume: 'CB *slot = INVOKE; *slot = replacement; fallback.cb();', expression: 'fallback.cb' }, ['alternate', 'replacement']],
  ['callee effect summary', { ...returnedPointer, declarations: 'static void store(CB *slot) { *slot = replacement; }',
    consume: 'CB *slot = INVOKE; store(slot); fallback.cb();', expression: 'fallback.cb' }, ['alternate', 'replacement']],
  ['aggregate assignment', { result: 'struct Ops *', body: 'return &x[0];',
    consume: 'struct Ops *slot = INVOKE; struct Ops value = { replacement }; *slot = value; fallback.cb();', expression: 'fallback.cb' }, ['alternate', 'replacement']],
  ...memoryOperations.map((operation): [string, Forwarding, string[]] => [operation, {
    ...returnedPointer, declarations: memoryDeclarations + '\nstatic CB source = replacement;',
    consume: `CB *slot = INVOKE; ${memoryCall(operation, 'slot', 'sizeof(*slot)')} fallback.cb();`, expression: 'fallback.cb'
  }, ['alternate']])
];

for (const [name, route, targets] of writeRoutes) for (const scope of [scopes[0], scopes[2], scopes[3]]) {
  scenario('alias write', `${name} / ${scope.name}`, uri => {
    const [file] = parser.derive([parser.analyze(uri, forwardSource(route, scope.depth, scope.first))]);
    const sites = checkCall(file, route.expression, targets);
    assert.equal(file.issues.some(issue => issue.includes(aliasLimit)), scope.capped);
    if (scope.capped) assert.ok(sites.some(ref => ref.callKind === 'indirect' && ref.inference?.incomplete));
  });
}

const memoryBase = `typedef void (*CB)(void); static void first(void) {} static void second(void) {} static void third(void) {}
static CB a = first, b = second, source = third;` + memoryDeclarations;

for (const operation of memoryOperations) for (const wrapper of [false, true])
  for (const pattern of ['single destination', 'two destinations', 'zero bytes', 'definite then possible in branch']) {
    scenario('memory write', `${operation} / ${wrapper ? 'helper' : 'direct'} / ${pattern}`, uri => {
      const bytes = pattern === 'zero bytes' ? '0' : 'sizeof(a)';
      const invoke = (pointer: string) => wrapper ? `update(${pointer});` : memoryCall(operation, pointer, bytes);
      let writes = invoke('destination');
      if (pattern === 'single destination') writes = invoke('&a');
      if (pattern === 'definite then possible in branch') writes = `${invoke('&a')} if (choice) { ${invoke('destination')} }`;
      const helper = wrapper ? `static void update(CB *p) { ${memoryCall(operation, 'p', bytes)} }` : '';
      const source = `${memoryBase} ${helper} void run(int choice) { CB *destination = choice ? &a : &b; ${writes} a(); b(); }`;
      const [file] = parser.derive([parser.analyze(uri, source)]);
      const aRetained = pattern === 'two destinations' || pattern === 'zero bytes';
      checkCall(file, 'a', aRetained ? ['first'] : [], pattern !== 'zero bytes');
      checkCall(file, 'b', ['second'], pattern === 'two destinations' || pattern === 'definite then possible in branch');
    });
  }

const orderedWrites = [
  { name: 'definite then possible', body: 'memset(&a,0,sizeof(a)); memset(p,0,sizeof(*p)); a(); b();', a: [], bPartial: true },
  { name: 'definite then new value then possible', body: 'memset(&a,0,sizeof(a)); a=third; memset(p,0,sizeof(*p)); a(); b();', a: ['third'], bPartial: true },
  { name: 'possible then definite', body: 'memset(p,0,sizeof(*p)); memset(&a,0,sizeof(a)); a(); b();', a: [], bPartial: true },
  { name: 'definite then possible in branch', body: 'memset(&a,0,sizeof(a)); if(choice) { memset(p,0,sizeof(*p)); } a(); b();', a: [], bPartial: true },
  { name: 'definite write precedes branch-local update', body: 'memset(&a,0,sizeof(a)); if(choice) { a=third; } a(); b();', a: ['third'], bPartial: false },
  { name: 'two sequential helper substitutions', helper: 'static void update(CB *q) { memset(q,0,sizeof(*q)); }',
    body: 'update(p); update(&a); a(); b();', a: [], bPartial: true }
];

for (const row of orderedWrites) scenario('write order', row.name, uri => {
  const source = `${memoryBase} ${row.helper ?? ''} void run(int choice) { CB *p = choice ? &a : &b; ${row.body} }`;
  const [file] = parser.derive([parser.analyze(uri, source)]);
  checkCall(file, 'a', row.a, true);
  checkCall(file, 'b', ['second'], row.bPartial);
});
for (const ambiguous of [false, true]) scenario('write order', `global reads inside helper / ${ambiguous ? 'two' : 'one'} caller destinations`, uri => {
  const selected = ambiguous ? 'choice ? &a : &b' : '&a';
  const source = `${memoryBase} static void update(CB *p) { memset(p,0,sizeof(*p)); a(); b(); }
    void run(int choice) { update(${selected}); }`;
  const [file] = parser.derive([parser.analyze(uri, source)]);
  checkCall(file, 'a', ambiguous ? ['first'] : [], true);
  checkCall(file, 'b', ['second'], ambiguous);
});

for (const { depth, cycle } of [{ depth: 12, cycle: false }, { depth: 24, cycle: false }, { depth: 18, cycle: true }, { depth: 20, cycle: true }]) {
  scenario('scope and cycles', `${cycle ? 'cycle' : 'shared acyclic paths'} / depth ${depth}`, uri => {
    const decl = (n: number) => `static void f${n}(struct Ops *a, struct Ops *b)`;
    const source = [
      'typedef void (*CB)(void); struct Ops { CB cb; }; static void target(void) {} static struct Ops table = { target };',
      ...Array.from({ length: depth + 1 }, (_, n) => decl(n) + ';'),
      'void start(void) { f0(&table, &table); }',
      ...Array.from({ length: depth }, (_, n) => `${decl(n)} { f${n + 1}(a,b); f${n + 1}(b,a); }`),
      `${decl(depth)} { ${cycle ? 'f0(a,b);' : ''} a->cb(); }`
    ].join('\n');
    const [file, independent] = parser.derive([parser.analyze(uri, source), parser.analyze(uri + '-solo.c', independentSource)]);
    checkCall(file, 'a->cb', ['target'], cycle);
    assert.equal(file.issues.some(issue => issue.includes(aliasLimit)), cycle);
    checkCall(independent, 'independent', ['solo_target'], false);
  });
}

const scopedRoutes = [
  { name: 'read-only limit', route: memberRead, limitGlobal: false },
  { name: 'overlapping project propagation limit', route: { declarations: 'static CB saved;', body: 'saved=x->cb; saved();', expression: 'saved' }, limitGlobal: true },
  { name: 'definite local replacement after read', route: { body: 'CB cb=x->cb; cb(); CB local=alternate; local=replacement; local();', expression: 'cb' }, limitGlobal: false }
];

for (const row of scopedRoutes) for (const reverse of [false, true]) {
  scenario('scope and cycles', `${row.name} / independent file ${reverse ? 'first' : 'last'}`, uri => {
    const input = parser.analyze(uri, forwardSource(row.route, 257));
    const independent = parser.analyze(uri + '-solo.c', independentSource);
    const files = parser.derive(reverse ? [independent, input] : [input, independent]);
    const result = files.find(file => file.uri === uri)!;
    checkCall(result, row.route.expression, ['alternate'], true);
    if (row.name.startsWith('definite')) checkCall(result, 'local', ['replacement'], false);
    const separate = files.find(file => file.uri === independent.uri)!;
    const sites = checkCall(separate, 'independent', ['solo_target'], row.limitGlobal);
    assert.ok(sites.every(ref => !ref.inference?.reasons.some(reason => reason.includes(aliasLimit))));
    if (row.limitGlobal) assert.ok(sites.some(ref => ref.inference?.reasons.some(reason => reason.includes('propagation limit'))));
  });
}

function cancelMidway(raw: FileAnalysis) {
  let active = false, checks = 0, cancelled = false;
  const [file] = parser.derive([raw], undefined, undefined, true, {
    onProgress: progress => { active = progress.stage === 'propagation' && progress.symbol === 'forward_257'; },
    shouldCancel: () => cancelled ||= active && ++checks === 30
  });
  assert.equal(checks, 30);
  assert.ok(file.issues.some(issue => /cancelled/i.test(issue)));
}

scenario('recovery and cache', 'cancel during alias traversal', uri => {
  cancelMidway(parser.analyze(uri, forwardSource(memberRead, 257)));
});
scenario('recovery and cache', 'retry unchanged input after cancellation', uri => {
  const raw = parser.analyze(uri, forwardSource(memberRead, 257));
  cancelMidway(raw);
  const [file] = parser.derive([raw]);
  checkCall(file, 'x->cb', ['alternate'], true);
  assert.ok(!file.issues.some(issue => /cancelled/i.test(issue)));
});
scenario('recovery and cache', 'same URI changes from capped to exact', uri => {
  const [first] = parser.derive([parser.analyze(uri, forwardSource(memberRead, 257))]);
  checkCall(first, 'x->cb', ['alternate'], true);
  const [second] = parser.derive([parser.analyze(uri, forwardSource(memberRead, 255))]);
  checkCall(second, 'x->cb', ['alternate', 'primary_cb'], false);
  assert.ok(!second.issues.some(issue => issue.includes(aliasLimit)));
});
scenario('recovery and cache', 'same URI changes from exact back to capped', uri => {
  const capped = parser.analyze(uri, forwardSource(memberRead, 257));
  const exact = parser.analyze(uri, forwardSource(memberRead, 255));
  parser.derive([capped]);
  checkCall(parser.derive([exact])[0], 'x->cb', ['alternate', 'primary_cb'], false);
  checkCall(parser.derive([capped])[0], 'x->cb', ['alternate'], true);
});

for (const mode of ['reject v22', 'round-trip v33', 'source text changed', 'indexed dependency removed']) {
  scenario('recovery and cache', mode, async uri => {
    const directory = await mkdtemp(path.join(tmpdir(), 'dynsight-alias-matrix-'));
    try {
      const raw = parser.analyze(uri, forwardSource(memberRead, mode === 'indexed dependency removed' ? 255 : 257));
      const dependency = parser.analyze(uri + '-solo.c', independentSource);
      const inputs = mode === 'indexed dependency removed' ? [raw, dependency] : [raw];
      const files = parser.derive(inputs);
      const cache = await AnalysisCache.open(directory, 'alias-matrix', mode === 'reject v22' ? 22 : undefined);
      assert.equal((await cache.save(inputs.map((file, i) => ({ raw: file, derived: files[i], skip: true, expandMacros: true })))).saved, true);
      const current = await AnalysisCache.open(directory, 'alias-matrix');
      if (mode === 'reject v22') {
        assert.equal(current.reason, 'analysis-version');
        assert.equal(current.savedVersion, 22);
        assert.equal(await current.restore(uri, raw.text, true, true), undefined);
      } else if (mode === 'source text changed') {
        assert.equal(await current.restore(uri, raw.text + '\n', true, true), undefined);
      } else if (mode === 'indexed dependency removed') {
        assert.equal(current.matches([uri, dependency.uri]), true);
        assert.equal(current.matches([uri]), false);
      } else {
        const restored = await current.restore(uri, raw.text, true, true);
        assert.ok(restored);
        assert.equal(current.savedVersion, 33);
        checkCall(restored.derived, 'x->cb', ['alternate'], true);
        assert.ok(restored.raw.programs?.length);
        assert.ok(restored.derived.issues.some(issue => issue.includes(aliasLimit)));
        assert.equal(current.matches([uri]), true, 'unchanged inputs reuse the limited result after restart');
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
}

assert.equal(count, 100);
