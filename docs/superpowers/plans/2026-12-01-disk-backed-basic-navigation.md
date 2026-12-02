# Disk-Backed Basic Navigation Implementation Plan

> **For agentic workers:** REQUIRED EXECUTION SKILL: Use superpowers:executing-plans by default for continuous inline implementation. Use superpowers:subagent-driven-development only when the user explicitly requested subagents or parallel agent work. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal** — Reduce G4MCA peak and idle memory while preserving the existing basic relation results.

**Architecture** — Store larger source versions alongside existing immutable navigation pages and read them on demand. Resolve literal arguments and explicit registrations using a file-local call-site lookup and keep the existing project-wide binding rules.

**Tech Stack** — TypeScript, Node.js 22, SQLite, VS Code, Tree-sitter C.

---

### Task 1 — Versioned source text

- [x] Add tests to `test/shared-search.test.ts` with two revisions of a Unicode CRLF source longer than 4,096 code units. Check that the published packet sends an empty text field and a source block, that the index exposes the original text via a getter, and that the old revision still returns its text after replacement. Include a large source with a small relation table and a second such source in the same index to exercise independent file names.
- [x] Run `node --import tsx --test --test-name-pattern 'source text' test/shared-search.test.ts`; the original packet still includes the full string.
- [x] Extend `src/navigation-pages.ts` using `navigation.source?: { offset: number; bytes: number }`. Stage the compressed serialized string in the `SearchStore.write()` callback with its relation tables. Retain the immutable file through the existing hard-link/copy path. Install `FileAnalysis.text` on the adopted view with a one-entry decoded-text cache and clear that entry when its owner leaves the index. Use a distinct file sequence for source-only packets.
- [x] Rerun shared-search and run `node --test test/analysis-worker.test.mjs test/workspace.test.mjs` on the freshly built bundle. Verify the cache restore, unsaved edits, and superseded revisions keep their previous behavior.

### Task 2 — Bounded registration and argument processing

- [x] In `test/function-arguments.test.ts`, instrument `FileAnalysis.references` and `programs` getters for two parsed C files. Assert file-local reading order and check one static callback target per file. In `test/explicit-callbacks.test.ts`, verify the next file's call-site table is acquired only after the first file's registration body is processed. Add a deterministic-clock test for a large pass with a bound on notifications and the completed count. Run both tests and observe the scope or event-count assertions fail.
- [x] In `src/function-arguments.ts`, replace the project-wide call map with a file lookup and one current call table. Reuse it for literal and inferred argument results. In `src/explicit-callbacks.ts`, build each raw call table when visiting its registration programs. Send stage start, periodic progress and final completion. Keep immediate function progress for small passes.
- [x] Run `node --import tsx --test test/function-arguments.test.ts test/explicit-callbacks.test.ts test/pointer-calls.test.ts test/macros.test.ts`. Also run the bundled worker and workspace tests for cancellation and version reconciliation.

### Task 3 — Verify in the extension

- [x] Under the pinned standalone Node runtime, run the project unit, worker, memory and type suites. Run `scripts/test-extension.mjs` using an isolated VS Code profile.
- [x] Run both implementations with the same 4,046 G4MCA files and record the simultaneous host and engine RSS at peak and idle. Compare the representative symbol's callers, callees, call sites, first lookup and repeated p95. Record exact validation settings, diagnostics and which measurements satisfy 1 GB.
- [x] Review the diff for scope, edit/cancel behavior, versioned snapshots, and pipe or disk cleanup. Keep unrelated existing edits intact and preserve the non-destructive implementation result for the user.

### Task 4 — Bound cache serialization

- [x] Add a fixture to `test/analysis-cache.test.ts` with 768 reference rows sharing one 256KiB name and a sentinel getter at row 767. Assert the 64MiB cache limit fires before the sentinel is read and the previous manifest survives.
- [x] Add an ordinary large-row fixture containing Unicode, changed references and a removed derived field. Assert the existing reader restores the same raw and derived views.
- [x] Run `node --import tsx --test test/analysis-cache.test.ts` and observe that the previous writer reads the sentinel before reporting a size limit.
- [x] In `src/analysis-cache.ts`, emit JSON properties with bounded batches for large arrays, check cumulative bytes before appending each batch, and hash the bytes written. Preserve the existing manifest and record structure and the previous generation on errors.
- [x] Rerun unit and worker/cache integration tests, then repeat the isolated G4MCA measurement with cache request timestamps and compare the exact navigation result.

## 1GB 계측 판정

- [ ] 호스트·엔진 동시 RSS 1GB 목표는 미달이다. 최종판 피크는 2.63GB, 유휴 중앙값은 1.84GB다. [G4MCA 측정 보고서](../../../test-results/g4mca-basic-memory-2026-12-01/측정보고서.md)
