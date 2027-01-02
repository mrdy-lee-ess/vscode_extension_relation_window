import {test,before} from 'node:test';
import assert from 'node:assert/strict';
import {createAnalyzer} from '../src/analyzer';
import {buildInvestigationContext} from '../src/investigation-context';
import {RelationIndex} from '../src/relations';
import {SearchStore} from '../src/search-store';

let analyzer: Awaited<ReturnType<typeof createAnalyzer>>;
before(async () => {
  analyzer=await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm','node_modules/tree-sitter-c/tree-sitter-c.wasm');
});
const base='file:///app/src/';
const input=base+'input.c', action=base+'action.c', header=base+'bus.h';
const sources=[
  [input,'#include "bus.h"\nint pending;\nextern int take(void);\nvoid accept_frame(void) {\n pending = take();\n}'],
  [action,'#include "bus.h"\nvoid arm_motor(void);\nvoid dispatch(unsigned command) {\n if (command == REQUEST_ARM) arm_motor();\n}'],
  [header,'enum Request { REQUEST_ARM=2, REQUEST_STOP };\n#define ARM_MASK 2\nextern void dispatch(unsigned command);\n#if 0\nvoid masked_arm(void);\n#endif'],
  ['file:///app/outside/extra.h','int unrelated_arm_secret;']
];
function prepare(index:RelationIndex,files=sources) {
  for(const file of analyzer.derive(files.map(([uri,source])=>analyzer.analyze(uri,source)))) index.update(file);
}
for(const paged of [false,true]){
  test('overview groups real active operations, shared includes and declarations '+(paged?'on pages':'in memory'),()=>{
    const store=paged?SearchStore.temporary('portable'):undefined;
    const index=store?new RelationIndex('paged',store):new RelationIndex();
    try{
      prepare(index);
      const leads=['accept_frame','dispatch'].map(name=>index.symbolsNamed(name).find(s=>s.definition)!).
        map(s=>({relationId:s.id,location:s.location}));
      const context=buildInvestigationContext(index,{question:'./src/ 에서 arm command',roots:['file:///app'],leads,candidates:[action,'file:///app/outside/extra.h']});
      const files=new Map(context.files.map(f=>[f.uri,f]));
      assert.deepEqual([...files.keys()].sort(),[input,action,header].sort());
      for(const key of [input,action]) assert.deepEqual(files.get(key)?.includes,[{key:header,uncertain:false}]);
      assert.ok(files.get(input)?.operations.some(o=>o.kind==='call'&&o.name==='take'&&o.line===4));
      assert.ok(files.get(input)?.operations.some(o=>o.kind==='write'&&o.name==='pending'));
      assert.ok(files.get(action)?.operations.some(o=>o.kind==='call'&&o.name==='arm_motor'));
      const names=files.get(header)!.symbols.map(s=>s.name);
      assert.ok(names.includes('REQUEST_ARM')&&names.includes('ARM_MASK')&&names.includes('dispatch'),JSON.stringify(names));
      assert.ok(!names.includes('masked_arm'));
      assert.equal(context.files[0].key,input);
      assert.ok(!JSON.stringify(context).includes('= take()'));
    }finally{index.dispose();store?.cleanup();}
  });
}
test('conditional or ambiguous header choices stay uncertain, and invalid folder is closed',()=>{
  const index=new RelationIndex();
  prepare(index,[[input,'#include <mode.h>\nint ready;'],[base+'x/mode.h','int v;'],[base+'y/mode.h','int w;']]);
  const req={question:'mode',leads:[],candidates:[input]};
  const result=buildInvestigationContext(index,req);
  assert.equal(result.files[0].includes.length,2);
  assert.ok(result.files[0].includes.every(i=>i.uncertain));
  assert.equal(buildInvestigationContext(index,{...req,question:'../src/ 에서 mode'}).files.length,0);
  index.dispose();
});
test('a weak keyword match still offers a bounded directory without reading every source',()=>{
  const index=new RelationIndex();
  const sample=analyzer.analyze(base+'sample.c','int ready;');
  let reads=0;
  for(let i=0;i<600;i++){
    const uri=base+'port_'+i+'.c';
    const file={...sample,uri,symbols:[]};
    index.update(file);
    Object.defineProperty(file,'text',{get(){reads++;return 'int ready;'}});
  }
  const last=analyzer.analyze(base+'tension.c','void unwind(void) {}');
  index.update(last);
  const result=buildInvestigationContext(index,{question:'장력이 풀리는 위치',leads:[],candidates:[]});
  assert.ok(result.files.some(f=>f.uri===last.uri));
  assert.ok(result.files.length<=64);
  assert.ok(reads<=12, String(reads));
  assert.ok(result.limited);
  index.dispose();
});
test('only the requested build context contributes its active include targets',()=>{
  const index=new RelationIndex();
  const names=['debug','production'];
  for(const key of names){
    const f=analyzer.analyze(input,'#include "bus.h"\nint enabled;');
    const h=analyzer.analyze(header,'int value;');
    for(const [file,id] of [[f,key],[h,key+'-h']] as const){
      file.context={key:id,unitId:key,profileId:'build',prepared:{key:id,uri:file.uri,text:'',maskedText:'',entryEnvironmentFingerprint:'',inactive:[],timeline:[],
        resolvedIncludes:file===f?[{start:0,uri:header,key:key+'-h'}]:[]}};
      index.update(file);
    }
  }
  const context=buildInvestigationContext(index,{question:'enabled',leads:[],candidates:['production']});
  assert.deepEqual(context.files[0].includes,[{key:'production-h',uncertain:false}]);
  assert.ok(context.files[0].build);
  assert.ok(!context.files.some(f=>f.key.startsWith('debug')));
  index.dispose();
});

test('an assignment is not a callback registration and literal pointer calls remain indirect',()=>{
  const index=new RelationIndex();
  prepare(index,[[input,[
    'int source, destination;',
    'void assign(void){ destination=source; }',
    'static void activate(void){}',
    'static void (*handler)(void);',
    'void register_cb(void){ handler=activate; }',
    'void dispatch(void){ handler(); }'
  ].join('\n')]]);
  const context=(name:string)=>{
    const symbol=index.symbolsNamed(name)[0];
    const row=buildInvestigationContext(index,{question:name,candidates:[input],leads:[
      {location:symbol.location,relationId:symbol.id}
    ]}).files[0];
    return row.operations.filter(op=>op.owner===symbol.id).map(op=>op.kind+' '+op.name);
  };
  assert.ok(context('assign').includes('read source'));
  assert.ok(context('register_cb').includes('registration activate'));
  assert.ok(context('dispatch').includes('indirect handler'));
  index.dispose();
});
test('a resolved build header may still depend on an unknown preprocessor test',()=>{
  const index=new RelationIndex();
  const f=analyzer.analyze(input,'#if UNDETERMINED\n#include "bus.h"\n#endif\nint live;');
  const site=f.includeSites![0];
  assert.equal(site.conditional,true);
  f.context={key:'cfg',unitId:'unit',profileId:'build',prepared:{key:'cfg',uri:f.uri,text:'',maskedText:'',entryEnvironmentFingerprint:'',inactive:[],timeline:[],
    resolvedIncludes:[{start:site.start,uri:header,key:header}]}};
  index.update(f); index.update(analyzer.analyze(header,'int id;'));
  const row=buildInvestigationContext(index,{question:'live',candidates:['cfg'],leads:[]}).files[0];
  assert.deepEqual(row.includes,[{key:header,uncertain:true}]);
  index.dispose();
});
test('bounded overview does not materialize full symbol and reference tables',()=>{
  const store=SearchStore.temporary('portable'),index=new RelationIndex('paged',store);
  try {
    const source='int count;\nvoid increment(void){\n'+'count++;\n'.repeat(6500)+'}\n'+
      Array.from({length:2200},(_,i)=>'int counter'+i+';').join('\n');
    index.update(analyzer.analyze(input,source));
    const f=index.files.get(input)!;
    for (const k of ['symbols','references']) {
      assert.ok(Object.getOwnPropertyDescriptor(f,k)?.get);
      Object.defineProperty(f,k,{get(){throw new Error('unbounded read '+k);}});
    }
    const context=buildInvestigationContext(index,{question:'increment',candidates:[input],leads:[]});
    assert.ok(context.limited);
    assert.ok(context.files[0].operations.some(op=>op.name==='count'));
  } finally { index.dispose(); store.cleanup(); }
});
test('shared workspace headers stay ahead of common system includes',()=>{
  const index=new RelationIndex();
  const system=['stdio','stddef','stdlib','stdint','limits','stdbool'];
  const directives=system.map(s=>'#include <'+s+'.h>').join('\n')+'\n#include "bus.h"\n';
  prepare(index,[[input,directives+'int left;'],[action,directives+'int right;'],[header,'int shared;'],
    ...system.map(s=>[base+s+'.h','int system_'+s+';'])]);
  const {files}=buildInvestigationContext(index,{question:'route',candidates:[input,action],leads:[]});
  assert.equal(files[2].uri,header);
  assert.ok(files[0].includes.some(i=>i.key===header));
  index.dispose();
});
test('a weak nonempty lead does not hide alternative modules',()=>{
  const index=new RelationIndex();
  prepare(index,[[input,'void begin(void){}'],[action,'void ignite(void){}']]);
  const sym=index.symbolsNamed('begin')[0];
  const result=buildInvestigationContext(index,{question:'점화 시작하는 위치',candidates:[input],
    leads:[{location:sym.location,relationId:sym.id}]});
  assert.ok(result.files.some(f=>f.uri===action));
  index.dispose();
});
test('indirect calls preserve the literal slot for member and dereference syntax',()=>{
  const index=new RelationIndex();
  prepare(index,[[input,[
    'static void activate(void){}',
    'struct Ops{ void (*step)(void); };',
    'static struct Ops ops={activate};',
    'static struct Ops *ptr=&ops;',
    'static void (*handler)(void)=activate;',
    'void dispatch(void){',
    ' ptr->step();',
    ' ops.step();',
    ' (*handler)();',
    '}'
  ].join('\n')]]);
  const row=buildInvestigationContext(index,{question:'dispatch',leads:[],candidates:[input]}).files[0];
  assert.deepEqual(row.operations.map(o=>[o.kind,o.name,o.line]),[
    ['indirect','step',6],['indirect','step',7],['indirect','handler',8]
  ]);
  index.dispose();
});
test('excluded files do not occupy the fallback directory budget',()=>{
  const index=new RelationIndex();
  const excludedUris=Array.from({length:60},(_,n)=>base+'lib'+n+'_driver.c');
  prepare(index,[...excludedUris.map(uri=>[uri,'int local;']),[action,'int tension;']]);
  const result=buildInvestigationContext(index,{question:'장력이 풀리는 위치',candidates:[],leads:[],excludedUris});
  assert.deepEqual(result.files.map(f=>f.uri),[action]);
  index.dispose();
});
test('fallback modules with inline code expose a usable entry point, but never load a paged body',()=>{
  const index=new RelationIndex();
  prepare(index,[[input,'void sample(void){} void tension(void){}'],[action,'void spin(void){}']]);
  Object.defineProperty(index.files.get(action)!,'text',{get(){throw new Error('paged source read');}});
  const {files}=buildInvestigationContext(index,{question:'장력이 풀리는 위치',candidates:[],leads:[]});
  const entry=files.find(f=>f.uri===input)?.symbols.find(s=>s.name==='tension');
  assert.ok(entry?.id);
  assert.equal(index.symbol(entry.id)?.name,'tension');
  assert.equal(files.find(f=>f.uri===action)?.symbols.length,0);
  index.dispose();
});
