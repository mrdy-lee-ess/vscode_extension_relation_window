# Level 2 정적 콜백 연결 구현 계획

Superpowers의 테스트 우선 구현과 독립 리뷰를 단계별로 적용한다. TypeScript 분석기와 Node 테스트를 사용한다.

- [x] `test/explicit-callbacks.test.ts`에서 직접 대입, 조건부 등록, 고정 인덱스와 변경 시점의 반례를 먼저 재현한다. `src/explicit-callbacks.ts`의 기본 저장 위치 추적을 확장한다.
- [x] `test/registration-paths.test.ts`에서 getter, 등록 함수, 중간 인자 전달, 구조체 복사 및 모호한 입력을 재현한다. `src/registration-paths.ts`의 경로 탐색을 기본 등록 처리에 연결한다.
- [x] `src/analyzer.ts` 및 `src/analysis-worker.ts`의 기본 결과 게시, 상세 결과 중복 제거와 증분 갱신을 확인한다. `npm run typecheck`, `npm test`, 관련 워커 테스트와 JF3 소스 551개 재생으로 확인한다.
- [x] 설계 기준 및 코드 리뷰에서 확인한 문제를 반례와 함께 수정한다. 재검토 후 미해결 항목을 확인하고 Level 2를 커밋한다.
