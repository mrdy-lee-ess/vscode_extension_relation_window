import { test } from 'node:test';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { realpathSync, mkdtempSync, mkdirSync, rmSync, writeFileSync, symlinkSync, readFileSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { observeBuild } from '../src/build-input-history';
import { headerInputDigest, localPreprocessor, preprocessingArgs, verifiedLines } from '../src/automatic-preprocessing';
import { compilerProcesses, sampledCommand } from '../src/build-processes';

import { headerFromCpp, prepareActiveHeader } from '../src/header-context';
import { normalizeCompileContext } from '../src/build-context';

const line = 'arm-none-eabi-gcc -c -O2 -DLEVEL=4 -UOLD -I. -mthumb -MMD -MF build/a.d -Wa,-alms=build/a.lst a.c -o build/a.o';
test('only preprocessing options reach the local tool, with dependency and code output on stdout',()=>{
  const args = preprocessingArgs(line.split(' '),'a.c');
  assert.deepEqual(args,['-E','-x','c','-MD','-MF','-','-MT','__dynsight__','-O2','-DLEVEL=4','-UOLD','-I.','-mthumb','a.c']);
  for (const unsafe of ['-Wp,-P','-P','-E','-fplugin=bad','-specs=other','-Btmp','-save-temps=obj','-Xpreprocessor','@file','-wrapper','-imacros','-I@args','-mfoo=@r','-fprofile-generate','-include','-MT']) {
    assert.equal(preprocessingArgs([...line.split(' '),unsafe],'a.c'), undefined, unsafe);
  }
});
test('a replay must reference the same local C and exact header set, even with external SDK headers',()=>{
  const root=path.resolve('sample'), cwd=path.join(root,'src');
  const output='# 0 "a.c"\n# 1 "foo.h" 1\nint x;\n# 7 "a.c" 2\nint y;\n__dynsight__: a.c ../foo.h \\\n ../with\\ space.h /opt/sdk/a.h\n';
  const inputs=['src/a.c','foo.h','with space.h'];
  assert.deepEqual(verifiedLines(root,cwd,'a.c',inputs,output),[7,7]);
  const reversed=['src/a.c','with space.h','foo.h'];
  assert.equal(verifiedLines(root,cwd,'a.c',reversed,output,true),undefined);
  assert.equal(verifiedLines(root,cwd,'a.c',inputs,output.replace(' /opt/sdk',' ../foo.h /opt/sdk'),true),undefined);
  for(const bad of [output.replace('foo.h \\','other.h \\'),output.replace('a.c ../foo','b.c ../foo'),output.replace('__dynsight__:','bad:'),output.replace('../foo.h ','../foo.h ../another.h '),output.replace('# 0 "a.c"','# 0 "other.c"')]) {
    assert.equal(verifiedLines(root,cwd,'a.c',inputs,bad),undefined);
  }
});
test('the observer considers GCC descendants only, preserves literal macro quotes and ignores sensitive commands',()=>{
  const rows=' 31 11 make\n 32 31 /usr/bin/arm-none-eabi-gcc\n 33 32 /usr/bin/cc1\n 34 44 gcc\n 43 43 gcc\n 48 11 zsh\n';
  assert.deepEqual(compilerProcesses(11,rows),[32]);
  assert.equal(sampledCommand(line.replace('-DLEVEL=4','-DNAME="board"'))?.includes('\'-DNAME="board"\''),true);
  for(const arg of ['-DPASSWORD=1','-DPRIVATE_KEY=key','-DNAME="space name"','@foo','-DKEY=$(foo)'])assert.equal(sampledCommand(line.replace('-DLEVEL=4',arg)),undefined);
});
test('PATH lookup never accepts an executable or a symlink into the workspace',t=>{
  const base=mkdtempSync(path.join(os.tmpdir(),'cpp-path-')),root=path.join(base,'work'),bin=path.join(base,'bin');
  t.after(()=>rmSync(base,{recursive:true,force:true}));
  mkdirSync(root);mkdirSync(bin);
  for(const name of ['arm-none-eabi-gcc','arm-none-eabi-cpp']){
    writeFileSync(path.join(root,name),'',{mode:0o755});
    symlinkSync(path.join(root,name),path.join(bin,name),'file');
  }
  assert.equal(localPreprocessor(root,'arm-none-eabi-gcc',root),undefined);
  assert.equal(localPreprocessor(root,'arm-none-eabi-gcc',bin),undefined);
  assert.equal(localPreprocessor(root,path.join(root,'arm-none-eabi-gcc'),bin),undefined);
});
test('new local evidence persists across restore, never replays an old command, and drops on header drift',{skip:process.platform==='win32'},async t=>{
  const base=mkdtempSync(path.join(os.tmpdir(),'cpp-log-')),root=path.join(base,'src'),cache=path.join(base,'cache'),bin=path.join(base,'bin');
  t.after(()=>rmSync(base,{recursive:true,force:true}));
  mkdirSync(root);mkdirSync(bin);mkdirSync(path.join(root,'build'));
  const put=(name:string,data:string)=>writeFileSync(path.join(root,name),data);
  put('a.c','#include "a.h"\n#if FEATURE\nvoid run(void){ ACTIVE.invoke(); }\n#else\nint no;\n#endif\n');put('a.h','#define FEATURE 1\n');
  put('build/a.d','build/a.o: a.c a.h');put('build/a.o','one');
  put('build/prog.elf','elf');put('build/prog.map','LOAD build/a.o\nOUTPUT(build/prog.elf elf32-littlearm)\n');
  writeFileSync(path.join(bin,'arm-none-eabi-gcc'),'#!/bin/sh\nexit 2\n',{mode:0o755});
  writeFileSync(path.join(bin,'arm-none-eabi-cpp'),'#!/bin/sh\nprintf "1" >> "'+path.join(base,'calls')+'"\nprintf \'# 0 "a.c"\\n# 3 "a.c" 2\\nvoid run(void){ selected.invoke(); }\\n__dynsight__: a.c a.h\\n\'\n',{mode:0o755});
  const start={root,cache,since:1,until:Date.now()+1,commands:[line],event:'success' as const};
  assert.equal(observeBuild(start).conditionInputs,undefined);
  const observed=await observeBuild({...start,preprocessorPath:bin});
  assert.deepEqual(observed.compilation?.[0].emitted,[3,3]);
  assert.deepEqual(observed.compilation?.[0].tables?.calls,[[3,'selected','invoke']]);
  assert.equal(observed.compilation?.[0].lineOrigin,'local');
  assert.equal(observed.conditionInputs?.length,2);
  const restore=()=>observeBuild({...start,preprocessorPath:bin,event:'restore'});
  const restored=await restore();
  assert.equal(restored.conditionInputs?.length,2);
  assert.deepEqual(restored.compilation?.[0].tables,observed.compilation?.[0].tables);
  const optedOut=await observeBuild({...start,event:'restore'});
  assert.equal(optedOut.conditionInputs,undefined);
  assert.equal(optedOut.compilation?.[0].emitted,undefined);
  assert.equal(optedOut.compilation?.[0].tables,undefined);
  put('a.h','#define FEATURE 0\n');
  const stale=await restore();
  assert.equal(stale.conditionInputs,undefined);
  const { observedProfile } = await import('../src/observed-compiler');
  const profile = await observedProfile('file:///test', 'demo', stale.compilation!, stale.conditionInputs);
  assert.equal(profile?.units[0].tables,undefined);
  assert.equal(readFileSync(path.join(base,'calls'),'utf8'),'1');
});

test('quiet compile rows fill partial build output without duplicating the printed link',async()=>{
  const { mergeBuildCommands }=await import('../src/build-processes');
  const printed='arm-none-eabi-gcc build/a.o -o app.elf';
  assert.deepEqual(mergeBuildCommands([printed],[line,printed]),[printed,line]);
  assert.deepEqual(mergeBuildCommands([line],[line,printed]),[line,printed]);
  assert.deepEqual(mergeBuildCommands([],[]),[]);
  assert.deepEqual(mergeBuildCommands([line],[line.replace('-DLEVEL=4','-DLEVEL=2')]),[line]);
});

test('a missing host compiler can use the linked object’s macro history without storing definitions',async t=>{
  const root=mkdtempSync(path.join(os.tmpdir(),'gcc-history-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const put=(n:string,data:string|Buffer)=>writeFileSync(path.join(root,n),data);
  const source=[
    '#ifdef MODE','int before;','#endif','#include "a.h"',
    '#if defined(MODE) && MODE == 3','int yes;','#else','int no;','#endif',
    '#undef MODE','#ifdef MODE','int after;','#endif','#if (MISSING + 4)','int unknown;','#endif'
  ].join('\n');
  put('a.c',source);put('a.h','#define MODE 3\n');
  const bytes=macroFixture();
  put('a.o',bytes);put('a.d','a.o: a.c a.h');put('out.elf','output');
  put('out.map','LOAD a.o\nOUTPUT(out.elf elf32-littlearm)\n');
  const request={root,since:1,until:Date.now()+20,commands:['arm-none-eabi-gcc -ggdb3 -c a.c -o a.o'],
    event:'success' as const,cache:path.join(root,'state.json'),preprocessorPath:path.join(root,'missing')};
  const result=await observeBuild(request);
  const decisions=result.compilation?.[0]?.macroConditions;
  assert.deepEqual(decisions,[[1,false],[5,true],[11,false]]);
  assert.equal(result.conditionInputs?.length,2);
  assert.equal(readFileSync(request.cache,'utf8').includes('MODE'),false);
  const reload=()=>observeBuild({...request,event:'restore'});
  assert.deepEqual((await reload()).compilation?.[0]?.macroConditions,decisions);
  assert.equal((await observeBuild({...request,event:'restore',preprocessorPath:undefined})).conditionInputs,undefined);
  put('a.h','#define MODE 0\n');
  assert.equal((await reload()).conditionInputs,undefined);
  put('a.o','replacement');
  assert.equal((await reload()).conditionInputs,undefined);
});

// A small ELF32 relocatable with a main file, a nested include, an imported
// definition from .debug_str and an inline #undef in the main file.
function macroFixture(value='3',extra:string[]=[]) {
  const startup=extra.flatMap(text=>[1,0,...Buffer.from(text+'\0')]);
  const main=Buffer.from([4,0,2,0,0,0,0,1,0,...Buffer.from('__GNUC__ 12\0'),...startup,3,0,1,3,4,2,3,1,3,7,0,0,0,0,4,4,2,10,77,79,68,69,0,4,0]);
  const group=Buffer.from([4,0,0,5,1,0,0,0,0,0]);
  const line=Buffer.alloc(26);line.writeUInt32LE(22);line.writeUInt16LE(3,4);line.writeUInt32LE(16,6);
  line[13]=1;line.write('a.c',15);
  const defs=Buffer.from('MODE '+value+'\0');
  const sym=Buffer.alloc(64);
  for (const [id,section] of [[1,3],[2,5],[3,4]]) {sym[id*16+12]=3;sym.writeUInt16LE(section,id*16+14);}
  const sections:[string,Buffer,number?,number?][]=[
    ['',Buffer.alloc(0)],['.shstrtab',Buffer.alloc(0)],['.debug_macro',main],['.debug_macro',group],
    ['.debug_line',line],['.debug_str',defs],['.symtab',sym,2],
    ['.rel.debug_macro',Buffer.from([3,0,0,0,2,3,0,0,31+startup.length,0,0,0,2,1,0,0]),9,2],
    ['.rel.debug_macro',Buffer.from([5,0,0,0,2,2,0,0]),9,3]
  ];
  return armObject(sections);
}

function armObject(sections:[string,Buffer,number?,number?][]) {
  const names=sections.map(s=>s[0]+'\0').join('');
  sections[1][1]=Buffer.from(names);
  const hdr=Buffer.alloc(52+40*sections.length);
  hdr.set([127,69,76,70,1,1,1]);hdr.writeUInt16LE(1,16);hdr.writeUInt16LE(40,18);
  hdr.writeUInt32LE(1,20);hdr.writeUInt32LE(52,32);hdr.writeUInt16LE(52,40);
  hdr.writeUInt16LE(40,46);hdr.writeUInt16LE(sections.length,48);hdr.writeUInt16LE(1,50);
  let offset=hdr.length;
  sections.forEach(([name,buf,type=1,target=0],i)=>{
    if(!i)return;
    const h=52+i*40;
    hdr.writeUInt32LE(names.indexOf(name+'\0'),h);hdr.writeUInt32LE(type,h+4);
    if(name==='.rodata.str1.1')hdr.writeUInt32LE(0x32,h+8);
    if(name==='.rodata')hdr.writeUInt32LE(2,h+8);
    hdr.writeUInt32LE(offset,h+16);hdr.writeUInt32LE(buf.length,h+20);
    if(target){hdr.writeUInt32LE(6,h+24);hdr.writeUInt32LE(target,h+28);hdr.writeUInt32LE(8,h+36);}
    if(type===2)hdr.writeUInt32LE(16,h+36);
    offset+=buf.length;
  });
  return Buffer.concat([hdr,...sections.map(s=>s[1])]);
}

test('a debug build may differ by exactly the recovered startup definition',async()=>{
  const {startupMacros}=await import('../src/object-conditions');
  const key='BANNER_NAME "Demo-42"', peers=startupMacros(macroFixture(),'a.c');
  assert.ok(peers);
  const omit=(extra:string[])=>startupMacros(macroFixture('3',extra),'a.c',key);
  assert.equal(omit([key]),peers);
  assert.equal(omit([]),undefined);
  assert.equal(omit([key,key]),undefined);
  assert.notEqual(omit([key,'PRO 1']),peers);
});

test('an incomplete, foreign or remapped object must not supply any branch choices',async()=>{
  const {objectConditions}=await import('../src/object-conditions');
  const bytes=macroFixture(),source='#ifdef MODE\nint a;\n#endif\n#include "a.h"\n#if MODE\n#endif\n';
  assert.equal(objectConditions(bytes,'other.c',source),undefined);
  assert.equal(objectConditions(bytes,'a.c','#line 10\n'+source),undefined);
  for(const end of [0,52,bytes.length-1])assert.equal(objectConditions(bytes.subarray(0,end),'a.c',source),undefined);
  const wrongRelocation=Buffer.from(bytes);
  wrongRelocation[wrongRelocation.length-4]=0;
  assert.equal(objectConditions(wrongRelocation,'a.c',source),undefined);
});

test('macro evidence leaves implicit compiler builtins and ungrouped substitutions unresolved',async()=>{
  const {objectConditions}=await import('../src/object-conditions');
  const text='#if __LINE__ > 0\nint active;\n#endif\n#include "cfg.h"\n#if MODE == 0\nint active_too;\n#endif\n';
  assert.deepEqual(objectConditions(macroFixture('1 || 0'),'a.c',text),[]);
  assert.deepEqual(objectConditions(macroFixture('0'),'a.c',text),[[5,true]]);
  assert.deepEqual(objectConditions(macroFixture('!OFF'),'a.c',text),[[5,false]]);
  assert.deepEqual(objectConditions(macroFixture('(1) || (0)'),'a.c',text),[]);
  assert.deepEqual(objectConditions(macroFixture('(1 || (0 == 1))'),'a.c',text),[[5,false]]);
});


test('scanning object conditions retains directives only and respects comments, strings and continuations',async()=>{
  const {tokenizeC,locationIn}=await import('../src/c-tokens');
  const text='/* #if X */\nchar *s="#if 0";\n  #if FLAG && \\\n  NEXT\nint value;\n#endif\n';
  const tokens=tokenizeC(text,locationIn(text,''),'only');
  assert.deepEqual(tokens.map(t=>t.text),['#','if','FLAG','&&','NEXT','#','endif']);
  assert.deepEqual(tokens.filter(t=>t.text==='#').map(t=>t.location.line),[2,5]);
});

test('recorded signed values resolve comparisons with zero but not unsigned conversions',async()=>{
  const {objectConditions}=await import('../src/object-conditions');
  const text=['','','','#include "cfg.h"','#if MODE < 0','#endif','#if MODE > 0','#endif',
    '#if MODE < 0U','#endif'].join('\n');
  assert.deepEqual(objectConditions(macroFixture('( -1 )'),'a.c',text),[[5,true],[7,false]]);
  assert.deepEqual(objectConditions(macroFixture('(-1U)'),'a.c',text),[]);
  assert.deepEqual(objectConditions(macroFixture('(-4294967295)'),'a.c',text),[]);
});

test('a missing compile can use agreeing live peers with matching compiler and dependency evidence', {skip:process.platform==='win32'},async t=>{
  const base=mkdtempSync(path.join(os.tmpdir(),'cpp-peers-')),root=path.join(base,'src'),bin=path.join(base,'bin');
  t.after(()=>rmSync(base,{recursive:true,force:true}));
  mkdirSync(bin);mkdirSync(path.join(root,'obj'),{recursive:true});
  const put=(file:string,body:string)=>writeFileSync(path.join(root,file),body);
  const command=(n:string)=>'gcc -ggdb -MD -MTobj/'+n+'.o -MF obj/'+n+'.d -Wa,-alms=out/'+n+'.lst -DA=1 -c '+n+'.c -o obj/'+n+'.o';
  const object='\x7fELF\x01\x01\x01'+'\0'.repeat(50)+'GNU C17 11.2 -mcpu=test -ggdb\0';
  for(const n of ['a','b','c']){
    put(n+'.c','int ok;');put('obj/'+n+'.d','obj/'+n+'.o: '+n+'.c');put('obj/'+n+'.o',object);
  }
  put('obj/app.elf','test');put('obj/app.map','LOAD obj/a.o\nLOAD obj/b.o\nLOAD obj/c.o\nOUTPUT(obj/app.elf elf)\n');
  writeFileSync(path.join(bin,'gcc'),'#!/bin/sh\nexit 2\n',{mode:0o755});
  const cpp=(deps:string)=>writeFileSync(path.join(bin,'cpp'),'#!/bin/sh\nprintf \'# 0 "c.c"\\n# 1 "c.c"\\nint ok;\\n__dynsight__: '+deps+'\\n\'\n',{mode:0o755});
  cpp('c.c');
  const live=[command('a'),command('b')];
  const build=(commands=live,cache?:string,command='build')=>observeBuild({root,since:1,until:Date.now()+5,command,
    preprocessorPath:bin,cache,commands,event:'success'});
  const unit=(r:Awaited<ReturnType<typeof build>>)=>r.compilation!.find(u=>u.source==='c.c')!;
  const found=await build();
  assert.deepEqual(unit(found).argv,command('c').split(' '));
  assert.equal(unit(found).origin,'peer');
  assert.equal(found.commandAudit?.matched,2);
  assert.equal(found.commandAudit?.estimated,1);
  put('Makefile','obj/c.o: CFLAGS += -DPRO=1\nobj/%.o: %.c\n\t$(CC) $(CFLAGS) -c $< -o $@\n');
  put('obj/c.o',object);
  assert.equal(unit(await build(live,undefined,'make')).argv,undefined);
  mkdirSync(path.join(root,'lib'));
  for (const n of ['a','b']) {
    put('lib/'+n+'.c','int ok;');put('obj/'+n+'.o',object);
    put('obj/'+n+'.d','obj/'+n+'.o: lib/'+n+'.c');
  }
  assert.equal(unit(await build(live.map(s=>s.replace('-c ','-c lib/')))).argv,undefined);
  for (const n of ['a','b']) put('obj/'+n+'.d','obj/'+n+'.o: '+n+'.c');
  assert.equal(unit(await build([live[0]])).argv,undefined);
  assert.equal(unit(await build([live[0],live[1].replace('-DA=1','-DA=2')])).argv,undefined);
  assert.equal(unit(await build([...live,command('c'),command('c').replace('-DA=1','-DA=2')])).argv,undefined);
  cpp('c.c extra.h');
  assert.equal(unit(await build()).argv,undefined);
  cpp('c.c');put('obj/c.o',object.replace('mcpu=test','mcpu=other'));
  assert.equal(unit(await build()).argv,undefined);
  put('obj/c.o',object);
  const cache=path.join(base,'cache');
  await build([...live,command('c')],cache);
  assert.equal(unit(await build([],cache)).origin,'repeat');
  assert.equal(unit(await build([],cache,'other')).argv,undefined);
  await build([...live,command('c')],cache);
  put('c.c','int changed;');put('obj/c.o',object);
  assert.equal(unit(await build([],cache)).argv,undefined);
});

test('cross-directory recovery requires matching startup macros, even if includes match', async t=>{
  const root=mkdtempSync(path.join(os.tmpdir(),'recovery-cross-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  mkdirSync(path.join(root,'lib'));
  const put=(file:string,data:string|Buffer)=>writeFileSync(path.join(root,file),data);
  const obj=(n:string)=>{
    const data=macroFixture();
    data.write(n+'.c',data.indexOf('a.c\0'));
    return Buffer.concat([data,Buffer.from('\0GNU C17 12.0 -ggdb3\0')]);
  };
  for(const n of ['a','b','c']){
    const source=(n==='a'?'':'lib/')+n+'.c';
    put(source,'int ok;');put(n+'.d',n+'.o: '+source);put(n+'.o',obj(n));
  }
  put('app.elf','linked');put('app.map','LOAD a.o\nLOAD b.o\nLOAD c.o\nOUTPUT(app.elf elf)\n');
  const build=async()=>(await observeBuild({root,since:1,until:Date.now()+5,preprocessorPath:'/missing',
    commands:['b','c'].map(n=>'gcc -ggdb3 -c lib/'+n+'.c -o '+n+'.o'),event:'success'})).compilation!.find(x=>x.object==='a.o');
  assert.equal((await build())?.origin,'peer');
  const changed=obj('a');
  changed.write('13',changed.indexOf('__GNUC__ 12')+9);
  put('a.o',changed);
  assert.equal((await build())?.argv,undefined);
});

test('a missing command can recover one file-only string define or generated include from independent build evidence',
  {skip:process.platform==='win32'}, async t=>{
  const base=mkdtempSync(path.join(os.tmpdir(),'cpp-file-flags-')),root=path.join(base,'tree'),bin=path.join(base,'bin');
  t.after(()=>rmSync(base,{recursive:true,force:true}));
  for (const dir of ['app/out','app/gen','lib/io','lib']) mkdirSync(path.join(root,dir),{recursive:true});
  mkdirSync(bin);
  const put=(file:string,data:string|Buffer)=>writeFileSync(path.join(root,file),data);
  const rule=String.raw`LABEL_FLAG = -DBANNER_NAME=\"Demo-42\"`;
  const print='puts("Firmware " BANNER_NAME "\\n");';
  const producer=Buffer.from('\0GNU C17 11.2 -mcpu=test -ggdb\0');
  const object=(value='Demo-42')=>armObject([
    ['',Buffer.alloc(0)],['.shstrtab',Buffer.alloc(0)],['.debug_str',producer],
    ['.rodata.str1.1',Buffer.from('Firmware '+value+'\0')]
  ]);
  const names=['a','b','id','version'];
  const build=(cache?:string,commands=names.slice(0,2).map(n=>'gcc -ggdb -I. -MT out/'+n+'.o -MMD -c ../lib/io/'+n+'.c -o out/'+n+'.o'))=>
    observeBuild({root,cache,since:1,until:Date.now()+1,preprocessorPath:bin,commands,event:'success',command:'make'});
  const find=(result:Awaited<ReturnType<typeof build>>,key:string)=>result.compilation!.find(x=>x.object==='app/out/'+key+'.o')!;
  const recipe='out/%.o: %.c\n\t$(CC) $(FLAGS) -c $< -o $@\n';
  const make='include ../Makefile.flags\nout/version.o: FLAGS += $(LABEL_FLAG)\n'+recipe;
  put('app/Makefile',make);put('Makefile.flags',rule);put('app/gen/id.h','#define X 1');
  for(const n of names) {
    const input='lib/'+(n==='version'?'':'io/')+n+'.c';
    put(input,n==='version'?print:n==='id'?'#include "id.h"\nint x=X;':'int x;');
    put('app/out/'+n+'.d','out/'+n+'.o: ../'+input+(n==='id'?' gen/id.h':''));
    put('app/out/'+n+'.o',object(n==='version'?'Demo-42':'other'));
  }
  put('app/app.elf','linked');
  put('app/app.map',names.map(n=>'LOAD out/'+n+'.o\n').join('')+'OUTPUT(app.elf elf)\n');
  writeFileSync(path.join(bin,'gcc'),'#!/bin/sh\nexit 2\n',{mode:0o755});
  writeFileSync(path.join(bin,'cpp'),String.raw`#!/bin/sh
for s in "$@"; do :; done
case "$s" in
  *id.c) case " $* " in
    *' -Igen '*) body='int x=1;'; deps=' gen/id.h' ;;
    *) echo "$s:1:10: fatal error: id.h: No such file or directory" >&2; exit 1;;
  esac;;
  *version.c) case " $* " in
    *' -DBANNER_NAME="Demo-42" '*) body='puts("Firmware " "Demo-42" "\n");';;
    *) body='puts("Firmware " BANNER_NAME "\n");';;
  esac;;
  *) body='int x;';;
esac
printf '# 0 "%s"\n# 1 "%s"\n%s\n__dynsight__: %s%s\n' "$s" "$s" "$body" "$s" "$deps"
`,{mode:0o755});
  const r=await build();
  assert.deepEqual(find(r,'version').argv,['gcc','-ggdb','-I.','-DBANNER_NAME="Demo-42"','-MT','out/version.o','-MMD','-c','../lib/version.c','-o','out/version.o']);
  assert.deepEqual(find(r,'id').argv,['gcc','-ggdb','-I.','-Igen','-MT','out/id.o','-MMD','-c','../lib/io/id.c','-o','out/id.o']);
  assert.equal(r.commandAudit?.estimated,2);
  assert.equal(r.commandAudit?.matched,2);
  for(const n of ['id','version'])assert.deepEqual(find(r,n).emitted,[1,1]);
  put('app/Makefile',make+'out/id.o: FLAGS += -Igen -DPRO=1\n');
  put('app/out/id.o',object());
  assert.equal(find(await build(),'id').argv,undefined);
  put('app/Makefile',make);put('app/out/id.o',object());
  // For a release build the version and ABI alone cannot recover a command.
  const release=(abi='abi-v1')=>armObject([
    ['',Buffer.alloc(0)],['.shstrtab',Buffer.alloc(0)],
    ['.comment',Buffer.from('\0GCC: (toolchain) 11.2.1\0')],
    ['.ARM.attributes',Buffer.from('A\x10\0\0\0aeabi\0'+abi),0x70000003],
    ['.rodata.str1.1',Buffer.from('Firmware Demo-42\0')]
  ]);
  const normal=names.slice(0,2).map(n=>'gcc -I. -MT out/'+n+'.o -MMD -c ../lib/io/'+n+'.c -o out/'+n+'.o');
  for (const n of names)put('app/out/'+n+'.o',release());
  const production=await build(undefined,normal);
  for(const n of ['id','version'])assert.deepEqual(find(production,n).argv,find(r,n).argv!.filter(arg=>arg!=='-ggdb'));
  put('app/out/id.o',release('abi-v2'));
  assert.equal(find(await build(undefined,normal),'id').argv,undefined);
  put('app/out/id.o',release('bad'));
  assert.equal(find(await build(undefined,normal),'id').argv,undefined);
  for(const n of names)put('app/out/'+n+'.o',object(n==='version'?'Demo-42':'other'));
  const cache=path.join(base,'history');
  await build(cache);
  const again=await build(cache);
  for(const n of ['id','version'])assert.deepEqual(find(again,n).argv,find(r,n).argv);
  assert.equal(again.commandAudit?.estimated,2);
  const restored=await observeBuild({root,cache,event:'restore',since:0,until:0,preprocessorPath:bin});
  assert.equal(restored.commandAudit?.estimated,2);
  const noReplay=await observeBuild({root,cache,event:'restore',since:0,until:0});
  assert.equal(noReplay.commandAudit?.missing.length,2);
  const legacy=JSON.parse(readFileSync(cache,'utf8'));
  legacy.version=1;
  legacy.digest=createHash('sha256').update(JSON.stringify(legacy.history)).digest('hex');
  writeFileSync(cache,JSON.stringify(legacy));
  const old=await observeBuild({root,cache,event:'restore',since:0,until:0,preprocessorPath:bin});
  assert.equal(old.commandAudit?.matched,2);
  assert.equal(old.commandAudit?.missing.length,2);
  for(const n of ['id','version']) {
    assert.equal(find(old,n).argv,undefined);
    assert.equal(find(old,n).emitted,undefined);
  }
  const tryMake=async(text:string)=>{
    put('app/Makefile',text);put('app/out/version.o',object());
    return find(await build(),'version').origin;
  };
  for(const bad of [recipe,make.replace('version.o','other.o'),make.replace('$(FLAGS)','$(OTHER)'),
    make.replace('$(LABEL_FLAG)','-DPRO=1 $(LABEL_FLAG)'),make.replace('out/version.o','ifeq (0,1)\nout/version.o').replace(recipe,'endif\n'+recipe),
    make.replace('include ../Makefile.flags','ifdef DISABLED\ninclude ../Makefile.flags\nendif'),
    make.replace('include ../Makefile.flags',rule).replace('$(LABEL_FLAG)','-DPRO=1')]) {
    assert.equal(await tryMake(bad),undefined,bad);
  }
  assert.equal(await tryMake('out/version.o: FLAGS = -I. '+rule.split(' = ')[1]+'\n'+recipe),'define');
  const list='DIR = out\nFILES += version.c\nOBJS = $(FILES:%.c=$(DIR)/%.o)\n';
  const fromList=make.replace('out/version.o',list+'$(OBJS)').replace('out/%.o','$(DIR)/%.o');
  assert.equal(await tryMake(fromList),'define');
  assert.equal(await tryMake(fromList.replace('version.c','other.c')),undefined);
  assert.equal(await tryMake(make),'define');
  // A byte-identical rebuild can reuse the actual previous invocation,
  // even if Make passed the option indirectly through $(LABEL_FLAG).
  const repeatCache=path.join(base,'repeat');
  const observed=await build(repeatCache,[...normal,'gcc -ggdb -I. '+rule.split(' = ')[1]+
    ' -MT out/version.o -MMD -c ../lib/version.c -o out/version.o']);
  assert.equal(find(observed,'version').origin,'terminal');
  const repeated=find(await build(repeatCache),'version');
  assert.equal(repeated.origin,'repeat');
  assert.deepEqual(repeated.argv,find(observed,'version').argv);
  put('lib/config.h','#if PRO\n#define BANNER_NAME "Demo-42"\n#endif\n');
  put('app/out/version.d','out/version.o: ../lib/version.c ../lib/config.h');
  put('app/out/version.o',object());
  assert.equal(find(await build(),'version').argv,undefined);
  put('app/out/version.d','out/version.o: ../lib/version.c');
  put('app/out/version.o',object('Demo-42\n'));
  assert.equal(find(await build(),'version').origin,'define');
  put('app/out/version.o',armObject([
    ['',Buffer.alloc(0)],['.shstrtab',Buffer.alloc(0)],['.debug_str',producer],
    ['.rodata',Buffer.from('Firmware Demo-42\0')]
  ]));
  assert.equal(find(await build(),'version').origin,'define');
  const cpp=path.join(bin,'cpp'), good=readFileSync(cpp,'utf8');
  put('app/mode.h','');put('app/gen/mode.h','');
  put('app/out/id.d','out/id.o: ../lib/io/id.c gen/id.h gen/mode.h mode.h gen/mode.h');
  put('app/out/id.o',object());
  writeFileSync(cpp,good.replace("deps=' gen/id.h'", "case \" $* \" in\n"+
    "    *' -Igen -I. '*) deps=' gen/id.h gen/mode.h mode.h gen/mode.h';;\n"+
    "    *) deps=' gen/id.h mode.h mode.h gen/mode.h';; esac"));
  assert.deepEqual(find(await build(),'id').argv?.slice(2,4),['-Igen','-I.']);
  writeFileSync(cpp,readFileSync(cpp,'utf8').replace("deps=' gen/id.h mode.h mode.h gen/mode.h'","exit 1"));
  assert.deepEqual(find(await build(),'id').argv?.slice(2,4),['-Igen','-I.']);
  const earlyCompile=names.slice(0,2).map(n=>'gcc -ggdb -c -I . ../lib/io/'+n+'.c -o out/'+n+'.o');
  put('app/out/id.d','out/id.o: ../lib/io/id.c gen/id.h mode.h gen/mode.h gen/id.h');
  put('app/out/id.o',object());
  writeFileSync(cpp,good.replace("deps=' gen/id.h'", "case \" $* \" in\n"+
    "    *' -I . -Igen '*) deps=' gen/id.h mode.h gen/mode.h gen/id.h';;\n"+
    "    *) deps=' gen/id.h gen/mode.h mode.h gen/id.h';; esac"));
  assert.deepEqual(find(await build(undefined,earlyCompile),'id').argv?.slice(3,6),['-I','.','-Igen']);
  put('app/out/id.d','out/id.o: ../lib/io/id.c gen/id.h');put('app/out/id.o',object());
  const expanded=print.replace('BANNER_NAME','"Demo-42"');
  writeFileSync(cpp,good.replace(expanded,'int other;\n'+expanded));
  assert.equal(find(await build(),'version').argv,undefined);
  writeFileSync(cpp,good.replace(expanded,'# 1 "decoy.h" 1\n'+expanded+'\n# 1 "../lib/version.c" 2\n'+print));
  assert.equal(find(await build(),'version').argv,undefined);
  writeFileSync(cpp,good.replace('int x=1;',print));
  assert.equal(find(await build(),'id').argv,undefined);
  writeFileSync(cpp,good.replaceAll('BANNER_NAME','ACCESS_TOKEN'));
  put('Makefile.flags',rule.replace('BANNER_NAME','ACCESS_TOKEN'));put('app/out/version.o',object());
  assert.equal(find(await build(),'version').argv,undefined);
  writeFileSync(cpp,good);put('Makefile.flags',rule);
  put('app/out/version.o',object('Mismatch'));
  assert.equal(find(await build(),'version').argv,undefined);
  put('Makefile.flags','# '+rule);put('app/out/version.o',object());
  assert.equal(find(await build(),'version').argv,undefined);
  put('Makefile.flags','readme:\n\t@echo '+rule);put('app/out/version.o',object());
  assert.equal(find(await build(),'version').argv,undefined);
  put('Makefile.flags',rule);put('app/out/version.o',object('Demo-42\0Firmware Other'));
  assert.equal(find(await build(),'version').argv,undefined);
  put('app/id.h','');put('app/out/id.d','out/id.o: ../lib/io/id.c gen/id.h id.h');put('app/out/id.o',object());
  assert.equal(find(await build(),'id').argv,undefined);
});

test('one shared header follows the including C, even for macro-only branches and nested includes', async ()=>{
  const content='#ifndef SHARED_H\n#define SHARED_H\n#if MODE == 2\n#define RATE 40\n#else\n#define RATE 12\n#endif\n#include "late.h"\n#if ENABLE\nint yes;\n#else\nint no;\n#endif\n#endif\n';
  for(const mode of [2,1,2]) {
    const source='file:///work/src/'+mode+'.c', uri='file:///work/inc/shared.h';
    const unit=await normalizeCompileContext({profileId:'one',sourceUri:source,cwdUri:'file:///work/src',argv:['gcc','-c',mode+'.c'],dialect:'posix',evidence:[]},
      {list:async()=>[],readText:async()=>undefined});
    const first=mode===2;
    const output='# 0 "'+mode+'.c"\n#define __GNUC__ 14\n#define MODE '+mode+'\n# 1 "../inc/shared.h" 1\n\n#define SHARED_H \n'+
      (first?'\n#define RATE 40\n\n\n':'\n\n\n#define RATE 12\n')+'\n# 1 "late.h" 1\n#define ENABLE '+(first?1:0)+'\n# 9 "../inc/shared.h" 2\n'+
      (first?'\nint yes;\n':'\n\n\nint no;\n')+'# 4 "'+mode+'.c" 2\n#undef RATE\n';
    const facts=headerFromCpp(output,'/work/src','/work/inc/shared.h');
    assert.ok(facts);
    const prepared=await prepareActiveHeader(unit,uri,content,facts);
    assert.ok(prepared);
    assert.equal(prepared.maskedText.includes('int yes;'),first);
    assert.equal(prepared.maskedText.includes('int no;'),!first);
    assert.equal(prepared.maskedText.includes('RATE 40'),first);
    assert.equal(prepared.maskedText.includes('RATE 12'),!first);
    const rates=prepared.timeline.flatMap(e=>e.value.kind==='define'&&e.value.macro.name==='RATE'?[e.value.macro.body]:[]);
    assert.deepEqual(rates,[first?'40':'12']);
    assert.equal(headerFromCpp(output,'/work/src','/other/shared.h'),undefined);
    assert.equal(headerFromCpp(output+output,'/work/src','/work/inc/shared.h'),undefined);
    assert.equal(headerFromCpp(output.split('# 4 "')[0],'/work/src','/work/inc/shared.h'),undefined);
  }
});

test('empty guarded re-entry does not replace the outer occurrence and Mac temp prefixes are equivalent',()=>{
  const local='# 0 "a.c"\n#define __GNUC__ 13\n# 1 "a.h" 1\n#define A_H\n# 1 "b.h" 1\n# 1 "a.h" 1\n# 2 "b.h" 2\n# 3 "a.h" 2\nint x;\n# 3 "a.c" 2\n';
  assert.deepEqual(headerFromCpp(local,'/work','/work/a.h')?.emitted,[3,3]);
  if(process.platform==='darwin') {
    const alias=local.replaceAll('"a.h"','"/tmp/inc/a.h"');
    assert.deepEqual(headerFromCpp(alias,'/private/tmp','/private/tmp/inc/a.h')?.emitted,[3,3]);
  }
});

test('repeated header visits retain each live arm, skipping conditions in a guarded-out visit', async()=>{
  const text='#ifdef FIRST\n#define FROM_A 1\n#else\n#define FROM_B 2\n#endif\n#ifdef NEVER\n#define WRONG 3\n#endif\n';
  const unit=await normalizeCompileContext({profileId:'p',sourceUri:'file:///work/a.c',cwdUri:'file:///work',argv:['gcc','-c','a.c'],dialect:'posix',evidence:[]},{list:async()=>[],readText:async()=>undefined});
  const p=await prepareActiveHeader(unit,'file:///work/use.h',text,{read:(apply,enter,leave)=>{
    apply(0,'__GNUC__ 12',false);apply(0,'FIRST 1',false);
    enter();apply(2,'FROM_A 1',false);leave();
    apply(0,'FIRST',true);
    enter();apply(4,'FROM_B 2',false);leave();
  }});
  assert.ok(p);
  assert.match(p.maskedText,/FROM_A/);
  assert.match(p.maskedText,/FROM_B/);
  assert.doesNotMatch(p.maskedText,/WRONG/);
});

test('an absent definition in a compiler macro stream is not an active macro',async()=>{
  const unit=await normalizeCompileContext({profileId:'p',sourceUri:'file:///work/a.c',cwdUri:'file:///work',argv:['gcc','-c','a.c'],dialect:'posix',evidence:[]},{list:async()=>[],readText:async()=>undefined});
  const p=await prepareActiveHeader(unit,'file:///work/h.h','#ifndef __has_builtin\n#define __has_builtin(x) 0\n#endif\n',
    {read:apply=>apply(0,'__GNUC__ 13',false),emitted:[]});
  assert.ok(p);
  assert.doesNotMatch(p.maskedText,/#define/);
});

test('additional local .inc inputs must match their build digest without relaxing source validation', t=>{
  const dir=mkdtempSync(path.join(os.tmpdir(),'aux-input-')),root=realpathSync(dir);
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const f=path.join(root,'table.inc');
  writeFileSync(f,'#define VERSION 1');
  const cpp='# 1 "a.c"\nint x;\n__dynsight__: a.c a.h table.inc\n';
  const scan=()=>headerInputDigest(root,root,['a.c','a.h'],cpp);
  const original=scan();
  assert.ok(original);
  assert.equal(verifiedLines(root,root,'a.c',['a.c','a.h'],cpp),undefined);
  assert.equal(headerInputDigest(root,root,['a.c'],cpp),undefined);
  writeFileSync(f,'#define VERSION 2');
  assert.notEqual(original,scan());
  writeFileSync(path.join(root,'absent.h'),'data');
  assert.equal(headerInputDigest(root,root,['a.c','a.h'],cpp.replace('table.inc','absent.h')),undefined);
});
