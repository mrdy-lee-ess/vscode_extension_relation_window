# Index recovery and publication

Discover sources before clearing the live index. A successful empty discovery is valid. A failed discovery must preserve the searchable snapshot and block publication until a successful rebuild. Recreate a broken session store and its worker together.

SQLite can roll back a failed write itself. Preserve the original failure and discard provisional path IDs and pages on every failed write.

Keep the existing workspace and profile cache formats. Verify independent copies of reused records and regenerate damaged copies from the worker snapshot. Serialize manifest replacement across processes, retain recovery metadata and retire only a known superseded generation. A slow reader may reuse identical verified bytes or request fresh analysis. Require manual rebuild for incompatible settings or unrecoverable damage.

Report persistence failures independently of navigation availability. Exercise restart, zero files, concurrent readers and writers, interruption, corruption, capacity limits and recovery after retry.

## 경계값과 장애 시나리오

| 조건 | 확인할 결과 | 회귀 테스트 |
| --- | --- | --- |
| 탐색 오류, 정상적인 0건, 10,000개 한도 초과 | 탐색 실패 시 기존 검색과 저장본을 유지한다. 정상적인 빈 목록만 빈 색인으로 저장하고 한도 초과 시 부분 상태를 표시한다. | `workspace.test.mjs` |
| 재빌드 중 파일 생성, 이전 저장 응답 지연 | 새 파일을 반영하고 최신 분석 결과를 디스크에 남긴다. | `workspace.test.mjs` |
| 검색 DB 유실, 테이블 삭제, 임시 폴더 유실 | Rebuild로 필요한 저장소와 워커를 다시 만들고 심볼을 찾는다. | `workspace.test.mjs` |
| SQLite 용량 초과와 트랜잭션 도중 강제 종료 | 이전 커밋과 파일 식별자가 유지된다. 미완료 페이지 파일은 세션 정리 시 제거한다. | `shared-search.test.ts` |
| 압축 파일 절단·삭제, 목록 또는 백업 한쪽 손상 | 검증값이 같은 결과만 복구한다. 소스를 대조한 뒤 저장본과 백업을 갱신한다. | `analysis-cache.test.ts`, `workspace.test.mjs` |
| 저장 중 종료, 기본 목록 교체 직후 종료 | 미완료 저장을 정리하거나, 이미 공개한 목록의 백업 교체를 마친다. | `analysis-cache-worker.test.mjs` |
| 네 프로세스가 각 6회 저장, 이전 세대를 읽는 중 정리 | 최신·직전 세대를 유지한다. 검증값이 다른 결과는 섞지 않는다. | `analysis-cache-worker.test.mjs`, `analysis-cache.test.ts` |
| 기본 색인 또는 빌드 프로필 저장 실패 | 탐색 가능 여부와 별도로 저장 실패를 알린다. 원인을 해소하고 재시도한다. | `workspace.test.mjs`, `build-startup-cache.test.mjs` |

## 복구 범위

검색 DB는 세션용이다. 저장본과 백업은 같은 작업공간 저장소에 있으므로 저장 장치 전체가 손상되면 원본 소스로 다시 생성해야 한다. 버전이나 설정이 호환되지 않거나 검증 가능한 복사본이 없으면 Rebuild가 필요할 수 있다. 복사 시 파일시스템이 복제 기능을 지원하지 않으면 독립 복사본만큼 디스크 공간을 더 사용한다.

강제 종료 검증은 macOS의 임시 작업공간에서 프로세스를 종료해 수행했다. 실제 전원 차단, 장치 고장, Windows 및 WSL의 파일 잠금 동작은 별도 검증 대상이다.

## 2026-12-07 검증 결과

Node 22.23.5에서 단위 1,113건, 워커·워크스페이스 221건, 메모리 31건을 통과했다. 실패와 건너뛴 항목은 없었다. 빌드, 타입 검사와 `git diff --check`도 통과했다.

실제 VS Code 통합 검사에서는 첫 실행에서 그래프 가지를 접은 뒤 실행 취소하는 검사가 한 번 실패했다. 최종 빌드로 새 임시 프로필에서 두 번 연속 전체 검사를 통과했고 두 번 모두 엔진 종료를 확인했다. 최초 실패의 원인은 확정하지 못했다.
