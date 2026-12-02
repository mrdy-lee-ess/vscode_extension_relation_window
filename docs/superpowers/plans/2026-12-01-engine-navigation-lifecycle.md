# Engine Navigation and Lifecycle Implementation Plan

**Goal** — Run interactive Relation queries in the existing independent Dynsight process and stop that process with its owning extension host.

**Architecture** — Publish the host's accepted source and build views in the existing session SQLite. A query thread inside the native engine reads those versions and their immutable navigation pages. The UI validates the request and index generation before applying a result.

**Tech Stack** — TypeScript, VS Code, Node.js 22 child process and worker threads, SQLite.

- [x] Write failing tests in `test/engine-accuracy.test.mjs` for the actual engine resolving a source view, building its graph, rejecting stale versions, and resolving source/build views independently. Keep the current RelationIndex as the expected-result source. Implement disk descriptors and view revisions in `src/navigation-pages.ts`, `src/search-store.ts`, and `src/relations.ts`. Route typed requests in the existing engine.
- [x] Write a view regression that completes a previous cursor request last and verifies that the latest selection remains visible. Use engine requests in `src/workspace.ts`, `src/view.ts` and the callback function picker. Await asynchronous view operations in existing tests and run unit and actual VS Code tests.
- [x] Write process tests for graceful shutdown via command EOF, host process death with the analysis thread paused, and one extension workspace disposing without affecting another engine. Export async `deactivate` and close the engine's streams or terminate its PID on timeout. Verify the packaging build, full regressions, and G4MCA parity and performance.

## Verification

The native engine matched the host in 6,021 eBSC graph queries. The real VS Code integration test and the G4MCA run both confirmed the engine PID disappeared after VS Code shut down. The simultaneous G4MCA RSS peak was 2.22 GB. See the [measurement report](../../../test-results/g4mca-engine-queries-2026-12-01/측정보고서.md).
