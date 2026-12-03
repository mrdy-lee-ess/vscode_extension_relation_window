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

공개 전 초안에서 `dynsight-<버전>.vsix`와 엔진 6개가 태그와 일치하는지 확인한 뒤 담당자가 게시합니다.

## 0.1.102·0.1.103 설치의 전환

1. `dyTools`의 `dynsight-v0.1.104`를 먼저 게시합니다. 범용 VSIX와 OS·CPU별 엔진에 로그인 없이 접근할 수 있는지 확인합니다.
2. 기존 제품 저장소에 같은 범용 VSIX로 `v0.1.104` 전환 릴리스를 준비합니다. 기존 업데이터는 해당 저장소의 `/releases/latest`와 `dynsight-0.1.104.vsix`의 정확한 경로를 사용합니다.

   ```sh
   mkdir -p legacy
   sha256sum dynsight-0.1.104.vsix > legacy/SHA256SUMS.txt
   gh release create v0.1.104 ./dynsight-0.1.104.vsix ./legacy/SHA256SUMS.txt \
     --repo mrdylee/vscode_extension_relation_window --verify-tag --draft --latest=false \
     --title "Dynsight v0.1.104 — dyTools 전환" --notes-file release-notes.md
   ```

3. 기존 저장소가 공개된 기간에 초안을 최신 정식 릴리스로 게시합니다. 로그인 없이 기존 저장소의 `/releases/latest`가 `v0.1.104`를 반환하는지 확인합니다. 두 저장소의 범용 VSIX SHA-256은 같아야 합니다.
4. 0.1.102가 설치된 창에서 **Dynsight: Check for Updates → Update → Reload Window**를 실행합니다. 설치 버전이 0.1.104인지와 엔진 시작을 확인합니다. 설치를 마친 창은 이후 dyTools에서 업데이트합니다. 자동 확인은 하루 한 번이므로, 공개 기간을 놓친 사용자는 dyTools에서 VSIX를 수동 설치할 수 있습니다.
