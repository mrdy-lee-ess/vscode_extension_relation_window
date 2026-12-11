# 분석 메모리 구현 계획

1. test/analysis-cache-worker.test.mjs에서 디스크 복원, 성공한 저장 후 해제, 별도 세대 갱신과 기존 버전 보존, 변경된 헤더와 무관한 파일 재사용을 실패 테스트로 확인한다. src/analysis-cache.ts에서 세대 고정 및 검증한 레코드 복사를 구현한다.
2. test/incremental-analysis.test.ts에서 변경 전후 의존성 합집합과 생략 가능한 파일을 검증한 뒤 src/snapshot-dependencies.ts와 src/analysis-worker.ts에 연결한다. 저장 실패, 부분 복원 및 삭제를 포함한다.
3. test/analysis-memory.test.ts에서 파일별 흐름 데이터의 상주량과 동일성을 검증하고 src/worker-references.ts와 콜백 분석에서 대형 흐름을 페이지 단위로 처리한다.
4. test/analysis-worker.test.mjs에서 안전한 분석 스레드 회수와 요청 순서를 검증하고 src/analysis-worker-entry.ts에 연결한다.
5. npm run typecheck, npm test, npm run test:memory, npm run test:worker 및 git diff --check를 실행한다. 증분 결과를 새 분석과 비교하고 코드 리뷰에서 찾은 문제를 실패 테스트로 재현해 수정한다.
6. 격리된 VS Code에 검증 빌드를 설치해 4,000개 반복 Rebuild, 재시작과 편집 후 결과를 대조한다. 동일 데이터와 설정, 빌드 해시, 작업별 RSS와 소요 시간을 기록한다.
