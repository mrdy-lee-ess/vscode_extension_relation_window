# Dynsight Engine Watchdog Implementation Plan

> **For agentic workers** Use `superpowers:executing-plans` for inline implementation. Use `superpowers:subagent-driven-development` when the user requests parallel agents.

**Goal** — End an unresponsive engine without interrupting healthy indexing or another window.

**Architecture** — Exchange a sequenced probe through the command pipe and IPC. Check queued analysis and dispatched navigation separately in the engine's main thread. Reuse the workspace's existing engine-failure handling and rebuild.

**Tech stack** — TypeScript, Node.js 22 child processes and worker threads, `node:test`.

## 1. Check the connection

- [x] In `test/engine-accuracy.test.mjs`, start a real engine, pause it with `{type: 'foreground', active: false}`, and assert that probing with `{type: 'watchdog-ping', sequence: 1}` returns `{type: 'watchdog-pong', sequence: 1}`. Advance the child's timer under a test clock while keeping both channels open and assert that it stops when host probes cease. Use a silent child and a mock host clock to assert that the host emits `ERR_DYNSIGHT_ENGINE_UNRESPONSIVE` and terminates the child.
- [x] Run `npm run build && node --test --test-name-pattern='watchdog.*(probe|host|engine)' test/engine-accuracy.test.mjs`. These cases must fail on the original implementation.
- [x] In `src/engine-watchdog.ts`, implement a 5-second timer that passes the current time and flags tick gaps over 10 seconds or a backwards clock. In `src/analysis-process.ts`, send numbered probes, accept only newer responses to sent probes, reset the window after a gap, and end just the owned child after 30 seconds. In `src/analysis-worker-entry.ts`, echo probes in the main thread and expire a missing host. Use the existing graceful shutdown and bound delivery of fatal errors before exit.
- [x] Rerun the connection tests and verify the fresh confirmation window after a clock gap.

## 2. Check work progress

- [x] Drive the actual engine clock with an unanswered relation transfer and a live probe every tick. Assert that 180 seconds elapse before cancellation, 30 seconds elapse before fatal timeout, and panel switches preserve elapsed foreground time. Use the work tracker with real atomic flags to assert that queueing requests does not extend the current request, normal progress extends it, and completion clears cancellation.
- [x] Run `npm run build && node --test --test-name-pattern='watchdog.*(work|transfer|progress)' test/engine-accuracy.test.mjs`. Verify that work stalls are still undetected before implementing the tracker.
- [x] Keep ordered analysis IDs and optional cancellation flags in the tracker in `src/engine-watchdog.ts`. Start the navigation tracker at dispatch. Update progress from Worker messages in `src/analysis-worker-entry.ts` and from throttled disk-write checkpoints in `src/analysis-worker.ts`. A stalled relation request sets its atomic cancel flag, then gets 30 seconds to finish. A stalled noncancellable request or expired cancellation emits a specific error and ends that engine.
- [x] Rerun the focused cases and the existing process-lifecycle tests.

## 3. Review and verify

- [x] Inspect stale responses, timer cleanup, background pause, cancellation and per-window isolation. Verify that the operation which stalled engine navigation cannot block the extension host on fallback. Keep its query and index version in the local engine error so other queries can use the accepted index.
- [x] Run type checking and the unit, worker, memory, packaging and macOS VS Code test suites on Node 22. Measure the existing G4MCA fixture through a real VS Code window and confirm that the worker stays available through normal indexing and exits with its host.

## Verification

Node 22.23.5 passed 1,207 automated tests. The packaged extension and macOS VS Code integration and large-workspace tests passed. With the actual timers and an open connection, the host killed a suspended engine after 30.7 seconds and an engine without host probes exited after 30.0 seconds.

The watchdog build preceding the navigation fallback safeguard indexed 4,046 G4MCA files in 333.1 seconds without a watchdog exit. The representative graph matched the host index and the engine exited with VS Code. The final fallback safeguard passed the regression and macOS integration tests.
