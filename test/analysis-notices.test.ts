import { test } from 'node:test';
import assert from 'node:assert/strict';
import { analysisNotices } from '../src/analysis-notices';
import type { CallbackDiagnostic, FileAnalysis } from '../src/model';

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
  for (const kind of ['memory','time'] as const) {
    const budget = [{...files[1],issues:[],callbackDiagnostics:[{...detail,kind}]}];
    assert.equal(analysisNotices(budget,uri=>uri,undefined,undefined,()=>true).inputNotices,0);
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
  assert.match(text,/function limit=100.*project limit=1000/);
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
