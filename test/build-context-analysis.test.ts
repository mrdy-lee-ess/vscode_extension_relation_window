import { PreviewTrees } from '../src/navigation-preview';
import { Parser } from 'web-tree-sitter';
import { WorkerReferences } from '../src/worker-references';
import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { createAnalyzer } from '../src/analyzer';
import { BuildAnalysis } from '../src/build-analysis';
import { BuildProfile, fingerprintBuildInput, normalizeCompileContext } from '../src/build-context';
import { observedProfile } from '../src/observed-compiler';
import { RelationIndex } from '../src/relations';
import { AnalysisWorkBudget } from '../src/analysis-budget';
import { localDispatch } from '../src/local-dispatch';
import { IncrementalAnalysis } from '../src/incremental-analysis';
import { FileAnalysis } from '../src/model';
import { readdirSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { buildFixture } from './build-fixtures';
import { extractStaticBuildOptions } from '../src/build-options';

let parser: Awaited<ReturnType<typeof createAnalyzer>>;
before(async () => { parser = await createAnalyzer(path.resolve('node_modules/web-tree-sitter/web-tree-sitter.wasm'), path.resolve('node_modules/tree-sitter-c/tree-sitter-c.wasm')); });
test('repeated headers reuse syntax only, keeping macro-dependent signatures and occurrence IDs distinct', async () => {
  const source = '#include "shared.h"\n#include "signature.h"';
  const f = buildFixture({ 'a.c': source, 'b.c': source,
    'shared.h': '#define OFFSET 12\nstatic int helper(void) {return OFFSET;}',
    'signature.h': 'FN(int, target) {return helper();}' });
  const raw = [...f.texts].map(([uri, text]) => parser.analyze(uri, text));
  const units = await Promise.all(['a.c', 'b.c'].map((name, i) => normalizeCompileContext({
    profileId: 'A', sourceUri: 'file:///p/' + name, cwdUri: 'file:///p', dialect: 'posix', evidence: [],
    argv: ['gcc', i ? '-DFN(r,n)=r n(void)' : '-DFN(r,n)=static r n(void)', '-c', name]
  }, f.fs)));
  const profile = { ...(await fixture()).profile, units };
  let parses = 0;
  const observed: typeof parser = { ...parser, analyze(...args) {
    if (args[0].endsWith('/shared.h')) parses++;
    return parser.analyze(...args);
  } };
  const prepared = await new BuildAnalysis().prepare(observed, raw, profile, new AnalysisWorkBudget());
  const shared = prepared.filter(file => file.uri.endsWith('/shared.h'));
  assert.equal(shared.length, 2);
  assert.notEqual(shared[0].context!.key, shared[1].context!.key);
  assert.notEqual(shared[0].symbols[0].id, shared[1].symbols[0].id);
  assert.deepEqual(prepared.flatMap(file => file.symbols.filter(s => s.name === 'target').map(s => s.storage)), ['static', 'global']);
  for (const file of shared) {
    const definition = file.preprocessor!.find(event => event.kind === 'define')!;
    assert.equal(definition.macro.location.context, file.context!.key);
    assert.equal(definition.macro.location, file.symbols[0].location, 'retain the declaration location shared by parser facts');
  }
  assert.equal(parses, 1);
  assert.equal(shared[0].directives, shared[1].directives, 'share context-independent offsets only');
});

test('embedded GCC database options select a header and callback without assuming driver defaults', async () => {
  const f = buildFixture({
    'app.c': '#include <ops.h>\nvoid first(void){} void second(void){}\nvoid run(void){CB cb=TARGET; cb();}',
    'inc/ops.h': 'typedef void (*CB)(void);\n#if MODE == 1\n#define TARGET first\n#else\n#define TARGET second\n#endif\n' +
      '#ifdef __CHAR_UNSIGNED__\nint unsigned_char;\n#else\nint other_char;\n#endif'
  });
  const files = [...f.texts].map(([uri, text]) => parser.analyze(uri, text, true, { expandMacros: true, propagateCallbacks: true }));
  const entry = { id: 'gcc', rootUri: 'file:///p', entryUri: 'file:///p/compile_commands.json', cwdUri: 'file:///p', dialect: 'compilation-database' as const, args: [], evidence: [] };
  const build = new BuildAnalysis();
  for (const mode of [1, 2]) {
    const args = ['arm-none-eabi-gcc', '-mcpu=cortex-m7', '-funsigned-char', '-pedantic', '-funsigned-bitfields',
      '-specs=nano.specs', '-specs=nosys.specs', '-Iinc', '-DMODE=0', '-UMODE', '-D', 'MODE=' + mode, '-c', 'app.c'];
    f.texts.set(entry.entryUri, JSON.stringify([{ directory: '/p', file: 'app.c', arguments: args }]));
    const profile = await extractStaticBuildOptions(f.fs, entry, files.map(file => file.uri), {});
    const input = await build.prepare(parser, files, profile, new AnalysisWorkBudget());
    assert.ok(input.some(file => file.uri.endsWith('/inc/ops.h')), 'the explicit include path is usable');
    assert.equal(profile.coverage, 'partial');
    assert.equal(profile.units[0].status, 'partial');
    assert.equal(profile.units[0].builtins, 'unknown');
    assert.ok(input.every(file => file.issues.some(issue => /GCC .*specs/.test(issue))));
    const index = new RelationIndex();
    parser.derive(input).forEach(file => index.update(file));
    assert.ok(index.symbolsNamed('unsigned_char').length && index.symbolsNamed('other_char').length);
    const run = index.symbolsNamed('run').find(s => s.definition)!;
    const calls = index.relations(run.id, 'callees').filter(r => r.callKind === 'inferred');
    assert.deepEqual(calls.map(r => r.name), [mode === 1 ? 'first' : 'second']);
    const call = calls[0].sites.find(site => site.callKind === 'inferred');
    assert.ok(call?.inference?.incomplete && call.inference.reasons.some(reason => /GCC .*specs/.test(reason)));
  }
});

test('unresolved preprocessing keeps both branches, including alongside standard GCC specs', async () => {
  const text = '#if MODE == 1\nvoid first(void){}\n#else\nvoid second(void){}\n#endif';
  const f = buildFixture({ 'app.c': text, 'inc/forced.h': '#define MODE 1' });
  const files = [...f.texts].map(([uri, source]) => parser.analyze(uri, source));
  const entry = { id: 'gcc', rootUri: 'file:///p', entryUri: 'file:///p/compile_commands.json', cwdUri: 'file:///p', dialect: 'compilation-database' as const, args: [], evidence: [] };
  for (const flags of [['-Wp,-UMODE'], ['-specs=nano.specs', '-funknown'], ['-specs=./nano.specs'], ['--specs=custom.specs'],
    ['-specs=nosys.specs', '@missing.rsp'], ['-specs=nano.specs', '-Xpreprocessor', '-UMODE'], ['-specs=nano.specs', '-isystem', 'inc'],
    ['-specs=nano.specs', '-x', 'c++']]) {
    const args = ['arm-none-eabi-gcc', '-DMODE=1', '-include', 'inc/forced.h', ...flags, '-c', 'app.c'];
    f.texts.set(entry.entryUri, JSON.stringify([{ directory: '/p', file: 'app.c', arguments: args }]));
    const profile = await extractStaticBuildOptions(f.fs, entry, files.map(file => file.uri), {});
    assert.equal(profile.units[0].status, 'partial', flags.join(' '));
    const input = await new BuildAnalysis().prepare(parser, files, profile, new AnalysisWorkBudget());
    assert.deepEqual(input.map(file => file.uri), ['file:///p/app.c'], flags.join(' '));
    assert.deepEqual(input[0].symbols.map(s => s.name), ['first', 'second'], flags.join(' '));
  }
});

test('RBMS Diab options and shared-prefix rules preserve callbacks through cold, warm and debug refreshes',async()=>{
  const make=(debug:boolean)=>'OBJS=out/\nSHARED=out/share/\nall: out/share/app/a.o\nout/share/app/a.o: CFLAGS := -tPPCE200Z4251N3VES:simple -g3 -Xsmall-data=0 -Xmake-dependency=4 -Xstop-on-warning -Iinc -DMODE='+(debug?'2 -DDEBUG_TEST':'1')+'\n$(OBJS)%.o $(SHARED)%.o: %.c\n\tdcc $(CFLAGS) -c $< -o $@\n';
  const source='#include <ops.h>\nvoid first(void){}void second(void){}\nvoid run(void){CB cb=TARGET;cb();}';
  const f=buildFixture({Makefile:make(false),'app/a.c':source,'inc/ops.h':'typedef void(*CB)(void);\n#if MODE==1\n#define TARGET first\n#else\n#define TARGET second\n#endif\n'});
  const raw=[...f.texts].filter(([uri])=>/\.(c|h)$/.test(uri)).map(([uri,text])=>parser.analyze(uri,text,true,{expandMacros:true,propagateCallbacks:true}));
  const entry={id:'rbms',rootUri:'file:///p',entryUri:'file:///p/Makefile',cwdUri:'file:///p',dialect:'make' as const,args:[],evidence:[]},build=new BuildAnalysis();
  for(const debug of [false,false,true]){
    f.texts.set('file:///p/Makefile',make(debug));
    const profile=await extractStaticBuildOptions(f.fs,entry,['file:///p/app/a.c'],{});
    assert.equal(profile.units[0].status,'resolved');
    assert.equal(profile.units[0].macroActions.some(a=>a.name==='DEBUG_TEST'),debug);
    const prepared=await build.prepare(parser,raw,profile,new AnalysisWorkBudget()),index=new RelationIndex();
    parser.derive(prepared).forEach(file=>index.update(file));
    const run=index.symbols().find(s=>s.name==='run'&&s.definition)!;
    assert.deepEqual(index.relations(run.id,'callees').filter(r=>r.callKind==='inferred').map(r=>r.name),[debug?'second':'first']);
  }
});
test('GCC and Diab Make target options select the correct callback cold, warm and after configuration edit',async()=>{
  for(const compiler of ['gcc','dcc']){
    const make=(mode:number)=>`CC=${compiler}\nOBJS := $(addprefix out/,a.o)\nall: $(OBJS)\nout/a.o: CFLAGS := -DMODE=${mode}\nout/%.o: %.c\n\t$(CC) $(CFLAGS) -c $< -o $@`;
    const f=buildFixture({Makefile:make(1),'a.c':'void first(void){}void second(void){}\n#if MODE==1\n#define TARGET first\n#else\n#define TARGET second\n#endif\nvoid run(void){void(*cb)(void)=TARGET;cb();}'});
    const raw=[parser.analyze('file:///p/a.c',f.texts.get('file:///p/a.c')!,true,{expandMacros:true,propagateCallbacks:true})];
    const entry={id:'x',rootUri:'file:///p',entryUri:'file:///p/Makefile',cwdUri:'file:///p',dialect:'make' as const,args:[],evidence:[]},build=new BuildAnalysis();
    for(const mode of [1,1,2]){
      f.texts.set('file:///p/Makefile',make(mode));const profile=await extractStaticBuildOptions(f.fs,entry,['file:///p/a.c'],{});
      assert.equal(profile.units[0].membership,'included');assert.equal(profile.units[0].status,'resolved');
      const prepared=await build.prepare(parser,raw,profile,new AnalysisWorkBudget()),index=new RelationIndex();parser.derive(prepared).forEach(file=>index.update(file));
      const run=index.symbols().find(s=>s.name==='run'&&s.definition)!;
      assert.deepEqual(index.relations(run.id,'callees').filter(r=>r.callKind==='inferred').map(r=>r.name),[mode===1?'first':'second']);
    }
  }
});
test('an unevaluated generated header cannot prune branches using an old disk copy',async()=>{
  const f=buildFixture({Makefile:'CC=gcc\nall: a.o\na.o: a.c | generated.h\n\t$(CC) -c $<\ngenerated.h:\n\tsh gen.sh > $@',
    'a.c':'#include "generated.h"\nvoid first(void){}void second(void){}\n#if MODE==1\n#define PICK() first()\n#else\n#define PICK() second()\n#endif\nvoid run(void){PICK();}', 'generated.h':'#define MODE 1'});
  const profile=await extractStaticBuildOptions(f.fs,{id:'x',rootUri:'file:///p',entryUri:'file:///p/Makefile',cwdUri:'file:///p',dialect:'make',args:[],evidence:[]},['file:///p/a.c'],{});
  const raw=[...f.texts].filter(([uri])=>/\.(?:c|h)$/.test(uri)).map(([uri,text])=>parser.analyze(uri,text,true,{expandMacros:true,propagateCallbacks:true}));
  const input=await new BuildAnalysis().prepare(parser,raw,profile,new AnalysisWorkBudget()),index=new RelationIndex();parser.derive(input).forEach(file=>index.update(file));
  const owner=index.symbols().find(s=>s.name==='run'&&s.definition)!;
  assert.deepEqual(index.relations(owner.id,'callees').filter(r=>r.callKind==='expanded').map(r=>r.name).sort(),['first','second']);
  assert.ok(input.some(file=>file.issues.some(issue=>/generated|unavailable|not found/i.test(issue))));
});
async function fixture() {
  const sources = {
    'a.c': '#include "ops.h"\nvoid run_a(void){invoke();}', 'b.c': '#include "ops.h"\nvoid run_b(void){invoke();}',
    'targets.c': 'void first(void){} void second(void){}',
    'inc/ops.h': 'typedef void(*CB)(void);void first(void);void second(void);\n#if MODE==1\nstatic CB saved=first;\n#else\nstatic CB saved=second;\n#endif\nstatic void invoke(void){saved();}'
  };
  const f = buildFixture(sources), raw = [...f.texts].map(([uri, text]) => parser.analyze(uri, text, true, { expandMacros: true, propagateCallbacks: true }));
  const entry = { id: 'A', rootUri: 'file:///p', entryUri: 'file:///p/Makefile', cwdUri: 'file:///p', dialect: 'make' as const, args: [], evidence: [] };
  const units = await Promise.all(['a.c', 'b.c', 'targets.c'].map((name, n) => normalizeCompileContext({ profileId: 'A', sourceUri: 'file:///p/' + name, cwdUri: 'file:///p', argv: ['gcc', '-DMODE=' + (n + 1), '-Iinc', '-c', name], dialect: 'posix', evidence: [] }, f.fs)));
  const profile: BuildProfile = { id: 'A', entry, fingerprint: 'A-config', units, coverage: 'partial', dependencies: [], relevantEnvironment: [], issues: [] };
  return { raw, profile };
}
test('nested callback fields respect macro bindings inherited by an included setter', async () => {
  for (const [define,expected] of [['#define done alt','b'],['#define done alt\n#undef done','a'],['#define done() alt','a']]) {
    const f = buildFixture({
      'app.c': 'typedef void(*CB)(void);struct Ops{CB done,alt;};struct Init{const struct Ops *ops;};'+
        'static void a(void){}static void b(void){}static const struct Ops table={.done=a,.alt=b};\n'+
        define+'\n#include "setter.h"\nvoid init(void){struct Init i;i.ops=&table;install(&i);}',
      'setter.h': 'static CB cb;static void install(const struct Init *p){cb=p->ops->done;}void finish(void){cb();}'
    });
    const raw=[...f.texts].map(([uri,text])=>parser.analyze(uri,text));
    const unit=await normalizeCompileContext({profileId:'A',sourceUri:'file:///p/app.c',cwdUri:'file:///p',
      argv:['gcc','-c','app.c'],dialect:'posix',evidence:[]},f.fs);
    const profile={...(await fixture()).profile,units:[unit]};
    const files=await new BuildAnalysis().prepare(parser,raw,profile,new AnalysisWorkBudget());
    const calls=(result:FileAnalysis[])=>result.find(file=>file.uri.endsWith('/setter.h'))!.references
      .filter(ref=>ref.kind==='call' && ref.targetId).map(ref=>ref.name);
    assert.deepEqual(calls(parser.basic(files)),expected==='b'?[]:['a'],define);
    assert.deepEqual(calls(parser.derive(files)),[expected],define);
  }
});

test('a command-line macro can redirect the address of a nested callback table',async()=>{
  const types='typedef void(*CB)(void);struct Ops{CB done;};struct Init{const struct Ops *ops;};';
  const f=buildFixture({
    'table.c':types+'void a(void){}void b(void){}const struct Ops table={.done=a};const struct Ops other={.done=b};',
    'app.c':types+'extern const struct Ops table;static CB cb;void install(const struct Init *p){cb=p->ops->done;}'+
      'void init(void){struct Init i;i.ops=&table;install(&i);}void run(void){cb();}'
  });
  const raw=[...f.texts].map(([uri,text])=>parser.analyze(uri,text));
  const units=await Promise.all(['app.c','table.c'].map(name=>normalizeCompileContext({profileId:'A',
    sourceUri:'file:///p/'+name,cwdUri:'file:///p',dialect:'posix',evidence:[],
    argv:['gcc',...(name==='app.c'?['-Dtable=other']:[]),'-c',name]},f.fs)));
  const files=await new BuildAnalysis().prepare(parser,raw,{...(await fixture()).profile,units},new AnalysisWorkBudget());
  const calls=(result:FileAnalysis[])=>result.find(file=>file.uri.endsWith('/app.c'))!.references
    .filter(ref=>ref.kind==='call' && ref.targetId && ['a','b'].includes(ref.name)).map(ref=>ref.name);
  assert.deepEqual(calls(parser.basic(files)),[]);
  assert.deepEqual(calls(parser.derive(files)),['b']);
});

test('build analysis checks large header headroom before preprocessing and again before parse or disk restore', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'dynsight-build-large-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const { raw, profile } = await fixture();
  profile.units = profile.units.slice(0, 1);
  const header = raw.find(file => file.uri.endsWith('/ops.h'))!;
  header.text = '/*' + ' '.repeat(2_000_000) + '*/\n' + header.text;
  const observed: typeof parser = { ...parser, analyze(...args) {
    if (args[0] === header.uri) assert.fail('loaded large header without room');
    return parser.analyze(...args);
  } };
  for (const stopAt of [1, 2]) {
    let reservations = 0;
    await assert.rejects(new BuildAnalysis().prepare(observed, raw, profile, new AnalysisWorkBudget(),
      undefined, undefined, '', (bytes = 0) => {
        if (!bytes) return false;
        assert.equal(bytes, header.text.length * 128);
        return ++reservations === stopAt;
      }), /Build preprocessing memory budget/);
    assert.equal(reservations, stopAt);
  }
  const cold = new BuildAnalysis();
  await cold.setCache(directory, 'large');
  const prepared = await cold.prepare(parser, raw, profile, new AnalysisWorkBudget());
  assert.ok((await cold.save(prepared, parser.derive(prepared)))?.saved);
  const warm = new BuildAnalysis();
  await warm.setCache(directory, 'large');
  let reservations = 0;
  await assert.rejects(warm.prepare(observed, raw, profile, new AnalysisWorkBudget(), undefined, undefined, '',
    (bytes = 0) => bytes > 0 && ++reservations === 2), /Build preprocessing memory budget/);
  assert.equal(reservations, 2);
});

test('cancelling a build cache publication preserves the previous build facts', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'dynsight-build-cache-cancel-'));
  try {
    const { raw, profile } = await fixture(), build = new BuildAnalysis();
    await build.setCache(directory, 'profile-key');
    const prepared = await build.prepare(parser, raw, profile, new AnalysisWorkBudget());
    const derived = parser.derive(prepared);
    assert.equal((await build.save(prepared, derived))?.saved, true);
    const manifest = path.join(directory, 'manifest.json'), previous = await readFile(manifest);
    const cancelled = () => readdirSync(directory).some(name => name.endsWith('.tmp.backup'));
    assert.equal((await build.save(prepared, derived, undefined, cancelled))?.saved, false);
    assert.deepEqual(await readFile(manifest), previous);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('restored source and header retain shared macro events after validating their contexts', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'dynsight-build-events-'));
  try {
    const f = buildFixture({ 'a.c': '#include "config.h"\nint enabled;', 'config.h': '#define ENABLED 1' });
    const raw = [...f.texts].map(([uri, text]) => parser.analyze(uri, text));
    const unit = await normalizeCompileContext({ profileId: 'A', sourceUri: 'file:///p/a.c', cwdUri: 'file:///p',
      argv: ['gcc', '-c', 'a.c'], dialect: 'posix', evidence: [] }, f.fs);
    const profile = { ...(await fixture()).profile, units: [unit] };
    const cold = new BuildAnalysis();
    await cold.setCache(directory, profile.fingerprint);
    const input = await cold.prepare(parser, raw, profile, new AnalysisWorkBudget());
    assert.equal((await cold.save(input, parser.derive(input)))?.saved, true);
    const warm = new BuildAnalysis();
    await warm.setCache(directory, profile.fingerprint);
    const restored = await warm.prepare(parser, raw, profile, new AnalysisWorkBudget());
    const derived = warm.cachedDerived(restored);
    assert.ok(derived);
    const event = restored[0].context!.prepared.timeline[0].value;
    assert.equal(event.kind, 'define');
    assert.equal(restored[1].context!.prepared.timeline[0].value, event);
    assert.equal(derived[1].context, restored[1].context);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('shared header members show uses across translation units with the original access and navigation context', async t => {
  const { profile } = await fixture();
  const header = 'struct Power { int warning, fault; }; struct Table { struct Power ocpf_diag_conf; };';
  const read = '#include "table.h"\nstruct Power *apply(struct Table *table){return &table->ocpf_diag_conf;}';
  const write = '#include "table.h"\nvoid defaults(struct Table flash){flash.ocpf_diag_conf.warning=1; flash.ocpf_diag_conf.fault=2;}';
  const f = buildFixture({ 'inc/table.h': header, 'inc/generated.h': header, 'a.c': read, 'b.c': write,
    'targets.c': write.replace('table.h', 'generated.h').replace('defaults', 'unrelated') });
  const raw = [...f.texts].map(([uri, text]) => parser.analyze(uri, text));
  const prepared = await new BuildAnalysis().prepare(parser, raw, profile, new AnalysisWorkBudget());
  const index = new RelationIndex('paged');
  t.after(() => index.dispose());
  parser.basic(prepared).forEach(file => index.update(file));
  const [a] = index.resolveAt('file:///p/a.c', read.indexOf('ocpf_diag_conf'));
  const [b] = index.resolveAt('file:///p/b.c', write.indexOf('ocpf_diag_conf'));
  assert.notEqual(a.id, b.id);
  for (const field of [a, b]) {
    const graph = index.graph(field.id, 'references', 1)!;
    assert.deepEqual(graph.root.children.map(node => [node.name, node.sites.map(site => site.access)]),
      [['apply', ['address']], ['defaults', ['read', 'read']]]);
    assert.deepEqual(index.relations(field.id, 'references', 'address').map(row => row.name), ['apply']);
    const [defaults] = index.relations(field.id, 'references', 'read');
    assert.equal(defaults.name, 'defaults');
    assert.deepEqual(defaults.sites[0].candidates, [b.id]);
    assert.equal(defaults.sites[0].location.context, index.fileAt('file:///p/b.c')!.context!.key);
    assert.equal(defaults.sites[0].ambiguous, false);
    assert.deepEqual(index.relations(field.id, 'references', 'write'), []);
  }
  const [warning] = index.resolveAt(a.location.context!, header.indexOf('warning'));
  assert.deepEqual(index.relations(warning.id, 'references', 'write').map(row => row.name), ['defaults']);
});

test('conditional field and aggregate declarations in the same header stay separate', async () => {
  const { profile } = await fixture();
  const header = '#if MODE == 1\nstruct A {\n#else\nstruct A {\n#endif\nint common; };\n' +
    'struct B {\n#if MODE == 1\nint value;\n#else\nint value;\n#endif\n};';
  const source = '#include "types.h"\nint first(struct A a, struct B b){return a.common + b.value;}';
  const other = source.replace('first', 'second');
  const f = buildFixture({ 'inc/types.h': header, 'a.c': source, 'b.c': other });
  const raw = [...f.texts].map(([uri, text]) => parser.analyze(uri, text));
  const prepared = await new BuildAnalysis().prepare(parser, raw, profile, new AnalysisWorkBudget());
  const index = new RelationIndex();
  prepared.forEach(file => index.update(file));
  for (const name of ['common', 'value']) {
    const [field] = index.resolveAt('file:///p/a.c', source.indexOf(name));
    const [variant] = index.resolveAt('file:///p/b.c', other.indexOf(name));
    assert.deepEqual(index.relations(field.id, 'references').map(row => row.name), ['first']);
    assert.deepEqual(index.relations(variant.id, 'references').map(row => row.name), ['second']);
  }
});

test('same header has independent static storage and callback targets in each translation unit', async () => {
  const { raw, profile } = await fixture(), build = new BuildAnalysis();
  const input = await build.prepare(parser, raw, profile, new AnalysisWorkBudget());
  const derived = parser.derive(input), index = new RelationIndex(); derived.forEach(file => index.update(file));
  const invokes = index.symbols().filter(s => s.name === 'invoke' && s.definition);
  assert.equal(invokes.length, 2); assert.notEqual(invokes[0].id, invokes[1].id);
  assert.deepEqual(invokes.map(s => index.relations(s.id, 'callees').filter(r => r.callKind === 'inferred').map(r => r.name).sort()), [['first'], ['second']]);
  assert.ok(index.relations(invokes[0].id,'callees').filter(r=>r.callKind==='inferred').every(group=>group.sites.every(site=>site.inference?.incomplete&&site.inference.reasons.some(reason=>/link membership/i.test(reason)))));
  const owners = ['run_a', 'run_b'].map(name => index.symbols().find(s => s.name === name)!);
  const callees = owners.map(s => index.relations(s.id, 'callees').flatMap(r => r.symbol ? [r.symbol.id] : []));
  assert.deepEqual(callees, [[invokes[0].id], [invokes[1].id]]);
});
test('warm preparation reuses unchanged units and reparses only affected sources', async () => {
  const { raw, profile } = await fixture(), build = new BuildAnalysis();
  const first = await build.prepare(parser, raw, profile, new AnalysisWorkBudget());
  const warm = await build.prepare(parser, raw, profile, new AnalysisWorkBudget());
  assert.ok(first.every((file, n) => file === warm[n]));
  const changed = raw.map(file => file.uri.endsWith('/a.c') ? parser.analyze(file.uri, file.text + '\nvoid new_a(void){}', true, file.analysisPolicy) : file);
  const next = await build.prepare(parser, changed, profile, new AnalysisWorkBudget());
  const b = warm.find(file => file.uri.endsWith('/b.c'))!;
  assert.equal(next.find(file => file.uri.endsWith('/b.c')), b);
  assert.ok(next.some(file => file.symbols.some(s => s.name === 'new_a')));
});

async function observedFixture() {
  const { raw, profile } = await fixture();
  const commands = profile.units.map(({ sourceUri, argv }) => ({
    source: path.basename(sourceUri), object: path.basename(sourceUri, '.c') + '.o', argv, stamp: '1'
  }));
  const current = async () => {
    const hashes = raw.map(({ uri, text }): [string, string] =>
      [uri.slice('file:///p/'.length), createHash('sha256').update(text).digest('hex')]);
    const build = await observedProfile(profile.entry.rootUri, 'app.elf', commands, hashes, profile.entry);
    assert.ok(build);
    return build;
  };
  return { raw, commands, current };
}

test('observed option and source edits preprocess one unit and refresh the configuration on reused occurrences', async () => {
  const { raw, commands, current } = await observedFixture();
  const build = new BuildAnalysis();
  const workerBudget = () => new AnalysisWorkBudget(undefined, true);
  let profile = await current();
  let previous = await build.prepare(parser, raw, profile, workerBudget());
  for (const change of ['option', 'source']) {
    if (change === 'option') commands[0].argv[1] = '-DMODE=2';
    else raw[0] = parser.analyze(raw[0].uri, raw[0].text + '\nint edited;', true, raw[0].analysisPolicy);
    const next = await current();
    assert.notEqual(next.fingerprint, profile.fingerprint);
    const work = workerBudget(), isolated = workerBudget();
    const updated = await build.prepare(parser, raw, next, work);
    await new BuildAnalysis().prepare(parser, raw, { ...next, units: [next.units[0]] }, isolated);
    assert.equal(work.usage().macros, isolated.usage().macros, change);
    assert.deepEqual(updated, await new BuildAnalysis().prepare(parser, raw, next, workerBudget()));
    for (const [i, file] of updated.entries()) {
      const old = previous[i].context!, context = file.context!;
      assert.equal(old.configurationFingerprint, fingerprintBuildInput([profile.fingerprint, '', true]));
      assert.equal(context.configurationFingerprint, fingerprintBuildInput([next.fingerprint, '', true]));
      assert.equal(context.prepared === old.prepared, context.unitId !== next.units[0].id);
    }
    previous = updated;
    profile = next;
  }
});

test('observed header edits, missing candidates and generated artifacts invalidate dependent units', async () => {
  const { raw, current } = await observedFixture();
  const build = new BuildAnalysis(), header = raw.findIndex(file => file.uri.endsWith('/ops.h'));
  let previous = await build.prepare(parser, raw, await current(), new AnalysisWorkBudget());
  const update = async (expectedHeader?: string, unresolvedArtifacts?: string[]) => {
    const profile = { ...await current(), unresolvedArtifacts };
    const next = await build.prepare(parser, raw, profile, new AnalysisWorkBudget());
    assert.deepEqual(next.filter(file => file.uri.endsWith('.h')).map(file => file.uri),
      expectedHeader ? [expectedHeader, expectedHeader] : []);
    for (const file of next.filter(file => file.uri.endsWith('.c'))) {
      const before = previous.find(old => old.uri === file.uri)!;
      assert.equal(file.context!.prepared === before.context!.prepared, file.uri.endsWith('/targets.c'));
    }
    previous = next;
  };
  raw[header] = parser.analyze(raw[header].uri, 'int changed;');
  await update(raw[header].uri);
  const local = parser.analyze('file:///p/ops.h', 'int local;');
  raw.push(local);
  await update(local.uri);
  await update(raw[header].uri, [local.uri]);
  await update(undefined, [local.uri, raw[header].uri]);
  await update(local.uri);
});

test('manual profiles still track original snapshots behind unavailable generated headers', async () => {
  const { raw, profile } = await fixture(), build = new BuildAnalysis();
  const header = raw.findIndex(file => file.uri.endsWith('/ops.h'));
  profile.unresolvedArtifacts = [raw[header].uri];
  const before = await build.prepare(parser, raw, profile, new AnalysisWorkBudget());
  raw[header] = parser.analyze(raw[header].uri, 'int regenerated;');
  const after = await build.prepare(parser, raw, profile, new AnalysisWorkBudget());
  assert.notEqual(after[0], before[0]);
  assert.ok(!after.some(file => file.uri.endsWith('.h')));
});

test('observed branch evidence can change independently of the normalized command', async () => {
  const { raw, current } = await observedFixture();
  raw[0] = parser.analyze(raw[0].uri, '#if UNKNOWN\nint yes;\n#else\nint no;\n#endif');
  const profile = await current(), build = new BuildAnalysis();
  const names = async (evidence: Pick<BuildProfile['units'][number], 'emitted' | 'macroConditions'>) => {
    const units = [{ ...profile.units[0], ...evidence }];
    const next = { ...profile, units, fingerprint: fingerprintBuildInput([profile.fingerprint, evidence]) };
    const files = await build.prepare(parser, raw, next, new AnalysisWorkBudget());
    return files.flatMap(file => file.symbols.map(symbol => symbol.name));
  };
  assert.deepEqual(await names({ macroConditions: [[1, true]] }), ['yes']);
  assert.deepEqual(await names({ macroConditions: [[1, false]] }), ['no']);
  assert.deepEqual(await names({ emitted: [2, 2] }), ['yes']);
  assert.deepEqual(await names({ emitted: [4, 4] }), ['no']);
  raw[1] = parser.analyze(raw[1].uri, 'int unsaved;');
  assert.deepEqual(await names({ emitted: [4, 4] }), ['yes', 'no']);
});

test('observed preparation cannot cross a target, scope or traversal budget change', async () => {
  const { raw, commands, current } = await observedFixture();
  const build = new BuildAnalysis();
  const header = raw.findIndex(file => file.uri.endsWith('/ops.h'));
  raw[header] = parser.analyze(raw[header].uri, ' '.repeat(63000) + 'int visible;');
  const profile = await current(), other = { ...profile, observedTarget: 'other.elf', fingerprint: 'other' };
  const first = await build.prepare(parser, raw, profile, new AnalysisWorkBudget());
  const target = await build.prepare(parser, raw, other, new AnalysisWorkBudget());
  assert.notEqual(target[0].context!.prepared, first[0].context!.prepared);
  const scoped = await build.prepare(parser, raw, other, new AnalysisWorkBudget(), undefined, () => false, 'excluded');
  assert.ok(!scoped.some(file => file.uri.endsWith('.h')));
  const restored = await build.prepare(parser, raw, profile, new AnalysisWorkBudget());
  assert.ok(restored.some(file => file.uri.endsWith('.h')));
  for (let i = 3; i < 32; i++) {
    const source = i + '.c';
    commands.push({ source, object: i + '.o', stamp: '1', argv: ['gcc', '-c', source] });
    raw.push(parser.analyze('file:///p/' + source, 'int extra' + i + ';'));
  }
  const limited = await build.prepare(parser, raw, await current(), new AnalysisWorkBudget());
  assert.ok(!limited.some(file => file.uri.endsWith('.h')));
  assert.ok(limited.some(file => file.issues.some(issue => issue.includes('Automatic header traversal limit'))));
});

test('incremental derivation does not overwrite same-URI header variants', async () => {
  const { raw, profile } = await fixture(), build = new BuildAnalysis(), incremental = new IncrementalAnalysis();
  const input = await build.prepare(parser, raw, profile, new AnalysisWorkBudget());
  const derived = incremental.derive(input, files => parser.derive(files));
  const headers = derived.filter(file => file.uri.endsWith('/ops.h'));
  assert.equal(headers.length, 2); assert.notEqual(headers[0], headers[1]);
  const warm = incremental.derive(input, () => { throw new Error('Unexpected warm derive'); });
  assert.ok(warm.every((file, n) => file === derived[n]));
});

test('saving one unit does not reanalyze private callbacks in another unit using the same header', async () => {
  const texts = new Map([
    ['file:///p/a.c', 'static void target(void){}\n#include "ops.h"\nvoid run_a(void){invoke();}'],
    ['file:///p/b.c', 'static void target(void){}\n#include "ops.h"\nvoid run_b(void){invoke();}'],
    ['file:///p/inc/ops.h', 'typedef void(*CB)(void);struct Ops{CB cb;};static struct Ops saved={target};static void invoke(void){saved.cb();}']
  ]);
  const f = buildFixture(Object.fromEntries([...texts].map(([uri, text]) => [uri.slice('file:///p/'.length), text])));
  const profile = (await fixture()).profile;
  profile.units = await Promise.all(['a.c', 'b.c'].map(name => normalizeCompileContext({ profileId: 'A', sourceUri: 'file:///p/' + name, cwdUri: 'file:///p', argv: ['gcc', '-Iinc', '-c', name], dialect: 'posix', evidence: [] }, f.fs)));
  const build = new BuildAnalysis(), incremental = new IncrementalAnalysis(), batches: FileAnalysis[][] = [];
  const raw = [...texts].map(([uri, text]) => parser.analyze(uri, text, true, { expandMacros: true, propagateCallbacks: true }));
  const derive = (inputs: FileAnalysis[]) => {
    const expanded = parser.expand(inputs);
    return incremental.derive(inputs, dirty => { batches.push(dirty); return parser.derive(dirty, undefined, undefined, true, {}, dirty.map(file => expanded[inputs.indexOf(file)])); }, true, expanded);
  };
  const first = derive(await build.prepare(parser, raw, profile, new AnalysisWorkBudget()));
  const changed = raw.map(file => file.uri.endsWith('/a.c') ? parser.analyze(file.uri, file.text.replace('invoke();', 'invoke();int edited=1;'), true, file.analysisPolicy) : file);
  const prepared = await build.prepare(parser, changed, profile, new AnalysisWorkBudget()), next = derive(prepared);
  const otherUnit = profile.units[1].id;
  assert.ok(batches[1].every(file => file.context?.unitId !== otherUnit));
  for (const file of first.filter(file => file.context?.unitId === otherUnit)) assert.equal(next.find(current => current.context?.key === file.context!.key), file);
  assert.deepEqual(next, parser.derive(prepared));
});

test('known build choices reduce macro variants while preserving expanded calls and registrations', async () => {
  const source = Array.from({ length: 6 }, (_, n) => `#if F${n}\n#define PICK${n}() yes${n}()\n#else\n#define PICK${n}() no${n}()\n#endif\n`).join('') +
    Array.from({ length: 6 }, (_, n) => `void yes${n}(void){}void no${n}(void){}`).join('') + 'void run(void){' + Array.from({ length: 6 }, (_, n) => `PICK${n}();`).join('') + '}';
  const f = buildFixture({ 'a.c': source });
  const unit = await normalizeCompileContext({ profileId: 'A', sourceUri: 'file:///p/a.c', cwdUri: 'file:///p', argv: ['gcc', ...Array.from({ length: 6 }, (_, n) => `-DF${n}=1`), '-c', 'a.c'], dialect: 'posix', evidence: [] }, f.fs);
  const profile = (await fixture()).profile; profile.units = [unit];
  const raw = [parser.analyze('file:///p/a.c', source, true, { expandMacros: true, propagateCallbacks: true })];
  const input = await new BuildAnalysis().prepare(parser, raw, profile, new AnalysisWorkBudget());
  const derived = parser.derive(input), index = new RelationIndex(); derived.forEach(file => index.update(file));
  const owner = index.symbols().find(s => s.name === 'run')!;
  assert.deepEqual(index.relations(owner.id, 'callees').filter(r => r.callKind === 'expanded').map(r => r.name).sort(), ['yes0', 'yes1', 'yes2', 'yes3', 'yes4', 'yes5']);
  assert.ok(derived.every(file => !file.issues.some(issue => /alternative limit/.test(issue))));
});

test('unknown elif choices and repeated correlated conditions retain every feasible expansion', async () => {
  for (const prefix of [
    '#if FLAG\n#define PICK() one()\n#elif OTHER\n#define PICK() two()\n#else\n#define PICK() three()\n#endif\n',
    Array.from({length:6},(_,n)=>`#if FLAG\n#define P${n}() one()\n#else\n#define P${n}() two()\n#endif\n`).join('')
  ]) {
    const body = prefix.includes('PICK') ? 'PICK();' : Array.from({length:6},(_,n)=>`P${n}();`).join('');
    const source = prefix + 'void one(void){}void two(void){}void three(void){}void run(void){' + body + '}';
    const f=buildFixture({'a.c':source}),unit=await normalizeCompileContext({profileId:'A',sourceUri:'file:///p/a.c',cwdUri:'file:///p',argv:['gcc','-c','a.c'],dialect:'posix',evidence:[]},f.fs);
    const profile=(await fixture()).profile;profile.units=[unit];
    const input=await new BuildAnalysis().prepare(parser,[parser.analyze(unit.sourceUri,source,true,{expandMacros:true,propagateCallbacks:true})],profile,new AnalysisWorkBudget());
    const derived=parser.derive(input),index=new RelationIndex();derived.forEach(file=>index.update(file));
    const owner=index.symbols().find(s=>s.name==='run')!;
    assert.deepEqual([...new Set(index.relations(owner.id,'callees').filter(r=>r.callKind==='expanded').map(r=>r.name))].sort(),prefix.includes('PICK')?['one','three','two']:['one','two']);
    assert.ok(derived.every(file=>!file.issues.some(issue=>/alternative limit/.test(issue))));
  }
});
test('preprocessing limits cannot produce a silently empty ready build', async()=>{
  const {raw,profile}=await fixture();
  await assert.rejects(new BuildAnalysis().prepare(parser,raw,profile,new AnalysisWorkBudget({functionWork:1,projectWork:1})),/work limit/i);
});
test('build-aware macro registrations stay available with callback propagation off',async()=>{
  const source='typedef void(*CB)(void);struct S{CB cb;};struct S s;void handler(void){}\n#if ENABLE\n#define REG(x) s.cb=(x)\n#else\n#define REG(x) ((void)0)\n#endif\nvoid run(void){REG(handler);}';
  const f=buildFixture({'a.c':source}),unit=await normalizeCompileContext({profileId:'A',sourceUri:'file:///p/a.c',cwdUri:'file:///p',argv:['gcc','-DENABLE=1','-c','a.c'],dialect:'posix',evidence:[]},f.fs);
  const profile=(await fixture()).profile;profile.units=[unit];const budget=new AnalysisWorkBudget();
  const raw=[parser.analyze(unit.sourceUri,source,true,{expandMacros:true,propagateCallbacks:false})];
  const input=await new BuildAnalysis().prepare(parser,raw,profile,budget);
  const derived=parser.derive(input,undefined,undefined,false,{workBudget:budget});
  assert.ok(derived.some(file=>file.callbackRegistrations?.some(ref=>ref.name==='handler'&&ref.callKind==='registered')));
  assert.equal(budget.usage().callbacks,0);
  assert.ok(derived.every(file=>!file.references.some(ref=>ref.callKind==='inferred')));
});
test('forced headers are visible and macro-only inputs do not add C definitions',async()=>{
  const {raw,profile}=await fixture();
  const main=raw.find(file=>file.uri.endsWith('/a.c'))!,unit=profile.units[0];
  const source=parser.analyze(main.uri,'void run_a(void){invoke();}',true,main.analysisPolicy);
  unit.forcedInputs=[{kind:'header',uri:'file:///p/inc/ops.h'}];profile.units=[unit];
  const input=await new BuildAnalysis().prepare(parser,raw.map(file=>file===main?source:file),profile,new AnalysisWorkBudget());
  const index=new RelationIndex();parser.derive(input).forEach(file=>index.update(file));
  const run=index.symbols().find(s=>s.name==='run_a')!;
  assert.deepEqual(index.relations(run.id,'callees').map(group=>group.name),['invoke']);
  unit.forcedInputs=[{kind:'macros',uri:'file:///p/inc/ops.h'}];
  const macroOnly=await new BuildAnalysis().prepare(parser,raw.map(file=>file===main?source:file),profile,new AnalysisWorkBudget());
  assert.ok(!macroOnly.some(file=>file.symbols.some(s=>s.name==='invoke'&&s.definition)));
});
test('unavailable build dependencies remain explicit uncertainty on inferred targets',async()=>{
  const source='#include "missing.h"\ntypedef void(*CB)(void);void target(void){}CB cb=target;void run(void){cb();}';
  const {profile}=await fixture(),f=buildFixture({'a.c':source});
  const unit=await normalizeCompileContext({profileId:'A',sourceUri:'file:///p/a.c',cwdUri:'file:///p',argv:['gcc','-c','a.c'],dialect:'posix',evidence:[]},f.fs);profile.units=[unit];
  const input=await new BuildAnalysis().prepare(parser,[parser.analyze(unit.sourceUri,source,true,{expandMacros:true,propagateCallbacks:true})],profile,new AnalysisWorkBudget());
  const derived=parser.derive(input),inferred=derived.flatMap(file=>file.references).filter(ref=>ref.callKind==='inferred');
  assert.ok(inferred.length);assert.ok(inferred.every(ref=>ref.inference?.incomplete));
});
test('Windows encoded drive URIs match absolute compiler include paths without changing navigation URIs',async()=>{
  const uri='file:///c%3A/Project/main.c',header='file:///c%3A/Project/Inc/ops.h';
  const raw=[parser.analyze(uri,'#include <ops.h>\nvoid run(void){CALL();}',true,{expandMacros:true,propagateCallbacks:true}),parser.analyze(header,'#define CALL() target()\nstatic void target(void){}',true,{expandMacros:true,propagateCallbacks:true})];
  const {profile}=await fixture(),f=buildFixture({});
  const unit=await normalizeCompileContext({profileId:'A',sourceUri:uri,cwdUri:'file:///c%3A/Project',argv:['gcc','-IC:\\Project\\Inc','-c','main.c'],dialect:'windows',evidence:[]},f.fs);profile.units=[unit];
  const input=await new BuildAnalysis().prepare(parser,raw,profile,new AnalysisWorkBudget());
  const derived=parser.derive(input),main=derived.find(file=>file.uri===uri)!;
  assert.ok(derived.some(file=>file.uri===header));assert.ok(main.references.some(ref=>ref.callKind==='expanded'&&ref.name==='target'));
  assert.ok(main.references.every(ref=>ref.location.uri===uri));
});
test('real contextual raw and derived facts restore after reopening and reject an edited source',async()=>{
  const directory=await mkdtemp(path.join(tmpdir(),'dynsight-context-restart-')),original=parser.analyze;
  try{
    const {raw,profile}=await fixture(),first=new BuildAnalysis();await first.setCache(directory,profile.fingerprint);
    const input=await first.prepare(parser,raw,profile,new AnalysisWorkBudget()),derived=parser.derive(input);await first.save(input,derived);
    const second=new BuildAnalysis();await second.setCache(directory,profile.fingerprint);let parses=0;
    parser.analyze=(...args)=>{parses++;return original(...args);};
    const restored=await second.prepare(parser,raw,profile,new AnalysisWorkBudget());
    assert.equal(parses,0);assert.ok(second.cachedDerived(restored));
    const changed=raw.map(file=>file.uri.endsWith('/a.c')?original(file.uri,file.text+'\nvoid fresh(void){}',true,file.analysisPolicy):file);
    const updated=await second.prepare(parser,changed,profile,new AnalysisWorkBudget());
    assert.ok(parses>0);assert.equal(second.cachedDerived(updated),undefined);assert.ok(updated.some(file=>file.symbols.some(s=>s.name==='fresh')));
  }finally{parser.analyze=original;await rm(directory,{recursive:true,force:true});}
});

test('fixed build limits restore on restart but permit a manual retry', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'dynsight-build-limit-'));
  try {
    const { raw, profile } = await fixture(), first = new BuildAnalysis(), next = new BuildAnalysis();
    await first.setCache(directory, profile.fingerprint);
    const input = await first.prepare(parser, raw, profile, new AnalysisWorkBudget()), derived = parser.derive(input);
    const issue = 'Callback function work limit reached';
    derived[0] = { ...derived[0], issues: [issue] };
    await first.save(input, derived);
    assert.equal(first.cachedDerived(input), undefined);
    await next.setCache(directory, profile.fingerprint);
    const restored = await next.prepare(parser, raw, profile, new AnalysisWorkBudget());
    assert.equal(next.cachedDerived(restored), undefined);
    const cached = next.cachedDerived(restored, true);
    assert.ok(cached && cached[0].issues.includes(issue));
    await next.save(restored, cached);
    assert.equal(next.cachedDerived(restored), undefined);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('saving build facts rewrites changed records and reuses unrelated records on disk', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'dynsight-build-reuse-'));
  try {
    const build = new BuildAnalysis(); await build.setCache(directory, 'A');
    const a = parser.analyze('file:///a.c', 'int alpha(void){return 1;}'), b = parser.analyze('file:///b.c', 'int beta(void){return 2;}');
    const before = parser.derive([a, b]); assert.equal((await build.save([a, b], before))?.saved, true);
    const previous = JSON.parse(await readFile(path.join(directory, 'manifest.json'), 'utf8'));
    const changed = parser.analyze(a.uri, 'int alpha(void){return 3;}'), next = parser.derive([changed, b]);
    assert.equal(next[1], before[1], 'the unrelated derived result is reusable');
    assert.equal((await build.save([changed, b], next))?.saved, true);
    const current = JSON.parse(await readFile(path.join(directory, 'manifest.json'), 'utf8'));
    const oldEntry = previous.entries.find((entry: { uri: string }) => entry.uri === b.uri), newEntry = current.entries.find((entry: { uri: string }) => entry.uri === b.uri);
    assert.equal(newEntry.digest, oldEntry.digest);
    assert.deepEqual(await readFile(path.join(directory, previous.generation, oldEntry.name)),
      await readFile(path.join(directory, current.generation, newEntry.name)), 'unchanged build facts retain the same bytes');
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('GCC and Diab build contexts preserve short-circuit callback alternatives across refreshes', async () => {
  for(const compiler of ['gcc','dcc']) {
    const make=(mode:number)=>`CC=${compiler}\na.o: a.c\n\t$(CC) -DMODE=${mode} -c $<`;
    const source='typedef void(*CB)(void);void first(void){}void second(void){}void third(void){}\n#if MODE==1\n#define TARGET second\n#else\n#define TARGET third\n#endif\nvoid run(int enabled){CB cb=first;enabled && (cb=TARGET);cb();}';
    const f=buildFixture({Makefile:make(1),'a.c':source});
    const raw=[parser.analyze('file:///p/a.c',source,true,{expandMacros:true,propagateCallbacks:true})];
    const entry={id:'short-circuit',rootUri:'file:///p',entryUri:'file:///p/Makefile',cwdUri:'file:///p',dialect:'make' as const,args:[],evidence:[]};
    const build=new BuildAnalysis();
    for(const mode of [1,1,2]) {
      f.texts.set('file:///p/Makefile',make(mode));
      const profile=await extractStaticBuildOptions(f.fs,entry,['file:///p/a.c'],{});
      const prepared=await build.prepare(parser,raw,profile,new AnalysisWorkBudget()),index=new RelationIndex();
      parser.derive(prepared).forEach(file=>index.update(file));
      const run=index.symbols().find(s=>s.name==='run'&&s.definition)!;
      assert.deepEqual(index.relations(run.id,'callees').filter(r=>r.callKind==='inferred').map(r=>r.name).sort(),['first',mode===1?'second':'third']);
    }
  }
});

for (const included of ['wrap.h', 'wrap.c']) test(`a shared wrapper in ${included} binds each private implementation only within its own compile unit`, async () => {
  const f = buildFixture({ [included]: 'static inline int wrapper(void){return helper();}',
    'a.c': `static int helper(void){return 1;}\n#include "${included}"`,
    'b.c': `static int helper(void){return 2;}\n#include "${included}"`,
    'other.c': 'int helper(void){return 99;}' });
  const raw = [...f.texts].map(([uri, text]) => parser.analyze(uri, text));
  const units = await Promise.all(['a.c', 'b.c', 'other.c'].map(name => normalizeCompileContext({
    profileId: 'A', sourceUri: 'file:///p/' + name, cwdUri: 'file:///p', argv: ['gcc', '-c', name], dialect: 'posix', evidence: []
  }, f.fs)));
  const profile = { ...(await fixture()).profile, units };
  const prepared = await new BuildAnalysis().prepare(parser, raw, profile, new AnalysisWorkBudget());
  const index = new RelationIndex();
  parser.derive(prepared).forEach(file => index.update(file));
  const wrappers = index.symbolsNamed('wrapper');
  assert.equal(wrappers.length, 2);
  for (const wrapper of wrappers) {
    const unit = index.files.get(wrapper.location.context!)!.context!.unitId;
    const helper = index.symbolsNamed('helper').find(s => index.files.get(s.location.context!)!.context!.unitId === unit)!;
    assert.deepEqual(index.relations(wrapper.id, 'callees').map(g => g.symbol?.id), [helper.id]);
    assert.deepEqual(index.relations(helper.id, 'callers').map(g => g.symbol?.id), [wrapper.id]);
  }
});

test('a build keeps contextual headers, macro timelines and source positions intact after worker page eviction', async () => {
  const text = Array.from({ length: 180 }, (_, i) => `#define VALUE_${i} ${i}\nstatic int counter_${i};\n`).join('');
  const f = buildFixture({ 'shared.h': text + '#if MODE == 1\n#define TARGET one\n#else\n#define TARGET two\n#endif\n',
    'a.c': '#include "shared.h"\nvoid one(void){} void a(void){ TARGET(); }',
    'b.c': '#include "shared.h"\nvoid two(void){} void b(void){ TARGET(); }' });
  const raw = [...f.texts].map(([uri, text]) => parser.analyze(uri, text));
  const units = await Promise.all(['a.c', 'b.c'].map((name, i) => normalizeCompileContext({
    profileId: 'A', sourceUri: 'file:///p/' + name, cwdUri: 'file:///p', dialect: 'posix', evidence: [],
    argv: ['gcc', '-DMODE=' + (i + 1), '-c', name]
  }, f.fs)));
  const profile = { ...(await fixture()).profile, units };
  const directory = await mkdtemp(path.join(tmpdir(), 'dynsight-build-pages-'));
  try {
    const store = new WorkerReferences(directory, true);
    const prepare = (build: BuildAnalysis) => build.prepare(parser, raw, profile, new AnalysisWorkBudget());
    const expected = await prepare(new BuildAnalysis());
    const build = new BuildAnalysis(store);
    await build.setCache(path.join(directory, 'cache'), 'paged');
    const prepared = await prepare(build);
    store.clear();
    for (const file of prepared) {
      assert.ok(Object.getOwnPropertyDescriptor(file.context!.prepared, 'timeline')?.get);
      if (file.uri.endsWith('shared.h')) {
        assert.ok(Object.getOwnPropertyDescriptor(file, 'symbols')?.get);
        assert.ok(Object.getOwnPropertyDescriptor(file.context!.prepared, 'maskedText')?.get);
      }
    }
    assert.deepEqual(prepared, expected);
    const derived = parser.derive(prepared);
    assert.deepEqual(derived, parser.derive(expected));
    assert.ok((await build.save(prepared, derived))?.saved);
    store.clear();
    const warm = new BuildAnalysis(store);
    await warm.setCache(path.join(directory, 'cache'), 'paged');
    const restored = await prepare(warm);
    const cached = warm.cachedDerived(restored);
    assert.ok(cached);
    store.clear();
    assert.deepEqual(restored.map(x => x.context), expected.map(x => x.context));
    assert.deepEqual(cached.map(x => x.references), derived.map(x => x.references));
    for (const file of cached) assert.ok(Object.getOwnPropertyDescriptor(file.context!.prepared, 'timeline')?.get);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('worker keeps indirect names and token pasting but avoids retaining unrelated macro histories', async () => {
  const header = Array.from({length: 1200}, (_, n) => `#define UNUSED_${n} ${n}\n`).join('') +
    '#define STEP FINAL\n#define FINAL one\n#define JOIN(a,b) a ## b\n#define TARGET two\n';
  const f = buildFixture({ 'shared.h': header,
    'a.c': '#include "shared.h"\nvoid one(void){} void a(void){ STEP(); }',
    'b.c': '#include "shared.h"\nvoid two(void){} void b(void){ JOIN(TAR,GET)(); }' });
  const raw = [...f.texts].map(([uri, text]) => parser.analyze(uri, text));
  const units = await Promise.all(['a.c', 'b.c'].map(name => normalizeCompileContext({
    profileId: 'A', sourceUri: 'file:///p/' + name, cwdUri: 'file:///p', dialect: 'posix', evidence: [],
    argv: ['gcc', '-DMODE=1', '-c', name]
  }, f.fs)));
  const profile = { ...(await fixture()).profile, units };
  const directory = await mkdtemp(path.join(tmpdir(), 'dynsight-build-macros-'));
  try {
    const store = new WorkerReferences(directory, true);
    const prepare = (build: BuildAnalysis) => build.prepare(parser, raw, profile, new AnalysisWorkBudget());
    const expected = await prepare(new BuildAnalysis());
    const files = await prepare(new BuildAnalysis(store));
    store.clear();
    const a = files.find(f => f.uri.endsWith('a.c'))!;
    assert.ok(a.context!.prepared.timeline.length < 10);
    assert.ok(a.context!.prepared.timeline.some(event => event.inherited));
    assert.deepEqual(parser.derive(files).map(f => f.references), parser.derive(expected).map(f => f.references));
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('a translation unit may include a second occurrence of its own source with a paged macro timeline', async () => {
  const text = '#ifndef FIRST\n#define FIRST\n#include "main.c"\n#endif\n' +
    Array.from({length: 1024}, (_, n) => `#define ITEM_${n} ${n}\n`).join('');
  const f = buildFixture({ 'main.c': text });
  const unit = await normalizeCompileContext({ profileId: 'A', sourceUri: 'file:///p/main.c', cwdUri: 'file:///p',
    argv: ['gcc', '-UFIRST', '-c', 'main.c'], dialect: 'posix', evidence: [] }, f.fs);
  const profile = { ...(await fixture()).profile, units: [unit] };
  const directory = await mkdtemp(path.join(tmpdir(), 'dynsight-recursive-build-'));
  try {
    const build = new BuildAnalysis(new WorkerReferences(directory, true));
    const result = await build.prepare(parser, [parser.analyze(unit.sourceUri, text)], profile, new AnalysisWorkBudget());
    assert.equal(result.length, 2);
    assert.notEqual(result[0].context!.key, result[1].context!.key);
    assert.ok(result.every(file => file.context!.prepared.timeline.length >= 1024));
  } finally { await rm(directory, { recursive: true, force: true }); }
});

function replayFixture() {
  const source = '#define MODE 1\n#include "section.h"\n#undef MODE\n#define MODE 2\n#if UNKNOWN\n#include "section.h"\n#endif\n' +
    'typedef void(*CB)(void);void first(void){}void second(void){}CB cb=TARGET;void run(void){cb();}';
  return buildFixture({ 'a.c': source, 'section.h': '#if MODE==1\n#define TARGET first\n#else\n#define TARGET second\n#endif' });
}

test('a speculative include replay limit keeps build-specific pointer results uncertain', async () => {
  const f = replayFixture();
  const raw = [...f.texts].map(([uri, text]) => parser.analyze(uri, text));
  const unit = await normalizeCompileContext({ profileId: 'A', sourceUri: 'file:///p/a.c', cwdUri: 'file:///p',
    argv: ['gcc', '-c', 'a.c'], dialect: 'posix', evidence: [] }, f.fs);
  const profile = { ...(await fixture()).profile, units: [unit] };
  const build = new BuildAnalysis();
  const input = await build.prepare(parser, raw, profile, new AnalysisWorkBudget({ functionWork: 3, projectWork: 1000 }, true));
  const calls = parser.derive(input).flatMap(file => file.references).filter(ref => ref.callKind === 'inferred');
  assert.ok(calls.length);
  assert.ok(calls.every(ref => ref.inference?.incomplete && ref.inference.reasons.some(reason => /include alternative limit/.test(reason))));
});

test('restoring observed occurrences after a budget change does not retain obsolete replay warnings', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'dynsight-build-replay-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const raw = [...replayFixture().texts].map(([uri, text]) => parser.analyze(uri, text));
  const profile = await observedProfile('file:///p', 'app.elf', [
    { source: 'a.c', object: 'a.o', stamp: '1', argv: ['gcc', '-c', 'a.c', '-o', 'a.o'] }
  ]);
  assert.ok(profile);
  const build = new BuildAnalysis();
  await build.setCache(directory, profile.fingerprint);
  const limited = await build.prepare(parser, raw, profile, new AnalysisWorkBudget({ functionWork: 3, projectWork: 1000 }, true));
  assert.ok(limited.every(file => file.issues.some(issue => issue.includes('include alternative limit'))));
  assert.ok((await build.save(limited, parser.derive(limited)))?.saved);
  const retry = await build.prepare(parser, raw, profile, new AnalysisWorkBudget(undefined, true));
  const fresh = await new BuildAnalysis().prepare(parser, raw, profile, new AnalysisWorkBudget(undefined, true));
  assert.deepEqual(fresh.flatMap(file => file.issues), []);
  assert.deepEqual(retry.map(file => file.issues), fresh.map(file => file.issues));
});

test('observed derived cache entries are valid only for the same work budget even without preprocessing warnings', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'dynsight-build-work-policy-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const { raw, current } = await observedFixture(), profile = await current();
  const build = new BuildAnalysis();
  await build.setCache(directory, profile.fingerprint);
  const low = () => new AnalysisWorkBudget({ functionWork: 3, projectWork: 1000 }, true);
  const prepared = await build.prepare(parser, raw, profile, low());
  assert.deepEqual(prepared.flatMap(file => file.issues), []);
  assert.ok((await build.save(prepared, parser.derive(prepared)))?.saved);
  const restored = new BuildAnalysis();
  await restored.setCache(directory, profile.fingerprint);
  const same = await restored.prepare(parser, raw, profile, low());
  assert.ok(restored.cachedDerived(same));
  const retry = await restored.prepare(parser, raw, profile, new AnalysisWorkBudget(undefined, true));
  assert.ok(!restored.cachedDerived(retry));
});

test('a later unsaved header shrinking below the automatic cap clears old warnings on restored earlier headers', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'dynsight-build-header-retry-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const f = buildFixture({ 'a.c': '#include "one.h"\n#include "two.h"', 'one.h': 'int one;', 'two.h': 'int two;' });
  const raw = [...f.texts].map(([uri, text]) => parser.analyze(uri, text));
  const hashes = raw.map(({ uri, text }): [string, string] => [path.basename(uri), createHash('sha256').update(text).digest('hex')]);
  const profile = await observedProfile('file:///p', 'app.elf', [
    { source: 'a.c', object: 'a.o', stamp: '1', argv: ['gcc', '-c', 'a.c', '-o', 'a.o'] }
  ], hashes);
  assert.ok(profile);
  const build = new BuildAnalysis();
  await build.setCache(directory, profile.fingerprint);
  raw[2] = parser.analyze(raw[2].uri, ' '.repeat(65537) + 'int large;');
  const limited = await build.prepare(parser, raw, profile, new AnalysisWorkBudget(undefined, true));
  assert.ok(limited.every(file => file.issues.some(issue => issue.includes('Automatic header traversal limit'))));
  assert.ok((await build.save(limited, parser.derive(limited)))?.saved);
  raw[2] = parser.analyze(raw[2].uri, 'int fixed;');
  const retry = await build.prepare(parser, raw, profile, new AnalysisWorkBudget(undefined, true));
  const fresh = await new BuildAnalysis().prepare(parser, raw, profile, new AnalysisWorkBudget(undefined, true));
  assert.deepEqual(fresh.flatMap(file => file.issues), []);
  assert.deepEqual(retry.map(file => file.issues), fresh.map(file => file.issues));
});

test('a warm build cannot mix an unchanged caller from an older generation with a new callee', async () => {
  const main = (target: string) => 'typedef void(*CB)(void);void one(void){}void two(void){}CB get(void){return ' + target + ';}';
  const f = buildFixture({ 'main.c': main('one'), 'use.c': 'typedef void(*CB)(void);extern CB get(void);void run(void){CB cb=get();cb();}' });
  const raw = [...f.texts].map(([uri, text]) => parser.analyze(uri, text));
  const units = await Promise.all(['main.c', 'use.c'].map(name => normalizeCompileContext({
    profileId: 'A', sourceUri: 'file:///p/' + name, cwdUri: 'file:///p', dialect: 'posix', evidence: [],
    argv: ['gcc', '-c', name]
  }, f.fs)));
  const profile = { ...(await fixture()).profile, units };
  const directory = await mkdtemp(path.join(tmpdir(), 'dynsight-build-generations-'));
  try {
    const pages = new WorkerReferences(directory, true);
    const open = async () => {
      const build = new BuildAnalysis(pages);
      await build.setCache(directory, 'generation');
      return build;
    };
    const run = async (build: BuildAnalysis, target: string, warm = false) => {
      pages.clear();
      const prepared = await build.prepare(parser, raw, profile, new AnalysisWorkBudget());
      const cached = build.cachedDerived(prepared);
      if (warm) assert.ok(cached);
      const derived = cached ?? parser.derive(prepared);
      const calls = derived[1].references.filter(r => r.callKind === 'inferred').map(r => r.name);
      assert.deepEqual(calls, [target]);
      assert.ok((await build.save(prepared, derived))?.saved);
    };
    await run(await open(), 'one');
    const active = await open();
    await run(active, 'one', true);
    for (let i = 0; i < 2; i++) {
      raw[0] = parser.analyze(raw[0].uri, main('two'));
      await run(active, 'two');
    }
    await run(await open(), 'two', true);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('per-call uncertainty shares a summary while the file retains every header notice', async () => {
  const missing = Array.from({length: 48}, (_, i) => '#include "absent_' + i + '.h"').join('\n');
  const text = missing + '\nvoid peer(void){} void run(void){peer();peer();peer();}';
  const f = buildFixture({ 'a.c': text });
  const unit = await normalizeCompileContext({profileId:'A',sourceUri:'file:///p/a.c',cwdUri:'file:///p',
    argv:['gcc','-c','a.c'],dialect:'posix',evidence:[]},f.fs);
  const profile = { ...(await fixture()).profile, units: [unit] };
  const input = await new BuildAnalysis().prepare(parser, [parser.analyze(unit.sourceUri, text)], profile, new AnalysisWorkBudget());
  const [file] = parser.derive(input);
  const calls = file.references.filter(ref => ref.kind === 'call' && ref.access);
  assert.equal(calls.length, 3);
  assert.equal(file.issues.filter(issue => issue.includes('Header not resolved')).length, 48);
  assert.ok(calls.every(ref => ref.inference?.incomplete && ref.analysis?.status === 'unresolved'));
  for (const ref of calls) {
    assert.ok(ref.inference!.reasons.some(reason => reason.includes('48') && reason.includes('Analysis notices')));
    assert.ok(!ref.inference!.reasons.some(reason => reason.includes('absent_')));
    assert.equal(ref.inference!.reasons, calls[0].inference!.reasons);
    assert.equal(ref.analysis, calls[0].analysis);
  }
});

test('automatic header cutoff is reusable only while its input and dependencies stay unchanged',async()=>{
  const f=buildFixture({'a.c':'#include "budget.h"\n#if FLAG\nint chosen;\n#else\nint wrong;\n#endif',
    'budget.h':' '.repeat(65537)+'\n#define FLAG 1\n'});
  const raw=[...f.texts].map(([uri,text])=>parser.analyze(uri,text));
  const unit=await normalizeCompileContext({profileId:'A',sourceUri:'file:///p/a.c',cwdUri:'file:///p',
    dialect:'posix',evidence:[],argv:['gcc','-c','a.c']},f.fs);
  const profile={...(await fixture()).profile,observed:true,units:[unit]};
  const analysis=new BuildAnalysis();
  const prepare=async()=>(await analysis.prepare(parser,raw,profile,new AnalysisWorkBudget())).find(file=>file.uri===unit.sourceUri)!;
  const first=await prepare();
  assert.ok(first.issues.some(s=>s.includes('Automatic header traversal limit')));
  assert.ok(first.symbols.some(s=>s.name==='wrong'));
  assert.ok(first===await prepare());
  const index=raw.findIndex(f=>f.uri.endsWith('/budget.h'));
  raw[index]=parser.analyze(raw[index].uri,'#define FLAG 1\n');
  const updated=await prepare();
  assert.ok(updated!==first);
  assert.ok(!updated.issues.some(s=>s.includes('Automatic header traversal limit')));
  assert.ok(updated.symbols.some(s=>s.name==='chosen') && !updated.symbols.some(s=>s.name==='wrong'));
});

test('a nested header after a cutoff stays linked and invalidates the cached source on edit', async () => {
  const f = buildFixture({
    'a.c': '#include "wrapper.h"\n#if MODE\nint on;\n#else\nint off;\n#endif',
    'wrapper.h': '#include "sdk.h"\n#include "mode.h"\n',
    'sdk.h': ' '.repeat(65537) + '\n#define OTHER 1\n',
    'mode.h': '#define MODE 1\n'
  });
  const raw = [...f.texts].map(([uri,text]) => parser.analyze(uri,text));
  const unit = await normalizeCompileContext({ profileId:'A', sourceUri:'file:///p/a.c', cwdUri:'file:///p',
    dialect:'posix', evidence:[], argv:['gcc','-c','a.c'] }, f.fs);
  const profile = { ...(await fixture()).profile, observed:true, units:[unit] };
  const analysis = new BuildAnalysis();
  const prepare = () => analysis.prepare(parser, raw, profile, new AnalysisWorkBudget());
  const first = await prepare();
  const wrapper = first.find(file => file.uri.endsWith('/wrapper.h'))!;
  const mode = first.find(file => file.uri.endsWith('/mode.h'))!;
  assert.deepEqual(wrapper.context!.prepared.resolvedIncludes.map(i => i.key), [mode.context!.key]);
  const source = (files: FileAnalysis[]) => files.find(file => file.uri === unit.sourceUri)!;
  assert.deepEqual(source(first).symbols.map(s => s.name), ['on']);
  assert.equal(source(await prepare()), source(first));
  const index = raw.findIndex(file => file.uri === mode.uri);
  raw[index] = parser.analyze(mode.uri, '#define MODE 0\n');
  const second = await prepare();
  assert.deepEqual(source(second).symbols.map(s => s.name), ['off']);
  assert.ok(source(second).issues.some(s => s.includes('Automatic header traversal limit')));
});

test('observed GCC accepts object-relative saved intermediates without changing command macros',async()=>{
  const f=buildFixture({'a.c':'#include "cfg.h"\n#if FOO\nint chosen;\n#endif'});
  const unit=await normalizeCompileContext({profileId:'A',sourceUri:'file:///p/a.c',cwdUri:'file:///p',
    dialect:'posix',evidence:[],argv:['gcc','-save-temps=obj','-DFOO=1','-o','build/a.c.o','-c','a.c']},f.fs);
  assert.equal(unit.status,'resolved');
  assert.equal(unit.macroActions[0].name,'FOO');
});

test('compiler line evidence masks only the selected source arm and is invalidated by header edits',async()=>{
  const source='#include "external.h"\n#if PICK == 1\nint first;\n#elif PICK == 2\nint second;\n#else\nint neither;\n#endif\n#if OMIT\nint dropped;\n#endif\nint tail;\n';
  const f=buildFixture({'a.c':source,'config.h':'#define PICK 2\n'});
  const raw=[...f.texts].map(([uri,text])=>parser.analyze(uri,text));
  const unit=await normalizeCompileContext({profileId:'A',sourceUri:'file:///p/a.c',cwdUri:'file:///p',
    dialect:'posix',evidence:[],argv:['gcc','-save-temps=obj','-o','a.o','-c','a.c']},f.fs);
  const conditionInputs=raw.map(({uri,text}):[string,string]=>[uri,createHash('sha256').update(text).digest('hex')]);
  const profile={...(await fixture()).profile,observed:true,conditionInputs,units:[{...unit,emitted:[5,5,12,12]}]};
  const build=new BuildAnalysis();
  const names=async()=>(await build.prepare(parser,raw,profile,new AnalysisWorkBudget())).flatMap(f=>f.symbols.map(s=>s.name));
  assert.deepEqual(await names(),['second','tail']);
  const before=raw[1];
  raw[1]=parser.analyze(before.uri,'#define PICK 1\n');
  assert.deepEqual(await names(),['first','second','neither','dropped','tail']);
  raw[1]=before;
  assert.deepEqual(await names(),['second','tail']);
});

test('navigation preview keeps compiler-selected calls and locations without running full analysis', async () => {
  const uri = 'file:///p/main.c';
  const source = [
    '#include "config.h"', 'static void send(void) {}', 'int output;', 'void run(void) {',
    '#if ENABLED', '  send();', '#else', '  disabled();', '#endif', '}'
  ].join('\n');
  const unit = await normalizeCompileContext({
    profileId: 'A', sourceUri: uri, cwdUri: 'file:///p', dialect: 'posix', evidence: [], argv: ['gcc', '-c', 'main.c']
  }, buildFixture({ 'main.c': source }).fs);
  const file = await parser.preview(uri, source, { ...unit, membership: 'included', macroConditions: [[5, true]] });
  assert.equal(file.text, source);
  assert.equal(file.symbols.find(s => s.name === 'send')?.storage, 'static');
  assert.equal(file.symbols.find(s => s.name === 'output')?.kind, 'variable');
  assert.deepEqual(file.references.filter(r => r.kind === 'call').map(r => [r.name, r.location.start, r.functionId]),
    [['send', source.indexOf('send();'), file.symbols.find(s => s.name === 'run')!.id]]);
  assert.ok(file.inactive?.some(r => r.start <= source.indexOf('disabled') && r.end > source.indexOf('disabled')));
  const plain = await parser.preview(uri, source);
  assert.ok(plain.references.some(r => r.name === 'disabled'));
});

test('navigation preview handles a function passed directly as an argument', async () => {
  const source = 'void entry(void) {}\nvoid start(void) { register_task(entry); }';
  const file = await parser.preview('file:///p/start.c', source);
  const reference = file.references.find(ref => ref.name === 'entry');
  assert.equal(reference?.kind, 'reference');
  assert.equal(reference?.location.start, source.lastIndexOf('entry'));
  assert.equal(reference?.functionId, file.symbols.find(symbol => symbol.name === 'start')?.id);
});

test('header preview respects literal branches and the all-branches setting', async () => {
  const text = '#if 0\nint disabled;\n#else\nint active;\n#endif\n';
  const uri = 'file:///p/options.h';
  const file = await parser.preview(uri, text);
  assert.deepEqual(file.symbols.map(s => s.name), ['active']);
  const all = await parser.preview(uri, text, undefined, false);
  assert.deepEqual(all.symbols.map(s => s.name), ['disabled', 'active']);
});

test('a build-selected signature between a return type and a shared body keeps its caller through handoff', async () => {
  const uri = 'file:///p/app.c';
  const text = 'void setup(void);\nint\n#if ARGS\nrun(int argc) {\n#else\nrun(void) {\n#endif\n  setup(); return 0;\n}';
  for (const flag of [0, 1]) {
    const unit = await normalizeCompileContext({
      profileId: 'A', sourceUri: uri, cwdUri: 'file:///p', dialect: 'posix', evidence: [], argv: ['gcc', '-DARGS=' + flag, '-c', 'app.c']
    }, buildFixture({ 'app.c': text }).fs);
    const files = await new BuildAnalysis().prepare(parser, [parser.analyze(uri, text)], { ...(await fixture()).profile, units: [unit] }, new AnalysisWorkBudget());
    assert.equal(files.length, 1);
    for (const file of [await parser.preview(uri, text, unit), files[0]]) {
      const fn = file.symbols.find(s => s.name === 'run' && s.definition);
      assert.equal(fn?.location.start, text.indexOf(flag ? 'run(int' : 'run(void'));
      const call = file.references.find(ref => ref.kind === 'call' && ref.name === 'setup');
      assert.equal(call?.functionId, fn!.id);
      assert.equal(call?.location.start, text.lastIndexOf('setup'));
    }
  }
});

test('preview syntax is consumed once, only for identical parser input and never after reset', async t => {
  const parse = t.mock.method(Parser.prototype, 'parse');
  const uri = 'file:///p/early.c', code = 'int run(void) { return 3; }';
  await parser.preview(uri, code);
  const first = parse.mock.callCount();
  assert.equal(first, 1);
  const reused = parser.analyze(uri, code);
  assert.equal(parse.mock.callCount(), first);
  assert.deepEqual(reused, parser.analyze(uri, code));
  assert.equal(parse.mock.callCount(), first + 1);
  await parser.preview(uri, code);
  const changed = parser.analyze(uri, code.replace('run', 'new'));
  assert.equal(changed.symbols[0].name, 'new');
  assert.equal(parse.mock.callCount(), first + 3);
  parser.reset();
  parser.analyze(uri, code);
  assert.equal(parse.mock.callCount(), first + 4);
});

test('masked preview survives the raw scan and is reused only by the matching build', async t => {
  const uri = 'file:///p/test.c';
  const code = '#if OPT\nint preferred;\n#else\nint alternate;\n#endif\n';
  const profile = (await fixture()).profile;
  const unit = await normalizeCompileContext({ profileId: 'A', sourceUri: uri, cwdUri: 'file:///p',
    dialect: 'posix', evidence: [], argv: ['gcc', '-DOPT=1', '-c', 'test.c'] }, buildFixture({ 'test.c': code }).fs);
  const parse = t.mock.method(Parser.prototype, 'parse');
  await parser.preview(uri, code, unit);
  const raw = parser.analyze(uri, code);
  assert.ok(raw.symbols.some(s => s.name === 'alternate'));
  const before = parse.mock.callCount();
  const files = await new BuildAnalysis().prepare(parser, [raw], { ...profile, units: [unit] }, new AnalysisWorkBudget());
  assert.equal(parse.mock.callCount(), before);
  assert.deepEqual(files[0].symbols.map(s => s.name), ['preferred']);
});

test('unmasked source facts are contextualized once without sharing identifiers between build units', async t => {
  const profile = (await fixture()).profile;
  const unit = profile.units[0], uri = unit.sourceUri;
  const source = 'extern void task(void); void run(void) { task(); }';
  const raw = parser.analyze(uri, source, true);
  const parse = t.mock.method(Parser.prototype, 'parse');
  const files = await new BuildAnalysis().prepare(parser, [raw], { ...profile, units: [unit, { ...unit, id: 'other' }] }, new AnalysisWorkBudget());
  assert.equal(parse.mock.callCount(), 0);
  assert.equal(files.length, 2);
  assert.notEqual(files[0].symbols[1].id, files[1].symbols[1].id);
  for (const f of files) {
    const fresh = parser.analyze(uri, source, true, undefined, f.context);
    assert.deepEqual(f.symbols, fresh.symbols);
    assert.deepEqual(f.references, fresh.references);
    assert.deepEqual(f.inactive, fresh.inactive);
  }
  assert.equal(raw.symbols[1].location.context, undefined);
});

test('a changed raw snapshot cannot lend stale facts to a build occurrence', async () => {
  const profile = (await fixture()).profile;
  const unit = profile.units[0];
  const raw = parser.analyze(unit.sourceUri, 'int old_name;');
  raw.text = 'int new_name;';
  const files = await new BuildAnalysis().prepare(parser, [raw], { ...profile, units: [unit] }, new AnalysisWorkBudget());
  assert.deepEqual(files[0].symbols.map(s => s.name), ['new_name']);
});

test('preview budget rejects large trees and frees only trees still owned by the preview', () => {
  const trees = new PreviewTrees();
  let releases = 0;
  const tree = (size: number) => ({ rootNode: { descendantCount: size }, delete() { releases++; } }) as import('web-tree-sitter').Tree;
  const first = tree(160_000), second = tree(160_000);
  assert.ok(trees.keep('a', 'abc', first));
  assert.equal(trees.keep('b', 'def', second), false);
  assert.equal(trees.take('a', 'def'), undefined);
  assert.equal(trees.take('a', 'abc'), first);
  assert.ok(trees.keep('b', 'def', second));
  trees.clear();
  trees.clear();
  assert.equal(releases, 1);
});

test('a verified edit invalidates only consumers of its previous compiler inputs', async () => {
  const source = '#include "config.h"\n#if OPTION\nvoid on(void){}\n#else\nvoid off(void){}\n#endif\n';
  const f = buildFixture({'a.c':source, 'b.c':source.replace('config','other'), 'config.h':'\n','other.h':'\n'});
  const raw = [...f.texts].map(([uri,text])=>parser.analyze(uri,text));
  const units = await Promise.all(['a','b'].map(async name => ({
    ...await normalizeCompileContext({profileId:'A', sourceUri:'file:///p/'+name+'.c', cwdUri:'file:///p', dialect:'posix',
      evidence:[], argv:['gcc','-c',name+'.c','-o',name+'.o']},f.fs), emitted:[3,3]
  })));
  const {createHash}=await import('node:crypto');
  const conditionInputs=raw.map(({uri,text}):[string,string]=>[uri,createHash('sha256').update(text).digest('hex')]);
  const profile={...(await fixture()).profile,observed:true,conditionInputs,units};
  const build = new BuildAnalysis();
  const prepare = () => build.prepare(parser,raw,profile,new AnalysisWorkBudget(),undefined,undefined,'',undefined,
    changed => {
      assert.ok(changed.has('file:///p/config.h'));
      return new Set([units[1].id]);
    });
  const original = await prepare();
  const header=raw.findIndex(f=>f.uri.endsWith('config.h'));
  raw[header]=parser.analyze(raw[header].uri,'#define OPTION 0\n');
  const updated = await prepare();
  const b = (files: FileAnalysis[]) => files.find(f=>f.uri.endsWith('b.c'))!;
  assert.deepEqual(b(updated).symbols.map(s=>s.name), ['on']);
  assert.equal(b(updated), b(original));
  assert.deepEqual(updated.find(f=>f.uri.endsWith('a.c'))!.symbols.map(s=>s.name), ['off']);
  const fallback=await build.prepare(parser,raw,profile,new AnalysisWorkBudget());
  assert.deepEqual(b(fallback).symbols.map(s=>s.name), ['on','off']);
});

test('an include change in one translation unit preserves other expansions and callback results', async () => {
  const f = buildFixture({
    'a.c': '#include "a.h"\nvoid run(void){SEND();}',
    'a.h': '#define SEND() first()\n', 'next.h': '#define SEND() second()\n',
    'b.c': '#define QUEUE() target()\nstatic void target(void){} void other(void){QUEUE();void (*cb)(void)=target;cb();}'
  });
  const raw = [...f.texts].map(([uri, text]) => parser.analyze(uri, text));
  const units = await Promise.all(['a.c', 'b.c'].map(name => normalizeCompileContext({
    profileId: 'A', sourceUri: 'file:///p/' + name, cwdUri: 'file:///p', dialect: 'posix', evidence: [],
    argv: ['gcc', '-c', name]
  }, f.fs)));
  const profile = { ...(await fixture()).profile, units };
  const build = new BuildAnalysis(), cache = new IncrementalAnalysis();
  const run = async () => {
    const inputs = await build.prepare(parser, raw, profile, new AnalysisWorkBudget());
    const expanded = parser.expand(inputs), visited: string[] = [];
    const output = cache.derive(inputs, dirty => {
      visited.push(...dirty.map(file => file.uri));
      return parser.derive(dirty, undefined, undefined, true, {}, dirty.map(file => expanded[inputs.indexOf(file)]));
    }, true, expanded);
    const b = inputs.findIndex(file => file.uri.endsWith('/b.c'));
    return { expansion: expanded[b], result: output[b], visited, output };
  };
  const before = await run();
  raw[0] = parser.analyze(raw[0].uri, raw[0].text.replace('a.h', 'next.h'));
  const after = await run();
  assert.ok(after.output.some(file => file.references.some(ref => ref.name === 'second' && ref.callKind === 'expanded')));
  assert.equal(after.expansion === before.expansion, true);
  assert.equal(after.result === before.result, true);
  assert.ok(!after.visited.some(uri => uri.endsWith('/b.c')));
});

test('a local dispatch edit does not revisit the entire graph through another function in the same source', async () => {
  const f = buildFixture({
    'a.c': '#include "dispatch.h"\n#include "shared.h"\nstatic void one(void){int i=1;i++;} static void two(void){int j=2;j--;}\n' +
      'void send(void){SEND();} void run(void){void (*cb)(void)=HOOK;cb();}\nvoid task(void){outside();}\nvoid invoke(void (*cb)(void)){cb();}',
    'dispatch.h': '#define HOOK one\n#define SEND() one()\n',
    'shared.h': 'void outside(void);\n',
    'b.c': 'void invoke(void (*cb)(void)); void other(void){} void outside(void){invoke(other);}'
  });
  const raw = [...f.texts].map(([uri, text]) => parser.analyze(uri, text));
  const units = await Promise.all(['a.c', 'b.c'].map(name => normalizeCompileContext({
    profileId: 'A', sourceUri: 'file:///p/' + name, cwdUri: 'file:///p', dialect: 'posix', evidence: [],
    argv: ['gcc', '-c', name]
  }, f.fs)));
  const profile = { ...(await fixture()).profile, units };
  const build = new BuildAnalysis(), cache = new IncrementalAnalysis();
  const run = async () => {
    const inputs = await build.prepare(parser, raw, profile, new AnalysisWorkBudget());
    const expanded = parser.expand(inputs), visited: string[] = [];
    const output = cache.derive(inputs, dirty => {
      visited.push(...dirty.map(file => file.uri));
      return parser.derive(dirty, undefined, undefined, true, {}, dirty.map(file => expanded[inputs.indexOf(file)]));
    }, true, expanded);
    assert.deepEqual(output, parser.derive(inputs));
    assert.ok(output.some(file => file.uri.endsWith('a.c') &&
      file.references.some(ref => ref.name === 'other' && ref.callKind === 'inferred')), 'keep callback from another source');
    return visited;
  };
  await run();
  for (const name of ['two', 'one']) {
    raw[1] = parser.analyze(raw[1].uri, '#define HOOK ' + name + '\n#define SEND() ' + name + '()\n');
    assert.ok(!(await run()).includes('file:///p/b.c'));
  }
  raw[0] = parser.analyze(raw[0].uri, raw[0].text.replace('outside();', 'outside();other();'));
  assert.ok((await run()).includes('file:///p/b.c'));
  raw[1] = parser.analyze(raw[1].uri, raw[1].text.replaceAll('one','two'));
  assert.ok(!(await run()).includes('file:///p/b.c'), 'a wider edit must not disable subsequent local updates');
});

test('a stored manual callback requires review when only the including code changes its macro environment', async () => {
  const { CallbackOverrideStore, makeCallbackOverride } = await import('../src/callback-overrides');
  const { raw, profile } = await fixture();
  const build = new BuildAnalysis();
  const source = raw.find(file => file.uri.endsWith('/a.c'))!;
  const load = async (mode: number) => {
    const text = '#undef MODE\n#define MODE ' + mode + '\n' + source.text;
    const files = await build.prepare(parser, raw.map(f => f === source ? parser.analyze(f.uri, text) : f), profile, new AnalysisWorkBudget());
    const index = new RelationIndex();
    parser.derive(files).forEach(f => index.update(f));
    return index;
  };
  const before = await load(1);
  const dispatch = before.contextsAt('file:///p/inc/ops.h').find(f => f.context?.unitId === profile.units[0].id)!;
  const site = dispatch.references.find(r => r.kind === 'call' && r.access)!;
  const id = (name: string) => before.symbolsNamed(name).find(s => s.definition)!.id;
  const record = makeCallbackOverride(before, site.location, id('first'), id('second'));
  const saved = new CallbackOverrideStore([record]);
  assert.equal(saved.resolve(before)[0].status, 'active');
  const after = await load(2);
  const updated = after.contextsAt(dispatch.uri).find(f => f.context?.unitId === dispatch.context!.unitId)!;
  assert.notEqual(updated.context!.prepared.entryEnvironmentFingerprint, dispatch.context!.prepared.entryEnvironmentFingerprint);
  assert.equal(saved.resolve(after)[0].status, 'needs-review');
});

test('changing a header rechecks only manual targets in its consuming units', async () => {
  const { CallbackOverrideStore, makeCallbackOverride } = await import('../src/callback-overrides');
  const body = (n:string) => '#include "' + n + '.h"\nstatic void one(void){} static void two(void){} void run(void){void (*cb)(void)=HOOK;cb();}';
  const f = buildFixture({ 'a.c':body('a'), 'b.c':body('b'), 'a.h':'#define HOOK one\n', 'b.h':'#define HOOK one\n' });
  const raw = [...f.texts].map(([uri,text]) => parser.analyze(uri,text));
  const units = await Promise.all(['a.c','b.c'].map(name => normalizeCompileContext({
    profileId:'A',sourceUri:'file:///p/'+name,cwdUri:'file:///p',dialect:'posix',evidence:[],argv:['gcc','-c',name]
  },f.fs)));
  const profile = { ...(await fixture()).profile, units }, build = new BuildAnalysis();
  const load = async () => {
    const index = new RelationIndex();
    parser.derive(await build.prepare(parser,raw,profile,new AnalysisWorkBudget())).forEach(file => index.update(file));
    return index;
  };
  const index = await load(), saved = new CallbackOverrideStore();
  for (const unit of units) {
    const file = index.contextsAt(unit.sourceUri)[0];
    const site = file.references.find(r => r.kind === 'call' && r.access)!;
    const id = (name:string) => file.symbols.find(s => s.name === name && s.definition)!.id;
    saved.set(makeCallbackOverride(index,site.location,id('one'),id('two')));
  }
  assert.deepEqual(saved.resolve(index).map(r=>r.status),['active','active']);
  const header = raw.findIndex(file => file.uri.endsWith('/a.h'));
  raw[header] = parser.analyze(raw[header].uri,'#define HOOK two\n');
  assert.deepEqual(saved.resolve(await load()).map(r=>r.status),['needs-review','active']);
});

test('a newly visible quoted header cannot borrow compiler lines from the old include search', async () => {
  const { createHash } = await import('node:crypto');
  const text = '#include "config.h"\n#if OPTION\nvoid on(void){}\n#else\nvoid off(void){}\n#endif\n';
  const f = buildFixture({'a.c':text, 'inc/config.h':'#define OPTION 1\n'});
  const raw = [...f.texts].map(([uri,source])=>parser.analyze(uri,source));
  const unit = await normalizeCompileContext({profileId:'A',sourceUri:'file:///p/a.c',cwdUri:'file:///p',dialect:'posix',
    evidence:[],argv:['gcc','-Iinc','-c','a.c','-o','a.o']},f.fs);
  const conditionInputs=raw.map(({uri,text}):[string,string]=>[uri,createHash('sha256').update(text).digest('hex')]);
  const profile={...(await fixture()).profile,observed:true,conditionInputs,units:[{...unit,emitted:[3,3]}]};
  const build = new BuildAnalysis();
  const functions = async (engine: BuildAnalysis) => {
    const files = await engine.prepare(parser,raw,profile,new AnalysisWorkBudget());
    return files.find(file=>file.uri===unit.sourceUri)!.symbols.map(s=>s.name);
  };
  assert.deepEqual(await functions(build),['on']);
  raw.push(parser.analyze('file:///p/config.h','#define OPTION 0\n'));
  assert.deepEqual(await functions(build),['off']);
  assert.deepEqual(await functions(new BuildAnalysis()),['off']);
  raw.pop();
  assert.deepEqual(await functions(build),['on']);
});

async function movingDispatch(notice?: string) {
  const targets = 'static void one(void){static volatile unsigned hits; ++hits;}\n' +
    'static void longer(void){static volatile unsigned hits; ++hits;}\n';
  const f = buildFixture({
    'a.c': '#include "hooks.h"\n#define LOCAL() one()\n' + targets +
      'void fire(void){LOCAL(); void (*cb)(void)=one; cb();}\nvoid send(void){SEND();}\n' +
      'void receive(void (*fn)(void)){fn();}\nvoid exported(void){}\n' +
      'void pass(void (*fn)(void)); void start(void){pass(exported);}\n' +
      '#define REG(cb) pass(cb)\nvoid remote(void); void reg(void){REG(remote); REG(exported);}',
    'b.c': 'void receive(void (*fn)(void)); void remote(void){} void call(void){receive(remote);}\n' +
      'void pass(void (*fn)(void)){fn();}\n',
    'c.c': '#include "hooks.h"\n' + targets + 'void other(void){SEND();void (*cb)(void)=HOOK;cb();}\n',
    'observer.c': '#include "hooks.h"\n#include "api.h"\nvoid observe(void){exported();}\n',
    'api.h': '#pragma once\nvoid exported(void);\n',
    'hooks.h': '#pragma once\n#define SEND() one()\n#define HOOK one\n#define UNUSED one\n#define THRESHOLD 10\n' +
      'typedef unsigned Channel;\nvoid notify(Channel channel);\n'
  });
  const raw = [...f.texts].map(([uri,text]) => parser.analyze(uri,text));
  const units = await Promise.all(['a.c','b.c','c.c','observer.c'].map(name => normalizeCompileContext({
    profileId:'A',sourceUri:'file:///p/'+name,cwdUri:'file:///p',dialect:'posix',evidence:[],argv:['gcc','-c',name]
  },f.fs)));
  const profile = { ...(await fixture()).profile, units }, build = new BuildAnalysis(), cache = new IncrementalAnalysis();
  function withNotice(results: FileAnalysis[]) {
    if (!notice) return results;
    return results.map(file => file.uri.endsWith('b.c') ? { ...file, issues: [...file.issues, notice] } : file);
  }
  async function run(name?: string, change?: (source: string) => string, expectedHook?: string) {
    if (name && change) {
      const i = raw.findIndex(file => file.uri.endsWith('/' + name));
      raw[i] = parser.analyze(raw[i].uri, change(raw[i].text));
    }
    const inputs = await build.prepare(parser, raw, profile, new AnalysisWorkBudget()), expanded = parser.expand(inputs);
    const visited = new Set<string>();
    const output = cache.derive(inputs, dirty => {
      dirty.forEach(file => visited.add(file.uri.split('/').pop()!));
      return withNotice(parser.derive(dirty, undefined, undefined, true, {}, dirty.map(file => expanded[inputs.indexOf(file)])));
    }, true, expanded);
    const fresh = await new BuildAnalysis().prepare(parser, raw, profile, new AnalysisWorkBudget());
    assert.deepEqual(output, withNotice(parser.derive(fresh)));
    assert.ok(output.some(f => f.uri.endsWith('b.c') && f.references.some(r => r.name === 'exported' && r.callKind === 'inferred')));
    if (expectedHook) {
      const other = output.find(f => f.uri.endsWith('/c.c'))!;
      assert.deepEqual(other.references.filter(r => r.callKind === 'inferred').map(r => r.name), [expectedHook]);
    }
    return visited;
  }
  await run();
  return run;
}

test('a longer local callee moves later definitions and their external evidence without tracing other units', async () => {
  const run = await movingDispatch();
  const edited = await run('a.c', s => s.replace('LOCAL() one()', 'LOCAL() longer()').replace('=one;', '=longer;'));
  assert.ok(!edited.has('b.c') && !edited.has('c.c'));
  assert.ok(!(await run('a.c', s => s.replace('void exported', '// moved\nvoid exported'))).has('b.c'));
  assert.ok(!(await run('a.c', s => s.replace('LOCAL() longer()', 'LOCAL() one()').replace('=longer;', '=one;'))).has('b.c'));
});

test('a shifted shared macro revisits its consumers but preserves unrelated parameter flow', async () => {
  const run = await movingDispatch();
  const edited = await run('hooks.h', s => s.replaceAll('one', 'longer'));
  assert.ok(edited.has('a.c') && edited.has('c.c') && !edited.has('b.c'));
  assert.ok(!(await run('hooks.h', s => s.replaceAll('longer', 'one'))).has('b.c'));
});

test('a changed hook does not retrace a source that only includes its header', async () => {
  const run = await movingDispatch();
  for (const [from, to] of [['one', 'longer'], ['longer', 'one']]) {
    const visited = await run('hooks.h', s => s.replace('HOOK ' + from, 'HOOK ' + to));
    assert.ok(visited.has('c.c'));
    assert.ok(!visited.has('observer.c') && !visited.has('a.c') && !visited.has('b.c'), [...visited].join(', '));
  }
});

test('an unused macro change refreshes the header without retracing its includers', async () => {
  const run = await movingDispatch();
  const visited = await run('hooks.h', s => s.replace('UNUSED one', 'UNUSED longer'));
  assert.deepEqual([...visited], ['hooks.h']);
});

test('unused numeric header settings leave callback consumers intact, including on revert', async () => {
  const run = await movingDispatch();
  for (const limit of ['1000', '10']) {
    const visited = await run('hooks.h', s => s.replace(/THRESHOLD \d+/, 'THRESHOLD ' + limit));
    assert.deepEqual([...visited], ['hooks.h']);
  }
});

test('a header option that enables another callback invalidates the active branch', async () => {
  const run = await movingDispatch();
  await run('c.c', s => s.replace('=HOOK;', '=\n#if THRESHOLD > 10\nlonger;\n#else\none;\n#endif\n'));
  assert.ok((await run('hooks.h', s => s.replace('THRESHOLD 10', 'THRESHOLD 100'), 'longer')).has('c.c'));
  assert.ok((await run('hooks.h', s => s.replace('THRESHOLD 100', 'THRESHOLD 10'), 'one')).has('c.c'));
});

test('a moved call that starts exporting another callback requires propagation', async () => {
  const run = await movingDispatch();
  const touched = await run('a.c', s => s.replace('pass(exported);','pass(longer); pass(exported);'));
  assert.ok(touched.has('b.c'));
});

test('relocation keeps the basic index in sync without processing unrelated sources again', async () => {
  const caller = '#include "api.h"\nstatic void one(void){} static void longer(void){}\n' +
    'void fire(void){void (*cb)(void)=one;cb();}\nvoid pass(void (*fn)(void));\nvoid exported(void){}\n' +
    'void start(void){send();pass(exported);}';
  const api = '#define send() one()\n#define next one\n';
  const raw = [parser.analyze('file:///api.h',api),parser.analyze('file:///caller.c',caller),
    parser.analyze('file:///other.c','void pass(void (*fn)(void)){fn();} void exported(void);void remote(void){pass(exported);}')];
  const cache = new IncrementalAnalysis();
  function run() {
    const bound = parser.bindBasic(raw);
    const visited: string[] = [];
    const output = cache.derive(raw, dirty => {
      visited.push(...dirty.map(file=>file.uri));
      return parser.basicBound(dirty.map(file=>bound[raw.indexOf(file)]));
    },'basic',bound);
    assert.deepEqual(output,parser.basic(raw));
    return visited;
  }
  run();
  raw[1] = parser.analyze(raw[1].uri,caller.replace('=one;', '=longer;'));
  assert.ok(!run().includes('file:///other.c'));
  raw[0] = parser.analyze(raw[0].uri,api.replaceAll('one','longer'));
  assert.ok(!run().includes('file:///other.c'));
});

test('relocation does not evict basic macro bindings when deriving the build index', async () => {
  const raw = parser.analyze('file:///p/entry.c','#define ROUTE f\nvoid run(void){ ROUTE(); }');
  const bound = parser.bindBasic([raw])[0];
  const project = await fixture();
  parser.derive(await new BuildAnalysis().prepare(parser,project.raw,project.profile,new AnalysisWorkBudget()));
  assert.equal(parser.bindBasic([raw])[0] === bound, true);
});

test('relocation in the basic index preserves callback registration text and offsets', () => {
  const s = 'struct Ops {void (*call)(void);};\nvoid one(void){} void install(struct Ops *p){p->call=one;}';
  const cache = new IncrementalAnalysis();
  const run = (text: string) => {
    const raw = [parser.analyze('file:///p/test.c',text)], bound = parser.bindBasic(raw);
    const visited: string[] = [];
    const output = cache.derive(raw, dirty => {
      visited.push(...dirty.map(file => file.uri));
      return parser.basicBound(dirty.map(f => bound[raw.indexOf(f)]));
    }, 'basic', bound);
    assert.deepEqual(output, parser.basic(raw));
    return visited;
  };
  run(s);
  assert.deepEqual(run('// note\n' + s), []);
  assert.deepEqual(run(s), []);
  assert.deepEqual(run(s.replace('p->call', 'p -> call')), ['file:///p/test.c']);
});

test('relocation preserves macro-relative argument keys for both local and external targets', async () => {
  const run = await movingDispatch();
  assert.equal((await run('a.c', s => '// heading\n' + s)).size, 0);
  assert.equal((await run('a.c', s => s.slice('// heading\n'.length))).size, 0);
});

test('relocation detects changed line numbers even when every byte offset stays the same', async () => {
  const run = await movingDispatch();
  await run('a.c', s => s.replace('void exported', '  void exported'));
  const moved = await run('a.c', s => s.replace('  void exported', '\n void exported'));
  assert.deepEqual([...moved], []);
});

test('relocation preserves unrelated per-function limits but retries project-wide limits', async () => {
  for (const scope of ['function', 'project']) {
    const run = await movingDispatch('Callback ' + scope + ' work limit reached (additional locations omitted; 64 diagnostic records retained)');
    const visited = await run('a.c', s => s.replace('=one;', '=longer;'));
    assert.equal(visited.has('b.c'), scope === 'project');
  }
});

test('an independent local edit preserves alias and bounded queue warnings but retries shared limits', async () => {
  for (const [notice, shared] of [
    ['Callback alias work limit reached; targets may be incomplete (additional examples omitted)', false],
    ['Callback queue work limit reached (path, project=0, path=1, evidence=0, depth=0)', false],
    ['Callback queue work limit reached (evidence, project=0, path=0, evidence=4, depth=0)', false],
    ['Callback queue work limit reached (depth, project=0, path=0, evidence=0, depth=1)', false],
    ['Callback queue work limit reached (project, project=1, path=0, evidence=0, depth=0)', true],
    ['Callback queue work limit reached (path, project=1, path=1, evidence=0, depth=0)', true],
    ['Callback analysis cancelled', true]
  ] as const) {
    const run = await movingDispatch(notice);
    const visited = await run('a.c', s => s.replace('=one;', '=longer;'));
    assert.equal(visited.has('b.c'), shared, notice);
  }
});

test('a local callback edit retains the project propagation warning and the unresolved alternative', () => {
  const message = 'Callback propagation limit: 12 project passes; targets may be incomplete';
  const code = 'static void a(void){} static void b(void){} void call(void){void (*cb)(void)=a; cb();}';
  const before = parser.analyze('file:///p/main.c',code);
  const after = parser.analyze(before.uri,code.replace('=a;', '=b;'));
  const [old] = parser.derive([before]);
  const warning = { kind:'propagation' as const, stage:'propagation' as const, message,
    elapsedMs:1, scopeElapsedMs:1, evaluations:1, scopeEvaluations:1 };
  const limited = { ...old, issues:[message], callbackDiagnostics:[warning] };
  const updated = localDispatch([before], [after], [limited], [after], (files, preservePropagationLimit) =>
    parser.derive(files, undefined, undefined, true, {preservePropagationLimit}));
  assert.ok(updated);
  const [file] = updated;
  assert.deepEqual(file.callbackDiagnostics, [warning]);
  assert.ok(file.issues.includes(message));
  const targets = file.references.filter(r => r.callKind === 'inferred');
  assert.deepEqual(targets.map(r => r.name), ['b']);
  assert.ok(targets[0].inference?.incomplete && targets[0].inference.reasons.includes(message));
  assert.ok(file.references.some(r => r.callKind === 'indirect' && r.inference?.reasons.includes(message)));
  assert.ok(!parser.derive([after])[0].references.find(r => r.callKind === 'inferred')?.inference?.incomplete);
});

test('a local edit retains the recovery count of another callback in the same file', () => {
  const code = 'static void a(void){} static void b(void){} void call(void){void (*cb)(void)=a; cb();} void other(void (*p)(void)){p();}';
  const before = parser.analyze('file:///p/main.c',code);
  const after = parser.analyze(before.uri,code.replace('=a;', '=b;'));
  const [original] = parser.derive([before]);
  const callbackFallback = {sites:1,withTargets:1,added:1};
  const updated = localDispatch([before], [after], [{...original,callbackFallback}], [after], files => parser.derive(files));
  assert.deepEqual(updated?.[0].callbackFallback, callbackFallback);
});

test('a second move skips unrelated reference pages but still relocates a later target and its evidence', () => {
  const unit = (name: string, prefix = '') => parser.analyze('file:///p/' + name + '.c', prefix + 'void ' + name + '(void){}');
  const a = unit('first'), b = unit('other'), c = unit('reader');
  const target = b.symbols.find(s => s.definition)!;
  const rows = [{ id:c.uri+'@0', name:target.name, kind:'call' as const, location:c.symbols[0].location,
    conditions:[], targetId:target.id, inference:{expression:'cb', evidence:[{location:target.location,reason:'assignment'}],
      incomplete:false, reasons:[]} }];
  let reads = 0;
  const paged = { ...c, get references() { reads++; return rows; } };
  const move = (before: FileAnalysis[], after: FileAnalysis[], results: FileAnalysis[]) => {
    const next = localDispatch(before, after, results, after, () => assert.fail('position-only edit'));
    assert.ok(next);
    return next;
  };
  const first = [a,b,c], second = [unit('first', '// a\n'),b,c];
  const scanned = move(first, second, [a,b,paged]);
  assert.ok(reads > 0);
  reads = 0;
  const restored = move(second, first, scanned);
  assert.equal(reads, 0);
  const changed = unit('other', '// b\n'), expected = changed.symbols.find(s => s.definition)!;
  const updated = move(first, [a,changed,c], restored)[2].references[0];
  assert.equal(updated.targetId, expected.id);
  assert.deepEqual(updated.inference?.evidence[0].location, expected.location);
  assert.equal(rows[0].targetId, target.id);
});

test('relocation of a single function preserves cross-unit evidence without deriving callbacks', async () => {
  const run = await movingDispatch();
  const moved = await run('a.c', s => s.replace('void exported', '/* API */\n\nvoid exported'));
  assert.deepEqual([...moved], []);
  const edited = await run('a.c', s => s.replace('pass(exported);', 'pass(longer);'));
  assert.ok(edited.has('b.c'));
});

test('relocation of a shared macro definition updates all call sites without deriving callbacks', async () => {
  const run = await movingDispatch();
  const moved = await run('hooks.h', s => '// shared\n' + s);
  assert.deepEqual([...moved], []);
  const edited = await run('hooks.h', s => s.replace('HOOK one', 'HOOK longer'), 'longer');
  assert.ok(edited.has('c.c'));
});

test('relocation separates adjacent definitions without moving the end of the first one', async () => {
  const run = await movingDispatch();
  await run('a.c', s => s.replace('}\nvoid exported', '}void exported'));
  const moved = await run('a.c', s => s.replace('}void exported', '}\n\nvoid exported'));
  assert.deepEqual([...moved], []);
});

test('relocation moves unresolved include diagnostics without changing callback targets', async () => {
  const run = await movingDispatch();
  await run('a.c', s => '#include "absent.h"\n' + s);
  const moved = await run('a.c', s => '// heading\n' + s);
  assert.deepEqual([...moved], []);
  assert.ok((await run('a.c', s => s.replace('absent.h', 'other.h'))).has('a.c'));
});

test('relocation keeps syntax warnings on the affected lines after a leading comment', async () => {
  const run = await movingDispatch();
  await run('a.c', s => s + '\nint broken = ;\n');
  const moved = await run('a.c', s => '/* note */\n\n' + s);
  assert.deepEqual([...moved], []);
});

test('small edits to an observed header do not displace a later header at the automatic cutoff', async () => {
  const { createHash } = await import('node:crypto');
  const early = '#define ROUTE one\n';
  const tail = '#define PRESENT 1\n';
  const f = buildFixture({
    'a.c': '#include "early.h"\n#include "tail.h"\n#if PRESENT\nvoid run(void){ROUTE();}\n#endif',
    'early.h': early,
    'tail.h': tail.padEnd(50_000 - early.length - 1)
  });
  const raw = [...f.texts].map(([uri, text]) => parser.analyze(uri, text));
  const unit = await normalizeCompileContext({ profileId: 'A', sourceUri: 'file:///p/a.c', cwdUri: 'file:///p',
    dialect: 'posix', evidence: [], argv: ['gcc','-c','a.c'] }, f.fs);
  const conditionInputs = raw.map(({uri,text}): [string,string] => [uri, createHash('sha256').update(text).digest('hex')]);
  const units = [unit, ...Array.from({length: 39}, (_, i) => ({...unit, sourceUri: 'file:///p/other' + i + '.c'}))];
  const profile = { ...(await fixture()).profile, observed: true, conditionInputs, units };
  const build = new BuildAnalysis();
  const prepare = async (text: string) => {
    raw[1] = parser.analyze(raw[1].uri, text);
    return build.prepare(parser, raw, profile, new AnalysisWorkBudget());
  };
  const first = await prepare(early);
  const edited = await prepare(early.replace('one', 'different'));
  assert.deepEqual(edited.map(file => file.uri), first.map(file => file.uri));
  assert.ok(parser.derive(edited).some(file => file.references.some(r => r.name === 'different' && r.callKind === 'expanded')));
  const over = await prepare(early + ' '.repeat(510));
  assert.ok(!over.some(file => file.uri.endsWith('/tail.h')));
  assert.ok(over.some(file => file.issues.some(issue => issue.includes('Automatic header traversal limit'))));
  assert.deepEqual(await prepare(early), first);
  // A different profile has no verified original size for the modified input.
  profile.fingerprint += '-new';
  const changed = await prepare(early.replace('one', 'different'));
  assert.ok(!changed.some(file => file.uri.endsWith('/tail.h')));
});
