# Context Git Implementation Plan

> **For agentic workers:** REQUIRED EXECUTION SKILL: Use superpowers:executing-plans by default for continuous inline implementation. Use superpowers:subagent-driven-development only when the user explicitly requested subagents or parallel agent work. Steps use checkbox (`- [x]`) syntax for tracking.

**Goal:** Read function and line history in Context while keeping source navigation intact.

**Architecture:** Resolve function extents from the active analysis file in the extension host. Pin a Git snapshot on demand and route bounded results to the requesting Context instance. Keep annotations and diff state local to that preview.

**Tech Stack:** TypeScript, Node execFile, Git CLI, VS Code webviews, node:test, Playwright.

---

### 1. Git data

- [x] In `test/context-git.test.ts` create a temporary nested C source, change a body, remove a statement, then change another function. Assert the latest function change, commit metadata, paged history, exact patch, hover on an older line and changed/untracked fallbacks. Include this file in `package.json`.
- [x] Run `node --import tsx --test test/context-git.test.ts` and observe missing Git behavior.
- [x] Create `src/context-git.ts`. Resolve HEAD and decode its blob using the source encoding. Use `git log -L start,end:file --no-patch` for metadata and the same walk with `--skip=N -n1` for a selected patch. Use `git blame --line-porcelain -L start,end` once per settled preview. Pass only local arguments and bound each operation.
- [x] Repeat the focused test and require all Git checks to pass.

### 2. Preview ownership

- [x] In `test/panel-layout.test.ts` use the analyzer and a real Git file. Assert enclosing function selection, separate/combined reply routing and rejection of stale request IDs. Run `node --import tsx --test test/panel-layout.test.ts` before wiring and verify the missing reply.
- [x] Update `src/view-state.ts` and `src/view.ts`. Bind a preview ID to the indexed source, derive the function extent by offset and send replies only for current trusted previews. Invalidate on a source or selection change and on disposal.
- [x] Repeat the panel test and run `npm run typecheck`.

### 3. Context controls

- [x] Write Playwright assertions for both layouts in `test/context-git-ui.mjs` using the bundled webview. Exercise hover, history, inline diff, narrow width, stale replies and fallback. Run `npm run build && node test/context-git-ui.mjs` and observe the missing request.
- [x] Add Context controls in `webview/context-git.ts`, wire `webview/main.ts` and style only Context in `webview/styles.css`. Use text nodes for all commit and patch data. Register the UI test in `package.json`.
- [x] Repeat the browser test. Document the behavior and limits in `USER_GUIDE.md` and `USER_GUIDE.ko.md`.

### 4. Verification

- [x] Run `npm run typecheck`, `npm test`, `npm run test:ui`, `git diff --check`. Check the same changes on a local main snapshot. Keep unrelated edits intact and leave release and integration decisions to the user.

### 5. Inline history in Context

- [x] In `test/panel-layout.test.ts` select a call below a multiline function name in a preview starting partway through a file. Verify the reported name row and the distinct commits for an addition and an edit. Run `node --import tsx --test test/panel-layout.test.ts` before and after updating `src/view.ts`.
- [x] Extend `test/context-git-ui.mjs` for the muted function annotation and the body line's own author, date and subject. Test late replies, long code and unchanged source selection. Run `npm run build && node test/context-git-ui.mjs` before and after updating `webview/context-git.ts` and `webview/styles.css`.
- [x] Update both guides, recheck the two layouts in VS Code and rerun step 4 on both trees.

### 6. Group changes

- [x] Verify the first commit of a function with `node --import tsx --test test/context-git.test.ts test/panel-layout.test.ts` before and after passing the baseline hash and name row through `src/context-git.ts` and `src/view.ts`.
- [x] Run `npm run build && node test/context-git-ui.mjs` before and after grouping changes in `webview/context-git.ts` and adding the gutter marker in `webview/styles.css`. Check a new function, consecutive edits, distinct neighboring commits and separated edits from the same commit.

## Verification on macOS

Node 22 type checks, builds and browser tests passed in both trees. The working branch passed 1,188 tests. Local main at 66fe6a3 with the feature applied passed 1,471 tests with three existing skips. An isolated VS Code host with two local Git commits verified automatic summaries in both layouts, automatic line blame for both layouts, history, a selected patch and an unchanged editor cursor.
