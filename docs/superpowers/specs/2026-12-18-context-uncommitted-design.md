# Git annotations while editing a tracked file

The user approved retaining committed history in Context and marking only edited regions as `Uncommitted`. Keep the existing Combined and Separate layouts, subdued labels, gutter markers and hash, author, date and subject order. Changes outside a function must leave that function's history intact.

Compare the exact indexed preview text, including editor changes, with one decoded HEAD blob. Normalize line endings and use a bounded in-memory line diff only when they differ. Reading the working file misses unsaved edits. Running blame directly on the buffer does not provide the HEAD coordinates needed by line history. Avoid writing source copies and leave the index and working tree untouched.

Use equal lines as anchors for the function's original range. Use its committed coordinates for the summary, earliest revision, history pages and patches. With no reliable correspondence, omit unrelated history. Query blame only for retained parts of the visible preview. Added and replaced rows carry an explicit uncommitted marker. A local deletion leaves no row to annotate.

Group consecutive local edits. Keep the latest committed function summary even if the name line is edited. Display a local label beside the edited name. Newly inserted functions have no History button. Keep hover-only annotations outside the selected function. Reselection after committing must refresh the snapshot. Preserve trusted-workspace, cancellation, missing Git and untracked-file behavior. If a comparison exceeds its budget, give an unavailable notice instead of showing guesses.

Use real Git, panel and browser tests to check shifted ranges, adjacent functions, local edits mixed with older commits, deleted rows, CRLF, new functions, stale replies and both response orders. Review the diff against the release and run the VS Code integration checks.
