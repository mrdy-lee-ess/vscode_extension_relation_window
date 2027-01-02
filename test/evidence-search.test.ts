import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createAnalyzer } from '../src/analyzer';
import { contextualizeFacts } from '../src/build-analysis';
import { RelationIndex } from '../src/relations';
import { observationParser } from '../src/source-observations';
import { createEvidenceSearch } from '../src/evidence-search';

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
const uri = 'file:///private/demo/load.c';
const source = [
  '#define LIMIT 8',
  'int count;',
  'int enabled;',
  'void update_count(void) {',
  '  if (enabled) {',
  '    count++;',
  '  }',
  '}',
  'int other;',
  'int value = 0;',
  'int next = 1;'
].join('\n');
function project() {
  const index = new RelationIndex();
  index.update(analyzer.analyze(uri, source));
  return index;
}
const question = 'update_count 에서 count 증가 조건';
const response = (id: number) => JSON.stringify({ s: 'ok', a: 'enabled 조건에서 증가합니다.', q: '', e: [id] });
const startQuestion = 'start command 시작위치 알려줘';
test('evidence opens the moved header macro instead of its argument while details are pending', () => {
  const index = new RelationIndex(), header = 'file:///private/demo/h.h';
  const macro = '#define START_COMMAND(x) bar(x)\n';
  const text = '#include "h.h"\nint other;\nvoid caller(void){\n START_COMMAND(other);\n}';
  for (const f of analyzer.derive([analyzer.analyze(header, macro), analyzer.analyze(uri, text)])) index.update(f);
  index.update(analyzer.analyze(header, '\n' + macro));
  const result = createEvidenceSearch(index, parser, true)('START_COMMAND other');
  const call = result.items.find(item => item.location.uri === uri && item.location.line === 3);
  assert.equal(call?.location.start, text.indexOf('START_COMMAND'));
});
const startUri = 'file:///project/last/control.c';
const startSource = [
  '// 시작 명령',
  'int running;',
  'void start_command(void) {',
  '  running = 1;',
  '}'
].join('\r\n');
function oversizedProject() {
  const index = new RelationIndex();
  const padding = analyzer.analyze('file:///project/first/padding.c', '');
  padding.text = ' '.repeat(20 * 1024 * 1024 + 1);
  index.update(padding);
  index.update(analyzer.analyze(startUri, startSource));
  return index;
}
test('a definition beyond the total text limit retains its real URI, CRLF range and relation', () => {
  const index = oversizedProject();
  const result = createEvidenceSearch(index, parser)(startQuestion);
  const hit = result.items.find(x => x.scope === 'start_command');
  assert.ok(hit, 'expected start_command in the selected evidence');
  assert.equal(result.status, 'local');
  assert.equal(result.scoped, true);
  assert.equal(result.prompt, undefined);
  assert.equal(hit.location.uri, startUri);
  const line = startSource.split('\r\n')[hit.location.line];
  assert.equal(hit.source, line.trim());
  assert.equal(startSource.slice(hit.location.start, hit.location.end), line.slice(hit.location.column));
  assert.equal(index.symbol(hit.relationId!)?.name, 'start_command');
});
test('a 5,034-file index only opens a bounded set of ranked candidates from the active view', () => {
  const index = new RelationIndex();
  const padding = analyzer.analyze('file:///project/padding.c', '');
  const opened = new Set<string>();
  const candidates = ['file:///other/excluded.c', startUri, startUri];
  for (let i = 0; i < 5033; i++) {
    const key = 'file:///project/' + i + '.c';
    if (i >= 5000) candidates.push(key);
    index.update({ ...padding, uri: key, get text() { opened.add(key); return ' '.repeat(4200); } });
  }
  index.update(analyzer.analyze(startUri, startSource));
  const lookup = createEvidenceSearch(index, parser);
  const result = lookup(startQuestion, undefined, candidates);
  assert.ok(result.items.some(x => x.location.uri === startUri));
  assert.equal(result.scoped, true);
  assert.ok(opened.size < 24, 'the selected set exceeded its file budget');
  assert.ok([...opened].every(key => candidates.includes(key)));
});
test('scoped evidence retains the submitted file selection only for that question and revision', () => {
  const index = oversizedProject();
  index.update(analyzer.analyze(uri, source));
  index.update(analyzer.analyze('file:///project/other.c', source.replace('count++;', 'count--;')));
  const lookup = createEvidenceSearch(index, parser);
  const local = lookup(question, undefined, [uri]);
  assert.ok(local.items.length && local.items.every(x => x.location.uri === uri));
  const packet = lookup(question, []);
  assert.deepEqual(packet.sources, [uri]);
  assert.equal(packet.scoped, true);
  const { groups } = JSON.parse(packet.prompt!.slice(packet.prompt!.indexOf('{"question"')));
  const [id] = groups.flatMap((g: any[]) => g[2]).find((r: any[]) => r[1] === 'count++;');
  assert.equal(lookup(question, [response(id)], ['file:///project/other.c']).answer, undefined);
  const answer = lookup(question, [response(id)]);
  assert.equal(answer.status, 'supported');
  assert.equal(answer.scoped, true);
  assert.ok(answer.items.every(x => x.location.uri === uri));
  const changed = lookup(startQuestion, [], [startUri]);
  assert.deepEqual(changed.sources, [startUri]);
  assert.ok(changed.prompt?.includes('running = 1;') && !changed.prompt.includes('count++'));
  assert.equal(lookup(question, [response(id)], [uri]).answer, undefined, 'stale reply from prior question');
  const absent = lookup(startQuestion, [], []);
  assert.deepEqual(absent.items, []);
  assert.equal(absent.prompt, undefined);
  assert.equal(absent.status, 'local');
  index.update(analyzer.analyze(startUri, 'int replacement;'));
  assert.equal(lookup(startQuestion, [response(id)]).answer, undefined);
  assert.equal(lookup(startQuestion, []).prompt, undefined);
});
test('a ranked source URI can resolve to an active build context without exposing its internal key', () => {
  const index = oversizedProject();
  const key = 'unit-a#load';
  index.update(contextualizeFacts(analyzer.analyze(uri, source), {
    profileId: 'p', unitId: 'a', key,
    prepared: { key, uri, text: source, maskedText: source, entryEnvironmentFingerprint: '',
      inactive: [], timeline: [], resolvedIncludes: [] }
  }));
  const lookup = createEvidenceSearch(index, parser);
  const packet = lookup(question, [], [uri]);
  assert.deepEqual(packet.sources, [uri]);
  assert.ok(packet.prompt && !packet.prompt.includes(key));
  assert.ok(packet.items.length && packet.items.every(x => x.location.context === key && x.location.uri === uri));
});
test('files outside the source budget cannot crowd out smaller matches or produce an AI packet', () => {
  const index = oversizedProject();
  const largeUri = 'file:///project/wide.c';
  const large = analyzer.analyze(largeUri, startSource);
  large.text += ' '.repeat(2 * 1024 * 1024);
  index.update(large);
  const lookup = createEvidenceSearch(index, parser);
  const both = lookup(startQuestion, [], [largeUri, startUri]);
  assert.deepEqual(both.sources, [startUri]);
  const onlyLarge = lookup('start_command', [], [largeUri]);
  assert.equal(onlyLarge.status, 'limited');
  assert.equal(onlyLarge.scoped, true);
  assert.equal(onlyLarge.prompt, undefined);
  assert.deepEqual(onlyLarge.items, []);
});
test('local candidates do not prepare a send. A cited increment gains its guard from the same function', () => {
  const index = project(),
    search = createEvidenceSearch(index, parser);
  const first = search(question);
  assert.ok(first.items.length && first.items.length <= 3);
  assert.equal(first.prompt, undefined);
  const packet = search(question, []);
  assert.ok(packet.prompt && !packet.prompt.includes('/private/'));
  assert.deepEqual(packet.sources, [uri]);
  const groups = JSON.parse(packet.prompt.slice(packet.prompt.indexOf('{"question"'))).groups;
  const line = groups.flatMap((group: any[]) => group[2]).find((row: any[]) => row[1] === 'count++;');
  assert.ok(line);
  const result = search(question, [response(line[0])]);
  assert.equal(result.status, 'supported');
  assert.ok(result.items.some((x) => x.location.line === 4 && x.local));
  assert.ok(result.items.some((x) => x.location.line === 5));
  for (const row of result.items) {
    assert.equal(row.source, source.split('\n')[row.location.line].trim());
    assert.equal(row.location.uri, uri);
  }
});
test('no claim survives unoffered IDs, empty results, or a changed revision', () => {
  const index = project(),
    search = createEvidenceSearch(index, parser);
  const bad = search(question, [response(9000), response(9000)]);
  assert.notEqual(bad.status, 'supported');
  assert.ok(!bad.prompt && !bad.answer?.includes('enabled'));
  assert.throws(() => search(question, ['{}']));
  index.update(analyzer.analyze(uri, 'int replacement;'));
  assert.ok(!search(question, []).prompt);
  const empty = createEvidenceSearch(new RelationIndex(), parser);
  assert.equal(empty(question, []).prompt, undefined);
});
test('a model can request one bounded expansion with additional evidence only', () => {
  const index = project();
  index.update(
    analyzer.analyze('file:///private/demo/extra.h', '#define CRITICAL_PULSE 42\n#define FOO 1\n#define ALT 2\n')
  );
  const search = createEvidenceSearch(index, parser);
  const more = JSON.stringify({ s: 'part', a: '', e: [], q: 'CRITICAL_PULSE' });
  const next = search(question, [more]);
  assert.ok(next.prompt?.includes('CRITICAL_PULSE'));
  assert.equal(search(question, [more, more]).prompt, undefined);
});
test('a cold scan and a cache restore rank equal matches in the same order', () => {
  const query = (files: string[]) => {
    const index = new RelationIndex();
    for (const file of files) index.update(analyzer.analyze('file:///demo/' + file, source));
    return createEvidenceSearch(index, parser)(question, []);
  };
  assert.deepEqual(query(['b.c', 'a.c']), query(['a.c', 'b.c']));
});
test('known inactive assignments cannot enter a prompt or a local candidate', () => {
  const index = new RelationIndex();
  const text = source.replace('    count++;', '    count = EXCLUDED_VALUE;\n    count++;');
  const start = text.indexOf('    count =');
  const file = analyzer.analyze(uri, text);
  file.inactive = [{ start, end: text.indexOf('\n', start) }];
  index.update(file);
  const search = createEvidenceSearch(index, parser);
  const packet = search(question, []);
  assert.ok(packet.prompt?.includes('count++'));
  assert.ok(!packet.prompt?.includes('EXCLUDED_VALUE'));
  assert.ok(search('EXCLUDED_VALUE').items.every((row) => !row.code.includes('EXCLUDED_VALUE')));
});
test('an inactive span ending after #endif cannot leak its guard into a later statement', () => {
  const index = new RelationIndex();
  const text = '#if 0\n#define LOST_VALUE 1\n#endif\n' + source;
  const file = analyzer.analyze(uri, text);
  file.inactive = [{ start: text.indexOf('#define LOST'), end: text.indexOf('#define LIMIT') }];
  index.update(file);
  const packet = createEvidenceSearch(index, parser)(question, []);
  assert.ok(packet.prompt?.includes('count++'));
  assert.ok(!packet.prompt?.includes('#if 0'));
});
test('clicking a guard starts on an actual symbol so the existing Relation follower can track it', () => {
  const index = project(),
    search = createEvidenceSearch(index, parser);
  const packet = search(question, []);
  const groups = JSON.parse(packet.prompt!.slice(packet.prompt!.indexOf('{"question"'))).groups;
  const [id] = groups.flatMap((g: any[]) => g[2]).find((r: any[]) => r[1] === 'count++;');
  const result = search(question, [response(id)]);
  const guard = result.items.find((x) => x.local)!;
  assert.equal(index.selectionAt(uri, guard.location.start).candidates[0]?.name, 'enabled');
});
test('nested build guards have unique source links without replacing any of the three main hits', () => {
  const index = new RelationIndex();
  const text = source
    .replace('  if (enabled) {', '#if defined(KEEP)\n#if WATCH_COUNT\n  if (enabled) {')
    .replace('  }', '  }\n#endif\n#endif');
  index.update(analyzer.analyze(uri, text));
  const search = createEvidenceSearch(index, parser);
  const packet = search(question, []);
  const groups = JSON.parse(packet.prompt!.slice(packet.prompt!.indexOf('{"question"'))).groups;
  const [id] = groups.flatMap((g: any[]) => g[2]).find((r: any[]) => r[1] === 'count++;');
  for (const result of [search(question), search(question, [response(id)])]) {
    assert.ok(result.items.some((x) => x.code.includes('count++')));
    assert.deepEqual(
      result.directives?.map((x) => [x.location.line, x.source]),
      [
        [5, '#if WATCH_COUNT'],
        [4, '#if defined(KEEP)']
      ]
    );
    assert.ok(result.directives?.every((x) => x.location.uri === uri));
  }
});
test('local suggestions include statements inside a matching function when only its name matches', () => {
  const index = new RelationIndex();
  index.update(
    analyzer.analyze(
      uri,
      [
        'int reading, saved, position;',
        'void debug_log(void) {',
        '  int buffer_read = 0;',
        '  int buffer_get = 1;',
        '  int buffer_read_total = buffer_read + buffer_get;',
        '  int buffer_read_count = buffer_read_total;',
        '}',
        'int buffer_read(void) {',
        '  saved = reading;',
        '  position++;',
        '  return saved;',
        '}'
      ].join('\n')
    )
  );
  const result = createEvidenceSearch(index, parser)('buffer read 결과를 어디에 저장하는가?');
  assert.ok(result.items.slice(0, 3).some((x) => x.code.includes('saved = reading')));
  assert.ok(!result.prompt);
});
test('a function suggestion keeps existing acronym matches and alternative rows available', () => {
  const index = new RelationIndex();
  index.update(
    analyzer.analyze(
      uri,
      [
        'int value, saved;',
        'void debug_log(void) {',
        '  int buffer_read_ADC = 0;',
        '  int buffer_read_ADC_latest = 1;',
        '  int buffer_read_ADC_total = buffer_read_ADC + buffer_read_ADC_latest;',
        '}',
        'int buffer_read(void) {',
        '  saved = value;',
        '  return saved;',
        '}'
      ].join('\n')
    )
  );
  const result = createEvidenceSearch(index, parser)('ADC buffer read 결과를 어디에 저장하는가?');
  assert.ok(result.items.length > 3);
  assert.ok(result.items.slice(0, 3).every((x) => x.code.includes('ADC')));
  assert.ok(result.items.slice(3).some((x) => x.code.includes('saved = value;')));
  assert.equal(new Set(result.items.map((x) => x.location.start)).size, result.items.length);
});

test('the first request keeps a function found by the preview even under strong lexical competition', () => {
  const index = new RelationIndex();
  index.update(analyzer.analyze(uri, [
    'int buffer_read;',
    ...Array.from({ length: 12 }, (_, i) => [
      'int dma_status_' + i + '(int dma) {',
      '  int dma_status = buffer_read + dma;',
      '  if (dma_status) {',
      '    dma_status++;',
      '  }',
      '  return dma_status;',
      '}'
    ].join('\n')),
  ].join('\n')));
  index.update(analyzer.analyze('file:///private/demo/hooks.c', [
    'int sample, current;',
    'void onStackOverflowHook(void) {',
    '  if (current) {',
    '    sample = current;',
    '    current = 0;',
    '  }',
    '}'
  ].join('\n')));
  const lookup = createEvidenceSearch(index, parser);

  const q = 'buffer_read 스택 오버플로 훅에서 값을 저장해?';
  const visible = lookup(q).items.slice(0, 3);
  assert.ok(visible.some(x => x.scope === 'onStackOverflowHook'), 'missing local anchor');
  const prompt = lookup(q, []).prompt!;
  const { groups } = JSON.parse(prompt.slice(prompt.indexOf('{"question"')));
  for (const hit of visible)
    assert.ok(groups.some(([, scope, rows]: any[]) =>
      scope === hit.scope && rows.some(([, code]: any[]) => code === hit.code)), hit.code);
  assert.ok(prompt.includes('current = 0;'));
  assert.ok(prompt.includes('if (current)'));
  assert.ok(prompt.includes('int dma_status ='));
});

test('a short wrapper found by name keeps the tail of its local implementation and the enclosing guard', () => {
  const index = new RelationIndex();
  const lines = ['int latch, sample;', 'static void commit(int n) {',
    ...Array.from({length: 18}, (_,i) => '  sample += ' + i + ';'),
    '  if (n > 0) {', '    latch = sample;', '  }', '}',
    'void record_fault(void) {', '  commit(1);', '}'];
  index.update(analyzer.analyze(uri, lines.join('\n')));
  const lookup = createEvidenceSearch(index, parser);
  const q = 'record_fault 처리 순서';
  const result = lookup(q, []);
  assert.ok(result.prompt?.includes('commit(1);'));
  assert.ok(result.prompt?.includes('latch = sample;'), 'missing wrapped effect');
  assert.ok(result.prompt?.includes('if (n > 0)'), 'missing condition');
});

test('unknown facts without fresh evidence cannot start a paid second pass', () => {
  const search = createEvidenceSearch(project(), parser);
  for (const q of ['', 'absent_topic']) {
    const reply = JSON.stringify({ s: 'none', a: '', e: [], q });
    const result = search(question, [reply]);
    assert.equal(result.prompt, undefined);
    assert.equal(result.status, 'unknown');
  }
});

for (const same of [true, false]) test('link a preceding flag update to a branch only for the same object: ' + same, () => {
  const index = new RelationIndex();
  const write = (same ? 'dev' : 'other') + '->flags |= mask;';
  index.update(analyzer.analyze(uri, [
    'struct Port { unsigned flags; };',
    'int ready;',
    'void refresh(struct Port *dev, struct Port *other, unsigned mask) {',
    '  ' + write,
    '  /* Check the active mask. */',
    '  if ((dev->flags & 3) != 0) {',
    '    ready = 1;',
    '  }',
    '}'
  ].join('\n')));
  const lookup = createEvidenceSearch(index, parser);
  const q = 'refresh ready 조건';
  const prompt = lookup(q, []).prompt!;
  const packet = JSON.parse(prompt.slice(prompt.indexOf('{"question"')));
  const entries = packet.groups.flatMap((g: any[]) => g[2]);
  const id = (line: string) => entries.find((r: any[]) => r[1] === line)[0];
  const result = lookup(q, [response(id('ready = 1;'))]);
  assert.equal(result.items.some(r => r.local && r.code === write), same);
  assert.equal(packet.conditionUpdates?.includes(id(write)) ?? false, same);
});

test('a long English term can match a known abbreviation in a function name with the same action', () => {
  const index = new RelationIndex();
  index.update(analyzer.analyze(uri, [
    'int pos, buffer_read;',
    'void apply_sem_flush(void) {',
    '  pos = 700;',
    '}',
    ...Array.from({ length: 4 }, (_, i) =>
      'int trace_' + i + '(int semaphore_flush) {\n  return buffer_read + semaphore_flush + ' + i + ';\n}')
  ].join('\n')));
  const lookup = createEvidenceSearch(index, parser);
  const q = 'buffer_read 후 semaphore flush 동작';
  assert.ok(lookup(q).items.length, 'local evidence required');
  assert.ok(lookup(q, []).prompt?.includes('pos = 700;'), 'abbreviated function not included');
});

test('a reply reuses only its own first packet on the same index revision', (t) => {
  const index = project(), lookup = createEvidenceSearch(index, parser);
  const parse = t.mock.method(parser, 'parse');
  const packet = lookup(question, []);
  const { groups } = JSON.parse(packet.prompt!.slice(packet.prompt!.indexOf('{"question"')));
  const id = groups.flatMap((g: any[]) => g[2]).find((r: any[]) => r[1] === 'count++;')[0];
  const calls = parse.mock.callCount();
  assert.ok(calls > 0);
  assert.equal(lookup(question, [response(id)]).status, 'supported');
  assert.equal(parse.mock.callCount(), calls);
  assert.equal(lookup('definitely_unrelated_symbol_xyz', [response(id)]).answer, undefined);
  lookup(question, []);
  index.update(analyzer.analyze(uri, 'int replaced;'));
  assert.equal(lookup(question, [response(id)]).answer, undefined);
});

for (const mode of ['unique', 'redefined', 'opposite']) test('sparse module coverage and local macro definition: '+mode, () => {
  const index = new RelationIndex();
  const noise = Array.from({ length: 100 }, (_, n) =>
    'int unrelated_' + n + '(int x) {\n int orbit_length = x;\n if(x) return -1;\n return ' + n + ';\n}').join('\n');
  index.update(analyzer.analyze(uri, noise));
  index.update(analyzer.analyze('file:///demo/other.c', [
    ...(mode==='opposite' ? ['#if OTHER_CONFIG'] : []),
    '#define FIXED_SPAN (618U)',
    ...(mode==='opposite' ? ['#else'] : []),
    ...(mode==='redefined' ? ['#undef FIXED_SPAN', '#define FIXED_SPAN (430U)'] : []),
    'int orbit_encode(int x) {',
    '  return x + 1;',
    '}',
    'int orbit_decode(int x) {',
    '  if (x & 1) return -81;',
    ...Array.from({length: 14}, (_, i) => '  x += ' + i + ';'),
    '  if (x < 0) return -82;',
    '  x += FIXED_SPAN;',
    '  return x;',
    '}',
    ...(mode==='opposite' ? ['#endif'] : [])
  ].join('\n')));
  const lookup = createEvidenceSearch(index, parser);
  const query = 'orbit로 디코딩할 때 길이가 홀수면 무슨 값을 반환해?';
  const local = lookup(query);
  assert.ok(local.items.length);
  const { prompt } = lookup(query, []);
  assert.ok(prompt && prompt.includes('return -81;') && prompt.includes('return -82;'));
  assert.ok(prompt.includes('x += FIXED_SPAN;'));
  assert.equal(prompt.includes('#define FIXED_SPAN (618U)'), mode==='unique');
  for (const hit of local.items.slice(0,3)) assert.ok(prompt.includes(hit.code));
});

test('direct source includes are distinguished from directives in a header', () => {
  const index = new RelationIndex();
  index.update(analyzer.analyze(uri, '#include "kit/base.h"\n#include <stdio.h>\nint main(void) {return 0;}'));
  index.update(analyzer.analyze('file:///demo/base.h', '#include "kit/inner.h"\n'));
  const lookup = createEvidenceSearch(index, parser);
  const q = 'kit 예제의 include 목록을 알려줘';
  const prompt = lookup(q, []).prompt!;
  const data = JSON.parse(prompt.slice(prompt.indexOf('{"question"')));
  const entries = data.groups.flatMap((g: any[]) => g[2]);
  const id = (text:string) => entries.find((x:any[])=>x[1].includes(text))[0];
  assert.deepEqual(data.sourceIncludes.slice().sort(), [id('base.h'),id('stdio.h')].sort());
  const reply = (a:string, e:number[]) => JSON.stringify({s:'ok', a, e, q:''});
  assert.notEqual(lookup(q,[reply('Both are directly included.',[id('base.h'),id('inner.h')])]).status,'supported');
  assert.equal(lookup(q,[reply('kit/base.h and stdio.h',[id('base.h'),id('stdio.h')])]).status,'supported');
});

test('extra rows unrelated to the requested missing fact do not warrant a paid retry', () => {
  const index = new RelationIndex();
  index.update(analyzer.analyze(uri,Array.from({length:110},(_,i)=>
    'int sensor_get_' + i + '(void) {\n int x = 0;\n if (x) return ' + i + ';\n return -1;\n}').join('\n')));
  const lookup = createEvidenceSearch(index, parser);
  const more = JSON.stringify({s:'none',a:'',e:[],q:'unseen_signal_xyz'});
  assert.equal(!!lookup('sensor get 반환값',[more]).prompt,false);
});

test('a sensitive sibling must not suppress a previously shareable packet', () => {
  const index = new RelationIndex();
  const noise = Array.from({ length: 80 }, (_, n) =>
    'int unrelated_' + n + '(int x) {\n int prism_length = x;\n if (x) return -1;\n return ' + n + ';\n}').join('\n');
  index.update(analyzer.analyze(uri, noise));
  index.update(analyzer.analyze('file:///demo/helpers.c', [
    'int prism_convert(int x) {',
    '  if (x < 0) return -24;',
    '  return x;',
    '}',
    'int prism_internal(void) {',
    '  int password = 0;',
    '  return password;',
    '}'
  ].join('\n')));
  const { prompt } = createEvidenceSearch(index, parser)('prism로 처리할 때 음수는 무슨 값을 반환해?', []);
  assert.ok(prompt && prompt.includes('return -24;'));
  assert.ok(!prompt.includes('password'));
});

for (const shadow of [false, true]) test('verified flag restoration links its earlier write only for the same binding: '+shadow, () => {
  const index = new RelationIndex();
  index.update(analyzer.analyze(uri,[
    'int pending, retry;',
    'void dispatch(void) {',
    '  if (pending) {',
    shadow ? '    int pending;' : '    /* same global */',
    '    pending = 0U;',
    '  }',
    '  if (retry) {',
    '    pending = 1U;',
    '  }',
    '}'
  ].join('\n')));
  const query = 'dispatch pending retry 상태 복원 조건';
  const search = createEvidenceSearch(index, parser);
  const prompt = search(query, []).prompt!;
  const { groups } = JSON.parse(prompt.slice(prompt.indexOf('{"question"')));
  const entries = groups.flatMap((g: any[]) => g[2]);
  const id = entries.find((r: any[]) => r[1] === 'pending = 1U;')[0];
  const result = search(query,[JSON.stringify({s:'ok',e:[id],a:'retry이면 pending을 1로 복원합니다.',q:''})]);
  assert.equal(result.status, 'supported');
  assert.equal(result.items.some((r)=>r.local && r.code.includes('pending = 0U;')), !shadow);
});

test('a verified statement points to the enclosing definition even when its first token is a local', () => {
  const index = project(), lookup = createEvidenceSearch(index, parser);
  const prompt = lookup(question, []).prompt!;
  const entries = JSON.parse(prompt.slice(prompt.indexOf('{"question"'))).groups.flatMap((g:any[])=>g[2]);
  const id = entries.find((x:any[])=>x[1]==='count++;')[0];
  const result = lookup(question, [response(id)]);
  const symbol = index.symbols().find(x=>x.name==='update_count' && x.definition)!;
  assert.ok(result.items.length);
  assert.ok(result.items.every(x=>x.relationId===symbol.id));
});

test('a verified macro uses its own indexed definition and an include creates no relation', () => {
  const index = new RelationIndex();
  index.update(analyzer.analyze(uri, '#include "sample.h"\n#define SAMPLE_LIMIT 50\nint sample(void) {return SAMPLE_LIMIT;}\n'+source));
  const lookup = createEvidenceSearch(index, parser);
  for (const [query, code] of [['SAMPLE_LIMIT 매크로 정의','#define'],['sample include 헤더','#include']]) {
    const prompt = lookup(query, []).prompt!;
    const entries = JSON.parse(prompt.slice(prompt.indexOf('{"question"'))).groups.flatMap((g:any[])=>g[2]);
    const id = entries.find((x:any[])=>x[1].startsWith(code))[0];
    const result = lookup(query, [response(id)]);
    const row = result.items.find(x=>x.code.startsWith(code))!;
    const macro = index.symbols().find(x=>x.name==='SAMPLE_LIMIT' && x.kind==='macro' && x.definition)!;
    assert.equal(row.relationId, code==='#define' ? macro.id : undefined);
  }
});
