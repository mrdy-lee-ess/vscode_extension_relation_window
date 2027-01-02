# Investigation implementation plan

1. Freeze the original worker and preserve the failed search experiment outside the feature branch. Run baseline navigation tests.
2. Add failing navigation tests and implement a read-only probe in src/investigation-probe.ts and src/navigation-query.ts. Verify revision-local search, callers, callees, reads, writes, inputs, calls via callbacks, branches, truncation and scope isolation.
3. Add failing local question tests, then repair generic subject coverage and structural evidence ranking. Retest negative queries, stale state, compact and paged indexes.
4. Add tests for a bounded model plan and evidence ledger in src/investigation-agent.ts. Enforce traceability and uncertainty, stop on stale, repeated or exhausted work. Exercise scripted tools through the real index without external requests.
5. Connect consent, lifecycle and clickable evidence to Dynsight Questions and Investigation. Maintain the existing local search and optional quick explanation. Test cancellation, source sharing boundaries and visible status.
6. Review each component, then run the integrated evaluation, typecheck, build, unit and worker checks. Validate the packaged VSIX and the WSL host. Only publish to main with no known unresolved review defects.
