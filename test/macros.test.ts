import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createAnalyzer } from '../src/analyzer';
import { RelationIndex } from '../src/relations';
import { MacroExpander } from '../src/macro-expansion';
import { tokenizeC, locationIn, maskMacroComments } from '../src/c-tokens';
import { outsideBranches } from '../src/preprocessor-branches';
import { normalizeGuardedBraces } from '../src/split-statements';
import { normalizeCompileContext } from '../src/build-context';
import { bindMacroReferences } from '../src/project-analysis';
import { preparePreprocessorContext } from '../src/preprocessor-context';
import { AnalysisWorkBudget } from '../src/analysis-budget';
import { buildFixture } from './build-fixtures';

let analyzer: Awaited<ReturnType<typeof createAnalyzer>>;
before(async () => { analyzer = await createAnalyzer(path.resolve('node_modules/web-tree-sitter/web-tree-sitter.wasm'), path.resolve('node_modules/tree-sitter-c/tree-sitter-c.wasm')); });
function project(sources: Record<string, string>) {
  const files = Object.entries(sources).map(([name, text]) => analyzer.analyze('file:///demo/' + name, text));
  const index = new RelationIndex();
  for (const file of analyzer.derive(files)) index.update(file);
  return index;
}
const calls = (index: RelationIndex, name = 'run') => index.relations(index.symbols().find(s => s.name === name && s.kind === 'function' && s.definition)!.id, 'callees');

test('an iterator macro block keeps calls in its enclosing function without inventing a nested function', () => {
  const source = 'void step(void){} void run(void){int item; EACH(item) { step(); }}';
  const raw = analyzer.analyze('file:///demo/loop.c', source);
  for (const file of [raw, analyzer.basic([raw])[0], analyzer.derive([raw])[0]]) {
    const index = new RelationIndex(); index.update(file);
    assert.deepEqual(file.symbols.filter(s => s.kind === 'function').map(s => s.name), ['step', 'run']);
    assert.deepEqual(calls(index).map(g => g.name), ['step']);
    assert.deepEqual(index.relations(index.symbolsNamed('step')[0].id, 'callers').map(g => g.name), ['run']);
  }
});

test('signature macros keep definition IDs, original locations and both call directions', () => {
  const uri = 'file:///demo/signatures.c';
  const source = [
    '#define FN(ret, name) ret name(void)', '#define FUNC(ret, cls) ret',
    'FN(int, target);', 'FN(int, target) { return 1; }',
    'FUNC(int, CODE) middle(void) { return target(); }',
    'FN(int, caller) { return middle(); }', 'int run(void) { return caller(); }'
  ].join('\r\n');
  const raw = analyzer.analyze(uri, source);
  for (const file of [raw, analyzer.basic([raw])[0], analyzer.derive([raw])[0]]) {
    const functions = file.symbols.filter(s => s.kind === 'function');
    assert.deepEqual(functions.map(s => s.name), ['target', 'target', 'middle', 'caller', 'run']);
    assert.equal(functions[0].definition, false);
    assert.deepEqual(file.issues, []);
    const index = new RelationIndex(); index.update(file);
    for (const [i, fn] of functions.entries()) {
      assert.equal(fn.id, uri + '#' + fn.location.start);
      assert.deepEqual(fn.location, locationIn(source, uri)(fn.location.start, fn.location.start + fn.name.length));
      assert.equal(source.slice(fn.location.start, fn.location.end), fn.name);
      assert.equal(fn.location.line, i + 2);
      assert.deepEqual(fn.signature, { result: 'int', parameters: [], variadic: false });
      if (i < 2) continue;
      const target = functions[i - 1], outgoing = index.relations(fn.id, 'callees');
      assert.deepEqual(outgoing.map(g => g.symbol?.id), [target.id]);
      assert.deepEqual(index.relations(target.id, 'callers').map(g => g.symbol?.id), [fn.id]);
      const site = outgoing[0].sites[0];
      assert.equal(site.location.start, source.indexOf(target.name + '()', fn.location.end));
      assert.equal(site.functionId, fn.id);
    }
  }
});

test('signature macros preserve callback parameters when the body also expands', () => {
  const source = [
    '#define FN(name, cb) static int name(int (*cb)(void))', '#define INVOKE(cb) cb()',
    'int target(void) { return 1; }', 'FN(run, action) { return INVOKE(action); }',
    'int caller(void) { return run(target); }'
  ].join('\n');
  const index = project({'callbacks.c': source});
  const file = [...index.files.values()][0];
  const run = file.symbols.find(s => s.name === 'run')!;
  assert.equal(run.storage, 'static');
  assert.equal(run.extent.start, source.indexOf('FN(run'));
  const param = file.symbols.find(s => s.name === 'action')!;
  assert.equal(param.location.start, source.indexOf('action'));
  assert.deepEqual(param.scope, {start: run.extent.start, end: run.extent.end});
  assert.deepEqual(file.issues, []);
  assert.equal(file.programs!.find(p => p.id === run.id)?.locals[0].location.start, param.location.start);
  assert.deepEqual(calls(index).filter(g => g.callKind === 'inferred').map(g => g.symbol?.name), ['target']);
});

test('signature macros follow included definitions, edits and undef without guessing between branches', () => {
  const source = '#include "decl.h"\nFN(int, run) { return 1; }\n#undef FN\nFN(int, ignored);';
  const main = analyzer.analyze('file:///demo/main.c', source);
  const first = '#define FN(ret, name) static ret name(void)\n';
  const second = '#define FN(ret, name) ret name(void)\n';
  for (const [header, expected] of [
    [first, ['static']], [second, ['global']], ['#if BOARD\n' + first + '#else\n' + second + '#endif\n', []]
  ] as const) {
    const files = [main, analyzer.analyze('file:///demo/decl.h', header)];
    for (const file of [analyzer.basic(files)[0], analyzer.derive(files)[0]]) {
      assert.deepEqual(file.symbols.filter(s => s.kind === 'function').map(s => s.storage), expected);
      assert.ok(!file.symbols.some(s => s.name === 'ignored'));
    }
  }
});

test('longer signature expansions preserve subsequent include and aggregate offsets', () => {
  const source = '#define FN(r,n) r n(void)\nFN(int,B){return 1;}\n#include "x.h"\nstruct Thing { int value; } item;';
  const file = analyzer.analyze('file:///demo/later.c', source);
  assert.deepEqual(file.includeSites?.map(site => site.start), [source.indexOf('#include')]);
  const id = file.uri + '#' + source.indexOf('Thing');
  assert.equal(file.symbols.find(s => s.name === 'Thing')?.id, id);
  assert.equal(file.symbols.find(s => s.name === 'item')?.type?.id, id);
  assert.equal(file.symbols.find(s => s.name === 'value')?.memberOf, id);
});

test('guarded single-argument signature macros keep distinct generated parameters', () => {
  const source = '#ifndef HEADER\n#define HEADER\n#define FN(n) static int n(int a, int b)\nFN(run) {return a+b;}\n#endif\n';
  const file = analyzer.analyze('file:///demo/guard.h', source);
  const run = file.symbols.find(s => s.name === 'run')!;
  assert.equal(run.storage, 'static');
  assert.deepEqual(run.signature?.parameters, ['int', 'int']);
  assert.deepEqual(file.symbols.filter(s => s.storage === 'local').map(s => s.name), ['a', 'b']);
  assert.equal(new Set(file.symbols.map(s => s.id)).size, file.symbols.length);
});

test('signature macros use the active build header and keep namespaced IDs', async () => {
  const source = '#include <decl.h>\nFN(int, target) { return 42; }\nint run(void){return target();}';
  const header = '#ifndef DECL_H\n#define DECL_H\n#if LOCAL\n#define FN(r,n) static r n(void)\n#else\n#define FN(r,n) r n(void)\n#endif\n#endif\n';
  const {fs} = buildFixture({'inc/decl.h': header});
  const uri = 'file:///p/a.c';
  const unit = await normalizeCompileContext({profileId:'A', sourceUri:uri, cwdUri:'file:///p',
    argv:['gcc','-Iinc','-DLOCAL=1','-c','a.c'], dialect:'posix', evidence:[]}, fs);
  const result = await preparePreprocessorContext(unit, fs, source, {workBudget: new AnalysisWorkBudget(), eligibleHeader: () => true});
  const prepared = result.occurrences.find(o => o.uri === uri)!;
  const file = analyzer.analyze(uri, source, true, undefined, {profileId:'A', unitId:unit.id, key:prepared.key, prepared});
  const index = new RelationIndex(); index.update(file);
  const target = calls(index)[0].symbol;
  assert.equal(target?.storage, 'static');
  assert.equal(target?.id, prepared.key + '#' + source.indexOf('target'));
});

test('ambiguous return macros never create a function named void or claim body calls', () => {
  const source = '#if BOARD\n#define FUNC(r,c) static r\n#else\n#define FUNC(r,c) r\n#endif\n' +
    'int (real)(void) {return 1;}\nFUNC(int,CODE) uncertain(void) {return real();}';
  const file = analyzer.analyze('file:///demo/ambiguous.c', source);
  assert.deepEqual(file.symbols.filter(s => s.kind === 'function').map(s => s.name), ['real']);
  assert.deepEqual(file.programs?.map(p => p.id), file.functions?.map(f => f.id));
  assert.ok(file.issues.some(issue => /unsupported/.test(issue)));
});

test('detailed analysis retains explicit registrations of header-declared macro functions', () => {
  const header = analyzer.analyze('file:///demo/decl.h', '#define FN(r,n) r n(void)\n');
  const main = analyzer.analyze('file:///demo/main.c', '#include "decl.h"\nFN(void,target){}\nvoid (*saved)(void);\nvoid run(void){saved=target;}');
  const files = [main, header];
  for (const file of [analyzer.basic(files)[0], analyzer.derive(files)[0]]) {
    const target = file.symbols.find(s => s.name === 'target')!;
    assert.deepEqual(file.callbackRegistrations?.map(r => r.targetId), [target.id]);
  }
});

test('conditional redefinitions retain exactly the old definition outside the update',()=>{
  const states=Array.from({length:27},(_,n)=>['A','B','C'].flatMap((key,i)=>{
    const value=Math.floor(n/3**i)%3;return value?[{key,value:value===2,condition:key}]:[];
  }));
  for(const current of states)for(const update of states){
    const outside=outsideBranches(current,update);
    for(let assignment=0;assignment<8;assignment++){
      const matches=(branches:typeof current)=>branches.every(branch=>branch.value===!!(assignment&(1<<['A','B','C'].indexOf(branch.key))));
      assert.equal(outside.some(matches),matches(current)&&!matches(update));
    }
  }
});

test('repeated conditional macro choices do not generate contradictory alternatives', () => {
  const source='#if BOARD\n#define PICK() first()\n#else\n#define PICK() second()\n#endif\nvoid first(void){}void second(void){}void run(void){'+'PICK();'.repeat(6)+'}';
  const index=project({'repeated.c':source});
  assert.ok([...index.files.values()].every(file=>!file.issues.some(issue=>/alternative limit/.test(issue))));
  assert.deepEqual(calls(index).map(group=>group.name).sort(),['first','second']);
  assert.ok(calls(index).every(group=>!group.sites.some(site=>site.conditions.includes('#if BOARD')&&site.conditions.includes('else of #if BOARD'))));
  const definitions=analyzer.analyze('file:///choices.c',source).preprocessor!.flatMap(event=>event.kind==='define'?[event.macro]:[]);
  const expander=new MacroExpander(name=>definitions.filter(macro=>macro.name===name).map(macro=>({macro,branches:macro.branches??[]})));
  const input='PICK();'.repeat(6);
  assert.equal(expander.expand(tokenizeC(input,locationIn(input,'file:///choices.c'))).length,2);
});

test('43 uses of one conditional numeric constant need only two reparses, including the undefined path',async()=>{
  const parser=await createAnalyzer(path.resolve('node_modules/web-tree-sitter/web-tree-sitter.wasm'),path.resolve('node_modules/tree-sitter-c/tree-sitter-c.wasm'));
  const source='#if FEATURE\n#define MACRO_0052 1\n#endif\nvoid sink(int);void run(void){'+'sink(MACRO_0052);'.repeat(43)+'}';
  const raw=parser.analyze('file:///repeated-constant.c',source),calls=parser.calls;let reparses=0;
  parser.calls=(...args)=>{reparses++;return calls(...args);};
  const [result]=parser.derive([raw]);
  assert.equal(raw.programs?.length,1);
  assert.equal(reparses,2);
  assert.equal(result.programs?.length,2);
  assert.ok(!result.issues.some(issue=>/alternative limit/.test(issue)));
  for(const program of result.programs!){
    const kinds=new Set(program.body.flatMap(statement=>statement.kind==='expression'&&statement.value.kind==='call'?statement.value.args.map(arg=>arg.kind):[]));
    assert.equal(kinds.size,1,'each program must keep a consistent defined or undefined choice at all 43 sites');
  }
  parser.derive([raw]);assert.equal(reparses,2,'warm analysis does not reparse unchanged alternatives');
});

test('repeated numeric macro indices preserve their correlated callback targets',()=>{
  const source='#if BOARD\n#define PICK 0\n#else\n#define PICK 1\n#endif\ntypedef void(*CB)(void);void first(void){}void wrongA(void){}void wrongB(void){}void last(void){}void run(void){CB table[2][2]={{first,wrongA},{wrongB,last}};table[PICK][PICK]();}';
  const index=project({'numeric-indices.c':source});
  assert.deepEqual(calls(index).filter(group=>group.callKind==='inferred').map(group=>group.name).sort(),['first','last']);
});
test('conditional programs share unchanged immutable statements without merging variant choices or local identities',()=>{
  const source='#if BOARD\n#define PICK 0\n#else\n#define PICK 1\n#endif\nint result;void sink(int);void target(void){}void run(void){result=7;int local=PICK;sink(local);}';
  const raw=analyzer.analyze('file:///shared-ir.c',source),[result]=analyzer.derive([raw]);
  const id=raw.symbols.find(symbol=>symbol.name==='run')!.id;
  const programs=result.programs!.filter(program=>program.id===id);
  assert.equal(programs.length,2);
  assert.equal(programs[0].body[0],programs[1].body[0],'unchanged statements reuse the same immutable structure');
  assert.notEqual(programs[0].body[1],programs[1].body[1],'alternative assignments remain separate');
  assert.notEqual(programs[0].locals[0].id,programs[1].locals[0].id,'variant local storage remains isolated');
});

test('equivalent expansion states merge only when token provenance also agrees',()=>{
  const raw=analyzer.analyze('file:///origin.c','#define PICK() target()\n'),macro=raw.preprocessor!.flatMap(event=>event.kind==='define'?[event.macro]:[])[0];
  const input='PICK();',tokens=tokenizeC(input,locationIn(input,'file:///use.c'));
  const expand=(other:typeof macro)=>new MacroExpander(name=>name==='PICK'?[{macro,branches:[]},{macro:other,branches:[]}]:[]).expand(tokens);
  assert.equal(expand(macro).length,1);
  assert.equal(expand({...macro,location:{...macro.location,uri:'file:///other-origin.c'}}).length,2);
});

test('ambiguous include candidates preserve every header definition', () => {
  const index=project({'main.c':'#include "choice.h"\nvoid first(void){}void second(void){}void run(void){PICK();}', 'a/choice.h':'#define PICK() first()', 'b/choice.h':'#define PICK() second()'});
  assert.deepEqual(calls(index).map(group=>group.name).sort(),['first','second']);
});

test('continued macro definitions with embedded comments retain their original name, body and locations', () => {
  const headerText = [
    '#define FIELDS(type) ' + '\\',
    '  type *next; /* links */ ' + '\\',
    '  void *callback_arg; ' + '\\',
    '  enum state value; /* state */ ' + '\\',
    '  int last',
    '#define WRAP(fn, /* parameter */ arg) fn( /* before',
    '  argument */ (const void *)(arg))',
    'void target(const void *arg);',
  ].join('\r\n');
  const header = analyzer.analyze('file:///demo/fields.h', headerText);
  const definitions = header.preprocessor!.flatMap(event => event.kind === 'define' ? [event.macro] : []);
  assert.deepEqual(definitions.map(m => m.name), ['FIELDS', 'WRAP']);
  assert.deepEqual(definitions[0].parameters, ['type']);
  assert.match(definitions[0].body, /int last/);
  assert.deepEqual(definitions[1].parameters, ['fn', 'arg']);
  assert.equal(definitions[1].location.start, headerText.indexOf('WRAP'));
  const quoted = '#define MARKER "/* literal */"';
  assert.equal(maskMacroComments(quoted), quoted);
  const target = header.symbols.find(s => s.name === 'target')!.location;
  assert.equal(target.line, 7);
  assert.equal(target.start, headerText.indexOf('target'));
  assert.ok(!header.symbols.some(s => s.name === 'callback_arg'));
  const caller = analyzer.analyze('file:///demo/use.c', '#include "fields.h"\nvoid run(int *p){WRAP(target, p);}');
  const [expanded] = analyzer.expand([caller, header]);
  assert.ok(expanded.references.some(ref => ref.name === 'target' && ref.callKind === 'expanded'));
});

test('matching conditional braces retain the whole function and callback paths through nested optional guards', () => {
  for (const guard of ['FEATURE', '0', '1']) {
    const innerGuard = guard === 'FEATURE' ? 'INNER' : guard;
    const source = [
      'typedef void (*Fn)(void); void first(void){} void second(void){} void prefix(void){}',
      '#define INVOKE(cb) cb()',
      'static void run(void) {', 'Fn cb = first;',
      '#if ' + guard, 'prefix();', 'if (0) {', '#endif',
      '#if ' + innerGuard, 'if (1) {', '#endif',
      'cb = second;',
      '#if ' + innerGuard, '}', '#endif',
      '#if ' + guard, '}', '#endif',
      'INVOKE(cb);', '}', 'void next(void) {}',
    ].join('\r\n');
    const index = project({'guarded.c': source}), file = [...index.files.values()][0];
    const fn = file.symbols.find(s => s.name === 'run' && s.kind === 'function' && s.definition);
    assert.ok(fn);
    assert.equal(fn.location.start, source.indexOf('run('));
    assert.equal(fn.extent.end, source.indexOf('\r\nvoid next'));
    const refs = calls(index), targets = refs.filter(r => r.callKind === 'inferred').map(r => r.name).sort();
    assert.deepEqual(targets, guard === '0' ? ['second'] : ['first', 'second']);
    assert.deepEqual(refs.filter(r => r.name === 'prefix').flatMap(r => r.sites.map(s => s.conditions)),
      guard === 'FEATURE' ? [['#if FEATURE']] : guard === '0' ? [] : [[]]);
  }
});

test('conditional braces require the same guard in the same branch without intervening redefinitions', () => {
  const open = '#if FEATURE\nif (flag) {\n#endif', close = '#if FEATURE\n}\n#endif';
  for (const middle of ['#undef FEATURE', '#define FEATURE 0', '#include "board.h"', '#else', '#elif OTHER']) {
    const text = ['#if PLATFORM', open, middle, 'work();', close, '#endif'].join('\n');
    assert.equal(normalizeGuardedBraces(text), text);
  }
  for (const text of [open + '\nwork();\n' + close.replace('FEATURE', 'OTHER'),
    open.replace('if (flag)', 'while (flag)') + '\nwork();\n' + close]) {
    assert.equal(normalizeGuardedBraces(text), text);
  }
});

test('nested optional ifs retain their common call once in the serialized callback program', () => {
  const guards = Array.from({length:7}, (_, i) => 'FEATURE_' + i);
  for (const prefix of ['', 'changed();']) {
    const source = ['void run(int flag) {', ...guards.flatMap(guard=>['#if ' + guard, prefix, 'if (flag) {', '#endif']),
      'common();', ...[...guards].reverse().flatMap(guard=>['#if ' + guard,'}','#endif']), '}'].join('\n');
    const file = analyzer.analyze('file:///depth.c',source), stored = JSON.stringify(file.programs);
    assert.equal((stored.match(/"name":"common"/g) ?? []).length,1);
  }
  const source = ['typedef void (*Fn)(void); void initial(void){} void enabled(void){} void common(void){}',
    'void run(int flag) { Fn cb = initial;', '#if FEATURE', 'cb = enabled;', 'if(flag) {', '#endif',
    'cb = common;', '#if FEATURE', '}', '#endif', 'cb(); }'].join('\n');
  assert.deepEqual(calls(project({'guarded.c':source})).filter(g=>g.callKind==='inferred').map(g=>g.name).sort(),['common','enabled']);
});

test('build-selected optional braces keep common calls and original source locations', async () => {
  const uri = 'file:///p/guard.c', {fs} = buildFixture({});
  const source = ['void run(int x) {', '#if FEATURE', 'enabled();', 'if (x) {', '#endif',
    'common();', '#if FEATURE', '}', '#endif', 'tail();', '}'].join('\r\n');
  for (const flag of ['0', '1']) {
    const unit = await normalizeCompileContext({profileId:'board', sourceUri:uri, cwdUri:'file:///p',
      argv:['gcc', '-DFEATURE=' + flag, '-c', 'guard.c'], dialect:'posix', evidence:[]}, fs);
    const result = await preparePreprocessorContext(unit, fs, source, {workBudget:new AnalysisWorkBudget(), eligibleHeader:()=>true});
    const prepared = result.occurrences.find(o=>o.uri===uri)!;
    const file = analyzer.analyze(uri,source,true,undefined,{profileId:'board',unitId:unit.id,key:prepared.key,prepared});
    const refs = file.references.filter(r=>r.kind==='call');
    assert.deepEqual(refs.map(r=>r.name), flag==='0' ? ['common','tail'] : ['enabled','common','tail']);
    for (const ref of refs) assert.equal(ref.location.start,source.indexOf(ref.name+'('));
  }
});
test('equivalent macros in ambiguous headers keep the same call conditions and origin across discovery orders', () => {
  const source = analyzer.analyze('file:///demo/main.c', '#include <board.h>\nvoid target(void){} void run(void){PICK();}');
  const headers = ['a', 'b'].map(dir => analyzer.analyze(`file:///demo/${dir}/board.h`, '#define PICK() target()'));
  const expand = (ordered: typeof headers) => {
    const [result] = analyzer.derive([source, ...ordered]);
    return result.references.filter(ref => ref.name === 'target' && ref.expansion);
  };
  const forward = expand(headers);
  assert.ok(forward.length > 0);
  assert.deepEqual(expand([...headers].reverse()), forward);
});

test('unavailable includes keep all same-name macro definitions current when headers change', () => {
  const source = analyzer.analyze('file:///demo/fallback.c', '#include <unavailable.h>\nvoid run(void){PICK();}');
  const header = (dir: string, text: string) => analyzer.analyze(`file:///demo/${dir}/board.h`, text);
  const a = header('a', '#define PICK() one()');
  const b = header('b', '');
  const moved = header('a', '\n#define PICK() one()');
  const added = header('b', '#define PICK() two()');
  for (const headers of [[a, b], [moved, b], [moved, added], [added, moved], [b, moved]]) {
    const [result] = analyzer.basic([source, ...headers]);
    const call = result.references.find(ref => ref.name === 'PICK')!;
    assert.ok(call.macroUncertain);
    const expected = headers.flatMap(file => file.symbols.filter(symbol => symbol.name === 'PICK').map(symbol => symbol.id)).sort();
    assert.deepEqual(call.macroIds, expected);
    assert.equal(analyzer.basic([source, ...headers])[0], result, 'unchanged fallback bindings are reusable');
  }
});

test('multiple macros from seven header candidates retain mutually exclusive choices',()=>{
  const targets=Array.from({length:7},(_,a)=>Array.from({length:7},(_,b)=>`void f${a}_${b}(void){}`).join('')).join('');
  const sources:Record<string,string>={'main.c':'#define JOIN_(a,b) a##b\n#define JOIN(a,b) JOIN_(a,b)\n#include "choice.h"\n'+targets+'void run(void){JOIN(A,B)();}'};
  for(let n=0;n<7;n++)sources[`header${n}/choice.h`]=`#define A f${n}_\n#define B ${n}`;
  const index=project(sources);
  assert.deepEqual(calls(index).map(group=>group.name).sort(),Array.from({length:7},(_,n)=>`f${n}_${n}`));
  assert.ok([...index.files.values()].every(file=>!file.issues.some(issue=>/alternative limit/.test(issue))));
});
test('macro expansion retains split conditional statements and callback paths',()=>{
  for(const prefix of ['#if BOARD\nif(guard){SET(second);} else\n#endif\n{SET(third);}', '#if BOARD\nif(guard)\n#else\nif(other)\n#endif\n{SET(second);}']){
    const source='#define SET(value) cb=value\ntypedef void(*CB)(void);void first(void){}void second(void){}void third(void){}void run(int guard,int other){CB cb=first;\n'+prefix+'\ncb();}';
    const index=project({'split-macro.c':source});
    assert.ok([...index.files.values()].every(file=>!file.issues.some(issue=>/syntax|missing/.test(issue))));
    const targets=calls(index).filter(group=>group.callKind==='inferred').map(group=>group.name).sort();
    assert.deepEqual(targets,prefix.includes('else\n#endif')?['second','third']:['first','second']);
  }
});

test('different macros and argument prescan share one conditional choice', () => {
  const source='#define WRAP(x,y) x;y\n#if BOARD\n#define A() first()\n#define B() first()\n#else\n#define A() second()\n#define B() second()\n#endif\nvoid first(void){}void second(void){}void run(void){'+'WRAP(A(),B());'.repeat(6)+'}';
  const index=project({'arguments.c':source});
  assert.ok([...index.files.values()].every(file=>!file.issues.some(issue=>/alternative limit/.test(issue))));
  assert.deepEqual(calls(index).map(group=>group.name).sort(),['first','second']);
});

test('unchanged condition environments correlate separate directive groups',()=>{
  const definitions=Array.from({length:6},(_,n)=>`#if BOARD\n#define M${n}() first()\n#else\n#define M${n}() second()\n#endif\n`).join('');
  const source=definitions+'void first(void){}void second(void){}void run(void){'+Array.from({length:6},(_,n)=>`M${n}();`).join('')+'}';
  const raw=analyzer.analyze('file:///separate-groups.c',source),cold=analyzer.derive([raw]),warm=analyzer.derive([raw]);
  assert.ok(!cold[0].issues.some(issue=>/alternative limit/.test(issue)));
  assert.equal(warm[0],cold[0],'warm analysis reuses the same bounded expansion');
});

test('genuinely independent conditions still report the 32-alternative bound',()=>{
  const definitions=Array.from({length:6},(_,n)=>`#if BOARD${n}\n#define M${n}() first()\n#else\n#define M${n}() second()\n#endif\n`).join('');
  const source=definitions+'void first(void){}void second(void){}void run(void){'+Array.from({length:6},(_,n)=>`M${n}();`).join('')+'}';
  const [result]=analyzer.derive([analyzer.analyze('file:///independent-groups.c',source)]);
  assert.ok(result.issues.some(issue=>/alternative limit/.test(issue)));
});

for(const alias of ['#define BOARD FEATURE\n', '#define ENABLED(x) (x)\n#define BOARD ENABLED(FEATURE)\n'])
  test(`unchanged transitive condition dependencies share alternatives: ${alias.trim()}`,()=>{
    const definitions=Array.from({length:6},(_,n)=>`#if BOARD\n#define M${n}() first()\n#else\n#define M${n}() second()\n#endif\n`).join('');
    const source=alias+definitions+'void first(void){}void second(void){}void run(void){'+Array.from({length:6},(_,n)=>`M${n}();`).join('')+'}';
    const raw=analyzer.analyze('file:///alias-groups.c',source),[result]=analyzer.derive([raw]);
    const id=raw.symbols.find(symbol=>symbol.name==='run')!.id;
    assert.ok(!result.issues.some(issue=>/alternative limit/.test(issue)));
    assert.equal(result.programs!.filter(program=>program.id===id).length,2);
    const index=new RelationIndex();index.update(result);
    assert.deepEqual(calls(index).map(group=>group.name).sort(),['first','second']);
    assert.equal(analyzer.derive([raw])[0],result);
  });

test('alias condition correlation preserves callback pairs and invalidates after header edits',()=>{
  const source='#include "flags.h"\n#if BOARD\n#define ROW 0\n#else\n#define ROW 1\n#endif\n#if BOARD\n#define COL 0\n#else\n#define COL 1\n#endif\n'+
    'typedef void(*CB)(void);void first(void){}void crossA(void){}void crossB(void){}void last(void){}void run(void){CB table[2][2]={{first,crossA},{crossB,last}};table[ROW][COL]();}';
  const raw=analyzer.analyze('file:///alias-pairs/main.c',source);
  for(const [body,expected] of [
    ['#define BOARD FEATURE\n',['first','last']],
    ['#define BOARD __COUNTER__\n',['crossA','crossB','first','last']],
    ['#define BOARD FEATURE\n',['first','last']]
  ] as const){
    const header=analyzer.analyze('file:///alias-pairs/flags.h',body);
    const result=analyzer.derive([raw,header]),index=new RelationIndex();result.forEach(file=>index.update(file));
    assert.deepEqual(calls(index).filter(group=>group.callKind==='inferred').map(group=>group.name).sort(),expected);
    assert.ok(result.every(file=>!file.issues.some(issue=>/limit|budget/.test(issue))));
  }
});

test('unused conditional definitions do not consume expansion alternatives',()=>{
  const definitions=Array.from({length:40},(_,n)=>`#if FLAG${n}\n#define UNUSED ${n}\n#endif\n`).join('');
  const index=project({'unused.c':definitions+'void target(void){}void run(void){target();}'});
  assert.ok([...index.files.values()].every(file=>!file.issues.some(issue=>/alternative limit/.test(issue))));
  assert.deepEqual(calls(index).map(group=>group.name),['target']);
});

test('unindexed includes keep later condition environments independent',()=>{
  const source='#define JOIN_(a,b) a##b\n#define JOIN(a,b) JOIN_(a,b)\n#if BOARD\n#define A first\n#else\n#define A second\n#endif\n#include "unavailable.h"\n#if BOARD\n#define B One\n#else\n#define B Two\n#endif\nvoid firstOne(void){}void firstTwo(void){}void secondOne(void){}void secondTwo(void){}void run(void){JOIN(A,B)();}';
  const index=project({'unknown-include.c':source});
  assert.deepEqual(calls(index).map(group=>group.name).sort(),['firstOne','firstTwo','secondOne','secondTwo']);
});

test('changed or opaque condition dependencies are not treated as an unchanged build choice',()=>{
  for(const [prefix,between,condition] of [
    ['#define BOARD 1\n','#undef BOARD\n#define BOARD 0\n','BOARD'],
    ['#define BOARD FLAG\n','#define FLAG 0\n','BOARD'],
    ['#define BOARD ENABLED\n#define ENABLED FLAG\n','#define FLAG 0\n','BOARD'],
    ['#define BOARD FLAG\n','#if CHANGE\n#undef FLAG\n#define FLAG 0\n#endif\n','BOARD'],
    ['#define JOIN_(a,b) a##b\n#define BOARD JOIN_(FLAG,_VALUE)\n','#define FLAG_VALUE 0\n','BOARD'],
    ['#define BOARD __COUNTER__\n','','BOARD'],
    ['','','__COUNTER__'],
    ['','#pragma pop_macro("BOARD")\n','BOARD']
  ]){
    const source=prefix+'#define JOIN_(a,b) a##b\n#define JOIN(a,b) JOIN_(a,b)\n'+`#if ${condition}\n#define A first\n#else\n#define A second\n#endif\n`+between+`#if ${condition}\n#define B One\n#else\n#define B Two\n#endif\n`+'void firstOne(void){}void firstTwo(void){}void secondOne(void){}void secondTwo(void){}void run(void){JOIN(A,B)();}';
    const index=project({'changed-condition.c':source});
    assert.deepEqual(calls(index).map(group=>group.name).sort(),['firstOne','firstTwo','secondOne','secondTwo']);
  }
});

test('conditional undef and later redefinitions preserve the complementary definition', () => {
  const source='#define PICK() first()\n#if BOARD\n#undef PICK\n#define PICK() second()\n#endif\nvoid first(void){}void second(void){}void third(void){}void run(void){PICK();\n#undef PICK\n#define PICK() third()\nPICK();}';
  const index=project({'redefined.c':source});
  assert.deepEqual(calls(index).map(group=>group.name).sort(),['first','second','third']);
  const third=calls(index).find(group=>group.name==='third')!;
  assert.ok(third.sites.every(site=>site.location.start===source.lastIndexOf('PICK();')));
});

test('complementary condition paths do not duplicate a macro definition reference',()=>{
  const index=project({'definition-reference.c':'#define PICK() first()\n#if A\n#if B\n#define PICK() second()\n#endif\n#endif\nvoid first(void){}void second(void){}void run(void){PICK();}'});
  const reference=[...index.files.values()].flatMap(file=>file.references).find(ref=>ref.name==='PICK'&&ref.macroIds?.length)!;
  assert.equal(reference.macroIds!.length,2);
  assert.equal(new Set(reference.macroIds).size,2);
});

test('Stop interrupts macro expansion without retaining a cancelled macro cache', () => {
  const text = '#define CALL target()\nvoid target(void){}void run(void){' + 'CALL;'.repeat(800) + '}';
  const raw = analyzer.analyze('file:///manual-stop/macros.c', text);
  let checks = 0;
  const stopped = analyzer.derive([raw], undefined, undefined, true, { shouldCancel: () => ++checks > 8 });
  assert.ok(stopped[0].issues.some(issue => issue.startsWith('Macro analysis cancelled')));
  assert.ok(stopped[0].callbackDiagnostics?.some(detail => detail.kind === 'cancelled'));
  const retried = analyzer.derive([raw]);
  assert.ok(!retried[0].issues.some(issue => /cancelled/.test(issue)));
  assert.ok(retried[0].references.some(ref => ref.kind === 'call' && ref.name === 'target' && ref.callKind === 'expanded'));
});

test('expanded local declarations with GNU attributes retain callback initialization and source mapping', () => {
  const source = '#define LOCAL static struct Ops slot __attribute__((section(".data")))={target}\n' +
    'struct Ops{void(*cb)(void);};void target(void){}void run(void){LOCAL;slot.cb();}';
  const index = project({ 'attribute.c': source });
  assert.ok([...index.files.values()].every(file => file.issues.length === 0));
  const target = calls(index).find(group => group.name === 'target' && group.callKind === 'inferred');
  assert.ok(target);
  assert.ok(target.sites.every(site => site.location.start === source.indexOf('slot.cb()')));
});

test('disabled callback analysis skips initializer expansion while toggles retain ordinary macro and argument relations', () => {
  const text = '#define CHOSEN target\n#define INVOKE() direct();submit(target)\n' +
    'typedef void(*CB)(void);void target(void){}void direct(void){}void submit(CB cb){}' +
    'static CB saved=CHOSEN;void run(void){static CB local=CHOSEN;saved();local();INVOKE();}';
  const raw = [analyzer.analyze('file:///demo/initializer-mode.c', text)];
  const rawInitializers = raw[0].initializers, parseInitializer = analyzer.initializer;
  let parsed = 0;
  analyzer.initializer = (...args) => { parsed++; return parseInitializer(...args); };
  try {
    for (const enabled of [false, true, false, true]) {
      const before = parsed, files = analyzer.derive(raw, undefined, undefined, enabled), index = new RelationIndex();
      files.forEach(file => index.update(file));
      assert.equal(parsed > before, enabled, 'only enabled inference expands initializer expressions');
      assert.equal(calls(index).some(group => group.name === 'target' && group.callKind === 'inferred'), enabled);
      assert.ok(calls(index).some(group => group.name === 'direct' && group.callKind === 'expanded'));
      assert.ok(files[0].functionArguments?.some(ref => ref.name === 'target' && !ref.argument?.inferred));
      assert.ok(files[0].references.some(ref => ref.name === 'saved'), 'ordinary variable references remain');
      if (!enabled) assert.equal(files[0].initializers?.length ?? 0, 0, 'expanded static/local initializer IR is not retained');
      assert.equal(raw[0].initializers, rawInitializers, 'raw initializer facts remain available for re-enabling');
      const after = parsed;
      assert.equal(analyzer.derive(raw, undefined, undefined, enabled)[0], files[0], 'unchanged mode reuses its derived result');
      assert.equal(parsed, after);
    }
  } finally { analyzer.initializer = parseInitializer; }
});

test('selected sources expand unchecked header macros while unchecked bodies retain source relations', () => {
  const sources = {
    'SDK/api.h': '#define API() target()\nvoid plain(void);void svc(void (*cb)(void));',
    'SDK/vendor.c': '#include "api.h"\nvoid target(void){}void changed(void){}void callback(void){}void vendor(void){API();plain();svc(callback);void(*p)(void)=callback;p();}',
    'App/main.c': '#include "../SDK/api.h"\nvoid app(void){API();vendor();}'
  };
  const raw = Object.entries(sources).map(([name,text]) => ({...analyzer.analyze('file:///demo/'+name,text),expandMacros:name.startsWith('App/')}));
  const derived = analyzer.derive(raw), index = new RelationIndex();
  derived.forEach(file => index.update(file));
  const vendor = derived.find(file => file.uri.endsWith('/vendor.c'))!;
  assert.equal(vendor.references.some(ref => ref.expansion),false,'unchecked bodies must not expand');
  assert.ok(calls(index,'app').some(group => group.name==='target' && group.callKind==='expanded'));
  assert.ok(calls(index,'vendor').some(group => group.name==='plain' && group.callKind==='direct'));
  assert.ok(vendor.functionArguments?.some(ref => ref.name==='callback'),'literal arguments remain');
  assert.ok(calls(index,'vendor').some(group => group.name==='callback' && group.callKind==='inferred'),'ordinary pointer inference remains');
  const updated = raw.map(file => file.uri.endsWith('/api.h') ? {...analyzer.analyze(file.uri,sources['SDK/api.h'].replace('target()','changed()')),expandMacros:false} : file);
  const changed = new RelationIndex(); analyzer.derive(updated).forEach(file => changed.update(file));
  assert.ok(calls(changed,'app').some(group => group.name==='changed' && group.callKind==='expanded'));
  assert.equal(calls(changed,'app').some(group => group.name==='target'),false);
  const enabled = new RelationIndex(); analyzer.derive(raw.map(file=>({...file,expandMacros:true}))).forEach(file=>enabled.update(file));
  assert.ok(calls(enabled,'vendor').some(group=>group.name==='target' && group.callKind==='expanded'));
  const disabled = analyzer.derive(raw);
  assert.equal(disabled.find(file=>file.uri.endsWith('/vendor.c'))!.references.some(ref=>ref.expansion),false);
});

test('disabled macro expansion skips expensive include traversal and keeps basic calls', () => {
  const sources: Record<string,string> = {'main.c':'#define CALL() target()\n#include "h18.h"\nvoid target(void){}void run(void){CALL();target();}','h0.h':''};
  for(let n=1;n<=18;n++) sources[`h${n}.h`]=`#include "h${n-1}.h"\n#include "h${n-1}.h"\n`;
  const raw=Object.entries(sources).map(([name,text])=>({...analyzer.analyze('file:///demo/'+name,text),expandMacros:false}));
  const disabled=analyzer.derive(raw), index=new RelationIndex();disabled.forEach(file=>index.update(file));
  assert.equal(disabled[0].issues.some(issue=>/Macro include/.test(issue)),false);
  assert.ok(calls(index).some(group=>group.name==='target' && group.callKind==='direct'));
  assert.equal(disabled[0].references.some(ref=>ref.expansion),false);
  const enabled=analyzer.derive(raw.map(file=>({...file,expandMacros:true})));
  assert.ok(enabled[0].issues.some(issue=>/Macro include.*limit/.test(issue)));
});

test('memory-limited preprocessing retains source arguments and retries when pressure clears', () => {
  const raw = [analyzer.analyze('file:///demo/memory.c', '#define SUBMIT(cb) svc(cb)\nvoid target(void){}void svc(void (*)(void));void run(void){SUBMIT(target);}')];
  const partial = analyzer.derive(raw, () => true);
  assert.ok(partial[0].issues.some(issue => /memory budget/.test(issue)));
  assert.ok(partial[0].functionArguments?.some(ref => ref.name === 'target' && ref.inference?.incomplete));
  assert.equal(partial[0].references.some(ref => ref.expansion), false);
  assert.equal(analyzer.derive(raw, () => true)[0], partial[0], 'unchanged limited results reuse identity');
  const recovered = analyzer.derive(raw, () => false);
  assert.equal(recovered[0].issues.some(issue => /memory budget/.test(issue)), false);
  assert.ok(recovered[0].references.some(ref => ref.name === 'svc' && ref.expansion));
});

test('repeated ambiguous headers retain both candidates and the final local macro override', () => {
  const common = Array.from({ length: 32 }, (_, i) => '#define D' + i + ' ' + i + '\n').join('');
  const index = project({
    'a/board.h': common + '#define BOARD() board_a()\n',
    'b/board.h': common + '#define BOARD() board_b()\n',
    'main.c': '#define CALL() stale()\n' + '#include <board.h>\n'.repeat(626) +
      '#undef CALL\n#define CALL() actual()\nvoid run(void){ CALL(); BOARD(); }'
  });
  const file = index.files.get('file:///demo/main.c')!;
  assert.deepEqual(file.issues.filter(issue => /Macro include.*limit/.test(issue)), []);
  const targets = new Set(file.references.filter(r => r.callKind === 'expanded').map(r => r.name));
  assert.deepEqual(targets, new Set(['actual', 'board_a', 'board_b']));
});

test('joining ambiguous headers preserves nested include guards and guard postludes', () => {
  const guarded = '#ifndef SKIP_BOARD_H\n#define SKIP_BOARD_H\n#define PICK() skipped()\n#endif\n#define EXTRA() postlude()\n';
  const common = Array.from({ length: 32 }, (_, i) => '#define D' + i + ' ' + i + '\n').join('');
  const index = project({
    'a/board.h': '#include "guard.h"\n', 'b/board.h': '#include "guard.h"\n',
    'a/guard.h': guarded, 'b/guard.h': guarded,
    'a/other.h': common, 'b/other.h': common,
    'main.c': '#define SKIP_BOARD_H\n#define PICK() correct()\n#include <board.h>\n' +
      '#include <other.h>\n'.repeat(626) + 'void run(void){ PICK(); EXTRA(); }'
  });
  const file = index.files.get('file:///demo/main.c')!;
  assert.deepEqual(file.issues.filter(issue => /Macro include.*limit/.test(issue)), []);
  const targets = new Set(file.references.filter(r => r.callKind === 'expanded').map(r => r.name));
  assert.deepEqual(targets, new Set(['correct', 'postlude']));
});

test('include traversal is bounded even when repeated headers produce no macro events', () => {
  const sources: Record<string, string> = { 'main.c': '#include "h18.h"\nvoid target(void){} void run(void){target();}', 'h0.h': '' };
  for (let n = 1; n <= 18; n++) sources[`h${n}.h`] = `#include "h${n-1}.h"\n#include "h${n-1}.h"\n`;
  const index = project(sources), file = index.files.get('file:///demo/main.c')!;
  assert.ok(file.issues.some(issue => /Macro include.*limit/.test(issue)));
  const target = calls(index).find(group => group.name === 'target'); assert.ok(target);
  assert.ok(target.sites.every(site => site.ambiguous && site.inference?.incomplete));
});

test('a true event overflow keeps the original call incomplete instead of expanding a stale definition', () => {
  const index = project({
    'only.h': Array.from({ length: 40 }, (_, i) => '#define D' + i + ' ' + i + '\n').join(''),
    'main.c': '#define CALL() stale()\n' + '#include "only.h"\n'.repeat(1001) +
      '#undef CALL\n#define CALL() actual()\nvoid run(void){ CALL(); }'
  });
  const file = index.files.get('file:///demo/main.c')!;
  assert.ok(file.issues.includes('Macro include/event limit reached'));
  assert.ok(file.references.some(r => r.name === 'CALL' && r.inference?.incomplete));
  assert.ok(!file.references.some(r => r.callKind === 'expanded'));
});

test('incomplete include environments retain source calls without fabricated expansions', () => {
  const sources: Record<string, string> = { 'main.c': '#define CALL() stale_target()\n#include "h18.h"\n#undef CALL\n#define CALL() actual_target()\nvoid stale_target(void){}void actual_target(void){}void run(void){CALL();}', 'h0.h': '' };
  for (let n = 1; n <= 18; n++) sources[`h${n}.h`] = `#include "h${n-1}.h"\n#include "h${n-1}.h"\n`;
  const index = project(sources), file = index.files.get('file:///demo/main.c')!;
  assert.ok(file.issues.some(issue => /Macro include.*limit/.test(issue)));
  assert.equal(file.references.some(ref => ref.expansion), false);
  assert.ok(file.references.some(ref => ref.name === 'CALL' && ref.kind === 'call' && ref.inference?.incomplete));
});

test('limited include results reuse cache identity and recover after header edits', () => {
  const sources: Record<string, string> = { 'main.c': '#define CALL() target()\n#include "h18.h"\nvoid target(void){}void run(void){CALL();}', 'h0.h': '' };
  for (let n = 1; n <= 18; n++) sources[`h${n}.h`] = `#include "h${n-1}.h"\n#include "h${n-1}.h"\n`;
  const raw = Object.entries(sources).map(([name, text]) => analyzer.analyze('file:///demo/' + name, text));
  const limited = analyzer.derive(raw);
  assert.ok(limited[0].issues.some(issue => /Macro include.*limit/.test(issue)));
  assert.equal(analyzer.derive(raw)[0], limited[0]);
  const edited = raw.map(file => file.uri.endsWith('/h18.h') ? analyzer.analyze(file.uri, '') : file);
  const recovered = analyzer.derive(edited)[0];
  assert.equal(recovered.issues.some(issue => /Macro include.*limit/.test(issue)), false);
  assert.ok(recovered.references.some(ref => ref.name === 'target' && ref.expansion));
});

test('a definition beyond the include depth cannot leave an earlier expansion in the index', () => {
  const sources: Record<string, string> = { 'main.c': '#define CALL() stale()\n#include "h1.h"\nvoid run(void){CALL();}' };
  for (let n = 1; n <= 65; n++) sources[`h${n}.h`] = `#include "h${n+1}.h"\n`;
  sources['h66.h'] = '';
  const raw = Object.entries(sources).map(([name, text]) => analyzer.analyze('file:///demo/' + name, text));
  const callsIn = () => analyzer.derive(raw)[0].references.filter(r => r.kind === 'call');
  assert.ok(callsIn().some(r => r.name === 'stale' && r.callKind === 'expanded'));
  raw[66] = analyzer.analyze(raw[66].uri, '#undef CALL\n#define CALL() actual()');
  const limited = callsIn();
  assert.ok(!limited.some(r => r.callKind === 'expanded'));
  assert.ok(limited.some(r => r.name === 'CALL' && r.inference?.incomplete));
  raw[63] = analyzer.analyze(raw[63].uri, '#undef CALL\n#define CALL() actual()');
  assert.ok(callsIn().some(r => r.name === 'actual' && r.callKind === 'expanded'));
});

test('existing include-depth limits preserve previously supported macro expansions', () => {
  const sources: Record<string, string> = { 'main.c': '#define CALL() target()\n#include "h65.h"\nvoid target(void){}void run(void){CALL();}', 'h0.h': '' };
  for (let n = 1; n <= 65; n++) sources[`h${n}.h`] = `#include "h${n-1}.h"\n`;
  const index = project(sources), file = index.files.get('file:///demo/main.c')!;
  assert.ok(file.issues.some(issue => /Macro include\/event limit/.test(issue)));
  assert.ok(calls(index).some(group => group.name === 'target' && group.callKind === 'expanded'));
});

test('source sorting interleaves expanded, direct and inferred calls at their original sites', () => {
  const source = '#define EARLY() zulu()\ntypedef void (*CB)(void); void alpha(void){} void beta(void){} void zulu(void){} void run(void){EARLY();beta();CB cb=alpha;cb();zulu();EARLY();}';
  const index = project({ 'main.c': source });
  const run = index.symbols().find(s => s.name === 'run')!;
  const groups = index.relations(run.id, 'callees', 'all', 'source');
  assert.deepEqual(groups.map(g => g.name), ['zulu', 'beta', 'alpha']);
  assert.deepEqual(groups[0].sites.map(s => s.location.start), [source.indexOf('EARLY();'), source.indexOf('zulu();'), source.lastIndexOf('EARLY();')]);
  assert.equal(groups[2].callKind, 'inferred');
});

test('macro expansion creates outgoing and incoming calls at the original invocation', () => {
  const source = '#define CALL(x) foo(x)\nvoid foo(int x){} void run(void){CALL(1);}';
  const index = project({ 'main.c': source });
  const call = calls(index).find(g => g.name === 'foo')!;
  assert.ok(call); assert.equal(call.callKind, 'expanded');
  assert.equal(call.sites[0].location.start, source.indexOf('CALL(1)'));
  assert.equal(call.sites[0].expansion!.chain[0].name, 'CALL');
  assert.equal(index.relations(call.symbol!.id, 'callers')[0].name, 'run');
});
test('nested macros, aliases and repeated invocation sites expand without duplicate raw calls', () => {
  const source = '#define INNER(x) foo(x)\n#define OUTER(x) INNER(x)\n#define ALIAS OUTER\nvoid foo(int x){} void run(void){ALIAS(1);OUTER(2);}';
  const index = project({ 'main.c': source });
  const call = calls(index).find(g => g.name === 'foo')!;
  assert.equal(call.sites.length, 2);
  assert.equal(call.sites[0].expansion!.chain.map(s => s.name).join(' → '), 'ALIAS → OUTER → INNER');
});
test('discarded, stringized and unevaluated macro arguments are not executed calls', () => {
  const source = '#define IGNORE(x) 0\n#define STR(x) #x\n#define SIZE(x) sizeof(x)\n#define EXEC(x) sink(x)\nvoid foo(void){} void sink(int x){} void run(void){IGNORE(foo());STR(foo());SIZE(foo());EXEC(foo());}';
  const index = project({ 'main.c': source });
  const call = calls(index).find(g => g.name === 'foo')!;
  assert.equal(call.sites.length, 1);
  assert.equal(call.sites[0].location.start, source.lastIndexOf('foo()'));
  assert.ok(calls(index).some(g => g.name === 'sink'));
});

test('token pasting, stringizing, variadics and nested argument prescan follow C token rules', () => {
  const source = '#define CAT(a,b) a##b\n#define CALL(n, ...) CAT(do_,n)(__VA_ARGS__)\n#define LOG(...) sink(0 __VA_OPT__(,) __VA_ARGS__)\nvoid do_work(int x){} void sink(int x,...){} void run(void){CALL(work,1);LOG();LOG(2,3);}';
  const index = project({ 'main.c': source });
  assert.ok(calls(index).some(g => g.name === 'do_work'));
  assert.equal(calls(index).find(g => g.name === 'sink')!.sites.length, 2);
});
test('header definitions, undef and redefinitions obey source order', () => {
  const source = '#include "api.h"\nvoid run(void){CALL();}\n#undef CALL\n#define CALL() bar()\nvoid second(void){CALL();}';
  const index = project({ 'main.c': source, 'api.h': '#include "types.h"', 'types.h': '#define CALL() foo()\nvoid foo(void){} void bar(void){}' });
  assert.deepEqual(calls(index).map(g => g.name), ['foo']);
  assert.deepEqual(calls(index, 'second').map(g => g.name), ['bar']);
  const before = project({ 'main.c': 'void foo(void){} void run(void){CALL();}\n#define CALL() foo()' });
  assert.equal(calls(before).some(g => g.name === 'foo'), false);
});
test('multiline macros parse statements without inventing prototype or sizeof calls', () => {
  const source = '#define CALL() do { \\\n void declared(void); \\\n foo(); sizeof(hidden()); \\\n } while(0)\nvoid foo(void){} void run(void){CALL();}';
  const index = project({ 'main.c': source });
  assert.deepEqual(calls(index).map(g => g.name), ['foo']);
});
test('unknown macro branches remain candidates and inactive branches stay excluded', () => {
  const source = '#if BOARD\n#define CALL() foo()\n#else\n#define CALL() bar()\n#endif\nvoid foo(void){} void bar(void){} void run(void){CALL();\n#if 0\nCALL();hidden();\n#endif\n}';
  const index = project({ 'main.c': source });
  const known = calls(index).filter(g => ['foo','bar'].includes(g.name));
  assert.deepEqual(known.map(g => g.name).sort(), ['bar', 'foo']);
  assert.ok(known.every(g => g.sites.length === 1 && g.sites[0].conditions.length));
  assert.equal(calls(index).some(g => g.name === 'hidden'), false);
});
test('macro arguments retain nested comma expressions and comments or string literals do not call', () => {
  const source = '#define CALL(x) foo(x)\n#define TEXT "fake()" /* ghost() */\nvoid foo(int x){} void nested(int a,int b){} void run(void){CALL((nested(1,2),3));TEXT;}';
  const index = project({ 'main.c': source });
  assert.deepEqual(calls(index).map(g => g.name), ['foo','nested']);
});
test('self-recursive and mutually recursive macros terminate with explicit leaves', () => {
  const source = '#define A() B()\n#define B() A()\nvoid run(void){A();}';
  const index = project({ 'main.c': source });
  assert.equal(calls(index).length, 1);
  assert.equal(calls(index)[0].callKind, 'unresolved');
  assert.ok(calls(index)[0].sites[0].expansion);
});
test('re-derivation reflects header edits and removals without stale expanded targets', () => {
  const main = analyzer.analyze('file:///demo/main.c', '#include "api.h"\nvoid foo(void){} void bar(void){} void run(void){CALL();}');
  for (const name of ['foo','bar']) {
    const header = analyzer.analyze('file:///demo/api.h', `#define CALL() ${name}()`);
    const value = new RelationIndex(); for (const file of analyzer.derive([main, header])) value.update(file);
    assert.deepEqual(calls(value).map(g => g.name), [name]);
  }
  const value = new RelationIndex(); for (const file of analyzer.derive([main])) value.update(file);
  assert.equal(calls(value).some(g => ['foo','bar'].includes(g.name)), false);
});
test('ordinary include guards do not create exponential undefined macro alternatives', () => {
  const defines = Array.from({length: 8}, (_, n) => `#define M${n}() foo()`).join('\n');
  const source = '#include "api.h"\nvoid foo(void){} void run(void){' + Array.from({length: 8}, (_, n) => `M${n}();`).join('') + '}';
  const index = project({ 'main.c': source, 'api.h': '#ifndef API_H\n#define API_H\n' + defines + '\n#endif' });
  assert.equal(calls(index).find(g => g.name === 'foo')!.sites.length, 8);
  assert.ok([...index.files.values()].every(file => !file.issues.some(issue => /alternative limit/.test(issue))));
});

test('negated defined header guards skip the prefix but retain the postlude', () => {
  for (const directive of ['#if !defined CFG_H', '#if !defined(CFG_H)', '# if (! defined (CFG_H)) /* guard */', '#if !(defined CFG_H)']) {
    const source = '#include "cfg.h"\n#undef PICK\n#define PICK() replacement()\n#undef TAIL\n#include "cfg.h"\n' +
      'void run(void){PICK();TAIL();}';
    const header = directive + '\n#define CFG_H\n#define PICK() original()\n#endif\n#define TAIL() last()\n';
    const index = project({'main.c': source, 'cfg.h': header});
    assert.deepEqual(calls(index).map(group => group.name).sort(), ['last', 'replacement'], directive);
  }
});

test('only the outer header guard is stripped when a nested condition has the same spelling', () => {
  const header = '#if !defined H\n#define H\n#define PICK() first()\n#if !defined H\n#define PICK() other()\n#endif\n#endif\n';
  const index = project({'main.c': '#include "cfg.h"\nvoid run(void){PICK();}', 'cfg.h': header});
  assert.ok(calls(index).some(g => g.name === 'first'));
  assert.ok(calls(index).filter(g => g.name === 'other').every(g => g.sites.every(site => site.conditions.length)));
});

test('compound guard expressions and alternate bodies remain conditional', () => {
  for (const text of ['#if !defined CFG_H && FEATURE\n#define CFG_H\n#endif',
    '#if !defined(CFG_H)\n#define CFG_H\n#else\n#define EXTRA\n#endif',
    '#if !defined(OTHER)\n#define CFG_H\n#endif']) {
    assert.equal(analyzer.analyze('file:///demo/cfg.h', text).guard, undefined, text);
  }
});

test('a guard established on the current branch survives nested repeats without exhausting the event budget', () => {
  const body = Array.from({length: 96}, (_, n) => `#if OPT_${n}\n#define KEY_${n} 1\n#endif\n`).join('');
  const source = '#ifdef FEATURE\n#include "cfg.h"\n#undef PICK\n#define PICK() replacement()\n#if INNER\n' +
    '#include "cfg.h"\n'.repeat(420) + '#endif\n#endif\nvoid run(void){PICK();}';
  const index = project({'main.c': source, 'cfg.h': '#ifndef CFG_H\n#define CFG_H\n#define PICK() stale()\n' + body + '#endif\n'});
  const file = index.files.get('file:///demo/main.c')!;
  assert.deepEqual(file.issues.filter(issue => /Macro .*limit/.test(issue)), []);
  assert.deepEqual(calls(index).map(g => g.name).filter(name => name !== 'PICK'), ['replacement']);
});

test('a conditional guard does not suppress the other branch or reentry after a nested undef', () => {
  const header = '#if !defined CFG_H\n#define CFG_H\n#undef PICK\n#define PICK() from_header()\n#endif\n';
  for (const reset of ['#else', '#include "reset.h"']) {
    const source = '#ifdef FEATURE\n#include "cfg.h"\n#undef PICK\n#define PICK() local()\n' + reset +
      '\n#include "cfg.h"\n#endif\nvoid run(void){PICK();}';
    const index = project({'main.c': source, 'cfg.h': header, 'reset.h': '#if RESET\n# undef CFG_H // reopen\n#endif\n'});
    assert.deepEqual(calls(index).map(g => g.name).filter(name => name !== 'PICK').sort(), ['from_header', 'local'], reset);
  }
});

test('guard proofs distinguish conditions that differ after a line continuation', () => {
  for (const newline of ['\n', '\r\n']) {
    const include = (flag: string) => '#if FEATURE && \\' + newline + flag + '\n#include "cfg.h"\n#endif\n';
    const source = include('A') + '#undef PICK\n#define PICK() local()\n' + include('B') + 'void run(void){PICK();}';
    const header = '#if !defined \\' + newline + '(CFG_H)\n#define CFG_H\n#undef PICK\n#define PICK() from_header()\n#endif\n';
    const index = project({'main.c': source, 'cfg.h': header});
    assert.deepEqual(calls(index).map(g => g.name).sort(), ['from_header', 'local']);
  }
});

test('joined header candidates preserve a defined guard unless a candidate can undefine it', () => {
  const filler = Array.from({length: 1025}, (_, n) => `#define FILL_${n} 1\n`).join('');
  const source = '#include "cfg.h"\n#include <board.h>\n#undef PICK\n#define PICK() local()\n#include "cfg.h"\nvoid run(void){PICK();}';
  for (const reset of [false, true]) {
    const index = project({'main.c': source, 'cfg.h': '#ifndef CFG_H\n#define CFG_H\n#define PICK() from_header()\n#endif\n',
      'a/board.h': filler + '#include "../cfg.h"\n', 'b/board.h': reset ? '#undef CFG_H\n' : ''});
    assert.deepEqual(calls(index).map(g => g.name).filter(name => name !== 'PICK').sort(),
      reset ? ['from_header', 'local'] : ['local']);
  }
});

test('a guarded header prefix is included once while its unguarded postlude runs again', () => {
  const header = '#ifndef CFG_H\n#define CFG_H\n#if BOARD\n#define PICK() first()\n#else\n#define PICK() second()\n#endif\n#endif\n#undef TAIL\n#define TAIL() last()\n';
  const source = '#include "cfg.h"\n' + '#include "cfg.h"\n'.repeat(12) +
    'void first(void){}void second(void){}void last(void){}void run(void){PICK();TAIL();}';
  const index = project({'main.c':source,'cfg.h':header});
  assert.deepEqual(calls(index).map(group=>group.name).sort(),['first','last','second']);
  assert.ok([...index.files.values()].every(file=>!file.issues.some(issue=>/limit/.test(issue))));
  const main = [...index.files.values()].find(file=>file.uri.endsWith('/main.c'))!;
  assert.equal(main.programs?.filter(program=>program.id===main.symbols.find(symbol=>symbol.name==='run')?.id).length,2);
});

test('a matching guard condition in the postlude is not stripped with the guarded prefix',()=>{
  const index=project({'main.c':'#include "cfg.h"\nvoid target(void){}void run(void){TAIL();}',
    'cfg.h':'#ifndef CFG_H\n#define CFG_H\n#endif\n#ifndef CFG_H\n#define TAIL() target()\n#endif\n'});
  const target=calls(index).find(group=>group.name==='target')!;
  assert.ok(target.sites.some(site=>site.conditions.includes('#ifndef CFG_H')));
});

for(const [label,reset,expected] of [
  ['conditional reset','#if RESET\n#undef CFG_H\n#endif\n',['first','second']],
  ['unconditional reset','#undef CFG_H\n',['first']],
  ['spaced reset with line comment','# undef CFG_H // reopen\n',['first']],
  ['continued reset with line comment','# undef CFG_\\\r\nH // reopen\r\n',['first']],
  ['reset then unconditional definition','#if RESET\n#undef CFG_H\n#endif\n#define CFG_H\n',['second']],
  ['definition of an already active guard','#if RESET\n#define CFG_H\n#endif\n',['second']],
  ['no reset','',['second']]
] as const)test(`guard re-entry preserves callback targets after ${label}`,()=>{
  const source='#include "cfg.h"\n#undef PICK\n#define PICK second\n#include "cfg.h"\n'+
    'typedef void(*CB)(void);void first(void){}void second(void){}void run(void){CB cb=PICK;cb();}';
  const header='#ifndef CFG_H\n#define CFG_H\n#undef PICK\n#define PICK first\n#endif\n'+reset;
  const index=project({'main.c':source,'cfg.h':header});
  assert.deepEqual(calls(index).filter(group=>group.callKind==='inferred').map(group=>group.name).sort(),expected);
  assert.ok([...index.files.values()].every(file=>!file.issues.some(issue=>/limit|cancelled/.test(issue))));
});

test('conditional guard re-entry is stable when warm and invalidates after header edits',()=>{
  const source='#include "cfg.h"\n#undef PICK\n#define PICK second\n#include "cfg.h"\n'+
    'typedef void(*CB)(void);void first(void){}void second(void){}void run(void){CB cb=PICK;cb();}';
  const header='#ifndef CFG_H\n#define CFG_H\n#undef PICK\n#define PICK first\n#endif\n#if RESET\n#undef CFG_H\n#endif\n';
  const main=analyzer.analyze('file:///warm-guards/main.c',source),initial=analyzer.analyze('file:///warm-guards/cfg.h',header);
  const targets=(files:ReturnType<typeof analyzer.derive>)=>files[0].references.filter(ref=>ref.callKind==='inferred').map(ref=>ref.name).sort();
  const cold=analyzer.derive([main,initial]),warm=analyzer.derive([main,initial]);
  assert.deepEqual(targets(cold),['first','second']);assert.equal(warm[0],cold[0]);
  for(const [reset,expected] of [['1',['first']],['0',['second']],['RESET',['first','second']]] as const){
    const changed=analyzer.analyze(initial.uri,header.replace('#if RESET',`#if ${reset}`));
    assert.deepEqual(targets(analyzer.derive([main,changed])),expected);
  }
});

test('a conditional guard definition before inclusion preserves the skipped prefix path',()=>{
  const source='#define PICK second\n#if FEATURE\n#define CFG_H\n#endif\n#include "cfg.h"\n'+
    'typedef void(*CB)(void);void first(void){}void second(void){}void run(void){CB cb=PICK;cb();}';
  const index=project({'main.c':source,'cfg.h':'#ifndef CFG_H\n#define CFG_H\n#undef PICK\n#define PICK first\n#endif\n'});
  assert.deepEqual(calls(index).filter(group=>group.callKind==='inferred').map(group=>group.name).sort(),['first','second']);
});
test('effective direct calls are not duplicated in References after unrelated macro expansion', () => {
  const source = '#define VALUE 1\nvoid foo(void){} void run(void){int x=VALUE;foo();}';
  const index = project({ 'main.c': source });
  const foo = index.symbols().find(s => s.name === 'foo' && s.definition)!;
  assert.equal(index.relations(foo.id, 'references')[0].sites.length, 1);
});
test('GNU variadic comma removal and exponential numeric literals remain valid expanded C', () => {
  const source = '#define LOG(fmt, ...) sink(fmt, ##__VA_ARGS__)\nvoid sink(int x,...){} void run(void){LOG(1);LOG(2,1e+3);}';
  const index = project({ 'main.c': source });
  assert.equal(calls(index).find(g => g.name === 'sink')!.sites.length, 2);
  assert.equal(index.files.get('file:///demo/main.c')!.issues.length, 0);
});
test('spliced strings containing a hash are not mistaken for directives', () => {
  const source = '#define CALL() foo()\nvoid foo(void){} void run(void){char *s="abc\\\n#fake()";CALL();}';
  const index = project({ 'main.c': source });
  assert.deepEqual(calls(index).map(g => g.name), ['foo']);
  assert.equal(index.files.get('file:///demo/main.c')!.issues.length, 0);
});
test('unchanged translation units reuse derived results when an unrelated file changes', () => {
  const main = analyzer.analyze('file:///demo/main.c', '#include "api.h"\nvoid foo(void){} void run(void){CALL();}');
  const header = analyzer.analyze('file:///demo/api.h', '#define CALL() foo()');
  const first = analyzer.derive([main, header, analyzer.analyze('file:///demo/other.c', 'void unrelated(void){}')]);
  const next = analyzer.derive([main, header, analyzer.analyze('file:///demo/other.c', 'void unrelated(void){missing();}')]);
  assert.equal(next[0], first[0]);
});
test('undefined and not-yet-defined macros do not mask real functions or become active leaves', () => {
  const source = '#define CALL foo\n#undef CALL\nvoid CALL(void){} void run(void){CALL();LATER();}\n#define LATER() foo()';
  const index = project({ 'main.c': source });
  assert.deepEqual(calls(index).map(g => [g.name,g.callKind]), [['CALL','direct'], ['LATER','unresolved']]);
});
test('unrelated translation-unit macro definitions do not resolve another files calls', () => {
  const index = project({ 'main.c': 'void run(void){OTHER();}', 'other.c': '#define OTHER() foo()\n' });
  assert.deepEqual(calls(index).map(g => [g.name,g.callKind]), [['OTHER','unresolved']]);
});
test('self-wrapping macros call the real same-named function after rescan suppression', () => {
  const source = 'void foo(int x){}\n#define foo(x) foo(x)\nvoid run(void){foo(1);}';
  const index = project({ 'main.c': source });
  assert.deepEqual(calls(index).map(g => [g.name,g.callKind]), [['foo','expanded']]);
});
test('source selection retains conditional macro definitions even when an unexpanded alternative remains', () => {
  const source = '#if BOARD\n#include "a.h"\n#else\n#include "b.h"\n#endif\nvoid run(void){READY();}';
  const index = project({ 'main.c': source, 'a.h': '#define READY() 1', 'b.h': '#define READY() 2' });
  assert.equal(index.resolveAt('file:///demo/main.c', source.indexOf('READY()')).length, 2);
});
test('bounded expansion reports a limit instead of silently claiming all targets', () => {
  const definitions = Array.from({length: 36}, (_, n) => `#define A${n}() ${n === 35 ? 'foo()' : `A${n + 1}()`}`).join('\n');
  const index = project({ 'main.c': definitions + '\nvoid foo(void){} void run(void){A0();}' });
  assert.ok(index.files.get('file:///demo/main.c')!.issues.some(issue => /Macro expansion limit/.test(issue)));
  assert.equal(calls(index).some(g => g.name === 'foo'), false);
});

test('duplicate expansion paths compare changed tokens without serializing the common tail', () => {
  const tokens = tokenizeC('ALIAS + tail', locationIn('ALIAS + tail', 'file:///main.c'));
  let reads = 0;
  const at = tokens[2].location;
  Object.defineProperty(tokens[2], 'location', { enumerable: true, get: () => { reads++; return at; } });
  const macro = { name: 'ALIAS', location: tokens[0].location, body: 'target', conditions: [] };
  const variants = new MacroExpander(name => name === 'ALIAS' ? [macro, macro, { ...macro, body: 'other' }].map(macro => ({ macro, branches: [] })) : []).expand(tokens);
  assert.deepEqual(variants.map(v => v.tokens[0].text).sort(), ['other', 'target']);
  assert.equal(reads, 2, 'only the two remaining variants look up the tail');
});

test('guarded register blocks do not tokenize unused bodies for each translation unit', () => {
  const defs = Array.from({ length: 1400 }, (_, i) => `#define REG_${i} (${i}U << SHIFT)`).join('\n');
  const device = analyzer.analyze('file:///device.h',
    `#ifndef DEVICE_H\n#define DEVICE_H\n${defs}\n#define TARGET_7() hit()\n#endif\n`);
  let reads = 0;
  for (const event of device.preprocessor!) if (event.kind === 'define' && event.macro.name.startsWith('REG_')) {
    const body = event.macro.body;
    Object.defineProperty(event.macro, 'body', { enumerable: true, get() { reads++; return body; } });
  }
  const files = Array.from({ length: 4 }, (_, n) => analyzer.analyze(`file:///app${n}.c`,
    '#include "device.h"\n#define RUN(n) TARGET_##n()\nvoid hit(void){} void start(void){RUN(7);}'));
  for (const file of analyzer.expand([device, ...files]).slice(1))
    assert.ok(file.references.some(r => r.name === 'hit' && r.callKind === 'expanded'));
  assert.equal(reads, 0);
});

test('repeated unguarded conditional tables preserve ordered writes, token pasting and branch pairs', () => {
  const table = '#include "config.h"\n' +
    Array.from({length: 4096}, (_, n) => `#if OPT_${n}\n#define KEY_${n} 1\n#endif\n`).join('') +
    '#undef A\n#undef B\n#if MODE\n#define A a\n#define B 1\n#else\n#define A b\n#define B 2\n#endif\n';
  const source = '#include <external.h>\n#define PASTE_(a,b) a##b\n#define PASTE(a,b) PASTE_(a,b)\n' +
    '#include "table.h"\n'.repeat(10) + '#undef A\n#define A local\nvoid first(void){PASTE(A,B)();}\n' +
    '#include "table.h"\nvoid run(void){PASTE(A,B)();}';
  const index = project({'main.c': source, 'table.h': table, 'config.h': '#pragma once\n'});
  const file = index.files.get('file:///demo/main.c')!;
  assert.deepEqual(file.issues.filter(issue => /Macro .*limit/.test(issue)), []);
  assert.deepEqual(calls(index, 'first').map(g => g.name).sort(), ['local1', 'local2']);
  assert.deepEqual(calls(index).map(g => g.name).sort(), ['a1', 'b2']);
});

test('reopened guarded tables keep branch pairs and the unguarded postlude without replaying unrelated definitions', () => {
  const filler = Array.from({ length: 160 }, (_, i) => `#if FLAG_${i}\n#define D_${i} 1\n#endif\n`).join('');
  const table = '#ifndef TABLE_H\n#define TABLE_H\n#include <external.h>\n' + filler +
    '#if MODE\n#define A left\n#define B 1\n#else\n#define A right\n#define B 2\n#endif\n#endif\n#undef TAIL\n#define TAIL() tail()\n';
  const source = '#define CAT_(a,b) a##b\n#define CAT(a,b) CAT_(a,b)\n' +
    '#undef TABLE_H\n#include "table.h"\n'.repeat(260) +
    '#undef TAIL\n#define TAIL() stale()\n#include "table.h"\nvoid run(void){CAT(A,B)();TAIL();}';
  const index = project({'main.c': source, 'table.h': table});
  assert.deepEqual(index.files.get('file:///demo/main.c')!.issues.filter(issue => /Macro .*limit/.test(issue)), []);
  assert.deepEqual(calls(index).map(group => group.name).sort(), ['left1', 'right2', 'tail']);
});

for (const call of ['CAT', 'FORWARD', 'ALIASED']) test(`a pasted call keeps its selected branch during rescan via ${call}`, () => {
  const definitions = '#if FEATURE\n#define A left\n#define B 1\n#define left1() yes()\n#define right2() impossible1()\n' +
    '#else\n#define A right\n#define B 2\n#define left1() impossible2()\n#define right2() no()\n#endif\n';
  const filler = Array.from({ length: 40 }, (_, i) => `#define D_${i} 0\n`).join('');
  const source = '#include "options.h"\n' + filler +
    '#define CAT_(a,b) a##b\n#define CAT(a,b) CAT_(a,b)\n#define FORWARD(a,b) CAT(a,b)\n' +
    '#define ALIAS CAT_\n#define ALIASED(a,b) ALIAS(a,b)\n' +
    `void run(void){${call}(A,B)();}`;
  const index = project({'main.c': source, 'options.h': definitions});
  const main = index.files.get('file:///demo/main.c')!;
  assert.deepEqual(main.issues, []);
  assert.deepEqual(calls(index).map(group => group.name).sort(), ['no', 'yes']);
});

test('forwarded arguments stop at cyclic object aliases', () => {
  const filler = Array.from({ length: 40 }, (_, i) => `#define D_${i} 0\n`).join('');
  const source = '#include "options.h"\n' + filler +
    '#define FIRST SECOND\n#define SECOND FIRST\n#define RUN(x) FIRST(x)\nvoid run(void){RUN(A);done();}';
  const index = project({'main.c': source, 'options.h': '#define A 1\n'});
  assert.deepEqual(index.files.get('file:///demo/main.c')!.issues, []);
  assert.ok(calls(index).some(group => group.name === 'done'));
});

test('repeated calls of the selected macro result reuse one branch decision', () => {
  const header = '#if TEST\n#define PICK() one\n#else\n#define PICK() two\n#endif\nvoid one(void){}void two(void){}';
  const filler = Array.from({ length: 40 }, (_, i) => `#define D_${i} 0\n`).join('');
  const source = '#include "options.h"\n' + filler + 'void run(void){' + 'PICK()();'.repeat(33) + '}';
  const index = project({'main.c': source, 'options.h': header});
  assert.deepEqual(index.files.get('file:///demo/main.c')!.issues, []);
  assert.deepEqual(calls(index).map(group => [group.name, group.sites.length]).sort(), [['one', 33], ['two', 33]]);
});

test('identical branches in forwarded token-paste arguments do not consume independent alternatives', () => {
  const definitions = Array.from({ length: 6 }, (_, i) =>
    `#if TEST_${i}\n#define B_${i} 1\n#else\n#define B_${i} 1\n#endif\n`).join('');
  const filler = Array.from({ length: 40 }, (_, i) => `#define D_${i} 0\n`).join('');
  const source = '#include "options.h"\n' + filler +
    '#define CAT_(a,b,c,d,e,f) target_##a##b##c##d##e##f\n#define CAT(a,b,c,d,e,f) CAT_(a,b,c,d,e,f)\n' +
    'void run(void){CAT(B_0,B_1,B_2,B_3,B_4,B_5)();}';
  const index = project({'main.c': source, 'options.h': definitions});
  const main = index.files.get('file:///demo/main.c')!;
  assert.deepEqual(main.issues.filter(issue => /Macro .*limit/.test(issue)), []);
  assert.deepEqual(main.references.filter(ref => ref.kind === 'call').map(ref => ref.name), ['target_111111']);
});

test('stringifying an assertion does not require a separate candidate for each optional constant', () => {
  const definitions = Array.from({ length: 6 }, (_, i) => `#if TEST_${i}\n#define B_${i} 1\n#endif\n`).join('');
  const filler = Array.from({ length: 40 }, (_, i) => `#define D_${i} 0\n`).join('');
  const source = '#include "options.h"\n' + filler +
    '#define STR(x) #x\n#define CHECK(x) do {if (!(x)) log_error(STR(x));} while(0)\n' +
    'void run(void){CHECK(B_0+B_1+B_2+B_3+B_4+B_5);}';
  const index = project({'main.c': source, 'options.h': definitions});
  const main = index.files.get('file:///demo/main.c')!;
  assert.deepEqual(main.issues.filter(issue => /Macro .*limit/.test(issue)), []);
  assert.ok(main.references.some(ref => ref.kind === 'call' && ref.name === 'log_error'));
});

test('a pasted callee name does not force alternatives for its ordinary argument', () => {
  const definitions = Array.from({ length: 6 }, (_, i) => `#if TEST_${i}\n#define B_${i} 1\n#endif\n`).join('');
  const filler = Array.from({ length: 40 }, (_, i) => `#define D_${i} 0\n`).join('');
  const source = '#include "options.h"\n' + filler +
    '#define INVOKE(name,param) Call_##name(param)\n#define RUN(x) INVOKE(handler,x)\n' +
    'void run(void){RUN(B_0+B_1+B_2+B_3+B_4+B_5);}';
  const index = project({'main.c': source, 'options.h': definitions});
  const main = index.files.get('file:///demo/main.c')!;
  assert.deepEqual(main.issues, []);
  assert.ok(main.references.some(ref => ref.kind === 'call' && ref.name === 'Call_handler'));
});

test('a conditional table tail cannot re-enable an arm excluded before the last include', () => {
  const table = '#if FEATURE\n#include <external.h>\n#else\n#define PICK() impossible()\n#endif\n' +
    Array.from({length: 1024}, (_, n) => `#define KEY_${n} 1\n`).join('');
  const source = '#define PICK() right()\n#if FEATURE\n#include "table.h"\n#endif\nvoid run(void){PICK();}';
  assert.deepEqual(calls(project({'main.c': source, 'table.h': table})).map(g => g.name), ['right']);
});

test('deferred conditional tables still bound replay of a heavily written name', () => {
  const source = '#include <external.h>\n' + '#include "table.h"\n'.repeat(40) + 'void run(void){PICK();}';
  const table = '#if OPT\n' + '#undef PICK\n#define PICK() stale()\n'.repeat(512) + '#endif\n';
  const main = analyzer.analyze('file:///demo/main.c', source);
  const [result] = analyzer.expand([main, analyzer.analyze('file:///demo/table.h', table)]);
  assert.ok(result.issues.some(issue => /Macro .*limit/.test(issue)));
  assert.ok(result.references.some(r => r.kind === 'call' && r.name === 'PICK' && r.inference?.incomplete));
  assert.ok(result.references.every(r => r.name !== 'stale'));
});

test('a large register block keeps later definitions and token-pasted callees', async () => {
  const parser = analyzer;
  const regs = parser.analyze('file:///regs.h', '#define REG_0 0\n#define CB_1() target()\n');
  const first = regs.preprocessor![0];
  assert.equal(first.kind,'define');
  regs.preprocessor = [...Array.from({length: 40001}, (_, n) => ({ ...first, macro: {...first.macro, name: 'REG_' + n} })),regs.preprocessor![1]];
  const file = parser.analyze('file:///run.c', '#include "regs.h"\n#define CALL(n) CB_##n()\nvoid target(void){} void run(void){CALL(1);}');
  const [result] = parser.derive([file, regs]);
  assert.ok(result.references.some(r => r.name === 'target' && r.callKind === 'expanded'));
  assert.deepEqual(result.issues, []);
});

test('leading pragma once prevents repeated visits and preserves ordered overrides', async () => {
  const parser = analyzer;
  const src = parser.analyze('file:///main.c', '#include "a.h"\n#undef CALL\n#define CALL() right()\n#include "a.h"\nvoid wrong(void){}void right(void){}void run(void){CALL();}');
  const header = parser.analyze('file:///a.h', '/* portable */\n// once\n# pragma once\n#define CALL() wrong()\n');
  const [result] = parser.derive([src,header]);
  assert.deepEqual(result.references.filter(r => r.callKind === 'expanded').map(r=>r.name), ['right']);
});

test('conditional arguments survive nested token pasting in a large header', async () => {
  const parser = analyzer;
  const file = parser.analyze('file:///use.c', '#include "cfg.h"\nvoid chip_a(void){} void chip_b(void){} void run(void){CALL(ID);}');
  const header = parser.analyze('file:///cfg.h', Array.from({length:100},(_,i)=>'#define P'+i+' 1\n').join('')+
    '#define IMPL(x) chip_##x()\n#define CALL(x) IMPL(x)\n#if BOARD\n#define ID a\n#else\n#define ID b\n#endif\n');
  const [result] = parser.derive([file,header]);
  assert.deepEqual(result.references.filter(r=>r.callKind==='expanded').map(r=>r.name).sort(), ['chip_a','chip_b']);
  assert.deepEqual(result.issues,[]);
});

test('independent calls in a compressed header keep all callees past the variant bound', () => {
  const definitions = Array.from({ length: 6 }, (_, i) =>
    '#if FEATURE' + i + '\n#define M' + i + '() a' + i + '()\n#else\n#define M' + i + '() b' + i + '()\n#endif\n').join('');
  const header = analyzer.analyze('file:///opts.h', '#define PAD 0\n'.repeat(64) + definitions);
  const caller = analyzer.analyze('file:///opt.c', '#include "opts.h"\nvoid run(void){M0();M1();M2();M3();M4();M5();}');
  const local = analyzer.analyze('file:///local.h', header.text + '\nvoid run(void){M0();M1();M2();M3();M4();M5();}');
  for (const result of [analyzer.expand([caller, header])[0], analyzer.expand([local])[0]]) {
    assert.deepEqual(result.issues, []);
    assert.deepEqual([...new Set(result.references.filter(r => r.callKind === 'expanded').map(r => r.name))].sort(),
      ['a0','a1','a2','a3','a4','a5','b0','b1','b2','b3','b4','b5']);
  }
});

test('line splicing preserves the physical start and last character of every token', () => {
  for (const newline of ['\n', '\r\n']) {
    const splice = '\\' + newline;
    const source = splice + '#define A' + splice + splice + 'B "한글"' + splice + newline + 'tail';
    const locate = locationIn(source, 'file:///splices.c');
    const tokens = tokenizeC(source, locate, true);
    const start = source.indexOf('A'), last = source.indexOf('B'), quote = source.indexOf('"');
    assert.deepEqual(tokens.map(token => token.text), ['#', 'define', 'AB', '"한글"', 'tail']);
    assert.deepEqual(tokens[2].location, locate(start, last + 1));
    assert.deepEqual(tokens[3].location, locate(quote, quote + 4));
    assert.deepEqual(tokens[4].location, locate(source.indexOf('tail'), source.length));
    assert.deepEqual(tokens.map(token => !!token.directive), [true, true, true, true, false]);
  }
});

test('initializer recovery skips the syntax tree when there is no closing directive', async () => {
  const { initializerPreprocessor } = await import('../src/initializer-preprocessor');
  const root = { get type(): string { throw new Error('unexpected AST traversal'); } } as import('web-tree-sitter').Node;
  const result = initializerPreprocessor(root, '#include "a.h"\nint a[]={1,};\n', true, () => true);
  assert.deepEqual(result, { directives: [], inactive: [], contexts: [], separators: [] });
});

test('a trailing comment on an empty macro preserves the next directive and its calls', () => {
  for (const suffix of ['', ' \t', '  ' + '\\' + '\r\n']) {
    const headerText = '#define const /* delete ANSI C keywords */' + suffix + '\r\n#define RUN() target()\r\n';
    const header = analyzer.analyze('file:///demo/empty.h', headerText);
    const macros = header.preprocessor!.flatMap(event => event.kind === 'define' ? [event.macro] : []);
    assert.deepEqual(macros.map(macro => [macro.name, macro.body.trim()]), [['const', ''], ['RUN', 'target()']]);
    assert.equal(macros[1].location.start, headerText.indexOf('RUN'));
    assert.equal(macros[1].location.line, headerText.slice(0, headerText.indexOf('RUN')).split('\n').length - 1);
    const caller = analyzer.analyze('file:///demo/use.c', '#include "empty.h"\nvoid run(void){ const int n = 0; RUN(); }');
    const expanded = analyzer.expand([header, caller])[1];
    assert.ok(expanded.references.some(ref => ref.kind === 'call' && ref.name === 'target'));
  }
});

test('a unique token-pasted signature anchors the generated name at its invocation and retains body calls', () => {
  const source = ['#define TASK(arg) static void worker_##arg(void)', 'void send(void){}',
    'TASK(rx) { send(); }', 'TASK(tx) { send(); }'].join('\n');
  const index = project({ 'main.c': source });
  for (const [name, line] of [['worker_rx', 2], ['worker_tx', 3]] as const) {
    const [symbol] = index.symbolsNamed(name);
    assert.equal(symbol?.location.line, line);
    assert.deepEqual(calls(index, name).map(g => g.name), ['send']);
  }
  const uncertain = project({ 'other.c': '#if X\n#define JOB(x) void a_##x(void)\n#else\n#define JOB(x) void b_##x(void)\n#endif\nJOB(t){}' });
  assert.equal(uncertain.symbols().filter(s => /^(a|b)_t$/.test(s.name)).length, 0);
});

test('static array macros can retain their declarator when all alignment and length choices agree on the name and type',()=>{
  const make=(right:string)=>project({'pool.c':[
    '#if PAD', '#define BUF(v, n) ALIGN(8) word v[SIZE(n)]', '#else', '#define BUF(v, n) '+right,
    '#endif','#define AREA(v, n) BUF(v,n)', 'static AREA(pool, 32);','void run(void){ use(pool); }'
  ].join('\n')});
  const index=make('word v[n]');
  const [symbol]=index.symbolsNamed('pool');
  assert.equal(symbol?.location.line,6);
  assert.equal(symbol?.kind,'variable');
  assert.equal(index.relations(symbol.id,'references')[0]?.name,'run');
  for (const declaration of ['word other[n]', 'other v[n]', 'word v(void)'])
    assert.ok(!make(declaration).symbolsNamed('pool').some(s=>s.kind==='variable' && s.definition));
});

test('a focused header resolves a file-scope array bound against the live macro at that line',async()=>{
  const uri='file:///p/size.h', source='#define WIDTH 2\nextern int a[WIDTH];\n#undef WIDTH\n#define WIDTH 5\nextern int b[WIDTH+1];\n';
  const fs={readText:async()=>undefined,list:async()=>[]};
  const unit=await normalizeCompileContext({profileId:'p',sourceUri:uri,cwdUri:'file:///p',argv:['gcc','size.h'],dialect:'posix',evidence:[]},fs);
  const {occurrences}=await preparePreprocessorContext(unit,fs,source,{workBudget:new AnalysisWorkBudget(),eligibleHeader:()=>false});
  const prepared=occurrences[0];
  const raw=analyzer.analyze(uri,source,true,undefined,{profileId:'p',unitId:unit.id,key:prepared.key,prepared,headerVisits:1});
  const index=new RelationIndex('paged');
  index.update(bindMacroReferences([raw],analyzer.analyze.bind(analyzer))[0]);
  const resolve=(offset:number)=>index.selectionAt(prepared.key,offset).candidates.map(s=>s.location.line);
  assert.deepEqual(resolve(source.indexOf('[WIDTH')+1),[0]);
  assert.deepEqual(resolve(source.lastIndexOf('[WIDTH')+1),[3]);
});
