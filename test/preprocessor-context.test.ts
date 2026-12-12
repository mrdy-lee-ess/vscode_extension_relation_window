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
