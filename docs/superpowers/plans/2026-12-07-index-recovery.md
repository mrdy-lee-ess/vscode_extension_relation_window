# Index recovery implementation plan

Use Superpowers executing-plans inline. Verify each regression on the original behavior and after its fix.

1. Exercise SQLite automatic rollback in `test/shared-search.test.ts`. Correct transaction cleanup in `src/search-store.ts` and verify distinct symbol identities after retry.
2. Exercise failed discovery, missing scratch storage and failed writes in `test/workspace.test.mjs`. Update `src/workspace.ts` and diagnostics. Verify successful empty discovery, resumed analysis and restart.
3. Exercise damaged reuse, missing metadata, settings churn and overlapping saves in `test/analysis-cache.test.ts`. Update `src/analysis-cache.ts` and verify legacy, selected profile and killed writer behavior.
4. Run type checking, build, unit and worker suites. Review failure ordering and extend regression coverage until the reviewed scenarios pass.
