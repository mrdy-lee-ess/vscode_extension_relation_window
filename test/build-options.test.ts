import { test } from 'node:test';
import assert from 'node:assert/strict';
import { discoverBuildEntries } from '../src/build-discovery';
import { extractStaticBuildOptions } from '../src/build-options';
import { buildFixture } from './build-fixtures';

test('computed module variables and bounded eval-call includes supply compile options',async()=>{
  const f=buildFixture({Makefile:'define INCLUDE_MODULE\ninclude $(1)/module.mk\nendef\nMODULE=APP_\n$(eval $(call INCLUDE_MODULE,app))\nCC=gcc\nall: $(APP_OBJS)\n%.o: %.c\n\t$(CC) $(FLAGS) -c $<',
    'app/module.mk':'$(MODULE)OBJS := app/a.o\nFLAGS=-DMODE=7 -Iapp\n'});
  const p=await extractStaticBuildOptions(f.fs,makeEntry,['file:///p/app/a.c'],{});
  assert.equal(p.units.length,1,JSON.stringify(p.issues));
  assert.equal(p.units[0].status,'resolved');
  assert.equal(p.units[0].macroActions[0].replacement,'7');
  assert.equal(p.units[0].includeSearch[0].uri,'file:///p/app');
});
test('shared target-specific immediate options do not multiply extraction work per object',async()=>{
  const names=Array.from({length:600},(_,n)=>'a'+n);
  const f=buildFixture({Makefile:'OBJS='+names.map(n=>n+'.o').join(' ')+'\nFLAGS=-DGLOBAL\n$(OBJS): FLAGS := $(FLAGS) -DLOCAL\nall: $(OBJS)\n%.o: %.c\n\tgcc $(FLAGS) -c $<\n'});
  const p=await extractStaticBuildOptions(f.fs,makeEntry,names.map(n=>'file:///p/'+n+'.c'),{});
  assert.equal(p.units.length,names.length,JSON.stringify(p.issues.slice(0,2)));
  assert.ok(p.units.every(unit=>unit.status==='resolved'));
  assert.ok(!p.issues.some(issue=>issue.code==='extraction-limited'));
});
test('unrelated target option groups do not consume the budget for every source prerequisite',async()=>{
  const names=Array.from({length:800},(_,n)=>'a'+n);
  const options=Array.from({length:30},(_,n)=>`unused${n}.o: FLAGS=-DUNUSED${n}`).join('\n');
  const f=buildFixture({Makefile:options+'\nall: '+names.map(n=>n+'.o').join(' ')+'\n%.o: %.c\n\tgcc -DOK -c $<\n'});
  const p=await extractStaticBuildOptions(f.fs,makeEntry,names.map(n=>'file:///p/'+n+'.c'),{});
  assert.equal(p.units.length,names.length,JSON.stringify(p.issues.slice(0,2)));
});
test('MAKEFILE_LIST updates before evaluating each included module',async()=>{
  const f=buildFixture({Makefile:'include app/module.mk\nCC=gcc\na.o: a.c\n\t$(CC) -DCOUNT=$(words $(MAKEFILE_LIST)) $(FLAGS) -c $<',
    'app/module.mk':'FLAGS=-I$(dir $(word $(words $(MAKEFILE_LIST)),$(MAKEFILE_LIST)))'});
  const p=await extractStaticBuildOptions(f.fs,makeEntry,['file:///p/a.c'],{});
  assert.equal(p.units[0].macroActions[0].replacement,'2');
  assert.equal(p.units[0].includeSearch[0].uri,'file:///p/app');
});
test('submake paths use the child cwd, including for a module outside that directory', async () => {
  const f = buildFixture({
    Makefile: 'SUB := $(MAKE) -C product\nall:\n\t$(SUB)\n',
    'product/Makefile': 'include ../config/files.mk\nall:\n\tgcc -I$(ROOT) -I$(CONFIG) -I$(lastword $(INCLUDES)) -c app.c\n',
    'config/files.mk': 'ROOT := $(abspath ..)\nCONFIG := $(abspath $(dir $(lastword $(MAKEFILE_LIST))))\nINCLUDES := $(abspath . ../sdk/./inc/)\n'
  });
  const p = await extractStaticBuildOptions(f.fs, makeEntry, ['file:///p/product/app.c'], {});
  assert.deepEqual(p.issues, []);
  assert.equal(p.units[0].sourceUri, 'file:///p/product/app.c');
  assert.deepEqual(p.units[0].includeSearch.map(path => path.uri), ['file:///p', 'file:///p/config', 'file:///p/sdk/inc']);
});
test('Make origin distinguishes absent, environment, file and command line variables', async () => {
  const f = buildFixture({
    Makefile: 'ROOT := $(abspath $(dir $(lastword $(MAKEFILE_LIST))))\n' +
      'ifeq ($(origin DIR),undefined)\nDIR := $(ROOT)/local\nendif\n' +
      'all:\n\tgcc -I$(DIR) -DSOURCE="$(origin DIR)" -c app.c\n'
  });
  for (const [args, env, directory, origin] of [
    [[], {}, 'local', 'file'], [[], { DIR: 'env' }, 'env', 'environment'],
    [['DIR=cmd'], { DIR: 'ignored' }, 'cmd', 'command line']
  ] as const) {
    const p = await extractStaticBuildOptions(f.fs, { ...makeEntry, args: [...args] }, ['file:///p/app.c'], env);
    assert.deepEqual(p.issues, []);
    assert.equal(p.units[0].includeSearch[0].uri, 'file:///p/' + directory);
    assert.equal(p.units[0].macroActions[0].replacement, origin);
    assert.deepEqual(p.relevantEnvironment, origin === 'environment' ? ['DIR'] : []);
  }
});
test('a Makefile overriding MAKE does not invoke a guessed submake', async () => {
  const f = buildFixture({ Makefile: 'MAKE := wrapper\nall:\n\t$(MAKE) -C app\n', 'app/Makefile': 'all:\n\tgcc -c app.c\n' });
  const p = await extractStaticBuildOptions(f.fs, makeEntry, [], {});
  assert.equal(p.units.length, 0);
  assert.ok(p.issues.some(i => i.code === 'unsupported-recipe'));
});
test('Make origin distinguishes GNU defaults and automatic variables from missing project variables', async () => {
  const f = buildFixture({ Makefile: 'all:\n\tgcc -DCC_SRC=$(origin CC) -DMAKE_SRC=$(origin MAKE) -DTGT_SRC=$(origin @) -DITER_SRC=$(foreach it,val,$(origin it)) -c app.c\n' });
  const p = await extractStaticBuildOptions(f.fs, makeEntry, [], {});
  assert.deepEqual(p.units[0].macroActions.map(a => a.replacement), ['default', 'default', 'automatic', 'automatic']);
});
test('GNU tool defaults select the right Make branch and yield to explicit settings', async () => {
  const f = buildFixture({ Makefile: 'ifeq ($(origin CXX),default)\nFLAGS=-DDEFAULT\nelse\nFLAGS=-DCUSTOM\nendif\n' +
    'all:\n\tgcc $(FLAGS) -DAR_SRC=$(origin AR) -DCPP_SRC=$(origin CPP) -DTOOL=$(CXX) -c app.c\n' });
  for (const [env, expected] of [[{}, ['-DDEFAULT', '-DAR_SRC=default', '-DCPP_SRC=default', '-DTOOL=g++']],
    [{ CXX: 'custom', AR: 'ar' }, ['-DCUSTOM', '-DAR_SRC=environment', '-DCPP_SRC=default', '-DTOOL=custom']]] as const) {
    const p = await extractStaticBuildOptions(f.fs, makeEntry, [], env);
    assert.deepEqual(p.issues, []);
    assert.deepEqual(p.units[0].argv.slice(1, -2), expected);
  }
});
test('Make origin observes explicit goals and the scope of automatic variables', async () => {
  const f = buildFixture({ Makefile: 'BEFORE := $(origin ?)\n' +
    'all:\n\tgcc -DGOALS=$(origin MAKECMDGOALS) -DBEFORE=$(BEFORE) -DNEW=$(origin ?) -DDIR=$(origin @D) -DORDER=$(origin |) -c app.c\n' });
  for (const args of [[], ['all']]) {
    const p = await extractStaticBuildOptions(f.fs, { ...makeEntry, args }, [], {});
    assert.deepEqual(p.issues, []);
    assert.deepEqual(p.units[0].macroActions.map(action => action.replacement),
      [args.length ? 'default' : 'undefined', 'undefined', 'automatic', 'automatic', 'automatic']);
  }
});
for (const name of ['SHELL', 'MAKEFLAGS', 'MAKELEVEL', 'MAKE_VERSION', '.FEATURES', 'COMPILE.c']) {
  test(`unsupported GNU Make origin for ${name} cannot select a guessed branch`, async () => {
    const f = buildFixture({ Makefile: `ifeq ($(origin ${name}),undefined)\nFLAGS=-DWRONG\nendif\nall:\n\tgcc $(FLAGS) -c app.c\n` });
    const p = await extractStaticBuildOptions(f.fs, makeEntry, [], name === 'SHELL' ? { SHELL: '/bin/zsh' } : {});
    assert.equal(p.units[0].membership, 'unknown');
    assert.ok(p.issues.some(issue => issue.code === 'unsupported-expression'));
  });
}
test('Make abspath and lastword preserve literal commas and normalize against the Make cwd', async () => {
  const f = buildFixture({ Makefile: 'all:\n\tgcc -I$(abspath src,one) -I$(lastword ignore inc,two) -I$(CURDIR)/shared -c app.c\n' });
  const p = await extractStaticBuildOptions(f.fs, makeEntry, [], {});
  assert.deepEqual(p.units[0].includeSearch.map(path => path.uri), ['file:///p/src,one', 'file:///p/inc,two', 'file:///p/shared']);
});
test('Make abspath handles filesystem names before interpreting include paths as URIs', async () => {
  const f = buildFixture({ Makefile: 'all:\n\tgcc -I$(abspath src//../inc) -I$(abspath foo:bar) -I$(abspath //top:level) -c app.c\n' });
  const p = await extractStaticBuildOptions(f.fs, makeEntry, [], {});
  assert.deepEqual(p.units[0].includeSearch.map(path => path.uri), ['file:///p/inc', 'file:///p/foo:bar', 'file:///top:level']);
});
test('Make abspath on Windows preserves drive roots and rejects drive-relative guesses', async () => {
  const entry = { ...makeEntry, entryUri: 'file:///C:/p/Makefile', cwdUri: 'file:///C:/p' };
  const f = buildFixture({ [entry.entryUri]: 'all:\n\tgcc -I$(abspath ../sdk) -I$(abspath D:/lib/../inc) -c app.c\n\tgcc -I$(abspath D:unknown) -c other.c\n' });
  const p = await extractStaticBuildOptions(f.fs, entry, [], {});
  assert.deepEqual(p.units.map(unit => unit.sourceUri), ['file:///C:/p/app.c']);
  assert.deepEqual(p.units[0].includeSearch.map(path => path.uri), ['file:///C:/sdk', 'file:///D:/inc']);
  assert.ok(p.issues.some(issue => issue.code === 'unsupported-expression'));
});
test('oversized Make absolute path lists remain bounded', async () => {
  const f = buildFixture({ Makefile: 'FILES := $(abspath ' + 'a '.repeat(16_000) + ')\nall:\n\tgcc -c app.c\n' });
  const p = await extractStaticBuildOptions(f.fs, makeEntry, [], {});
  assert.ok(p.issues.some(i => i.code === 'extraction-limited'));
  assert.equal(p.units[0].membership, 'unknown');
});
test('Bash source directory lookup is a lexical path relative to the script, not its caller', async () => {
  const f = buildFixture({
    'tools/build.sh': 'ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"\nmake -C "$ROOT/../product" all || exit $?\n',
    'product/Makefile': 'all:\n\tgcc -DMODE=1 -c app.c\n'
  });
  const p = await extractStaticBuildOptions(f.fs, { ...makeEntry, dialect: 'sh', entryUri: 'file:///p/tools/build.sh' },
    ['file:///p/product/app.c'], {});
  assert.deepEqual(p.issues, []);
  assert.equal(p.units[0].sourceUri, 'file:///p/product/app.c');
  assert.equal(p.units[0].membership, 'included');
});
test('unresolved script functions and conditions preserve uncertainty while tracing make inputs', async () => {
  const f = buildFixture({
    'build.sh': 'ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"\nrun_build() {\nif test -n "$go"; then\nmake -C "$ROOT/product" all || return $?\nfi\n}\nrun_build',
    'product/Makefile': 'all:\n\tgcc -DMODE=1 -c app.c\n'
  });
  const p = await extractStaticBuildOptions(f.fs, { ...makeEntry, dialect: 'sh', entryUri: 'file:///p/build.sh' },
    ['file:///p/product/app.c'], {});
  assert.ok(p.issues.some(i => i.code === 'unsupported-statement'));
  assert.equal(p.units.length, 1);
  assert.equal(p.units[0].membership, 'unknown');
  assert.equal(p.units[0].status, 'partial');
});
test('more complex shell expressions and compound recipes still block static Make extraction', async () => {
  for (const script of ['ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && other)"\nmake -C "$ROOT/product" all',
    'make -C product all || return $? && echo done', 'make -C product all || another-script']) {
    const f = buildFixture({ 'build.sh': script, 'product/Makefile': 'all:\n\tgcc -c app.c\n' });
    const p = await extractStaticBuildOptions(f.fs, { ...makeEntry, dialect: 'sh', entryUri: 'file:///p/build.sh' }, [], {});
    assert.ok(p.issues.length);
    assert.equal(p.units.length, 0);
    assert.deepEqual(f.reads, ['file:///p/build.sh']);
  }
});
for (const invocation of ['make -C "$ROOT" MODE="$@" all', 'MODE="$*"\nmake -C "$ROOT" MODE="$MODE" all']) {
  test(`Bash argument lists cannot be mistaken for Make automatic variables in ${invocation}`, async () => {
    const f = buildFixture({
      'build.sh': 'ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"\n' + invocation + ' || exit $?\n',
      Makefile: 'all:\n\tgcc -DSELECT=$(MODE) -c app.c\n'
    });
    const p = await extractStaticBuildOptions(f.fs, { ...makeEntry, dialect: 'sh', entryUri: 'file:///p/build.sh', args: ['prod'] }, [], {});
    assert.equal(p.units.length, 0);
    assert.ok(p.issues.some(issue => issue.code === 'unsupported-expression'));
  });
}
for (const flag of ['-DSELECT=$$(cat flags)', '-DSELECT="$$MODE"', '-fmacro-prefix-map=$$ROOT/=']) {
  test(`Make recipes reject shell expansion in ${flag}`, async () => {
    const f = buildFixture({ Makefile: `all:\n\tgcc -fmacro-prefix-map=$(CURDIR)/= ${flag} -c app.c\n` });
    const p = await extractStaticBuildOptions(f.fs, makeEntry, [], {});
    assert.equal(p.units.length, 0);
    assert.ok(p.issues.some(issue => issue.code === 'unsupported-recipe'));
  });
}
test('dynamic arguments cannot supply a recursive Make invocation', async () => {
  const f = buildFixture({
    Makefile: 'all:\n\t$(MAKE) -C product MODE=$$MODE\n',
    'product/Makefile': 'all:\n\tgcc -DSELECT=$(MODE) -c app.c\n'
  });
  const p = await extractStaticBuildOptions(f.fs, makeEntry, [], {});
  assert.equal(p.units.length, 0);
  assert.ok(p.issues.some(issue => issue.code === 'unsupported-recipe'));
  assert.deepEqual(f.reads, [makeEntry.entryUri]);
});
test('Make read-only transforms cannot turn shell expansion into a known condition', async () => {
  const f = buildFixture({ Makefile: 'ifeq ($(shell echo $$MODE),debug)\nFLAGS=-DDEBUG\nelse\nFLAGS=-DRELEASE\nendif\nall:\n\tgcc $(FLAGS) -c app.c\n' });
  const p = await extractStaticBuildOptions(f.fs, makeEntry, [], {});
  assert.equal(p.units[0].membership, 'unknown');
  assert.ok(p.issues.some(issue => issue.code === 'unsupported-expression'));
});
test('quoted literal dollars and static Make prefix maps remain usable', async () => {
  const f = buildFixture({ Makefile: "all:\n\tgcc -DSELECT='$$MODE' -fmacro-prefix-map=$(CURDIR)/= -c app.c\n" });
  const p = await extractStaticBuildOptions(f.fs, makeEntry, [], {});
  assert.deepEqual(p.issues, []);
  assert.equal(p.units[0].status, 'resolved');
  assert.equal(p.units[0].macroActions[0].replacement, '$MODE');
});
test('read-only wildcard source discovery supplies Make object lists',async()=>{
  const f=buildFixture({Makefile:'SOURCES := $(wildcard app/*.c)\nall: $(SOURCES:.c=.o)\n%.o: %.c\n\tgcc -DMODE=1 -c $<', 'app/b.c':'','app/a.c':'','app/ignored.h':''});
  const p=await extractStaticBuildOptions(f.fs,makeEntry,['file:///p/app/a.c','file:///p/app/b.c'],{});
  assert.deepEqual(p.units.map(unit=>unit.sourceUri),['file:///p/app/a.c','file:///p/app/b.c']);
  assert.ok(p.units.every(unit=>unit.status==='resolved'));
  assert.ok(p.dependencies.some(dep=>dep.uri==='file:///p/app'));
});
test('recursive eval-call expansion remains bounded and cannot execute recipes',async()=>{
  const f=buildFixture({Makefile:'define RECURSE\n$(eval $(call RECURSE))\nendef\n$(eval $(call RECURSE))\n'});
  const p=await extractStaticBuildOptions(f.fs,makeEntry,[],{});
  assert.ok(p.issues.some(issue=>/limit|expression/.test(issue.code)));
  assert.equal(p.units.length,0);
});
test('eval inside call-local variable scope stays explicitly unsupported',async()=>{
  const f=buildFixture({Makefile:'define SET_FLAGS\n$(eval FLAGS := -DVALUE=$$(1))\nendef\n$(call SET_FLAGS,7)\na.o: a.c\n\tgcc $(FLAGS) -c $<\n'});
  const p=await extractStaticBuildOptions(f.fs,makeEntry,['file:///p/a.c'],{});
  assert.ok(p.issues.some(issue=>issue.code==='unsupported-expression'));
  assert.ok(p.units.every(unit=>unit.status==='partial'));
});

const makeEntry = { id: 'repair', rootUri: 'file:///p', entryUri: 'file:///p/Makefile', cwdUri: 'file:///p', dialect: 'make' as const, args: [], evidence: [] };
for(const pattern of ['%.o','foo-%.o'])test(`directory-less ${pattern} matches target basenames and restores prerequisite directories`,async()=>{
  const target=pattern==='%.o'?'nested/a.o':'nested/foo-a.o';
  const f=buildFixture({Makefile:'all: '+target+'\n'+pattern+': src/%.c config.h\n\tdcc -DSTEM=$* -c $< -o $@\n','nested/src/a.c':'','config.h':''});
  const p=await extractStaticBuildOptions(f.fs,makeEntry,['file:///p/nested/src/a.c'],{});
  assert.equal(p.units.length,1);
  assert.equal(p.units[0].sourceUri,'file:///p/nested/src/a.c');
  assert.equal(p.units[0].macroActions[0].replacement,'nested/a');
  assert.equal(p.units[0].status,'resolved');
});
test('competing directory-less patterns check restored paths and keep fixed prerequisites unchanged',async()=>{
  const f=buildFixture({Makefile:'all: nested/foo-a.o\nfoo-%.o: absent/%.c config.h\n\tdcc -DWRONG -c $<\nfoo-%.o: src/%.c config.h\n\tdcc -DVALID -c $<\n','nested/src/a.c':'','config.h':''});
  const p=await extractStaticBuildOptions(f.fs,makeEntry,['file:///p/nested/src/a.c'],{});
  assert.equal(p.units.length,1);assert.equal(p.units[0].status,'resolved');
  assert.equal(p.units[0].sourceUri,'file:///p/nested/src/a.c');
  assert.deepEqual(p.units[0].macroActions.map(a=>a.name),['VALID']);
});
for(const compiler of ['gcc','dcc']){
  test(`${compiler}: option values ending in .c cannot become translation units`,async()=>{
    const forced=compiler==='gcc'?' -include forced.c -imacros macros.c':'';
    const f=buildFixture({Makefile:'a.o: app/a.c\n\t'+compiler+' -DPRIMARY=first.c -D SECOND=second.c -I includes.c'+forced+' -o output.c -c $<\n'});
    const p=await extractStaticBuildOptions(f.fs,makeEntry,['file:///p/app/a.c'],{});
    assert.deepEqual(p.units.map(u=>u.sourceUri),['file:///p/app/a.c']);
    assert.equal(p.units[0].outputUri,'file:///p/output.c');assert.equal(p.units[0].status,'resolved');
  });
  test(`${compiler}: one invocation retains each C input as its own translation unit`,async()=>{
    const f=buildFixture({Makefile:'all: app/a.c app/b.c\n\t'+compiler+' -DMODE=1 -c app/a.c app/b.c\n'});
    const sources=['file:///p/app/a.c','file:///p/app/b.c'];
    const p=await extractStaticBuildOptions(f.fs,makeEntry,sources,{});
    assert.deepEqual(p.units.map(u=>u.sourceUri),sources);
    assert.ok(p.units.every(u=>u.status==='resolved'&&u.macroActions[0].replacement==='1'));
    assert.notEqual(p.units[0].id,p.units[1].id);
  });
}
test('a GCC response-file name ending in .c is not a C input',async()=>{
  const f=buildFixture({Makefile:'a.o: app/a.c\n\tgcc @flags.c -c $<\n','flags.c':'-DMODE=1'});
  const p=await extractStaticBuildOptions(f.fs,makeEntry,['file:///p/app/a.c'],{});
  assert.deepEqual(p.units.map(u=>u.sourceUri),['file:///p/app/a.c']);
  assert.equal(p.units[0].macroActions[0].replacement,'1');
});
test('repeated normalization of multi-input commands consumes the existing extraction budget',async()=>{
  const names=Array.from({length:600},(_,n)=>'a'+n+'.c');
  const f=buildFixture({Makefile:'all:\n\tdcc -c '+names.join(' ')+'\n'});
  const p=await extractStaticBuildOptions(f.fs,makeEntry,names.map(name=>'file:///p/'+name),{});
  assert.ok(p.units.length>0&&p.units.length<names.length);
  assert.ok(p.issues.some(i=>i.code==='extraction-limited'));
});
test('overlapping RBMS object prefixes select existing product and shared sources',async()=>{
  const f=buildFixture({Makefile:'OBJS=out/\nSHARED=out/share/\nPRODUCT=out/rbms/board/\nall: out/share/sdk/os/a.o out/rbms/board/app/b.o\n$(OBJS)%.o $(PRODUCT)%.o $(SHARED)%.o: %.c\n\tdcc -DMODE=1 -c $< -o $@\n',
    'sdk/os/a.c':'','app/b.c':''});
  const sources=['file:///p/sdk/os/a.c','file:///p/app/b.c'];
  const p=await extractStaticBuildOptions(f.fs,makeEntry,sources,{});
  assert.deepEqual(p.units.map(u=>u.sourceUri),sources);
  assert.ok(p.units.every(u=>u.status==='resolved'));
});
test('shared C and assembly patterns preserve every C unit within the extraction budget',async()=>{
  const names=Array.from({length:1400},(_,n)=>'app/a'+n),sources=names.map(name=>'file:///p/'+name+'.c');
  const f=buildFixture({Makefile:'OBJS=out/\nSHARED=out/share/\nall: '+names.map(name=>'out/share/'+name+'.o').join(' ')+' out/share/start.o\n$(OBJS)%.o $(SHARED)%.o $(SHARED)%.o: %.c\n\tdcc -c $<\n$(OBJS)%.o $(SHARED)%.o $(SHARED)%.o: %.s\n\tdcc -c $<\n','start.s':''});
  const p=await extractStaticBuildOptions(f.fs,makeEntry,sources,{});
  assert.deepEqual(p.units.map(u=>u.sourceUri),sources);
  assert.ok(!p.issues.some(i=>i.code==='extraction-limited'));
});
test('extraction exhaustion stays visible after generated-artifact diagnostics fill the notice limit',async()=>{
  const names=Array.from({length:3000},(_,n)=>'a'+n),artifacts=Array.from({length:130},(_,n)=>'generated'+n+'.h');
  const f=buildFixture({Makefile:'all: '+[...artifacts,...names.map(name=>'out/share/'+name+'.o')].join(' ')+'\n'+artifacts.map(name=>name+':\n\tgenerator\n').join('')+'out/%.o out/share/%.o: %.c\n\tdcc -c $<\nout/%.o out/share/%.o: %.s\n\tdcc -c $<\n'});
  const p=await extractStaticBuildOptions(f.fs,makeEntry,names.map(name=>'file:///p/'+name+'.c'),{});
  assert.ok(p.issues.some(i=>i.code==='extraction-limited'));
  assert.equal(p.issues.length,128);
});
test('an implicit rule with unavailable prerequisites cannot hide an available rule',async()=>{
  const f=buildFixture({Makefile:'all: a.o\n%.o: missing/%.c\n\tdcc -DMODE=0 -c $<\n%.o: src/%.c\n\tdcc -DMODE=1 -c $<\n','src/a.c':''});
  const p=await extractStaticBuildOptions(f.fs,makeEntry,['file:///p/src/a.c'],{});
  assert.equal(p.units[0].sourceUri,'file:///p/src/a.c');
  assert.equal(p.units[0].macroActions[0].replacement,'1');
});
test('an explicit prerequisite preserves the implicit rule for a generated C source',async()=>{
  const f=buildFixture({Makefile:'all: a.o\na.o: generated/a.c\n%.o: generated/%.c\n\tdcc -DPRIMARY -c $< -o $@\n%.o: fallback/%.c\n\tdcc -DFALLBACK -c $< -o $@\ngenerated/%.c: template/%.in\n\tgenerate $< -o $@\n','template/a.in':'','fallback/a.c':''});
  const p=await extractStaticBuildOptions(f.fs,makeEntry,[],{});
  assert.deepEqual(p.units.map(unit=>unit.sourceUri),['file:///p/generated/a.c']);
  assert.deepEqual(p.units[0].macroActions.map(action=>action.name),['PRIMARY']);
  assert.ok(p.issues.some(issue=>issue.code==='unsupported-recipe'));
  assert.ok(!p.issues.some(issue=>issue.code==='unsupported-pattern-rule'));
});
test('another target prerequisite cannot displace an available implicit source',async()=>{
  const f=buildFixture({Makefile:'all: a.o\nother.o: generated/a.c\n%.o: generated/%.c\n\tdcc -DPRIMARY -c $< -o $@\n%.o: fallback/%.c\n\tdcc -DFALLBACK -c $< -o $@\ngenerated/%.c: template/%.in\n\tgenerate $< -o $@\n','template/a.in':'','fallback/a.c':''});
  const p=await extractStaticBuildOptions(f.fs,makeEntry,[],{});
  assert.deepEqual(p.units.map(unit=>unit.sourceUri),['file:///p/fallback/a.c']);
  assert.deepEqual(p.units[0].macroActions.map(action=>action.name),['FALLBACK']);
  assert.equal(p.units[0].status,'resolved');
});
for(const directory of ['','nested/'])test(`implicit rules require a nonempty stem for ${directory}foo.o`,async()=>{
  const f=buildFixture({Makefile:'all: '+directory+'foo.o\n%.o: src/%.c\n\tdcc -DVALID -c $< -o $@\nfoo%.o: fallback.c\n\tdcc -DEMPTY -c $< -o $@\n',[directory+'src/foo.c']:'','fallback.c':''});
  const p=await extractStaticBuildOptions(f.fs,makeEntry,[],{});
  assert.deepEqual(p.units.map(unit=>unit.sourceUri),['file:///p/'+directory+'src/foo.c']);
  assert.deepEqual(p.units[0].macroActions.map(action=>action.name),['VALID']);
  assert.equal(p.units[0].status,'resolved');
});
test('Make text functions retain empty percent matches',async()=>{
  const f=buildFixture({Makefile:'a.o: a.c\n\tdcc -DREPLACED=$(patsubst foo%,bar%,foo) -DFILTERED=$(filter foo%,foo) -c $<\n'});
  const p=await extractStaticBuildOptions(f.fs,makeEntry,['file:///p/a.c'],{});
  assert.deepEqual(p.units[0].macroActions,[{kind:'define',name:'REPLACED',replacement:'bar'},{kind:'define',name:'FILTERED',replacement:'foo'}]);
  assert.equal(p.units[0].status,'resolved');
});
test('the most specific available implicit pattern takes precedence over an earlier generic rule',async()=>{
  const f=buildFixture({Makefile:'all: out/a.o\n%.o: %.c\n\tdcc -DGENERIC -c $<\nout/%.o: src/%.c\n\tdcc -DSPECIFIC -c $<\n','out/a.c':'','src/a.c':''});
  const p=await extractStaticBuildOptions(f.fs,makeEntry,['file:///p/out/a.c','file:///p/src/a.c'],{});
  assert.equal(p.units[0].sourceUri,'file:///p/src/a.c');
  assert.deepEqual(p.units[0].macroActions.map(a=>a.name),['SPECIFIC']);
});
test('unverified competing implicit rules retain uncertainty instead of resolving the first source',async()=>{
  const f=buildFixture({Makefile:'all: a.o\n%.o: first/%.c\n\tdcc -c $<\n%.o: second/%.c\n\tdcc -c $<\n'});
  const p=await extractStaticBuildOptions(f.fs,makeEntry,[],{});
  assert.equal(p.units[0].status,'partial');assert.equal(p.units[0].membership,'unknown');
  assert.ok(p.issues.some(i=>i.code==='unsupported-pattern-rule'));
});
test('recognized Diab options cannot bypass uncertainty from a pre-build generator',async()=>{
  const f=buildFixture({'build.bat':'version-generator.exe\nmake\n',Makefile:'a.o: a.c\n\tdcc -tPPCE200Z4251N3VES:simple -Xsmall-data=0 -DMODE=1 -Iinc -c $<\n'});
  const p=await extractStaticBuildOptions(f.fs,{...makeEntry,dialect:'cmd',entryUri:'file:///p/build.bat'},['file:///p/a.c'],{});
  assert.equal(p.units[0].status,'partial');assert.equal(p.units[0].membership,'unknown');
  assert.ok(p.issues.some(i=>i.code==='unsupported-statement'));
});
test('unresolved target-specific appends cannot resolve Diab options or poison sibling targets',async()=>{
  const f=buildFixture({Makefile:'FLAGS := -DMODE=0\nEXTRA=-UMODE -DMODE=1\nall: a.o b.o\na.o: FLAGS += $(EXTRA)\nb.o: FLAGS := -DMODE=1\n%.o: %.c\n\tdcc -tPPCE200Z4251N3VES:simple $(FLAGS) -c $<\n'});
  const p=await extractStaticBuildOptions(f.fs,makeEntry,['file:///p/a.c','file:///p/b.c'],{});
  assert.equal(p.units[0].status,'partial');assert.equal(p.units[0].membership,'unknown');
  assert.ok(p.units[0].issues.some(i=>i.code==='unsupported-expression'));
  assert.equal(p.units[1].status,'resolved');assert.equal(p.units[1].membership,'included');
  assert.equal(p.units[1].macroActions[0].replacement,'1');
});
for (const compiler of ['gcc', 'dcc']) {
  test(`${compiler}: quoted Make conditions select the active compile options`, async () => {
    const f = buildFixture({ Makefile: `CC=${compiler}\nMODE=A\nifeq "$(MODE)" "A"\nFLAGS=-DACTIVE\nelse\nFLAGS=-DWRONG\nendif\na.o: a.c\n\t$(CC) $(FLAGS) -c $<\n` });
    const p = await extractStaticBuildOptions(f.fs, makeEntry, ['file:///p/a.c'], {});
    assert.deepEqual(p.units.map(u => u.argv), [[compiler, '-DACTIVE', '-c', 'a.c']]);
    assert.equal(p.units[0].status, 'resolved');
  });
  test(`${compiler}: define preserves command-line variable precedence`, async () => {
    const f = buildFixture({ Makefile: `CC=${compiler}\ndefine FLAGS\n-DNEW\nendef\na.o: a.c\n\t$(CC) $(FLAGS) -c $<\n` });
    const p = await extractStaticBuildOptions(f.fs, { ...makeEntry, args: ['FLAGS=-DCOMMAND'] }, ['file:///p/a.c'], {});
    assert.deepEqual(p.units.map(u => u.argv), [[compiler, '-DCOMMAND', '-c', 'a.c']]);
    assert.equal(p.units[0].status, 'resolved');
  });
  test(`${compiler}: computed Make variable names resolve selected options`, async () => {
    const f = buildFixture({ Makefile: `CC=${compiler}\nMODE=A\nFLAGS_A=-DACTIVE\na.o: a.c\n\t$(CC) $(FLAGS_$(MODE)) -c $<\n` });
    const p = await extractStaticBuildOptions(f.fs, makeEntry, ['file:///p/a.c'], {});
    assert.deepEqual(p.units.map(u => u.argv), [[compiler, '-DACTIVE', '-c', 'a.c']]);
  });
  test(`${compiler}: foreach builds flags with a local loop variable`, async () => {
    const f = buildFixture({ Makefile: `CC=${compiler}\nx=OUTER\nFEATURES=A B\nFLAGS=$(foreach x,$(FEATURES),-D$(x))\na.o: a.c\n\t$(CC) $(FLAGS) -D$(x) -c $<\n` });
    const p = await extractStaticBuildOptions(f.fs, makeEntry, ['file:///p/a.c'], {});
    assert.deepEqual(p.units.map(u => u.argv), [[compiler, '-DA', '-DB', '-DOUTER', '-c', 'a.c']]);
  });
}
test('nested pure Make functions and per-target flags preserve module and inherited defines', async () => {
  const f = buildFixture({Makefile: 'CC=gcc\nNAMES=a.o b.o\nOBJECTS := $(filter-out out/unused.o,$(addprefix out/,$(NAMES)))\nall: $(OBJECTS)\nCFLAGS=-DBASE=1\nout/a.o: CFLAGS := $(CFLAGS) -DMODE=1\nout/b.o: CFLAGS += -DMODE=2\nout/%.o: %.c\n\t$(CC) $(CFLAGS) -c $< -o $@'});
  const p=await extractStaticBuildOptions(f.fs,makeEntry,['file:///p/a.c','file:///p/b.c'],{});
  assert.equal(p.units.length,2);
  assert.deepEqual(p.units.map(u=>u.macroActions.map(a=>a.name+'='+a.replacement)),[['BASE=1','MODE=1'],['BASE=1','MODE=2']]);
  assert.ok(p.units.every(u=>u.membership==='included'&&u.status==='resolved'));
});
test('Make define blocks are lazy and unused shell work does not poison compilation',async()=>{
  const f=buildFixture({Makefile:'define PACKAGE\nNAME := $(shell unsafe-generator)\nendef\nCC=gcc\na.o: a.c\n\t$(CC) -DOK -c $<'});
  const p=await extractStaticBuildOptions(f.fs,makeEntry,['file:///p/a.c'],{});
  assert.equal(p.units[0].status,'resolved');assert.equal(p.units[0].membership,'included');assert.equal(p.issues.length,0);
});
test('metadata generation and direct batch transfer reach Make without mutating disk inputs',async()=>{
  const files={'Build.bat':'PATH=C:\\cygwin64\\bin\ncd source\ndel make.cfg\necho MODE := 1 >> make.cfg\ncd ..\nbuild.bat\nunknown-after-transfer.exe',
    'build.bat':'set PATH=C:\\compiler;%path%\ncompile.bat', 'compile.bat':'make -C source\ncall post.bat\npause', 'post.bat':'setlocal enabledelayedexpansion\nfor /f %%x in (output.txt) do echo %%x',
    'source/make.cfg':'MODE := 2', 'source/Makefile':'include make.cfg\nCC=gcc\na.o: a.c\n\t$(CC) -DMODE=$(MODE) -c $<'};
  const f=buildFixture(files),before=new Map(f.texts);
  const p=await extractStaticBuildOptions(f.fs,{...makeEntry,entryUri:'file:///p/Build.bat',dialect:'cmd'},['file:///p/source/a.c'],{Path:'C:\\system'});
  assert.equal(p.units.length,1);assert.equal(p.units[0].membership,'included');assert.equal(p.units[0].status,'resolved');
  assert.equal(p.units[0].macroActions[0].replacement,'1');assert.deepEqual(f.texts,before);
  assert.ok(!p.issues.some(i=>i.message.includes('unknown-after-transfer')));
  assert.ok(p.issues.some(i=>/Delayed|Unresolved/.test(i.message)),'uninterpreted postprocessing stays visible');
  assert.ok(p.dependencies.some(d=>d.uri.endsWith('/make.cfg')));
});
test('unknown commands before compilation retain uncertainty while postprocessing preserves established facts',async()=>{
  for(const before of [true,false]){
    const f=buildFixture({'build.bat':before?'unknown.exe\nmake':'make\nunknown.exe',Makefile:'CC=gcc\na.o: a.c\n\t$(CC) -c $<'});
    const p=await extractStaticBuildOptions(f.fs,{...makeEntry,entryUri:'file:///p/build.bat',dialect:'cmd'},['file:///p/a.c'],{});
    assert.equal(p.units[0].membership,before?'unknown':'included');
  }
});
test('generated artifact recipes retain unavailable-output notices without erasing known compile flags',async()=>{
  const f=buildFixture({Makefile:'CC=gcc\nall: a.o\na.o: a.c | generated.h\n\t$(CC) -DMODE=1 -c $<\ngenerated.h:\n\tsh gen.sh > $@'});
  const p=await extractStaticBuildOptions(f.fs,makeEntry,['file:///p/a.c'],{});
  assert.equal(p.units[0].membership,'included');assert.equal(p.units[0].macroActions[0].replacement,'1');
  assert.ok(p.issues.some(i=>i.code==='unresolved-artifact'));
});
test('pure path and substitution functions resolve module paths and configuration',async()=>{
  const f=buildFixture({Makefile:'CC=gcc\nDIRS := $(sort $(dir out/b.o out/a.o))\nD := $(DIRS:/=)\nNAME := $(notdir module/board)\nall: a.o\na.o: a.c\n\t$(CC) -I$(D) -DNAME=$(NAME) -DUP=$(shell basename board | tr [a-z] [A-Z]) -c $<'});
  const p=await extractStaticBuildOptions(f.fs,makeEntry,['file:///p/a.c'],{});
  assert.equal(p.units[0].status,'resolved');assert.equal(p.units[0].includeSearch[0].uri,'file:///p/out');
  assert.deepEqual(p.units[0].macroActions.map(a=>a.replacement),['board','BOARD']);
});
test('an unresolved target option does not downgrade a sibling compile unit',async()=>{
  const f=buildFixture({Makefile:'CC=gcc\nall: a.o b.o\na.o: CFLAGS = $(shell unknown-generator)\nb.o: CFLAGS = -DMODE=2\n%.o: %.c\n\t$(CC) $(CFLAGS) -c $<'});
  const p=await extractStaticBuildOptions(f.fs,makeEntry,['file:///p/a.c','file:///p/b.c'],{});
  const b=p.units.find(u=>u.sourceUri.endsWith('/b.c'))!;
  assert.equal(b.membership,'included');assert.equal(b.status,'resolved');
  assert.equal(b.macroActions[0].replacement,'2');assert.ok(p.issues.length>0);
});
test('sequential target-specific immediate assignments use the preceding target value',async()=>{
  const f=buildFixture({Makefile:'CC=gcc\nCFLAGS=-DGLOBAL\nall: a.o\na.o: CFLAGS := -DFIRST\na.o: CFLAGS := $(CFLAGS) -DSECOND\n%.o: %.c\n\t$(CC) $(CFLAGS) -c $<'});
  const p=await extractStaticBuildOptions(f.fs,makeEntry,['file:///p/a.c'],{});
  assert.deepEqual(p.units[0].macroActions.map(a=>a.name),['FIRST','SECOND']);
});
test('oversized pure functions and unsupported shell effects remain bounded and unresolved',async()=>{
  for(const expression of ['$(addprefix '+ 'x'.repeat(4000) +','+'a '.repeat(1000)+')','$(shell touch must-not-run)','$(shell cat settings;touch must-not-run)']){
    const f=buildFixture({Makefile:`CC=gcc\nFLAGS := ${expression}\na.o: a.c\n\t$(CC) $(FLAGS) -c $<`});
    const p=await extractStaticBuildOptions(f.fs,makeEntry,['file:///p/a.c'],{});
    assert.ok(p.issues.some(i=>/limit|expression/.test(i.code)));assert.equal(p.units.length,0);
  }
});
test('nested functions and combinatorial Make filters obey extraction limits',async()=>{
  for(const expression of ['$(strip '.repeat(100)+'x'+')'.repeat(100),`$(filter ${Array.from({length:200},(_,n)=>'p'+n).join(' ')},${Array.from({length:200},(_,n)=>'q'+n).join(' ')})`]){
    const f=buildFixture({Makefile:`CC=gcc\nFLAGS := ${expression}\na.o: a.c\n\t$(CC) $(FLAGS) -c $<`});
    const p=await extractStaticBuildOptions(f.fs,makeEntry,['file:///p/a.c'],{});
    assert.ok(p.issues.some(i=>i.code==='extraction-limited'));assert.ok(p.units.every(u=>u.membership!=='included'));
  }
});
test('reassigning an exported shell variable keeps it exported for Make',async()=>{
  const f=buildFixture({'build.sh':'export MODE=1\nMODE=2\nmake',Makefile:'CC=gcc\na.o: a.c\n\t$(CC) -DMODE=$(MODE) -c $<'});
  const p=await extractStaticBuildOptions(f.fs,{...makeEntry,entryUri:'file:///p/build.sh',dialect:'sh'},['file:///p/a.c'],{});
  assert.equal(p.units[0].macroActions[0].replacement,'2');
});
test('unknown generator commands retain the effect on later recursive Make invocations',async()=>{
  const f=buildFixture({Makefile:'all:\n\tcustom-generator flags.mk\n\t$(MAKE) -f child.mk','child.mk':'CC=gcc\na.o: a.c\n\t$(CC) -DMODE=1 -c $<'});
  const p=await extractStaticBuildOptions(f.fs,makeEntry,['file:///p/a.c'],{});
  assert.equal(p.units[0].membership,'unknown');
});
test('cmd generated metadata follows case-insensitive Windows file names',async()=>{
  const f=buildFixture({'build.bat':'del make.cfg\necho MODE := 1 >> make.cfg\nmake',
    'make.cfg':'MODE := 2',Makefile:'include MAKE.CFG\nCC=gcc\na.o: a.c\n\t$(CC) -DMODE=$(MODE) -c $<'});
  const fs={...f.fs,readText:async(uri:string)=>[...f.texts].find(([name])=>name.toLowerCase()===uri.toLowerCase())?.[1]};
  const p=await extractStaticBuildOptions(fs,{...makeEntry,entryUri:'file:///p/build.bat',dialect:'cmd'},['file:///p/a.c'],{});
  assert.equal(p.units[0].macroActions[0].replacement,'1');
});
test('only referenced environment variables are retained as build dependencies',async()=>{
  const f=buildFixture({Makefile:'CC=gcc\na.o: a.c\n\t$(CC) -DMODE=$(MODE) -c $<'});
  const p=await extractStaticBuildOptions(f.fs,makeEntry,['file:///p/a.c'],{MODE:'1',UNUSED:'value'});
  assert.deepEqual(p.relevantEnvironment,['MODE']);
});
test('exact target flags take precedence over later pattern-specific defaults',async()=>{
  const f=buildFixture({Makefile:'CC=gcc\nall: a.o\na.o: CFLAGS = -DEXACT\n%.o: CFLAGS = -DPATTERN\n%.o: %.c\n\t$(CC) $(CFLAGS) -c $<'});
  const p=await extractStaticBuildOptions(f.fs,makeEntry,['file:///p/a.c'],{});
  assert.deepEqual(p.units[0].macroActions.map(a=>a.name),['EXACT']);
});
test('read-only product-name transforms track input files without executing a shell',async()=>{
  const text=String.raw`CC=gcc
NAME := $(shell sed 's/[\t ]//g' product.txt | tr -d \\n)
all: a.o
a.o: a.c
\t$(CC) -DPRODUCT=$(NAME) -c $<`.replace('\n\\t','\n\t');
  const f=buildFixture({Makefile:text,'product.txt':'A B\tC\n'});
  const p=await extractStaticBuildOptions(f.fs,makeEntry,['file:///p/a.c'],{});
  assert.equal(p.units[0].macroActions[0].replacement,'ABC');assert.equal(p.units[0].status,'resolved');
  assert.ok(p.dependencies.some(d=>d.uri.endsWith('/product.txt')));
});

test('root script and multiple module includes provide per-file commands, not nearby unrelated flags', async () => {
  const f = buildFixture({ 'build.sh': 'export BOARD=A\nmake -f Makefile BOARD=$BOARD',
    Makefile: 'CC := arm-none-eabi-gcc\nall: a.o b.o\ninclude config/common.mk\ninclude App/a/module.mk App/b/module.mk',
    'config/common.mk': 'CPPFLAGS := -DBOARD_$(BOARD) -Iinclude',
    'App/a/module.mk': 'AFLAGS := -DMODE=1\na.o: App/a/a.c\n\t$(CC) $(CPPFLAGS) $(AFLAGS) -c $< -o $@',
    'App/b/module.mk': 'BFLAGS := -DMODE=2\nb.o: App/b/b.c\n\t$(CC) $(CPPFLAGS) $(BFLAGS) -c $< -o $@',
    'App/a/unrelated.mk': 'CPPFLAGS := -DWRONG' });
  const sources = ['file:///p/App/a/a.c', 'file:///p/App/b/b.c'];
  const found = await discoverBuildEntries(f.fs, { rootUri: 'file:///p', sourceUris: sources });
  const entry = found.entries.find(e => e.entryUri.endsWith('/build.sh'))!;
  const profile = await extractStaticBuildOptions(f.fs, entry, sources, {});
  assert.equal(profile.units.length, 2);
  assert.deepEqual(profile.units.map(u => u.macroActions.filter(a => a.name === 'MODE').map(a => a.replacement)), [['1'], ['2']]);
  assert.ok(profile.units.every(u => u.macroActions.some(a => a.name === 'BOARD_A')));
  assert.ok(!f.reads.some(u => u.endsWith('unrelated.mk')));
  assert.ok(profile.dependencies.some(d => d.uri.endsWith('/config/common.mk')));
});
test('Make include paths use invocation cwd and static recursive variables preserve flavor', async () => {
  const f = buildFixture({ Makefile: 'CC=gcc\nA=$(B)\nB=1\nS:=$(B)\nB=2\ninclude cfg/flags.mk\na.o: a.c\n\t$(CC) -DLATE=$(A) -DEARLY=$(S) $(CFLAGS) -c $<', 'cfg/flags.mk': 'CFLAGS += -DOK' });
  const entry = { id: 'x', rootUri: 'file:///p', entryUri: 'file:///p/Makefile', cwdUri: 'file:///p', dialect: 'make' as const, args: [], evidence: [] };
  const profile = await extractStaticBuildOptions(f.fs, entry, ['file:///p/a.c'], {});
  assert.deepEqual(profile.units[0].macroActions.map(a => a.replacement), ['2', '1', '1']);
});
test('dynamic shell expressions are never executed and do not become resolved settings', async () => {
  const f = buildFixture({ Makefile: 'CC=gcc\nCFLAGS=$(shell touch should-never-exist)\na.o: a.c\n\t$(CC) $(CFLAGS) -c $<' });
  const entry = { id: 'x', rootUri: 'file:///p', entryUri: 'file:///p/Makefile', cwdUri: 'file:///p', dialect: 'make' as const, args: [], evidence: [] };
  const profile = await extractStaticBuildOptions(f.fs, entry, ['file:///p/a.c'], {});
  assert.equal(profile.coverage, 'partial');
  assert.ok(profile.issues.some(i => i.code === 'unsupported-expression'));
  assert.ok(profile.units.every(u => u.status !== 'resolved'));
});

test('selected target and pattern recipes retain command variables and output identity', async () => {
  const f = buildFixture({ Makefile: 'CC=gcc\nMODE=0\nall: a.o b.o\n%.o: %.c\n\t$(CC) -DMODE=$(MODE) -c $< -o $@' });
  const entry = { id: 'x', rootUri: 'file:///p', entryUri: 'file:///p/Makefile', cwdUri: 'file:///p', dialect: 'make' as const, args: ['b.o', 'MODE=3'], evidence: [] };
  const profile = await extractStaticBuildOptions(f.fs, entry, ['file:///p/a.c', 'file:///p/b.c'], {});
  assert.equal(profile.units.length, 1); assert.equal(profile.units[0].sourceUri, 'file:///p/b.c');
  assert.equal(profile.units[0].macroActions[0].replacement, '3');
  assert.equal(profile.units[0].outputUri, 'file:///p/b.o');
});

test('source script changes and cmd call settings flow back to their callers', async () => {
  for (const dialect of ['sh', 'cmd'] as const) {
    const f = buildFixture(dialect === 'sh' ? { 'build.sh': '. ./env.sh\nmake -f Makefile', 'env.sh': 'export MODE=4', Makefile: 'CC=gcc\na.o: a.c\n\t$(CC) -DMODE=$(MODE) -c $<' }
      : { 'build.bat': 'call env.bat\nmake -f Makefile', 'env.bat': 'set MODE=4', Makefile: 'CC=gcc\na.o: a.c\n\t$(CC) -DMODE=$(MODE) -c $<' });
    const entry = { id: dialect, rootUri: 'file:///p', entryUri: `file:///p/build.${dialect === 'sh' ? 'sh' : 'bat'}`, cwdUri: 'file:///p', dialect, args: [], evidence: [] };
    const profile = await extractStaticBuildOptions(f.fs, entry, ['file:///p/a.c'], {});
    assert.equal(profile.units[0].macroActions[0].replacement, '4');
  }
});
test('unexported shell variables do not leak into Make environment',async()=>{
  const f=buildFixture({'build.sh':'MODE=4\nmake -f Makefile',Makefile:'CC=gcc\na.o: a.c\n\t$(CC) -DMODE=$(MODE) -c $<'});
  const entry={id:'x',rootUri:'file:///p',entryUri:'file:///p/build.sh',cwdUri:'file:///p',dialect:'sh' as const,args:[],evidence:[]};
  const profile=await extractStaticBuildOptions(f.fs,entry,['file:///p/a.c'],{});
  assert.equal(profile.units[0].macroActions[0].replacement,'');
});
test('continued Make options keep the real recipe source line',async()=>{
  const f=buildFixture({Makefile:'CC=gcc\nCFLAGS=-DA=1 \\\n -DB=2\na.o: a.c\n\t$(CC) $(CFLAGS) -c $<'});
  const entry={id:'x',rootUri:'file:///p',entryUri:'file:///p/Makefile',cwdUri:'file:///p',dialect:'make' as const,args:[],evidence:[]};
  const profile=await extractStaticBuildOptions(f.fs,entry,['file:///p/a.c'],{});
  assert.equal(profile.units[0].evidence.at(-1)!.line,4);
  assert.deepEqual(profile.units[0].macroActions.map(a=>a.name),['A','B']);
});
test('echo redirection and compound commands cannot silently supply a resolved build',async()=>{
  const f=buildFixture({'build.sh':'echo "-DMODE=2" > flags\nmake -f Makefile',Makefile:'CC=gcc\na.o: a.c\n\t$(CC) -DMODE=1 -c $<'});
  const entry={id:'x',rootUri:'file:///p',entryUri:'file:///p/build.sh',cwdUri:'file:///p',dialect:'sh' as const,args:[],evidence:[]};
  const profile=await extractStaticBuildOptions(f.fs,entry,['file:///p/a.c'],{});
  assert.equal(profile.units[0].status,'partial');assert.equal(profile.units[0].membership,'unknown');
});
test('recursive Make preserves command overrides without exporting unrelated file variables',async()=>{
  const f=buildFixture({Makefile:'CC=gcc\nCFLAGS=-DLEAK=1\nall:\n\t$(MAKE) -f child.mk', 'child.mk':'CC=gcc\nMODE=0\na.o: a.c\n\t$(CC) $(CFLAGS) -DMODE=$(MODE) -c $<'});
  const entry={id:'x',rootUri:'file:///p',entryUri:'file:///p/Makefile',cwdUri:'file:///p',dialect:'make' as const,args:['MODE=2'],evidence:[]};
  const profile=await extractStaticBuildOptions(f.fs,entry,['file:///p/a.c'],{});
  assert.deepEqual(profile.units[0].macroActions,[{kind:'define',name:'MODE',replacement:'2'}]);
});
test('Make variable multiplication is bounded before it creates oversized compile arguments',async()=>{
  const f=buildFixture({Makefile:'CC=gcc\nA='+'x'.repeat(4000)+'\nB='+'$(A)'.repeat(20)+'\nC='+'$(B)'.repeat(20)+'\na.o: a.c\n\t$(CC) -DLARGE=$(C) -c $<'});
  const entry={id:'x',rootUri:'file:///p',entryUri:'file:///p/Makefile',cwdUri:'file:///p',dialect:'make' as const,args:[],evidence:[]};
  const profile=await extractStaticBuildOptions(f.fs,entry,['file:///p/a.c'],{});
  assert.ok(profile.issues.some(issue=>issue.code==='extraction-limited'));
  assert.ok(profile.units.every(unit=>unit.status!=='resolved'));
});
test('implicit Makefile lookup observes the same input size limit as explicit includes',async()=>{
  const f=buildFixture({'build.sh':'make',Makefile:'#'+'x'.repeat(1_048_576)+'\nCC=gcc\na.o: a.c\n\t$(CC) -c $<'});
  const entry={id:'x',rootUri:'file:///p',entryUri:'file:///p/build.sh',cwdUri:'file:///p',dialect:'sh' as const,args:[],evidence:[]};
  const profile=await extractStaticBuildOptions(f.fs,entry,['file:///p/a.c'],{});
  assert.ok(profile.issues.some(issue=>issue.code==='file-limited'));
  assert.equal(profile.units.length,0);
});
test('uninterpreted inherited Make control flags cannot silently establish source membership',async()=>{
  const f=buildFixture({Makefile:'CC=gcc\nMODE=1\na.o: a.c\n\t$(CC) -DMODE=$(MODE) -c $<'});
  const entry={id:'x',rootUri:'file:///p',entryUri:'file:///p/Makefile',cwdUri:'file:///p',dialect:'make' as const,args:[],evidence:[]};
  const profile=await extractStaticBuildOptions(f.fs,entry,['file:///p/a.c'],{MAKEFLAGS:'MODE=2'});
  assert.ok(profile.issues.some(issue=>issue.code==='unsupported-make-environment'));
  assert.equal(profile.units[0].membership,'unknown');
});

test('foreach preserves empty iteration separators used by quoted conditions', async () => {
  const f = buildFixture({Makefile:'CC=gcc\nifeq "$(foreach x,A B,$(if $(filter B,$(x)),B))" " B"\nFLAGS=-DOK\nelse\nFLAGS=-DWRONG\nendif\na.o: a.c\n\t$(CC) $(FLAGS) -c $<'});
  const p=await extractStaticBuildOptions(f.fs,makeEntry,['file:///p/a.c'],{});
  assert.deepEqual(p.units[0].macroActions.map(a=>a.name),['OK']);
});
test('inactive unsupported statements do not poison the selected conditional branch', async () => {
  const f=buildFixture({Makefile:'CC=gcc\nifeq (A,B)\noverride FLAGS=-DWRONG\nelse ifeq "A" "A"\nFLAGS=-DOK\nendif\na.o: a.c\n\t$(CC) $(FLAGS) -c $<'});
  const p=await extractStaticBuildOptions(f.fs,makeEntry,['file:///p/a.c'],{});
  assert.equal(p.units[0].status,'resolved');assert.deepEqual(p.units[0].macroActions.map(a=>a.name),['OK']);
});
test('computed variables retain cycles and foreach retains evaluation limits', async () => {
  for(const expression of ['$(FLAGS_$(MODE))','$(foreach x,'+'a '.repeat(10_000)+',$(foreach y,A B C D E,-D$(x)$(y)))']) {
    const f=buildFixture({Makefile:`CC=gcc\nMODE=A\nFLAGS_A=$(FLAGS_$(MODE))\nFLAGS=${expression}\na.o: a.c\n\t$(CC) $(FLAGS) -c $<`});
    const p=await extractStaticBuildOptions(f.fs,makeEntry,['file:///p/a.c'],{});
    assert.ok(p.issues.length);assert.equal(p.units.length,0);
  }
});

test('computed assignment names cannot silently drop compile options', async () => {
  const f=buildFixture({Makefile:'CC=gcc\nMODE=A\nFLAGS_$(MODE)=-DSELECTED\na.o: a.c\n\t$(CC) $(FLAGS_A) -c $<'});
  const p=await extractStaticBuildOptions(f.fs,makeEntry,['file:///p/a.c'],{});
  assert.ok(p.units[0]?.macroActions.some(a=>a.name==='SELECTED') || p.units[0]?.status!=='resolved');
});
