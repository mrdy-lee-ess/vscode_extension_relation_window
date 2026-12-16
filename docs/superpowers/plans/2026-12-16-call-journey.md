# Call Journey and Call Sites Implementation Plan

> **For agentic workers:** REQUIRED EXECUTION SKILL: Use superpowers:executing-plans by default for continuous inline implementation. Use superpowers:subagent-driven-development only when the user explicitly requested subagents or parallel agent work. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Keep visited call paths visible and show the surrounding source in Relation details.

**Architecture:** RelationView owns history and resolves call locations from the active index. The webview draws the trail, emphasizes existing connectors and accepts only the latest popup reply.

**Tech Stack:** TypeScript, VS Code Webview, CSS, Node test runner and Playwright.

---

### Task 1. Source windows

- [ ] In `test/relation-navigation.test.ts`, request each occurrence of a repeated call and assert `preview.text === lines.slice(firstLine, firstLine + 7).join('\n')`. Check stale requests, CRLF and paged build contexts.
- [ ] Run `node --import tsx --test --test-name-pattern='call site preview' test/relation-navigation.test.ts` and confirm missing replies.
- [ ] In `src/view.ts`, validate `requestCallSite` against `currentGraph()`, resolve `fileAt(uri, context)` and return the clipped window under `callSitePreview`. Re-run until green.

### Task 2. Journey state and Context

- [ ] In `test/relation-navigation.test.ts` select B, C, Side from A. Expect `['A', 'B', 'C', 'A', 'Side']`. Check replay after collapse, group selection, direction, duplicate names, recursion and reset.
- [ ] Run `node --import tsx --test --test-name-pattern='journey' test/relation-navigation.test.ts` and confirm missing history.
- [ ] Extend `src/view-state.ts` and `src/view.ts` with ordered steps, ancestor lookup by node key, and `previewJourney` validation. Re-run and verify the editor and expansion state are unchanged.

### Task 3. Relation UI

- [ ] In `test/ui.mjs` exercise snippet requests, hover, focus, delayed replies, selected connectors, branch changes and Context actions. Verify missing UI with `npm run test:ui`.
- [ ] In `webview/main.ts` and `webview/styles.css` render one keyboard-accessible strip, exact connector segments and one code viewport in the popup. Match the current request ID and use text nodes for code.
- [ ] Run `npm run typecheck`, `npm test` and `npm run test:ui`. Inspect screenshots in both themes and narrow panels. Fix regressions, commit and fast-forward local main after verification.
