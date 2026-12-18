# Dynsight 빌드 근거와 매크로 분석 개선 계획

각 항목에서 실패하는 회귀 테스트를 먼저 확인하고, 수정 후 해당 테스트와 인접 회귀 검증을 수행한다.

1. test/build-service.test.ts와 test/build-startup-cache.test.mjs에서 MAP 검증, 철회, 프로필과의 우선순위 및 기본 인덱스 보존을 검사한다. src/link-map.ts와 src/workspace.ts에서 처리한다.
2. test/build-make-parser.test.ts와 test/build-options.test.ts 등으로 안전한 Make 함수, GCC 경로 옵션, 저장된 명령과 잘못된 입력을 검사한다. src/build-*.ts에서 기존 옵션 정규화와 경로 해석을 공유한다.
3. test/relation-navigation.test.ts와 test/ui.mjs에서 편집기와 Build 창의 상태 및 선택을 검사한다. src/view.ts와 webview/main.ts에 반영한다.
4. test/macros.test.ts와 test/macro-expansion-work.test.ts에서 동일 가드와 서로 다른 경로, 해제 및 제한을 검사한다. 분석기와 전처리 이력을 수정하고 캐시 호환성 테스트를 갱신한다.
5. npm run typecheck, npm test, npm run test:worker, npm run test:ui 및 사용 가능한 JF3 자료를 검증한다. 리뷰 지적 및 실패를 수정하고 영향받는 검증을 다시 수행한다. 사용 중인 확장과 펌웨어는 변경하지 않는다.
