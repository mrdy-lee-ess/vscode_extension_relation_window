# Context annotations during edits Implementation Plan

> **For agentic workers:** REQUIRED EXECUTION SKILL: Use superpowers:executing-plans by default for continuous inline implementation. Use superpowers:subagent-driven-development only when the user explicitly requested subagents or parallel agent work. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Keep real Git history on a tracked file and group only outstanding edits as Uncommitted.

**Architecture:** Map preview lines to a pinned HEAD once in the existing Git session. Pass an explicit local line marker to the shared Context renderer. Leave the editor, Relation and indexing pipeline alone.

**Tech Stack:** TypeScript, Git CLI, diffArrays, node:test, Playwright, VS Code.

---

### 1. Line mapping and Git history

- [ ] In `test/context-git.test.ts` prefix the fixture with two lines and insert one body row. Check `assert.equal((await git.history(3,7,0,1))[0].hash, f.deletion)` and mixed blame. Check local replacements, removals and new functions.
- [ ] Run `node --import tsx --test test/context-git.test.ts`. Confirm the existing file-wide rejection fails these cases.
- [ ] Pin diff in `package.json`, lock it and include its license in `THIRD_PARTY_NOTICES.txt`. In `src/context-git.ts`, map unchanged lines, represent edits separately, translate the log range, and group retained HEAD ranges for a single blame command. Run the same tests and inspect the new dependency diff.

### 2. Host and Context rendering

- [ ] In `test/panel-layout.test.ts` verify `assert.equal(replies[0].commit.subject, 'Call leaf')` before committing. Check the edit and subsequent reselection. Use `test/context-git-ui.mjs` to assert `assert.match(await inline(2), /Uncommitted/)` and `assert.equal(await inline(3), 'none')` in both layouts.
- [ ] Run `node --import tsx --test test/panel-layout.test.ts` and `npm run build && node test/context-git-ui.mjs` before implementing the new messages. Verify the old warning or missing marker.
- [ ] Update `src/view.ts` and `webview/context-git.ts` for existing and new functions, hover, local grouping and summary ordering. Rerun the two commands and commit the tested change.

### 3. Review and verification

- [ ] Update `USER_GUIDE.md` and `USER_GUIDE.ko.md`. Check `git diff --check`, `npm run typecheck`, `npm test`, `npm run test:ui` and `npm run test:extension`. Review the complete diff from `001cd67`, fix findings test-first and retest.
- [ ] Verify the installed or development extension against a temporary tracked file before and after a commit. Record the local branch and checks. Leave publishing and merging out of scope.
