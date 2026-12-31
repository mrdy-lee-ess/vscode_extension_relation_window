import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createAnalyzer } from '../src/analyzer';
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
