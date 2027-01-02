import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { Node } from 'web-tree-sitter';
import { createAnalyzer } from '../src/analyzer';
import { bindIncludedFunctionTypes } from '../src/project-analysis';
import { RelationIndex } from '../src/relations';

let analyzer: Awaited<ReturnType<typeof createAnalyzer>>;
before(async () => { analyzer = await createAnalyzer(path.resolve('node_modules/web-tree-sitter/web-tree-sitter.wasm'), path.resolve('node_modules/tree-sitter-c/tree-sitter-c.wasm')); });
const parse = (text: string, uri = 'file:///demo/a.c', skip = true) => analyzer.analyze(uri, text, skip);

test('deep comma expressions reuse parent lookups when collecting references', t => {
  const length = 256;
  const pins = Array.from({ length }, (_, i) => `PIN_${i}`).join(',\n');
  const source = `#ifdef BOARD\n${pins};\n#endif\nint setting = initial_value;\nint run(void) { return sample(setting); }`;
  const parent = Object.getOwnPropertyDescriptor(Node.prototype, 'parent')!;
  let lookups = 0;
  Object.defineProperty(Node.prototype, 'parent', {
    ...parent,
    get(this: Node) { lookups++; return parent.get!.call(this); }
  });
  t.after(() => Object.defineProperty(Node.prototype, 'parent', parent));

  const file = parse(source);
  const setting = file.symbols.find(symbol => symbol.name === 'setting')!;
  const run = file.symbols.find(symbol => symbol.name === 'run')!;
  assert.equal(file.references.find(ref => ref.name === 'initial_value')?.ownerId, setting.id);
  assert.equal(file.references.find(ref => ref.kind === 'call' && ref.name === 'sample')?.functionId, run.id);
  assert.ok(!file.references.some(ref => ref.name.startsWith('PIN_')));
  assert.ok(lookups <= length * 16, `${lookups} Tree-sitter parent lookups for ${length} comma operands`);
});

test('a conditional else sharing the following statement keeps valid callback paths and locations',()=>{
  for(const condition of ['BOARD','0','1']){
    const source='typedef void(*CB)(void);void first(void){}void second(void){}void third(void){}void run(int guard){CB cb=first;\n#if '+condition+'\nif(guard){cb=second;} else\n#endif\n{cb=third;}cb();}';
    const raw=parse(source);assert.deepEqual(raw.issues,[],condition);
    const [file]=analyzer.derive([raw]);
    const calls=file.references.filter(ref=>ref.callKind==='inferred'&&ref.location.start===source.lastIndexOf('cb();'));
    assert.deepEqual([...new Set(calls.map(ref=>ref.name))].sort(),condition==='0'?['third']:['second','third']);
    assert.equal(file.text,source);
  }
});

test('alternative if headers sharing a body preserve conditional callback execution',()=>{
  for(const condition of ['BOARD','0','1']){
    const source='typedef void(*CB)(void);void first(void){}void second(void){}void run(int a,int b){CB cb=first;\n#if '+condition+'\nif(a)\n#else\nif(b)\n#endif\n{cb=second;}cb();}';
    const raw=parse(source);assert.deepEqual(raw.issues,[],condition);
    const [file]=analyzer.derive([raw]);
    assert.deepEqual([...new Set(file.references.filter(ref=>ref.callKind==='inferred'&&ref.location.start===source.lastIndexOf('cb();')).map(ref=>ref.name))].sort(),['first','second']);
  }
});

test('split if headers preserve alternative condition side effects',()=>{
  const source='typedef void(*CB)(void);void first(void){}void second(void){}static CB cb=first;int change(void){cb=second;return 1;}int check(void){return 0;}void run(void){\n#if BOARD\nif(change())\n#else\nif(check())\n#endif\ncb();}';
  const [file]=analyzer.derive([parse(source)]);
  assert.deepEqual([...new Set(file.references.filter(ref=>ref.callKind==='inferred'&&ref.location.start===source.lastIndexOf('cb();')).map(ref=>ref.name))].sort(),['first','second']);
});

test('shared if bodies and trailing C else preserve both assignments through macro expansion',()=>{
  for (const directive of ['#ifdef FEATURE', '#if 0', '#if 1']) {
    const source='#define FEATURE\n#define SET(x) cb=x\ntypedef void(*CB)(void);void first(void){}void yes(void){}void no(void){}void after(void){}void run(int a,int b){CB cb=first;\n'+directive+'\nif(a)\n#else\nif(b)\n#endif\n{SET(yes);}else{SET(no);}cb();after();}';
    const raw=parse(source); assert.deepEqual(raw.issues,[],directive);
    const [file]=analyzer.derive([raw]); assert.deepEqual(file.issues,[],directive);
    assert.deepEqual([...new Set(file.references.filter(ref=>ref.callKind==='inferred'&&ref.location.start===source.lastIndexOf('cb();')).map(ref=>ref.name))].sort(),['no','yes'],directive);
    assert.ok(file.references.some(ref=>ref.name==='after'&&ref.kind==='call'));
    const common=raw.references.filter(ref=>['yes','no'].includes(ref.name)&&ref.location.start>source.indexOf('void run'));
    assert.ok(common.length); assert.ok(common.every(ref=>!ref.conditions.length));
  }
});

test('literal elif in a split if keeps the shared macro assignments and only reachable headers', () => {
  for (const [first, second, reachable] of [
    ['BOARD', '1', ['left', 'middle']], ['BOARD', '(1U)', ['left', 'middle']], ['BOARD', '0', ['left', 'right']],
    ['0', 'BOARD', ['middle', 'right']]
  ] as const) {
    const source = [
      '#define SET(x) cb=x', 'typedef void(*CB)(void); void initial(void){} void yes(void){} void no(void){}',
      'int left(void); int middle(void); int right(void); void run(void){CB cb=initial;',
      '#if '+first, 'if(left())', '#elif '+second, 'if(middle())', '#else', 'if(right())', '#endif',
      '{SET(yes);}else{SET(no);}cb();}'
    ].join('\n');
    const [file] = analyzer.derive([parse(source)]);
    assert.deepEqual(file.issues, []);
    const calls = file.references.filter(ref => ref.kind === 'call');
    assert.deepEqual([...new Set(calls.filter(ref => ref.location.start === source.lastIndexOf('cb();') && ref.callKind === 'inferred').map(ref => ref.name))].sort(), ['no','yes']);
    const headers = (refs: typeof calls) => [...new Set(refs.filter(ref => ref.kind === 'call' && ['left','middle','right'].includes(ref.name)).map(ref => ref.name))].sort();
    assert.deepEqual(headers(calls), reachable);
    const [allBranches] = analyzer.derive([parse(source, 'file:///demo/all.c', false)]);
    assert.deepEqual(headers(allBranches.references), ['left','middle','right']);
  }
});

test('local callback shadowing in a shared split-if body ends at the block boundary', () => {
  const source = [
    'typedef void(*CB)(void); void outer(void){} void inner(void){}',
    'void run(int a,int b){CB cb=outer;', '#if 1', 'if(a)', '#else', 'if(b)', '#endif',
    '{CB cb=inner;cb();}else{}cb();}'
  ].join('\n');
  const [file] = analyzer.derive([parse(source)]);
  const calls = file.references.filter(ref => ref.callKind === 'inferred');
  assert.deepEqual(calls.map(ref => [ref.location.start, ref.name]), [[source.indexOf('cb();'),'inner'],[source.lastIndexOf('cb();'),'outer']]);
});

test('shared if recovery retains malformed bodies and missing directives as syntax notices',()=>{
  for (const body of ['{broken(;}else{}', '{ok();}else{broken(;}', '{ok();}else{}']) {
    const source='void run(int a,int b){\n#ifdef FEATURE\nif(a)\n#else\nif(b)\n'+(body.includes('broken')?'#endif\n':'')+body+'}';
    assert.ok(analyzer.calls('file:///malformed.c',source).issues.length,source);
  }
});

test('split-statement recovery keeps genuine syntax errors and explicit empty if bodies',()=>{
  const malformed='void run(int a){\n#if BOARD\nif(a){}else\n#endif\n{broken(;} }';
  assert.ok(parse(malformed).issues.length);
  const source='typedef void(*CB)(void);void first(void){}void second(void){}void run(int a,int b){CB cb=first;\n#if BOARD\nif(a);\n#else\nif(b);\n#endif\n{cb=second;}cb();}';
  const [file]=analyzer.derive([parse(source)]);
  assert.deepEqual([...new Set(file.references.filter(ref=>ref.callKind==='inferred').map(ref=>ref.name))],['second']);
});

test('trailing GNU variable attributes preserve declarations and source positions', () => {
  const source = 'struct Data{unsigned value;};\nstatic struct Data write_buf\n __attribute__((section(".os_data_nc")));\nvoid run(void){write_buf.value=1;}';
  const file = parse(source);
  assert.deepEqual(file.issues, []);
  const variable = file.symbols.find(symbol => symbol.name === 'write_buf')!;
  assert.equal(variable.location.start, source.indexOf('write_buf'));
  assert.equal(variable.storage, 'static');
  assert.ok(file.programs?.some(program => program.id === file.symbols.find(symbol => symbol.name === 'run')?.id));
  assert.equal(file.text, source);
});

test('GNU attribute recovery retains initialized callback objects and following functions', () => {
  const source = 'void target(void){}struct Data{void(*cb)(void);};static struct Data object __attribute__((section(".data"),aligned(8)))={target};void run(void){object.cb();}';
  const files = analyzer.derive([parse(source)]), value = new RelationIndex();files.forEach(file => value.update(file));
  assert.ok(files.every(file => file.issues.length === 0));
  const run = value.symbols().find(symbol => symbol.name === 'run')!;
  assert.ok(value.relations(run.id, 'callees').some(group => group.name === 'target' && group.callKind === 'inferred'));
});

for (const source of [
  'static int object __attribute__((section(".data"));void run(void){}',
  'static int object __attribute__((unused));void run(void){int broken = ;}'
]) test('GNU attribute recovery does not hide malformed attributes or unrelated syntax errors: ' + source, () => {
  assert.ok(parse(source).issues.some(issue => /syntax|missing/.test(issue)));
});

test('GNU attribute text in macros, comments and strings retains its original content', () => {
  const source = '#define PLACE __attribute__((section(".data")))\n/* __attribute__((unused)) */\nstatic int object __attribute__((unused));const char*text="__attribute__((unused))";void run(void){}';
  const file = parse(source);
  const definition = file.preprocessor?.find(event => event.kind === 'define');
  assert.equal(definition?.kind === 'define' && definition.macro.body, '__attribute__((section(".data")))');
  assert.equal(file.text, source);
});

test('GNU attribute recovery preserves conditional declarations and multiple declarators', () => {
  const source = '#if BOARD\nstatic int first __attribute__((unused)),second __attribute__((aligned(8)));\n#endif\nvoid run(void){}';
  const file = parse(source);
  assert.deepEqual(file.issues, []);
  for (const name of ['first', 'second']) {
    const symbol = file.symbols.find(symbol => symbol.name === name)!;
    assert.ok(symbol);
    assert.deepEqual(symbol.conditions, ['#if BOARD']);
    assert.equal(symbol.location.start, source.indexOf(name));
  }
});
function index(files: Record<string, string>) {
  const value = new RelationIndex();
  for (const [file, text] of Object.entries(files)) value.update(parse(text, `file:///demo/${file}`));
  return value;
}
test('Callees groups direct and unresolved calls with exact sites, not address references', () => {
  const source = 'int read(void){return 1;} void task(void){int value=read(); read(); missing(); void *p=&read;} void entry(void){task();}';
  const value = index({ 'a.c': source });
  const task = value.symbols().find(s => s.name === 'task')!;
  const groups = value.relations(task.id, 'callees');
  assert.deepEqual(groups.map(g => [g.name, g.callKind, g.sites.length]), [['missing', 'unresolved', 1], ['read', 'direct', 2]]);
  assert.equal(groups[1].sites[0].location.start, source.indexOf('read();'));
  assert.equal(groups[1].sites[0].access, undefined, 'outgoing calls are not variable reads');
  assert.deepEqual(value.relations(task.id, 'callers').map(g => g.name), ['entry']);
});
test('optional source sorting follows first calls at every depth and preserves incoming name order', () => {
  const source = 'void alpha(void){inside_z();inside_a();} void zulu(void){} void run(void){zulu();alpha();zulu();missing();} void zebra(void){run();} void aardvark(void){run();}';
  const value = index({ 'a.c': source });
  const run = value.symbols().find(s => s.name === 'run')!;
  assert.deepEqual(value.relations(run.id, 'callees').map(g => g.name), ['alpha', 'missing', 'zulu']);
  const graph = value.graph(run.id, 'callees', 2, {}, 'all', 'source')!;
  assert.deepEqual(graph.root.children.map(n => n.name), ['zulu', 'alpha', 'missing']);
  assert.deepEqual(graph.root.children[1].children.map(n => n.name), ['inside_z', 'inside_a']);
  assert.equal(graph.root.children[0].sites.length, 2);
  assert.deepEqual(value.relations(run.id, 'callers', 'all', 'source').map(g => g.name), ['aardvark', 'zebra']);
});
test('both-direction graphs have a single root with independent caller and callee expansion', () => {
  const value = index({ 'a.c': 'void leaf(void){} void next(void){leaf();} void run(void){next();run();} void entry(void){run();} void launch(void){entry();}' });
  const run = value.symbols().find(s => s.name === 'run')!;
  const graph = value.graph(run.id, 'both', 1)!;
  assert.deepEqual(graph.root.children.map(n => n.name), ['next', 'run']);
  assert.deepEqual(graph.callers!.map(n => n.name), ['entry', 'run']);
  assert.ok(graph.root.children.find(n => n.name === 'run')!.cycle);
  assert.ok(graph.callers!.find(n => n.name === 'run')!.cycle);
  const entry = graph.callers![0], next = graph.root.children[0];
  assert.equal(new Set([...graph.callers!, ...graph.root.children].map(n => n.key)).size, 4);
  const expanded = value.graph(run.id, 'both', 1, { [entry.key]: 1, [next.key]: 1 })!;
  assert.equal(expanded.callers![0].children[0].name, 'launch');
  assert.equal(expanded.root.children[0].children[0].name, 'leaf');
  const collapsed = value.graph(run.id, 'both', 2, { [entry.key]: 0 })!;
  assert.equal(collapsed.callers![0].children.length, 0);
  assert.equal(collapsed.root.children[0].children[0].name, 'leaf');
  const closed = value.graph(run.id, 'both', 2, { root: 0 })!;
  assert.deepEqual(closed.root.children, []); assert.deepEqual(closed.callers, []);
});
test('both-direction graphs share the 300-node budget and retain both sides', () => {
  const source = Array.from({ length: 200 }, (_, i) => `void leaf${i}(void){}`).join('')
    + 'void root(void){' + Array.from({ length: 200 }, (_, i) => `leaf${i}();`).join('') + '}'
    + Array.from({ length: 200 }, (_, i) => `void entry${i}(void){root();}`).join('');
  const value = index({ 'a.c': source });
  const graph = value.graph(value.symbols().find(s => s.name === 'root')!.id, 'both', 1)!;
  assert.equal(1 + graph.root.children.length + graph.callers!.length, 300);
  assert.ok(graph.root.children.length >= 149 && graph.callers!.length >= 149);
  assert.equal(graph.truncated, true);
});
test('ambiguous Callees graph counts call sites separately from candidate definitions', () => {
  const sources: Record<string, string> = {};
  for (let n = 0; n < 150; n++) sources[`board-${n}.c`] = 'void send_event(void){}';
  sources['app.c'] = 'void task(void){' + 'send_event();'.repeat(20) + '}';
  const value = index(sources), task = value.symbols().find(s => s.name === 'task')!;
  const relations = value.relations(task.id, 'callees');
  assert.equal(relations.length, 150);
  assert.ok(relations.every(group => group.sites.length === 20 && group.sites.every(site => site.candidates.length === 150 && site.ambiguous)));
  const graph = value.graph(task.id, 'callees', 1)!;
  assert.equal(graph.root.children.length, 1);
  assert.equal(graph.root.children[0].definitionCandidates?.length, 150);
  assert.equal(new Set(graph.root.children[0].sites.map(s => s.id)).size, 20);
  assert.ok(graph.root.children.every(node => node.ambiguous && node.sites.length === 20));
  assert.equal(graph.root.children[0].sites[0].location.start, sources['app.c'].indexOf('send_event();'));
  assert.ok(Buffer.byteLength(JSON.stringify(graph)) < 2_000_000, 'serialized navigation must not multiply all candidate IDs across candidate nodes and sites');
});
test('callee alternatives share a row before truncation and retain every implementation on expansion', () => {
  const files: Record<string, string> = { 'run.c': 'void run(void){step(); z();}', 'z.c': 'void z(void){}' };
  for (let n = 0; n < 301; n++) files[n + '.c'] = 'void step(void){' + (n ? 'right' : 'left') + '();}';
  const value = index(files), id = value.symbolsNamed('run')[0].id;
  for (const mode of ['callees', 'both'] as const) {
    const graph = value.graph(id, mode, 2)!;
    assert.equal(graph.truncated, false);
    assert.deepEqual(graph.root.children.map(n => n.name), ['step', 'z']);
    const step = graph.root.children[0];
    assert.equal(step.definitionCandidates?.length, 301);
    assert.equal(step.sites.length, 1);
    assert.deepEqual(step.children.map(n => n.name), ['left', 'right']);
    assert.equal(step.children[1].sites.length, 300);
    assert.equal(value.graph(id, mode, 2, { [step.key]: 0 })!.root.children[0].children.length, 0);
  }
});
test('declaration candidates and conditional implementations retain their own paths and conditions', () => {
  const value = index({ 'x.h': 'void missing(void);', 'y.h': 'void missing(void);',
    'demo.c': '#if BOARD\nvoid step(void){red();}\n#else\nvoid step(void){blue();}\n#endif\nvoid run(void){step();missing();}' });
  const uri = 'file:///demo/demo.c';
  const nodes = value.graph(value.symbolsNamed('run')[0].id,'both',2,{},'all','source',false,
    { root:'file:///demo', sources:[uri], symbols:[['step',uri]] })!.root.children;
  assert.deepEqual(nodes.map(n => n.name), ['step','missing']);
  assert.equal(nodes[0].definitionCandidates?.length,2);
  assert.notDeepEqual(nodes[0].definitionCandidates![0].conditions, nodes[0].definitionCandidates![1].conditions);
  assert.deepEqual(nodes[0].children.map(n => n.name), ['red','blue']);
  assert.deepEqual(nodes[1].definitionCandidates?.map(s=>s.definition),[false,false]);
});
test('MAP direct edges agree in both directions at every level and leave raw relations untouched', () => {
  const value = index({
    'test.c': 'void step(void){stub();}',
    'm7.c': 'void step(void){next();}',
    'mock.c': 'void run(void){step();}',
    'app.c': 'void run(void){step();step();}',
    'end.c': 'void next(void){}',
    'other.c': 'void next(void){}'
  });
  const [stub,step] = value.symbolsNamed('step'), [mock,run] = value.symbolsNamed('run'), [next] = value.symbolsNamed('next');
  const linked = [step,run,next];
  const links = { root:'file:///demo', sources:linked.map(s=>s.location.uri), symbols:linked.map(s=>[s.name,s.location.uri] as [string,string]) };
  const graph = (id:string,mode:'callers'|'callees'|'both') => value.graph(id,mode,2,{},'all','name',false,links)!;
  const out = graph(run.id,'callees').root.children;
  assert.deepEqual(out.map(s=>s.symbolId),[step.id]);
  assert.equal(out[0].ambiguous,false);
  assert.equal(out[0].sites.length,2);
  assert.deepEqual(out[0].children.map(n=>n.symbolId),[next.id]);
  const incoming = graph(step.id,'both').callers!;
  assert.deepEqual(incoming.map(s=>s.symbolId),[run.id]);
  assert.equal(incoming[0].definitionCandidates,undefined);
  assert.equal(incoming[0].sites.length,2);
  assert.equal(incoming[0].ambiguous,false);
  assert.equal(graph(next.id,'callers').root.children[0].children[0].symbolId,run.id);
  assert.deepEqual(graph(stub.id,'callers').root.children,[]);
  assert.equal(value.relations(run.id,'callees').length,2);
  assert.equal(value.relations(step.id,'callers').length,2);
  assert.deepEqual(value.graph(step.id,'callers',1)!.root.children[0].definitionCandidates?.map(s=>s.id),[mock.id,run.id]);
  const uncertain = value.graph(run.id,'callees',1,{},'all','name',false,{...links,sources:[step.location.uri]})!;
  assert.equal(uncertain.root.children[0].definitionCandidates?.length,2,'unverified caller');
});
test('a verified MAP caller can be identified even when the callee is not in the MAP', () => {
  const value = index({ 'mock.c':'void run(void){step();}', 'real.c':'void run(void){step();}',
    'a.c':'void step(void){}', 'b.c':'void step(void){}' });
  const [,run] = value.symbolsNamed('run'), [step] = value.symbolsNamed('step');
  const links = { root:'file:///demo', sources:[run.location.uri], symbols:[['run',run.location.uri] as [string,string]] };
  const callers = value.graph(step.id,'callers',1,{},'all','source',false,links)!.root.children;
  assert.deepEqual(callers.map(c => c.symbolId), [run.id]);
  assert.equal(callers[0].definitionCandidates, undefined);
  assert.equal(callers[0].ambiguous, true);
  assert.equal(value.graph(run.id,'callees',1,{},'all','source',false,links)!.root.children[0].definitionCandidates?.length,2);
});
test('a recursive and a nonrecursive alternative share one row and only the new branch expands', () => {
  const value = index({ 'board.c':'#if BOARD\nvoid step(void){step();}\n#else\nvoid step(void){step();leaf();}\n#endif\nvoid top(void){step();}' });
  const [step] = value.symbolsNamed('step');
  const graph = value.graph(step.id,'both',4)!;
  for (const rows of [graph.root.children,graph.callers!]) {
    const matches = rows.filter(n => n.name === 'step');
    assert.equal(matches.length,1);
    const [row] = matches;
    assert.equal(row.cycle,false);
    assert.equal(row.definitionCandidates?.length,2);
    assert.deepEqual(row.definitionCandidates?.map(d => !!d.cycle), [true,false]);
    const repeated = row.children.find(n => n.name === 'step')!;
    assert.equal(repeated.cycle,true);
    assert.deepEqual(repeated.children,[]);
  }
  assert.equal(graph.root.children[0].sites.length,1);
  assert.ok(graph.root.children[0].children.some(n => n.name === 'leaf'));
});
test('MAP respects internal linkage inherited from a static prototype and keeps conditions in both directions', () => {
  const value = index({
    'local.c': 'static void run(void); void run(void){api();}',
    'external.c': 'void run(void){\n#if BOARD\napi();\n#endif\n}',
    'api.c': 'void api(void){}'
  });
  const [local, external] = value.symbolsNamed('run').filter(s => s.definition);
  const [api] = value.symbolsNamed('api');
  const links = { root:'file:///demo', sources:[local,external,api].map(s => s.location.uri),
    symbols:[external,api].map(s => [s.name,s.location.uri] as [string,string]) };
  const graph = (id: string) => value.graph(id,'both',1,{},'all','name',false,links)!;
  assert.deepEqual(graph(local.id).root.children.map(n => n.symbolId), [api.id]);
  const callers = graph(api.id).callers!;
  assert.equal(callers[0].definitionCandidates?.length, 2);
  assert.deepEqual(callers[0].sites.map(site => site.ambiguous), [false,true]);
  assert.ok(graph(external.id).root.children[0].ambiguous);
});
test('MAP keeps direct calls, passed addresses and callback evidence for the same global symbol together', () => {
  const files = analyzer.derive([
    parse('void step(void){leaf();}', 'file:///demo/mock.c'),
    parse('void step(void){leaf();}', 'file:///demo/actual.c'),
    parse('void leaf(void){} void pass(void(*cb)(void)); void run(void){step(); pass(step); void (*f)(void)=step; f();}', 'file:///demo/run.c')
  ]);
  const value = new RelationIndex();
  files.forEach(file => value.update(file));
  const [mock,actual] = value.symbolsNamed('step'), [run] = value.symbolsNamed('run');
  const links = { root:'file:///demo', sources:[actual,run].map(s => s.location.uri),
    symbols:[actual,run].map(s => [s.name,s.location.uri] as [string,string]) };
  for (const evidence of [links, undefined]) {
    const graph = (id:string) => value.graph(id,'both',2,{},'all','source',true,evidence)!;
    const steps = graph(run.id).root.children.filter(n => n.name === 'step');
    assert.equal(steps.length,1);
    assert.equal(steps[0].definitionCandidates?.length,evidence ? undefined : 2);
    assert.deepEqual(steps[0].sites.map(s => s.argument?.callee ?? s.callKind ?? s.kind), ['call','pass','registered','inferred']);
    assert.ok(steps[0].sites.at(-1)?.ambiguous, 'a linked symbol cannot prove callback execution');
    assert.equal(graph(actual.id).callers![0].sites.length,4);
    if (evidence) {
      assert.equal(steps[0].symbolId,actual.id);
      assert.deepEqual(graph(mock.id).callers,[]);
    } else {
      const upstream = graph(value.symbolsNamed('leaf')[0].id).callers![0].children[0];
      assert.equal(upstream.sites.length,4);
    }
  }
});
test('partially overlapping callback targets group shared sites once without hiding independent calls', () => {
  const files = analyzer.derive([
    parse('typedef void(*CB)(void); static void step(void){left();} CB get_a(void){return step;}', 'file:///demo/a.c'),
    parse('typedef void(*CB)(void); static void step(void){right();} CB get_b(void){return step;}', 'file:///demo/b.c'),
    parse('typedef void(*CB)(void); CB get_a(void); CB get_b(void); void run(int pick){CB a=get_a(); CB f=pick?get_a():get_b(); f(); a();}', 'file:///demo/run.c')
  ]);
  const value = new RelationIndex();
  files.forEach(file => value.update(file));
  const rows = value.graph(value.symbolsNamed('run')[0].id,'callees',2)!.root.children.filter(n => n.name === 'step');
  assert.equal(rows.length,1);
  assert.equal(rows[0].definitionCandidates?.length,2);
  assert.deepEqual(rows[0].sites.map(site => site.inference?.expression), ['f','a']);
  assert.deepEqual(rows[0].children.map(n => n.name), ['left','right']);
});
test('expanding alternative implementations groups their same-name local helpers and keeps both call paths', () => {
  const value = index({
    'run.c': 'void run(void){step();}',
    'a.c': 'static void helper(void){left();} void step(void){helper();}',
    'b.c': 'static void helper(void){right();} void step(void){helper();}'
  });
  const step = value.graph(value.symbolsNamed('run')[0].id,'callees',3)!.root.children[0];
  assert.deepEqual(step.children.map(node => node.name), ['helper']);
  const helper = step.children[0];
  assert.equal(helper.definitionCandidates?.length, 2);
  assert.equal(new Set(helper.sites.map(site => site.location.uri)).size, 2);
  assert.deepEqual(helper.children.map(node => node.name), ['left','right']);
});
test('distinct same-name static callbacks keep independent sites and descendants even with MAP evidence', () => {
  const files = analyzer.derive([
    parse('typedef void(*CB)(void); static void step(void){left();} CB get_a(void){return step;}', 'file:///demo/a.c'),
    parse('typedef void(*CB)(void); static void step(void){right();} CB get_b(void){return step;}', 'file:///demo/b.c'),
    parse('typedef void(*CB)(void); CB get_a(void); CB get_b(void); void run(void){CB a=get_a(); CB b=get_b(); a(); b();}', 'file:///demo/run.c')
  ]);
  const value = new RelationIndex();
  files.forEach(file=>value.update(file));
  const graph = value.graph(value.symbolsNamed('run')[0].id,'both',2,{},'all','source',false,
    {root:'file:///demo',sources:files.map(f=>f.uri),symbols:[['step',files[0].uri]]})!;
  const rows = graph.root.children.filter(n=>n.name==='step');
  assert.deepEqual(rows.map(n=>n.children[0].name),['left','right']);
  assert.notEqual(rows[0].sites[0].id,rows[1].sites[0].id);
});
test('one inferred invocation keeps both same-name targets and their source evidence in one row', () => {
  const files = analyzer.derive([
    parse('typedef void(*CB)(void); static void step(void){left();} CB get_a(void){return step;}', 'file:///demo/a.c'),
    parse('typedef void(*CB)(void); static void step(void){right();} CB get_b(void){return step;}', 'file:///demo/b.c'),
    parse('typedef void(*CB)(void); CB get_a(void); CB get_b(void); void run(int pick){CB f=pick?get_a():get_b(); f();}', 'file:///demo/run.c')
  ]);
  const value = new RelationIndex();
  files.forEach(file=>value.update(file));
  const rows = value.graph(value.symbolsNamed('run')[0].id,'callees',2)!.root.children.filter(n=>n.name==='step');
  assert.equal(rows.length,1);
  assert.equal(rows[0].sites.length,1);
  assert.equal(rows[0].definitionCandidates?.length,2);
  assert.deepEqual(rows[0].children.map(n=>n.name),['left','right']);
  for (const source of files.slice(0,2)) assert.ok(rows[0].sites[0].inference?.evidence.some(e=>e.location.uri===source.uri));
});
test('function arguments from alternative implementations keep all sites in one candidate row', () => {
  const files = analyzer.derive(['left','right'].map(name => parse(
    `typedef void(*CB)(void); int send(CB cb); static void helper(void){${name}();} void step(void){send(helper);}`,
    `file:///demo/${name}.c`)).concat(parse('void run(void){step();}', 'file:///demo/run.c')));
  const value = new RelationIndex();
  files.forEach(file=>value.update(file));
  const step = value.graph(value.symbolsNamed('run')[0].id,'both',3,{},'all','source',true)!.root.children[0];
  const rows = step.children.filter(n=>n.name==='helper');
  assert.equal(rows.length,1);
  assert.equal(rows[0].definitionCandidates?.length,2);
  assert.equal(rows[0].sites.length,2);
  assert.ok(rows[0].sites.every(s=>s.argument?.callee==='send'));
});
test('Callees resolves static scope and retains conditional candidates', () => {
  const value = index({ 'a.c': 'static void helper(void){} void task(void){helper();}', 'b.c': 'static void helper(void){}',
    'c.c': '#if BOARD\nvoid target(void){}\n#endif', 'd.c': 'void target(void){}', 'use.c': 'void use(void){target();}' });
  const task = value.symbols().find(s => s.name === 'task')!;
  assert.ok(value.relations(task.id, 'callees')[0].symbol!.location.uri.endsWith('a.c'));
  const use = value.symbols().find(s => s.name === 'use')!;
  const candidates = value.relations(use.id, 'callees');
  assert.equal(candidates.length, 2);
  assert.ok(candidates.every(g => g.sites[0].ambiguous));
});
test('Callees shows macro and indirect leaves without inventing function targets', () => {
  const value = index({ 'a.c': '#define CHECK() target()\nvoid target(void){} void handler(void){} void task(void (*handler)(void), struct Ops *ops){CHECK();handler();(*handler)();ops->run();}' });
  const task = value.symbols().find(s => s.name === 'task')!;
  const graph = value.graph(task.id, 'callees', 4)!;
  assert.deepEqual(graph.root.children.map(n => [n.name, n.callKind]).sort(),
    [['CHECK', 'macro'], ['handler', 'indirect'], ['(*handler)', 'indirect'], ['ops->run', 'indirect']].sort());
  assert.ok(graph.root.children.every(n => n.children.length === 0));
  assert.equal(graph.root.children.find(n => n.name === 'handler')!.kind, 'variable');
});
test('References distinguishes unexpanded macro invocations from calls found by expansion', () => {
  const raw = parse('#define CHECK() target()\nvoid target(void){} void run(void){CHECK();}');
  const value = new RelationIndex();
  for (const file of [raw, ...analyzer.basic([raw])]) {
    value.update(file);
    const macro = value.symbolsNamed('CHECK')[0];
    const site = value.graph(macro.id, 'references', 1)!.root.children[0].sites[0];
    assert.equal(site.kind, 'call');
    assert.equal(site.callKind, 'macro');
  }
  value.update(analyzer.derive([raw])[0]);
  const target = value.symbolsNamed('target')[0];
  const site = value.graph(target.id, 'references', 1)!.root.children[0].sites[0];
  assert.equal(site.kind, 'call');
  assert.equal(site.callKind, 'expanded');
});
test('Callees handles depth, repeated expansion and recursive paths', () => {
  const value = index({ 'a.c': 'void c(void){} void b(void){c();} void a(void){b();a();}' });
  const a = value.symbols().find(s => s.name === 'a')!;
  const one = value.graph(a.id, 'callees', 1)!;
  const b = one.root.children.find(n => n.name === 'b')!;
  assert.equal(b.children.length, 0);
  assert.ok(one.root.children.find(n => n.name === 'a')!.cycle);
  assert.equal(value.graph(a.id, 'callees', 1, { [b.key]: 1 })!.root.children.find(n => n.name === 'b')!.children[0].name, 'c');
});
test('Callees excludes inactive and unevaluated calls and preserves unknown conditions', () => {
  const value = index({ 'a.c': 'void task(void){\n#if 0\ndisabled();\n#endif\n#if BOARD\nmaybe();\n#endif\nsizeof(hidden()); sizeof((*ptr)()); outer(inner());}' });
  const task = value.symbols().find(s => s.name === 'task')!;
  const groups = value.relations(task.id, 'callees');
  assert.deepEqual(groups.map(g => g.name), ['inner', 'maybe', 'outer']);
  assert.ok(groups.find(g => g.name === 'maybe')!.sites[0].conditions.length);
});
test('function typedef declarations bind to definitions across files without converting pointers or shadowed types', () => {
  const source = 'typedef int Fn(void); typedef Fn Alias; typedef int (*Ptr)(void); Fn target, *p; Alias other; Ptr q;\n' +
    'int run(Fn cb){ {typedef int Fn; Fn local;} return target()+other()+cb(); }';
  const raw = [parse(source), parse('int target(void){return 1;} int other(void){return 2;}', 'file:///demo/b.c')];
  for (const files of [raw, analyzer.derive(raw)]) {
    const value = new RelationIndex(); files.forEach(file => value.update(file));
    const run = value.symbolsNamed('run')[0];
    for (const name of ['target', 'other']) {
      const declaration = value.symbolsNamed(name).find(s => s.location.uri.endsWith('a.c'))!;
      assert.deepEqual([declaration.kind, declaration.definition, declaration.signature?.parameters], ['function', false, []]);
      const definition = value.symbolsNamed(name).find(s => s.definition)!;
      assert.ok(value.relations(run.id, 'callees').some(group => group.symbol?.id === definition.id));
      assert.deepEqual(value.relations(definition.id, 'callers').map(group => group.symbol?.id), [run.id]);
    }
    for (const name of ['p', 'q', 'cb', 'local']) assert.equal(value.symbolsNamed(name)[0].kind, 'variable', name);
  }
});
test('a typedef from a header still promotes declarations when the symbol page is reloaded', () => {
  const caller = parse('#include "types.h"\nFn target; Fn *ptr;');
  const header = parse('typedef int Fn(void);', 'file:///demo/types.h');
  const original = caller.symbols;
  Object.defineProperty(caller, 'symbols', { get: () => structuredClone(original) });
  const [file] = analyzer.basic([caller, header]);
  assert.equal(file.symbols.find(symbol => symbol.name === 'target')?.kind, 'function');
  assert.equal(file.symbols.find(symbol => symbol.name === 'ptr')?.kind, 'variable');
});

test('included function typedefs bind declarations in basic and detailed analysis and track header edits', () => {
  const caller = parse('#include "types.h"\nFn target; Fn *ptr; int run(void){return target();}');
  const definition = parse('int target(void){return 2;}', 'file:///demo/b.c');
  const header = (type: string) => parse('#ifndef TYPES_H\n#define TYPES_H\n' + type + '\n#endif', 'file:///demo/types.h');
  for (const analyze of [analyzer.basic, analyzer.derive]) {
    const value = new RelationIndex();
    const input = [caller, definition, header('typedef int Fn(void);')];
    const files = analyze(input);
    files.forEach(file => value.update(file));
    const run = value.symbolsNamed('run')[0], target = definition.symbols[0];
    assert.equal(files[0].symbols.find(symbol => symbol.name === 'target')?.kind, 'function');
    assert.equal(files[0].symbols.find(symbol => symbol.name === 'ptr')?.kind, 'variable');
    assert.deepEqual(value.relations(run.id, 'callees').map(group => group.symbol?.id), [target.id]);
    assert.deepEqual(value.relations(target.id, 'callers').map(group => group.symbol?.id), [run.id]);
    if (analyze === analyzer.derive) assert.equal(analyze(input)[0], files[0], 'unchanged analysis should retain cache identity');
    const edited = analyze([caller, header('typedef int (*Fn)(void);')]);
    assert.equal(edited[0].symbols.find(symbol => symbol.name === 'target')?.kind, 'variable');
  }
});
test('later, conditional and ambiguous headers cannot turn variables into function declarations', () => {
  const late = parse('Fn target;\n#include "types.h"');
  const optional = parse('#if BOARD\n#include "types.h"\n#endif\nFn target;');
  const ambiguous = parse('#include <types.h>\nFn target;');
  const header = parse('typedef int Fn(void);', 'file:///demo/types.h');
  const other = parse('typedef int (*Fn)(void);', 'file:///other/types.h');
  for (const file of [late, optional, ambiguous]) {
    assert.equal(analyzer.basic([file, header, other])[0].symbols.find(s => s.name === 'target')?.kind, 'variable');
  }
});
for (const placement of ['nested', 'postlude']) {
  const guard = '#if !defined CFG_H\n#define CFG_H\n';
  const repeat = (body: string) => {
    const conditional = '#if !defined CFG_H\n' + body + '\n#endif\n';
    return guard + (placement === 'nested' ? conditional + '#endif\n' : '#endif\n' + conditional);
  };
  test(`a ${placement} guard lookalike cannot make a public definition private`, () => {
    const caller = parse('void target(void); void run(void){target();}');
    const definition = parse('#include "cfg.h"\nvoid target(void){}', 'file:///demo/b.c');
    for (const indirect of [false, true]) {
      const prototype = 'static void target(void);';
      const header = parse(repeat(indirect ? '#include "private.h"' : prototype), 'file:///demo/cfg.h');
      const files = [caller, definition, header];
      if (indirect) files.push(parse(prototype, 'file:///demo/private.h'));
      const index = new RelationIndex();
      analyzer.derive(files).forEach(file => index.update(file));
      const run = index.symbolsNamed('run')[0];
      assert.deepEqual(index.relations(run.id, 'callees').map(g => g.symbol?.id), [definition.symbols[0].id]);
    }
  });
  test(`a ${placement} guard lookalike keeps direct and included typedefs conditional`, () => {
    const caller = parse('#include "cfg.h"\nFn first; Other second;');
    const header = parse(repeat('typedef void Fn(void);\n#include "types.h"'), 'file:///demo/cfg.h');
    const types = parse('typedef void Other(void);', 'file:///demo/types.h');
    for (const analyze of [analyzer.basic, analyzer.derive]) {
      const [file] = analyze([caller, header, types]);
      assert.deepEqual(file.symbols.map(s => s.kind), ['variable', 'variable']);
    }
  });
}
for (const selfContained of [true, false]) {
  test(`function typedef aliases follow ${selfContained ? 'nested' : 'preceding'} includes`, () => {
    const source = (selfContained ? '' : '#include "types.h"\n') + '#include "aliases.h"\n' +
      'Alias target; Pointer indirect; int run(void){return target();}';
    const aliases = (selfContained ? '#include "types.h"\n' : '') + 'typedef Fn Alias; typedef Fn *Pointer;';
    const input = [parse(source), parse(aliases, 'file:///demo/aliases.h'),
      parse('typedef int Fn(void);', 'file:///demo/types.h'),
      parse('int target(void){return 2;}', 'file:///demo/b.c')];
    for (const analyze of [analyzer.basic, analyzer.derive]) {
      const index = new RelationIndex();
      for (const file of analyze(input)) index.update(file);
      const run = index.symbolsNamed('run')[0], target = input[3].symbols[0];
      assert.deepEqual(index.relations(run.id, 'callees').map(group => group.symbol?.id), [target.id]);
      assert.deepEqual(index.relations(target.id, 'callers').map(group => group.symbol?.id), [run.id]);
      assert.equal(index.symbolsNamed('indirect')[0].kind, 'variable');
    }
  });
}
test('an unconditional include supplies the typedef after an earlier optional include of the same header', () => {
  const caller = parse('#if BOARD\n#include "types.h"\n#endif\n#include "types.h"\nFn target;');
  const header = parse('#ifndef TYPES_H\n#define TYPES_H\ntypedef int Fn(void);\n#endif', 'file:///demo/types.h');
  const [file] = analyzer.basic([caller, header]);
  assert.equal(file.symbols.find(symbol => symbol.name === 'target')?.kind, 'function');
});
test('a deeply nested include chain still supplies a function typedef', () => {
  const depth = 7_000;
  const files = [parse('#include "0.h"\nFn target;')];
  for (let i = 0; i < depth; i++) {
    const source = i === depth - 1 ? 'typedef int Fn(void);' : `#include "${i + 1}.h"`;
    files.push(parse(source, `file:///demo/${i}.h`));
  }
  const [file] = bindIncludedFunctionTypes(files);
  assert.equal(file.symbols.find(symbol => symbol.name === 'target')?.kind, 'function');
});
test('VLA bounds execute in defining parameters and exclude prototype and nested callback parameters', () => {
  const source = [
    '#define FIRST(x) x[0]', 'int bound(void){return 2;} int ignored(void){return 1;}',
    'int proto(int x[ignored()]);',
    'int run(int x[static bound()], int (*cb)(int y[ignored()])){return FIRST(x);}'
  ].join('\n');
  const raw = parse(source);
  for (const files of [[raw], analyzer.derive([raw])]) {
    const value = new RelationIndex(); files.forEach(file => value.update(file));
    const run = value.symbolsNamed('run')[0], bound = value.symbolsNamed('bound')[0];
    const site = value.relations(run.id, 'callees').find(group => group.symbol?.id === bound.id);
    assert.equal(site?.sites[0].location.start, source.lastIndexOf('bound()'));
    assert.deepEqual(value.relations(bound.id, 'callers').map(group => group.symbol?.id), [run.id]);
    assert.deepEqual(value.relations(value.symbolsNamed('ignored')[0].id, 'callers'), []);
  }
});
test('sizeof evaluates only the array bounds that contribute to the size, including expanded calls', () => {
  const source = [
    '#define DIM() bound()', 'int bound(void){return 3;} int ignored(void){return 1;}',
    'int run(void){return sizeof(int[bound()][DIM()])+sizeof(int (*)[ignored()])+',
    'sizeof(int *[bound()])+sizeof(sizeof(int[ignored()]))+_Alignof(int[ignored()]);}'
  ].join('\n');
  const raw = parse(source);
  for (const files of [[raw], analyzer.derive([raw])]) {
    const value = new RelationIndex(); files.forEach(file => value.update(file));
    const run = value.symbolsNamed('run')[0], bound = value.symbolsNamed('bound')[0];
    const sites = value.relations(run.id, 'callees').find(group => group.symbol?.id === bound.id)?.sites;
    const expected = [source.indexOf('bound()][DIM'), source.lastIndexOf('bound()')];
    if (files[0] !== raw) expected.splice(1, 0, source.lastIndexOf('DIM()'));
    assert.deepEqual(sites?.map(site => site.location.start).sort((a,b) => a-b), expected);
    assert.deepEqual(value.relations(bound.id, 'callers').map(group => group.symbol?.id), [run.id]);
    assert.deepEqual(value.relations(value.symbolsNamed('ignored')[0].id, 'callers'), []);
  }
});
test('callback flow observes parameter and sizeof bounds and ignores ordinary sizeof side effects', () => {
  const source = 'int first(void){return 2;} int second(void){return 3;} int (*cb)(void)=first;' +
    'int run(int x[(cb=second,2)]){cb(); (void)sizeof(int[(cb=first,2)]); (void)sizeof(cb=second); return cb();}';
  const [file] = analyzer.derive([parse(source)]);
  assert.deepEqual(file.references.filter(ref => ref.callKind === 'inferred').map(ref => [ref.location.start, ref.name]),
    [[source.indexOf('cb();'), 'second'], [source.lastIndexOf('cb();'), 'first']]);
});
test('C11 generic selection follows the selected function and keeps unevaluated references out of calls', () => {
  const source = [
    '#define PICK() _Generic(1, int: selected, default: ignored)()',
    'int selected(void){return 1;} int ignored(void){return 0;}',
    'int run(void){return (_Generic((1), int: (selected), default: ignored))()+',
    '_Generic(1, int: selected(), default: ignored())+_Generic(1, double: ignored, default: selected)()+PICK();}'
  ].join('\n');
  const raw = parse(source);
  for (const files of [[raw], analyzer.derive([raw])]) {
    const value = new RelationIndex(); files.forEach(file => value.update(file));
    const run = value.symbolsNamed('run')[0], selected = value.symbolsNamed('selected')[0];
    const sites = value.relations(run.id, 'callees').find(group => group.symbol?.id === selected.id)?.sites;
    const expected = [source.indexOf('(selected)')+1, source.indexOf('selected(),'), source.lastIndexOf('selected')];
    if (files[0] !== raw) expected.push(source.lastIndexOf('PICK()'));
    assert.deepEqual(sites?.map(site => site.location.start).sort((a,b) => a-b), expected);
    assert.deepEqual(value.relations(selected.id, 'callers').map(group => group.symbol?.id), [run.id]);
    assert.deepEqual(value.relations(value.symbolsNamed('ignored')[0].id, 'callers'), []);
    assert.ok(!value.relations(run.id, 'callees').some(group => group.name.includes('_Generic')));
  }
});
test('generic selection respects scalar parameter and local scope, typed literals and casts', () => {
  const source = 'int a(void){return 1;} int b(void){return 2;} int run(int x){' +
    '_Generic(x,int:a,double:b)(); { double x=1.0; _Generic(x,int:a,double:b)(); }' +
    '_Generic(1U,unsigned:b,int:a)(); _Generic(1.0f,float:a,double:b)(); _Generic((long)x,long:b,int:a)();' +
    '{int *x=0; _Generic(x,int:a,default:b)();} return 0;}';
  const raw = parse(source);
  for (const file of [raw, ...analyzer.derive([raw])]) {
    const calls = file.references.filter(ref => ref.kind === 'call' && ref.access);
    assert.deepEqual(calls.map(ref => ref.indirect ? '?' : ref.name), ['a','b','b','a','b','?']);
  }
});
test('unknown generic types stay unresolved and the control expression never executes', () => {
  const source = 'typedef int Alias; int control(void){return 1;} int a(void){return 1;} int b(void){return 2;}' +
    'int run(void){return _Generic(control(), int:a, default:b)()+_Generic(1, Alias:a, default:b)();}';
  const raw = parse(source);
  for (const file of [raw, ...analyzer.derive([raw])]) {
    const value = new RelationIndex(); value.update(file);
    const calls = value.relations(value.symbolsNamed('run')[0].id, 'callees');
    assert.equal(calls.length, 2);
    assert.ok(calls.every(group => group.callKind === 'indirect' && !group.symbol));
  }
});
test('callback flow follows only the selected generic association', () => {
  const source = 'int a(void){return 1;} int b(void){return 2;}' +
    'int run(void){int (*cb)(void)=_Generic(1, int:b, default:a); _Generic(1, int:0, default:(cb=a)); return cb();}';
  const [file] = analyzer.derive([parse(source)]);
  assert.deepEqual(file.references.filter(ref => ref.callKind === 'inferred').map(ref => ref.name), ['b']);
});
test('unresolved generic selection preserves possible callback writes without executing its control', () => {
  const source = 'int a(void){return 1;} int b(void){return 2;} int c(void){return 3;}' +
    'int run(void){int (*cb)(void)=a; _Generic((cb=c,1), int:(cb=b), default:cb); return cb();}';
  const [file] = analyzer.derive([parse(source)]);
  assert.deepEqual(file.references.filter(ref => ref.callKind === 'inferred').map(ref => ref.name).sort(), ['a','b']);
});
test('sizeof(f()) keeps the function reference without treating a type name as an expression', () => {
  const raw = parse('typedef int Value; int target(void){return 1;} void run(void){sizeof(target()); sizeof(Value (*)());}');
  assert.equal(raw.references.some(ref => ref.name === 'Value'), false);
  for (const file of [raw, ...analyzer.derive([raw])]) {
    const value = new RelationIndex(); value.update(file);
    const target = value.symbolsNamed('target')[0], run = value.symbolsNamed('run')[0];
    assert.deepEqual(value.relations(target.id, 'callers'), []);
    assert.deepEqual(value.relations(run.id, 'callees'), []);
    const references = value.relations(target.id, 'references');
    assert.deepEqual(references.map(group => [group.name, group.sites[0].kind]), [['run', 'reference']]);
  }
});
test('sizeof expressions in local initializers belong to the enclosing function regardless of parentheses', () => {
  const raw = parse('int target(void){return 1;} void run(void){int a=sizeof(target()); int b=sizeof((target()));}');
  for (const file of [raw, ...analyzer.derive([raw])]) {
    const value = new RelationIndex(); value.update(file);
    const target = value.symbolsNamed('target')[0];
    const refs = value.relations(target.id, 'references');
    assert.deepEqual(refs.map(group => [group.name, group.sites.map(site => site.kind)]), [['run', ['reference', 'reference']]]);
  }
});
test('sizeof on a function type does not refer to a same-named function from another source', () => {
  const value = index({ 'a.c': 'typedef int Value; int run(void){return sizeof(Value());}',
    'b.c': 'int Value(void){return 1;}' });
  const target = value.symbolsNamed('Value').find(symbol => symbol.kind === 'function')!;
  assert.deepEqual(value.relations(target.id, 'references'), []);
});
test('Callers excludes unevaluated sizeof calls while References retains them', () => {
  const source = 'int target(void){return 1;} void unevaluated(void){(void)sizeof((target()));} void actual(void){target();}';
  const raw = parse(source);
  for (const files of [[raw], analyzer.derive([raw])]) {
    const value = new RelationIndex(); files.forEach(file => value.update(file));
    const target = value.symbols().find(s => s.name === 'target')!;
    for (const mode of ['callers', 'both'] as const)
      assert.deepEqual(value.relations(target.id, mode).map(g => g.name), ['actual']);
    assert.ok(value.relations(target.id, 'references').some(g => g.name === 'unevaluated'));
    const nodes = value.graph(target.id, 'references', 1)!.root.children;
    assert.deepEqual(nodes.map(node => [node.name, node.sites[0].kind]), [['actual', 'call'], ['unevaluated', 'reference']]);
  }
});
test('Callees updates only changed file owners and resolves target changes on demand', () => {
  const value = index({ 'a.c': 'void task(void){target();}', 'b.c': 'void target(void){}', 'untouched.c': 'void other(void){target();}' });
  const task = value.symbols().find(s => s.name === 'task')!;
  Object.defineProperty(value.files.get('file:///demo/untouched.c')!, 'references', { get() { throw new Error('unrelated file scanned'); } });
  assert.equal(value.relations(task.id, 'callees')[0].callKind, 'direct');
  value.remove('file:///demo/b.c');
  assert.equal(value.relations(task.id, 'callees')[0].callKind, 'unresolved');
  value.update(parse('void task(void){new_target();}'));
  assert.deepEqual(value.relations(task.id, 'callees').map(g => g.name), ['new_target']);
  value.remove('file:///demo/a.c');
  assert.deepEqual(value.relations(task.id, 'callees'), []);
});
test('Callees preference preserves variable use and incoming caller traversal', () => {
  const value = index({ 'a.c': 'int state; void writer(void){state=1;} void entry(void){writer();}' });
  const variable = value.symbols().find(s => s.name === 'state')!;
  for (const mode of ['callees', 'both'] as const) {
    const graph = value.graph(variable.id, mode, 2, {}, 'write')!;
    assert.equal(graph.root.children[0].name, 'writer');
    assert.equal(graph.root.children[0].children[0].name, 'entry');
    assert.equal(graph.callers, undefined);
  }
});
test('Callees indirect records do not hide ordinary variable selection', () => {
  const source = 'void task(struct Ops *ops){ops->run();}';
  const value = index({ 'a.c': source });
  assert.equal(value.resolveAt('file:///demo/a.c', source.indexOf('ops->'))[0]?.name, 'ops');
});
test('extracts repeated actual calls and exact Unicode locations, excluding comment/string/declaration', () => {
  const file = parse('void fault(int);\nvoid task(void) { /* 한글 😀 */ fault(1);\n fault(2); /* fault(3); */ const char *s="fault(4)"; }');
  assert.equal(file.symbols.find(s => s.name === 'task')?.kind, 'function');
  const calls = file.references.filter(r => r.kind === 'call');
  assert.deepEqual(calls.map(r => [r.name, r.location.line]), [['fault', 1], ['fault', 2]]);
  assert.equal(calls[0].location.start, file.text.indexOf('fault(1)'));
});
test('filters inactive definitions and nested calls, keeps elif and unknown conditions', () => {
  const source = '#if 0\nvoid old(void) {}\n#endif\nvoid task(void) {\n#if 0\n#if 1\nold();\n#endif\n#elif 1\ncurrent();\n#else\nother();\n#endif\n#if BOARD\na();\n#else\nb();\n#endif\n}';
  const file = parse(source);
  assert.equal(file.symbols.some(s => s.name === 'old'), false);
  assert.deepEqual(file.references.filter(r => r.kind === 'call').map(r => r.name), ['current', 'a', 'b']);
  assert.ok(file.references.find(r => r.name === 'a')!.conditions.length);
  assert.ok(parse(source, 'file:///demo/a.c', false).symbols.some(s => s.name === 'old'));
});
test('file-local static calls never join same-named static functions in another file', () => {
  const value = index({ 'a.c': 'static void helper(void){}\nvoid a(void){helper();}', 'b.c': 'static void helper(void){}\nvoid b(void){helper();}' });
  const a = value.symbols().find(s => s.name === 'helper' && s.location.uri.endsWith('a.c'))!;
  assert.ok(a);
  assert.deepEqual(value.relations(a.id, 'callers').map(g => g.name), ['a']);
});
test('references include declarations and variable tables but callers exclude both', () => {
  const value = index({ 'a.c': 'void fault(void){}\nvoid task(void){fault(); fault();}', 'a.h': 'void fault(void);\nvoid (*handlers[])(void) = { fault };' });
  const fault = value.symbols().find(s => s.name === 'fault' && s.definition)!;
  assert.ok(fault);
  const refs = value.relations(fault.id, 'references');
  assert.ok(refs.some(g => g.name === 'handlers' && g.kind === 'variable'));
  assert.ok(refs.some(g => g.sites.some(s => s.kind === 'declaration')));
  const callers = value.relations(fault.id, 'callers');
  assert.deepEqual(callers.map(g => g.name), ['task']);
  assert.equal(callers[0].sites.length, 2);
});
test('parameter and local pointer shadowing are not calls to a same-named global function', () => {
  const value = index({ 'a.c': 'void fault(void){}\nvoid task(void (*fault)(void)){fault();}\nvoid other(void){void (*fault)(void)=0; fault();}' });
  const fault = value.symbols().find(s => s.name === 'fault' && s.kind === 'function' && s.definition)!;
  assert.ok(fault);
  assert.equal(value.relations(fault.id, 'callers').length, 0);
});
test('graph distinguishes function bodies, prototypes and unowned reference sites', () => {
  const value = index({ 'a.c': 'void fault(void){}\nvoid task(void){fault();}', 'a.h': 'void fault(void);' });
  // An incomplete analysis can retain a reference without its containing symbol.
  const incomplete = parse('void unknown(void){(void)&fault;}', 'file:///demo/incomplete.c');
  incomplete.symbols = [];
  incomplete.references.forEach(ref => { ref.ownerId = undefined; ref.functionId = undefined; });
  value.update(incomplete);
  const definition = value.symbols().find(s => s.name === 'fault' && s.definition)!;
  const declaration = value.symbols().find(s => s.name === 'fault' && !s.definition)!;
  const graph = value.graph(definition.id, 'references', 1)!;
  assert.equal(graph.root.definition, true);
  assert.equal(graph.root.children.find(n => n.name === 'task')!.definition, true);
  assert.equal(graph.root.children.find(n => n.sites[0]?.kind === 'declaration')!.definition, false);
  assert.equal(graph.root.children.find(n => !n.symbolId && n.sites[0]?.kind === 'reference')!.definition, undefined);
  assert.equal(value.graph(declaration.id, 'references', 0)!.root.definition, false);
});
test('ambiguous external definitions remain labelled candidates', () => {
  const value = index({ 'a.c': 'void fault(void){}', 'b.c': 'void fault(void){}', 'use.c': 'void task(void){fault();}' });
  assert.equal(value.resolveAt('file:///demo/use.c', 17).length, 2);
  const fault = value.symbols().find(s => s.name === 'fault')!;
  assert.equal(value.relations(fault.id, 'callers')[0].sites[0].ambiguous, true);
});
test('incoming function groups preserve every definition, site and caller branch', () => {
  const value = index({
    'root.c': 'void init(void){}',
    'product/data.c': 'static void apply(void){init();init();} static void config(void){apply();} void start(void){config();}',
    'copy/data.c': 'static void apply(void){init();} static void config(void){apply();} void other(void){config();}'
  });
  const id = value.symbolsNamed('init')[0].id;
  assert.equal(value.relations(id, 'callers').length, 2);
  for (const mode of ['callers', 'references', 'both'] as const) {
    const graph = value.graph(id, mode, 3)!;
    const rows = graph.callers ?? graph.root.children;
    assert.equal(rows.length, 1, mode);
    const apply = rows[0];
    assert.equal(apply.name, 'apply');
    assert.equal(new Set(apply.sites.map(site => site.id)).size, 3);
    assert.deepEqual(apply.definitionCandidates?.map(s => s.id), value.symbolsNamed('apply').map(s => s.id));
    assert.equal(apply.children.length, 1);
    const config = apply.children[0];
    assert.equal(config.name, 'config');
    assert.equal(config.sites.length, 2);
    assert.deepEqual(config.children.map(n => n.name), ['other', 'start']);
    const collapsed = value.graph(id, mode, 3, { [apply.key]: 0 })!;
    assert.equal((collapsed.callers ?? collapsed.root.children)[0].children.length, 0);
  }
});
test('grouping precedes the node limit and stops recursive copies together', () => {
  const sources: Record<string, string> = { 'root.c': 'void init(void){} void z(void){init();}' };
  for (let i = 0; i < 301; i++) sources[i + '.c'] = 'static void apply(void){init();apply();}';
  const value = index(sources);
  const graph = value.graph(value.symbolsNamed('init')[0].id, 'callers', 4)!;
  assert.equal(graph.truncated, false);
  assert.deepEqual(graph.root.children.map(n => n.name), ['apply', 'z']);
  const group = graph.root.children[0];
  assert.equal(group.sites.length, 301);
  assert.equal(group.children.length, 1);
  assert.equal(group.children[0].cycle, true);
  assert.equal(group.children[0].children.length, 0);
});
test('depth, selected-node expansion, and recursion produce finite graphs', () => {
  const value = index({ 'a.c': 'void c(void){}\nvoid b(void){c();}\nvoid a(void){b(); a();}' });
  const c = value.symbols().find(s => s.name === 'c')!;
  assert.ok(c);
  const one = value.graph(c.id, 'callers', 1)!;
  assert.equal(one.root.children[0].name, 'b');
  assert.equal(one.root.children[0].children.length, 0);
  const two = value.graph(c.id, 'callers', 1, { [one.root.children[0].key]: 1 })!;
  assert.equal(two.root.children[0].children[0].name, 'a');
  const a = value.symbols().find(s => s.name === 'a')!;
  assert.ok(value.graph(a.id, 'callers', 5)!.root.children.some(n => n.cycle));
});
test('editing and removing files invalidates old relationships', () => {
  const value = index({ 'a.c': 'void fault(void){}', 'b.c': 'void task(void){fault();}' });
  const id = value.symbols().find(s => s.name === 'fault')?.id;
  assert.ok(id);
  assert.equal(value.relations(id, 'callers').length, 1);
  value.update(parse('void task(void){}', 'file:///demo/b.c'));
  assert.equal(value.relations(id, 'callers').length, 0);
  value.remove('file:///demo/a.c');
  assert.equal(value.symbols().length, 1);
});
test('macro uses and compiler declaration attributes are not invented direct function calls', () => {
  const value = index({ 'a.c': '#define CHECK(x) fault(x)\nvoid fault(int x){}\nvoid irq(void) __interrupt(1) { CHECK(1); fault(2); }' });
  const file = value.files.get('file:///demo/a.c')!;
  assert.equal(file.references.some(r => r.name === '__interrupt' && r.kind === 'call'), false);
  const macro = value.symbols().find(s => s.name === 'CHECK')!;
  assert.equal(macro.kind, 'macro');
  const fault = value.symbols().find(s => s.name === 'fault')!;
  assert.equal(value.relations(fault.id, 'callers')[0].sites.length, 1);
});

test('local initializer calls belong to the enclosing function and preserve caller depth', () => {
  const value = index({ 'a.c': 'int target(void){return 1;} void task(void){int result=target(); int (*handler)(void)=target;} void entry(void){task();}' });
  const target = value.symbols().find(s => s.name === 'target' && s.definition)!;
  assert.deepEqual(value.relations(target.id, 'callers').map(g => [g.name, g.kind]), [['task', 'function']]);
  assert.equal(value.graph(target.id, 'callers', 2)!.root.children[0].children[0].name, 'entry');
  assert.ok(value.relations(target.id, 'references').some(g => g.name === 'handler' && g.kind === 'variable'));
});

test('prototype parameters do not shadow functions outside their parameter list', () => {
  for (const declarations of [
    'void register_cb(void (*target)(void));',
    'void register_cb(void (*callback)(int target));',
    'void register_cb(void (*callback)(int target)){}',
  ]) {
    const value = index({ 'impl.c': 'void target(void){}', 'use.c': `void target(void); ${declarations} void task(void){target();}` });
    const target = value.symbols().find(s => s.name === 'target' && s.kind === 'function' && s.definition)!;
    assert.deepEqual(value.relations(target.id, 'callers').map(g => g.name), ['task']);
  }
  const value = index({ 'a.c': 'void target(void){} void task(void){void register_cb(int target); target();}' });
  const target = value.symbols().find(s => s.name === 'target' && s.kind === 'function' && s.definition)!;
  assert.deepEqual(value.relations(target.id, 'callers').map(g => g.name), ['task']);
});

test('for initializer names stop shadowing after the loop, including unbraced bodies', () => {
  for (const body of ['{target();}', 'target();']) {
    const source = `void target(void){} void task(void){for(void (*target)(void)=0;target;)${body} target();}`;
    const value = index({ 'a.c': source });
    const target = value.symbols().find(s => s.name === 'target' && s.kind === 'function')!;
    const callers = value.relations(target.id, 'callers');
    assert.equal(callers.length, 1);
    assert.equal(callers[0].sites.length, 1);
    assert.equal(callers[0].sites[0].location.start, source.lastIndexOf('target();'));
  }
});

test('unknown conditional static retains external definition or declaration candidates', () => {
  for (const implementation of [true, false]) {
    const source = '#if BOARD\nstatic void target(void){}\n#else\nvoid target(void);\n#endif\nvoid task(void){target();}';
    const files: Record<string, string> = { 'use.c': source, 'unrelated.c': 'static void target(void){}' };
    if (implementation) files['impl.c'] = 'void target(void){}';
    const value = index(files);
    const targets = value.resolveAt('file:///demo/use.c', source.lastIndexOf('target();'));
    assert.equal(targets.length, 2);
    assert.ok(targets.some(s => s.storage === 'static' && s.location.uri.endsWith('/use.c')));
    const external = targets.find(s => s.storage === 'global')!;
    assert.ok(external);
    assert.equal(external.definition, implementation);
    const caller = value.relations(external.id, 'callers')[0];
    assert.equal(caller.name, 'task');
    assert.equal(caller.sites[0].ambiguous, true);
  }
});

test('known conditional static still shadows external definitions', () => {
  for (const condition of ['0', '1']) {
    const source = `#if ${condition}\nstatic void target(void){}\n#else\nvoid target(void);\n#endif\nvoid task(void){target();}`;
    const value = index({ 'use.c': source, 'impl.c': 'void target(void){}' });
    const targets = value.resolveAt('file:///demo/use.c', source.lastIndexOf('target();'));
    assert.equal(targets.length, 1);
    assert.equal(targets[0].storage, condition === '1' ? 'static' : 'global');
  }
});

test('prototype with a trailing attribute macro resolves to its function definition', () => {
  const source = 'static void unlock(int target) PRIVILEGED_FUNCTION;\nstatic void unlock(int target){}\nvoid task(void){unlock(1);}';
  const value = index({ 'a.c': source });
  const targets = value.resolveAt('file:///demo/a.c', source.indexOf('unlock') + 2);
  assert.equal(targets.length, 1);
  assert.equal(targets[0].name, 'unlock');
  assert.equal(targets[0].definition, true);
  assert.deepEqual(value.relations(targets[0].id, 'callers').map(g => g.name), ['task']);
  assert.ok(value.relations(targets[0].id, 'references').some(g => g.sites.some(s => s.kind === 'declaration')));
  assert.equal(value.symbols().some(s => s.name === 'PRIVILEGED_FUNCTION'), false);
  assert.ok(value.symbols().filter(s => s.name === 'target').every(s => s.scope));
});

test('variable accesses distinguish direct reads, writes, updates, addresses and explicit initialization', () => {
  const source = 'int state=0; void task(void){ int copy=state; state=copy; (state)+=2; ++state; (state)--; use(&(state)); use(state); sizeof(state); }';
  const value = index({ 'a.c': source });
  const state = value.symbols().find(s => s.name === 'state')!;
  const sites = value.relations(state.id, 'references').flatMap(g => g.sites).sort((a,b) => a.location.start-b.location.start);
  assert.deepEqual(sites.map(s => s.access), ['write', 'read', 'write', 'readwrite', 'readwrite', 'readwrite', 'address', 'read']);
  assert.equal(value.relations(state.id, 'references').find(g => g.name === 'task')!.sites.length, 7);
  const copy = value.symbols().find(s => s.name === 'copy')!;
  assert.deepEqual(value.relations(copy.id, 'references')[0].sites.map(s => s.access), ['write', 'read']);
});

test('variable filters include readwrite and continue through the using function callers', () => {
  const value = index({ 'a.c': 'int state; void reader(void){use(state);} void writer(void){state=1;} void updater(void){state++;} void escape(void){use(&state);} void entry(void){writer();}' });
  const state = value.symbols().find(s => s.name === 'state')!;
  assert.deepEqual(value.relations(state.id, 'callers', 'read').map(g => g.name), ['reader', 'updater']);
  assert.deepEqual(value.relations(state.id, 'callers', 'write').map(g => g.name), ['updater', 'writer']);
  assert.deepEqual(value.relations(state.id, 'references', 'readwrite').map(g => g.name), ['updater']);
  assert.deepEqual(value.relations(state.id, 'references', 'address').map(g => g.name), ['escape']);
  const graph = value.graph(state.id, 'callers', 2, {}, 'write')!;
  assert.equal(graph.root.children.find(n => n.name === 'writer')!.children[0].name, 'entry');
  assert.equal(graph.root.children.find(n => n.name === 'writer')!.children[0].sites[0].access, undefined);
});

test('extern variables resolve to definitions without hiding cross-file uses', () => {
  const use = 'extern int state; void task(void){state=2;}';
  const value = index({ 'a.c': 'int state;', 'use.c': use });
  const state = value.symbols().find(s => s.name === 'state' && s.definition)!;
  assert.deepEqual(value.resolveAt('file:///demo/use.c', use.indexOf('state')).map(s => s.id), [state.id]);
  assert.deepEqual(value.relations(state.id, 'references').map(g => g.name), ['task']);
  const external = index({ 'use.c': use });
  const declaration = external.symbols().find(s => s.name === 'state')!;
  assert.equal(declaration.definition, false);
  assert.equal(external.relations(declaration.id, 'references')[0].sites[0].access, 'write');
});

test('variable scope, pointer reads, inactive writes and unevaluated operands remain distinct', () => {
  const source = 'int state; void task(int *p){ *p=1; use(&*p); sizeof(*p); int state=1; state++; } void outer(void){state=3;\n#if 0\nstate=4;\n#endif\n}';
  const value = index({ 'a.c': source });
  const state = value.symbols().find(s => s.name === 'state' && !s.scope)!;
  assert.deepEqual(value.relations(state.id, 'references').map(g => [g.name,g.sites.length]), [['outer',1]]);
  const local = value.symbols().find(s => s.name === 'state' && s.scope)!;
  assert.deepEqual(value.relations(local.id, 'references')[0].sites.map(s => s.access), ['write','readwrite']);
  const p = value.symbols().find(s => s.name === 'p')!;
  assert.deepEqual(value.relations(p.id, 'references')[0].sites.map(s => s.access), ['read','read']);
});

test('block extern shadows an outer parameter and links to the external definition', () => {
  for (const definition of [true, false]) {
    const source = 'void task(int state){state=0; {extern int state; state=1;} state=2;}';
    const value = index({ 'use.c': source, ...(definition ? { 'state.c': 'int state;' } : {}) });
    const local = value.symbols().find(s => s.name === 'state' && s.storage === 'local')!;
    const external = value.symbols().find(s => s.name === 'state' && (definition ? s.definition && s.storage === 'global' : !s.definition))!;
    const positions = (id: string) => value.relations(id, 'references', 'write').flatMap(g => g.sites.map(s => s.location.start));
    assert.deepEqual(positions(local.id), [source.indexOf('state=0'), source.indexOf('state=2')]);
    assert.deepEqual(positions(external.id), [source.indexOf('state=1')]);
    for (const position of [source.indexOf('state;'), source.indexOf('state=1')])
      assert.deepEqual(value.resolveAt('file:///demo/use.c', position).map(s => s.id), [external.id]);
    const block = value.symbols().find(s => s.name === 'state' && !s.definition)!;
    assert.ok(block.scope, 'extern retains lexical scope');
  }
});

test('block extern function calls bypass a shadowed parameter', () => {
  const source = 'void task(int target){ {extern void target(void); target();} }';
  const value = index({ 'use.c': source, 'target.c': 'void target(void){}' });
  const target = value.symbols().find(s => s.name === 'target' && s.kind === 'function' && s.definition)!;
  assert.deepEqual(value.relations(target.id, 'callers').map(g => g.name), ['task']);
  const parameter = value.symbols().find(s => s.name === 'target' && s.kind === 'variable')!;
  assert.deepEqual(value.relations(parameter.id, 'references'), []);
});

test('conditional initialization writes bind only to their own definition', () => {
  for (const storage of ['static ', '']) {
    const source = `#if BOARD\n${storage}int state=1;\n#else\n${storage}int state=2;\n#endif\nvoid task(void){state++;}`;
    const value = index({ 'a.c': source });
    const targets = value.symbols().filter(s => s.name === 'state');
    assert.equal(targets.length, 2);
    for (const target of targets) {
      const writes = value.relations(target.id, 'references', 'write').flatMap(g => g.sites);
      assert.deepEqual(writes.filter(s => s.access === 'write').map(s => s.location.start), [target.location.start]);
      assert.deepEqual(writes.find(s => s.access === 'write')!.candidates, [target.id]);
      assert.equal(writes.find(s => s.access === 'readwrite')!.ambiguous, true, 'ordinary conditional uses retain both candidates');
    }
  }
});

test('updating or removing one file does not scan unchanged file records', () => {
  const value = new RelationIndex();
  const untouched = parse('void target(void){}', 'file:///demo/target.c');
  value.update(untouched);
  Object.defineProperty(untouched, 'references', { get() { throw new Error('unchanged references scanned'); } });
  Object.defineProperty(untouched, 'symbols', { get() { throw new Error('unchanged symbols scanned'); } });
  const caller = parse('void caller(void){target();}', 'file:///demo/caller.c');
  value.update(caller);
  value.update(parse('void caller(void){target(); target();}', caller.uri));
  value.remove(caller.uri);
  value.remove('file:///missing.c');
});

test('shared prototypes are not rescanned for every call site', () => {
  const value = new RelationIndex();
  const target = parse('void target(void){}', 'file:///demo/target.c');
  value.update(target);
  let definitionReads = 0;
  for (let n = 0; n < 20; n++) {
    const file = parse(`void target(void); void caller${n}(void){${'target();'.repeat(20)}}`, `file:///demo/caller${n}.c`);
    const declaration = file.symbols.find(s => s.name === 'target')!;
    Object.defineProperty(declaration, 'definition', { get() { definitionReads++; return false; } });
    value.update(file);
  }
  const groups = value.relations(target.symbols[0].id, 'callers');
  assert.equal(groups.length, 20);
  assert.equal(groups.flatMap(g => g.sites).length, 400);
  assert.ok(definitionReads < 1000, `unrelated prototypes scanned ${definitionReads} times`);
});

test('incremental replacement, rename, delete and reinsert match a fresh index', () => {
  const value = index({ 'a.c': 'void target(void){} int state;', 'b.c': 'void caller(void){target(); state++;}',
    'c.c': 'void target(void){} void caller(void){target();}' });
  const equivalent = () => {
    const fresh = new RelationIndex();
    for (const file of value.files.values()) fresh.update(file);
    for (const symbol of fresh.symbols()) {
      assert.deepEqual(value.symbol(symbol.id), fresh.symbol(symbol.id));
      for (const mode of ['references', 'callers'] as const)
        assert.deepEqual(value.graph(symbol.id, mode, 3), fresh.graph(symbol.id, mode, 3));
    }
    assert.deepEqual(value.symbols().map(s => s.id).sort(), fresh.symbols().map(s => s.id).sort());
  };
  equivalent();
  value.update(parse('void target(void){} int other;', 'file:///demo/a.c')); equivalent();
  value.update(parse('void renamed(void){target(); target();}', 'file:///demo/b.c')); equivalent();
  value.remove('file:///demo/c.c'); equivalent();
  value.update(parse('void target(void){}', 'file:///demo/c.c')); equivalent();
  value.update(parse('', 'file:///demo/a.c')); equivalent();
  value.clear(); assert.equal(value.symbols().length, 0); assert.equal(value.files.size, 0);
});

test('conditional local callback retains the direct global callee candidate', () => {
  const source = 'void target(void){} void run(void){\n#if BOARD\nvoid (*target)(void);\n#endif\ntarget();}';
  const value = index({ 'a.c': source });
  const run = value.symbols().find(s => s.name === 'run')!;
  const groups = value.relations(run.id, 'callees');
  assert.deepEqual(groups.map(g => g.callKind).sort(), ['direct', 'indirect']);
  assert.ok(groups.every(g => g.sites[0].ambiguous));
});
test('conditional block extern retains both linked global and outer local uses', () => {
  const source = 'void run(int state){{\n#if BOARD\nextern int state;\n#endif\nstate=1;}}';
  const value = index({ 'a.c': source, 'b.c': 'int state;' });
  const candidates = value.resolveAt('file:///demo/a.c', source.indexOf('state=1'));
  assert.equal(candidates.length, 2);
  assert.deepEqual(candidates.map(s => s.storage).sort(), ['global', 'local']);
  for (const candidate of candidates) assert.equal(value.relations(candidate.id, 'references')[0].sites[0].access, 'write');
});

test('embedded declaration qualifiers recover actual field and function types without shifting source', () => {
  const source = '#define INLINE inline\nstruct Reg { __IO uint32_t value; __I uint32_t status; };\nstatic INLINE void run(struct Reg *r){r->value=1;target();}';
  const file = parse(source);
  assert.deepEqual(file.issues, []);
  const field = file.symbols.find(symbol => symbol.name === 'value')!;
  assert.equal(field.type?.name, 'uint32_t');
  assert.equal(field.location.start, source.indexOf('value;'));
  assert.equal(file.symbols.find(symbol => symbol.name === 'run')?.type?.name, 'void');
  assert.ok(file.references.some(ref => ref.name === 'target' && ref.kind === 'call'));
  assert.equal(file.text, source);
  assert.equal(file.preprocessor?.find(event => event.kind === 'define')?.kind, 'define');
});

test('GNU attributes between aggregate keyword and tag preserve members and callback targets', () => {
  const source = 'void target(void){}union __attribute__((packed, aligned(4))) Data {void(*cb)(void);};union Data data={.cb=target};void run(void){data.cb();}';
  const files = analyzer.derive([parse(source)]), value = new RelationIndex();
  files.forEach(file => value.update(file));
  assert.deepEqual(files.flatMap(file => file.issues), []);
  assert.ok(!value.symbols().some(symbol => symbol.name === 'packed'));
  const run = value.symbols().find(symbol => symbol.name === 'run')!;
  assert.ok(value.relations(run.id, 'callees').some(group => group.name === 'target' && group.callKind === 'inferred'));
  const member = value.resolveAt('file:///demo/a.c', source.lastIndexOf('cb()'))[0];
  assert.equal(member?.name, 'cb');
});

test('unnamed bit fields have no symbol or diagnostic and retain named fields', () => {
  const source = 'struct Data {uint32_t :32;unsigned :0;unsigned value:3;};';
  const file = parse(source);
  assert.deepEqual(file.issues, []);
  assert.deepEqual(file.symbols.map(symbol => symbol.name), ['Data', 'value']);
  assert.equal(file.symbols[1].location.start, source.indexOf('value'));
  assert.ok(parse('struct Data {unsigned value:;};').issues.length);
});

test('conditional designated initializers retain alternative member writes and callback targets', () => {
  const source = 'void first(void){}void second(void){}void hidden(void){}struct Ops {void(*cb)(void);};struct Ops ops={\n#if BOARD\n.cb=first,\n#else\n.cb=second,\n#endif\n#if 0\n.cb=hidden,\n#endif\n};void run(void){ops.cb();}';
  const file = parse(source);
  assert.deepEqual(file.issues, []);
  const writes = file.references.filter(ref => ref.name === 'cb' && ref.access === 'write');
  assert.equal(writes.length, 2);
  assert.deepEqual(writes.map(ref => ref.conditions), [['#if BOARD'], ['else of #if BOARD']]);
  assert.ok(!file.references.some(ref => ref.name === 'hidden'));
  const value = new RelationIndex();analyzer.derive([file]).forEach(file => value.update(file));
  const run = value.symbols().find(symbol => symbol.name === 'run')!;
  const targets = value.relations(run.id, 'callees').filter(group => group.callKind === 'inferred').map(group => group.name).sort();
  assert.deepEqual(targets, ['first', 'second']);
});

test('conditional initializer macro values preserve both branches after expansion', () => {
  const source = '#define PICK first\nvoid first(void){}void second(void){}struct Ops{void(*cb)(void);};struct Ops ops={\n#if BOARD\n.cb=PICK,\n#else\n.cb=second,\n#endif\n};void run(void){ops.cb();}';
  const value = new RelationIndex(), files = analyzer.derive([parse(source)]);
  assert.deepEqual(files.flatMap(file => file.issues), []);
  files.forEach(file => value.update(file));
  const run = value.symbols().find(symbol => symbol.name === 'run')!;
  assert.deepEqual(value.relations(run.id, 'callees').filter(group => group.callKind === 'inferred').map(group => group.name).sort(), ['first', 'second']);
});

test('nested conditional positional initializers retain indices and skip literal inactive alternatives', () => {
  const source = 'void first(void){}void second(void){}void last(void){}void hidden(void){}void(*ops[])(void)={\n#if 0\nhidden,\n#elif BOARD\n#if 1\nfirst,\n#else\nhidden,\n#endif\n#else\nsecond,\n#endif\nlast};void run(void){ops[0]();ops[1]();}';
  const file = parse(source);
  assert.deepEqual(file.issues, []);
  assert.ok(!file.references.some(ref => ref.name === 'hidden'));
  const value = new RelationIndex();analyzer.derive([file]).forEach(file => value.update(file));
  const run = value.symbols().find(symbol => symbol.name === 'run')!;
  assert.deepEqual(value.relations(run.id, 'callees').filter(group => group.callKind === 'inferred').map(group => group.name).sort(), ['first', 'last', 'second']);
  const all = analyzer.analyze('file:///demo/all.c', source, false);
  assert.ok(all.references.some(ref => ref.name === 'hidden'));
});

test('initializer recovery retains real errors and ignores directive text inside comments and strings', () => {
  for (const source of [
    'struct Ops{int value;};struct Ops ops={\n#if BOARD\n.value=,\n#endif\n};',
    'struct Ops{int value;};struct Ops ops={\n#if BOARD\n.value=1,\n};',
    'struct Ops{int value;};struct Ops ops={\n#else\n.value=1,\n#endif\n};'
  ]) assert.ok(parse(source).issues.length, source);
  const source = 'const char *text="__IO INLINE __attribute__((packed))";\n/*\n#if BOARD\n#endif\n*/\n#define TYPE union __attribute__((packed)) Data\nunion __attribute__((packed)) Data{int value;};';
  const file = parse(source);
  assert.deepEqual(file.issues, []);
  assert.equal(file.preprocessor?.find(event => event.kind === 'define' && event.macro.name === 'TYPE')?.kind, 'define');
  assert.ok(file.preprocessor?.some(event => event.kind === 'define' && event.macro.body === 'union __attribute__((packed)) Data'));
  assert.equal(file.text, source);
});

test('spliced initializer conditions and directive comments preserve branches without hiding malformed conditions', () => {
  const source = 'struct Data{int value;};struct Data data={\n#if BOARD && \\\n (A || B)\n.value=1,\n#else /* fallback */\n.value=2,\n#endif /* BOARD */\n};';
  const file = parse(source);
  assert.deepEqual(file.issues, []);
  assert.equal(file.references.filter(ref => ref.name === 'value' && ref.access === 'write').length, 2);
  for (const directive of ['#if BOARD @ BAD', '#ifdef A B']) {
    assert.ok(parse(`struct Data{int value;};struct Data data={\n${directive}\n.value=1,\n#endif\n};`).issues.length, directive);
  }
});

test('conditional braced initializer alternatives resolve members at the same aggregate position', () => {
  const source = 'struct First{int state;};struct Second{int state;};struct Outer{struct First first;struct Second second;};struct Outer data={\n#if BOARD\n{.state=1},\n#else\n{.state=2},\n#endif\n};';
  const value = index({'a.c':source}), file = parse(source);
  assert.deepEqual(file.issues, []);
  for (const suffix of ['state=1', 'state=2']) {
    assert.equal(value.resolveAt('file:///demo/a.c', source.indexOf(suffix))[0]?.containerName, 'First');
  }
});

test('conditional initializer alternatives without trailing commas keep separate callback values', () => {
  const source = 'void first(void){}void second(void){}struct Ops{void(*cb)(void);};struct Ops ops={\n#if BOARD\n.cb=first\n#else\n.cb=second\n#endif\n};void run(void){ops.cb();}';
  const value = new RelationIndex(), files = analyzer.derive([parse(source)]);
  assert.deepEqual(files.flatMap(file => file.issues), []);
  files.forEach(file => value.update(file));
  const run = value.symbols().find(symbol => symbol.name === 'run')!;
  assert.deepEqual(value.relations(run.id, 'callees').filter(group => group.callKind === 'inferred').map(group => group.name).sort(), ['first', 'second']);
});

test('local conditional aggregate initializers initialize member storage for every alternative', () => {
  for (const storage of ['', 'static ']) {
    const source = 'void first(void){}void second(void){}struct Ops{void(*cb)(void);};void run(void){' + storage + 'struct Ops ops={\n#if BOARD\n.cb=first,\n#else\n.cb=second,\n#endif\n};ops.cb();}';
    const value = new RelationIndex(), files = analyzer.derive([parse(source)]);
    assert.deepEqual(files.flatMap(file => file.issues), []);
    files.forEach(file => value.update(file));
    const run = value.symbols().find(symbol => symbol.name === 'run')!;
    assert.deepEqual(value.relations(run.id, 'callees').filter(group => group.callKind === 'inferred').map(group => group.name).sort(), ['first', 'second'], storage);
  }
});

test('initializer separators preserve elif, inactive branches and scalar-expression diagnostics', () => {
  const prelude = 'void first(void){}void second(void){}struct Ops{void(*cb)(void);};';
  for (const [branch, expected] of [
    ['#if BOARD\n.cb=first\n#elif OTHER\n.cb=second\n#endif', ['first','second']],
    ['#if 0\n.cb=first\n#else\n.cb=second\n#endif', ['second']],
    ['#if 1\n.cb=first\n#else\n.cb=second\n#endif', ['first']]
  ] as const) {
    const source = prelude + `struct Ops ops={\n${branch}\n};void run(void){ops.cb();}`;
    const files = analyzer.derive([parse(source)]), value = new RelationIndex();
    assert.deepEqual(files.flatMap(file=>file.issues), []);
    files.forEach(file=>value.update(file));
    const run = value.symbols().find(symbol=>symbol.name==='run')!;
    assert.deepEqual(value.relations(run.id,'callees').filter(group=>group.callKind==='inferred').map(group=>group.name).sort(), expected);
  }
  for (const source of [
    'struct Ops{int value;};struct Ops ops={.value=(\n#if BOARD\n1\n#else\n2\n#endif\n)};',
    'struct Ops{int value;};struct Ops ops={\n#if BOARD\n.value=1 +\n#else\n.value=2\n#endif\n};'
  ]) assert.ok(parse(source).issues.length, source);
});

test('function typedef binding builds a shared header timeline only once per pass', () => {
  const types = parse('typedef int Fn(void);', 'file:///demo/types.h');
  const header = parse('#include "types.h"', 'file:///demo/api.h');
  const stream = header.preprocessor;
  let reads = 0;
  Object.defineProperty(header, 'preprocessor', { get() { reads++; return stream; } });
  const callers = Array.from({length: 32}, (_, n) => parse('#include "api.h"\nFn target;', 'file:///demo/' + n + '.c'));
  const result = bindIncludedFunctionTypes([...callers, header, types]);
  assert.ok(result.slice(0, callers.length).every(file => file.symbols.some(s => s.name === 'target' && s.kind === 'function')));
  assert.equal(reads, 1);
});

test('binding lookups reuse an include prefix while preserving source order and invalidation', () => {
  const index = new RelationIndex('bindings');
  const header = parse('static void hook(void){}', 'file:///demo/impl.h');
  const bridge = parse('#include "impl.h"\n', 'file:///demo/api.h');
  const external = parse('void hook(void){}', 'file:///demo/public.c');
  const source = parse('void before(void){hook();}\n#include "api.h"\nvoid after(void){hook();hook();}');
  for (const file of [source, bridge, header, external]) index.update(file);
  const calls = source.references.filter(ref => ref.name === 'hook');
  const lookup = (i: number) => index.resolveReference(calls[i]).map(s => s.location.uri);
  assert.deepEqual(lookup(1), [header.uri]);
  const edges = index['includesOf'].bind(index);
  let visits = 0;
  index['includesOf'] = key => { visits++; return edges(key); };
  for (let i = 0; i < 30; i++) assert.deepEqual(lookup(1 + i % 2), [header.uri]);
  assert.ok(visits <= 3, `walked ${visits} include lists for one unchanged prefix`);
  assert.deepEqual(lookup(0), [external.uri]);
  assert.deepEqual(lookup(2), [header.uri]);
  index.update(parse('#if BOARD\n#include "impl.h"\n#endif\n', bridge.uri));
  assert.deepEqual(lookup(2), [header.uri, external.uri]);
  index.remove(bridge.uri);
  assert.deepEqual(lookup(1), [external.uri]);
  index.clear();
  for (const file of [source, bridge, header, external]) index.update(file);
  assert.deepEqual(lookup(1), [header.uri]);
});

test('binding lookups in one include prefix still honor the exact prototype offset', () => {
  const index = new RelationIndex('bindings');
  const source = parse('void before(void){hook();}\nstatic void hook(void);\nvoid after(void){hook();}');
  const external = parse('void hook(void){}', 'file:///demo/public.c');
  index.update(source); index.update(external);
  const calls = source.references.filter(ref => ref.kind === 'call' && ref.name === 'hook');
  for (const i of [0, 1, 0, 1]) {
    assert.deepEqual(index.resolveReference(calls[i]).map(s => s.location.uri), [i ? source.uri : external.uri]);
  }
});

test('binding prefixes in a shared header remain specific to each translation unit', () => {
  const index = new RelationIndex('bindings');
  const header = parse('static inline void run(void){hook();}', 'file:///demo/api.h');
  const left = parse('static void hook(void){}\n#include "api.h"', 'file:///demo/left.c');
  const right = parse('#include "api.h"\nstatic void hook(void){}', 'file:///demo/right.c');
  const external = parse('void hook(void){}', 'file:///demo/public.c');
  for (const file of [left, right, external, header]) index.update(file);
  const call = header.references.find(ref => ref.name === 'hook')!;
  for (let i = 0; i < 2; i++) assert.deepEqual(index.resolveReference(call).map(s => s.location.uri), [left.uri, external.uri]);
});

test('definitions inside an enum and an initializer preserve macro order, positions and callback targets', () => {
  const source = [
    'enum Mode { START,', '#define FLAG (1 << 2)', 'END = FLAG };',
    'typedef void (*Fn)(void);', 'void first(void){} void last(void){}',
    'static Fn entries[] = { first,', '#define ROW(x) \\', '  x', 'ROW(last) };',
    'void invoke(void){entries[1]();}'
  ].join('\r\n');
  const raw = parse(source);
  assert.deepEqual(raw.issues, []);
  const definitions = raw.preprocessor?.filter(e => e.kind === 'define');
  assert.deepEqual(definitions?.map(e => e.macro.name), ['FLAG', 'ROW']);
  assert.equal(definitions?.[1].macro.location.start, source.indexOf('ROW'));
  assert.deepEqual(definitions?.[1].macro.parameters, ['x']);
  assert.equal(raw.initializers?.find(init => source.slice(init.location.start,init.location.end).includes('ROW'))?.location.end, source.indexOf(' };', source.indexOf('ROW(last)')) + 2);
  const derived = analyzer.derive([raw])[0];
  assert.deepEqual(derived.issues, []);
  assert.deepEqual(derived.references.filter(ref => ref.callKind === 'inferred').map(ref => ref.name), ['last']);
});

test('list definitions retain outer conditions and do not hide bad C or invent macros', () => {
  const source = '#ifdef BOARD\nint table[]={1,\n#define NEXT 2\nNEXT};\n#endif\n';
  const raw = parse(source);
  assert.deepEqual(raw.issues, []);
  const def = raw.preprocessor?.find(item => item.kind === 'define' && item.macro.name === 'NEXT');
  assert.deepEqual(def?.conditions, ['#ifdef BOARD']);
  assert.equal(def?.branches?.[0].value, true);
  assert.equal(parse(source.replace('#ifdef BOARD', '#if 0')).preprocessor?.some(item => item.kind === 'define') ?? false, false);
  const bad = parse('int t[]={ /*\n#define FAKE yes\n*/\n#define VALUE 2\n VALUE + };');
  assert.ok(bad.issues.length);
  assert.ok(!bad.symbols.some(s => s.name === 'FAKE'));
  assert.ok(parse('int t[]={\n#define ROW(x, ) x\n ROW(2)};').issues.length);
});

test('a trailing ATTRIBUTE_UNUSED on an initialized array keeps its actual declarator', () => {
  const source = 'typedef struct { int code; } Item; static const Item items[] ATTRIBUTE_UNUSED = {{1},{2}};';
  const raw = parse(source);
  assert.deepEqual(raw.issues, []);
  assert.ok(raw.symbols.some(s => s.kind === 'variable' && s.name === 'items' && s.location.start === source.indexOf('items')));
  assert.ok(!raw.symbols.some(s => s.name === 'ATTRIBUTE_UNUSED'));
  assert.equal(parse('int ATTRIBUTE_UNUSED = 1;').symbols[0].name, 'ATTRIBUTE_UNUSED');
  assert.ok(parse(source.replace('ATTRIBUTE_UNUSED', 'random_identifier')).issues.length);
  assert.ok(parse(source.replace('{{1},{2}}', '{1 + }')).issues.length);
});

for (const list of ['enum Mode { START,', 'int opts[]={0,']) {
  for (const guard of ['BOARD', '1', '0']) test('conditional list macros keep their branch in ' + list + ' ' + guard, () => {
    const raw = parse(['typedef void (*Fn)(void); void first(void){} void last(void){}', list,
      '#if ' + guard, '#define SELECT first', '#else', '#define SELECT last', '#endif',
      list.startsWith('enum') ? 'END };' : '1};', 'Fn tab[]={SELECT}; void run(void){tab[0]();}'].join('\n'));
    const derived = analyzer.derive([raw])[0];
    const calls = derived.references.filter(ref => ref.callKind === 'inferred').map(ref => ref.name).sort();
    assert.deepEqual(calls, guard === 'BOARD' ? ['first', 'last'] : guard === '1' ? ['first'] : ['last']);
    assert.deepEqual(derived.issues, []);
  });
}
for (const suffix of ['', ' ATTRIBUTE_UNUSED']) test('macro before the first initializer entry' + suffix, () => {
  const raw = parse('typedef void (*Fn)(void); void first(void){} Fn tab[]' + suffix + '={\n#define SELECT first\nSELECT}; void run(void){tab[0]();}');
  assert.deepEqual(raw.issues, []);
  assert.ok(raw.symbols.some(s => s.name === 'tab'));
  assert.deepEqual(analyzer.derive([raw])[0].references.filter(ref => ref.callKind === 'inferred').map(ref => ref.name), ['first']);
});

test('undef inside a table prevents a stale callback, including across a trailing array annotation', () => {
  const raw = parse('typedef void (*Fn)(void); void SELECT(void){} void first(void){} int a[]={0,\n#define SELECT first\n#undef SELECT\n1}; Fn tab[] /*note*/ ATTRIBUTE_UNUSED = {SELECT}; void run(void){tab[0]();}');
  assert.deepEqual(raw.issues, []);
  assert.deepEqual(raw.preprocessor?.map(e => e.kind), ['define','undef']);
  assert.deepEqual(analyzer.derive([raw])[0].references.filter(ref => ref.callKind === 'inferred').map(ref => ref.name), ['SELECT']);
});

test('mutually exclusive enum members do not count twice after macro recovery', () => {
  const raw = parse('enum Id { START,\n#define FLAG 1\n#if BOARD\nA,\n#else\nB,\n#endif\nEND };');
  const values = new Map(raw.enumValues?.[0].entries);
  assert.equal(values.get('START'), 0);
  assert.ok(!values.has('END') || values.get('END') === 2);
});

for (const directive of ['#else', '#elif 1']) test('a cast before an inactive first alternative stays on the active entry ' + directive, () => {
  const raw = parse(['typedef void (*Fn)(void); void first(void){} void last(void){} Fn tab[]={(Fn)',
    '#if 0', 'first', directive, 'last', '#endif', ',first}; void run(void){tab[1]();}'].join('\n'));
  const derived = analyzer.derive([raw])[0];
  assert.deepEqual(derived.issues, []);
  assert.deepEqual(derived.references.filter(ref=>ref.callKind==='inferred').map(ref=>ref.name), ['first']);
});

test('conditional designated entries keep implicit separators on macro re-expansion', () => {
  const raw = parse('typedef void (*Fn)(void); void first(void){} void last(void){} Fn tab[]={\n#define A first\n#if BOARD\n[0]=A\n#else\n[0]=last\n#endif\n}; void run(void){tab[0]();}');
  const derived = analyzer.derive([raw])[0];
  assert.deepEqual(derived.issues, []);
  assert.deepEqual(derived.references.filter(ref=>ref.callKind==='inferred').map(ref=>ref.name).sort(), ['first','last']);
});

for (const comment of ['// note','/* note */']) test('a commented undef in a list cancels a prior definition ' + comment, () => {
  const raw = parse('typedef void (*Fn)(void); void SELECT(void){} void first(void){}\n#define SELECT first\nint a[]={0,\n#undef SELECT ' + comment + '\n1}; Fn tab[]={SELECT}; void run(void){tab[0]();}');
  assert.deepEqual(raw.issues, []);
  assert.deepEqual(analyzer.derive([raw])[0].references.filter(ref=>ref.callKind==='inferred').map(ref=>ref.name), ['SELECT']);
});

test('an object macro can declare more than one enum member', () => {
  const raw = parse('enum Id { START,\n#define MEMBERS A,B\nMEMBERS,\nEND };');
  const values = new Map(raw.enumValues?.[0].entries);
  assert.equal(values.get('START'),0);
  assert.ok(!values.has('END') || values.get('END') === 3);
});

test('enum values use only object macros visible at the member declaration', () => {
  const values = (text: string) => new Map(parse(text).enumValues?.[0].entries);
  const mixed = values('#define MEMBERS A,B\nenum Id { START,\n#define FLAG 1\nMEMBERS, END };');
  assert.ok(!mixed.has('END') || mixed.get('END') === 3);
  assert.equal(values('enum Id { START, VALUE, END }; int a[]={0,\n#define VALUE 0\nVALUE};').get('END'), 2);
  assert.equal(values('#define VALUE 0\nenum Id { START,\n#undef VALUE\nVALUE, END };').get('END'), 2);
});

for (const [branches, expected] of [
  ['[0]=A\n#elif 0\n[0]=other', ['first', 'last']],
  ['#if B\n[0]=A\n#else\n[0]=other\n#endif', ['first', 'last', 'other']]
] as const) test('conditional table keeps alternatives across inactive or nested branches ' + expected.length, () => {
  const raw = parse(['typedef void (*Fn)(void); void first(void){} void last(void){} void other(void){} Fn tab[]={',
    '#define A first', '#if BOARD', branches, '#else', '[0]=last', '#endif', '}; void run(void){tab[0]();}'].join('\n'));
  const derived = analyzer.derive([raw])[0];
  assert.deepEqual(derived.issues, []);
  assert.deepEqual(derived.references.filter(ref=>ref.callKind==='inferred').map(ref=>ref.name).sort(), expected);
});

test('RTOS declaration suffixes preserve prototypes, arguments and spelling without syntax noise',()=>{
  const text=`#if FEATURE
static void unlock(int target) PRIVILEGED_FUNCTION;
int MPU_read(void *ctx) FREERTOS_SYSTEM_CALL;
static void start(void) __attribute__((naked)) PRIVILEGED_FUNCTION;
#endif
int PRIVILEGED_FUNCTION;
void run(void){ unlock(0); }`;
  const f=parse(text);
  assert.deepEqual(f.issues,[]);
  for (const name of ['unlock','MPU_read','start']) {
    const fn=f.symbols.find(s=>s.name===name && s.kind==='function');
    assert.ok(fn && !fn.definition);
    assert.equal(fn.location.start,text.indexOf(name));
    assert.ok(fn.conditions.length);
  }
  assert.ok(f.symbols.some(s=>s.name==='PRIVILEGED_FUNCTION' && s.kind==='variable'));
  assert.ok(parse('void bad(, int x) PRIVILEGED_FUNCTION;').issues.length);
});

test('packed lwIP field wrappers expose real member names, source positions and array types',()=>{
  const text='struct frame { PACK_STRUCT_FIELD(unsigned short seq); PACK_STRUCT_FLD_8(char data[4]); PACK_STRUCT_FLD_S(struct peer addr); };';
  const f=parse(text);
  assert.deepEqual(f.issues,[]);
  for (const name of ['seq','data','addr']) {
    const field=f.symbols.find(s=>s.name===name && s.memberOf);
    assert.ok(field?.memberOf,name);
    assert.equal(field.location.start,text.indexOf(name));
    if (name==='data') assert.ok(field.type?.layers.includes('array'));
  }
  assert.ok(parse('struct frame { PACK_STRUCT_FIELD(int @seq); };').issues.length);
  const call=parse('void test(void){ PACK_STRUCT_FIELD(s); }');
  assert.ok(call.references.some(ref=>ref.name==='PACK_STRUCT_FIELD' && ref.kind==='call'));
});
