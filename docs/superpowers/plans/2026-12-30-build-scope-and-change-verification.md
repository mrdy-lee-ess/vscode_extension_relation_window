# Dynsight Build Scope and Change Verification Implementation Plan

> **For agentic workers:** REQUIRED EXECUTION SKILL: Use superpowers:executing-plans by default for continuous inline implementation. Use superpowers:subagent-driven-development only when the user explicitly requested subagents or parallel agent work. Steps use checkbox (`- [x]`) syntax for tracking.

**Goal** — 먼저 실제 입력과 검색 범위의 차이를 재현하고 입력·사용자 추가·미확인·충돌을 구분하는 독립 검증 단위를 만든다.

**Architecture** — 첫 작업은 정규화된 성공 기록을 받는 순수 함수다. 안전하게 대조할 수 있는 범위와 변경 상태를 먼저 고정한다. 별도 통합 단계에서 이 결과를 기존 분석 엔진과 Build, Relation, Context에 연결한다.

**Tech Stack** — TypeScript strict, Node.js test runner, tsx, 기존 Dynsight 엔진과 VS Code 테스트 호스트.

---

[설계 근거와 전체 판정 규칙](../specs/2026-12-30-build-scope-and-change-verification-design.md) · 체크박스는 구현 진행 상태다.

## 1단계 적용 범위

사용자가 요청한 첫 빌드 자동 식별을 위해 작업 1과 작업 4의 수집 부분을 먼저 연결했다. `build-input-service.ts`가 Task·통합 셸의 실행 구간과 외부 파일 활동을 구분한다. 기존 분석 워커의 별도 실행에서 `build-input-discovery.ts`가 새 오브젝트와 GCC 의존 파일 또는 Ninja v4 기록을 대조한다. 사용자 설정을 덮어쓰지 않는다. 명령 팔레트의 **Dynsight: Show Observed Build Inputs**에서 해당 창의 관측 목록을 확인할 수 있다.

실행 명령의 종료 상태만으로 특정 최종 출력에 모두 반영됐다고 판정하지 않는다.

## 2단계 적용 범위

요청한 증분 빌드 관리는 아래 작업 4의 대상별 성공 기록에 해당한다. 별도 워커의 `build-input-history.ts`가 출력 경로별로 마지막 성공 목록을 저장한다. 링크 MAP과 의존 기록을 대조해 재컴파일하지 않은 입력까지 복원한다. MAP이 없으면 추정임을 표시한다. 작업 폴더와 명시적인 포함·제외 설정으로 기록을 분리한다. 실패나 불확실한 파일 활동은 성공으로 저장하지 않는다.

무변경 명령과 재시작 시 출력 지문을 확인한다. 관측 시점 이후 파일 내용이 달라졌다면 경고한다. 이는 컴파일 시점의 바이트와 대조하는 아래 작업 2나 기본 인덱스 변경인 작업 5를 완료한 것은 아니다. 동일한 출력 경로를 공유하는 여러 설정의 이전 이력과 모든 라이브러리 내부 단위까지 분리할 수는 없다.

`test/build-input-history.test.ts`, `test/build-input-discovery.test.ts`, `test/build-input-service.test.ts`와 실제 VS Code Task 및 통합 셸에서 증분 갱신, 실패, 재시작과 대상 전환을 검증했다.

## 작업 범위와 의존성

첫 개발 단위는 재현 가능한 오프라인 판정기다. 대상 자동 선별, 실제 관측 수집, 편집기 적용은 각각 다른 실패 조건이 있는 통합 단위로 분리한다. 아래 1~3은 실행 가능한 첫 단위의 작업 순서다. 4~7은 각 통합 단위의 인수 시험과 연결 위치다. 첫 단위만으로 기본 인덱스를 바꾸지 않는다.

| 변경 파일 | 역할 |
|---|---|
| 새 `src/build-input-audit.ts` | 동일 작업 폴더에서 이미 해석된 입력 집합과 분석 집합을 대조 |
| 새 `src/build-input-state.ts` | 동일 출력·단위에서 컴파일 당시와 현재 입력을 비교 |
| 새 `test/build-input-audit.test.ts`, `test/build-input-state.test.ts` | 포함 이유, 중복, 불완전한 범위와 변경 상태 검증 |
| 기존 `package.json` | test 스크립트에 두 단위 시험 등록 |

이 단위의 문자열 키는 호출부에서 작업 루트 내 경로로 검증한 동일한 형식의 URI다. 입력 집합은 이미 성공 기록과 연결된 오브젝트의 C 파일과 의존 헤더를 합친다. 소스 하나가 여러 명령에 쓰일 때 명령별 분석은 유지하고 표시 목록만 중복을 없앤다. 이 함수는 경로를 열거나 명령을 실행하지 않는다.

### 1. 사용자가 추가한 소스와 빌드 근거를 분리한다

- [x] `test/build-input-audit.test.ts`에 다음 시험을 저장한다.

```ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { auditScope } from '../src/build-input-audit';

test('pinned and compiled sources may overlap without changing membership', () => {
  const a = auditScope(['app.c','cfg.h','ports/table.c','cfg.h'],
    ['app.c','reference.c'], ['app.c','notes.c'], ['cfg.h'], true);
  assert.deepEqual(a.analysis, ['app.c','notes.c','ports/table.c','reference.c']);
  assert.deepEqual(a.manualOnly, ['reference.c']);
  assert.deepEqual(a.blocked, ['cfg.h']);
  assert.deepEqual(a.missing, ['cfg.h','ports/table.c']);
  assert.deepEqual(a.unobserved, ['notes.c']);
  assert.equal(a.replaceAllowed, false);
});

test('a partial set cannot evict other sources', () => {
  const a = auditScope(['a.c'], [], ['a.c','b.c'], [], false);
  assert.equal(a.replaceAllowed, false);
  assert.deepEqual(a.analysis, ['a.c','b.c']);
  assert.deepEqual(a.unobserved, ['b.c']);
  assert.equal(auditScope([], [], ['a.c'], [], true).replaceAllowed, false);
  assert.equal(auditScope(['a.c'], [], ['a.c'], [], true).replaceAllowed, true);
});
```

- [x] 실행한다. `node --import tsx --test test/build-input-audit.test.ts`에서 새 모듈 누락을 확인한다.
- [x] `src/build-input-audit.ts`에 첫 판정 단위를 작성한다. `complete`는 독립적으로 검증한 대상 입력 범위에만 부여한다. 캐시나 MAP이 존재한다는 이유로 부여하지 않는다.

```ts
export function auditScope(inputs: string[], extra: string[], current: string[],
  denied: string[], complete: boolean) {
  const target = new Set(inputs), seen = new Set(current), excluded = new Set(denied);
  const merged = new Set([...target, ...extra]);
  const blocked = [...merged].filter(u => excluded.has(u)).sort();
  const replaceAllowed = complete && target.size > 0 && !blocked.length;
  const scope = new Set([...merged, ...(replaceAllowed ? [] : current)]);
  return {
    analysis: [...scope].filter(u => !excluded.has(u)).sort(),
    manualOnly: [...new Set(extra)].filter(u => !target.has(u) && !excluded.has(u)).sort(),
    blocked, replaceAllowed,
    missing: [...target].filter(u => !seen.has(u)).sort(),
    unobserved: [...seen].filter(u => !target.has(u)).sort()
  };
}
```

- [x] 같은 명령에서 2개 시험 통과를 확인한다. `unobserved`는 이번 근거에서 찾지 못한 파일이다. 이 값을 삭제나 회색 표시의 근거로 사용하지 않는다. `replaceAllowed`는 후보 범위 전환 요건 하나다. 명시적 차단이 있어 범위를 교체할 수 없으므로 기존 notes.c는 유지한다. 실제 교체는 분석 완료와 최신 버전 확인 뒤 통합부에서 처리한다. watch 이벤트, 캐시 복원, 재시작도 같은 규칙을 적용한다.
- [ ] 해당 두 파일만 커밋한다. `git add src/build-input-audit.ts test/build-input-audit.test.ts && git commit --only -m "Audit build inputs and user additions" -- src/build-input-audit.ts test/build-input-audit.test.ts`

### 2. 변경 반영 근거를 컴파일 단위별로 구분한다

- [ ] `test/build-input-state.test.ts`를 작성한다.

```ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compareInput, type Evidence } from '../src/build-input-state';

const known: Evidence = { bound: true, complete: true, dirty: false,
  changedDuringBuild: false, recorded: 'a', current: 'a',
  appliedOptions: 'mode1', expectedOptions: 'mode1' };

test('equal timestamps or a successful link alone cannot prove freshness', () => {
  assert.equal(compareInput(known), 'matched');
  assert.equal(compareInput({...known, current:'b'}), 'input-changed');
  assert.equal(compareInput({...known, recorded:undefined}), 'unknown');
  assert.equal(compareInput({...known, bound:false}), 'unknown');
  assert.equal(compareInput({...known, dirty:true}), 'unsaved');
  assert.equal(compareInput({...known, changedDuringBuild:true}), 'unknown');
  assert.equal(compareInput({...known, complete:false}), 'unknown');
});

test('check the requested option on each consumer of the same header', () => {
  const states = [known, {...known, appliedOptions:'old'}].map(compareInput);
  assert.deepEqual(states, ['matched','options-differ']);
  assert.equal(compareInput({...known, expectedOptions:undefined}), 'unknown');
});
```

- [ ] `node --import tsx --test test/build-input-state.test.ts`에서 새 모듈 부재로 실패하는지 확인한다.
- [ ] `src/build-input-state.ts`를 작성한다. `bound`는 동일한 대상·출력·오브젝트·성공 기록의 연결이 확인됐다는 뜻이다. `complete`는 지문 생성에 필요한 의존성, 옵션, 기록 시점과 입력의 안정성이 검증됐다는 뜻이다. `recorded`에는 빌드가 끝난 뒤 처음 계산한 소스 해시를 넣지 않는다.

```ts
export interface Evidence {
  bound: boolean; complete: boolean; dirty: boolean; changedDuringBuild: boolean;
  recorded?: string; current?: string; appliedOptions?: string; expectedOptions?: string;
}
export function compareInput(e: Evidence) {
  if (e.dirty) return 'unsaved';
  if (!e.bound || !e.complete || e.changedDuringBuild ||
      !e.recorded || !e.current || !e.appliedOptions || !e.expectedOptions) return 'unknown';
  if (e.recorded !== e.current) return 'input-changed';
  if (e.appliedOptions !== e.expectedOptions) return 'options-differ';
  return 'matched';
}
```

- [ ] 같은 시험에서 2개 통과를 확인한다. 이 함수는 첫 표시 사유 한 개만 고른다. UI에서 두 차이를 모두 설명할 수 있도록 원래 근거도 유지한다. `matched`는 입력 일치만 뜻한다.
- [ ] `git add src/build-input-state.ts test/build-input-state.test.ts && git commit --only -m "Compare per-unit build inputs and requested options" -- src/build-input-state.ts test/build-input-state.test.ts`

### 3. 기존 시험과 함께 실행한다

- [ ] `package.json`의 `scripts.test`에서 두 파일이 빠져 있음을 먼저 확인한다. `node -e "const t=require('./package.json').scripts.test; process.exit(['audit','state'].every(s=>t.includes('test/build-input-'+s+'.test.ts'))?0:1)"`의 종료 코드는 1이다.
- [ ] 기존 `scripts.test` 문자열 끝에 공백과 `test/build-input-audit.test.ts test/build-input-state.test.ts`를 한 번씩 추가한다. 다른 명령은 보존한다.
- [ ] 같은 검사에서 종료 코드 0을 확인한다. `node --import tsx --test test/build-input-audit.test.ts test/build-input-state.test.ts`에서 4건 통과, `npm test`에서 실패 0건을 확인한다.
- [ ] `git add package.json && git commit --only -m "Run scope and input evidence checks in the unit suite" -- package.json`

## 후속 통합 단위와 각 단계의 통과 조건

### 4. 성공 기록과 파일 수집

- [ ] `src/build-service.ts`의 `refresh`, `src/build-discovery.ts`, `src/build-output.ts`, `src/build-compilation-database.ts`, `src/link-map.ts`가 제공하는 근거를 각각 구분한다. Task·통합 셸은 실행 경계만 제공한다. 로그나 컴파일 DB가 없는 경우 개별 명령을 추정해 생성하지 않는다.
- [ ] `test/build-service.test.ts`와 `test/build-discovery.test.ts`에서 첫 무변경 명령, 실패 후 재시작, 동명 출력 두 개, A→B→A, 외부 변경과 Task·셸 중복을 대조한다. 출력과 성공 기록을 묶을 근거가 없을 때 기존 기록이 유지되는지 확인한다.
- [x] `node --import tsx --test test/build-service.test.ts test/build-discovery.test.ts test/build-compilation-database.test.ts`를 실행한다. 새 시험과 종전 시험의 실패가 모두 0건이어야 한다. 결과가 없거나 관찰이 불완전한 경우 미확인이어야 한다.

### 5. 파일 범위의 실제 적용

- [ ] `src/analysis-policy.ts`, `src/scope-folders.ts`, `src/workspace.ts`의 discover·eligible·schedule, `src/analysis-worker.ts`의 eligibleHeader가 같은 입력 정책을 사용해야 한다. 작업 폴더별 기본 제외와 명시적 제한을 분리한다. 설정을 읽을 때 기존 값을 변경하지 않는 시험과 파일 감시 시험을 함께 둔다.
- [ ] `test/scope-folders-host.test.ts`, `test/build-context-workspace.test.mjs`, `test/build-startup-cache.test.mjs`에서 추가 파일 삭제·재시작, 생성 헤더 변경, 폴더 밖 SDK, 동명 함수, 비활성 분기 보기 전환을 대조한다. 이전 AI 범위와 `src/read-api.ts`가 노출한 파일 집합이 승인 없이 넓어지지 않아야 한다.
- [ ] `npm run test:worker`와 `npm run test:scope-folders:host`를 실행한다. 기본 제외된 필수 소스는 로컬 분석에서 찾고 명시적 제한은 그대로 유지해야 한다. 사용자가 추가한 파일의 동명 함수가 기존 Relation의 호출 대상을 바꾸면 통과할 수 없다.

### 6. 변경 검증과 상태 표시

- [ ] `src/build-analysis.ts`, `src/preprocessor-context.ts`, `src/analysis-cache.ts`, `src/workspace.ts`에서 헤더를 읽은 각 C 파일과 그 명령을 연결한다. 타깃·빌드·소스 버전이 달라진 결과는 버린다. 같은 시각의 내용 변경과 내용이 같은 시각 변경을 서로 다른 시험으로 둔다.
- [ ] `src/view.ts`, `webview/main.ts`, `src/read-api.ts`에서 빌드 입력 범위, 파싱 실패, 매크로·콜백 제한, 변경 근거의 누락을 구별한다. v1 공개 형식을 유지하고 상세한 제한 사유에는 별도 버전 계약을 적용한다. 녹색 일치 표시가 비활성 분기나 실제 동작 일치로 읽히지 않는지 확인한다.
- [ ] `node --import tsx --test test/build-context-analysis.test.ts test/preprocessor-context.test.ts test/partial-index-correctness.test.ts` 및 `npm run test:ui`를 실행한다. 동일 헤더의 상반된 조건, 옵션 혼재, 헤더 경로 교체, 저장 전과 빌드 중 편집에서 근거 없는 확정이 0건이어야 한다.

### 7. 기본값 변경 전 검증

- [ ] 사내 펌웨어는 승인된 로컬 복사본에서만, 공개 프로젝트는 Pico, libopencm3, ChibiOS, Contiki-NG의 고정 버전으로 검사한다. 판정기 출력과 독립 수집한 컴파일 명령·의존 파일·링크 입력을 대조한다. 빠진 입력을 기본 제외, 사용자 제한, 경로 모호, 외부 의존성, 실제 처리 실패로 나눈다.
- [ ] 동일한 대상에서 기존 방식과 새 방식의 최초 탐색, 인덱싱, 무변경 재시작과 한 파일 변경을 비교한다. 새 프로필로 순서를 교차하고 다른 작업은 멈춘 상태에서 각 3회 이상 실행한다. 범위 결정 비용까지 포함한 중앙값과 범위를 기록한다. 확장과 엔진의 메모리는 같은 시점의 합으로 계산한다.
- [ ] 단순 태스크 개수 외에 인터럽트, 전용 섹션, 데이터 테이블, 매크로 등록, 동명 심볼, 읽기·쓰기 등 대표 관계를 비교한다. 기본 모드 전환은 기존 방식으로 복귀할 수 있고 필수 입력 및 확인된 관계의 설명 없는 누락이 0건일 때만 검토한다. 부분 결과를 정상 완료로 집계하지 않는다.
