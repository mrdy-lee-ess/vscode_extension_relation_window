// Search functions receive an index and free text. The source path is only an address.
const kr = {
  활성: 'enable enabled',
  비활성: 'disable disabled',
  반환: 'return',
  조회: 'get',
  진입: 'entry',
  포인터: 'ptr',
  조건: 'if',
  진단: 'diag diagnostic',
  임계: 'threshold',
  번호: 'id',
  보드: 'board',
  타임아웃: 'timeout',
  지연: 'delay',
  한계: 'limit',
  요청: 'request req',
  응답: 'response reply',
  로컬: 'local',
  전역: 'global',
  동작: 'run',
  비상: 'emergency',
  전원: 'power',
  상태: 'state status',
  유휴: 'idle',
  스레드: 'thread',
  태스크: 'task',
  우선순위: 'prio priority',
  인터럽트: 'irq',
  메시지: 'message msg',
  원인: 'reason cause',
  멈출: 'halt stop',
  커널: 'sys system',
  통신: 'comm communication',
  상위: 'upper',
  하트비트: 'heartbeat',
  코어: 'core',
  시작: 'launch start',
  주기: 'interval period',
  간격: 'interval period',
  만료: 'expired expire',
  남은: 'remaining',
  시간: 'time',
  차이: 'diff',
  로그: 'log',
  보안: 'security sec',
  수준: 'level',
  횟수: 'count cnt',
  마스크: 'mask',
  핀: 'pin',
  플래그: 'flag',
  블로킹: 'blocking',
  기다: 'wait ready',
  함수: 'fn',
  사용: 'use',
  디버그: 'debug dbg',
  초기화: 'init',
  버전: 'version',
  클라이언트: 'client',
  서버: 'server',
  창: 'window',
  디버깅: 'debug',
  드라이버: 'driver',
  데이터: 'data',
  클록: 'clock',
  버스: 'bus',
  송신: 'tx send',
  수신: 'rx recv',
  등록: 'register',
  주소: 'address addr',
  포트: 'port',
  두절: 'loss',
  읽: 'read recv',
  저장: 'store',
  경고: 'warn',
  오류: 'error',
  에러: 'error',
  타이머: 'timer',
  전송: 'tx send'
};
const { extract, synonyms } = require('../code-question');
const dictionary = {
  ...kr,
  임계값: 'threshold limit',
  기본값: 'default',
  기본: 'default',
  최대: 'max maximum',
  최소: 'min minimum',
  최초: 'first init',
  초깃: 'init',
  설정: 'config set cfg',
  환경: 'env',
  해제: 'clear disable release reset',
  중지: 'stop disable',
  중단: 'stop halt break',
  재시작: 'restart reset',
  재설정: 'reset',
  다시: 'reset retry',
  초과: 'over max',
  이상: 'error fault',
  미만: 'under min',
  부족: 'low under',
  증가: 'inc count cnt',
  감소: 'dec',
  갱신: 'update',
  허용: 'allow enable',
  차단: 'block disable',
  제한: 'limit max',
  보호: 'protect lock',
  복구: 'restore recover clear',
  변경: 'change update set',
  속도: 'speed rate baud',
  분주: 'div divider prescaler',
  주파수: 'frequency freq clock',
  길이: 'len length size',
  크기: 'size len',
  버퍼: 'buffer buf',
  배열: 'array',
  복사: 'copy memcpy',
  검사: 'check assert test',
  검증: 'valid validate check',
  리셋: 'reset',
  쓰기: 'write',
  보내: 'send tx push',
  받아: 'rx receive pop',
  블록: 'block',
  추가: 'add append',
  삭제: 'remove delete',
  실패: 'fail failed error',
  성공: 'success ok',
  손실: 'loss lost missed',
  에러: 'error err',
  장애: 'fault error',
  경보: 'alarm',
  경고: 'warn warning',
  절전: 'sleep idle',
  대기: 'wait delay sleep',
  부팅: 'boot init',
  호출: 'call',
  전원: 'power',
  종료: 'exit end return',
  표시: 'display print log',
  출력: 'out output print printf',
  입력: 'in input',
  반복: 'loop while',
  분기: 'if switch case',
  시간: 'time clock',
  밀리초: 'ms',
  숫자: 'num number',
  개수: 'count cnt num',
  인덱스: 'idx index',
  구조체: 'struct',
  전압: 'voltage volt',
  전류: 'current',
  충전: 'charge',
  방전: 'discharge',
  온도: 'temp temperature',
  연결: 'conn connect',
  네트워크: 'net network',
  패킷: 'packet pkt',
  프레임: 'frame',
  경로: 'path route',
  라우팅: 'route routing',
  목적지: 'dest dst',
  문자: 'char',
  문자열: 'string str',
  난수: 'random rand',
  비트: 'bit bits',
  비교: 'cmp compare',
  카운터: 'counter count cnt',
  카운트: 'count cnt',
  스택: 'stack',
  큐: 'queue',
  잠금: 'lock',
  잠근: 'lock',
  동기: 'sync',
  이벤트: 'event evt',
  처리기: 'handler',
  콜백: 'callback cb',
  제어: 'ctrl control',
  레지스터: 'reg register',
  채널: 'channel ch',
  모드: 'mode',
  클럭: 'clock clk',
  전환: 'switch change',
  토글: 'toggle',
  표준: 'std',
  장치: 'device dev',
  버튼: 'button',
  시스템: 'sys system',
  핸들러: 'handler',
  종류: 'type',
  유효: 'valid',
  무효: 'invalid',
  초기: 'init',
  입출력: 'io stdio',
  가져: 'get',
  돌려: 'return',
  정보: 'info',
  모듈: 'module',
  작업: 'task thread',
  통신: 'comm communication',
  멈추: 'stop halt',
  일시: 'temp',
  저장: 'save store write'
};
const unique = (xs) => [...new Set(xs)];
const symbols = (code) => unique(code.match(/\b[A-Za-z_]\w*\b/g) || []);
function row(r) {
  const { file, line, end, code, kind, scope, macro, pp } = r;
  return { file, line, end, code, kind, scope, macro, pp };
}
const allowed = (r) => r && r.code.length <= 455 && !/(?:\/Users\/|\/private\/|https?:\/\/)/i.test(r.code);
function create(e) {
  const { files, words, index, defs, usages, findDef } = e;
  const functions = new Map(),
    uses = new Map();
  function put(m, k, r) {
    if (!m.has(k)) m.set(k, []);
    m.get(k).push(r);
  }
  for (const f of files.values())
    for (const r of f.rows) if (r.owner && r.line === r.owner.location.line + 1) put(functions, r.scope, r);
  for (const f of files.values())
    for (const r of f.rows) {
      if (!r.owner) continue;
      for (const name of symbols(r.code)) if (name !== r.scope && functions.has(name)) put(uses, name, r);
    }
  function rank(q, extra = []) {
    const def = /정의|상수|헤더|최댓값|최솟값|매크로|몇 번/.test(q);
    const gate = /빌드|조건|전처리|컴파일|옵션/.test(q);
    const value = /어디|어떤|읽|무엇|반환|저장|가져|값|계산|숫자|원본|담/.test(q);
    const direct = unique([...words(q), ...(q.match(/\b[a-z][A-Z]{2,}\b/g) || []).map((t) => t.toLowerCase())]);
    const concepts = [
      ...direct.map((t) => [t]),
      ...Object.entries(dictionary)
        .filter(([k, v]) => v && q.includes(k))
        .map(([, v]) => v.split(' '))
    ];
    for (const t of [...extract(q), ...words(extra.join(' '))])
      if (!concepts.some((v) => v.includes(t))) concepts.push([t, ...(Object.hasOwn(synonyms, t) ? synonyms[t] : [])]);
    const weight = new Map(),
      score = new Map(),
      domain = new Map();
    for (const [i, g] of concepts.entries()) {
      const count = Math.max(1, ...g.map((t) => index.get(t)?.length || 0));
      if (count > e.summary.total * 0.48 && concepts.length > 1) continue;
      const w = (i < direct.length ? 1.5 : 1) * Math.min(2.1, 0.8 + Math.log((e.summary.total + 2) / count) * 0.18);
      for (const t of g) {
        weight.set(t, { i, w });
        for (const r of index.get(t) || []) {
          if (!score.has(r)) score.set(r, 0);
          score.set(r, score.get(r) + w);
        }
      }
    }
    const labels = (terms) =>
      new Map(
        terms
          .filter((t) => weight.has(t))
          .map((t) => {
            const { i, w } = weight.get(t);
            return [i, w];
          })
      );
    const related =
      score.size > 800
        ? Array.from(score)
            .sort((a, b) => b[1] - a[1])
            .slice(0, 800)
        : [...score];
    const literal = def && /몇|숫자|값|번호|얼마|정수/.test(q);
    const choices = [];
    for (const [r] of related) {
      if (!allowed(r)) continue;
      const fn = r.owner?.id;
      if (!domain.has(fn)) domain.set(fn, labels(e.names.get(fn) || []));
      const name = domain.get(fn),
        code = labels(words(r.code)),
        pp = labels(words(r.pp.map((x) => x.code).join(' ')));
      let v = 0;
      for (const [i, w] of new Map([...code, ...name, ...pp])) {
        v += w * ((code.has(i) ? 1 : name.has(i) ? 0.75 : gate ? 0.85 : 0.45) + (code.has(i) && name.has(i) ? 0.17 : 0));
      }
      if (gate && r.pp.length) v += 0.67;
      if (literal && r.macro && /^#\s*define\s+\w+\s+\(?\s*[-+]?(?:0x[\da-f]+|\d+)[ul]*\s*(?:\)|$|[+*\/])/i.test(r.code))
        v += 1.9;
      if (gate && /^(?:}\s*else\s+)?if\s*\(/.test(r.code)) v += 0.5;
      if (r.code === 'return;') v *= 0.5;
      if (def && r.macro) v += r.code.length <= 100 ? 1.5 : 0.18;
      if (value && /(?:\breturn\b|[^!<>=]=[^=]|\+\+|--)/.test(r.code)) v += 0.8;
      if (r.owner && r.line === r.owner.location.line + 1) v *= 0.67;
      if (r.code.length > 175) v *= 0.66;
      if (!def && r.macro) v *= 0.83;
      choices.push({ r, v });
    }
    choices.sort((a, b) => b.v - a.v);
    const best = choices.slice(0, 3).map((x) => row(x.r));
    return { preview: best, choices, more: extra.length > 0 };
  }
  function expand({ choices, more }) {
    const pool = new Map();
    function add(r, v) {
      if (allowed(r) && (!pool.has(r) || pool.get(r) < v)) pool.set(r, v);
    }
    const ordered = () => [...pool.entries()].sort((a, b) => b[1] - a[1]);
    const taken = new Map();
    for (const { r, v } of choices.slice(0, 48)) {
      const k = r.owner?.id || r.file;
      if ((taken.get(k) || 0) >= 6) continue;
      taken.set(k, (taken.get(k) || 0) + 1);
      add(r, v);
      for (let n = -5; n <= 6; n++) {
        const t = r.near[r.ord + n];
        if (t && r.owner === t.owner && t.kind === r.kind) add(t, v * (0.86 - 0.044 * Math.abs(n)));
      }
      if (r.owner) {
        const f = files.get(r.doc.uri);
        const head = f.byLine.get(r.owner.location.line + 1);
        add(head, v * 0.72);
        if (r.owner.extent.endLine - r.owner.extent.line < 28) {
          for (const t of f.rows) if (t.owner === r.owner) add(t, v * 0.72);
        }
        const callers = uses.get(r.scope) || [];
        if (callers.length <= 4) for (const t of callers) add(t, v * 0.74);
      }
    }
    for (const [r, v] of ordered().slice(0, 22)) {
      for (const id of symbols(r.code)) {
        const ds = defs.get(id) || [];
        if (ds.length <= 5) for (const d of ds) add(d, v * 0.97);
        const fns = functions.get(id);
        if (fns?.length === 1 && id !== r.scope) {
          const head = fns[0];
          add(head, v * 0.77);
          for (const t of head.near.slice(head.ord + 1, head.ord + 16)) {
            if (t.owner !== head.owner) break;
            add(t, v * (/\breturn\b|=|\bif\b/.test(t.code) ? 0.91 : 0.72));
          }
        }
      }
      if (r.macro) for (const t of (usages.get(r.macro) || []).slice(0, 3)) add(t, v * 0.86);
    }
    for (const [r, v] of ordered()
      .filter(([r]) => r.owner && !r.macro)
      .slice(0, 10))
      for (const t of findDef(r)) add(t, v * 0.97);
    let chars = 0;
    const group = new Map();
    for (const [r] of ordered()) {
      const size = r.code.length + 18 + r.pp.reduce((s, c) => s + c.code.length / 3, 0);
      const id = r.owner?.id || r.file;
      if (chars + size > (more ? 6800 : 4400) || (group.get(id)?.length || 0) >= 22) continue;
      chars += size;
      put(group, id, row(r));
    }
    return [...group.values()]
      .flatMap((g) => g.sort((x, y) => x.line - y.line))
      .map((t, i) => ({ ...t, id: 'R' + (i + 1) }));
  }
  return { rank, expand };
}
module.exports = { create };
