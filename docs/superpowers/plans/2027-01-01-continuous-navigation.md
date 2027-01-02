# Continuous navigation implementation plan

**Goal** — Keep local C search and navigation usable during the deferred analysis interval.

**Architecture** — Use the active file revisions in the paged index. Publish basic results separately from the detailed cache. Keep the current trust, saved-source and explicit consent checks for AI.

**Tech stack** — TypeScript, VS Code Extension Host, SQLite navigation pages, Node tests.

## Verification and implementation

- [x] In `test/evidence-search.test.ts`, ask about a definition beyond the previous total text limit. Verify the existing failure with `node --import tsx test/evidence-search.test.ts`. In `src/evidence-search.ts` and `src/navigation-query-worker.ts`, use indexed matches to bound preparation, retain real source coordinates and label limited scope. Verify answers from one question cannot reuse unrelated snippets.
- [x] In `test/workspace.test.mjs`, check a saved edit can update direct callers while `workspace.diagnostics.index.deferredUpdate` remains set. Use `src/workspace.ts` and the existing analysis and navigation workers to separate immediate source publication and basic relations from delayed callback propagation. Verify replacements, dependent changes and cancellation with `npm run test:worker`.
- [x] In `test/code-investigation.test.ts` and `test/scope-folders-host.test.ts`, cover mixed Korean and English queries, unsaved edits, obsolete replies and unchanged result links. Implement local-only search in `src/code-question.ts`, `src/navigation-query.ts` and `src/investigation-service.ts`. Verify a returned definition opens in Relation and Context without triggering detailed analysis.
- [x] Expose source search readiness and the actual remaining work in `src/diagnostics.ts`, `src/issue-report-service.ts` and `webview/diagnostics.ts`. Check the displayed text with `npm run test:ui` and update the user guides.
- [x] Run `npm run typecheck`, `npm test` and the isolated VS Code suites. Compare the reported question on a 5,034-file workspace before and after, verify the test VSIX and record verification limits.

## Verification notes

- The baseline accepted a saved edit on a 5,034-file test copy and then issued no question request while relations were pending. The updated extension showed search progress, returned three source lines and opened the first matching definition in both Relation and Context. The packaged build returned its local results in 2.37 seconds with ten changed files and also resolved the immediate caller. This is a single measurement after the files were indexed. The project-wide pass counter stayed unchanged during the search and click.
- The final package ran in an isolated VS Code host on Xvfb with the test runtime. The example used a v38 cache, including 5,013 restored files and 21 parsed files before editing. It did not measure a cold rebuild. The test used local questions with no external provider.
- When detailed analysis is deferred, direct navigation discards earlier macro expansions and callback inferences. Tests cover removed and redefined macros, `#undef`, repeated guarded includes, ambiguous preprocessing, changed function pointers and a prototype followed by a new definition.
