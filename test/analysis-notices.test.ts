import { test } from 'node:test';
import assert from 'node:assert/strict';
import { analysisNotices, describeLimit, AnalysisLimits } from '../src/analysis-notices';
import { createAnalyzer } from '../src/analyzer';
import { inferPointerCalls } from '../src/pointer-targets';
import { suggestExplicitCallbacks } from '../src/explicit-callbacks';
import { AnalysisCache } from '../src/analysis-cache';
import { CallbackCoverage, trimCallbackDiagnostics } from '../src/callback-diagnostics';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { CallbackDiagnostic, FileAnalysis, ReferenceRecord } from '../src/model';

test('a build with no compile commands explains the source view and the explicit choice', () => {
  const hint = 'build.sh · No usable C commands · Try compile_commands.json';
  const notices = analysisNotices([], uri => uri, hint).issues;
  assert.match(notices[0], /build.sh.*compile_commands.json.*Select Build Configuration/);
});

test('located limits precede syntax notices and project limits have no arbitrary filename', () => {
  const mutation = 'Callback mutation limit: 256 slots per function; targets may be incomplete';
  const timeout = 'Callback analysis budget: 10 seconds; targets may be incomplete';
  const detail: CallbackDiagnostic = {kind:'mutation',stage:'propagation',message:mutation,symbol:'update',
    location:{uri:'file:///actual.c',start:20,end:30,line:7,column:0,endLine:7,endColumn:10},
    elapsedMs:500,scopeElapsedMs:20,evaluations:900,scopeEvaluations:300,slots:256};
  const files=[{uri:'file:///first.c',issues:Array.from({length:130},(_,n)=>`Line ${n}: incomplete or unsupported C syntax`)},
    {uri:'file:///actual.c',issues:[mutation,timeout],callbackDiagnostics:[detail]}] as FileAnalysis[];
  const result=analysisNotices(files,uri=>uri.replace('file:///','')).issues;
  assert.match(result[0],/actual.c:8.*update.*256/);
  assert.match(result[0],/stage=propagation.*project=500ms.*scope=20ms.*evaluations=300\/900/);
  assert.match(result[1],/^Project callback analysis: Callback analysis budget/);
  assert.equal(result.filter(s=>s.includes('mutation limit')).length,1);
  assert.ok(result.slice(0,100).some(s=>s.includes('10 seconds')));
  const moved = [{...files[1],uri:'file:///holder.c'}];
  assert.equal(analysisNotices(moved,uri=>uri,undefined,undefined,uri=>uri.endsWith('/actual.c')).inputNotices,1);
  assert.equal(analysisNotices(moved,uri=>uri,undefined,undefined,uri=>uri.endsWith('/holder.c')).inputNotices,0);
  for (const [kind, message] of [['memory', 'Callback analysis memory budget reached'], ['time', timeout]] as const) {
    const source = {...files[1], issues:[message], callbackDiagnostics:[{...detail, kind, message}]};
    for (const file of [source, trimCallbackDiagnostics(source, 0)]) {
      const page = analysisNotices([file], uri => uri.replace('file:///', ''), undefined, undefined, () => true);
      assert.equal(page.inputNotices, 0);
      assert.equal(page.noticeCounts.callback, 1);
      assert.match(page.issues[0], /^Project budget observed at actual\.c:/);
    }
  }
});

test('local notices expose storage samples and distinguish cumulative function cost from stop location', () => {
  const detail: CallbackDiagnostic = { kind:'mutation',stage:'propagation',message:'Callback mutation limit',
    elapsedMs:500,scopeElapsedMs:20,evaluations:900,scopeEvaluations:300,
    storage:{operation:'write',retained:256,omitted:'data.cb256',sample:['data.cb0','data.cb1']},
    costs:[{symbol:'configure',location:{uri:'file:///actual.c',start:0,end:1,line:2,column:0,endLine:2,endColumn:1},
      runs:3,cacheHits:1,evaluations:800,elapsedMs:70}] };
  const result = analysisNotices([{uri:'file:///actual.c',text:'',symbols:[],references:[],includes:[],issues:[],callbackDiagnostics:[detail]}] as FileAnalysis[],uri=>uri.replace('file:///','')).issues;
  assert.match(result[0], /write.*retained=256.*first omitted=data.cb256/);
  assert.match(result[0], /sample.*data.cb0.*data.cb1/);
  assert.match(result[0], /configure.*runs=3.*cache hits=1.*evaluations=800.*total=70ms/);
});

test('work-limit notices identify both phases, thresholds and an action before retry',()=>{
  const detail:CallbackDiagnostic={kind:'work',stage:'propagation',message:'Callback function work limit reached',elapsedMs:10,scopeElapsedMs:1,evaluations:20,scopeEvaluations:2,
    work:{scope:{macros:99,callbacks:2,total:101},project:{macros:300,callbacks:40,total:340},limits:{functionWork:100,projectWork:1000}},
    costs:[{symbol:'run',runs:2,cacheHits:0,evaluations:2,elapsedMs:1,invalidations:{'first-run':1,callees:1}}]};
  const [text]=analysisNotices([{uri:'file:///work.c',text:'',symbols:[],references:[],includes:[],issues:[],callbackDiagnostics:[detail]}],uri=>uri).issues;
  assert.match(text,/macro=99\/300.*propagation=2\/40.*total=101\/340/);
  assert.match(text,/callback function limit=100.*project limit=1000/);
  assert.doesNotMatch(text,/per phase/);
  assert.match(text,/cache misses: first-run=1, callees=1/);
  assert.match(text,/compile_commands.json.*same work limits/);
  assert.doesNotMatch(text, /Narrow Smart Analysis/);
});

test('a late limit stays visible without formatting tens of thousands of ordinary notices', () => {
  const source = {uri:'file:///first.c',text:'',symbols:[],references:[],includes:[],issues:Array(43440).fill('Line 1: incomplete C syntax')};
  const tail = {...source,uri:'file:///last.c',issues:['Macro include/event limit reached']};
  const failures = new Map([['file:///failed.c', 'Failed to read']]);
  let paths = 0;
  const page = analysisNotices([source, tail], uri => { paths++; return uri.slice(8); }, 'No commands', failures);
  assert.ok(paths <= 100, 'formatted ' + paths + ' paths for a 100-row panel');
  assert.equal(page.issueCount, 43443);
  assert.equal(page.issues.length, 100);
  assert.match(page.issues[0], /failed.c: Failed to read/);
  assert.match(page.issues[1], /No commands/);
  assert.match(page.issues[2], /last.c: Macro/);
  assert.match(page.issues[99], /first.c: Line 1/);
  assert.equal(source.issues.length, 43440);
});

test('MAP input syntax stays on the first page behind real limits even after a large SDK header', () => {
  const files = [
    { uri:'sdk.h', issues:Array(4000).fill('Syntax notice') },
    { uri:'linked.c', issues:['Source notice'] },
    { uri:'dep.h', issues:['Header notice'] },
    { uri:'tail.h', issues:['Macro token limit reached'] }
  ] as FileAnalysis[];
  let paths = 0, checks = 0;
  const page = analysisNotices(files, uri => { paths++; return uri; }, undefined, undefined,
    uri => { checks++; return uri === 'linked.c' || uri === 'dep.h'; });
  assert.deepEqual(page.issues.slice(0,4), [
    'tail.h: Macro token limit reached','linked.c: Source notice','dep.h: Header notice','sdk.h: Syntax notice'
  ]);
  assert.equal(page.issueCount,4003);
  assert.equal(page.inputNotices,2);
  assert.ok(checks <= files.length && paths <= 100);
  assert.equal(analysisNotices(files, uri => uri).inputNotices, undefined);
});

test('the summary counts all notices by cause, including rows outside the display limit',()=>{
  const f={uri:'file:///src.c',issues:[...Array(160).fill('Line 3: incomplete or unsupported C syntax'),'Macro include/event limit reached',
    'Callback alias work limit reached','Line 7: missing identifier','Unsupported extension']} as FileAnalysis;
  const result=analysisNotices([f],s=>s,'Unknown target',new Map([['file:///failed.c','Read failed']]));
  assert.deepEqual(result.noticeCounts,{failed:1,build:1,syntax:161,macro:1,callback:1,other:1});
  assert.equal(Object.values(result.noticeCounts).reduce((a,b)=>a+b,0),result.issueCount);
  assert.equal(result.issues.length,100);
});

test('repeated limits are grouped by cause with affected files and first source line',()=>{
  const many='Callback caller-context limit: 64 supplies';
  const lines=[2,5].map(line=>({kind:'propagation',stage:'propagation',message:many,location:{uri:'file:///dir/driver.c',line},symbol:'open'}));
  const files=[{uri:'file:///a.c',issues:[many],callbackDiagnostics:lines},{uri:'file:///b.c',issues:[many,'Macro include/event limit reached']}] as FileAnalysis[];
  const result=analysisNotices(files,x=>x.split('/').at(-1)!);
  assert.deepEqual(result.limits,[
    {cause:'Caller contexts',files:2,example:'driver.c L3 · open'},
    {cause:'Macro includes',files:1,example:'b.c'}
  ]);
  assert.equal(result.issueCount,4);
});

test('omitted callback locations never blame the file carrying the project summary',()=>{
  const message='Callback alias work limit reached';
  const omitted=' (additional locations omitted; 64 diagnostic records retained)';
  const carrier={uri:'file:///arbitrary.c',issues:[message+omitted, 'Callback function work limit reached'+omitted]};
  const target={uri:'file:///actual.c',issues:[message],callbackDiagnostics:[
    {kind:'work',stage:'propagation',message,location:{uri:'file:///actual.c',line:8},symbol:'run'}
  ]};
  for (const files of [[carrier,target],[target,carrier]]) {
    const page=analysisNotices(files as FileAnalysis[],x=>x);
    assert.deepEqual(page.limits,[
      {cause:'Pointer aliases',files:1,example:'actual.c L9 · run',omitted:true},
      {cause:'Function work',files:0,omitted:true}
    ]);
    assert.equal(page.noticeCounts.callback,3);
  }
});

test('callback details stop at 64 while all affected files survive transfer and cached replay', async t => {
  const parser = await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm', 'node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const caller = parser.analyze('file:///unrelated.c', 'void run(void){ void (*cb)(void)=0; cb(); }');
  const inputs = Array.from({length:70}, (_, n) => parser.analyze(`file:///driver${n}.c`,
    `static void target${n}(void){} static void (*data${n}[3])(void);
    void write_${n}(void){ data${n}[0]=target${n}; data${n}[1]=target${n}; data${n}[2]=target${n}; }`));
  const results = inferPointerCalls([caller, ...inputs], undefined, {}, true, {storageLimit:1});
  assert.equal(results.flatMap(f => f.callbackDiagnostics ?? []).length, 64);
  assert.deepEqual(results[0].issues, []);
  for (const file of results.slice(1)) {
    assert.equal(file.issues.filter(issue => issue.includes('mutation limit')).length, 1, file.uri);
  }
  const directory = await mkdtemp(path.join(tmpdir(), 'dynsight-limit-samples-'));
  t.after(() => rm(directory, {recursive:true, force:true}));
  const cache = await AnalysisCache.open(directory, 'samples');
  const files = [caller, ...inputs];
  assert.equal((await cache.save(structuredClone(results).map((derived, n) => ({
    derived, raw:files[n], skip:true, expandMacros:false
  })))).saved, true);
  const restored = await AnalysisCache.open(directory, 'samples');
  const replay = await Promise.all(files.map(async f => (await restored.restore(f.uri, f.text, true, false))!.derived));
  assert.equal(replay.flatMap(f => f.callbackDiagnostics ?? []).length, 64);
  const page = analysisNotices([...replay, replay.at(-1)!], x => x, undefined, undefined, uri => uri.endsWith('driver69.c'));
  const group = page.limits.find(g => g.cause === 'Callback propagation')!;
  assert.equal(group.files, 70);
  assert.equal(group.samplesOmitted, true);
  assert.equal(group.omitted, undefined);
  assert.match(describeLimit(group), /70 files.*examples omitted/i);
  assert.doesNotMatch(describeLimit(group), /at least/);
  assert.ok(page.issues.some(issue => issue.includes('driver69.c') && issue.includes('mutation limit')));
  assert.ok(page.inputNotices);
});

test('reserving a cancellation detail keeps the displaced source or project cause in the summary', () => {
  const raw = {uri:'file:///holder.c', text:'', symbols:[], references:[], includes:[], issues:[]};
  const message = 'Callback alias work limit reached';
  const detail: CallbackDiagnostic = {kind:'work', stage:'propagation', message,
    elapsedMs:1, scopeElapsedMs:1, evaluations:1, scopeEvaluations:1};
  const location = {uri:raw.uri, start:0, end:1, line:0, column:0, endLine:0, endColumn:1};
  for (const located of [false, true]) {
    const tail = { ...detail, message:'Callback function work limit reached', location:located ? location : undefined };
    const ordinary = ['Line 2: missing identifier', 'Line 2: missing identifier'];
    const file = { ...raw, issues:[...ordinary, message, tail.message], callbackDiagnostics:[...Array(63).fill({...detail, location}), tail] };
    const [result] = suggestExplicitCallbacks([raw], [file], { shouldCancel:() => true });
    assert.equal(result.callbackDiagnostics?.length, 64);
    assert.equal(result.callbackDiagnostics?.at(-1)?.kind, 'cancelled');
    const cause = analysisNotices([result], x => x).limits.find(group => group.cause === 'Function work')!;
    assert.equal(cause.files, Number(located));
    assert.equal(cause.samplesOmitted, true);
    assert.equal(file.callbackDiagnostics.length, 64);
    assert.deepEqual(file.issues, [...ordinary, message, tail.message]);
    assert.deepEqual(result.issues.slice(0, 2), ordinary);
  }
});

test('a project callback detail without a location does not attribute its carrier as an affected file', () => {
  const message = 'Callback propagation limit: 12 project passes; targets may be incomplete';
  const carrier = {uri:'file:///arbitrary.c', issues:[message], callbackDiagnostics:[
    {kind:'propagation', stage:'propagation', message}
  ]} as FileAnalysis;
  const page = analysisNotices([carrier], x => x);
  assert.equal(page.limits[0].files, 0);
  assert.equal(page.limits[0].example, undefined);
  assert.match(describeLimit(page.limits[0]), /Project-wide/);
  assert.doesNotMatch(page.issues[0], /arbitrary/);
});

test('64 earlier samples cannot hide the first diagnostic for a different limit', async () => {
  const parser = await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm', 'node_modules/tree-sitter-c/tree-sitter-c.wasm');
  const source = 'typedef void(*CB)(void);static void target(void){}' +
    Array.from({length:64}, (_, n) => `static CB a${n},b${n}; void w${n}(void){a${n}=target;b${n}=target;}`).join('') +
    'void late(void){CB slot=target;' + '1;'.repeat(400) + 'slot();}';
  const [file] = parser.derive([parser.analyze('file:///many.c',source)], undefined, undefined, true,
    {storageLimit:1, workLimits:{functionWork:100, projectWork:1_000_000}});
  assert.equal(file.callbackDiagnostics?.length,64);
  const late = file.callbackDiagnostics?.find(d=>d.symbol==='late');
  assert.equal(late?.work?.limits.functionWork, 100);
  assert.ok(file.issues.some(issue => issue.includes('mutation limit') && issue.includes('additional examples omitted')));
});

test('candidate completion distinguishes ordered limits from uncovered work or other limits', () => {
  const message = 'Callback function work limit reached';
  const file = {uri:'file:///limited.c',issues:[message],callbackFallback:{sites:4,withTargets:3,added:2}};
  const empty = new AnalysisLimits();
  empty.recordFile({...file,callbackFallback:{sites:0,withTargets:0,added:0}});
  assert.equal(empty.summary().limited,true);
  const summary = new AnalysisLimits();
  summary.recordFile(file);
  assert.equal(summary.summary().limited,false);
  assert.equal(summary.summary().callbackFiles,1);
  assert.deepEqual(summary.summary().fallback,{sites:4,withTargets:3,added:2});
  assert.equal(summary.summary().filesByCause['Function work'],1);
  for (const extra of [
    {...file,callbackFallback:{...file.callbackFallback,unmatched:1}},
    {...file,callbackFallback:undefined},
    {...file,issues:[message,'Macro expansion work limit reached']},
    {...file,issues:[message,'Callback analysis memory budget reached']},
    {...file,issues:[message,'Callback mutation limit: 256']},
  ]) {
    const mixed = new AnalysisLimits();
    mixed.recordFile(file);
    mixed.recordFile(extra);
    assert.equal(mixed.summary().limited,true,extra.issues.join(','));
  }
  summary.record('Callback analysis cancelled');
  assert.ok(summary.summary().interrupted);
});

test('candidate coverage counts a replaced macro call once without merging unrelated expressions', () => {
  const original = {location:{start:122,end:146},functionId:'f',flowKey:'f:call:122'} as ReferenceRecord;
  const variant = {...original,flowKey:'f:variant:0:call:122'};
  const pass = new CallbackCoverage();
  const none = new Map(), one = new Map([['hit',true]]);
  pass.record(original,'p->fn',true,none);
  pass.record(variant,'p->fn',true,none,one);
  pass.record({...variant,flowKey:'f:variant:1:call:122'},'p->fn',true,one,one);
  assert.deepEqual(pass.summary(true),{sites:1,withTargets:1,added:0});
  pass.record(original,'p->other',true,none);
  assert.equal(pass.summary(true)?.unmatched,1);
  pass.record({...variant,flowKey:'f:variant:2:call:122'},'p->fn',true,none);
  assert.equal(pass.summary(true)?.unmatched,2);
});
