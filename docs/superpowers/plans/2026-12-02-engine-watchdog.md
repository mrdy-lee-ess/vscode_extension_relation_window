# Dynsight Engine Watchdog Implementation Plan

> **For agentic workers** Use `superpowers:executing-plans` for inline implementation. Use `superpowers:subagent-driven-development` when the user requests parallel agents.

**Goal** — End an unresponsive engine without interrupting healthy indexing or another window.

**Architecture** — Exchange a sequenced probe through the command pipe and IPC. Check queued analysis and dispatched navigation separately in the engine's main thread. Reuse the workspace's existing engine-failure handling and rebuild.

**Tech stack** — TypeScript, Node.js 22 child processes and worker threads, `node:test`.

## 1. Check the connection

- [ ] In `test/engine-accuracy.test.mjs`, start a real engine, pause it with `{type: 'foreground', active: false}`, and assert that probing with `{type: 'watchdog-ping', sequence: 1}` returns `{type: 'watchdog-pong', sequence: 1}`. Advance the child's timer under a test clock while keeping both channels open and assert that it stops when host probes cease. Use a silent child and a mock host clock to assert that the host emits `ERR_DYNSIGHT_ENGINE_UNRESPONSIVE` and terminates the child.
- [ ] Run `npm run build && node --test --test-name-pattern='watchdog.*(probe|host|engine)' test/engine-accuracy.test.mjs`. These cases must fail on the original implementation.
- [ ] In `src/engine-watchdog.ts`, implement a 5-second timer that passes the current time and flags tick gaps over 10 seconds or a backwards clock. In `src/analysis-process.ts`, send numbered probes, accept only newer responses to sent probes, reset the window after a gap, and end just the owned child after 30 seconds. In `src/analysis-worker-entry.ts`, echo probes in the main thread and expire a missing host. Use the existing graceful shutdown and bound delivery of fatal errors before exit.
- [ ] Rerun the connection tests and verify that a fresh probe following a clock gap renews the connection.

## 2. Check work progress

- [ ] Drive the actual engine clock with an unanswered relation transfer and a live probe every tick. Assert that 180 seconds elapse before cancellation, 30 seconds elapse before fatal timeout, and resuming the panel begins a fresh window. Use the work tracker with real atomic flags to assert that queueing requests does not extend the current request, normal progress extends it, and completion clears cancellation.
- [ ] Run `npm run build && node --test --test-name-pattern='watchdog.*(work|transfer|progress)' test/engine-accuracy.test.mjs`. Verify that work stalls are still undetected before implementing the tracker.
- [ ] Keep ordered analysis IDs and optional cancellation flags in the tracker in `src/engine-watchdog.ts`. Start the navigation tracker at dispatch. Update progress from Worker messages in `src/analysis-worker-entry.ts` and from throttled disk-write checkpoints in `src/analysis-worker.ts`. A stalled relation request sets its atomic cancel flag, then gets 30 seconds to finish. A stalled noncancellable request or expired cancellation emits a specific error and ends that engine.
- [ ] Rerun the focused cases and the existing process-lifecycle tests.

## 3. Review and verify

- [ ] Inspect stale responses, timer cleanup, background pause, cancellation and per-window isolation. Reproduce each issue found and verify its fix.
- [ ] Run `npm run typecheck`, `npm test`, `npm run test:worker`, `npm run test:memory`, and the macOS VS Code extension tests. Measure the existing G4MCA fixture through a real VS Code window and confirm that the worker stays available through normal indexing and exits with its host.
