import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeCompileContext } from '../src/build-context';
import { maskInactive, preparePreprocessorContext } from '../src/preprocessor-context';
import { AnalysisWorkBudget } from '../src/analysis-budget';
import { buildFixture } from './build-fixtures';

async function prepare(text: string, args: string[] = [], files: Record<string, string> = {}, allowed: (uri: string) => boolean = () => true) {
  const f = buildFixture(files);
  const unit = await normalizeCompileContext({ profileId: 'A', sourceUri: 'file:///p/a.c', cwdUri: 'file:///p', argv: ['gcc', ...args, '-c', 'a.c'], dialect: 'posix', evidence: [] }, f.fs);
  const result = await preparePreprocessorContext(unit, f.fs, text, { workBudget: new AnalysisWorkBudget(), eligibleHeader: allowed });
  return { ...f, result };
}
test('inactive masks preserve UTF-16 offsets and CRLF', () => {
  const text = 'a😀\r\nwrong();\r\nz';
  const masked = maskInactive(text, [{ start: 5, end: 15 }]);
  assert.equal(masked.length, text.length); assert.equal(masked.slice(0, 5), text.slice(0, 5));
  assert.equal(masked.indexOf('z'), text.indexOf('z'));
  assert.ok(!masked.includes('wrong'));
});
test('directive rewrites and inactive ranges share source offsets, including spliced lines', () => {
  const text = '#if OPT \\\r\n && X\r\nvoid wrong(){}\r\n#endif\r\nint tail;';
  const body = text.indexOf('void');
  const masked = maskInactive(text, [{ start: body, end: text.indexOf('#endif') }], [{ start: 0, end: body, value: '#if 0' }]);
  assert.ok(masked.startsWith('#if 0') && !masked.includes('wrong'));
  assert.equal(masked.indexOf('tail'), text.indexOf('tail'));
  assert.equal(masked.indexOf('\r\n'), text.indexOf('\r\n'));
});
test('defined zero, source redefine and undef use the environment at each position', async () => {
  const source = '#ifdef FLAG\nvoid defined_zero(){}\n#endif\n#if FLAG\nvoid wrong(){}\n#endif\n#undef FLAG\n#define FLAG 1\n#if FLAG\nvoid active(){}\n#endif';
  const { result } = await prepare(source, ['-DFLAG=0']);
  const masked = result.occurrences.at(-1)!.maskedText;
  assert.ok(masked.includes('defined_zero')); assert.ok(!masked.includes('wrong'));
  assert.ok(masked.includes('void active')); assert.equal(masked.length, source.length);
});
test('unknown builtins and unknown conditional redefinitions remain uncertain', async () => {
  const text = '#define X 0\n#if __UNKNOWN__\n#undef X\n#define X 1\n#endif\n#if X\nvoid yes(){}\n#else\nvoid no(){}\n#endif';
  const { result } = await prepare(text);
  const masked = result.occurrences.at(-1)!.maskedText;
  assert.ok(masked.includes('void yes')); assert.ok(masked.includes('void no'));
});
test('merging conditional branches does not serialize unchanged macro definitions per branch', async t => {
  const definitions = Array.from({ length: 64 }, (_, n) => '#define STABLE_' + n + ' 1').join('\n');
  const choices = Array.from({ length: 16 }, (_, n) => `#if UNKNOWN_${n}\n#define OPTION_${n} 0\n#else\n#undef OPTION_${n}\n#endif`).join('\n');
  const text = definitions + '\n' + choices +
    '\n#if STABLE_5\nvoid retained(){}\n#else\nvoid discarded(){}\n#endif' +
    '\n#ifdef OPTION_4\nvoid yes(){}\n#else\nvoid no(){}\n#endif';
  const stringify = JSON.stringify;
  let serialized = 0;
  t.mock.method(JSON, 'stringify', (...args: Parameters<typeof stringify>) => {
    const result = stringify(...args);
    if (result?.includes('STABLE_')) serialized++;
    return result;
  });
  const { result } = await prepare(text);
  const masked = result.occurrences[0].maskedText;
  assert.ok(masked.includes('retained') && !masked.includes('discarded'));
  assert.ok(masked.includes('void yes') && masked.includes('void no'));
  assert.ok(serialized < 16, `serialized stable definitions ${serialized} times`);
});
test('include search order and returned header defines affect following source', async () => {
  const { result } = await prepare('#include "config.h"\n#if MODE==1\nvoid yes(){}\n#else\nvoid wrong(){}\n#endif', ['-Ione', '-Itwo'],
    { 'one/config.h': '#define MODE 1', 'two/config.h': '#define MODE 2' });
  assert.equal(result.occurrences.length, 2);
  assert.equal(result.occurrences[0].uri, 'file:///p/one/config.h');
  assert.ok(!result.occurrences.at(-1)!.maskedText.includes('wrong'));
  assert.ok(result.missingCandidates.includes('file:///p/config.h'));
});
test('repeated includes share stable inherited events but keep context and redefinitions separate', async () => {
  const { result } = await prepare('#define STABLE 1\n#define FLAG 1\n#include "config.h"\n#undef FLAG\n#include "config.h"', [], {
    'config.h': '#if FLAG\n#define ACTIVE 1\n#else\n#define INACTIVE 1\n#endif'
  });
  const [first, second] = result.occurrences;
  assert.notEqual(first.key, second.key);
  assert.equal(first.timeline[0], second.timeline[0]);
  assert.equal(first.timeline[1].value.kind, 'define');
  assert.equal(second.timeline[1].value.kind, 'undef');
  assert.ok(first.maskedText.includes('define ACTIVE') && !first.maskedText.includes('define INACTIVE'));
  assert.ok(second.maskedText.includes('define INACTIVE') && !second.maskedText.includes('define ACTIVE'));
  for (const file of [first, second]) {
    const define = file.timeline.find(item => !item.inherited)!.value;
    assert.equal(define.location.context, file.key);
    assert.ok(define.kind === 'define' && define.macro.location.context === file.key);
  }
});
test('nested includes restore branch-local macro changes before testing alternatives', async () => {
  const { result } = await prepare([
    '#define KEEP 1', '#undef NEVER', '#if UNKNOWN', '#include "first.h"',
    '#elif KEEP', '#define SECOND 1', '#else', '#define WRONG 1', '#endif',
    '#ifdef KEEP', 'int on;', '#else', 'int off;', '#endif',
    '#ifdef NEVER', 'int unreachable;', '#endif', '#ifdef SECOND', 'int maybe;', '#endif'
  ].join('\n'), [], { 'first.h': '#if KEEP\n#undef KEEP\n#define ONLY_IN_FIRST 1\n#endif' });
  const main = result.occurrences.at(-1)!;
  assert.ok(main.maskedText.includes('int on;') && main.maskedText.includes('int off;'));
  assert.ok(!main.maskedText.includes('int unreachable;') && !main.maskedText.includes('define WRONG'));
  assert.ok(main.maskedText.includes('int maybe;'));
});
test('excluded header is not read and cannot be skipped in favor of a later matching header', async () => {
  const { result, reads } = await prepare('#include "config.h"\n#if MODE\nvoid yes(){}\n#else\nvoid no(){}\n#endif', ['-Ione', '-Itwo'],
    { 'one/config.h': '#define MODE 1', 'two/config.h': '#define MODE 0' }, uri => !uri.includes('/one/'));
  assert.ok(!reads.includes('file:///p/one/config.h')); assert.ok(!reads.includes('file:///p/two/config.h'));
  assert.ok(result.issues.some(i => i.code === 'header-out-of-scope'));
  assert.ok(result.occurrences.at(-1)!.maskedText.includes('void yes'));
  assert.ok(result.occurrences.at(-1)!.maskedText.includes('void no'));
});
test('a conventional guard prevents repeated definitions even when its initial value is unknown',async()=>{
  const {result}=await prepare('#include "guard.h"\n#include "guard.h"',[],{'guard.h':'#ifndef GUARD_H\n#define GUARD_H\nstatic void guarded(void){}\n#endif'});
  const headers=result.occurrences.filter(file=>file.uri.endsWith('/guard.h'));
  assert.equal(headers.filter(file=>file.maskedText.includes('void guarded')).length,1);
});
test('included macro events reuse immutable branch paths within an arm and keep alternatives separate', async () => {
  const { result } = await prepare('#if OUTER\n#include "config.h"\n#endif', [], {
    'config.h': '#if INNER\n#define A 1\n#define B 2\n#else\n#define C 3\n#endif'
  });
  const [a, b, c] = result.occurrences.at(-1)!.timeline.map(item => item.value);
  assert.deepEqual(a.conditions, ['#if OUTER', '#if INNER']);
  assert.deepEqual(c.conditions, ['#if OUTER', 'else of #if INNER']);
  assert.equal(a.conditions, b.conditions);
  assert.equal(a.branches, b.branches);
  assert.notEqual(a.branches, c.branches);
});
test('idirafter cannot bypass unknown compiler default search directories',async()=>{
  const {result,reads}=await prepare('#include <config.h>\n#if MODE\nvoid yes(){}\n#else\nvoid no(){}\n#endif',['-idirafter','after'],{'after/config.h':'#define MODE 1'});
  assert.ok(!reads.includes('file:///p/after/config.h'));
  assert.ok(result.occurrences.at(-1)!.maskedText.includes('void no'));
});
test('angle header names preserve literal spaces',async()=>{
  const {result}=await prepare('#include <a b.h>', ['-Ione'], {'one/a b.h':'#define FOUND 1'});
  assert.ok(result.occurrences.some(file=>file.uri==='file:///p/one/a%20b.h'));
});

test('a conventional include guard prevents recursive and repeated expansion across unavailable includes', async () => {
  const files = {
    'api.h': '#ifndef API_H\n#define API_H\n#include <stdint.h>\n#include "nested.h"\n#include "nested.h"\nvoid api();\n#endif',
    'nested.h': '#ifndef NESTED_H\n#define NESTED_H\n#include "api.h"\nvoid nested();\n#endif'
  };
  const { result } = await prepare('#include "api.h"\n#include "api.h"', [], files);
  for (const name of ['api', 'nested'])
    assert.equal(result.occurrences.filter(o => o.maskedText.includes('void ' + name)).length, 1);
  assert.ok(result.issues.some(x => x.code === 'unresolved-include'));
  assert.ok(!result.issues.some(x => x.code === 'preprocessor-limit'));
  assert.equal(result.occurrences.at(-1)!.resolvedIncludes.length, 2);
});

test('explicit undef, independent conditional arms and unguarded tails retain their own header occurrences', async () => {
  const files = {
    'guard.h': '#ifndef ACTIVE_H\n#define ACTIVE_H\n#include <stdint.h>\nvoid guarded();\n#endif',
    'tail.h': '#ifndef TAIL_H\n#define TAIL_H\n#endif\n#if UNKNOWN\nvoid tail();\n#endif'
  };
  for (const input of ['#include "guard.h"\n#undef ACTIVE_H\n#include "guard.h"',
    '#if SWITCH\n#include "guard.h"\n#else\n#include "guard.h"\n#endif']) {
    const { result } = await prepare(input, [], files);
    assert.equal(result.occurrences.filter(o => o.maskedText.includes('void guarded')).length, 2);
  }
  const { result } = await prepare('#include "tail.h"\n#include "tail.h"', [], files);
  assert.equal(result.occurrences.filter(o => o.maskedText.includes('void tail')).length, 2);
});

test('a guarded include reached via an uncertain parent does not suppress a later configuration', async () => {
  for (const start of ['#ifndef G\n#define G\n', '#pragma once\n']) {
    const files = {
      'parent.h': '#ifndef P\n#define P\n#include "child.h"\n#endif',
      'child.h': start + '#if PICK\nvoid available();\n#else\nvoid fallback();\n#endif' + (start.startsWith('#ifndef') ? '\n#endif' : '')
    };
    const { result } = await prepare('#if UNKNOWN\n#define P\n#endif\n#define PICK 0\n#include "parent.h"\n#undef PICK\n#define PICK 1\n#include "child.h"', [], files);
    assert.ok(result.occurrences.some(o => o.maskedText.includes('void available')));
    assert.ok(result.occurrences.some(o => o.maskedText.includes('void fallback')));
  }
});

test('an indirect conditional undef may invalidate a conventional guard', async () => {
  const { result } = await prepare('#define PICK 0\n#include "g.h"\n#undef PICK\n#define PICK 1\n#include "g.h"', [], {
    'g.h': '#ifndef G\n#define G\n#include "drop.h"\n#if PICK\nvoid available();\n#endif\n#endif',
    'drop.h': '#if UNKNOWN\n#undef G\n#endif'
  });
  assert.ok(result.occurrences.some(o => o.maskedText.includes('void available')));
});

test('speculative include replays cannot starve later headers or other translation units', async () => {
  const section = '#define SET_X 4\nint member;', tail = 'int final_value;';
  const f = buildFixture({ 'section.h': section, 'tail.h': tail });
  const workBudget = new AnalysisWorkBudget({ functionWork: 3, projectWork: 1000 }, true);
  for (const name of ['a.c', 'b.c']) {
    const unit = await normalizeCompileContext({ profileId: 'A', sourceUri: 'file:///p/' + name, cwdUri: 'file:///p',
      argv: ['gcc', '-c', name], dialect: 'posix', evidence: [] }, f.fs);
    const text = '#include "section.h"\n#if UNKNOWN\n#include "section.h"\n#endif\n#include "section.h"\n#include "tail.h"';
    const result = await preparePreprocessorContext(unit, f.fs, text, {
      workBudget, eligibleHeader: () => true, headerCharacters: name === 'a.c' ? 2 * section.length + tail.length : undefined
    });
    assert.equal(result.issues.filter(issue => issue.code === 'include-alternatives').length, 1);
    assert.ok(!result.issues.some(issue => issue.code === 'automatic-header-limit'));
    assert.equal(result.occurrences.filter(o => o.uri.endsWith('/section.h')).length, 2);
    assert.equal(result.occurrences.filter(o => o.uri.endsWith('/tail.h')).length, 1);
    assert.ok(result.occurrences.at(-1)!.timeline.some(event => event.value.kind === 'include'));
    assert.ok(!result.issues.some(issue => issue.code === 'unresolved-include'));
  }
});

test('a direct include after a possible guarded include is never speculative work', async () => {
  const f = buildFixture({
    'guard.h': '#ifndef G\n#define G\n#if PICK\nvoid final();\n#else\nvoid provisional();\n#endif\n#endif'
  });
  const workBudget = new AnalysisWorkBudget({ functionWork: 3, projectWork: 1000 }, true);
  const unit = await normalizeCompileContext({ profileId: 'A', sourceUri: 'file:///p/main.c', cwdUri: 'file:///p',
    argv: ['gcc', '-c', 'main.c'], dialect: 'posix', evidence: [] }, f.fs);
  const text = '#define PICK 0\n#if UNKNOWN\n#include "guard.h"\n#endif\n#undef PICK\n#define PICK 1\n#include "guard.h"';
  const result = await preparePreprocessorContext(unit, f.fs, text, { workBudget, eligibleHeader: () => true });
  assert.ok(result.occurrences.some(o => o.maskedText.includes('void final')));
  assert.ok(result.occurrences.some(o => o.maskedText.includes('void provisional')));
  assert.ok(!result.issues.some(issue => issue.code === 'include-alternatives'));
});

test('an automatic header budget keeps earlier options but leaves conditions after large headers unresolved',async()=>{
  const f=buildFixture({'large.h':'#undef ENABLED\n'});
  const unit=await normalizeCompileContext({profileId:'A',sourceUri:'file:///p/a.c',cwdUri:'file:///p',
    argv:['gcc','-DENABLED','-c','a.c'],dialect:'posix',evidence:[]},f.fs);
  const text='#ifndef ENABLED\nint wrong;\n#endif\n#include "large.h"\n#ifdef ENABLED\nint one;\n#else\nint two;\n#endif';
  const result=await preparePreprocessorContext(unit,f.fs,text,{workBudget:new AnalysisWorkBudget(),eligibleHeader:()=>true,headerCharacters:4});
  const main=result.occurrences.find(o=>o.uri===unit.sourceUri)!;
  assert.ok(result.issues.some(i=>i.code==='automatic-header-limit'));
  assert.ok(!main.maskedText.includes('wrong') && main.maskedText.includes('one') && main.maskedText.includes('two'));
});

test('an oversized include leaves room for a later header without restoring unknown macros', async () => {
  const cfg = '#define MODE 1\n';
  const f = buildFixture({ 'large.h': '#undef ORIGINAL\n', 'cfg.h': cfg, 'extra.h': '#define B 1\n' });
  const unit = await normalizeCompileContext({ profileId:'A', sourceUri:'file:///p/a.c', cwdUri:'file:///p',
    argv:['gcc','-DORIGINAL','-c','a.c'], dialect:'posix', evidence:[] }, f.fs);
  const text = [
    '#include "large.h"', '#include "cfg.h"', '#if MODE', 'int chosen;', '#else', 'int wrong;', '#endif',
    '#ifdef ORIGINAL', 'int one;', '#else', 'int two;', '#endif', '#include "extra.h"'
  ].join('\n');
  const result = await preparePreprocessorContext(unit, f.fs, text, {
    workBudget:new AnalysisWorkBudget(), eligibleHeader:()=>true, headerCharacters:cfg.length
  });
  const main = result.occurrences.at(-1)!;
  assert.deepEqual(main.resolvedIncludes.map(i=>i.uri), ['file:///p/cfg.h']);
  assert.ok(main.maskedText.includes('chosen') && !main.maskedText.includes('wrong'));
  assert.ok(main.maskedText.includes('one') && main.maskedText.includes('two'));
  assert.ok(result.issues.some(i=>i.code==='automatic-header-limit'));
  assert.ok(result.dependencies.some(d=>d.uri.endsWith('/large.h')));
});

test('a skipped guarded or once-only include does not exhaust the automatic header budget', async () => {
  for(const header of ['#pragma once\n#define VALUE 1\n', '#ifndef CFG_H\n#define CFG_H\n#define VALUE 1\n#endif\n']) {
    const f = buildFixture({ 'cfg.h': header });
    const unit = await normalizeCompileContext({ profileId:'A', sourceUri:'file:///p/a.c', cwdUri:'file:///p',
      argv:['gcc','-UCFG_H','-c','a.c'], dialect:'posix', evidence:[] }, f.fs);
    const run = (between:string) => preparePreprocessorContext(unit, f.fs,
      '#include "cfg.h"\n'+between+'#include "cfg.h"\n#if VALUE == 1\nint chosen;\n#else\nint wrong;\n#endif',
      { workBudget:new AnalysisWorkBudget(), eligibleHeader:()=>true, headerCharacters:header.length });
    const result=await run('');
    assert.ok(!result.issues.some(i=>i.code==='automatic-header-limit'));
    assert.ok(!result.occurrences.at(-1)!.maskedText.includes('wrong'));
    if (header.startsWith('#ifndef')) {
      const reopened = await run('#undef CFG_H\n');
      assert.ok(reopened.issues.some(i=>i.code==='automatic-header-limit'));
      assert.ok(reopened.occurrences.at(-1)!.maskedText.includes('wrong'));
    }
  }
});

test('only compiler-confirmed arms are selected across nested conditionals and line continuations',async()=>{
  const f=buildFixture({});
  const unit=await normalizeCompileContext({profileId:'A',sourceUri:'file:///p/a.c',cwdUri:'file:///p',
    dialect:'posix',evidence:[],argv:['gcc','-c','a.c']},f.fs);
  const src='#include "unknown.h"\r\n#if A && \\\r\n B\r\n#if C\r\nint good;\r\n#else\r\nint bad;\r\n#endif\r\n#else\r\nint other;\r\n#endif\r\n';
  const read=async(emitted:number[],text=src)=>(await preparePreprocessorContext(unit,f.fs,text,
    {workBudget:new AnalysisWorkBudget(),eligibleHeader:()=>true,emitted})).occurrences.at(-1)!.maskedText;
  const result=await read([5,5]);
  assert.ok(result.includes('good')&&!result.includes('bad')&&!result.includes('other'));
  assert.equal(result.length,src.length);
  for(const unknown of [await read([5,5,7,7]),await read([5,5,100,100]),await read([5,5],src+'#line 2\n')])
    assert.ok(unknown.includes('good')&&unknown.includes('bad'));
  const empty=await read([6,6],'#if MAYBE\nONLY_MACRO()\n#else\n#define ALT 1\n#endif\nint tail;\n');
  assert.ok(empty.includes('ONLY_MACRO'));
});

test('after a header the small nonnegative integer subset handles standard C suffixes and ignores oversized values',async()=>{
  const r=await prepare('#include "cfg.h"\n#if MODE == 3U && MASK == 0xFFul\nint good;\n#else\nint bad;\n#endif\n#if 0xffffffffU == 1\nint maybe;\n#endif',[],{'cfg.h':'#define MODE 3UL\n#define MASK (255u)\n'});
  const mask=r.result.occurrences.at(-1)!.maskedText;
  assert.ok(mask.includes('good')&&!mask.includes('bad')&&mask.includes('maybe'));
});

test('GCC can return to the same line several times inside an expanded macro',async()=>{
  const {emittedSourceLines}=await import('../src/compiler-lines');
  const output='# 0 "a.c"\n# 1 "<built-in>"\n# 4 "a.c"\nint item =\n# 4 "a.c" 3 4\n7\n# 4 "a.c"\n;\n';
  assert.deepEqual(emittedSourceLines(output,'a.c'),[4,4]);
  assert.equal(emittedSourceLines(output+'# 3 "a.c"\nint z;\n','a.c'),undefined);
});
test('a successful header-only translation unit can exclude an entire optional implementation',async()=>{
  const {emittedSourceLines}=await import('../src/compiler-lines');
  const emitted=emittedSourceLines('# 0 "a.c"\n# 1 "h.h" 1\nint foreign;\n# 2 "a.c" 2\n','a.c');
  const f=buildFixture({});
  const unit=await normalizeCompileContext({profileId:'A',sourceUri:'file:///p/a.c',cwdUri:'file:///p',dialect:'posix',evidence:[],argv:['gcc','-c','a.c']},f.fs);
  const text='#include "h.h"\n#if OPT\nint filtered;\n#endif\n#if A\n#define NEVER_GUESS 2\n#endif\n';
  const result=await preparePreprocessorContext(unit,f.fs,text,{workBudget:new AnalysisWorkBudget(),eligibleHeader:()=>true,emitted});
  const mask=result.occurrences.at(-1)!.maskedText;
  assert.ok(!mask.includes('filtered')&&mask.includes('NEVER_GUESS'));
  assert.equal(emittedSourceLines('# 0 "a.c"\n','a.c'),undefined);
});

test('indented GCC file markers do not attribute header declarations to the C file',async()=>{
  const {emittedSourceLines}=await import('../src/compiler-lines');
  const pp='# 0 "a.c"\n# 1 "a.c"\n\t# 1 "other.h" 1\nint from_h;\n # 5 "a.c" 2\nint from_c;\n';
  assert.deepEqual(emittedSourceLines(pp,'a.c'),[5,5]);
});

test('GCC can resolve a statement opposite a directive-only arm but not an empty macro argument',async()=>{
  const f=buildFixture({});
  const unit=await normalizeCompileContext({profileId:'A',sourceUri:'file:///p/a.c',cwdUri:'file:///p',dialect:'posix',evidence:[],argv:['gcc','-c','a.c']},f.fs);
  const source='#if A\nint gone;\n#else\n#define ENABLED 1\n#endif\n#if B\nDROP(x;)\n#else\n#define NONE\n#endif\nint last;\n';
  const result=await preparePreprocessorContext(unit,f.fs,source,{workBudget:new AnalysisWorkBudget(),eligibleHeader:()=>true,emitted:[11,11]});
  const text=result.occurrences.at(-1)!.maskedText;
  assert.ok(!text.includes('int gone')&&text.includes('ENABLED')&&text.includes('DROP'));
});

test('compiler evidence distinguishes standalone labels from discardable macro arguments',async()=>{
  const f=buildFixture({});
  const unit=await normalizeCompileContext({profileId:'A',sourceUri:'file:///p/a.c',cwdUri:'file:///p',
    dialect:'posix',evidence:[],argv:['gcc','-c','a.c']},f.fs);
  const source='void run(int n){ switch(n){\n#if A\ncase VALUE:\n#endif\n#if B\nnext:\n#endif\n#if C\nlive:\n#endif\n#if D\nDROP(unused:)\n#endif\nbreak; }}\n';
  const result=await preparePreprocessorContext(unit,f.fs,source,{workBudget:new AnalysisWorkBudget(),
    eligibleHeader:()=>true,emitted:[1,1,9,9,14,14]});
  const text=result.occurrences.at(-1)!.maskedText;
  assert.ok(!text.includes('case VALUE:')&&!text.includes('next:'));
  assert.ok(text.includes('live:')&&text.includes('DROP(unused:)'));
});

test('an initializer outside a macro cannot vanish like an empty replacement list',async()=>{
  const f=buildFixture({});
  const unit=await normalizeCompileContext({profileId:'A',sourceUri:'file:///p/a.c',cwdUri:'file:///p',
    dialect:'posix',evidence:[],argv:['gcc','-c','a.c']},f.fs);
  const source='int a[]={\n#if A\n{1,2},\n#endif\n0};\nF(\n#if B\n{3,4},\n#endif\n0);\n';
  const result=await preparePreprocessorContext(unit,f.fs,source,{workBudget:new AnalysisWorkBudget(),eligibleHeader:()=>true,emitted:[1,1,5,5,10,10]});
  const text=result.occurrences.at(-1)!.maskedText;
  assert.ok(!text.includes('{1,2}')&&text.includes('{3,4}'));
});

test('compatible definitions in alternate header paths retain their value without GCC output',async()=>{
  const header='#if BOARD\n#define CHANNELS 4U\n#define MODE 1\n#else\n#define CHANNELS 4U\n#define MODE 2\n#endif\n';
  const src='#include "settings.h"\n#if CHANNELS == 4\nint keep;\n#else\nint false_alarm;\n#endif\n#ifdef MODE\nint defined_ok;\n#else\nint undefined_wrong;\n#endif\n#if MODE == 2\nint maybe;\n#else\nint other;\n#endif';
  const text=(await prepare(src,[],{'settings.h':header})).result.occurrences.at(-1)!.maskedText;
  assert.ok(text.includes('keep')&&!text.includes('false_alarm'));
  assert.ok(text.includes('defined_ok')&&!text.includes('undefined_wrong'));
  assert.ok(text.includes('maybe')&&text.includes('other'));
});

test('an ambiguous macro cannot be promoted to defined when a header can undefine it',async()=>{
  const src='#include "settings.h"\n#ifdef SELECT\nint maybe;\n#else\nint other;\n#endif';
  for(const alternative of ['#undef SELECT','#include <unknown.h>','']) {
    const text=(await prepare(src,[],{'settings.h':'#if BOARD\n#define SELECT 1\n#else\n'+alternative+'\n#endif\n'})).result.occurrences.at(-1)!.maskedText;
    assert.ok(text.includes('maybe')&&text.includes('other'));
  }
});

test('defaulted and explicitly cleared header switches preserve definedness, not a guessed value',async()=>{
  const header='#ifndef LEVEL\n#define LEVEL 3\n#endif\n#ifdef OLD\n#undef OLD\n#endif\n';
  const source='#include "settings.h"\n#ifndef LEVEL\nint missing;\n#endif\n#ifdef OLD\nint gone;\n#endif\n#if LEVEL == 3\nint either;\n#else\nint other;\n#endif';
  const text=(await prepare(source,[],{'settings.h':header})).result.occurrences.at(-1)!.maskedText;
  assert.ok(!text.includes('missing')&&!text.includes('gone'));
  assert.ok(text.includes('either')&&text.includes('other'));
  const optional=(await prepare(source,[],{'settings.h':'#if UNKNOWN\n'+header+'#endif\n'})).result.occurrences.at(-1)!.maskedText;
  assert.ok(optional.includes('missing')&&optional.includes('gone'));
});
