# Analysis process review-work

Reviewed the Dynsight memory fix against v0.1.101, including process startup and shutdown, cache restoration, rebuild, cancellation, and result transfer. The review covered the packaged worker entry point and the generation checks that protect the index from stale results.

## Findings resolved

1. An analysis process exit before cache initialization or during cached source discovery could leave startup waiting for a reply from a closed channel. Both cases reproduced with a real process exit. Requests now reject once the worker failure is known, and cache restoration retains the worker failure in diagnostics.
2. A process exit while manual rebuild opened the cache left the workspace marked as indexing. Rebuild now clears the flag for its own generation and records the failure. The next rebuild starts a fresh analysis process.
3. Three dirty edit events sent three cancellation messages for the same relation request. The host now sends one cancellation per request before the edit debounce.
4. The Worker cloned the serialized response buffer when relaying it to the analysis process. The message now transfers ownership of that buffer. The host decodes relationship results one file at a time.

## Verification

- The three process-exit regressions and the repeated-edit regression failed before the fixes and passed afterward.
- TypeScript and build checks passed. All 928 unit tests, 155 Worker and workspace tests, and six memory tests passed.
- Native macOS VS Code integration passed using the extracted VSIX. Its extension and analysis bundles match the tested build. The native large-workspace fixture indexed 2,501 files and returned 50,000 calls.
- An isolated macOS VS Code 1.147.0 session rebuilt the full JF3 scope in 215 seconds. It indexed 4,869 of 4,872 files, reported three headers that exceeded the 2,000,000-character limit, and accounted for every selected file. The detailed-analysis memory guard reported a partial index. Both processes survived, and the reference graph returned 75 sites for `SAFETY_SECTION_DIAG_MAX`.
