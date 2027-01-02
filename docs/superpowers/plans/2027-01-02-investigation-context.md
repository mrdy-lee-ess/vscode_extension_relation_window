# Questions project context implementation plan

Use Superpowers subagent-driven development and test-driven development. Work in the isolated feature worktree. Keep existing consent and caller checks.

1. Reproduce the single-fragment search miss. Add failing tests for direct and ambiguous headers, visible symbols, active code, build context, module fallback and bounded paged navigation. Implement the overview in investigation-context.ts using existing index records. Bind a navigation query to one snapshot.
2. Test first-request context, hidden paths, invalid claims, cancellation, scope, byte budgets and structured follow-up. Implement projection in investigation-agent.ts with the existing symbol handles and separate hint and evidence lifetimes.
3. Test a compound lookup through the question and evidence queries. Wire optional context after explicit investigation consent in investigation-service.ts. Keep normal search and quick explanation unchanged.
4. Replay JF3 and evaluate independently authored examples. Compare Enter against the fixed baseline and record setup time, limitations and account-free checks separately. Use independent specification and code reviews. Fix confirmed findings and rerun affected tests.
5. Verify type checking, unit, worker and extension tests. Package, install on WSL and verify resources. Integrate and push main after review, confirm remote revision.
