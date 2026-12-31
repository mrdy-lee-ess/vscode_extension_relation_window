# Hybrid code investigation implementation plan

Use Superpowers executing-plans. Preserve the local question path, consent before every AI investigation, active source scope and saved index checks. Keep the default Codex first pass lightweight and allow at most one follow-up with new evidence. A pinned model stays pinned. No project or question identifiers in product code.

1. [x] Measure command to rendered answer on five VS Code workspaces. Add failing tests for the CLI terminal event and source isolation, then optimize src/cli-callback-provider.ts. Keep failure, abort and size limits. Compare on the same known questions. Record the fraction of correct answers visible within five seconds including initial local results and excluding human wait.
2. [x] Freeze unseen questions, expected facts and source ranges from independent source inspection before search. Run each once in VS Code. Check prompt digests and manually grade branch, value and order against the frozen reference. Keep first observations separate from replays.
3. [x] Reproduce missing evidence on synthetic C in test/evidence-search.test.ts. Fix preparation and escalation in src/evidence and src/evidence-search.ts. Preserve existing results and fail closed on insufficient evidence. Check known and unseen cases separately, including unnecessary second requests.
4. [x] Add failing navigation tests. Connect verified evidence to the existing Relation view in src/investigation-service.ts using real source locations. Preserve locks, unrelated navigation and Context. Verify in VS Code and update both user guides.

At each step review the diff and failure cases, correct defects, repeat focused tests and record limitations before continuing. Finish with typecheck, build, unit and worker suites. No release or changes to the five source projects.
