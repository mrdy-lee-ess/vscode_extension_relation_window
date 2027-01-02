const spelling = require('./header.cjs');
// A query and the existing build index are the only ranking inputs.
function points(q, code, guard) {
  let v = 0;
  if (/포인터|주소/.test(q) && /=[^;]*&[A-Za-z_]/.test(code)) v += 5;
  if (/전처리|빌드|컴파일/.test(q) && guard) v += 1.9;
  if (/줄이|줄어|감소|차감/.test(q) && /--|-=/.test(code)) v += 5;
  if (/늘리|늘어|증가/.test(q) && /\+\+|\+=/.test(code)) v += 4;
  if (/분기|횟수|비교|조건|언제|이면|따라/.test(q) && /\bif\s*\(/.test(code)) v += 1.4;
  if (/횟수|간격|주기/.test(q) && /%\s*\d/.test(code)) v += 3;
  if (/반복|루프/.test(q) && /\b(while|for)\s*\(/.test(code)) v += 2;
  if (/복원|해제/.test(q) && /restore|unlock|disable|clear|release/i.test(code)) v += 2.3;
  if (/비트|마스크|레지스터/.test(q) && /<<|[|&]=|\s[|&]\s/.test(code)) v += 1.4;
  if (/반환|돌려/.test(q) && /\breturn\s+/.test(code)) v += 2;
  if (/입력|선언|원본|어디서/.test(q) && /\b(u?int\d+_t|char|int|long|bool)\b/.test(code)) v += 1;
  return v;
}
const { create: baseline } = require('./local.cjs');
const extraWords = {
  스냅샷: 'snapshot',
  캡처: 'capture',
  백업: 'backup',
  복구: 'restore recovery',
  비어: 'empty null',
  보정: 'calibration calibrate correction',
  측정: 'measure measurement',
  객체: 'object',
  표준입출력: 'stdio',
  입출력: 'stdio io',
  라이브러리: 'lib',
  표준: 'std',
  표준라이브러리: 'stdlib',
  수정버전: 'revision patch',
  주버전: 'major',
  부버전: 'minor',
  순서: 'order',
  패널: 'panel',
  비교기: 'comparator',
  패킷: 'packet',
  채널: 'channel',
  응답: 'response reply',
  준비: 'init ready',
  전원: 'power',
  소켓: 'socket',
  프로토콜: 'protocol',
  반영: 'apply',
  해상도: 'resolution',
  선택: 'select',
  환경: 'environment env',
  큐: 'queue',
  덮어: 'overwrite',
  노드: 'node',
  샘플: 'sample',
  주파수: 'frequency freq',
  상태: 'state status',
  인스턴스: 'instance',
  완료: 'complete done',
  응답시간: 'latency',
  복원: 'restore unlock',
  해제: 'clear release disable',
  잠금: 'lock',
  설정: 'config cfg',
  프로파일: 'profiling profile',
  계산: 'calc compute',
  초기: 'init',
  복사: 'copy',
  총: 'total',
  시각: 'time',
  만료: 'expiration expired',
  소유: 'owner',
  프로세스: 'process',
  하트비트: 'heartbeat',
  비상: 'emergency',
  멀티코어: 'multicore',
  개행: 'printf print',
  메시지: 'msg message',
  기본: 'default',
  성공: 'success ok',
  통계: 'stat count',
  읽: 'read get',
  가져: 'get',
  진입: 'entry',
  반복: 'loop',
  간격: 'interval period',
  유효: 'valid',
  주기: 'period interval',
  알림: 'notify',
  재시도: 'retry',
  종료: 'end exit',
  검사: 'check',
  합계: 'total sum',
  갯수: 'num count',
  빈도: 'frequency freq',
  할당: 'alloc',
  등록: 'register',
  출력: 'print printf',
  비우: 'clear empty flush',
  설정값: 'setting config',
  불일치: 'mismatch',
  대상: 'target dest',
  정상: 'normal',
  활성화: 'enable',
  비활성: 'disable',
  우선: 'priority prio',
  모드: 'mode',
  틱: 'ticks tick',
  생성: 'create',
  콜백: 'cb callback',
  임계: 'threshold',
  갱신: 'update',
  기준: 'base',
  인터럽트: 'interrupt irq',
  드라이버: 'driver',
  중지: 'stop disable',
  사용자: 'user',
  제거: 'remove delete',
  레벨: 'level',
  대입: 'set',
  결과: 'result',
  마지막: 'last',
  최초: 'first',
  반환: 'return',
  제한: 'limit',
  전달: 'send',
  경로: 'route path',
  다음: 'next',
  차이: 'diff',
  초과: 'over',
  카운트: 'cnt count',
  충돌: 'collision',
  누적: 'acc sum',
  감소: 'dec',
  증가: 'inc',
  개수: 'count num',
  최대: 'max',
  메모리: 'mem memory',
  비교: 'compare cmp',
  가드: 'guard',
  소스: 'source src',
  변환: 'convert',
  실패: 'fail error',
  입력: 'input',
  범위: 'range',
  검출: 'detect',
  실행: 'run',
  태스크: 'task thread',
  포맷: 'format fmt',
  숫자: 'number',
  시작: 'start init',
  전환: 'switch',
  대기: 'wait',
  종류: 'type',
  지원: 'support',
  클럭: 'clock',
  재부팅: 'reboot reset',
  통신: 'comm',
  주소: 'addr',
  일치: 'match',
  무효: 'invalid',
  주변: 'peripheral',
  공유: 'shared',
  반복문: 'while for'
};
const unique = (a) => [...new Set(a)];
const matches = (a, b) => a.file === b.file && a.line === b.line;
const lex = (x) => x.match(/\b[A-Za-z_]\w*\b/g) || [];
const symbols = (r) =>
  new Set(
    lex(r.code).filter(
      (s) => s.length > 2 && !/^(?:int|char|unsigned|void|return|while|else|const|true|false|define|u?int\d+_t)$/i.test(s)
    )
  );
function plain(r) {
  const { file, line, end, code, scope, kind, pp, macro } = r;
  return { file, line, end, code, scope, kind, pp, macro };
}
// A function name may match the question while none of its statements repeat it.
// Keep the strongest lexical hit and move displaced alternatives below the fold.
function previewFor(q, seed, functions, files) {
  const original = seed.preview;
  if (original.some((r) => r.kind === 'include' || r.macro)) return original;
  const alternatives = [];
  const build = /#\s*if|컴파일|빌드|전처리/.test(q);
  for (const fn of new Set(functions)) {
    const file = files.get(fn.uri);
    if (!build && original.some((r) => r.file === file.rows[0].file && r.scope === fn.name)) continue;
    const body = file.rows.filter(
      (r) =>
        r.owner === fn.owner &&
        r.line > fn.owner.location.line + 1 &&
        (!build || r.pp.length) &&
        !original.some((x) => matches(x, r)) &&
        r.code.length <= 455 &&
        !r.macro &&
        !/\/Users\/|\/private\/|https?:\/\//i.test(r.code)
    );
    const scores = body
      .map((r) => {
        let score = points(q, r.code, r.pp.length);
        if (/경우|때만|여부/.test(q) && /\b(?:if|switch)\b/.test(r.code)) score += 2;
        if (role(r) === '값 변경') score += /저장|복사|갱신|대입/.test(q) ? 4 : 2;
        if (/\b(?:if|return|for|while)\b/.test(r.code)) score += 1;
        if (/호출|설정|초기화/.test(q) && role(r) === '호출') score += 2;
        return { r, score };
      })
      .sort((a, b) => b.score - a.score);
    if (scores.length) alternatives.push(scores.slice(0, 2).map((x) => plain(x.r)));
    if (alternatives.length === 2) break;
  }
  if (!alternatives.length) return original;
  const additions = alternatives.length === 1 ? alternatives[0] : alternatives.map((rows) => rows[0]);
  const explicit = (q.match(/\b[A-Z][A-Z0-9_]+\b/g) || []).filter((t) => t !== 'NULL').map((t) => t.toLowerCase());
  const keep = new Set(original.slice(0, 1));
  for (const r of original) {
    const tokens = r.code.toLowerCase().split(/[^a-z0-9]+/);
    if (
      !/메인|\bmain\b/i.test(q) &&
      explicit.some((word) => tokens.includes(word) || (r.code.toLowerCase().includes(word) && word.includes('_')))
    )
      keep.add(r);
  }
  return [...keep, ...additions, ...original.filter((r) => !keep.has(r))];
}
function role(r) {
  if (r.kind === 'include') return '포함';
  if (r.kind === 'define') return '정의';
  if (/\b(if|while|for|case|switch)\b/.test(r.code)) return '조건';
  if (/\breturn\b/.test(r.code)) return '반환';
  if (/(?:[^=!<>]=[^=]|\+\+|--)/.test(r.code)) return '값 변경';
  if (r.pp.length) return '빌드 조건';
  if (/\w+\s*\(/.test(r.code)) return '호출';
  return '참조';
}
function create(e, rel, base = baseline(e)) {
  const includes = [];
  for (const [uri, f] of e.files) {
    if (!f.doc.text.includes('#')) continue;
    for (const [i, line] of f.doc.text.split('\n').entries()) {
      const m = line.match(/^\s*#\s*include\s*([<"])([^">]+)[">]/);
      if (!m) continue;
      const end = m[1] === '<' ? '>' : '"';
      includes.push({
        r: {
          file: rel(uri),
          line: i + 1,
          end: i + 1,
          code: '#include ' + m[1] + spelling(m[2]) + end,
          scope: 'file',
          pp: [],
          kind: 'include'
        },
        words: e.words(m[2])
      });
    }
  }
  function rank(q, extra = []) {
    const compact = q.replace(/\s+/g, '');
    const concepts = unique(
      Object.entries(extraWords)
        .filter(([k]) => compact.includes(k))
        .flatMap(([, v]) => v.split(' '))
        .filter(Boolean)
    );
    const tokens = e.words(q),
      plural = tokens.filter((w) => w.length > 2).map((w) => (w.endsWith('s') ? w.slice(0, -1) : w + 's'));
    const words = unique([...tokens, ...concepts, ...plural]);
    const { choices } = base.rank(q, [...extra, ...concepts, ...plural]);
    const wantInclude = /include|인클루드|헤더.*포함|포함.*헤더/i.test(q) && !/중복|두 번|가드|전처리/.test(q);
    if (wantInclude)
      for (const { words: tags, r } of includes) {
        const n = words.filter((t) => tags.includes(t)).length;
        const specific = tags.filter((t) => concepts.includes(t)).length;
        if (n) choices.push({ r, v: 7 + n * 3 + specific * 2 });
      }
    const ids = lex(q)
      .map((s) => s.toLowerCase())
      .filter((s) => s.length > 2);
    const numerals = q.match(/\b\d+\b/g) || [];
    const actions = /반환|저장|대입|갱신|설정|조건|계산|변경|출력|증가|감소|읽|기록|주소|어디|호출/.test(q);
    for (const x of choices) {
      const r = x.r,
        s = r.code,
        txt = s.toLowerCase(),
        fn = r.scope.toLowerCase();
      const tags = e.words(s);
      x.v += points(q, s, r.pp.length > 0);
      if (/지점|언제|상태|중단|조건|대입|연결/.test(q) && r.pp.length && /=[^;]*&\w/.test(s)) x.v += 1.5;
      if (!/연결|대입|저장|위치|주소/.test(q) && /포인터/.test(q) && /=[^;]*&\w/.test(s)) x.v -= 4;

      for (const id of ids) {
        if (fn.includes(id)) x.v += 0.65;
        if (!fn.includes(id) && !txt.includes(id) && !r.pp.some((p) => p.code.toLowerCase().includes(id))) x.v -= 0.25;
      }
      if (/헤더|전처리/.test(q) && r.macro && r.pp.length) x.v += 1.3;
      if (actions && role(r) === '참조') x.v -= 1;
      if (/반환/.test(q) && /\breturn /.test(s)) x.v += 1.35;
      if (/대입|적용|복사|저장|기록|원본|어디서/.test(q) && /[^=!<>]=[^=]/.test(s)) x.v += 1.25;
      if (/출력|개행|메시지|로그|형식/.test(q) && /".+"/.test(s)) x.v += 1.8;
      if (/활성화|설정|허용/.test(q) && !/해제|비활성/.test(q) && /disable/.test(fn)) x.v -= 1.5;
      if (/빌드|컴파일|전처리/.test(q) && r.pp.length && !r.macro) x.v += 0.95;
      if (/증가|횟수/.test(q) && /\+\+/.test(s)) x.v += 0.8;
      for (const name of ids) if (name.includes('_') && txt.includes(name)) x.v += 3;
      for (const n of numerals) if (new RegExp('\\b' + n + '[uUlL]*\\b').test(s)) x.v += 0.85;
      if (/(증가|줄어|감소|누적)/.test(q) && /(\+\+|--|[-+]=)/.test(s)) x.v += 1;
      if (/(수신|송신|설정|타이머|복원)/.test(q) && r.owner && r.line !== r.owner.location.line + 1)
        x.v += 0.36 * words.filter((t) => e.names.get(r.owner.id)?.includes(t)).length;
      if (
        /성공/.test(q) &&
        !/실패|오류/.test(q) &&
        /printf|log/i.test(s) &&
        /\b(?:error|failed|failure|wrong|not|invalid)\b/i.test(s)
      )
        x.v -= 3;
      if (s.length > 200) x.v *= 0.8;
      if (/정의|상수|매크로/.test(q) && r.macro) x.v += 0.7;
      if (wantInclude && r.kind !== 'include') x.v *= 0.4;
      if (extra.length)
        x.v += Math.min(5, extra.filter((t) => txt.includes(t.toLowerCase()) || fn.includes(t.toLowerCase())).length) * 1.1;
      x.v += 0.3 * concepts.filter((w) => tags.includes(w)).length;
    }
    choices.sort((a, b) => b.v - a.v);
    const selected = [];
    const pool = choices.slice(0, 42).map((y) => ({ ...y, keys: symbols(y.r) }));
    while (selected.length < 3 && pool.length) {
      const lead = selected[0],
        seen = new Set(selected.map((z) => role(z.r)));
      const score = (x) => {
        if (!lead) return x.v;
        const r = x.r,
          linked = [...x.keys].some((t) => lead.keys.has(t));
        let v = x.v + (r.owner && r.owner === lead.r.owner ? 1.1 : 0) + (linked ? 0.45 : 0);
        if (!seen.has(role(r))) v += 0.55;
        if (selected.some((z) => z.r.code === r.code)) v -= 2;
        return v;
      };
      pool.sort((a, b) => score(b) - score(a));
      selected.push(pool.shift());
    }
    const preview = selected.map((x) => plain(x.r));
    // Preserve an independently ranked alternative if reranking picked just one interpretation.
    if (!extra.length && !wantInclude && preview.length === 3) {
      const reference = base.rank(q).preview[0];
      if (reference && !preview.some((p) => matches(p, reference))) preview[2] = plain(reference);
    }
    return { preview, choices, more: !!extra.length };
  }
  function expand(seed) {
    const raw = seed.choices.filter((x) => x.r.kind !== 'include');
    const expanded = base.expand({ ...seed, choices: raw });
    const entries = [],
      seen = new Set();
    function add(r) {
      if (!r || !r.code || r.code.length > 455 || /\/Users\/|\/private\/|https?:\/\//i.test(r.code)) return;
      const k = r.file + '@' + r.line;
      if (seen.has(k)) return;
      seen.add(k);
      entries.push(plain(r));
    }
    seed.preview.forEach(add);
    for (const h of seed.preview.filter((r) => r.kind === 'include')) {
      for (const { r } of includes) if (h.file === r.file && Math.abs(h.line - r.line) <= 2) add(r);
    }
    for (const { r } of raw.slice(0, 7)) {
      add(r);
      const linked = symbols(r);
      for (const t of linked) if ((e.defs.get(t)?.length || 0) <= 5) for (const d of e.defs.get(t) || []) add(d);
      if (!r.owner) continue;
      const win = r.near.slice(Math.max(0, r.ord - 13), r.ord + 14).filter((y) => y.owner === r.owner);
      for (const t of win) {
        if (Math.abs(t.ord - r.ord) <= 2) add(t);
        else if (
          /(?:\bwhile\b|\bfor\b|\breturn\b|\bif\b|\+\+|--|[-+|&]=|[^=!<>]=[^=])/.test(t.code) &&
          lex(t.code).some((y) => linked.has(y))
        )
          add(t);
      }
    }
    for (const r of expanded) add(r);
    const out = [];
    let size = 0;
    for (const r of entries) {
      const n = r.code.length + 20 + r.pp.reduce((sum, p) => sum + p.code.length, 0);
      if (size + n > (seed.more ? 5000 : 3300) || out.length >= (seed.more ? 60 : 42)) continue;
      size += n;
      out.push({ ...r, id: 'R' + (out.length + 1) });
    }
    return out;
  }
  return { rank, expand };
}
module.exports = { create, role, previewFor, plain };
