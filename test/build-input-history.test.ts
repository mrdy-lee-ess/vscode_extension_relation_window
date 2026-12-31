import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, utimesSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { observeBuild, type BuildRequest } from '../src/build-input-history';

function project(t: TestContext) {
  const temp = mkdtempSync(path.join(os.tmpdir(),'input-history-'));
  const root = path.join(temp,'src'), cache = path.join(temp,'cache.json');
  t.after(() => rmSync(temp,{recursive:true,force:true}));
  let time = 100000;
  function put(name:string, data = name) {
    const f = path.join(root,name);
    mkdirSync(path.dirname(f), { recursive:true });
    writeFileSync(f,data);
    utimesSync(f,time,time);
    return f;
  }
  function observe(command = 'A', event:BuildRequest['event']='success') {
    const r = observeBuild({root,cache,command,event,since:time*1000-500,until:time*1000+500});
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
  return {put,observe,compile,link,initial,cache};
}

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
  const {compile,put,observe}=project(t);
  compile('one','main','a.h');
  put('one/lib.c'); put('one/lib.o','body');put('one/lib.d','lib.o: lib.c');
  put('one/wrong.o','unrelated');put('one/wrong.d','wrong.o: wrong.c');put('one/wrong.c');
  const member=(name:string)=> (name+'/').padEnd(16)+'0'.padEnd(32)+'4'.padEnd(10)+'`\nbody';
  put('one/lib.a','!<arch>\n'+member('lib.o')+member('wrong.o'));
  put('one/build/app.elf','exe');
  put('one/build/app.map','lib.a(lib.o)\nlib.a(wrong.o)\nLOAD build/obj/main.o\nLOAD lib.a\nOUTPUT(build/app.elf elf32)\n');
  const hit=observe();
  assert.deepEqual(hit.files,['one/a.h','one/main.c']);
  assert.deepEqual(hit.libraryFiles,['one/lib.c']);
  assert.deepEqual(observe('','restore').libraryFiles,hit.libraryFiles);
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
