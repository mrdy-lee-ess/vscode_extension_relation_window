// Standalone local benchmark. No model, fixture feedback, or accuracy threshold.
// Run from the project root with node --import tsx test/question-evaluation.ts
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createAnalyzer } from '../src/analyzer';
import { createEvidenceSearch } from '../src/evidence-search';
import { locationKey } from '../src/model';
import { runNavigation } from '../src/navigation-query';
import { RelationIndex } from '../src/relations';
import { observationParser } from '../src/source-observations';

const root = path.join(__dirname, 'fixtures/question-evaluation');
// Questions, source locations, expected statements and fixture sources locked before the first search.
const frozen = {
  development: '4443cadbf0fb0ca359a4a644551cab36d339970f57692bc56b4be4208375f62d',
  independent: 'c005d9f9e3642e9cd51b85e09d750e5e9fd3d9d044044e34b94a46d513621047',
  holdout: 'df3442a68396ccc3e28eaf8d059eda273a58b700afbb48fa360e14ea28c91036'
};
type Split = keyof typeof frozen;
const elapsed = (start: number) => Math.round(performance.now() - start);
const forward = (name: string) => name.split(path.sep).join('/');

export function fixture(split: Split) {
  const dir = split === 'independent' ? path.join(__dirname, 'fixtures/question-semantic-blind') : path.join(root, split);
  const files = new Map<string, string>();
  const digest = createHash('sha256');
  const names = readdirSync(dir, { recursive: true, encoding: 'utf8' }).map(forward)
    .filter(name => name.endsWith('.c') || name === 'questions.tsv').sort();
  for (const name of names) {
    const text = readFileSync(path.join(dir, name), 'utf8').replace(/\r\n/g, '\n');
    digest.update(name + '\0' + text + '\0');
    files.set(name, text);
  }
  assert.equal(digest.digest('hex'), frozen[split], split + ' corpus changed');
  const rows = files.get('questions.tsv')!.trimEnd().split('\n');
  files.delete('questions.tsv');
  const locations = new Set<string>();
  const questions = rows.map((row, n) => {
    const [topic, file, line, kind, question, statement] = row.split('\t');
    const id = split + '/' + (n + 1);
    const negative = kind === 'absent' || kind === 'unsupported';
    const expected = negative ? undefined : file + ':' + line;
    if (expected) {
      assert.equal(files.get(file)?.split('\n')[Number(line) - 1]?.trim(), statement, id);
      assert.equal(locations.has(expected), kind === 'paraphrase', id);
      locations.add(expected);
    } else {
      assert.equal(file + line + statement, '-0-', id);
    }
    return { id, topic, kind, question, file, expected };
  });
  assert.equal(files.size, 16);
  assert.equal(questions.length, 100);
  assert.equal(locations.size, 64);
  assert.equal(questions.filter(q => q.expected).length, 80);
  return { split, dir, files, questions };
}

// Virtual, unrelated drivers force the same scoped search as a >256-file workspace.
// No questions or expected answers are derived from these four repeated templates.
export function distractors(split: Split) {
  const modules = split === 'development'
    ? 'cabin tram modem lens kettle keyboard rotor nozzle chute axle dock sled tank airlock tripod cranehook'
    : 'radar tramway planter piano turbine faucet gravel carousel locker compass radiator sorter oxbow tray vent hatch';
  const files = new Map<string, string>();
  for (const device of modules.split(' ')) {
    for (let n = 0; n < 16; n++) {
      const name = device + '_' + n;
      const op = [
        'if (value > 90) return -1;',
        'if (value == 0) ++' + name + '_errors;',
        'if (value & 8) value &= 7;',
        'if (value < 2) return 0;'
      ][n % 4];
      const fn = ['read', 'receive', 'sample', 'refresh'][n % 4];
      files.set('drivers/' + name + '.c', [
        'static unsigned ' + name + '_state;',
        ...(n % 4 === 1 ? ['static unsigned ' + name + '_errors;'] : []),
        'int ' + name + '_' + fn + '(unsigned value) {',
        '    ' + op,
        '    ' + name + '_state = value;',
        '    return 1;',
        '}'
      ].join('\n'));
    }
  }
  return files;
}

type Corpus = ReturnType<typeof fixture>;
type Analyzer = Awaited<ReturnType<typeof createAnalyzer>>;
type Parser = Awaited<ReturnType<typeof observationParser>>;

function evaluate({ split, dir, files, questions }: Corpus, analyzer: Analyzer, parser: Parser) {
  const start = performance.now();
  const sources = new Map([...files, ...distractors(split)]);
  const uri = (file: string) => pathToFileURL(path.join(dir, file)).href;
  const relative = (url: string) => forward(path.relative(dir, fileURLToPath(url)));
  const index = new RelationIndex();
  const parsed = [...sources.keys()].sort().map(name => analyzer.analyze(uri(name), sources.get(name)!));
  for (const file of analyzer.derive(parsed)) index.update(file);
  assert.equal(index.files.size, 272);
  const search = createEvidenceSearch(index, parser);
  const indexMs = elapsed(start);
  const begun = performance.now();
  const results = questions.map(({ question, ...q }) => {
    const { hits } = runNavigation(index, { kind: 'question', question, symbolsOnly: false });
    const candidates = [...new Set(hits.map(hit => locationKey(hit.location)))];
    const result = search(question, undefined, candidates);
    assert.equal(result.scoped, true, q.id + ' did not exercise scoped search');
    assert.equal(result.prompt, undefined);
    const evidence = result.items.map(({ location }) => relative(location.uri) + ':' + (location.line + 1));
    const rank = q.expected ? evidence.indexOf(q.expected) + 1 : 0;
    const offered = candidates.map(relative);
    return { ...q, question, offered, evidence, rank, status: result.status,
      claimed: result.status === 'supported' && !!result.answer };
  });
  const searchMs = elapsed(begun);
  const positives = results.filter(r => r.expected);
  const negatives = results.filter(r => !r.expected);
  type Rows = typeof results;
  function score(rows: Rows) {
    return {
      n: rows.length,
      fileOffered: rows.filter(r => r.offered.includes(r.file)).length,
      first: rows.filter(r => r.rank === 1).length,
      top3: rows.filter(r => r.rank > 0 && r.rank <= 3).length,
      empty: rows.filter(r => !r.evidence.length).length
    };
  }
  function abstention(rows: Rows) {
    return {
      n: rows.length,
      empty: rows.filter(r => !r.evidence.length).length,
      noSymbolsOrEvidence: rows.filter(r => !r.offered.length && !r.evidence.length).length,
      returnedEvidence: rows.filter(r => r.evidence.length).length
    };
  }
  const claims = results.filter(r => r.claimed);
  const missingSupport = claims.filter(r => !r.rank).length;
  const metrics = {
    split, digest: frozen[split], files: index.files.size, indexMs, searchMs,
    all: score(positives),
    unique: score(positives.filter(r => r.kind !== 'paraphrase')),
    identifiers: score(positives.filter(r => r.kind === 'identifier')),
    variants: score(positives.filter(r => r.kind === 'paraphrase')),
    koreanOrMixed: score(positives.filter(r => /[가-힣]/.test(r.question))),
    koreanOnly: score(positives.filter(r => !/[a-zA-Z]/.test(r.question))),
    english: score(positives.filter(r => !/[가-힣]/.test(r.question))),
    negatives: abstention(negatives),
    missingOperation: abstention(negatives.filter(r => r.kind === 'unsupported')),
    absentTopic: abstention(negatives.filter(r => r.kind === 'absent')),
    missesOutsideTop3: {
      fileNotOffered: positives.filter(r => !r.offered.includes(r.file)).length,
      offeredButEmpty: positives.filter(r => r.offered.includes(r.file) && !r.evidence.length).length,
      offeredButMissed: positives.filter(r => r.offered.includes(r.file) && r.evidence.length &&
        (!r.rank || r.rank > 3)).length
    },
    wrongNonemptyFirst: positives.filter(r => r.evidence.length && r.rank !== 1).length,
    supportedClaims: claims.length,
    unsupportedByExpectedLocation: missingSupport,
    unsupportedClaimRate: claims.length ? missingSupport / claims.length : null,
    statuses: Object.fromEntries([...new Set(results.map(r => r.status))].map(status =>
      [status, results.filter(r => r.status === status).length]))
  };
  return { metrics, results };
}

async function main() {
  const started = performance.now();
  const corpora = [fixture('development'), fixture('holdout')];
  assert.equal(new Set(corpora.flatMap(c => c.questions.map(q => q.question))).size, 200);
  assert.equal(new Set(corpora.flatMap(c => c.questions.filter(q => q.expected).map(q => q.topic))).size, 16);
  const wasm: [string, string] = [
    path.resolve('node_modules/web-tree-sitter/web-tree-sitter.wasm'),
    path.resolve('node_modules/tree-sitter-c/tree-sitter-c.wasm')
  ];
  const analyzer = await createAnalyzer(...wasm);
  const parser = await observationParser(...wasm);
  const reports = corpora.map(c => evaluate(c, analyzer, parser));
  console.log(JSON.stringify({ totalMs: elapsed(started), reports: process.argv.includes('--details')
    ? reports : reports.map(r => r.metrics) }, null, 2));
}
if (require.main === module) void main().catch(error => { console.error(error); process.exitCode = 1; });
