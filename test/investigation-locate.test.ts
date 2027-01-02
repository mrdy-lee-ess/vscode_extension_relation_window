import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createAnalyzer } from '../src/analyzer';
import { contextualizeFacts } from '../src/build-analysis';
import { createEvidenceSearch } from '../src/evidence-search';
import { locateEvidence } from '../src/investigation-locate';
import { runNavigation, type NavigationQuery, type NavigationResult } from '../src/navigation-query';
import { RelationIndex } from '../src/relations';
import { SearchStore } from '../src/search-store';
import { observationParser } from '../src/source-observations';

let analyzer: Awaited<ReturnType<typeof createAnalyzer>>;
let parser: Awaited<ReturnType<typeof observationParser>>;
before(async () => {
  const args: [string, string] = [
    path.resolve('node_modules/web-tree-sitter/web-tree-sitter.wasm'),
    path.resolve('node_modules/tree-sitter-c/tree-sitter-c.wasm')
  ];
  analyzer = await createAnalyzer(...args);
  parser = await observationParser(...args);
});

const roots=['file:///project'];
function local(index:RelationIndex) {
  const calls:NavigationQuery[]=[];
  const search=createEvidenceSearch(index,parser);
  const navigate=async <Q extends NavigationQuery>(query:Q)=>{
    calls.push(query);
    const value=query.kind==='evidence'
      ? search(query.question,query.answers,query.candidateUris,query.roots)
      : runNavigation(index,query);
    return {value:value as NavigationResult<Q>};
  };
  return {calls,navigate,roots,current:()=>true,allowed:(_uri:string)=>true};
}

const receive=['receive','start','command'];
const wire='file:///project/rx/wire.c';
const source=[
  'void decode_command(int *frame){',
  '  int opcode = frame[5];',
  '  stage(opcode);',
  '}',
  'void dispatch_command(int opcode){',
  '  switch(opcode){',
  '    case CMD_START: start_motor(); break;',
  '  }',
  '}'
].join('\n');

test('compound lookup starts from no leads and finds the receiver before dispatch without requesting an AI packet', async ()=>{
  const index=new RelationIndex();
  index.update(analyzer.analyze(wire,source));
  const options=local(index);
  const result=await locateEvidence(receive,options);
  assert.ok(result);
  assert.deepEqual(Object.keys(result).sort(),['items','limited']);
  assert.equal(result.items[0]?.source,'int opcode = frame[5];');
  assert.ok(result.items.some(item=>item.source.includes('case CMD_START')));
  const owner=result.items[0].relationId;
  assert.ok(owner);
  assert.equal(index.symbol(owner)?.name,'decode_command');
  assert.deepEqual(options.calls,[
    {kind:'question',question:'receive start command',roots},
    {kind:'evidence',question:'receive start command',roots,candidateUris:[wire]}
  ]);
});

test('small projects may have call lines without matching symbols, even in unshared files', async ()=>{
  const hidden='file:///project/hidden.c';
  for (const uri of [wire,hidden,'file:///project-copy/other.c','file:///project/other.inc']) {
    const index=new RelationIndex();
    index.update(analyzer.analyze(uri,'void run(void){\n  step();\n}'));
    const options=local(index);
    const result=await locateEvidence(['call','step'],{...options,allowed:uri=>uri!==hidden});
    assert.deepEqual(result?.items.map(item=>item.source),uri===wire?['step();']:[],uri);
    assert.equal(result?.limited,uri!==wire);
    assert.deepEqual(options.calls[1],{kind:'evidence',question:'call step',roots,candidateUris:[]});
  }
});

test('paged search keeps build keys and applies the selected folder and share scope to both queries', {skip:!SearchStore.supported}, async t=>{
  const store=SearchStore.temporary('portable'), index=new RelationIndex('paged',store);
  t.after(()=>{index.dispose(); store.cleanup();});
  const uri='file:///project/rx%20unit/wire.c', hidden='file:///project/rx%20unit/hidden.c';
  const keys=['unit-A','unit-B'];
  for (const key of keys) index.update(contextualizeFacts(analyzer.analyze(uri,source),{
    profileId:'p',unitId:key,key,
    prepared:{key,uri,text:source,maskedText:source,entryEnvironmentFingerprint:'',
      inactive:[],timeline:[],resolvedIncludes:[]}
  }));
  for (const path of [hidden,wire,'file:///project/rx%20unit2/wire.c']) index.update(analyzer.analyze(path,source));
  const options=local(index);
  const result=await locateEvidence(receive,{...options,folder:'/rx unit/',allowed:path=>path!==hidden});
  assert.ok(result?.items.length && result.items.every(item=>item.location.uri===uri && keys.includes(item.location.context!)));
  const [symbols,rows]=options.calls;
  assert.ok(symbols.kind==='question' && rows.kind==='evidence');
  assert.equal(symbols.question,'./rx unit/ 에서 receive start command');
  assert.equal(rows.question,symbols.question);
  assert.deepEqual(rows.roots,roots);
  assert.deepEqual(rows.candidateUris?.sort(),keys);
});

test('invalid words, noncanonical scope and overlong requests never reach the worker', async ()=>{
  const options=local(new RelationIndex());
  for (const words of [[],['../src'],['ok','bad word'],['1field'],['a'.repeat(65)],Array(6).fill('word')])
    assert.equal(await locateEvidence(words,options),undefined);
  for (const folder of ['','//','/../x/','/rx','rx/','/a/ 에서 /b/','/'+'x'.repeat(500)+'/'])
    assert.equal(await locateEvidence(receive,{...options,folder}),undefined);
  assert.deepEqual(options.calls,[]);
});

test('a stale snapshot discards leads before and after each query', async ()=>{
  const index=new RelationIndex();
  index.update(analyzer.analyze(wire,source));
  for (const expireAt of [0,1,2]) {
    const options=local(index);
    const result=await locateEvidence(receive,{...options,current:()=>options.calls.length<expireAt});
    assert.equal(result,undefined);
    assert.equal(options.calls.length,expireAt);
  }
});

test('a completed lookup with no matches is distinct from interrupted navigation', async ()=>{
  const index=new RelationIndex();
  index.update(analyzer.analyze(wire,source));
  const options=local(index);
  assert.deepEqual(await locateEvidence(['missing'],options),{items:[],limited:false});
  assert.equal(await locateEvidence(['missing'],{...options,navigate:async ()=>undefined}),undefined);
});

test('empty line ranking falls back to a few distinct function definitions usable by body probes', async ()=>{
  const index=new RelationIndex();
  index.update(analyzer.analyze(wire,[
    'void inspect_alpha_0(void);',
    ...Array.from({length:9},(_,i)=>'void inspect_alpha_'+i+'(void){\n  run('+i+');\n}')
  ].join('\n')));
  const result=await locateEvidence(['alpha'],local(index));
  assert.deepEqual(result?.items.map(item=>item.scope),['inspect_alpha_0','inspect_alpha_1','inspect_alpha_2']);
  assert.equal(result.limited,true);
  for (const [i,{relationId,source}] of result.items.entries()) {
    assert.ok(relationId);
    assert.equal(source,'void inspect_alpha_'+i+'(void){');
    const body=runNavigation(index,{kind:'probe',request:{op:'body',id:relationId}},parser);
    assert.equal(body.facts[0]?.source,'run('+i+');');
  }
});

test('function fallback cannot publish a generated signature from an excluded header', async ()=>{
  const index=new RelationIndex();
  const files=[
    analyzer.analyze('file:///project/other/driver.h','#define TASK(arg) static void PRIVATE_##arg(void)'),
    analyzer.analyze(wire,'#include "../other/driver.h"\nTASK(tick){\n run();\n}')
  ];
  for (const file of analyzer.derive(files)) index.update(file);
  assert.ok(index.symbolsNamed('PRIVATE_tick').length);
  const options=local(index);
  const result=await locateEvidence(['tick'],{...options,folder:'/rx/'});
  assert.deepEqual(result,{items:[],limited:true});
});

test('a changed sharing rule suppresses even a previously matched function while ranking', async ()=>{
  const index=new RelationIndex();
  index.update(analyzer.analyze(wire,'void inspect_alpha(void){}'));
  const options=local(index);
  const result=await locateEvidence(['alpha'],{...options,allowed:()=>options.calls.length<2});
  assert.deepEqual(result,{items:[],limited:true});
});

test('an unavailable row index allows local functions while a stale navigation reply discards everything', async ()=>{
  const index=new RelationIndex();
  index.update(analyzer.analyze(wire,'void inspect_alpha(void){}'));
  const options=local(index);
  for (const stale of [false,true]) {
    const result=await locateEvidence(['alpha'],{...options,
      navigate:async <Q extends NavigationQuery>(query:Q)=>query.kind!=='evidence' ? options.navigate(query) :
        stale ? undefined : {value:undefined as NavigationResult<Q>}});
    if (stale) assert.equal(result,undefined);
    else {
      assert.equal(result?.items[0]?.scope,'inspect_alpha');
      assert.equal(result?.limited,true);
    }
  }
});

test('a broad preview is bounded and never carries a worker answer or prompt',async()=>{
  const index=new RelationIndex();
  const paths=Array.from({length:10},(_,i)=>'file:///project/'+i+'/wire.c');
  for (const uri of paths) index.update(analyzer.analyze(uri,source));
  const options=local(index);
  const search=createEvidenceSearch(index,parser);
  const items=paths.map((uri,i)=>search('./'+i+' 에서 receive start command',undefined,[uri],roots).items[0]);
  const result=await locateEvidence(receive,{...options,navigate:async <Q extends NavigationQuery>(query:Q)=>
    query.kind==='evidence' ? {value:{status:'local',items,answer:'discard',prompt:'discard'} as NavigationResult<Q>}
      : options.navigate(query)});
  assert.deepEqual(result,{items:items.slice(0,8),limited:true});
});
