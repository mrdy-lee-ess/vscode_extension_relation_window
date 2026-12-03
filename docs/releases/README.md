# Dynsight 배포

제품 저장소의 `main`에서 검증한 커밋에 `v<버전>` 태그를 붙이면 CI가 테스트를 실행하고 `dytools-dynsight-v<버전>` 산출물을 만듭니다. 공개 태그는 dyTools에서 `dynsight-v<버전>` 형식을 사용합니다. [dyTools 배포 규칙](https://github.com/mrdylee/dyTools/blob/main/RELEASING.md)

CI 산출물을 내려받아 풀고 공개 변경사항, VSIX 구성과 체크섬을 대조합니다. Dynsight는 VSIX 외에 최초 실행 때 쓰는 OS·CPU별 엔진 6개와 라이선스 파일도 필요합니다. 모든 파일을 같은 릴리스에 첨부합니다.

```sh
sha256sum -c SHA256SUMS.txt
version=0.1.104
gh release create "dynsight-v$version" ./*.vsix ./dynsight-engine-*.gz \
  ./dynsight-engine-LICENSE.txt ./SHA256SUMS.txt \
  --repo mrdylee/dyTools --target main --draft --latest=false \
  --title "Dynsight v$version" --notes-file release-notes.md
```

공개 전 초안에서 `dynsight-<버전>.vsix`와 엔진 6개가 태그와 일치하는지 확인합니다. 기존 설치에서 전환 VSIX를 수동 설치하고, 새 창에서 엔진 시작과 이후 버전 안내를 검증한 뒤 담당자가 게시합니다.
