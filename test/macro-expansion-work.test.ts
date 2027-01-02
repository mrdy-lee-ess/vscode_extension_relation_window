import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAnalyzer } from '../src/analyzer';

test('expanding calls in many functions visits each source call a bounded number of times', async () => {
  const parser = await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm', 'node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const functions = Array.from({ length: 48 }, (_, i) => 'void f' + i + '(void){INVOKE(handler' + i + '); direct' + i + '();}');
  const raw = parser.analyze('file:///calls.c', ['#define INVOKE(target) target()', ...functions].join('\n'));
  let ownerReads = 0;
  raw.references = raw.references.map(ref => {
    if (ref.kind !== 'call') return ref;
    const functionId = ref.functionId;
    return { ...ref, get functionId() { ownerReads++; return functionId; } };
  });
  const expanded = parser.expand([raw])[0];
  const calls = expanded.references.filter(ref => ref.kind === 'call');
  assert.equal(calls.length, 96);
  assert.deepEqual(calls.map(ref => ref.name), functions.flatMap((_, i) => ['handler' + i, 'direct' + i]));
  assert.deepEqual(calls.map(ref => ref.functionId), raw.functions!.flatMap(fn => [fn.id, fn.id]));
  assert.ok(ownerReads <= 8 * calls.length, 're-read source call owners ' + ownerReads + ' times');
});

test('header lookup skips names outside its index and keeps local writes and unknown headers', async () => {
  const { environment } = await import('../src/project-analysis');
  const loc = { uri: 'file:///regs.h', start: 0, end: 1, line: 0, column: 0, endLine: 0, endColumn: 1 };
  const define = (name: string) => ({ kind: 'define' as const, location: loc, conditions: [],
    macro: { name, location: loc, conditions: [], body: '1' } });
  let reads = 0;
  const indexed = { offset: 0, value: define('REGISTER'), lookup: (name: string) => {
    reads++;
    return name === 'REGISTER' ? [define(name)] : [];
  } };
  const local = { offset: 1, value: define('LOCAL') };
  const names = new Set(['REGISTER']);
  const lookup = environment([indexed, local], new Set(), false, names);
  for (let i = 0; i < 256; i++) assert.deepEqual(lookup('other' + i, 2), []);
  assert.equal(lookup('LOCAL', 3)[0].macro?.name, 'LOCAL');
  assert.equal(lookup('REGISTER', 3)[0].macro?.name, 'REGISTER');
  assert.ok(reads <= 2, 'unnecessary indexed header lookups: ' + reads);
  const unknown = { offset: 1, value: { kind: 'include' as const, location: loc, conditions: [], path: 'missing.h', system: false } };
  assert.equal(environment([indexed, unknown], new Set(), false, names)('unlisted', 2).length, 1);
});

test('indexed lookup bounds replay per name and discards an incomplete prefix', async () => {
  const { environment } = await import('../src/project-analysis');
  const { locationIn } = await import('../src/c-tokens');
  const location = locationIn('x', 'file:///defs.h')(0, 1);
  const directive = { kind: 'define' as const, location, conditions: [],
    macro: { name: 'ID', location, conditions: [], body: 'first' } };
  const writes = Array(10_000).fill(directive);
  let reads = 0;
  const events = Array.from({length: 8}, (_, offset) => ({
    offset, value: directive, lookup: () => { reads++; return writes; }
  }));
  const issues = new Set<string>();
  assert.equal(environment(events.slice(0, 4), issues)('ID', 8)[0].macro?.body, 'first');
  assert.equal(issues.size, 0);
  reads = 0;
  const lookup = environment(events, issues);
  assert.deepEqual(lookup('ID', 8), []);
  assert.deepEqual(lookup('ID', 8), []);
  assert.deepEqual([...issues], ['Macro definition candidate limit reached (40,000 events per name)']);
  assert.equal(reads, 5);
});

test('basic navigation bounds the combined writes of the final candidate include', async () => {
  const { bindMacroReferences } = await import('../src/project-analysis');
  const parser = await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm', 'node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const raw = parser.analyze('file:///demo/main.c', '#include <board.h>\nvoid run(void){ PICK(); }');
  const header = (name: string, count: number) => {
    const file = parser.analyze('file:///demo/' + name + '/board.h', '#define PICK() ' + name + '()\n');
    file.preprocessor = Array(count).fill(file.preprocessor![0]);
    return file;
  };
  const bind = (count: number) => bindMacroReferences([raw, header('first', 20_000), header('second', count)], parser.analyze)[0];
  const limit = 'Macro definition lookup/event limit reached';
  assert.ok(!bind(20_000).issues.includes(limit));
  const over = bind(20_001);
  assert.ok(over.issues.includes(limit));
  const ref = over.references.find(ref => ref.name === 'PICK')!;
  assert.equal(ref.macroUncertain, true);
  assert.equal(ref.macroIds?.length, 2);
});

test('repeated candidate headers cannot hide excess writes to a token-pasted name', async () => {
  const parser = await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm', 'node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const header = (name: string) => parser.analyze('file:///demo/' + name + '/board.h',
    ('#undef PICK\n#define PICK() ' + name + '()\n').repeat(16));
  const raw = parser.analyze('file:///demo/main.c', '#include <board.h>\n'.repeat(626) +
    '#define MAKE(a,b) a##b\nvoid run(void){ MAKE(PI,CK)(); }');
  const [result] = parser.expand([raw, header('first'), header('second')]);
  assert.ok(result.issues.includes('Macro definition candidate limit reached (40,000 events per name)'));
  assert.ok(result.references.some(ref => ref.kind === 'call' && ref.inference?.incomplete));
  assert.ok(!result.references.some(ref => ref.callKind === 'expanded'));
});

test('duplicate macro choices compare shared token origins once and retain distinct origins', async () => {
  const { MacroExpander } = await import('../src/macro-expansion');
  const { tokenizeC, locationIn } = await import('../src/c-tokens');
  const source = 'ALIAS';
  let originReads = 0;
  const location = { ...locationIn(source, 'file:///defs.h')(0, 5), get uri() { originReads++; return 'file:///defs.h'; } };
  const other = { ...location, uri: 'file:///other.h' };
  const macro = { name: 'ALIAS', body: 'handler', conditions: [], location };
  const choices = Array.from({ length: 50 }, () => ({ macro, branches: [] }));
  choices.push({ macro: { ...macro, location: other }, branches: [] });
  const result = new MacroExpander(name => name === 'ALIAS' ? choices : []).expand(tokenizeC(source, locationIn(source, 'file:///c.c')));
  assert.deepEqual(result.map(r => r.tokens[0].chain![0].location.uri).sort(), ['file:///defs.h', 'file:///other.h']);
  assert.ok(originReads < 50, 're-read shared origins ' + originReads + ' times');
});

test('expanded local declarations keep nested loop and block scopes without walking back up the tree', async t => {
  const { Node } = await import('web-tree-sitter');
  const parser = await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm', 'node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const parent = Object.getOwnPropertyDescriptor(Node.prototype, 'parent')!;
  let declarationReads = 0;
  Object.defineProperty(Node.prototype, 'parent', { ...parent, get(this: InstanceType<typeof Node>) {
    if (this.type === 'declaration') declarationReads++;
    return parent.get!.call(this);
  } });
  t.after(() => Object.defineProperty(Node.prototype, 'parent', parent));
  const source = '#ifdef BOARD\nint first=1; int second=2;\n#endif\nvoid run(int outer, void (*cb)(int prototype)){ for(int i=0;i<1;i++){ int inner; } }';
  const parsed = parser.calls('file:///scope.c', source);
  assert.equal(parsed.initializers.length, 2);
  const [program] = parsed.programs;
  assert.deepEqual(program.locals.map(v => v.name), ['outer', 'cb', 'i', 'inner']);
  const local = (name: string) => program.locals.find(v => v.name === name)!.scope;
  assert.deepEqual(local('i'), { start: source.indexOf('for'), end: source.indexOf(' }') + 2 });
  assert.deepEqual(local('inner'), { start: source.indexOf('{ int'), end: source.indexOf(' }') + 2 });
  assert.ok(declarationReads <= 1, 'walked up from declarations ' + declarationReads + ' times');
});

test('literal calls without function arguments do not decode their reference page', async () => {
  const { FunctionArguments } = await import('../src/function-arguments');
  const { RelationIndex } = await import('../src/relations');
  const parser = await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm', 'node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const noArgs = parser.analyze('file:///ordinary.c', 'extern void send(int); void run(void){send(3);}');
  const hasArgs = parser.analyze('file:///callbacks.c', 'void handler(void){} void register_cb(void (*cb)(void)); void init(void){register_cb(handler);}');
  const index = new RelationIndex('bindings');
  index.update(noArgs); index.update(hasArgs);
  const refs = noArgs.references;
  let reads = 0;
  Object.defineProperty(noArgs, 'references', { get() { reads++; return refs; } });
  const args = new FunctionArguments([noArgs, hasArgs], index);
  assert.deepEqual(args.forFile(noArgs.uri), []);
  assert.deepEqual(args.forFile(hasArgs.uri).map(r => r.name), ['handler']);
  assert.equal(reads, 0);
});

test('registration analysis reads source conditions and callsites only for candidate registrations', async () => {
  const { suggestExplicitCallbacks } = await import('../src/explicit-callbacks');
  const parser = await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm', 'node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const ordinary = parser.analyze('file:///ordinary.c', 'extern void send(int); void run(void){send(3);}');
  const callbacks = parser.analyze('file:///callbacks.c', 'void handler(void){}\n#ifdef BOARD\nvoid (*registered)(void)=handler;\n#endif');
  let reads = 0;
  const refs = ordinary.references;
  Object.defineProperty(ordinary, 'references', { enumerable: true, get() { reads++; return refs; } });
  const results = suggestExplicitCallbacks([ordinary, callbacks], [ordinary, callbacks]);
  const registration = results[1].callbackRegistrations!.find(r => r.name === 'handler')!;
  assert.deepEqual(registration.conditions, ['#ifdef BOARD']);
  assert.ok(reads <= 1, 'decoded an unrelated reference page ' + reads + ' times');
});

test('top-level flow collection avoids a second traversal of expanded aggregate initializers', async t => {
  const { Node, Parser, Language } = await import('web-tree-sitter');
  const { flowFacts } = await import('../src/flow-parser');
  const { locationIn } = await import('../src/c-tokens');
  await Parser.init({ locateFile: () => 'node_modules/web-tree-sitter/web-tree-sitter.wasm' });
  const parser = new Parser();
  t.after(() => parser.delete());
  parser.setLanguage(await Language.load('node_modules/tree-sitter-c/tree-sitter-c.wasm'));
  const text = '#ifdef X\nint values[]={0,1,2,3};\n#else\nvoid run(int n){ int local=4; }\n#endif';
  const tree = parser.parse(text)!;
  t.after(() => tree.delete());
  const children = Object.getOwnPropertyDescriptor(Node.prototype, 'namedChildren')!;
  let numberReads = 0;
  Object.defineProperty(Node.prototype, 'namedChildren', { ...children, get(this: InstanceType<typeof Node>) {
    if (this.type === 'number_literal' && this.startIndex < text.indexOf('#else')) numberReads++;
    return children.get!.call(this);
  } });
  t.after(() => Object.defineProperty(Node.prototype, 'namedChildren', children));
  const uri = 'file:///values.c', locate = locationIn(text, uri);
  const facts = flowFacts(tree.rootNode, uri, node => locate(node.startIndex, node.endIndex));
  assert.deepEqual(facts.initializers.map(i => i.location.start), [text.indexOf('{')]);
  assert.equal(facts.programs.length, 1);
  assert.deepEqual(facts.programs[0].locals.map(local => local.name), ['n','local']);
  assert.equal(numberReads, 0);
});

test('recording literal function arguments keeps the source reference page when no call changed', async () => {
  const { inferPointerCalls } = await import('../src/pointer-targets');
  const { AnalysisWorkBudget } = await import('../src/analysis-budget');
  const parser = await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm', 'node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const args = parser.analyze('file:///args.c', 'void pass(void(*cb)(void)); void fn(void){} void setup(void){pass(fn);}');
  const indirect = parser.analyze('file:///other.c', 'void other(void){} void (*selected)(void)=other; void call(void){selected();}');
  const results = inferPointerCalls([args, indirect], undefined, {}, true,
    { workBudget: new AnalysisWorkBudget({ functionWork: 1, projectWork: 1 }, true) });
  assert.deepEqual(results[0].functionArguments!.map(ref => ref.name), ['fn']);
  assert.equal(results[0].references, args.references);
  assert.ok(results[1].references.some(ref => ref.name === 'other' && ref.callKind === 'inferred'));
});

test('old-style declarations outside a nested function body inherit the outer compound scope', async () => {
  const parser = await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm', 'node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const source = 'int init=({ int fn(x) int x; {return x;} 0; });';
  const parsed = parser.calls('file:///nested.c', source);
  const [local] = parsed.programs[0].locals;
  assert.equal(local.name, 'x');
  assert.deepEqual(local.scope, { start: source.indexOf('{'), end: source.lastIndexOf('}') + 1 });
});

test('expanded call collection visits selected VLA and generic expressions without walking literal tables', async t => {
  const { Node } = await import('web-tree-sitter');
  const parser = await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm', 'node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const text = 'int data[]={0,1,2}; int run(int a[bound()]){sizeof(dead()); return wrap(_Generic(1,int:live(),default:other()));}';
  const children = Object.getOwnPropertyDescriptor(Node.prototype, 'namedChildren')!;
  let reads = 0;
  Object.defineProperty(Node.prototype, 'namedChildren', { ...children, get(this: InstanceType<typeof Node>) {
    if (this.type === 'number_literal' && this.startIndex < text.indexOf(';')) reads++;
    return children.get!.call(this);
  } });
  t.after(() => Object.defineProperty(Node.prototype, 'namedChildren', children));
  assert.deepEqual(parser.calls('file:///calls.c', text).references.map(ref => ref.name), ['bound', 'wrap', 'live']);
  assert.equal(reads, 0);
});

test('large replacement previews keep the same 4000 characters without joining the full expansion for each chain', async t => {
  const parser = await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm', 'node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const calls = ['alpha()', 'beta()', ...Array.from({length: 700}, () => 'first()')];
  const text = '#define A alpha()\n#define B beta()\n#define MANY A; B; ' + calls.slice(2).join('; ') + '\nvoid run(void){ MANY; }';
  const input = parser.analyze('file:///preview.c', text);
  const join = Array.prototype.join;
  let joins = 0;
  Array.prototype.join = function(separator) {
    if (separator === ' ' && this.length > 700 && this[0] === 'alpha') joins++;
    return join.call(this, separator);
  };
  t.after(() => { Array.prototype.join = join; });
  const out = parser.expand([input])[0];
  const expanded = out.references.filter(ref => ref.expansion && ['alpha','beta'].includes(ref.name));
  const preview = calls.map(name => name.slice(0,-2) + ' ( )').join(' ; ').slice(0,4000);
  assert.deepEqual(expanded.map(ref => ref.expansion!.text), [preview, preview]);
  assert.equal(joins, 0);
});

test('a single deterministic replacement does not copy the entire suffix at every use', async t => {
  const { MacroExpander } = await import('../src/macro-expansion');
  const { tokenizeC, locationIn } = await import('../src/c-tokens');
  const source = '{' + 'ALIAS;'.repeat(600) + '}', locate = locationIn(source, 'file:///single.c');
  const tokens = tokenizeC(source, locate), location = locate(1, 6);
  const choice = [{ macro: {name: 'ALIAS', body: 'handler', conditions: [], location}, branches: [] }];
  const slice = Array.prototype.slice;
  let copies = 0;
  Array.prototype.slice = function(start, end) {
    if (this.length > 1000 && this[0]?.text === '{') copies++;
    return slice.call(this, start, end);
  };
  t.after(() => { Array.prototype.slice = slice; });
  const [variant] = new MacroExpander(name => name === 'ALIAS' ? choice : []).expand(tokens);
  assert.equal(variant.tokens.filter(t => t.text === 'handler').length, 600);
  assert.equal(tokens.filter(t => t.text === 'ALIAS').length, 600);
  assert.equal(copies, 0);
});

test('source analysis reads a syntax node type once per pass', async t => {
  const { Node } = await import('web-tree-sitter');
  const parser = await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm', 'node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const text = 'int run(void){return 1234;}', number = text.indexOf('1234');
  const type = Object.getOwnPropertyDescriptor(Node.prototype, 'type')!;
  let reads = 0;
  Object.defineProperty(Node.prototype, 'type', { ...type, get(this: InstanceType<typeof Node>) {
    if (this.startIndex === number) reads++;
    return type.get!.call(this);
  } });
  t.after(() => Object.defineProperty(Node.prototype, 'type', type));
  assert.equal(parser.analyze('file:///scalar.c', text).programs?.length, 1);
  assert.ok(reads < 20, 'type reads for one numeric literal: ' + reads);
});

test('registration deduplication skips pages without resolved calls and preserves existing targets', async t => {
  const { WorkerReferences } = await import('../src/worker-references');
  const { suggestExplicitCallbacks } = await import('../src/explicit-callbacks');
  const fs = await import('node:fs'), path = await import('node:path'), os = await import('node:os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dynsight-call-pages-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const parser = await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm', 'node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const ordinary = new WorkerReferences(dir).retain(parser.analyze('file:///ordinary.c', 'int data;' + 'extern int unused;'.repeat(256)));
  const callbacks = parser.analyze('file:///cb.c', 'void target(void){} void (*pointer)(void)=target; void run(void){ pointer(); }');
  const targetId = callbacks.symbols.find(s => s.name === 'target')!.id;
  const call = callbacks.references.find(r => r.kind === 'call')!;
  const derived = { ...callbacks, references: [...callbacks.references, { ...call, targetId }] };
  let reads = 0;
  const getter = Object.getOwnPropertyDescriptor(ordinary, 'references')!.get!;
  Object.defineProperty(ordinary, 'references', { get() { reads++; return getter(); } });
  const result = suggestExplicitCallbacks([ordinary, callbacks], [ordinary, derived]);
  assert.equal(result[1].references.filter(ref => ref.kind === 'call' && ref.targetId === targetId).length, 1);
  assert.equal(reads, 0);
});

test('indexed macro lookup visits only the header ranges that actually write the requested name', async () => {
  const { environment } = await import('../src/project-analysis');
  const parser = await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm', 'node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const header = parser.analyze('file:///ranges.h', '#define REG 42');
  const directive = header.preprocessor![0];
  let reads = 0;
  const events = Array.from({length: 256}, (_, start) => ({
    offset: start, value: directive, block: { file: header, start, end: start + 1 },
    lookup: () => { reads++; return start === 70 ? [directive] : []; }
  }));
  const writes = new Map([['REG',[{ file: header, position: 70, directive }]]]);
  const lookup = environment(events, new Set(), false, writes);
  assert.deepEqual(lookup('REG', 60), []);
  assert.equal(lookup('REG', 250)[0].macro?.body, '42');
  assert.equal(reads, 1);
});

test('forwarding lookahead bounds nested argument spans even when the outer wrapper discards its input', async () => {
  const { MacroExpander } = await import('../src/macro-expansion');
  const { tokenizeC, locationIn } = await import('../src/c-tokens');
  const text = 'OUT(9)', loc = locationIn(text, 'file:///nested.c');
  const wrap = { name: 'WRAP', parameters: ['value'], body: '1', location: loc(0, 1), conditions: [] };
  const outer = { ...wrap, name: 'OUT', body: 'WRAP('.repeat(1600) + 'value' + ')'.repeat(1600) };
  let reads = 0;
  const expander = new MacroExpander(name => {
    if (name === 'WRAP') reads++;
    return name === 'WRAP' || name === 'OUT' ? [{ macro: name === 'WRAP' ? wrap : outer, branches: [] }] : [];
  }, undefined, undefined, undefined, 'test', 32, true);
  const [variant] = expander.expand(tokenizeC(text, loc));
  assert.deepEqual([...expander.issues], []);
  assert.deepEqual(variant.tokens.map(token => token.text), ['1']);
  assert.ok(reads < 32, 'inspected ' + reads + ' nested argument lists');
});

test('guarded table lookup after a missing include evaluates only requested conditions and preserves the skipped path', async () => {
  const parser = await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm', 'node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const filler = Array.from({length: 128}, (_, i) => `#if FLAG_${i}\n#define D_${i} 1\n#endif\n`).join('');
  const header = parser.analyze('file:///options.h', '#ifndef OPTIONS_H\n#define OPTIONS_H\n#include <external.h>\n' +
    filler + '#undef PICK\n#define PICK() selected()\n#endif\n');
  let reads = 0;
  for (const event of header.preprocessor!) if (event.kind === 'define' && event.macro.name.startsWith('D_')) {
    const branches = event.branches;
    Object.defineProperty(event, 'branches', {get() { reads++; return branches; }});
  }
  const main = parser.analyze('file:///app.c', '#define PICK() fallback()\n#if SET\n#define OPTIONS_H\n#endif\n' +
    '#include "options.h"\nvoid run(void){PICK();}');
  const [expanded] = parser.expand([main, header]);
  assert.deepEqual(expanded.references.filter(r => r.callKind === 'expanded').map(r => r.name).sort(), ['fallback', 'selected']);
  assert.equal(reads, 0);
});

test('repeated header ranges reach the replay limit without comparing every write to every inclusion', async () => {
  const { environment } = await import('../src/project-analysis');
  const parser = await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm', 'node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const file = parser.analyze('file:///table.h', '#undef PICK\n'.repeat(1024));
  const directives = file.preprocessor!;
  let reads = 0;
  const writes = directives.map((directive, position) => ({ file, directive, get position() { reads++; return position; } }));
  const events = Array.from({length: 256}, (_, offset) => ({
    offset, value: directives[0], block: {file, start: 0, end: directives.length}, lookup: () => directives
  }));
  const issues = new Set<string>();
  const lookup = environment(events, issues, false, new Map([['PICK', writes]]));
  assert.deepEqual(lookup('PICK', events.length), []);
  assert.ok([...issues].some(issue => issue.includes('candidate limit')));
  assert.ok(reads < 16 * (events.length + writes.length), 'read ' + reads + ' write positions');
});

test('argument scanning keeps used formals while leaving unrelated function bodies paged out', async t => {
  const { WorkerReferences } = await import('../src/worker-references');
  const { FunctionArguments } = await import('../src/function-arguments');
  const { RelationIndex } = await import('../src/relations');
  const fs = await import('node:fs'), path = await import('node:path'), os = await import('node:os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dynsight-argument-scan-'));
  t.after(() => fs.rmSync(dir, {recursive:true, force:true}));
  const parser = await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm', 'node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const source = 'void use(int,void*); int global; void ordinary(int x){' + 'use(x,global);'.repeat(150) + '}' +
    'void target(void){} void setup(void){use(0,(void*)&target);}';
  const file = new WorkerReferences(dir).retain(parser.analyze('file:///arguments.c', source));
  const ordinary = file.programs![0], read = Object.getOwnPropertyDescriptor(ordinary, 'body')!.get!;
  let reads = 0;
  Object.defineProperty(ordinary,'body',{ get() { reads++; return read(); } });
  const index = new RelationIndex('bindings'); index.update(file);
  const args = new FunctionArguments([file], index, true);
  assert.deepEqual(args.parametersRead(ordinary), [0]);
  assert.deepEqual(args.forFile(file.uri).map(ref => ref.name), ['target']);
  assert.equal(reads, 0);
});

test('repeated macro body tokenization shares spelling while each invocation keeps its own range', async t => {
  const { MacroExpander } = await import('../src/macro-expansion');
  const { tokenizeC, locationIn } = await import('../src/c-tokens');
  const text = 'ALIAS '.repeat(128), locate = locationIn(text, 'file:///calls.c'), input = tokenizeC(text, locate);
  const macro = { name: 'ALIAS', body: 'unique_target', location: locate(0,0), conditions: [] };
  const matchAll = String.prototype.matchAll;
  let scans = 0;
  String.prototype.matchAll = function(regexp: RegExp) {
    if (String(this) === macro.body) scans++;
    return matchAll.call(this, regexp);
  };
  t.after(() => { String.prototype.matchAll = matchAll; });
  const expander = new MacroExpander(name => name === 'ALIAS' ? [{ macro, branches: [] }] : []);
  const [expanded] = expander.expand(input);
  assert.deepEqual(expanded.tokens.map(token => [token.text, token.location.start]),
    input.map(token => ['unique_target', token.location.start]));
  assert.equal(scans, 1);
});

test('pointer and status passes skip spilled declaration-only pages', async t => {
  const { WorkerReferences } = await import('../src/worker-references');
  const fs = await import('node:fs'), path = await import('node:path'), os = await import('node:os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dynsight-declaration-pages-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const parser = await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm', 'node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const header = new WorkerReferences(dir).retain(parser.analyze('file:///defs.h', 'extern int declared;'.repeat(256)));
  header.projectScoped = true;
  const caller = parser.analyze('file:///calls.c', 'void target(void){} void (*fp)(void)=target; void run(void){fp();}');
  const getter = Object.getOwnPropertyDescriptor(header, 'references')!.get!;
  let reads = 0;
  Object.defineProperty(header, 'references', { get() { reads++; return getter(); } });
  const result = parser.derive([header, caller], undefined, undefined, true, {}, [header, caller]);
  assert.ok(result[1].references.some(r => r.callKind === 'inferred' && r.name === 'target'));
  assert.equal(reads, 0);
});

test('an unrelated translation unit cannot change the expansion origin of a joined header lookup', async () => {
  const parser = await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm', 'node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const definition = '#define WRAP() target()\n';
  const padding = Array.from({ length: 1024 }, (_, i) => '#define PAD' + i + ' ' + i).join('\n');
  const a = parser.analyze('file:///a/defs.h', definition);
  const b = parser.analyze('file:///b/defs.h', definition + padding);
  const primer = parser.analyze('file:///b/primer.c', '#include "defs.h"\nvoid prime(void){WRAP();}');
  const caller = parser.analyze('file:///caller.c', '#include <defs.h>\nvoid target(void){} void run(void){WRAP();}');
  const origin = (files: typeof caller[]) => parser.expand(files).find(file => file.uri === caller.uri)!
    .references.find(ref => ref.name === 'target' && ref.expansion)?.expansion?.chain[0].location.uri;

  const expected = origin([a, b, caller, primer]);
  assert.ok(expected === a.uri || expected === b.uri);
  assert.equal(origin([a, b, primer, caller]), expected);
});

test('factored macro alternatives preserve calls in braced values and statements', async () => {
  const parser = await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm', 'node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const padding = Array.from({ length: 33 }, (_, i) => '#define PAD' + i + ' ' + i).join('\n');
  for (const [replacement, use] of [
    ['{ next(), 2 }', 'int a[2] = VALUE();'],
    ['{ next(), 2 };', 'int a[2] = VALUE();'],
    ['{ .x = next() }', 'struct S a[] = { VALUE(), VALUE() };'],
    ['(struct S){ .x = next() }', 'struct S a = VALUE();'],
    ['&(struct S){ .x = next() }', 'struct S *p = VALUE();'],
    ['next(&(struct S){ .x = 1 })', 'int n = VALUE();'],
    ['flag ? (struct S){ .x = next() }.x : 0', 'int n = VALUE();'],
    ['({ int n = next(); n; })', 'int a = VALUE();'],
    ['do { next(); } while (0)', 'VALUE();'],
  ]) {
    const headers = ['a', 'b'].map(name => parser.analyze('file:///' + name + '/choice.h',
      '#define VALUE() ' + replacement.replace('next', 'next_' + name)));
    const caller = parser.analyze('file:///use.c', '#include <choice.h>\n' + padding +
      '\nstruct S { int x; }; void run(void){' + use + '}');
    const [file] = parser.expand([caller, ...headers]);
    const calls = file.references.filter(ref => ref.kind === 'call' && ref.name !== 'VALUE');
    assert.deepEqual([...new Set(calls.map(ref => ref.name))].sort(), ['next_a', 'next_b'], use);
  }
});

test('repeated statement and value macros keep the number of complete function variants bounded', async () => {
  const parser = await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm', 'node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const padding = Array.from({ length: 33 }, (_, i) => '#define PAD' + i + ' ' + i).join('\n');
  const parse = parser.calls;
  let variants = 0;
  parser.calls = (...args) => { variants++; return parse(...args); };
  for (const [a, b, statement, expected] of [
    ['do {} while (0)', 'do { next(); } while (0)', 'VALUE();', 1],
    ['do {} while (0)', 'next()', 'VALUE();', 1],
    ['({ next(); 1; })', '({ next(); 2; })', 'int aI = VALUE();', 1],
    ['{ next(), 1 }', '{ next(), 2 }', 'int aI[2] = VALUE();', 2],
  ] as const) {
    const headers = [a, b].map((body, i) => parser.analyze('file:///' + i + '/choice.h', '#define VALUE() ' + body));
    const statements = Array.from({ length: 6 }, (_, i) => statement.replace('I', String(i))).join('\n');
    const caller = parser.analyze('file:///use.c', '#include <choice.h>\n' + padding + '\nvoid run(void){' + statements + '}');
    variants = 0;
    const [file] = parser.expand([caller, ...headers]);
    assert.equal(variants, expected, a + ' / ' + b);
    assert.ok(file.references.some(ref => ref.kind === 'call' && ref.name === 'next'));
    assert.ok(!file.issues.some(issue => issue.includes('alternative limit')));
  }
});

test('braced macro choices retain independent definitions and all equivalent header witnesses', async () => {
  const { MacroExpander } = await import('../src/macro-expansion');
  const { tokenizeC, locationIn } = await import('../src/c-tokens');
  const text = 'int a[] = VALUE(); int b[] = VALUE();';
  const location = locationIn(text, 'file:///choices.c');
  const second = text.lastIndexOf('VALUE');
  const branch = (key: string, value: boolean) => ({ key, value, condition: key });
  const choice = (name: string, branches: ReturnType<typeof branch>[]) => ({
    macro: { name: 'VALUE', parameters: [], body: '{ ' + name + '() }', conditions: [], location: location(0, 1) }, branches
  });
  const first = [choice('one', [branch('old', true)]), choice('two', [branch('old', false)])];
  const revised = [choice('one', [branch('new', true)]), choice('two', [branch('new', false)])];
  const expand = (before: typeof first, after: typeof first) => {
    const expander = new MacroExpander((name, at) => name === 'VALUE' ? at < second ? before : after : [],
      undefined, undefined, undefined, 'macros', 32, true);
    return expander.expand(tokenizeC(text, location)).map(v => v.tokens.map(t => t.text).filter(s => ['one', 'two', 'other'].includes(s)).join('/'));
  };
  assert.deepEqual(expand(first, revised).sort(), ['one/one', 'one/two', 'two/one', 'two/two']);
  const equivalent = [choice('one', [branch('x', true)]), choice('one', [branch('x', false), branch('y', true)]),
    choice('two', [branch('x', false), branch('y', false)])];
  const later = [choice('other', [branch('x', false), branch('y', true)]), choice('two', [branch('x', true)])];
  assert.ok(expand(equivalent, later).includes('one/other'), 'either header defining the same body can reach its subsequent branch');
});

test('a joined header range keeps ordered witnesses while processing each definition once', async () => {
  const { environment } = await import('../src/project-analysis');
  const { locationIn } = await import('../src/c-tokens');
  let reads = 0;
  const sources = Array.from({length: 256}, (_, i) => {
    const location = { ...locationIn('x', '')(0,1), get uri() { reads++; return 'file:///header' + i; } };
    const macro = {name:'ID', body:String(i), location, conditions:[]};
    return {kind:'define' as const, macro, location, conditions:[], branches:[{key:'header:'+i,value:true,condition:'guess '+i}]};
  });
  const later = { ...sources[0], macro: {...sources[0].macro, body:'later spelling'} };
  const lookup = environment([...sources, later].map((value, offset) => ({value, offset})), new Set());
  const before = lookup('ID', 0);
  assert.deepEqual(before.map(c=>c.macro?.body), ['0', undefined]);
  const all = lookup('ID', 300);
  assert.deepEqual(all.map(c => c.macro?.body), ['0', ...sources.slice(1).reverse().map(s=>s.macro.body), undefined]);
  assert.equal(all[2].branches[0].key, 'joined:ID:257:1');
  assert.deepEqual(lookup('ID', 0), before);
  assert.ok(reads < 600, 'repeated origin lookups ' + reads);
});

test('expanded function local discovery skips expression leaves and keeps declarations in statement expressions', async t => {
  const { Node } = await import('web-tree-sitter');
  const parser = await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm', 'node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const source = 'int f(int x){int y=({int z=x;z;}); return 123;}';
  const children = Object.getOwnPropertyDescriptor(Node.prototype, 'namedChildren')!;
  let visits = 0;
  Object.defineProperty(Node.prototype,'namedChildren',{...children,get(this: InstanceType<typeof Node>) {
    if (this.startIndex === source.indexOf('123')) visits++;
    return children.get!.call(this);
  }});
  t.after(() => Object.defineProperty(Node.prototype, 'namedChildren', children));
  const [program] = parser.calls('file:///statement_expression.c',source).programs;
  assert.deepEqual(program.locals.map(l => l.name),['x','y','z']);
  assert.deepEqual(program.locals[2].scope, {start:source.indexOf('{int z'),end:source.indexOf('})')+1});
  assert.equal(visits,0);
});

test('a statement macro forwarded through another choice retains calls in both nested branches', async () => {
  const parser = await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm', 'node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const a = parser.analyze('file:///a/defs.h', '#define OUTER() INNER()\n#define INNER() do { left(); } while (0)');
  const b = parser.analyze('file:///b/defs.h', '#define OUTER() 0\n#define INNER() do { right(); } while (0)');
  const padding = Array.from({length:33}, (_, i) => '#define P' + i + ' 0').join('\n');
  const caller = parser.analyze('file:///caller.c', '#include <defs.h>\n' + padding + '\nvoid run(int flag){ if (flag) OUTER(); else after(); }');
  const [file] = parser.expand([caller, a, b]);
  const calls = file.references.filter(ref => ref.kind === 'call');
  assert.deepEqual(calls.map(ref => ref.name).sort(), ['after', 'left', 'right']);
  assert.ok(calls.every(ref => !ref.expansion?.text.includes('? ( if')));
});

test('a macro between for-loop semicolons stays a value expression', async () => {
  const parser = await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm', 'node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const headers = ['left', 'right'].map(name => parser.analyze('file:///' + name + '/choice.h', '#define CHECK() ' + name + '()'));
  const padding = Array.from({length:33}, (_, i) => '#define P' + i + ' 0').join('\n');
  const caller = parser.analyze('file:///caller.c', '#include <choice.h>\n' + padding + '\nvoid run(void){ for (setup(); CHECK(); advance()) {} }');
  const [file] = parser.expand([caller, ...headers]);
  const names = file.references.filter(ref => ref.kind === 'call').map(ref => ref.name).sort();
  assert.deepEqual(names, ['advance', 'left', 'right', 'setup']);
});

test('macro expansion identifies the exhausted token budget independently of nesting', async () => {
  const { MacroExpander } = await import('../src/macro-expansion');
  const { tokenizeC, locationIn } = await import('../src/c-tokens');
  const token = tokenizeC('a',locationIn('a','file:///unit.c'))[0];
  const expander = new MacroExpander(() => []);
  expander.expand(Array(40_001).fill(token));
  assert.deepEqual([...expander.issues],['Macro expansion limit: 40,000 tokens']);
  const nested = new MacroExpander(() => []);
  nested.expand([token],32);
  assert.deepEqual([...nested.issues],['Macro expansion limit: 32 nested expansions']);
});

test('large initializer pages preserve the last callback, nested arguments and correlated definitions', async () => {
  const { AnalysisWorkBudget } = await import('../src/analysis-budget');
  const parser = await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm', 'node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const text = [
    'typedef void (*CB)(void); void first(void); void last(void); void other(void);',
    '#define ROW ' + '0,'.repeat(48) + '0',
    '#define SECOND(x,y) y',
    '#if FEATURE', '#define START first', '#define FINISH last',
    '#else', '#define START other', '#define FINISH other', '#endif',
    'CB table[] = { START, ' + 'ROW, '.repeat(1100) + 'SECOND(first, FINISH) };'
  ].join('\n');
  const raw = parser.analyze('file:///large-table.h', text);
  const [file] = parser.expand([raw], undefined, true, { workBudget: new AnalysisWorkBudget(undefined, true) });
  assert.deepEqual(file.issues.filter(issue => /limit|budget|syntax/.test(issue)), []);
  const value = file.initializers![0].value;
  assert.equal(value.kind, 'choice');
  const pairs = value.values.map(row => {
    assert.equal(row.kind, 'initializer');
    const names = row.entries.flatMap(({ value }) => value.kind === 'name' ? [value.name] : []);
    assert.equal(row.entries.at(-1)!.value.location.start, text.lastIndexOf('FINISH'));
    return names;
  });
  assert.deepEqual(pairs.sort(), [['first', 'last'], ['other', 'other']]);
});

test('aggregate initializer work accounts for emitted text and repeated branch prefixes', async () => {
  const { MacroExpander } = await import('../src/macro-expansion');
  const { tokenizeC, locationIn } = await import('../src/c-tokens');
  const uri = 'file:///huge.h', location = locationIn('ROW', uri)(0, 3);
  for (const branches of [false, true]) {
    const body = branches ? '0,'.repeat(48) + '0' : '"' + 'a'.repeat(10_000) + '"';
    const source = '{' + 'ROW,'.repeat(1100) + (branches ? 'B1,B2,B3,B4,B5,B6' : '0') + '}';
    const row = { name: 'ROW', body, location, conditions: [] };
    const expander = new MacroExpander(name => name === 'ROW' ? [{ macro: row, branches: [] }] :
      [true, false].map(value => ({ macro: { ...row, name, body: value ? '1' : '0' },
        branches: [{ key: name, condition: name, value }] })), undefined, undefined, undefined, 'table', 64);
    const [result] = expander.expandInitializer(tokenizeC(source, locationIn(source, uri)));
    assert.ok([...expander.issues].some(issue => /limit/.test(issue)));
    assert.equal(result.changed, false);
  }
});

test('a compound literal at a macro group boundary remains in value position', async () => {
  const parser = await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm', 'node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const headers = ['a', 'b'].map(k => parser.analyze('file:///' + k + '/choice.h', '#define VALUE() &(struct S){ .x = next_' + k + ' }'));
  const padding = Array.from({length:33}, (_, n) => '#define PAD' + n + ' 0').join('\n');
  const raw = parser.analyze('file:///table.c', '#include <choice.h>\n' + padding +
    '\ntypedef void (*CB)(void); void next_a(void); void next_b(void); struct S { CB x; }; struct S *table[] = {' +
    '0,'.repeat(16) + 'VALUE(),' + '0,'.repeat(510) + '0};');
  const [file] = parser.expand([raw,...headers]);
  assert.deepEqual(file.issues, []);
  const table = file.initializers![0].value;
  assert.equal(table.kind, 'initializer');
  assert.equal(table.entries.length, 528);
});

test('fallback for a macro spanning groups still bounds initializer text', async () => {
  const { MacroExpander } = await import('../src/macro-expansion');
  const { tokenizeC, locationIn } = await import('../src/c-tokens');
  const uri = 'file:///fallback.h', location = locationIn('ROW', uri)(0, 3);
  const bodies = new Map([['OPEN','('],['CLOSE',')'],['ROW','0'.repeat(10_000)]]);
  const source = '{' + '0,'.repeat(15) + 'OPEN 0,0 CLOSE,' + 'ROW,'.repeat(810) + '0}';
  const expander = new MacroExpander(name => bodies.has(name)
    ? [{ macro: { name, body: bodies.get(name)!, location, conditions: [] }, branches: [] }] : []);
  const [result] = expander.expandInitializer(tokenizeC(source, locationIn(source, uri)));
  assert.ok([...expander.issues].some(issue => /Macro initializer expansion limit/.test(issue)));
  assert.equal(result.changed, false);
});

test('an exhausted table expansion cannot publish a shadowed function as an exact target', async () => {
  const parser = await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm', 'node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const raw = parser.analyze('file:///shadow.c',
    'typedef void (*CB)(void); void wrong(void){} void right(void){}\n#define wrong right\n#define ROW ' +
    '0'.repeat(10_000) + '\nstatic CB table[] = {wrong,' + 'ROW,'.repeat(810) + '0}; void run(void){table[0]();}');
  const [file] = parser.derive([raw]);
  assert.ok(file.issues.some(issue => /Macro initializer expansion limit/.test(issue)));
  assert.ok(!file.references.some(ref => ref.callKind === 'inferred' && ref.name === 'wrong'));
  assert.ok(file.references.some(ref => ref.callKind === 'indirect' && ref.inference?.incomplete));
});

for (const optional of [false, true]) test('factoring an over-budget initializer never revives the unexpanded spelling, optional=' + optional, async () => {
  const parser = await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm', 'node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const source = [
    'typedef void (*CB)(void); void wrong(void){} void right(void){}',
    'enum {C0=0,C1=0,C2=0,C3=0,C4=0,C5=0,C6=0};',
    ...Array.from({length:70}, (_, n) => '#define PAD' + n + ' 0'),
    ...Array.from({length:7}, (_, n) => '#if FEAT' + n + '\n#define C' + n + ' 0' +
      (optional ? '' : '\n#else\n#define C' + n + ' 1') + '\n#endif'),
    '#define wrong right', '#define ROW ' + '0'.repeat(205),
    'static CB table[] = {wrong,' + 'ROW,'.repeat(814) + 'C0,C1,C2,C3,C4,C5,C6}; void run(void){table[0]();}'
  ].join('\n');
  const [file] = parser.derive([parser.analyze('file:///factored.c', source)]);
  assert.ok(file.references.some(ref => ref.callKind === 'inferred' && ref.name === 'right'));
  assert.ok(!file.references.some(ref => ref.callKind === 'inferred' && ref.name === 'wrong'));
});
