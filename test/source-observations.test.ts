import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createAnalyzer } from '../src/analyzer';
import { RelationIndex } from '../src/relations';
import { investigate } from '../src/code-investigation';
import { observationParser, observations } from '../src/source-observations';

let analyzer:Awaited<ReturnType<typeof createAnalyzer>>, parser:Awaited<ReturnType<typeof observationParser>>;
before(async()=>{
  const runtime=path.resolve('node_modules/web-tree-sitter/web-tree-sitter.wasm');
  const grammar=path.resolve('node_modules/tree-sitter-c/tree-sitter-c.wasm');
  analyzer=await createAnalyzer(runtime,grammar);
  parser=await observationParser(runtime,grammar);
});
after(()=>parser?.delete());
function check(source:string, name:string){
  const file=analyzer.analyze('file:///test.c',source), index=new RelationIndex();
  for (const f of analyzer.derive([file])) index.update(f);
  const symbol=index.symbolsNamed(name).find(s=>s.definition)!;
  return observations(parser,index,investigate(index,symbol.id)!);
}

test('a hypothesis gets a conditional source candidate and two distinct observable outcomes',()=>{
  const r=check(['int state, limit, input;','void f(void){','  if (input >','      limit) {','    state=1;',
    '  } else {','    state=2;','  }','}'].join('\n'),'state');
  const branch=r.points.find(t=>t.kind==='branch')!;
  assert.deepEqual(branch.watches,['input','limit']);
  assert.equal(branch.location.line,2);
  assert.equal(branch.condition,'input > limit');
  assert.deepEqual(branch.outcomes.map(t=>t.location.line),[4,6]);
  assert.equal(r.points.filter(t=>t.kind==='write').length,2);
  assert.ok(r.points.filter(t=>t.kind==='write').every(t=>!t.after),'never step across an arm boundary');
});
test('a field assignment has a stable start, expressions and a following statement inside the same block',()=>{
  const r=check(['struct C { int value; };','void f(struct C* dst, struct C* src){',
    '  dst->value =','    src->value * 10;', '  /* 설명 */','  verify(dst);','}'].join('\n'),'value');
  const write=r.points.find(t=>t.kind==='write')!;
  assert.equal(write.location.line,2);
  assert.equal(write.after?.location.line,5);
  assert.deepEqual(write.watches,['dst->value','src->value']);
});
test('a switch lists case bodies, never labels or comments, and calls never become debugger conditions',()=>{
  const r=check(['int flag, mode; int busy(void); void f(void){','  switch(mode){',
    '  case 1:','    flag = 2;','    break;','  default:','    flag=0;','  }',
    '  if (busy() && flag++) {','    flag=1;','  }','}'].join('\n'),'flag');
  const choices=r.points.find(t=>t.kind==='switch')!;
  assert.deepEqual(choices.outcomes.map(t=>t.location.line),[3,6]);
  assert.deepEqual(choices.watches,['mode']);
  const condition=r.points.find(t=>t.kind==='branch')!;
  assert.equal(condition.condition,undefined);
  assert.ok(!condition.watches.includes('busy'));
});
test('a declaration alone and multiple statements on the same line give no fabricated stopping point',()=>{
  assert.equal(check('static int flag;','flag').points.length,0);
  const r=check('int flag; void f(void){ flag=1; flag=0; }','flag');
  assert.equal(r.points.length,0);
});

test('a selected value path can distinguish its actual read from an unrelated status print',()=>{
  const r=check(['int limit, level;','void log(void) {','  print(limit);','}',
    'int check(void) {','  if (level >=','      limit) {','    return 0;','  }','  return 1;','}'].join('\n'),'limit');
  const branch=r.points.find(t=>t.kind==='branch')!;
  assert.deepEqual(branch.sites.map(t=>t.line),[6]);
  assert.ok(!r.points.find(t=>t.kind==='use')?.sites.some(t=>t.line===6));
});
