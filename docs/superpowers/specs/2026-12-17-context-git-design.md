# Git history in Dynsight Context

## Scope

Keep Git annotations inside the shared Context pane in both layouts. Leave Relation, popups, Journey and editor commands alone. Show code immediately. A compact row below the path names the enclosing function and displays the latest commit's short hash, author, date and subject in Git log order. Prefer the function definition extent containing the preview offset. At a call this is the caller. Outside a definition, keep line hover only. Do not infer a range from the 201 displayed lines.

## Interaction

Always show the function's latest commit beside its name. Use the analyzer's name line even for multiline definitions and selections inside the body. Keep the summary above the code when the function name is outside the preview. In the body, omit lines from the earliest commit in the local range history, blank lines and standalone braces. Consecutive edits with the same hash share one label on the first visible code line and a thin gutter marker. Split runs when the hash changes. Keep the same field order for inline labels and tooltips. Use 55% opacity for inline labels except in high contrast. Hover for the exact line commit. Adjacent functions keep hover only.

Keep source selection, copying, horizontal scrolling and click navigation intact. History expands a scrollable list in Context with the same four fields in Git log order. Load older pages on demand. Selecting a commit expands the function's unified diff inside Context. Preserve source scroll, use native buttons and text, label controls and support both VS Code themes.

## Data and limits

Use trusted local file previews only. Bind requests to the current preview, never accept a Git path or revision from the webview. Pin the local HEAD and compare the decoded committed blob with indexed text, tolerating BOM and line endings. If the file differs, mark the preview as changed and withhold ambiguous line numbers. Missing Git, non-repositories and untracked files leave code usable without Git controls.

Use Git line history across the full definition, including body-only edits and removals. Fetch blame for the displayed lines and the range's commit hashes once when navigation settles. If the baseline cannot be established, retain hover details without guessing changed ranges. Fetch history pages and individual patches only on interaction. Use argument arrays, no shell, no optional writes, bounded execution and output, ignore stale responses and cancel superseded work. Do not run Git while indexing. History is limited to local Git's tracking across moves and merges.

## Acceptance

Exercise real temporary repositories, multiple functions, deletion, initial commit, non-ASCII paths, modified files and stale requests. Check both layouts, hover, navigation, selection, history, inline diff and quick context changes. Run typecheck, build, unit and browser suites. Verify compatibility with the local main snapshot without altering the existing user changes.
