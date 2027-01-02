# Changelog

## Unreleased

- Give the selected AI a scoped overview of source files, direct includes and symbols on a confirmed investigation. It can refine a search using several terms and check the resulting source lines. Enter stays local.

- Add **AI 조사** to Dynsight Questions. With confirmation, investigate callers, data references and branches across files, inspect cited lines and distinguish verified operations from AI interpretations.
- Rank local results by the requested operation, label uncertain receive paths and support workspace-relative folder filters. Enter continues to search locally.

- Trace callbacks copied from a constant table through a local initialization structure into separate function pointers during basic analysis. Show the table assignment, argument and stored field in the call evidence.

- Recover missed callback and argument candidates on smaller projects when ordered analysis hits a limit. Preserve known local clears and retain independent queue traces after automatic cutoffs.
- Show basic registration counts, candidate links, deep analysis and queue work separately in Diagnostics. Keep queue limits visible across incremental edits and cache restores.

- Show registered callback candidates for fixed slots, conditional assignments, table getters, forwarded fields and simple structure copies during basic analysis. Refresh older v41 relations once and reparse only inputs that need the newer syntax facts.

- Keep explicit callback registrations and optional function arguments visible while detailed analysis is pending. Recheck names after edits and flag conditional or unknown storage locations.

- Recover missing callback candidates after ordered analysis reaches its limits in large projects. Diagnostics shows checked calls, new links and remaining unknowns. Preserve queue evidence, known overwrites and explicit work limits.

- Reuse unchanged pointer paths during callback analysis. Skip reevaluation when only an unused pointer argument or discarded return value changes.
- Trace callback candidates through supported FreeRTOS queue messages. Keep unresolved alternatives visible in the call graph.
- Continue bounded analysis for functions and loops that need more work. Report uncertainty on affected calls and preserve independent local results.
- Count affected files by cause even when the index retains only 64 detailed callback examples. Analysis caches v39 and v40 update automatically to v41.

## 0.1.130

- **Code Guide** uses the active MAP when listing callers and callees. Switching MAPs invalidates results from the previous selection.
- Multiple definitions for one function no longer repeat the same call site in **Code Guide**. Separate calls on the same line each keep their own source location.

## 0.1.129

- Click a function name in **Callees** to preview its definition in **Context** for both direct calls and callbacks. Choose **Call** in the popup to inspect the calling line. When several definitions are possible, choose one from the candidate list.
- Callback analysis follows more context arguments through external dispatchers and keeps entries separate when a loop copies a callback table. It uses enum values, switch cases and index exclusions to narrow the candidates at each call.
- Run **Dynsight: Rebuild Index** once for projects indexed with an earlier version. The analysis cache format is now version 34.

## 0.1.128

- **Context** keeps the latest function commit and **History** visible while you edit a tracked file. Each consecutive group of added or modified lines gets one **Uncommitted** label. Unchanged lines retain their original commits, even when edits shift line numbers.
- Saved, unsaved and staged edits are compared with HEAD as they appear in the preview. After committing, select the function again in Relation to refresh its history.

## 0.1.127

- **Context** shows the latest commit beside the function name. Lines changed together share one label with the short hash, author, date and subject. Open **History** to review the function’s commits and diffs.
- **Build** shows verified MAP links and distinguishes extracted commands from usable compiler options. You can select saved single-directory Make output in a .log or .txt file.
- Improved Make path handling and conditional header analysis. Analysis notices identify which macro limit was reached. Run **Dynsight: Rebuild Index** once for indexes created with cache versions earlier than 33.

## 0.1.125

- **Journey** now highlights the whole path to the selected function, including callback references and function declarations. Only calls get arrowheads.
- Hover over a function in Relation to preview up to seven lines of source, including for the root function. Switch between a call or reference and its definition or declaration. For callers with the same name, the preview follows the selected file and build context.

## 0.1.124

- Reopening an unchanged project now reuses saved analysis when a fixed work limit was reached. Analysis notices stay visible, and you can still rerun the analysis manually.
- Dynsight now finishes processing edits made during startup or a rebuild before marking the index ready.
- Use **Journey** in Relation to revisit calls and hover over call sites to preview their source. **Code Guide** stays available when the Salgu animation is off.
- Member references in shared headers now include uses across build translation units.

## 0.1.123

- **Callers** and **Callees** now show the linked implementation of direct calls at each level when the selected GNU ld MAP and GCC dependency files identify it.
- When several implementations remain possible, one row lists the candidate count separately from the number of call sites. Click the row to inspect the files and choose a definition before pinning or saving it.

## 0.1.122

- Use the same **Include** and **Exclude** rules for indexing, file watching, local macro and callback analysis, and AI. Dynsight asks for confirmation before expanding existing AI access.
- Type `App` for matching folders at any depth, `./App` for the top-level folder or `mock*/` for a folder pattern. The folder picker saves exact paths. Existing globs keep their meaning.
- A file excluded during analysis now leaves the index even if a previous edit is still being processed.

## 0.1.121

- Added regression tests for symbol search when resizing the panel, reopening results with the keyboard and clicking the last result in a short panel. The extension behaves the same as 0.1.120.

## 0.1.120

- Select a typedef, union or enum name in a C declaration to center Relation on that type and preview its definition in Context. Selecting a field still shows its reads and writes.
- Type selection respects local names inside guarded headers and types introduced by earlier includes. When definitions are ambiguous, choose from the visible candidates. Missing definitions clear the previous graph and preview.

## 0.1.119

- Salgu now wears a small apricot pendant on a coral collar. The updated artwork appears in the Relation header, code guide and all 40 animations.
- Fixed a clipped ear and paw when Salgu peeks in from the left.

## 0.1.118

- Click **Salgu** in the Relation header to ask English questions about callers, callees, references, variable reads and writes, definitions and analysis status. Open a result to jump to its source line. Salgu uses the local index and sends no AI requests.
- Salgu has new artwork and visits every 3–7 minutes while the panel is active. You can turn off automatic visits, the code guide or Salgu entirely. Reduced motion keeps the guide available without animation.

## 0.1.117

- Select the type name in a declaration such as `struct Motor motor;` to show `Motor` in Relation and preview its definition in Context. Selecting the field name still shows its read and write sites.
- Clear the previous graph and preview when the selected struct definition is unavailable. Show matching definitions when several are visible.

## 0.1.115

- Type a function or variable name directly in the Relation toolbar. When a graph is taller than the pane, the selected function stays vertically centered as results arrive until you move the graph.
- Distinguish direct calls, callback candidates, unexpanded macros, registrations, arguments and plain references by arrow direction and line style. Inspect the evidence in the details popup and the updated Korean and English guides.
- Keep unevaluated function expressions such as `sizeof(f())` in References without counting them as calls. The analysis cache version is now 32. Run **Dynsight: Rebuild Index** once when prompted.
- Recover a blank Relation panel when reopening it or returning from another tab.

## 0.1.114

- Group same-name callers under each parent in Relation. The ×N badge counts call and reference locations across files and build contexts.
- Click a counted function to preview individual locations. Double-click a location or press Enter to open it in the editor. Use **Open definition** to choose a grouped implementation.

## 0.1.111

- Reduce memory use when analyzing large workspaces and build configurations in WSL. Index large C headers and preserve partial results when analysis reaches a limit.
- Recover callback arguments across split switch cases and exclude C type keywords from function argument targets.
- The analysis cache version is now 31. Run **Rebuild Index** if prompted after upgrading.

## 0.1.110

- Open **Build** in the Relation footer to see the active linker MAP, matching evidence and optional compiler settings. Dynsight discovers GNU ld MAP files automatically and remembers the selected target per workspace.
- Resolve duplicate global C functions at the cursor when the linked objects and both GCC `.d` files identify a single definition. Keep the file chooser when evidence is missing, stale or ambiguous.
- Improve macro and callback indexing, memory use and cache restoration in large projects. The analysis cache version is now 27. Run **Rebuild Index** if prompted after upgrading.

## 0.1.108

- Update the panel’s analysis setting when the setting changes while VS Code is unfocused.

## 0.1.107

- Finish Rebuild Index and the initial index restore when the Dynsight panel is hidden or VS Code loses focus. Follow file discovery, analysis and cache saving in the status bar.
- Compute basic relationships once when detailed analysis is disabled. Preserve cache records that fit when individual files exceed the cache limit.
- Coalesce duplicate rebuild commands and preserve the last published cache when a save is cancelled or superseded.

## 0.1.106

- Preserve the current index when source discovery fails and recover from interrupted index saves or damaged cache files when a verified copy is available.
- Open the selected declaration in the editor and show the matching definition's callers and callees. Improve C call resolution across headers, typedefs and macro-generated signatures.
- Show nearby relationships first in large graphs and report omitted direct links when the node limit is reached.
- Align symbol positions in files with a byte-order mark and return partial results before a memory-constrained worker stops.
- Use the current dyTools GitHub address for update checks and engine downloads.
- Update the analysis cache compatibility version to 24. Run **Rebuild Index** when prompted after upgrading.

## 0.1.105

- Find indexed C functions and variables from the magnifying glass next to Help in the Relation view. Open a result with a click or Enter. The search opens over the panel without adding a toolbar row.
- Refresh open searches as the index becomes ready or VS Code returns to the foreground. Prefer exact spelling and case, retain the selected result during refreshes, and verify its source location before opening it.
- Index C sources using their configured file encoding, including EUC-KR and CP949, and detect UTF-16 files with a byte-order mark.
- Move automatic updates and engine downloads to dyTools. Reduce repeated pointer traversal during callback analysis and update the analysis cache compatibility version to 22.

## 0.1.103

- Run the C analyzer in a dedicated local Node.js engine. Opening the Dynsight panel installs the matching runtime and verifies its SHA-256. Future sessions reuse it.
- Read unopened local sources in the engine during initial indexing and cache validation. Open editor buffers keep their unsaved contents.
- Share search keys through a session SQLite database and link immutable navigation page files into the extension host on supported VS Code versions.

## 0.1.102 — 2026-11-22

- Expand Salgu to 40 animated scenes in the Relation view. Floor-level scenes leave through the side of the panel.
- Click Salgu to pause the scene for a blink and a heart. Set `dynsight.salgu.enabled` to `false` to hide Salgu immediately.
- Respect changes to VS Code’s Reduce Motion setting while Relation stays open.

## 0.1.101 — 2026-11-19

- Select `compile_commands.json` as a read-only build configuration to confirm recorded source membership without interpreting or running build scripts. Preserve multiple configurations and response-file dependencies. Unrecorded files remain unknown; a partial command database never proves exclusion or final link coverage.
- Preserve escaped quotes in Windows compile commands and literal percent signs, question marks and hash characters in build paths.
- Allow up to 64 macro expansion alternatives for an initializer, while function bodies retain their 32-alternative bound. Work, token, nesting, memory and cancellation protections still apply; omitted alternatives remain partial.
- Recover preprocessor-selected `if` headers that share a body and a trailing C `else`. Preserve common statements, source locations and literal branch selection, and keep real syntax errors visible.
- Preserve retained preprocessor directives during macro expansion and invalidate older analysis caches (compatibility version 21). Rebuild the index after installing this change.

## 0.1.100 — 2026-11-08

- Play one of 20 animated Salgu scenes in the visible, focused Relation view. Each appearance draws a fresh random interval of 10–20 seconds from the previous appearance's start.
- Restart the timer when a function name is clicked directly in the Relation graph. Wheel scrolling, dragging, variable selection, and graph refreshes from work in the editor preserve the running timer.
- Add yawning, dozing, curled-up naps, stretching, paw grooming, ear scratching, drinking, head tilts, tail wags, and rolling onto the back. Add blinking to the watching scene and keep breathing and leaning anchored to the sill.

## 0.1.99 — 2026-11-06

- Play one Salgu scene after one minute without input in the visible Relation view while VS Code has focus. Clicking, scrolling, or typing in the view starts a new wait. Editing in the main editor can continue during the wait.

## 0.1.98 — 2026-11-06

- Add Salgu, a cat that plays one of ten short scenes in the Relation panel. The panel waits three minutes after VS Code reports that the focused window is idle. Panel input restarts the wait, and reduced motion disables the animation.

## 0.1.97 — 2026-11-05

- Keep per-file symbols and direct references live while batching automatic macro/callback updates until one hour after the last actual C/H change. Duplicate save/watch notifications do not postpone the batch.
- Restore pending files and their deadline across restart, show Relations pending and Update now, and require saved source inputs before detailed analysis. Explicit updates reuse parsed files and bypass the wait.
- Reuse unrelated analysis groups, contextual index entries and cache records; keep shared headers as supporting context and follow actual callback and generated macro targets.
- Preserve the newest deadline across out-of-order file reads and keep the wait for restored unsaved editors. Discarded edits no longer delay a compatible selected-build cache.
- Keep analysis cache compatibility at 19; initial indexing, explicit rebuilds and deliberate analysis setting changes retain their existing behavior.

## 0.1.96 — 2026-11-04

- Restore the saved build configuration before checking its analysis cache, so an unrelated older basic cache cannot block a compatible selected-build cache.
- Retain source candidates and inherited analysis policy during startup, including explicit empty legacy roots, and reconstruct build-specific relationships from cached source analysis without reparsing unchanged files.
- Wait for startup before rebuilds and configuration changes, and protect incompatible or damaged selected caches until an explicit Rebuild index.
- Keep analysis cache compatibility at 19; existing version and configuration mismatch checks still apply.

## 0.1.95 — 2026-11-04

- Recognize the explicit Diab 5.9.6.7 option forms used by RBMS while keeping compiler defaults, generators and unknown options uncertain.
- Select overlapping Make object patterns using source prerequisites, preserve nested target paths, reject empty implicit stems and account for explicitly declared generated sources.
- Invalidate build metadata after folder changes and Windows URI aliases; distinguish C inputs from compiler option values and retain bounded multi-source contexts.
- Mark unresolved target-specific option appends partial and refresh previous build contexts using the updated extraction fingerprint.
- Use the D-shaped call-graph icon for the Dynsight panel.

## 0.1.93 — 2026-11-01

- Preserve both header re-entry paths when a conditional `#undef` or `#define` makes include-guard state uncertain during macro expansion.
- Keep known guard/reset behavior and invalidate derived callbacks after header edits, including disk-cache restoration.
- Advance analysis cache compatibility to 19 so older omitted-target results require Rebuild index.

## 0.1.92 — 2026-11-01

- Handle an include-guarded header prefix without repeatedly expanding it, while continuing to process directives after its guard.
- Give macro scanning and callback propagation separate cumulative function allowances; retain the 100,000-operation limit per phase and shared project accounting.
- Allow 1,024 callback storage slots/regions in whole-project analysis, preserving finite bounds, cancellation and heap protection for large diagnostic tables.
- Retain detailed source analysis and file coverage when an incomplete selected build yields no usable contexts, instead of showing an empty ready index.
- Advance analysis cache compatibility to 18. Actual RBMS verification retains all 147 files and completes local analysis with and without `Build_RBMS.bat` selected.

## 0.1.91 — 2026-11-01

- Preserve uncertainty when macro alternatives are truncated or a helper stops before writing a callback; retain known candidates and scope known omitted writes to their storage.
- Resolve nested Makefile working directories, computed names/targets, bounded eval-call includes, Makefile lists and read-only wildcard sources. Reuse shared target options within existing extraction bounds.
- Distinguish fixed analysis limits from interrupted/paused analysis and show when discovered build entries have not been selected.
- Advance analysis cache compatibility to17. Existing caches require Rebuild index; unsupported Diab options and generated artifacts remain partial.

## 0.1.90 — 2026-11-01

- Default Dynsight Help to a read-only plaintext guide without invoking the built-in Markdown preview or language service.
- Add one Markdown Preview dropdown with optional Markdown Preview Enhanced rendering, localized guides and text fallback when the selected preview is unavailable.
- Link directly to native extension management for workspace-only built-in Markdown disabling and Enhanced installation/enablement. Extension enablement remains a manual VS Code action.

## 0.1.89 — 2026-10-31

- Allow the guided AI setup to cancel and wait for an individual callback analysis, including its source preparation and model discovery, before changing providers or models. Keep setup and analysis mutually exclusive, and prevent a late picker if AI is turned off while waiting.
- Restore an available Copilot model by its selected ID after a model version update. Invalidate the old version's controller/cache, reuse the new version's cache on subsequent runs, and keep unavailable IDs paused without switching models.

## 0.1.88 — 2026-10-31

- Combine AI enable, provider and raw Copilot model settings into one Smart Analysis: AI control. Checking it immediately guides extension selection followed by model selection; changing the choice uses the same setting link.
- Discover model display names through the selected extension's catalog, with an explicit Default model choice for Claude Code/Codex. Save the completed pair together; cancelling a fresh enable turns AI off without saving a partial choice.
- Show the selected model in analysis status, preserve exclusive provider handoff and model-specific caches, and keep old commands/settings readable for compatibility without exposing string fields.

## 0.1.87 — 2026-10-31

- Use one installed Copilot, Claude Code or Codex extension for Smart Analysis, selecting and remembering one provider when several are installed.
- Automatically use the default model for Claude Code and Codex. Remove their model ID input/settings and ignore obsolete typed IDs; Copilot retains its available-model picker.
- Find the selected extension's bundled engine without separate CLI/path setup, cancel requests before switching providers and never fall back to another provider after failure.

## 0.1.86 — 2026-10-30

- Bundle separate Korean and English offline user guides with language switching, quick start, step-by-step Settings recipes, all visible settings/defaults and troubleshooting.
- Make Help · 사용법 easier to find in Relation, select the initial guide from VS Code display language and add explicit Korean/English guide commands.
- Link both manuals from the Settings screen and retain current Relation, Context and undo state while opening help.
- Preserve analysis cache compatibility 16 and existing analysis behavior.

## 0.1.85 — 2026-10-29

- Save the entire Relation tree in each slot, including the original root, caller/callee branches, expansion/collapse states and view options; restore the exact right-clicked symbol as the selection.
- Keep Following Selection or the existing pin state when recalling a slot, including across source/build indexes. Preserve existing slot locks and legacy records; re-save old descendant-only slots to capture the full tree.
- Make Backspace undo the latest expansion or collapse without returning to a previously selected function or changing the current Context preview.
- Keep the current view and undo history if opening a saved source fails, and prevent an earlier source-open timer from interrupting a later recall.
- Preserve analysis cache compatibility 16 and existing analysis limits.

## 0.1.84 — 2026-10-28

- Overlay each slot's padlock on its number so empty, unlocked and locked slots keep the same compact width.
- Preserve padlock clicks, symbol recall, saved-name tooltips and existing keyboard navigation.

## 0.1.83 — 2026-10-28

- Save five workspace-persistent function/variable views from a Relation symbol's context menu; restore tree options, expanded branches, Context and current source.
- Show the saved symbol name on slot hover; independently lock slots against replacement or clearing while keeping recall available.
- Use Backspace in Relation to undo expansions in reverse order, preserving the root, canvas position and repeated-key focus. Editable fields retain normal deletion.
- Reject stale save targets and ambiguous or unavailable symbols; preserve including-source contexts and report partial branch restoration.
- Fix obsolete Back snapshots surviving a source refresh during expansion. Analysis cache compatibility and existing analysis limits are unchanged.

## 0.1.82 — 2026-10-27

- Preserve both callback paths for conditional assignments and helper calls in logical expressions, including nested ternary expressions.
- Avoid expanding side-effect-free logical conditions into callback branches, preserving the function work budget for later calls.
- Retain GCC/Diab build context refresh and persisted callback results; advance analysis cache compatibility to 16.
- Existing propagation limits remain in force. Broad firmware analysis latency and reported private-project limit warnings are not claimed resolved.

## 0.1.81 — 2026-10-26

- Replace Make statement recognition with a bundled Tree-sitter Make grammar; preserve ordered includes, branch selection, target options and original source evidence.
- Correct quoted conditions, command-line precedence of define blocks, computed variable references and bounded foreach expansion for GCC and Diab C commands.
- Preserve BAT/SH traversal, read-only metadata, existing analysis limits and explicit uncertainty for unsupported operations. Advance cache compatibility to 15.
- Bundle a pinned grammar with a minimal empty-substitution fix; no compiler or runtime download is required.

## 0.1.80 — 2026-10-26

- Restore AI callback detection and displayed targets for basic-navigation files when a selected Build projection is empty or partial. Snapshot and project the same base/contextual indexes used by navigation.
- Keep basic and translation-unit AI evidence searches isolated; suppress duplicate raw call sites covered by Build contexts.
- Preserve cache restoration, manual target search/replacement and removal for fallback call sites. Existing candidate validation, request budgets, analysis cache compatibility and source-scope settings are unchanged.

## 0.1.79 — 2026-10-25

- Ship the Windows batch/Make and GCC/Diab context fixes listed in 0.1.78. The immutable 0.1.78 tag did not publish because the existing native diagnostic test failed on Windows.
- Synchronize that test with actual file indexing and View diagnostics rather than a fixed delay. Keep its mutation-limit and deletion assertions unchanged.

## 0.1.78 — 2026-10-25

- Repair Windows batch build discovery: case-insensitive environment and metadata names, PATH assignments, direct batch transfers, and read-only generated cfg/mk overlays.
- Resolve nested pure Make functions, lazy define blocks, target-specific and inherited module flags, pattern prerequisites and recursive build contexts.
- Preserve known compile commands after unsupported postprocessing; keep unknown pre-build effects and generated artifacts visible with source locations.
- Apply ordered explicit defines, undefines and include paths for both GCC and Diab dcc; unsupported compiler semantics remain partial.
- Advance analysis cache compatibility to 14 and explain compile membership separately from final link coverage. Existing analysis limits are unchanged.

## 0.1.77 — 2026-10-25

- Discover existing Make build configurations from indexed source directories and
  their ancestors. Follow selected script, Make include and sub-make connections,
  including multiple modules and nested `.mk` files, without running build tools.
- Apply supported file-specific GCC defines, undefines and header search options
  to local macro/callback analysis. Keep separate translation-unit header facts,
  source navigation, Relation/Context views and existing AI callback context.
- Reuse build metadata on source edits, refresh changed dependencies, persist
  contextual analysis and reject stale configuration results. General and Smart
  Analysis scopes and existing work/memory/callback limits remain in force.
- Include folder pickers, conservative firmware output/test exclusions, callback
  registration/precision fixes and the compact progress footer since 0.1.76.
- Advance analysis cache compatibility to 13. Rebuild incompatible saved indexes;
  user-confirmed callbacks remain stored separately and may require review when
  the source or build configuration changes.
- Dynamic Make/shell expressions, Diab-specific options, compiler defaults and
  final link membership remain unverified. Real firmware performance and complete
  callback coverage are not guaranteed; partial reasons remain visible.

## 0.1.76 — 2026-10-23

- Avoid treating ordinary numeric conditions and data-only array reads as callback
  dependency roots, while retaining actual callback selectors, aliases and side effects.
- Deduplicate identical cached member layouts and reuse bounded, analysis-local
  storage paths. Skip empty region queries and redundant region registration;
  preserve callback candidates, wildcard writes, byte ranges and existing limits.
- Distinguish blocked source preparation from active analysis, and show current
  partial results for source failures, file-count limits and stopped Workers.
- Raise analysis cache compatibility from 8 to 9 for the dependency corrections.
  Older saved analysis is rebuilt; user-confirmed callbacks remain separate.
- Publish Windows, macOS and WSL downloads with universal and legacy updater aliases.
  Large-project analysis can still be slow or Partial. Project-strategy AI and
  ELF integration remain designs and are not included as runtime features.

## 0.1.75 — 2026-10-23

- Consolidate paths into Include, Exclude, Smart Analysis Include and Exclude.
  Smart Analysis exposes Macro (macro expansion and local callback propagation)
  and Copilot. Preserve legacy settings and explicit scope restrictions.
- Allow eligible Copilot callback requests when local Macro analysis is off;
  distinguish an empty AI scope from an absence of unresolved callback sites.
- Correlate conditional macro choices, avoid redundant expansion work and recover
  valid preprocessor-split C statements. Reduce false callback region limits
  from unrelated caller contexts while retaining the existing safety bounds.
- Separate macro and callback work accounting and report detailed partial reasons.
  Large full-project analysis can still be partial or slow; basic navigation
  and existing observations remain available after Stop or memory limits.
- Bind basic macro uses to visible definitions without body expansion. Group
  ambiguous definitions by binding set and expose their locations in the popup.
  Missing or opaque include information remains visibly uncertain.
- Raise analysis cache compatibility to 8. Rebuild incompatible saved analysis;
  user-confirmed callbacks remain stored separately.

## 0.1.74 — 2026-10-23

- Keep Basic navigation, Local and Copilot progress on one footer row, including
  narrow panels. Truncate long text while keeping Stop local in its fixed action
  area and preserving full-function-name hover and Copy.
- Remove Choose callback from the footer. When Copilot Callbacks is enabled,
  automatically analyze unresolved calls within the existing detailed/AI scope,
  one request at a time, continuing beyond five calls and reusing valid cache.
- Stop or request failure pauses automatic work for the session. Resume through
  Analyze Callbacks with Copilot, a setting toggle, or a model/scope change.
  Active User confirmed targets are skipped; per-call rechecks remain available.
- Reject stale source/model responses, preserve completed candidates on Stop,
  and keep per-call rechecks from counting the same completed site twice.

## 0.1.73 — 2026-10-23

- Publish explicit registrations and literal function arguments before detailed
  macro/callback work, completing the basic-first navigation contract. Retain
  already-published basic facts and the cancellation stage after Stop or memory
  limits; Retry reuses parsed sources.
- Reject basic-result messages from old source/policy generations and preserve
  unchanged full relationships during warm passes. Clear completed basic timing
  before detailed work begins.
- Preserve legacy root detection for unversioned caches without enabling legacy
  analysis for newer workspaces using the unified setting's defaults.
- Copy Unicode function-name snapshots and report rejected-length failures so
  the selectable-name fallback remains usable.
- Analysis compatibility is now 6. Rebuild an incompatible saved index; user
  confirmations remain stored separately. 0.1.72 tags/assets remain unchanged.

## 0.1.72 — 2026-10-23

- Order settings by View, Include, Exclude, Detailed Analysis Folders, Analysis
  Options, Relation Display and Copilot. Scope macro expansion and full callback
  propagation together; new workspaces start with basic navigation. Preserve
  explicit legacy settings and existing workspace roots until a unified scope
  is saved.
- Bound cumulative function/project work, retain partial reasons and Retry, and
  release full propagation data when the detailed scope shrinks. Indexed header
  definitions remain available without tracing external function bodies.
- Make Copilot investigation an explicit action for one callback at a time.
  Startup, saves, rebuilds and model selection make no new AI requests. Recheck
  bypasses only the selected call's cache.
- Add Set manually, User confirmed and AI comparison. Keep user choices across
  restart, rebuild and Copilot disable; require explicit Use this target before
  replacing them. Preserve dependency checks after changing a manual target and
  allow rechecking confirmations that local analysis subsequently resolves.
- Fix the Stop local position and add a selectable full-function-name popup with
  Copy, keyboard access, snapshot consistency and clipboard failure feedback.
- Include embedded C attribute and conditional-initializer parser corrections.
  Analysis cache compatibility is now 5; older snapshots require Rebuild index.
  Whole-project detailed analysis can still reach work or memory limits.

## 0.1.71 — 2026-10-22

- Ship manual Stop/Retry and per-function timing below after native release CI.
- Preserve a fatal Worker error raised during request dispatch instead of
  overwriting it with a resolving status. Reuse unchanged Relation graphs during
  status/diagnostic updates; source and graph-setting changes still rebuild them.

## 0.1.70 — unpublished CI candidate

- Remove the project-wide 10-second callback cutoff. Show the current function's
  elapsed time, reset it at each function visit, and highlight visits taking at
  least five seconds without interrupting them automatically.
- Add Stop Local Analysis and Resume Local Analysis commands, plus Stop/Retry
  controls in the footer. Shared cancellation reaches the busy Worker during
  callback and macro analysis; retain found targets as incomplete after stopping.
- Retry cancelled/transient analysis instead of reusing partial project caches.
  Migrate old fixed-deadline disk caches by reusing parsed sources and recomputing
  relationships. Keep existing memory, work and convergence protections.
- Observe Stop during final registration-candidate collection too, retaining
  collected facts without caching partial output. Report cancellation instead of
  the removed time-budget reason, including stops at the propagation boundary.

## 0.1.69 — 2026-10-22

- Separate address-selection dependencies from pointed-to data so dynamic or
  unexpanded-macro offsets do not turn ordinary numeric packing into callback
  mutation/region limits. Relevant callback selectors remain tracked.
- Compose element addresses consistently through direct writes, return values,
  wrapper arguments and mutation regions. Preserve real multidimensional arrays
  and zero indexing of addressed scalar objects. Merge overlapping wildcard
  aliases conservatively and retain possible targets when reading them.
- Recover valid GNU attribute groups in declaration positions unsupported by the
  C grammar while preserving source offsets and conditional/macro information.
  Malformed attributes and unrelated syntax errors remain visible.
- Advance analysis compatibility to version 3 for corrected parsed and inferred
  results. Existing version-2 indexes require one Rebuild after upgrading.

## 0.1.68 — 2026-10-22

- Collect standard integer typedef declarators, recognize unindexed standard
  scalar names and preserve normalized element/dereference types and selector
  dependencies. Unrelated integer fields and byte arrays no longer consume
  callback mutation/region budgets; relevant selectors remain tracked.
- Model external memcpy, memmove and memset as destination-only byte writes,
  including through helper summaries. Preserve source and pointee callbacks,
  zero-length operations and destination return aliases. Keep unknown destination
  callback bytes uncertain and honor indexed user definitions.
- Keep sizeof/alignof results unknown without evaluating their operands instead
  of inventing a zero-byte count. Track function cache dependencies by affected
  object/array shape and matching invalidation regions, not total global growth.
- Advance analysis compatibility to version 2 so old inferred/parsed results are
  rebuilt instead of restored under the corrected semantics.

## 0.1.67 — 2026-10-22

- Honor Stop and disabling Copilot while Include setup or model selection is
  pending, preventing delayed commands from starting paid requests.
- Preserve explicit Copilot Include arrays, including empty arrays, when general
  Include and AI scope are edited in the same JSON save.
- Replace partial local callback entries when AI confirms the same target, while
  retaining local evidence and avoiding duplicate caller/callee counts.
- Copy general Include paths into the editable Copilot Include array. Preserve
  user removals, add newly included paths and support per-folder settings. Empty
  AI Include disables requests. Scope changes cancel active runs, retain excluded
  cache and restore eligible results without starting new paid requests.
- Add Combined alignments that keep the left sidebar, right sidebar or both
  sidebars full height. Use the remaining bottom area and preserve the existing
  full-width and Separate options.
- Separate analysis-cache compatibility from extension release versions. Reuse
  compatible indexes across updates; distinguish analysis-version, settings and
  legacy-format mismatches from damaged files in status and Diagnostics. Existing
  unversioned caches need one manual Rebuild when adopting the new manifest.
- Replace an indirect/unresolved Callees entry with available AI candidates at
  the same invocation. Preserve original callsite/evidence navigation, local
  inferred/direct edges and unhinted calls; restore entries when AI is cleared.

## 0.1.66 — 2026-10-22

- Ship the automatic Copilot run/Stop and AI candidate definition-navigation
  changes below for Windows, macOS and WSL.
- Wait for completion in asynchronous service tests instead of a fixed 1.1s
  delay. Windows CI caught that premature assertion and prevented 0.1.65 publication.

## 0.1.65 — 2026-10-22 (not published)

- Restore Windows, macOS and WSL download filenames and the Windows/macOS/Ubuntu
  CI matrix. Platform downloads contain the same universal JavaScript/WASM VSIX.

- Make AI candidate function nodes preview their definitions in Context, open
  the definition with double-click/Enter, and expand the candidate's callees.
  Preserve AI uncertainty labels and separate callsite/evidence navigation.
- Process all pending callback sites from one Analyze command, automatically
  continuing in batches of five with cumulative progress and cache reuse.
- Add Stop analysis in the footer and Command Palette. Cancel the current request,
  keep completed results, and require Analyze to resume a stopped job. Active jobs
  wait for saved sources and local indexing; request errors stop continuation.
- Retain cache-only startup/navigation and the five-request limit for background
  saved-file analysis when no explicit automatic job is active.

## 0.1.64 — 2026-10-22

- Prefer locally derived callback registration/flow candidates and their source
  evidence when constructing Copilot requests. Limit this review context to
  eight candidates, ten snippets and 8,000 source characters; retain the broader
  source search when no usable local candidates are available.
- Keep local shortlists explicitly incomplete and invalidate prior AI prompt
  caches without making new requests during startup or ordinary navigation.

## 0.1.63 — 2026-10-22

- Arrange index status, Copilot progress and Analysis notices from left to right
  in one footer row. Truncate long status text instead of wrapping.
- Open Analysis notices above the footer without increasing its height. Keep
  Diagnostics and Copilot analysis actions available.

## 0.1.62 — 2026-10-21

- Show the overflow operation, first omitted storage location and a bounded
  retained-location sample in local callback limit notices.
- Add cumulative per-function propagation evaluations, actual runs, cache hits
  and elapsed time to identify repeated analysis on offline workspaces.
- Keep names and storage samples out of Report issue. This diagnostic release
  retains existing limits and does not resolve Partial index by itself.

## 0.1.61 — 2026-10-21

- Explain indirect calls that were not evaluated before callback analysis stopped.
  Keep the original project limit visible in Callback analysis.
- After time/work exhaustion, recover short getter/argument/global-registration
  paths as incomplete Registered candidates using a bounded projection. Preserve
  unresolved calls, warnings and uncertainty; skip recovery under memory pressure.
  Existing full-analysis budgets remain unchanged.

## 0.1.60 — 2026-10-21

- Keep logged scalar status fields out of callback mutation summaries unless
  they feed callback selectors, conditions or storage connections. Follow copies,
  aliases, helper parameters and returns; retain unresolved layouts conservatively.
- Separate unrelated aggregate fields while preserving compatible cross-file
  dependencies. Skip opaque scalar regions proven unrelated to callbacks.
- Apply limited helper uncertainty to omitted storage effects, preserving unused
  pointer arguments. Keep actual callback mutations and existing 256-entry budgets.

## 0.1.59 — 2026-10-21

- Keep unrelated callback calls complete when the ordered region summary reaches
  its 256-object limit. Preserve the warning and track omitted storage effects
  as bounded uncertainty through helpers, including no-argument global writes.
- Retain project-wide uncertainty when reachable-object traversal or omitted-effect
  tracking cannot safely describe the affected scope. Existing budgets remain.

## 0.1.58 — 2026-10-21

- Ship the 0.1.57 changes below. Update the extension-host regression to expect
  the new registration relationship; the 0.1.57 CI gate prevented publication.
- Explain Copilot wait reasons and preserve explicit Analyze/Reanalyze requests
  until saved sources and the index are ready. Keep startup cache-only.

## 0.1.57 — 2026-10-21

- Show literal function assignments and named field initializers as Registration
  relationships in Callers/Callees even when no invocation exists. Keep source
  locations and distinguish registrations from actual calls and call candidates.
- Resolve simple function-pointer and local structure-member assignments with
  full callback analysis disabled, including direct writes through a structure
  pointer parameter. Preserve invalidation after unknown writes and escapes.
- Include registration relationships in persistent analysis snapshots and
  invalidate older snapshots so the updated relationships are rebuilt.

## 0.1.56 — 2026-10-21

- Ship the callback and Copilot fixes below. Correct the new progress test to
  use dependency WASM files without requiring a previous local build. The
  v0.1.55 CI gate caught this test setup issue; no v0.1.55 release was published.

## 0.1.55 — 2026-10-21

- Preserve simple explicit callback registrations and exact local pointer aliases
  as Registered candidates when full static propagation is disabled or incomplete.
  Keep evidence and unresolved calls; do not raise the existing analysis limits.
- Include typed plain function-pointer calls in Copilot analysis and allow known
  registered/AI candidates to be selected with static callback analysis off.
- Show Copilot processed/total, remaining, failures and bounded-context outcomes
  separately from Index ready, with an Analyze next 5 action.
- Let model changes cancel a provider that ignores cancellation. Enforce the
  existing 60-second deadline across discovery, token counting, requests and
  streaming; discard late results without affecting the new model.
- Replace repeated reference scans when restoring cached candidates with per-file
  lookups. Model selection alone and normal Rebuild still make no new AI requests.

## 0.1.53 — 2026-10-21

- Exclude proven unread scalar fields from callback mutation summaries. Retain
  selectors, address uses, compatible cross-file fields and unresolved storage.
- Represent opaque-call changes as bounded object regions, including pointer
  aliases and helper parameters. Preserve conditional candidates, later exact
  overwrites and callback values copied before a change.
- Keep unrelated mutation limits from marking every callback incomplete.
  Preserve uncertainty for omitted effects and project-wide analysis limits.
- Index uncertainty by storage object to avoid scanning unrelated regions.
  Existing time, memory and explicit-mutation limits remain unchanged; complex
  analyses may still return partial results.

## 0.1.52 — 2026-10-20

- Attribute callback limits to the actual observed file, line and function, with
  analysis stage, elapsed time and evaluation counts. Show limits before syntax
  notices and keep at most 64 detailed records per inference run.
- Identify time/memory limits as project budgets; an observation location does
  not imply that one function consumed the entire budget. Report issue includes
  only the diagnostic categories and numeric counters, without source identifiers.
- Stop building unused function mutation summaries for global initializers.
  Large static tables no longer falsely trigger the 256-slot function limit.
  Preserve heap writes, callback candidates and all existing safety limits.

## 0.1.51 — 2026-10-20

- Add **Analyze Callbacks**, enabled by default and independent of **Include
  Function Arguments**. Turning it off skips callback propagation and uses
  ordinary symbol navigation while retaining direct calls and literal arguments.
- Recalculate relationships on option changes without reparsing sources; discard
  in-flight results from an obsolete setting and record the option in reports.
- Preserve the full source range of non-macro callback calls inside functions
  that also contain macros, so selecting the member opens callback candidates.

## 0.1.50 — 2026-10-20

- Preserve explicit callback member initializers and pointer/return layers when
  only a forward structure declaration is indexed. Follow the object through
  getters, registration arguments and stored pointers without matching unrelated
  objects by member name or guessing positional field order.
- Show recorded callback failure reasons in an expandable **Callback analysis**
  section, open automatically when no target is resolved.
- Report macro/callback analysis limits as **Partial index** instead of
  **Index ready**. Keep existing memory and inference limits.

## 0.1.49 — 2026-10-20

- Select `cb()` or a callback member such as `ops->callback()` to inspect indexed
  possible targets, then choose a function to explore its Relation graph.
- Label all results as static candidates, preserve unknown/partial results, and
  preview the original call in Context. No additional inference pass is started.
- Preserve object/index variable navigation and reject stale candidate choices
  after index changes. Pin pauses callback selection tracking as well.

## 0.1.48 — 2026-10-20

- Pin the node last selected in Relation instead of always pinning the current root.
- Add **Pin this symbol** to resolved nodes' context menus so the pin can be replaced
  while following is paused. The pushpin and **Go to pinned symbol** follow the new root.

## 0.1.47 — 2026-10-20

- Report partial indexing when source files fail to read or analyze, instead of
  incorrectly reporting Index ready. Successful retries clear the failure.
- Record per-rebuild search results, selected files and final indexed/failed/
  unaccounted counts in Diagnostics, saved history and issue reports.
- Keep interrupted discovery and superseded runs distinguishable. This does not
  establish the cause of the reported 1,820-to-297 file-count change or host restart.

## 0.1.46 — 2026-10-20

- Enhance Report issue with bounded persistent diagnostic history across host restarts,
  recent navigation action types and best-effort lifecycle/OOM host-log excerpts.
- Add Save report for a reviewed Markdown file; preserve copy/manual GitHub flow.
- Bound disk/queue/read sizes, report missing evidence and redact known paths/URLs.
  No automatic upload, no complete anonymization or freeze fix claimed.

## 0.1.45 — 2026-10-20

- Show the latest full-index trigger and extension-session start in Diagnostics,
  including settings/folder changes, startup and manual rebuild actions.
- Keep the last five rebuilds with outcomes/durations and session counters for
  source parses and relation passes. Include sanitized history in problem reports.
- Preserve expanded diagnostic history during live updates. This adds evidence
  for unexpected reindexing; no confirmed restart or macro-search fix is claimed.

## 0.1.44 — 2026-10-19

- Complete the Dynsight rename in Settings, extension identity, publisher and VSIX
  downloads: `dylee.dynsight`, publisher `dylee`, settings/commands `dynsight.*`.
- Migrate explicit legacy settings at user/workspace/folder scopes while keeping
  existing new values. Preserve old custom keybinding commands as hidden aliases.
- Pause new activation while the previous extension is active; offer removal and
  reload to avoid duplicate analysis. Panel placement may need to be restored.
- Keep one legacy-named universal download for older update clients.

## 0.1.43 — 2026-10-19

- Rename the visible product to **Dynsight — C Code Explorer**. Use **Dynsight**
  in panels, commands, diagnostics, update prompts and issue reports.
- Update README, offline Help and future release titles. Preserve the extension
  identity, setting/command/view IDs, repository and VSIX naming for compatibility.

## 0.1.42 — 2026-10-19

- Reuse existing source and callback results when unchanged documents close or
  duplicate file-change notifications arrive. Avoid repeated project analysis
  during navigation and VS Code document-cache eviction.
- Preserve real edits, discarded unsaved edits and external disk changes. Restore
  Worker input correctly when a pending edit is superseded by the original text.
- Keep the existing memory guard. This prevents redundant analysis; it does not
  guarantee that every project's initial callback analysis fits the memory budget.

## 0.1.41 — 2026-10-19

- Discard obsolete disk reads before sending source to the analysis Worker.
  Preserve newer buffered edits and callback results across edit, delete and
  rebuild races. Report persistent analysis-version mismatches as a partial index.
- Apply the 10,000-file limit to watched additions and pending reads, while
  allowing existing files to update and freeing slots on deletion/read failure.
- Exclude unevaluated `sizeof` calls from Callers and Callers & Callees, matching
  the existing Callees behavior. Keep those uses in References.

## 0.1.40 — 2026-10-18

- Add Diagnostics → Report issue and a Command Palette entry. Prepare a local,
  editable report with versions, view/scope counts, categorized notices and the
  latest memory samples, even when the Worker has stopped.
- Omit source, symbol names, paths, raw errors and scope patterns. Users review
  and copy the draft before opening GitHub, then paste and submit it themselves.
  No automatic uploads or background logging. Include offline Help and triage docs.

## 0.1.39 — 2026-10-18

- Release macro and callback caches when rebuilding the index. Keep only the
  current project's callback cache per analyzer, and discard obsolete macro
  entries when a source no longer contains function bodies or initializers.
- Reduce callback-analysis allocation by sharing immutable empty/unchanged
  values and avoiding repeated local-variable array copies. Preserve call sites,
  inference evidence, candidate limits and the existing 60% memory guard.

## 0.1.38 — 2026-10-18

- Add photographable Diagnostics in the Relation footer: measured Worker heap
  usage/limit and 60% guard, sampled peak, external memory, phase checkpoints,
  input counts and the first budget hit. Show environment and shared extension-host
  heap separately. Open once on memory incidents and preserve timestamped last
  samples on Worker failure. Keep updates bounded without rebuilding the graph.
- Include screenshot instructions in the offline Help and README. Analysis
  behavior and memory limits are unchanged.

## 0.1.37 — 2026-10-18

- Prevent quadratic memory growth when Callees has many same-name target
  candidates. Share resolver candidate lists within each call and omit this
  internal metadata from displayed graph sites. Keep every displayed call site,
  ambiguity markers and navigation; preserve complete resolver results.

## 0.1.36 — 2026-10-18

- Add a compact ↩ Pin button beside Pinned · Follow paused. Reveal the pinned
  root in Relation and return the editor and Context to its source without
  changing the pin, expanded branches or traversal settings.
- Add Macro Expansion Folders with a native checkbox picker in Settings and the
  Command Palette. Expand selected source folders while retaining basic analysis
  of unchecked sources and their header macro definitions for checked sources.
  Default to all; support all-off, custom globs and per-folder workspace settings.
  Automatically rebuild on changes without widening Include/Exclude scope.

## 0.1.35 — 2026-10-18

- Add Combined · Full width to Context Layout settings. Place Context and Relation
  across the bottom beneath both sidebars; restore Center alignment when leaving
  this mode. Explain the shared width with Terminal and other Panel views.
- Mark the pinned Relation root with a compact pushpin and identify its symbol
  in the existing toolbar tooltip. Unpin removes the marker without rebuilding
  the graph or changing branch expansion and navigation behavior.

## 0.1.34 — 2026-10-18

- Reserve Worker heap headroom during macro expansion and callback propagation;
  report partial results instead of letting optional analysis exhaust the heap.
- Retain literal function-argument candidates and original Context locations when
  preprocessing stops at a memory or repeated-include limit.
- Preserve fatal Worker errors instead of displaying Index ready. Rebuild after
  memory pressure or Worker termination starts a fresh analysis Worker.
- Reject additional source parses already under memory pressure with visible
  per-file notices. Keep Include/Exclude scope and heap limits user-independent.

## 0.1.33 — 2026-10-18

- Bound repeated macro include traversal even when headers emit no define/undef
  events, preventing exponential work from blocking following Worker requests.
- Stop incomplete include environments with an explicit Analysis notice. Retain
  source calls as partial candidates instead of expanding from a truncated prefix.
- Keep result identity caching and recover after header edits; verify queued
  source analysis and native Relation updates continue after a limited include graph.

## 0.1.32 — 2026-10-18

- Bind member selections through explicit casts and declared function/callback
  return types, using lexical typedef scope and preserving pointer/array layers.
- Promote actual anonymous struct/union fields while keeping named nested fields
  and unrelated same-named members separate.
- Link designated initializer fields to their receiving types and original
  locations. Terminal field designators are writes; intermediate paths remain
  selectable without claiming writes to whole parent fields.
- Preserve function/global initializer ownership, R/W filters, conditional
  candidates, header invalidation and original Context/editor navigation.
- Report unsupported member expressions/initializer paths in Analysis notices.
  Keep runtime pointer inference, build-free operation and graph limits unchanged.

## 0.1.31 — 2026-10-18

- Add default-off Include Function Arguments in Settings. Show explicitly passed
  functions in existing Callers, Callees and bidirectional graphs with a dotted
  connector and receiver/argument-position details.
- Preserve existing compact icons, ordinary References and variable filters.
  Mixed call/argument groups retain solid connectors and separate source sites.
- Preview and open original argument locations, with normal function expansion.
  Keep argument passing separate from proof of callback execution.
- Reuse parsed direct arguments and existing pointer values, cache identities
  and Worker updates; toggling the option does not rebuild the index.
- Document the option, connector legend and limits in bundled offline Help.

## 0.1.30 — 2026-10-18

- Add Call Graph Direction in Settings: Callers left / Callees right (default)
  or Callees left / Callers right. Preserve branch expansion, selection and sorting;
  change presentation without reindexing or rebuilding graph data.
- Left-align the whole dual graph instead of centering the selected function.
  Remove viewport-width padding and root anchoring so left branches remain visible.
- Open all extension preferences from Settings, including sorting, Context layout,
  direction and analysis scope. Keep Settings and Reset in the context menu.
- Reveal Separate Context when its preference changes through native Settings.
- Update offline Help and cover both orientations, deeper branch geometry,
  left alignment, single-direction stability and native configuration changes.

## 0.1.29 — 2026-10-18

- Add Callers & Callees to the existing mode selector, with one center root,
  independent left/right branches and a shared 300-node limit.
- Add a keyboard-accessible Relation context menu for Callees name/source sorting,
  Combined/Separate Context layout and resetting graph position. Preserve defaults
  and save sorting/layout choices in workspace settings.
- Pan by dragging the graph background without index queries or source navigation.
- Provide a movable Explorer Context view sharing the existing index, preview,
  syntax colors and validated code navigation. Keep Combined as the default.
- Cover original macro/callback call positions, directional expansion, shared node
  limits, mouse/keyboard interaction and native split-view registration in tests.

## 0.1.28 — 2026-10-18

- Expand supported object/function macros, nested arguments, stringizing, token
  pasting and variadics through ordered indexed define/include/undef events.
  Keep original call positions and show expansion provenance in the popup.
- Infer static function-pointer/callback candidates from assignments, forwarding,
  registration, returns, static storage and typed struct/array tables. Retain
  unknown targets, instance separation and candidate/evidence labels.
- Follow inferred targets in existing Callees/Callers/References graphs and
  preview/open evidence without adding another window or enlarging nodes.
- Keep flow facts in the Worker; cache equivalent macro syntax, type/name
  lookups, object/array slots and current function summaries. Bound propagation,
  mutation slots and additional callback analysis time; surface partial results.
- Fix conditional declarations/returns, value-copy semantics, transitive static
  tables, source binding and macro-variant deduplication found in separate
  per-feature review-work passes. Add 59 macro/callback regressions.
- Update offline Help and README with examples, uncertainty and scope guidance.
  Preserve main at v0.1.24; add reviewed feature checkpoint tags for rollback.

## 0.1.27 — 2026-10-17

- Resolve a locally introduced struct/union tag when its definition follows the pointer declaration in the same block. Preserve already visible outer types and reject unrelated enclosing-block completions.
- Retain outer variable and function candidates when a conditional local declaration may be absent, including nested scopes and block extern declarations.
- Add member and ordinary-name regressions plus VS Code integration checks for both review findings. Require review-work, fixes and revalidation before publication.

## 0.1.26 — 2026-10-17

- Bind named struct/union member uses through declared receiver types, separating same-named fields and ordinary variables.
- Support typedef/pointer aliases, nested named fields, arrays/dereference, unions/bit fields, lexical type scopes and forward-completed tags across indexed headers.
- Reuse variable access filters, exact Context locations and caller traversal. Show compact qualified names and a member-owner popup label with the existing icons.
- Preserve uncertain header/conditional candidates and avoid name-only fallback for unsupported expressions. Runtime pointer targets, casts, function-return receivers, anonymous-member promotion and designated-initializer references remain unsupported.
- Document member navigation and analysis limits in the bundled Help. Preserve v0.1.25 for rollback; main remains at v0.1.24.

## 0.1.25 — 2026-10-17

- Add Callees to the existing Relation selector, with outgoing depth expansion, recursion limits and exact repeated call sites.
- Preserve macro invocations, unresolved names and indirect call expressions as explicitly described leaves without guessing their runtime targets.
- Keep variable access filters and incoming traversal independent of the remembered function mode.
- Maintain per-function outgoing buckets during incremental file updates; querying a function does not rescan the workspace.
- This increment does not implement macro expansion, member type binding or pointer-target inference. Released from the feature branch; main remains at v0.1.24 for rollback.

## 0.1.24 — 2026-10-17

- Restore the compact rounded `ƒ` function icon: outline for declarations, fill for definitions, with independently visible dashed conditional/candidate/recursive borders.
- Add the complete symbol and variable-use badge legend, with a bundled offline image, to Help.

## 0.1.23 — 2026-10-17

- Show Relation details after the pointer remains still for 500 ms instead of one second. Movement restarts the delay and leaving the node cancels it.

## 0.1.22 — 2026-10-17

- Failed update requests no longer consume the 24-hour successful-check interval.
- Poll hourly to retry failures and check when due after window restarts; successful automatic checks remain daily and manual checks bypass the interval.
- Explain automatic notification timing and manual checks in the bundled guide.

## 0.1.21 — 2026-10-17

- Distinguish function declarations with an outlined document icon and definitions with a filled cube, preserving the 16×16 footprint.
- Name the function form in details and accessible labels; keep conditional/candidate/recursive outlines separate.

## 0.1.20 — 2026-10-17

- Add Settings and Help buttons to the C Relations toolbar and matching Command Palette commands.
- Settings opens Include/Exclude in workspace settings, falling back to user settings without an open folder.
- Bundle an offline English user guide covering navigation, scope examples, inactive branches, troubleshooting and WSL updates; open it in VS Code Markdown preview without changing the Relation root.

## 0.1.19 — 2026-10-17

- Search each Include pattern independently so brace alternatives and literal commas retain their meaning when multiple patterns are configured. Deduplicate files before applying the initial file cap.
- Add regressions for mixed brace patterns, comma-containing folder names, and consistent file-watcher/rebuild results.
- Publish the menu stability, click expansion and Include/Exclude features prepared in 0.1.17–0.1.18.

## 0.1.18 — 2026-10-17

- Add folder-scoped `cRelation.include` patterns. Empty includes all C/H files; Exclude always takes precedence. Apply both settings before the initial file cap and to runtime file events and unsaved edits.
- Preserve the original double-click source target when single-click expansion moves Relation nodes.
- Document Include/Exclude combinations, Settings UI, JSON examples and WSL paths.

## 0.1.17 — 2026-10-17

- Keep depth and relation-mode selectors mounted during background updates so open menus remain usable. Preserve unchanged definition choices.
- Clicking a Relation symbol previews it and expands callers/references from that node using the selected depth, preserving the root and existing deeper branches.
- Add browser menu-interaction and Extension Host click-expansion regressions.

## 0.1.16 — 2026-10-17

- Include the large-workspace improvements prepared in 0.1.15, which was not published because Windows integration validation failed.
- Normalize workspace-relative paths and match Windows exclusion patterns without case sensitivity so excluded files remain excluded when edited.

## 0.1.15 — 2026-10-17

- Replace full-project index rebuilding with file-level updates; remove repeated reference-array copies.
- Cache shared definition candidates and look up file-local symbols directly, avoiding repeated scans of declarations for every call site.
- Add `cRelation.exclude` workspace-relative glob patterns, applied before the initial file limit and to file watching and unsaved edits. Changing exclusions rebuilds the index automatically.
- Add incremental-equivalence tests, exclusion integration tests, and large-workspace performance checks to release validation.

## 0.1.14 — 2026-10-17

- Translate interface labels, tooltips, accessibility labels, dialogs, and update messages into English.
- Clarify the inactive-branch filter: literal #if/#elif 0 or 1 conditions are evaluated; macro conditions remain visible. Analyzer behavior is unchanged.

## 0.1.13 — 2026-10-17

- 고정 버튼에 다음 동작 대신 현재 상태인 `자동 추적 중` / `고정됨 · 추적 중지`를 표시해 의미가 반대로 읽히던 혼동 해소.
- 버튼에 마우스를 올리면 클릭 시 수행할 동작을 설명. 고정 및 Context 탐색 동작 자체는 변경하지 않음.

## 0.1.12 — 2026-10-17

- Context 코드 클릭으로 메인 편집기를 해당 줄·토큰으로 이동하고, 고정 해제 상태에서는 Relation도 클릭한 함수·변수로 전환.
- 고정 중에는 관계를 유지하고 메인 소스만 이동. 드래그 선택은 복사용으로 유지.
- 현재 미리보기 범위·내용과 실제 문서를 확인해 잘못되거나 오래된 클릭 위치는 무시.

## 0.1.11 — 2026-10-17

- 고정 해제 상태에서 더블클릭으로 선택한 심볼을 놓치는 문제 수정.
- 분석 중 선택한 심볼을 분석 완료 후 다시 추적하고, 고정 해제 시 마지막 코드 창 선택을 반영.
- 동일 심볼 내 커서 이동 시 관계 트리 재계산·재전송을 생략해 WSL 전송 부담 감소.

## 0.1.10

- Windows/macOS/WSL 다운로드와 GitHub Releases 자동 게시 추가.
- Windows/macOS/Ubuntu의 Extension Host 검증 추가 및 재분석 중 공유 상태가 바뀌던 테스트 수정.


## 0.1.9 — 2026-10-17

- 지정 GitHub 저장소의 정식 Releases를 하루에 한 번 자동 확인하고, 변경 내역과 버전을 보여준 뒤 설치 여부 확인.
- 수동 업데이트 검사 명령과 자동 검사 설정 추가. 사용자 동의 전 다운로드/설치하지 않으며 창 다시 로드도 별도로 선택.
- 버전·릴리스 설치 파일·파일 크기·제공된 체크섬 검증과 네트워크 실패 처리.
- 저장소 정보와 향후 VSIX 릴리스 배포 절차 문서화.

## 0.1.8 — 2026-10-17

- 중첩 블록의 extern 선언이 바깥 매개변수를 가리고 실제 외부 정의로 연결되도록 수정. 정의가 없는 경우 선언으로 연결하며 블록 밖의 지역 변수 탐색은 유지.
- 조건부 변수 초기화의 W 위치를 해당 정의에 직접 연결해 반대 분기의 초기화가 섞이는 문제 수정.
- 변수·함수 extern 이름 가림과 조건부 초기화에 대한 회귀 테스트 추가.

## 0.1.7 — 2026-10-17

- 기존 Relation 창에 변수 읽기(R), 쓰기(W), 읽기/쓰기(RW), 주소 전달(&) 필터와 색상 표시 추가.
- 변수 사용 함수 선택 시 실제 사용 줄을 Context에 표시하고, 팝업에서 반복 사용 위치를 각각 선택.
- 명시적 초기화, 대입, 복합 대입, 증감, 주소 사용 판별. 읽기/쓰기 필터에 RW 포함.
- extern 변수 선언을 정의에 연결하고, 변수 사용 함수에서 상위 호출 트리 확장 유지.
- 함수 탐색, 1초 정지 팝업, 기존 Context 색상 유지.

## 0.1.6 — 2026-10-17

- 노드 위에서 마우스가 1초 동안 멈춘 뒤 상세 팝업 표시. 움직이면 대기 시간을 다시 계산하고, 벗어나거나 창을 떠나면 취소.
- 마우스 클릭으로 포커스가 생겨도 대기 시간을 건너뛰지 않도록 수정. 키보드 상세 보기 유지.
- 팝업 심볼 이름, 줄 번호, 호출/참조/선언 구분, 조건식과 경고에 색상 강조 적용.

## 0.1.5 — 2026-10-17

- 대량 파일을 편집기 문서로 열면서 발생하던 문서 닫힘/재분석 반복으로 인한 인덱싱 정지 수정.
- 닫힌 파일은 디스크에서 읽고, 열린 파일은 미저장 편집 내용을 사용.
- `PRIVILEGED_FUNCTION` 같은 후행 매크로가 붙은 함수 원형을 선택하면 정의와 참조 관계로 연결.
- 93개 파일 회귀 테스트와 전체 FreeRTOS 분석/queue.c 함수 선택 검증 추가.

## 0.1.4 — 2026-10-17

- 왼쪽 상단 확장 이름과 Context 제목에 실행 버전 표시. 패키지 버전에서 자동 생성.

## 0.1.3 — 2026-10-17

- 여러 정의 후보를 파일 경로가 표시되는 한 줄 선택창으로 변경해 그래프 공간 확보.
- 새 심볼의 정의가 여러 개일 때 이전 그래프와 Context가 남는 오류 수정.
- 그래프를 위쪽에 배치하고 심볼 변경 시 스크롤 위치 초기화, 도구 모음과 제목 여백 축소.
- 다수 후보 UI와 후보 선택 전후 상태 회귀 검증 추가.

## 0.1.2 — 2026-10-17

- Relation을 아이콘과 심볼 이름만 있는 한 줄 노드로 축소.
- 호출 위치·조건·후보·확장 버튼을 마우스/키보드로 열 수 있는 상세 팝업으로 이동.
- Context의 함수·타입·변수·숫자·매크로·전처리·문자열·주석 색상 구분 강화.
- 긴 블록 주석 중간에서 시작하는 미리보기와 들여쓴 전처리 지시자의 색상 유지.
- 밝은/어두운 테마, 팝업 선택/키보드 접근, 한 줄 높이 회귀 검증 추가.

## 0.1.1 — 2026-10-17

- 지역 변수 초기화 중 직접 호출을 해당 함수에 연결해 상위 콜트리 누락 수정.
- 함수 원형 및 중첩 콜백 매개변수의 이름이 선언 범위 밖의 함수를 가리는 문제 수정.
- `for` 초기화 변수의 이름 가림이 반복문 종료 후에도 남는 문제 수정.
- 미확정 조건부 `static` 정의가 외부 함수 후보를 제거하는 문제 수정.
- 위 사례와 확정 조건의 기존 동작을 검증하는 테스트 추가.

## 0.1.0 — 2026-10-17

- 빌드 없이 C 소스 폴더를 분석하는 최초 로컬 버전.
- 편집기 선택을 따르는 References/Callers 그래프와 독립 Context 미리보기.
- 실제 참조 위치, 종류 아이콘, 단계별 확장, 루트 고정, 키보드 탐색.
- 알려진 비활성 전처리 분기 제외와 미확정 조건 표시.
- Worker 분석, 미저장 편집 및 파일 변경 반영, VSIX 패키징.
