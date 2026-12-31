import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createAnalyzer } from '../src/analyzer';
import { RelationIndex } from '../src/relations';
import { runNavigation } from '../src/navigation-query';

let analyzer: Awaited<ReturnType<typeof createAnalyzer>>;
before(async () => { analyzer = await createAnalyzer(path.resolve('node_modules/web-tree-sitter/web-tree-sitter.wasm'), path.resolve('node_modules/tree-sitter-c/tree-sitter-c.wasm')); });
function project(...sources:string[]) {
  const index = new RelationIndex();
  for (const file of analyzer.derive(sources.map((text,i)=>analyzer.analyze('file:///demo/'+i+'.c',text)))) index.update(file);
  return index;
}
function trace(index:RelationIndex,name:string) {
  const symbol=index.symbolsNamed(name).find(s=>s.definition && s.location.uri.endsWith('0.c'))!;
  return runNavigation(index,{kind:'investigate',id:symbol.id})!;
}
test('trace resolves the actual write, input, read and update and keeps file-static names separate',()=>{
  const index=project([
    'static int limit; int saved, unrelated;',
    'void load(void){ unrelated++; limit =',
    '  saved * 10; unrelated = 0; }',
    'int check(void){ return limit; }',
    'void adjust(void){ limit++; }'
  ].join('\n'),'static int limit; void wrong(void){ limit=0; }');
  const {items}=trace(index,'limit');
  assert.ok(items.every(t=>t.location.uri.endsWith('0.c')));
  assert.deepEqual(items.filter(t=>t.kind==='write').map(t=>t.location.line),[1,4]);
  assert.deepEqual(items.filter(t=>t.kind==='input').map(t=>[t.name,t.location.line]),[['saved',2]]);
  assert.equal(items.find(t=>t.kind==='read')?.name,'check');
  assert.equal(runNavigation(index,{kind:'investigate',id:'old'}),undefined);
});
test('function arguments, a callback invocation and a direct call stay distinct',()=>{
  const index=project([
    'typedef void (*Cb)(void); static Cb run;',
    'void attach(Cb cb) { run=cb; }',
    'void send(void){}',
    'static void done(void){ send(); }',
    'void init(void){ attach(done); }',
    'void tick(void){ if (run) run(); }'
  ].join('\n'));
  const {items}=trace(index,'done');
  assert.ok(items.some(t=>t.kind==='argument' && t.location.line===4));
  assert.ok(items.some(t=>t.kind==='indirect' && t.location.line===5 && t.candidate));
  assert.ok(items.some(t=>t.kind==='call' && t.name==='send'));
  assert.ok(!items.some(t=>t.kind==='caller' && t.name==='init'));
});
test('a function shows the data it actually reads including struct fields',()=>{
  const index=project('struct Setup { int max; }; struct Setup cfg;\nvoid init(int value){ cfg.max=value; }\nint check(void){return cfg.max;}');
  const member=trace(index,'check').items.find(t=>t.name==='max' && t.kind==='read');
  assert.ok(member?.next);
  const origin=runNavigation(index,{kind:'investigate',id:member.next})!;
  assert.equal(origin.items.find(t=>t.kind==='write')?.location.line,1);
});

test('a handler table is a reference, never a direct call or evidence of execution',()=>{
  const index=project('void done(void){}\nvoid (*handlers[])(void)={done};');
  const {items}=trace(index,'done');
  assert.ok(items.some(t=>t.kind==='reference' && t.location.line===1));
  assert.ok(!items.some(t=>t.kind==='caller'));
});
test('an indexed write excludes the index and a subsequent comma expression from its inputs',()=>{
  const index=project('int dest[8], src, i, extra;\nvoid copy(void){ dest[i] = src, extra++; }');
  assert.deepEqual(trace(index,'dest').items.filter(t=>t.kind==='input').map(t=>t.name),['src']);
});
