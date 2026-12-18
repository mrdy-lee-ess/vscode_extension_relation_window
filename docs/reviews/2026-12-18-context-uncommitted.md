# Context annotations during edits

Reviewed the local changes from `001cd67` through `3177faf` against the [design](../superpowers/specs/2026-12-18-context-uncommitted-design.md). This review covers Git reads, line matching, function history, the host message boundary and both Context layouts.

## Findings and fixes

- The original file-wide mismatch check hid committed history after any edit. The Git, panel and UI tests failed before implementation. The fix compares the preview against a pinned HEAD in memory and queries blame only for retained ranges. The tests cover staged and unsaved edits, line shifts, deleted spans, a repeated line, commit paging and stale previews.
- A body change could remove every matching line of a one-line function. The matching signature now preserves its history while its changed line remains Uncommitted. A replacement with a different name does not inherit the old one-line function.
- A new function with a split declaration could display two labels. The group now labels the name once. An identical return type at the start of adjacent functions could borrow the wrong commit, including that of a deleted comment. Focused insertion and deletion tests cover the corrected alignment.

## Verification and limits

Local macOS checks passed for type checking, build, 1,544 unit tests including three with GC enabled, browser checks for Combined and Separate, and the VS Code integration suite including engine shutdown. In an isolated VS Code workspace, edits on disk and in a dirty editor retained the committed summary and neighboring line history. Committing and reselecting the same symbol refreshed the labels. No changes to the user's Git index or source documents are needed.

The line diff uses a 250,000-row split limit, a 4,096-edit budget and an 80 ms diff timeout. Oversized comparisons show an unavailable notice. History requires a usable correspondence to the committed function. A complete rewrite without matching lines or a matching signature can lose that correspondence. Untracked files still have no committed history. Windows and WSL were not exercised in this local review.
