import { test, type TestContext } from 'node:test';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync, utimesSync, statSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { observeBuild, readBuildHeaders, readHeaderUnit, type BuildRequest } from '../src/build-input-history';
import { observedProfile } from '../src/observed-compiler';
import { SearchStore } from '../src/search-store';

function project(t: TestContext) {
  const temp = mkdtempSync(path.join(os.tmpdir(),'input-history-'));
  const root = path.join(temp,'src'), cache = path.join(temp,'cache.json');
  t.after(() => rmSync(temp,{recursive:true,force:true}));
  let time = 100000;
  function put(name:string, data:string|Buffer = name) {
    const f = path.join(root,name);
    mkdirSync(path.dirname(f), { recursive:true });
    writeFileSync(f,data);
    utimesSync(f,time,time);
    return f;
  }
  function observe(command = 'A', event:BuildRequest['event']='success', commands:string[]=[], variant?:string) {
    const r = observeBuild({root,cache,command,event,commands,variant,since:time*1000-500,until:time*1000+500});
    time += 5;
    return r;
  }
  function compile(dir:string, base:string, include:string) {
    put(dir+'/build/obj/'+base+'.o');
    put(dir+'/.dep/'+base+'.d','build/obj/'+base+'.o: '+base+'.c '+include);
    put(dir+'/'+base+'.c');
    if (include) put(dir+'/'+include);
  }
  function link(dir:string, objects = ['main','aux']) {
    put(dir+'/build/app.elf',String(time));
    put(dir+'/build/app.map',objects.map(s=>'LOAD ./build/obj/'+s+'.o').join('\n')+'\nOUTPUT(build/app.elf elf32-littlearm)\n');
  }
  function initial() {compile('one','main','a.h'); compile('one','aux','b.h'); link('one'); return observe();}
  return {root,put,observe,compile,link,initial,cache};
}

test('a selected MAP can seed source navigation without claiming a successful build or reading a blocked header', t=>{
  const {root,put,compile,link,cache}=project(t);
  compile('one','main','common.h');compile('one','aux','allowed.h');link('one');
  put('Tools/Polyspace/noise.h');
  const options={root,cache,since:110000000,until:110000010,event:'restore' as const,selectedMap:path.join(root,'one/build/app.map')};
  assert.equal(observeBuild({...options,selectedMap:undefined}).navigationOnly,undefined);
  const all=observeBuild(options);
  assert.equal(all.navigationOnly,'selected-map');
  assert.equal(all.files.length,4);
  const limited=observeBuild({...options,exclude:['**/common.h']});
  assert.equal(limited.decision,'candidate');
  assert.equal(limited.navigationOnly,'selected-map');
  assert.deepEqual(limited.files,['one/allowed.h','one/aux.c','one/main.c']);
  assert.deepEqual(limited.blockedExamples,['one/common.h']);
  assert.equal(limited.compilation,undefined);
  assert.equal(limited.saved,undefined);
  assert.equal(existsSync(cache),false);
  for (const exclude of [['**/main.c'],['**/*.map'],['./one/build']])
    assert.equal(observeBuild({...options,exclude}).navigationOnly,undefined);
  assert.equal(observeBuild({...options,selectedMap:path.join(root,'two/build/app.map')}).navigationOnly,undefined);
  const object=path.join(root,'one/build/obj/main.o');
  utimesSync(object,100100,100100);
  assert.equal(observeBuild(options).navigationOnly,undefined,'newer object cannot prove MAP inputs');
  utimesSync(object,100000,100000);
  rmSync(path.join(root,'one/.dep/main.d'));
  assert.equal(observeBuild(options).navigationOnly,undefined,'all C objects need dependency records');
});

test('a selected MAP cannot borrow an output with the same name or choose among declarations', t=>{
  const {root,compile,link,put}=project(t);
  compile('one','main','a.h');link('one',['main']);
  for(const output of ['/outside/app.elf','different/app.elf','build/app.elf elf32)\nOUTPUT(build/other.elf']) {
    const selectedMap=put('one/build/app.map','LOAD ./build/obj/main.o\nOUTPUT('+output+' elf32)\n');
    assert.equal(observeBuild({root,selectedMap,event:'restore',since:0,until:110000000}).navigationOnly,undefined,output);
  }
});

test('an additional blocked C dependency is never a filtered header even after the example limit',t=>{
  const {root,put,compile,link}=project(t);
  compile('one','main','a.h');link('one',['main']);
  const blocked=Array.from({length:9},(_,n)=>'blocked/'+n+'.h').concat('blocked/hidden.c');
  for(const name of blocked) put('one/'+name);
  put('one/.dep/main.d','build/obj/main.o: main.c a.h '+blocked.join(' '));
  for (const event of ['restore','success'] as const) {
    const r=observeBuild({root,event,since:0,until:110000000,exclude:['**/blocked/**'],selectedMap:path.join(root,'one/build/app.map')});
    assert.equal(r.blocked,10);
    assert.equal(r.navigationOnly,undefined);
  }
});

test('a last successful file list remains available when the binary disappears, only while all inputs are local',t=>{
  const {root,initial,observe}=project(t);
  initial();
  rmSync(path.join(root,'one/build/app.elf'));
  assert.equal(observe('','restore').navigationOnly,'previous');
  rmSync(path.join(root,'one/main.c'));
  assert.equal(observe('','restore').navigationOnly,undefined);
});

test('a filtered header can limit first-build navigation but a partial inventory cannot overwrite successful history', t=>{
  const {root,compile,link,cache,observe}=project(t);
  compile('one','main','hidden.h');link('one',['main']);
  const request={root,cache,since:99999000,until:100001000,event:'success' as const,command:'debug',exclude:['**/hidden.h']};
  const limited=observeBuild(request);
  assert.equal(limited.navigationOnly,'filtered-headers');
  assert.equal(limited.invocation,'debug');
  assert.deepEqual(limited.files,['one/main.c']);
  assert.equal(existsSync(cache),false);
  assert.equal(observeBuild({...request,exclude:['**/main.c']}).navigationOnly,undefined);
  compile('one','main','valid.h');link('one',['main']);observe('debug');
  const before=readFileSync(cache,'utf8');
  compile('one','main','hidden.h');link('one',['main']);
  const previous=observeBuild({...request,since:100004000,until:100006000});
  assert.equal(previous.decision,'retained');
  assert.equal(previous.navigationOnly,undefined);
  assert.equal(previous.pendingHeaderEvidence,true);
  assert.deepEqual(previous.files,['one/main.c','one/valid.h']);
  assert.deepEqual(previous.blockedExamples,['one/hidden.h']);
  const other=observeBuild({...request,since:100004000,until:100006000,command:'release'});
  assert.equal(other.pendingHeaderEvidence,undefined,'a different command does not borrow the retained target');
  rmSync(path.join(root,'one/hidden.h'));
  const missing=observeBuild({...request,since:100004000,until:100006000});
  assert.equal(missing.pendingHeaderEvidence,undefined);
  assert.equal(readFileSync(cache,'utf8'),before);
});

test('an observed profile is stable under enumeration and dependency bookkeeping changes but preserves include order',async()=>{
  const profile=(options:string[], reverse=false)=>{
    const rows=['main','aux'].map(file=>({source:file+'.c',object:file+'.o',stamp:'s',cwd:'',
      argv:['gcc','-c',file+'.c',...options,'-o',file+'.o']}));
    const hashes=rows.map(r=>[r.source,'hash'] as [string,string]);
    return observedProfile('file:///p','app',reverse?rows.reverse():rows,reverse?hashes.reverse():hashes);
  };
  const initial=await profile(['-Ione','-Itwo','-MMD']);
  const clean=await profile(['-Ione','-Itwo','-MD','-MF','unit.d'],true);
  assert.ok(initial && clean);
  assert.equal(initial.fingerprint,clean.fingerprint);
  assert.deepEqual(initial.units.map(u=>u.id),clean.units.map(u=>u.id));
  assert.ok(clean.units.every(u=>u.argv.includes('unit.d')));
  assert.notEqual(clean.fingerprint,(await profile(['-Itwo','-Ione','-MMD']))?.fingerprint);
});

test('a clean variant inherits a command only with identical per-object flags and loses the association on a conflict', t=>{
  const {compile,link,observe}=project(t);
  function build(command:string,debug:string,suffix:string,variant?:string) {
    compile('one','main','a.h');compile('one','aux','b.h');link('one');
    return observe(command,'success',[
      'gcc -DDEBUG=1 -c main.c -o build/obj/main.o',
      'gcc -DDEBUG='+debug+' -Iinc '+suffix+' -c aux.c -o build/obj/aux.o'
    ],variant);
  }
  assert.equal(build('debug','1','-MMD').commandAudit?.matched,2);
  const clean=build('clean-debug','1','-MD -MF aux.d','debug');
  assert.deepEqual(clean.equivalentInvocations,['debug']);
  assert.deepEqual(observe('','restore').equivalentInvocations,['debug']);
  assert.equal(observe('debug').decision,'reused');
  const different=build('other-clean-debug','0','-MMD','debug');
  assert.equal(different.equivalentInvocations,undefined);
  assert.equal(observe('debug').decision,'retained');
  assert.equal(build('release','0','-MMD').equivalentInvocations,undefined);
});

test('migrating a build cache preserves command aliases and per-object headers until the object changes', t=>{
  const {root,put,compile,link,observe,cache:legacyCache}=project(t);
  for (const command of ['debug','clean-debug']) {
    compile('one','main','a.h'); link('one',['main']);
    observe(command,'success',['gcc -DDEBUG=1 -c main.c -o build/obj/main.o'],'debug');
  }
  const cache=path.join(path.dirname(legacyCache),'normalized.json');
  const request={root,cache,since:100009000,until:100011000,event:'restore' as const};
  const restored=observeBuild({...request,legacyCache});
  assert.equal(restored.decision,'restored');
  assert.equal(restored.headerIndex?.cache,cache);
  assert.deepEqual(restored.equivalentInvocations,['debug']);
  const reused=observeBuild({...request,event:'success',command:'debug'});
  assert.equal(reused.decision,'reused');
  assert.equal(reused.invocation,'clean-debug');
  assert.deepEqual(readHeaderUnit(root,reused.headerIndex!,'one/main.c','one/build/obj/main.o','one/a.h')?.headers,['one/a.h']);
  put('one/build/obj/main.o','replacement');
  const changed=observeBuild(request);
  assert.equal(changed.headerIndex,undefined);
  assert.equal(changed.equivalentInvocations,undefined);
});

test('moving a command to a different output revokes old aliases across reuse and reload',t=>{
  const {compile,link,observe}=project(t);
  function build(dir:string,command:string,value:string) {
    compile(dir,'main','a.h');link(dir,['main']);
    return observe(command,'success',['gcc -D'+value+' -c main.c -o build/obj/main.o'],'debug');
  }
  build('one','debug','OLD');
  assert.deepEqual(build('one','clean-debug','OLD').equivalentInvocations,['debug']);
  build('two','debug','NEW');
  assert.equal(observe('clean-debug').equivalentInvocations,undefined);
  assert.equal(observe('','restore').equivalentInvocations,undefined);
  assert.equal(build('one','second-clean','OLD').equivalentInvocations?.includes('debug'),false);
  assert.equal(observe('debug').target,'two/build/app.elf');
});

test('an unobserved object does not prove two commands equivalent', t=>{
  const {compile,link,observe}=project(t);
  for(const command of ['debug','clean-debug']) {
    compile('one','main','a.h');compile('one','aux','b.h');link('one');
    const r=observe(command,'success',['gcc -DDEBUG=1 -c main.c -o build/obj/main.o'],'debug');
    assert.equal(r.commandAudit?.matched,1);
    assert.equal(r.equivalentInvocations,undefined);
  }
});

test('restoring an output preserves the invocation that actually generated it', t => {
  const {compile,link,observe}=project(t);
  compile('one','main','a.h'); link('one',['main']);
  assert.equal(observe('debug-id').invocation,'debug-id');
  assert.equal(observe('','restore').invocation,'debug-id');
  compile('one','main','b.h'); link('one',['main']);
  assert.equal(observe('release-id').invocation,'release-id');
  const wrong=observe('debug-id');
  assert.notEqual(wrong.invocation,'debug-id');
  assert.equal(wrong.decision,'retained');
});

test('search stores the observed header set per object across incremental builds, targets and restart', {skip:!SearchStore.supported}, t => {
  const {initial,compile,link,observe,cache}=project(t);
  const store=SearchStore.temporary();
  t.after(()=>store.cleanup());
  const index=(r:ReturnType<typeof observe>)=>{
    assert.ok(r.headerIndex);
    assert.ok(!('headerIds' in r));
    store.indexBuildHeaders(r.headerIndex,readBuildHeaders);
    return (base:string)=>store.buildHeaders(r.headerIndex!.key,'one/'+base+'.c','one/build/obj/'+base+'.o');
  };
  const first=initial(), prior=index(first);
  assert.deepEqual(prior('main'),['one/a.h']);
  assert.deepEqual(prior('aux'),['one/b.h']);
  const independent=(...names:string[])=>store.independentBuildUnits(first.headerIndex!.key,new Set(names));
  assert.deepEqual(independent('one/a.h'),[{source:'one/aux.c',object:'one/build/obj/aux.o'}]);
  assert.deepEqual(independent('one/main.c','one/b.h'),[]);
  assert.deepEqual(independent('one/new.h'),[]);
  assert.deepEqual(store.independentBuildUnits(first.headerIndex!.key,new Set(['ONE/A.H']),s=>s.toUpperCase()),independent('one/a.h'));

  assert.ok(!JSON.stringify(first.headerIndex).includes('one/a.h'));
  compile('one','main','c.h'); link('one');
  const changed=observe(), current=index(changed);
  assert.equal(prior('main'),undefined);
  assert.equal(readBuildHeaders(first.headerIndex!),undefined);
  assert.deepEqual(current('main'),['one/c.h']);
  assert.deepEqual(current('aux'),['one/b.h']);
  assert.deepEqual(independent('one/a.h'),[], 'an older snapshot must not authorize reuse');
  assert.equal(observe().headerIndex?.key,changed.headerIndex?.key);
  compile('two','main','a.h'); link('two',['main']);
  index(observe('B'));
  assert.equal(current('main'),undefined);
  assert.deepEqual(index(observe('A'))('main'),['one/c.h']);
  store.indexBuildHeaders(undefined,readBuildHeaders);
  assert.equal(current('main'),undefined);
  assert.deepEqual(index(observe('','restore'))('aux'),['one/b.h']);
  link('one',['main']);
  assert.equal(index(observe())('aux'),undefined);
  writeFileSync(cache,'{}');
  assert.equal(readBuildHeaders(changed.headerIndex!),undefined);
});

test('two outputs of one C keep distinct dependencies, repeated paths collapse and empty sets stay known', {skip:!SearchStore.supported}, t=>{
  const {put,compile,link,observe}=project(t);
  compile('one','main','a.h');
  put('one/.dep/main.d','build/obj/main.o: main.c a.h a.h');
  put('one/build/obj/alt.o');
  put('one/.dep/alt.d','build/obj/alt.o: main.c');
  link('one',['main','alt']);
  const data=observe(), store=SearchStore.temporary();
  t.after(()=>store.cleanup());
  assert.ok(data.headerIndex);
  store.indexBuildHeaders(data.headerIndex,readBuildHeaders);
  const headers=(base:string)=>store.buildHeaders(data.headerIndex!.key,'one/main.c','one/build/obj/'+base+'.o');
  assert.deepEqual(headers('main'),['one/a.h']);
  assert.deepEqual(headers('alt'),[]);
  assert.equal(headers('unlinked'),undefined);
});

test('a no-op build upgrades a prior snapshot only from matching original dependency files', t=>{
  for (const changed of [false,true]) {
    const {initial,put,observe,cache}=project(t);
    const original=initial().headerIndex!;
    const old=JSON.parse(readFileSync(cache,'utf8'));
    delete old.history.records[0].headerIds;
    old.digest=createHash('sha256').update(JSON.stringify(old.history)).digest('hex');
    writeFileSync(cache,JSON.stringify(old));
    if (changed) put('one/.dep/main.d','build/obj/main.o: main.c b.h');
    observe('','restore');
    const result=observe();
    assert.equal(result.decision,'reused');
    if (changed) assert.equal(result.headerIndex,undefined);
    else {
      assert.equal(result.headerIndex?.key,original.key);
      assert.deepEqual(readBuildHeaders(observe('','restore').headerIndex!),readBuildHeaders(original));
    }
  }
});

test('replacing one object cannot publish its old header evidence after restart', t=>{
  const {initial,put,observe}=project(t);
  const prior=initial().headerIndex!;
  put('one/build/obj/main.o','different');
  const ref=observe('','restore').headerIndex!;
  assert.notEqual(ref.key,prior.key);
  assert.deepEqual(readBuildHeaders(ref)?.units.map(u=>u.source),['one/aux.c']);
});

test('a rewritten depfile cannot move a header to an object which was not rebuilt', t=>{
  const {initial,put,observe,compile,link}=project(t);
  initial();
  put('one/.dep/aux.d','build/obj/aux.o: aux.c a.h');
  compile('one','main','b.h'); link('one');
  for (const r of [observe(),observe('','restore')]) {
    const data=readBuildHeaders(r.headerIndex!)!;
    assert.deepEqual(data.units.map(u=>[u.source,u.headers.map(id=>data.files[id])]),[['one/main.c',['one/b.h']]]);
  }
  compile('one','aux','a.h'); link('one');
  assert.equal(readBuildHeaders(observe().headerIndex!)?.units.length,2);
});

test('partial recompile replaces header edges, reuses siblings, drops unlinked objects and restores after reload', t => {
  const {initial,compile,link,observe} = project(t);
  assert.deepEqual(initial().files,['one/a.h','one/aux.c','one/b.h','one/main.c']);
  compile('one','main','new.h'); link('one');
  const expected = ['one/aux.c','one/b.h','one/main.c','one/new.h'];
  assert.deepEqual(observe().files,expected);
  assert.deepEqual(observe().files,expected);
  assert.deepEqual(observe('','restore').files,expected);
  link('one',['main']);
  assert.deepEqual(observe().files,['one/main.c','one/new.h']);
});

test('A → B → A without rebuilding selects exact target even with equal names and duplicate .d targets', t => {
  const {initial,compile,link,observe} = project(t);
  const a=initial();
  compile('two','main','x.h'); link('two',['main']);
  const b=observe('B');
  assert.deepEqual(b.files,['two/main.c','two/x.h']);
  assert.equal(observe('','restore').target,'two/build/app.elf');
  assert.deepEqual(observe('A').files,a.files);
  assert.equal(observe('B').target,b.target);
  assert.equal(observe('unknown').decision,'retained');
});

test('undetermined file activity, ambiguous outputs, changed binaries and corrupt cache cannot overwrite success', t => {
  const {initial,observe,put,compile,link,cache} = project(t);
  const a=initial(), before=readFileSync(cache,'utf8');
  compile('one','main','failed.h');
  assert.deepEqual(observe('','files').files,a.files);
  link('one'); compile('two','main','x.h'); link('two',['main']);
  assert.equal(observe('A').decision,'retained');
  put('one/build/app.elf','foreign');
  const r=observe('','restore');
  assert.equal(r.decision,'retained');
  assert.deepEqual(r.files,a.files);
  assert.equal(readFileSync(cache,'utf8'),before);
  writeFileSync(cache,'{');
  assert.deepEqual(observe('','restore').files,[]);
});

test('shared object directory with no MAP keeps common C but separates program objects, with inference labelled', t=>{
  const {put,observe}=project(t);
  for (const name of ['common','client','server']) put(name+'.c');
  for (const name of ['common','client']) {
    put('out/obj/'+name+'.o'); put('out/obj/'+name+'.d','out/obj/'+name+'.o: '+name+'.c');
  }
  put('out/client.elf');
  assert.deepEqual(observe().files,['client.c','common.c']);
  put('out/obj/server.o'); put('out/obj/server.d','out/obj/server.o: server.c'); put('out/server.elf');
  const b=observe('B');
  assert.equal(b.basis,'inferred');
  assert.equal(b.commandAudit,undefined);
  assert.deepEqual(b.files,['common.c','server.c']);
  assert.deepEqual(observe().files,['client.c','common.c']);
});

test('a first no-op does not promote stale outputs, and missing evidence cannot truncate a committed record', t=>{
  const {initial,put,observe,link}=project(t);
  put('stale.elf');
  observe('','files');
  assert.deepEqual(observe().files,[]);
  const a=initial();
  put('one/.dep/main.d','bad rule');
  link('one');
  const result=observe();
  assert.equal(result.decision,'retained');
  assert.deepEqual(result.files,a.files);
});

test('a compile-only command preserves the observed delta without committing a target', t => {
  const {compile,observe}=project(t);
  compile('one','main','a.h');
  const r=observe();
  assert.equal(r.decision,'candidate');
  assert.deepEqual(r.files,['one/a.h','one/main.c']);
  assert.deepEqual(observe('','restore').files,[]);
});

test('a local object explicitly listed but missing from disk cannot shrink a saved build', t=>{
  const {initial,observe,link,cache}=project(t);
  const a=initial();
  rmSync(path.join(path.dirname(cache),'src/one/build/obj/main.o'));
  link('one');
  const b=observe();
  assert.equal(b.decision,'retained');
  assert.deepEqual(b.files,a.files);
});

test('an unseen target cannot inherit a partial object directory without an identifiable program unit', t=>{
  const {put,observe}=project(t);
  put('out/obj/shared.o'); put('out/obj/shared.d','out/obj/shared.o: shared.c'); put('shared.c'); put('out/app.elf');
  const r=observe();
  assert.equal(r.decision,'candidate');
  assert.deepEqual(r.files,['shared.c']);
  assert.deepEqual(observe('','restore').files,[]);
});

test('a no-op after a rapid header edit retains actual inputs and reports on-disk drift even at identical mtime', t=>{
  const {initial,put,observe}=project(t);
  const a=initial();
  const file=put('one/a.h','changed include');
  utimesSync(file,100000,100000);
  const b=observe();
  assert.equal(b.decision,'reused');
  assert.deepEqual(b.files,a.files);
  assert.deepEqual(b.changedSince,['one/a.h']);
  assert.deepEqual(observe('','restore').changedSince,['one/a.h']);
  put('one/a.h');
  assert.deepEqual(observe().changedSince,[]);
});

test('only the byte-identical local member of a linked archive supplements the compiler inputs', t=>{
  const {root,compile,put,observe}=project(t);
  compile('one','main','a.h');
  put('one/lib.c'); put('one/lib.o','body');put('one/lib.d','lib.o: lib.c');
  put('one/wrong.o','unrelated');put('one/wrong.d','wrong.o: wrong.c');put('one/wrong.c');
  const member=(name:string)=> (name+'/').padEnd(16)+'0'.padEnd(32)+'4'.padEnd(10)+'`\nbody';
  put('one/lib.a','!<arch>\n'+member('lib.o')+member('wrong.o'));
  put('one/build/app.elf','exe');
  put('one/build/app.map','lib.a(lib.o)\nlib.a(wrong.o)\nLOAD build/obj/main.o\nLOAD lib.a\nOUTPUT(build/app.elf elf32)\n');
  rmSync(path.join(root,'one/lib.d'));
  const options={root,since:0,until:100000010,selectedMap:path.join(root,'one/build/app.map')};
  assert.equal(observeBuild({...options,event:'restore'}).navigationOnly,undefined);
  assert.equal(observeBuild({...options,event:'success'}).decision,'candidate');
  put('one/lib.d','lib.o: lib.c');
  const hit=observe();
  assert.deepEqual(hit.files,['one/a.h','one/main.c']);
  assert.deepEqual(hit.libraryFiles,['one/lib.c']);
  assert.deepEqual(observe('','restore').libraryFiles,hit.libraryFiles);
  assert.ok(hit.commandAudit?.missing.some(row=>row.source==='one/lib.c'));
  rmSync(put('one/lib.d'));
  put('one/build/app.elf','exe2');
  put('one/build/app.map','lib.a(lib.o)\nLOAD build/obj/main.o\nLOAD lib.a\nOUTPUT(build/app.elf elf32)\n');
  const partial=observe('A','success',['gcc -c main.c -o build/obj/main.o']);
  assert.equal(partial.decision,'retained');
  assert.equal(partial.commandAudit,undefined);
});

test('the first MAP with a missing C dependency must not claim a complete target',t=>{
  const {put,compile,observe,link}=project(t);
  compile('one','main','a.h');
  put('one/build/obj/aux.o'); put('one/aux.c'); link('one');
  assert.equal(observe().decision,'candidate');
});
test('restoring a snapshot with a missing source never activates a stale path',t=>{
  const {put,observe,initial}=project(t);
  initial();
  rmSync(put('one/main.c'));
  assert.equal(observe('','restore').decision,'retained');
});

test('observed flags follow the object through an incremental link, a no-op and a restart',t=>{
  const {put,compile,link,observe} = project(t);
  compile('one','main','a.h'); compile('one','aux','b.h'); link('one');
  const flags=(name:string,n:number)=>'arm-none-eabi-gcc -DMODE='+n+' -UUNUSED -Iinc -c '+name+'.c -o build/obj/'+name+'.o';
  const first=observe('A','success',[flags('main',1),flags('aux',2)]);
  assert.equal(first.compilation?.length,2);
  assert.equal(first.compilation?.find(x=>x.source==='one/main.c')?.cwd,'one');
  put('one/a.h','changed without compilation');
  compile('one','aux','b.h');link('one');
  const partial=observe('A','success',[flags('aux',3)]);
  assert.deepEqual(partial.changedSince,['one/a.h']);
  assert.deepEqual(partial.rebuilt,['one/aux.c']);
  for (const r of [partial,observe(),observe('A','restore')]) {
    assert.deepEqual(r.changedSince,['one/a.h']);
    for(const x of r.compilation!) assert.ok(x.argv?.includes(x.source==='one/aux.c'?'-DMODE=3':'-DMODE=1'));
  }
  compile('one','main','a.h');link('one');
  const silent=observe();
  assert.deepEqual(silent.changedSince,[]);
  assert.equal(silent.compilation?.find(x=>x.source==='one/main.c')?.argv,undefined);
  assert.ok(silent.compilation?.find(x=>x.source==='one/aux.c')?.argv?.includes('-DMODE=3'));
});

test('wrong object, invocation conflicts and unrelated console lines never become options',t=>{
  const {cache,compile,link,observe}=project(t);
  compile('one','main','a.h');compile('one','aux','b.h');link('one');
  const r=observe('A','success',['terminal noise should not be stored','gcc -DTEST -c main.c -o build/obj/aux.o',
    'gcc -DA -c aux.c -o build/obj/aux.o','gcc -DB -c aux.c -o build/obj/aux.o']);
  assert.equal(r.compilation?.filter(x=>x.argv).length,0);
  assert.equal(readFileSync(cache,'utf8').includes('terminal noise'),false);
});

test('a compile database is selected only by matching source, output and directory', t=>{
  const {put,compile,link,observe}=project(t);
  const dir=path.dirname(put('one/Makefile'));
  put('one/build/compile_commands.json',JSON.stringify(['build/obj','other'].map((out,i)=>({
    directory:dir,file:'main.c',arguments:['gcc','-DTEST='+i,'-c','main.c','-o',out+'/main.o']}))));
  compile('one','main','a.h');link('one',['main']);
  const c=observe().compilation?.[0];
  assert.equal(c?.origin,'database');
  assert.ok(c?.argv?.includes('-DTEST=0'));
  put('one/build/obj/main.o','different binary');
  const restored=observe('A','restore');
  assert.equal(restored.compilation?.[0]?.argv,undefined);
  assert.deepEqual(restored.commandAudit?.missing,[{source:'one/main.c',object:'one/build/obj/main.o',fresh:false}]);
});

test('live link with explicit relative inputs confirms a target without a map', t=>{
  const {put,compile,observe}=project(t);
  compile('one','main','a.h');compile('one','aux','b.h');
  put('one/build/main.elf');
  const r=observe('A','success',['gcc -DHELL=1 -c main.c -o build/obj/main.o','gcc build/obj/main.o -o build/main.elf']);
  assert.deepEqual(r.files,['one/a.h','one/main.c']);
  assert.equal(r.basis,'link');
});


test('incomplete explicit links including an archive or implicit object do not narrow scope', t=>{
  const {put,compile,observe}=project(t);
  compile('one','main','a.h'); compile('one','aux','b.h');
  put('one/build/libmore.a'); put('one/build/main.elf');
  const r=observe('A','success',['gcc build/obj/main.o build/libmore.a -o build/main.elf']);
  assert.equal(r.basis,'inferred');
  assert.ok(r.files.includes('one/aux.c'));
});

test('a source saved after object emission is not cleared by the new output or restart', t=>{
  const {compile,link,put,observe}=project(t);
  compile('one','main','a.h');link('one',['main']);
  utimesSync(put('one/main.c','edit while linking'),100000.3,100000.3);
  const first=observe();
  assert.deepEqual(first.changedSince,['one/main.c']);
  assert.deepEqual(observe('','restore').changedSince,['one/main.c']);
  compile('one','main','a.h');link('one',['main']);
  assert.deepEqual(observe().changedSince,[]);
});

test('a changed dependency of a reused object remains pending through unrelated links and restart',t=>{
  const {initial,compile,link,put,observe}=project(t);
  initial();
  put('one/b.h','saved edit');
  for(let i=0;i<2;i++) {
    compile('one','main','a.h'); link('one');
    assert.deepEqual(observe().changedSince,['one/b.h']);
  }
  assert.deepEqual(observe('','restore').changedSince,['one/b.h']);
});

test('a compile database cannot contradict or replace a live terminal invocation',t=>{
  const {compile,link,put,observe}=project(t);
  const dir=path.dirname(put('one/Makefile'));
  put('one/compile_commands.json',JSON.stringify([{directory:dir,file:'main.c',command:'gcc -DOLD=1 -c main.c -o build/obj/main.o'}]));
  compile('one','main','a.h');link('one',['main']);
  const r=observe('A','success',['gcc -DNEW=1 -c main.c -o build/obj/main.o']);
  assert.equal(r.compilation?.[0]?.origin,'terminal');
  assert.ok(r.compilation?.[0]?.argv?.includes('-DNEW=1'));
});

test('a suffix alone cannot bind another absolute checkout to a local unit or store sensitive flags',t=>{
  const {compile,link,observe,cache}=project(t);
  compile('one','main','a.h');compile('one','aux','b.h');link('one');
  const r=observe('A','success',['gcc -DTEST -c /foreign/one/main.c -o build/obj/main.o',
    'gcc -DAPI_TOKEN=sensitive_test -c aux.c -o build/obj/aux.o']);
  assert.equal(r.compilation?.filter(x=>x.argv).length,0);
  assert.equal(readFileSync(cache,'utf8').includes('sensitive_test'),false);
});

test('silent CMake uses matching direct Ninja rules and ignores launcher commands',t=>{
  const {compile,link,put,observe}=project(t);
  put('one/build.ninja','build build/obj/main.o: C_COMPILER main.c\n  DEFINES = -DSWITCH=1\n  INCLUDES = -Iinc\n  FLAGS = -O2\n');
  const rule='rule C_COMPILER\n  command = gcc $DEFINES $INCLUDES $FLAGS -MD -MT $out -MF $DEP_FILE -o $out -c $in\n';
  put('one/CMakeFiles/rules.ninja',rule);
  compile('one','main','a.h');link('one',['main']);
  const first=observe();
  assert.equal(first.compilation?.[0]?.origin,'ninja');
  assert.ok(first.compilation?.[0]?.argv?.includes('-DSWITCH=1'));
  put('one/CMakeFiles/rules.ninja',rule.replace('gcc','wrapper gcc'));
  compile('one','main','a.h'); link('one',['main']);
  assert.equal(observe().compilation?.[0]?.argv,undefined);
});

test('shared header becomes current after the last dependent object is rebuilt separately',t=>{
  const {compile,link,put,observe}=project(t);
  compile('one','main','common.h');compile('one','aux','common.h');link('one');observe();
  put('one/common.h','v2');put('one/build/obj/main.o','main-v2');link('one');
  assert.deepEqual(observe().changedSince,['one/common.h']);
  assert.deepEqual(observe('','restore').changedSince,['one/common.h']);
  put('one/build/obj/aux.o','aux-v2');link('one');
  const complete=observe();
  assert.deepEqual(complete.changedSince,[]);
  assert.ok(complete.builtInputs?.some(([name])=>name==='one/common.h'));
  assert.deepEqual(observe('','restore').changedSince,[]);
});

test('reverting a shared header does not verify siblings compiled with different contents',t=>{
  const {compile,link,put,observe}=project(t);
  compile('one','main','common.h');compile('one','aux','common.h');link('one');observe();
  put('one/common.h','v2');put('one/build/obj/aux.o','aux-v2');link('one');
  assert.deepEqual(observe().changedSince,['one/common.h']);
  utimesSync(put('one/common.h'),100000,100000);
  assert.deepEqual(observe().changedSince,['one/common.h']);
  assert.deepEqual(observe('','restore').changedSince,['one/common.h']);
  put('one/build/obj/aux.o','aux-orig');link('one');
  assert.deepEqual(observe().changedSince,[]);
});

test('a relative command cannot give two sibling units the same options without a unique working directory',t=>{
  const {compile,put,observe}=project(t);
  for(const dir of ['left','right'])compile(dir,'main','common.h');
  put('out/app.elf');
  put('out/app.map','LOAD left/build/obj/main.o\nLOAD right/build/obj/main.o\nOUTPUT(out/app.elf elf32)\n');
  const r=observe('A','success',['gcc -DLEFT -c main.c -o build/obj/main.o']);
  assert.equal(r.compilation?.length,2);
  assert.equal(r.compilation?.filter(x=>x.argv).length,0);
});

test('libraries in linker forwarding cannot prove a complete object list',t=>{
  for(const forwarded of ['--start-group,libmore.a,--end-group', '-lmore', '--library=more']) {
    const {compile,put,observe}=project(t);
    compile('one','main','a.h');compile('one','aux','b.h');put('one/build/main.elf');
    const r=observe('A','success',['gcc build/obj/main.o -Wl,'+forwarded+' -o build/main.elf']);
    assert.equal(r.basis,'inferred',forwarded);
    assert.ok(r.files.includes('one/aux.c'));
  }
});

test('unavailable input hashes never report a successful disk comparison',t=>{
  const {compile,link,put,observe}=project(t);
  compile('one','main','a.h');link('one',['main']);
  put('one/a.h',' '.repeat(16*1024*1024+1));
  const captured=observe();
  assert.equal(captured.decision,'captured');
  assert.deepEqual(captured.builtInputs,[]);
  for(const data of [captured,observe(),observe('','restore')]) {
    assert.equal(data.changedSince,undefined);
    assert.match(data.reason,/comparison unavailable/);
  }
});

test('matching Ninja and compilation database records agree across depfile flags, differing defines stay ambiguous',t=>{
  const {compile,link,put,observe}=project(t);
  const dir=path.dirname(put('one/Makefile'));
  put('one/build.ninja','build build/obj/main.o: C_COMPILER main.c\n  DEFINES = -DSWITCH=1\n  INCLUDES = -Iinc\n  FLAGS = -O2\n');
  put('one/CMakeFiles/rules.ninja','rule C_COMPILER\n  command = gcc $DEFINES $INCLUDES $FLAGS -MD -MT $out -MF $DEP_FILE -o $out -c $in\n');
  for(const n of [1,2]) {
    put('one/compile_commands.json',JSON.stringify([{directory:dir,file:'main.c',
      arguments:['gcc','-DSWITCH='+n,'-Iinc','-O2','-MD','-MT','build/obj/main.o','-MF','main.d','-o','build/obj/main.o','-c','./main.c']}]));
    compile('one','main','a.h');link('one',['main']);
    const u=observe().compilation?.[0];
    assert.equal(!!u?.argv,n===1);
  }
});

test('an old compilation database cannot silently reapply superseded flags on a quiet rebuild',t=>{
  const {compile,link,put,observe}=project(t);
  const dir=path.dirname(put('one/Makefile'));
  const db=()=>put('one/compile_commands.json',JSON.stringify([{directory:dir,file:'main.c',command:'gcc -DOLD -c main.c -o build/obj/main.o'}]));
  db();compile('one','main','a.h');link('one',['main']);
  assert.equal(observe('A','success',['gcc -DACTUAL -c main.c -o build/obj/main.o']).compilation?.[0]?.origin,'terminal');
  compile('one','main','a.h');link('one',['main']);
  assert.equal(observe().compilation?.[0]?.argv,undefined);
  db();compile('one','main','a.h');link('one',['main']);
  assert.equal(observe().compilation?.[0]?.origin,'database');
});

test('saved GCC lines follow a matching object and stop at an edited dependency or quiet rebuild',t=>{
  const {put,compile,link,observe}=project(t);
  const cmd='gcc -save-temps=obj -c main.c -o build/obj/main.o';
  compile('one','main','cfg.h');
  put('one/main.c','#include "cfg.h"\n#if ACTIVE\nint a;\n#else\nint b;\n#endif\n');
  put('one/build/obj/main.i','# 0 "main.c"\n# 1 "<built-in>"\n# 1 "main.c"\n# 1 "cfg.h" 1\nint from_header;\n# 2 "main.c" 2\n\nint a;\n');
  link('one',['main']);
  const first=observe('A','success',[cmd]);
  for(const data of [first,observe(),observe('','restore')]){
    assert.deepEqual(data.compilation?.[0]?.emitted,[3,3]);
    assert.equal(data.conditionInputs?.length,2);
  }
  put('one/cfg.h','changed');
  assert.equal(observe().conditionInputs,undefined);
  compile('one','main','cfg.h');link('one',['main']);
  assert.equal(observe('A','success',[cmd]).compilation?.[0]?.emitted,undefined);
});

test('unbound, foreign, unsupported and newer preprocessor output never select a branch',t=>{
  for (const mode of ['unbound','foreign','unsupported','newer','truncated']) {
    const {put,compile,link,observe}=project(t);
    compile('one','main','a.h');
    const src=mode==='foreign'?'../unrelated/main.c':'main.c';
    const file=put('one/build/obj/main.i','# 1 "'+src+'"\nint x;'+(mode==='truncated'?'':'\n'));
    if(mode==='newer')utimesSync(file,100000.3,100000.3);
    link('one',['main']);
    const flags=mode==='unbound'?'':mode==='unsupported'?'-save-temps=obj -P':'-save-temps=obj';
    const r=observe('A','success',['gcc '+flags+' -c main.c -o build/obj/main.o']);
    assert.equal(r.compilation?.[0]?.emitted,undefined,mode);
  }
});

test('command audit distinguishes missing fresh commands from outstanding gaps and recovers per object',t=>{
  const {compile,link,observe}=project(t);
  const main='gcc -c main.c -o build/obj/main.o',aux='gcc -c aux.c -o build/obj/aux.o';
  compile('one','main','a.h');compile('one','aux','b.h');link('one');
  const gap={source:'one/aux.c',object:'one/build/obj/aux.o',fresh:true};
  assert.deepEqual(observe('A','success',[main,main]).commandAudit,
    {expected:2,matched:1,fresh:2,freshMatched:1,missing:[gap]});
  for(const r of [observe(),observe('','restore')]) {
    assert.deepEqual(r.commandAudit,{expected:2,matched:1,fresh:0,freshMatched:0,missing:[{...gap,fresh:false}]});
  }
  compile('one','main','a.h');link('one');
  assert.deepEqual(observe('A','success',[main]).commandAudit,
    {expected:2,matched:1,fresh:1,freshMatched:1,missing:[{...gap,fresh:false}]});
  compile('one','aux','b.h');link('one');
  assert.deepEqual(observe('A','success',[aux]).commandAudit,{expected:2,matched:2,fresh:1,freshMatched:1,missing:[]});
  compile('one','aux','b.h');link('one');
  assert.deepEqual(observe().commandAudit,{expected:2,matched:1,fresh:1,freshMatched:0,missing:[gap]});
});

test('the same source can have two outputs and only one may have been rebuilt without a command',t=>{
  const {put,compile,link,observe}=project(t);
  compile('one','main','a.h');
  put('one/build/obj/other.o');put('one/.dep/other.d','build/obj/other.o: main.c a.h');
  link('one',['main','other']);
  const first=observe('A','success',['gcc -c main.c -o build/obj/main.o','gcc -DOTHER -c main.c -o build/obj/other.o']);
  assert.equal(first.commandAudit?.matched,2);
  put('one/build/obj/other.o');link('one',['main','other']);
  assert.deepEqual(observe().commandAudit,{expected:2,matched:1,fresh:1,freshMatched:0,
    missing:[{source:'one/main.c',object:'one/build/obj/other.o',fresh:true}]});
});

test('a confirmed link with zero matches is different from an unconfirmed target',t=>{
  const {compile,observe,link,put}=project(t);
  compile('one','main','a.h');link('one',['main']);
  const r=observe();
  assert.equal(r.commandAudit?.expected,1);
  assert.equal(r.commandAudit?.matched,0);
  put('one/.dep/main.d','malformed');link('one',['main']);
  assert.equal(observe().commandAudit,undefined);
  put('one/.dep/main.d','build/obj/main.o: main.c a.h');
  compile('two','side','other.h');link('two',['side']);
  const other=observe('B','success',['gcc -c side.c -o build/obj/side.o']);
  assert.equal(other.commandAudit?.matched,1);
  assert.equal(observe('B','restore').commandAudit?.missing.length,0);
});

test('a fresh Ninja dependency record can confirm a direct rule after a missed command', {skip:process.platform==='win32'}, t=>{
  const {put,observe}=project(t);
  put('x.c');
  const rules='rule CC\n  command = gcc $DEFINES $INCLUDES $FLAGS -MD -MT $out -MF $DEP_FILE -o $out -c $in\n';
  const file=put('CMakeFiles/rules.ninja',rules);
  put('build.ninja','build x.o: CC x.c\n  DEFINES = -DGOOD=1\n');
  function build(offset=0n) {
    const stamp=statSync(put('x.o'),{bigint:true}).mtimeNs+offset;
    const log=Buffer.alloc(16);
    log.writeBigUInt64LE(stamp,4);
    log.writeUInt32LE(1,12);
    put('.ninja_deps',Buffer.concat([Buffer.from('# ninjadeps\n'),
      Buffer.from([4,0,0,0,8,0,0,0]),Buffer.from('x.o\0'),
      Buffer.from([255,255,255,255,8,0,0,0]),Buffer.from('x.c\0'),
      Buffer.from([254,255,255,255,16,0,0,128]),log]));
    put('app.elf');put('app.map','LOAD x.o\nOUTPUT(app.elf elf)\n');
    return observe();
  }
  assert.equal(build().commandAudit?.matched,1);
  rmSync(file);
  assert.equal(build().commandAudit?.matched,0);
  assert.equal(observe('','restore').commandAudit?.matched,0);
  // The same build rule becomes readable again, with its original timestamp.
  writeFileSync(file,rules);utimesSync(file,100000,100000);
  assert.equal(build(1n).commandAudit?.matched,0);
  const recovered=build();
  assert.equal(recovered.commandAudit?.matched,1);
  assert.ok(recovered.compilation?.[0].argv?.includes('-DGOOD=1'));
});

test('a process sample may fill a missing Ninja edge for the same fresh object only',{skip:process.platform==='win32'},t=>{
  const {put,cache}=project(t),root=path.join(path.dirname(cache),'src');
  put('x.c');
  const stamp=statSync(put('x.o'),{bigint:true}).mtimeNs;
  put('app.elf');put('app.map','LOAD x.o\nOUTPUT(app.elf elf)\n');
  function build(offset:bigint,commands:string[]=[]) {
    const log=Buffer.alloc(16);
    log.writeBigUInt64LE(stamp+offset,4);log.writeUInt32LE(1,12);
    put('.ninja_deps',Buffer.concat([Buffer.from('# ninjadeps\n'),
      Buffer.from([4,0,0,0,8,0,0,0]),Buffer.from('x.o\0'),
      Buffer.from([255,255,255,255,8,0,0,0]),Buffer.from('x.c\0'),
      Buffer.from([254,255,255,255,16,0,0,128]),log]));
    return observeBuild({root,event:'success',since:99999990,until:100000010,commands,
      ninjaCommands:['gcc -DFRESH -c x.c -o x.o']}).compilation?.[0];
  }
  assert.equal(build(1n)?.argv,undefined);
  assert.equal(build(0n)?.origin,'process');
  assert.equal(build(0n,['gcc -DPRINT -c x.c -o x.o'])?.origin,'terminal');
});

test('on-demand header analysis validates every input and the exact object before using build evidence', t=>{
  const {initial,cache,put}=project(t);
  const ref=initial().headerIndex!,root=path.join(path.dirname(cache),'src');
  const read=(name='a.h')=>readHeaderUnit(root,ref,'one/main.c','one/build/obj/main.o','one/'+name);
  assert.equal(read()?.row.source,'one/main.c');
  assert.equal(read('b.h'),undefined);
  put('one/aux.c','unrelated change');
  assert.ok(read());
  put('one/main.c','different macro before include');
  assert.equal(read(),undefined);
  put('one/main.c');
  put('one/build/obj/main.o','new object');
  assert.equal(read(),undefined);
});

test('case aliases cannot mask an unrecorded changed header', {skip:!SearchStore.supported}, t => {
  const store=SearchStore.temporary();
  t.after(()=>store.cleanup());
  const ref={cache:'',target:'app',key:'case'};
  const aux={source:'aux.c',object:'aux.o'};
  store.indexBuildHeaders(ref,()=>({target:ref.target,files:['config.h','CONFIG.H','aux.h'],units:[
    {source:'main.c',object:'main.o',headers:[0]}, {source:'other.c',object:'other.o',headers:[1]}, {...aux,headers:[2]}
  ]}));
  const independent=(...names:string[])=>store.independentBuildUnits(ref.key,new Set(names),s=>s.toLowerCase());
  assert.deepEqual(independent('config.h','new.h'),[]);
  assert.deepEqual(independent('config.h'),[aux]);
});
