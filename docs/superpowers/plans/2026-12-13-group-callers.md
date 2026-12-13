# Grouped callers implementation plan

> **For agentic workers:** REQUIRED EXECUTION SKILL: Use superpowers:executing-plans by default for continuous inline implementation. Use superpowers:subagent-driven-development only when the user explicitly requested subagents or parallel agent work. Steps use checkbox (`- [x]`) syntax for tracking.

**Goal** Show repeated callers once and make each call location directly accessible.

**Architecture** Keep the original relations API. In the graph builder, group incoming definitions under their parent, expand the member set together and expose their locations using definitionCandidates. Use the existing details and preview messages for the webview.

**Tech Stack** TypeScript, node:test, tree-sitter, Playwright and the VS Code extension host.

### 1. Graph and host
- [x] In `test/core.test.ts` assert `assert.equal(group.sites.length, 301)` for a single grouped node before truncation. Test recursion, independent branches, combined direction and distinct implementations. Update `test/shared-search.test.ts` to check 16 raw callers, one graph row and 160 sites. Check preview and opening a non-first site in `test/relation-navigation.test.ts`.
- [x] Run `node --import tsx --test test/core.test.ts test/shared-search.test.ts test/relation-navigation.test.ts` and confirm failure at the grouped row count.
- [x] In `src/relations.ts` collect incoming definitions by name, pass the matching IDs through one incoming lookup, and keep recursion and budgets per visible branch. Register grouped definitions in `src/view.ts`. Rerun until green.

### 2. Webview
- [x] Add a two-file caller to `test/create-ui-fixture.ts` and exercise its popup in `test/ui.mjs`. Verify the old UI fails to show ×N and immediate site choices via `npm run test:ui`.
- [x] In `webview/main.ts` show the count and details on click, restore clicked details after expansion and distinguish paths and definitions. Verify click, preview, double-click, Escape and the single-site delay.
- [x] Update `USER_GUIDE.md` and `USER_GUIDE.ko.md` with the new interaction.

### 3. Verification
- [x] Run `npm run typecheck`, `npm test`, `npm run test:worker`, `npm run test:ui` and `npm run test:extension`. Verify all commands exit successfully.
- [x] Check JF3 with both indexes, including 26 sites at both levels and one site with copies excluded. Inspect `git diff --check` and commit only this feature locally.
