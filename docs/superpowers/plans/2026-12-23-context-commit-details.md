# Context commit details implementation plan

> **For agentic workers:** REQUIRED EXECUTION SKILL: Use superpowers:executing-plans by default for continuous inline implementation. Use superpowers:subagent-driven-development only when the user explicitly requested subagents or parallel agent work. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal** Open the selected commit in Context with one click.

**Architecture** Use the preview session to validate the selected hash, read details with Git and handle replies in the shared webview. Keep History's function diff alongside commit details.

**Tech Stack** TypeScript, Git CLI, node:test, Playwright and VS Code.

---

### 1. Commit lookup

- [x] Add a multiline commit with multiple files to `test/context-git.test.ts`. Assert `assert.equal(detail.message, message)` after HEAD advances. Check `details` on a blame hash and reject unrelated hashes in `test/panel-layout.test.ts`.
- [x] Run `node --import tsx --test test/context-git.test.ts test/panel-layout.test.ts` and verify missing details. Add the bounded lookup to `src/context-git.ts` and route the preview request in `src/view.ts`. Rerun and commit.

### 2. Click targets and details

- [x] In `test/context-git-ui.mjs`, check `assert.equal((await requests()).at(-1).hash, added.hash)` on a body annotation. Check the summary, name, history, stale replies, local changes, navigation and closing in both layouts. Run `npm run build && node test/context-git-ui.mjs` and confirm the missing control.
- [x] In `webview/context-git.ts` and `webview/styles.css`, add buttons and one details view. Preserve grouping, keyboard access, source selection and History diffs. Rerun the browser tests and inspect both screenshots.

### 3. Verification

- [x] Document click behavior in `USER_GUIDE.md` and `USER_GUIDE.ko.md`. Review changes against `9e67793`. Run `git diff --check`, `npm run typecheck`, `npm test`, `npm run test:ui` and `npm run test:extension`. Commit the verified local changes.
