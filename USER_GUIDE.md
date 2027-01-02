# Dynsight — User Guide

**Language: English | [한국어 사용 설명서](USER_GUIDE.ko.md)**

> **New to Dynsight?** Follow [Quick start](#quick-start), then [Settings step by step](#settings-step-by-step). This manual is bundled with the extension and works offline.
>
> Open it anytime with **Help · 사용법** beside **Settings** in Relation. VS Code's display language selects the initial guide. The default is read-only plain text; use **Dynsight: 사용 설명서 열기 (한국어)** or **Dynsight: Open User Guide (English)** to switch languages.

## Find what you need

| I want to… | Go to… |
| --- | --- |
| Search for a function or variable | [Quick start](#quick-start) |
| Tell direct calls from callback candidates and registrations | [Connection lines and Smart Analysis](#connection-lines-and-smart-analysis) |
| Configure Settings without writing JSON | [Settings step by step](#settings-step-by-step) |
| Understand each setting and its default | [Settings at a glance](#settings-at-a-glance) |
| Analyze only a few folders | [Choose which files to analyze](#choose-which-files-to-analyze) |
| Follow macros and callbacks | [Smart Analysis](#smart-analysis) |
| Use optional AI suggestions | [Optional AI callback candidates](#optional-ai-callback-candidates) |
| Save trees in slots, pin a symbol or undo a branch change | [Settings and moving Context](#settings-and-moving-context-v0130) |
| Understand an icon | [Symbol icons and badges](#symbol-icons-and-badges) |
| Fix missing results or slow analysis | [Troubleshooting checklist](#troubleshooting-checklist) |
| Select a Make build configuration | [Existing Make build configurations](#existing-make-build-configurations) |
| Update Dynsight | [WSL and updates](#wsl-and-updates) |

## Quick start

1. In VS Code, select **File → Open Folder…** and open the folder containing your C/H files. A compiler or build is not required.
2. Open the Command Palette: **Ctrl+Shift+P** on Windows/Linux, **Cmd+Shift+P** on macOS.
3. Run **Dynsight: Open Relation and Context**.
4. Wait for indexing to finish. Type a name into **Search functions or variables** in the toolbar and select a result. You can also click a name in a `.c` or `.h` editor.
5. Read the **Relation** tree and the code in **Context**. Click a tree node to preview it; double-click or press **Enter** to open its location in the main editor.

Opening the **Dynsight** panel for the first time starts index preparation. Once preparation or **Rebuild Index** starts, it runs through cache saving while the VS Code window stays open, even when you switch panels or apps. You can start **Dynsight: Rebuild Index** from the Command Palette with the panel hidden. Check the VS Code status bar for progress. Automatic updates between these jobs resume when the Dynsight panel is visible in the active window.

**First useful example:** Select `main`, choose **Callees · Called functions**, and start with **1 level**. You can expand an individual branch later by clicking it.

## Settings step by step

### Open the settings screen

1. Click **Settings** in the Relation toolbar, beside **Help · 사용법**. Alternatively, run **Dynsight: Open Settings** from the Command Palette.
2. Use the **Workspace** tab to configure this project. **User** settings apply across projects; folder tabs in a multi-folder workspace configure that folder's analysis scope. Automatic Updates is a User setting.
3. Change a dropdown, checkbox or folder list. VS Code saves settings as you edit; a folder selection review saves only when you click **Apply**.
4. Return to your C/H editor and click a symbol. Display settings apply immediately. Scope changes refresh affected analysis; wait for the status to settle before checking results.

> **Can't find a setting?** Search for its exact key, for example `@id:dynsight.include`. Search for `@ext:dylee.dynsight` to show all Dynsight settings again.

### Recipe A — Analyze App and Drivers only

1. Find **Include** (`dynsight.include`) and click **Select folders…**.
2. Choose **Add folders…**, select your `App` and `Drivers` folders, then return to the review list.
3. The picker fills in the selected paths, such as `./App` and `./Drivers`. Remove an existing `**` rule if you want to narrow the scope, then click **Apply**.
4. In **Exclude**, review folders that should be skipped. **Exclude always wins.** Keep any shared headers you need in scope.

**Easiest alternative:** Select folders in Explorer, right-click → **Dynsight → Add to Analysis Include / Exclude from Analysis**, review, then **Apply**. **Esc** cancels without saving.

### Recipe B — Enable local macro and callback analysis

1. First verify that ordinary function navigation works.
2. Review **Include** and **Exclude** from Recipe A. Indexing, file watching, Macro and AI use these same paths.
3. Leave **Smart Analysis: Macro** checked. It enables local macro expansion and callback propagation together.
4. Leave **Smart Analysis: AI** unchecked if you only want local analysis. Watch the detailed-analysis status as additional relationships appear.

> An empty **Include** selects all C/H files subject to exclusions and discovery limits. For basic navigation only, turn off both **Macro** and **AI**.

### Recipe C — Make the screen easier to read

| Desired result | Setting to choose |
| --- | --- |
| Context and Relation together | **Context Layout → Combined** |
| Use the full bottom width | **Context Layout → Combined · Full width** |
| Move Context separately | **Context Layout → Separate**, then drag the **Dynsight Context** header |
| Reverse incoming/outgoing branches | **Call Graph Direction → Callees left / Callers right**, in **Callers & Callees** mode |
| Read called functions in source order | **Callee Sort → source**; this is written order, not execution order |
| Show functions passed as callback arguments | Enable **Include Function Arguments**; a dotted connector indicates argument passing or registration |

Explicit Combined alignment also moves Terminal and other bottom-panel views because they share VS Code's panel alignment.

### Recipe D — Enable optional AI suggestions

1. Review **Include** and **Exclude** before enabling AI. An empty Include makes every indexed file eligible.
2. Check **Smart Analysis: AI**, then choose an extension in the first list.
3. Choose a model by name, or **Default model**, in the next list. Both choices are saved together. Cancel leaves the newly enabled checkbox off.
4. Eligible unresolved callbacks are analyzed one at a time. **Stop AI Analysis** pauses requests for this session; **Analyze Callbacks with AI** resumes them.

**Source snippets are sent to the selected AI provider/model and account limits apply.** Supporting snippets can come from other indexed files. **AI candidate** is a suggestion. Use **Set manually → choose a function → Apply** to record your choice as **User confirmed**. Neither label proves runtime execution.

### Recipe E — Choose Markdown preview and manage the built-in extension

1. Find **Markdown Preview** (`dynsight.markdownPreview`). **Disabled (read-only text)** is the default: Dynsight Help opens a read-only `.txt` view without invoking Markdown preview or the Markdown language service.
2. To render the guide, select **Markdown Preview Enhanced**. If it is unavailable in this window, choose **Open Extension** to install or enable it on its native extension page, then open Help again. The same setting includes an **Install or enable Markdown Preview Enhanced…** link. Selecting it does not automatically install anything.
3. To disable VS Code's built-in Markdown language extension for this project, click **Manage built-in Markdown…**, then use the gear on **Markdown Language Features → Disable (Workspace)**. Click **Restart Extensions** if shown. Keep **Markdown Language Basics** enabled for syntax coloring.

**The preview dropdown does not disable other extensions.** VS Code requires the actual disable action in its own Extensions UI. This preference only selects how Dynsight opens its guides; general Markdown shortcuts remain controlled by VS Code and your Markdown extensions. Enhanced failures or cancellation leave a readable text guide and never switch to the built-in preview. Large-workspace performance still depends on the chosen preview extension and documents.

## Settings at a glance

Names below match the English Settings screen; exact keys work in any VS Code language.

| Setting / key | Default and purpose |
| --- | --- |
| Context Layout · `dynsight.contextLayout` | **`combined`** — Places Context with Relation or in a separate view. |
| Call Graph Direction · `dynsight.callGraphDirection` | **`callers-left`** — Places incoming/outgoing branches in **Callers & Callees**. |
| Salgu: Enabled · `dynsight.salgu.enabled` | **On** — Show the animated Salgu character in Relation. |
| Salgu: Automatic · `dynsight.salgu.automatic` | **On** — Visits every 3–7 minutes while Relation is visible and VS Code is active. The **Code Guide** button is available in either mode. |
| Salgu: Code Guide · `dynsight.salgu.codeGuide` | **On** — Click **Code Guide** in the Relation header or click the animated cat to ask about the root symbol. Explore callers, callees, references, variable reads and writes, definitions, declarations or index status. Select a result to open its source line. The guide uses the local index and sends no AI requests. |
| Include · `dynsight.include` | **`[]`** — Selects C/H files for indexing, file watching, Macro and AI. Empty means all subject to exclusions and limits. |
| Exclude · `dynsight.exclude` | **Built-in list** — Overrides Include and skips test/mock, third-party and build/tool output folders. A saved list replaces the defaults. Use `[]` to disable the configurable defaults. |
| Smart Analysis: Macro · `dynsight.smartAnalysis.macro` | **On** — Expands macros and propagates local callback targets across indexed files. |
| Smart Analysis: AI · `dynsight.smartAnalysis.ai` | **Off** — Requests AI candidates for eligible unresolved callbacks. |
| Skip Inactive · `dynsight.skipInactive` | **On** — Hides provably inactive branches; unknown conditions remain visible. |
| Callee Sort · `dynsight.calleeSort` | **`name`** — Sorts Callees by name or first source location. |
| Include Function Arguments · `dynsight.includeFunctionArguments` | **Off** — Shows functions passed as arguments, with a distinct dotted connector. |
| Markdown Preview · `dynsight.markdownPreview` | **`disabled`** — Read-only text Help by default; optionally use Markdown Preview Enhanced. Includes native extension-management links. |
| Automatic Updates · `dynsight.automaticUpdates` | **On** — Checks GitHub for releases; asks before installing. Requires internet. |

For JSON users, open **Preferences: Open Workspace Settings (JSON)** and merge only the keys you need into the existing object. This example uses local analysis only:

```json
{
  "dynsight.include": ["./App", "./Drivers"],
  "dynsight.smartAnalysis.macro": true,
  "dynsight.smartAnalysis.ai": false
}
```

Replace sample paths with your project's paths. Omitting **Exclude** retains its defaults if you have not overridden it at another settings scope. Always use `/`, including on Windows. Paths are relative to the opened workspace folder.

## Troubleshooting checklist

| Symptom | First steps |
| --- | --- |
| Nothing appears | Open a C/H folder, run **Open Relation and Context**, wait for indexing, click a symbol. |
| Tree stays on another function | Click **Pinned · Follow paused** to resume **Following selection**. |
| A function or shared header is missing | Check Include/Exclude first. Exclude takes priority. Default rules also skip folders matching `test` and `third*/`. |
| Macros/callbacks are missing | Check that the sources and headers are indexed and **Macro** is on. Inspect partial-result reasons in Diagnostics. |
| AI does not start | Check the AI checkbox, model, Include/Exclude and any request to confirm a wider scope. Run **Analyze Callbacks with AI** after a pause. |
| Analysis is slow | Narrow Include/Exclude and reduce tree depth. **Stop local** pauses local work. **Resume Local Analysis** resumes it. |
| Update asks for Rebuild | Read the reason. A changed analysis version can require a rebuild; the extension version alone does not. Rebuild when the prompt requires it. |
| Need to report a problem | Use **Dynsight: Report Issue**; review the draft and attachments before submitting. |

More detail: [missing or slow results and Diagnostics](#if-results-are-missing-or-slow). Use **Rebuild index** when a full rebuild is needed; display changes do not require it.

---

## Detailed reference

Published as **dylee**, with extension ID **`dylee.dynsight`**.
Settings and commands use the **`dynsight.*`** prefix.

## Upgrade from v0.1.43 or earlier

The previous extension (C Relation Explorer / James Black) has a different ID,
`local-james-black.c-relation-explorer`. After installing the new VSIX and opening
a C file, choose **Remove previous extension and reload**. Dynsight waits while
the previous extension is active, preventing duplicate analysis. If you dismiss
the prompt, uninstall the previous extension in Extensions and run
**Developer: Reload Window**. For WSL, check the WSL extension list in that window.
A disabled previous extension may not be detected; remove that entry manually.

On activation, explicit `cRelation.*` preferences move to `dynsight.*` at the user,
current workspace and current folder scopes. Existing new values win. Old keys
are removed only after the new value is saved or already exists. Other projects
migrate when you open them. Reload after adding a folder with legacy settings to
an already open workspace. Old custom keybinding commands remain compatible.
Panel IDs changed, so you may need to move the panels into place again.
The legacy-named VSIX in Releases is an identical new package for older updaters.

This guide is included with the extension and works offline. You do not need Git or a GitHub account to use Dynsight.

## Start here

Download the Windows (`-windows.vsix`), macOS (`-macos.vsix`) or WSL (`-wsl.vsix`)
file from GitHub Releases and use **Extensions: Install from VSIX…** in VS Code.
From 0.1.103, the first time you open Dynsight after updating, the panel shows **Preparing Dynsight Engine…**. Starting with 0.1.105, it downloads the runtime for your workspace OS and CPU from the matching [Dynsight release in dyTools](https://github.com/mrdy-lee-ess/dyTools/releases), verifies its checksum, and starts indexing. Subsequent sessions reuse the installed engine. If the download is interrupted, restore connectivity and run **Rebuild Index**.

All platform filenames contain the same universal JavaScript/WASM package.
Release CI runs unit and Extension Host tests on Windows, macOS and Ubuntu.
WSL remote connectivity and remote automatic installation require user-side verification.

1. Open a folder containing your C source files in VS Code. A build, SDK or compilation database is not required.
2. Run **Dynsight: Open Relation and Context** from the Command Palette.
3. Use **Search functions or variables** or click a name in the main editor. Relation shows the relationships and Context shows the selected code.
4. Check the file count and index status at the bottom. Relationships may be incomplete while **Indexing C sources…** is shown.

Use **Settings** in the Dynsight toolbar to configure sorting, Context layout, call graph direction and Include/Exclude together for the current workspace. With no folder open, it opens user settings instead. In a multi-folder workspace, use folder settings for folder-specific Include/Exclude overrides; layout preferences apply to the whole window. **Help** opens this guide again. Both actions are also available in the Command Palette as **Dynsight: Open Settings** and **Dynsight: Open User Guide**.

The index is saved in this workspace's extension storage, including in the remote
WSL environment. On restart Dynsight checks file contents and inventory before
restoring it. An unchanged compatible cache needs no source parsing or relation
analysis. First use creates the index locally. Analysis compatibility has its own
version, separate from the extension's release number. Compatible extension
updates reuse the saved index. A changed analysis version, changed workspace
settings, an older cache format and damaged files have separate Rebuild messages;
only damaged files use the word **damaged**. Pre-versioned caches need one Rebuild
when adopting this format. Diagnostics shows current and saved analysis versions.

The SQLite lookup database lasts for one session. The saved index has a backup
manifest. Dynsight can also recover a record from the preceding generation when
its checksum matches. Recovery or a missing backup can trigger a fresh relation
pass and save. If **could not be saved** appears, navigation can still work for
this session. Check free space and write permissions, then run **Resume Local
Analysis** to retry. Run **Rebuild index** if recovery fails or the session
database disappears. **Diagnostics → Refresh** checks the session files. If the panel shows **Temporary index files missing**, choose **Rebuild index**. If **Update now** or **Resume Local Analysis** detects missing session files, it starts a rebuild.

Edits, discarded edits and external changes reparse only changed files. A pending
relation update refreshes changed files and dependent relationships, reusing unrelated analysis,
index entries and cache records. Sharing an unchanged header alone does not force
other source files to be analyzed. Changes to a shared header, function or callback
registration can affect several dependent files.
Unsaved edits remain temporary and are not written into the disk generation.
After a 650 ms pause in typing, Dynsight refreshes the edited file's symbols
and direct references. A save or disk notification shortens that wait to 100 ms.
Cursor tracking waits for the parsed file. Compare **Source parses** and
**Relation passes** under **Diagnostics → Rebuild history and source activity**.
You can enter a local question during startup. The newest question runs as soon as source search is available. Selecting another build target cancels the old question.
With **Direct navigation ready · Details pending**, local questions, direct
calls and references are available. **Callers** and **Callers & Callees** also
show where the source stores a named function, as in `.cb = handler`. Enable
**Include Function Arguments** to see where code passes it, as in
`send(event, handler)`. These dotted links describe storage or passing.
Resolving a later indirect call or a macro expansion requires fresh analysis.
**Diagnostics** shows local search availability, the last source update,
basic navigation and detailed results separately.
Dynsight reuses independent results when dependencies are known. Missing dependency data or project-wide limits can require wider analysis.
In automatic mode, a single changed C file or header with one to four indexed contexts in an observed build schedules detailed analysis **180 ms** after the last change. This only changes the delay. The engine still checks dependencies. Other changes wait **5 seconds** for up to four C files or **60 seconds** for headers and larger batches. Set `dynsight.relationUpdateDelaySeconds` to 1–3600 for a fixed delay in seconds. The default, 0, selects the automatic policy. Use 3600 for one hour.
Further changes reset the wait and accumulate affected files.
Duplicate save/watch notifications do not extend it. Temporary copies that disappear before Dynsight reads them do not count as changes. Deleting an indexed file still schedules an update. Saving reuses the parsed
buffer and keeps the wait. **Relations pending** shows the changed-file count;
**Update now** or **Dynsight: Resume Local Analysis** skips the wait and reuses the active index while its session files are available. Save all modified C/H files in scope before requesting detail. If the
delay expires while they are unsaved, analysis waits for save or discard.
When the file count jumps, check **Diagnostics → Most pending files by folder**.
It shows the three busiest folders by distinct pending files. **Review excluded
folders…** opens the existing scope picker. Include patterns can also match copies
of a source tree. To skip copies under top-level `build/copy-*` folders, add
`build/copy-*/**` to the existing `dynsight.exclude` list. An empty list disables
the default exclusions.

Workspace storage retains the pending files and deadline across restart. Without
workspace storage, the wait lasts only for this session. First indexing, deliberate
analysis setting changes and explicit **Rebuild index** remain immediate.
Scope changes reconcile selected files; only **Rebuild index** explicitly clears
all local analysis. Diagnostics shows cache state and parse/relation counters.

## Optional AI callback candidates

Use the single **Smart Analysis: AI** setting. Checking it opens **1/2: choose an installed Copilot / Claude Code / Codex extension**, followed immediately by **2/2: choose its model**. Choose display names from a list; Claude Code/Codex also offer **Default model**. Only the completed pair is saved. Cancelling setup leaves a newly enabled checkbox off. Use **Choose or change AI extension and model…** in the same setting, or **Dynsight: Configure Smart Analysis AI**, to change the pair. **Only the selected provider receives requests; failures never trigger another provider.** Sign in to that extension first. No separate CLI, executable path or typed model ID is needed.

Copilot uses VS Code's Language Model API. Claude Code and Codex use the installed extension's bundled engine and existing login, rather than typing into an existing chat panel. Requests still receive bounded snippets in a temporary folder with the existing validation and cancellation limits. Changing providers cancels the old request and waits for it to end before starting the new one. WSL/SSH requires a compatible extension in that environment. Fix login/update errors in the selected extension and run **Analyze Callbacks with AI** to resume. Existing Copilot model settings and command IDs remain compatible.

Review **Include** and **Exclude** before enabling **Smart Analysis: AI**.
An empty Include makes every indexed file eligible for AI analysis.
AI works independently of the **Macro** switch.
If you already use AI and the new shared scope would expand its access,
Dynsight asks for confirmation before sending source from the wider scope.
Choose **Use Include and Exclude** to apply these rules and future changes to AI in this workspace. Cancel to pause AI.

When enabled, analysis starts automatically once the saved index is ready. Startup,
saved source changes, Rebuild, and model/scope changes analyze missing eligible
results one at a time, reusing valid cache and continuing past five calls.
Choose a model when prompted if none is configured. Active **User confirmed**
calls are skipped. Open a callback's popup for an individual **Find target with AI**
or **Recheck with AI** request.

**Stop analysis** or **Stop AI Analysis** cancels the active request, retains
completed results, and pauses automatic requests for this session. Index and source
notifications do not resume it. Run **Analyze Callbacks with AI**, toggle the
AI setting, or change its provider/model/scope to resume. Request failures also pause
automation without automatic retries or model fallback. Saved basic navigation
can support analysis after local detailed analysis is stopped or reaches a limit.
Save modified sources first.

Relevant source snippets are sent to your selected AI provider/model. Supporting code
may come from other indexed files in the same scope.
Account limits and organization policies apply. Source comments
and strings are analysis data. Dynsight uses bounded snippets, not chat history or
an Agent's whole-project search. Missing context is reported as **More context
needed**; **No target found in provided context** does not prove no target exists.

Hover or focus an **AI candidate** to open its popup:

- **Set manually** searches indexed functions. Select the correct definition by
  name and file path, then **Apply**. The graph and definition navigation use that
  function and show **User confirmed**. This does not edit C source or rename a
  function. **Cancel** leaves the selection unchanged.
- **Recheck with AI** sends a fresh request for this call only, bypassing its AI
  cache. Other callbacks are not reanalyzed.
- A **User confirmed** popup offers both buttons too. AI agreement shows **AI
  agrees**. A different suggestion is shown for comparison; **Use this target**
  is required to replace your choice. Failure or cancellation keeps your choice.
- **Remove manual override** removes only that user selection, restoring a current
  AI result if available or the original unresolved call. It makes no AI request.

User choices are saved separately from AI cache in local workspace extension
storage. Rebuild, restart, model changes and disabling AI do not erase them.
Code changes that invalidate call/target identity require review, rather than
reattaching by line number or name. **User confirmed** records the target you chose
for navigation. It does not establish that the function ran. These choices do not feed the local
callback propagation engine. AI and user overlays never enter the Worker cache.

```json
{
  "dynsight.include": ["./App", "./Drivers"],
  "dynsight.smartAnalysis.macro": true,
  "dynsight.smartAnalysis.ai": true
}
```

## Choose which files to analyze

Only C/H files are analyzed. Enter a folder name in Include or Exclude to match that name at any depth. Use `./` for an exact path relative to the workspace folder. The folder picker and Explorer automatically use this form for selected folders. Use `/` even on Windows.

| Rule | Folders and files selected |
| --- | --- |
| `App` | Every App folder and its contents at any depth |
| `./App` | The top-level App folder and its contents |
| `./App/control` | The control folder directly under the top-level App folder and its contents |
| `mock*/` | All folders whose names start with mock and their contents at any depth |
| `Tools/Polyspace/` | Every Polyspace folder directly under a Tools folder at any depth, including its contents |

A trailing `/` marks a folder pattern. The file glob `mock*` keeps its original meaning. Saved globs such as `**/App/**` and `App/**` still work.

| Include | Exclude | Result |
| --- | --- | --- |
| Empty | Empty | All C/H files, apart from built-in exclusions |
| Set | Empty | C/H files matching any Include pattern |
| Empty | Set | All C/H files except Exclude matches |
| Set | Set | Include matches minus Exclude matches |

**Exclude always wins.** An empty Include list means all C/H files; a nonempty list with no matches means zero files. Overlapping patterns do not duplicate files. Changes reconcile selected files and also apply to file changes and unsaved edits.

In Settings, add each pattern as a separate item. To edit JSON instead, run **Preferences: Open Workspace Settings (JSON)** and merge the following entries into the existing object. Keep your other settings.

To analyze the top-level App and Drivers folders, omit generated code and tests with these rules.

```json
{
  "dynsight.include": ["./App", "./Drivers"],
  "dynsight.exclude": ["generated", "test"]
}
```

To skip Tools/Polyspace and build folders at any depth, leave Include empty and set these exclusions.

```json
{
  "dynsight.include": [],
  "dynsight.exclude": ["Tools/Polyspace/", "build"]
}
```

For more specific file patterns, `App/**/*.{c,h}` matches C/H files under the top-level App folder. Paths are case-sensitive in WSL. Windows-hosted analysis ignores path casing.

Use **Select folders…** in Include or Exclude to avoid typing patterns. Choose **Add folders…**, select one or more folders (including nested folders), review the rules, then **Apply** to save and refresh analysis. Select a rule to remove it. **Esc** cancels without saving. **Analyze all C/H files** clears Include. Adding folders to an empty Include restricts analysis to the selected paths. Existing broad globs such as `**` are preserved. Remove those rules to narrow the scope. Matching folder exclusion rules appear beneath Include entries. Exclude also offers **Restore default exclusions**. Opening Settings from the picker discards staged changes and lets you edit arbitrary glob patterns directly.

Alternatively, select folders in Explorer and right-click **Dynsight → Add to Analysis Include / Exclude from Analysis**. This opens the same review before saving. Existing rules, including default exclusions, are retained when adding folders. Multi-root workspaces save each root's folder settings. These commands update the scope for indexing, file watching, Macro and AI together.

Selecting a workspace root for Include restores all C/H files using the normal discovery limit; selecting the root for Exclude excludes all files. Settings editing opens the selected root's folder settings when folder scope applies. Fixed exclusions are marked as always excluded and cannot be overridden by Include/Exclude settings.

- `node_modules`, `.git` and `.vscode-test` are always excluded.
- Saving your own Exclude list replaces the 23 default rules below. Save `[]` to disable these configurable exclusions.
- Debug/Release, generated code, MDK-ARM/EWARM project folders, SDK/HAL/BSP/RTOS and PlatformIO `.pio/libdeps` remain available unless another rule excludes them. The `build` rule covers `.pio/build`.
- `files.exclude`, `search.exclude` and `C_Cpp.files.exclude` do not configure this extension's analysis scope.
- Definitions and references outside the scope are absent from Relation. Include shared headers and libraries if you need their relationships.
- To restore full scope, empty Include and remove unwanted Exclude entries.

| Purpose | Default Exclude rules |
| --- | --- |
| Tests and mocks | `unit_test*/`, `unit-test*/`, `unittest*/`, `test`, `tests`, `mock*/` |
| Test frameworks | `[Uu]nity/`, `[Cc][Mm]ock*/`, `[Cc]pp[Uu][Tt]est/` |
| External code | `third*/` |
| Build and coverage output | `build`, `CMakeFiles`, `cmake-build-*/`, `coverage` |
| Polyspace | `[Pp]oly[Ss]pace*/`, `POLYSPACE*/` |
| Compiler output and listings | `[Oo]bj/`, `[Oo]bjects/`, `[Ll]istings/` |
| IAR analysis data | `BrowseInfo`, `C-STAT` |
| IAR output under EWARM | `EWARM/**/List/`, `EWARM/**/Exe/` |

## Smart Analysis

Settings are ordered as **View → Include → Exclude → Smart Analysis Macro / AI → other options**.
**Include** and **Exclude** select the files for indexing and all enabled analysis.

- **Macro** expands macros and propagates local function-pointer and callback
  targets together. It is enabled by default.
- **AI** requests AI candidates for unresolved callbacks. It is off by
  default and runs independently of Macro.

Use **Select folders…** under Include or Exclude. An empty Include selects
all C/H files subject to exclusions and discovery limits. Exclude takes priority.
Include the headers and definitions you need. **Apply** saves the selection
for the chosen workspace folder. **Esc** cancels.

Older Smart Analysis, Macro Expansion Folders, Detailed Analysis Folders and
Copilot path settings no longer define separate scopes. If unifying these
paths would expand existing AI access, Dynsight asks for confirmation first.
The old AI enable settings remain effective until you save **Smart Analysis: AI**.
Changing the scope refreshes affected analysis and may require parsing newly included files.

Local work keeps cumulative per-function bounds. Project work continues across
accounting batches instead of spending the entire callback allowance on macros.
Memory guards, manual Stop and structural limits remain active; batches are not
persisted checkpoints and do not promise a maximum elapsed time. Partial results
retain their reasons. **Basic navigation
ready** and **Detailed analysis** are separate states; neither an AI candidate nor
a user choice proves all runtime paths were found.

**Stop local** stays in a fixed action area as function names change. Hover or
focus the shortened function name to view and select its full text. **Copy** copies
the full name captured when the popup opened; it does not change if analysis moves
to another function. Close and reopen to see the current name. Escape closes the
popup, and keyboard Tab reaches Copy.

## Navigate Relation and Context

Context starts in **코드** (code). Choose **흐름도** (diagram) to locate the function containing the preview. **현재** marks that function. Callers appear above it and direct callees below it. Select a name to open its definition or **호출 L…** to open a call site.

The diagram follows a unique caller up to four levels. Competing callers share a level. Each level shows up to six functions. **?** marks a candidate that needs verification, for example because of conditional code or incomplete build information. This static view uses the local index. Verify runtime order and entry points separately. Inspect indirect calls and callback registrations in Relation.

- Type a name in **Search functions or variables**. Check the definition or declaration, file path and line number to distinguish matches. Select a result with **↑ / ↓** and open it with **Enter**. **Esc** closes the list and keeps the text. Press **↓** to reopen it.
- With **Following selection** active, opening a new function centers it vertically in the Relation pane if the graph is taller than the pane. The view starts at the left edge and scrolls horizontally only if needed to reveal the function. As indexing adds results, the view keeps the function centered until you scroll or drag the graph.
- With **Pinned · Follow paused** active, a search result opens in the editor while Relation keeps the pinned function.
- **References** shows calls, address references and declarations. **Callers** includes direct, macro-expanded and inferred callback calls. The tree grows toward the code that calls or references the selected symbol.
- **Journey** shows the last 100 steps above the graph. Thick lines trace your path to the selected function, including callback references and declarations. Only calls have arrowheads. **→** follows your exploration order and **↳** starts another branch. Select a name to revisit it in Context, even after collapsing its branch. Changing the root, graph query or analysis starts a fresh journey.
- Hover over a function, including the root, to preview up to seven lines of code. The popup shows the call site when available, otherwise the function definition or declaration. Switch between **Call site** or **Reference** and **Definition** or **Declaration** to compare them. Hover over a location or use **Tab** to preview another match.
- Incoming functions with the same name under one parent share a row. **×N** counts call or reference locations. Click a counted function to expand it and see those locations immediately. Click a location to preview it in Context, or double-click it or press **Enter** to open it in the editor. **Escape** closes the list.
- Both **Callers** and **Callees** group same-name alternatives in one row. For example, **×2** and **4 candidates** mean two call sites and four possible implementations. Click the row and choose a file and line under **Open definition**. If only declarations are available, use **Open declaration**. Expanding the group shows the relationships of every candidate.
- **Callees · Called functions** shows the functions called by the selected function. Repeated calls share one node, and the popup lists each call site. Click a child to expand its outgoing calls. For both direct calls and callbacks, Context shows the function body when a single definition is available. Click **Call** in the popup to preview a call site. Enter or double-click opens the call site in the editor.
- **Callers & Callees** shows the selected function between incoming callers and outgoing callees. The default is callers on the left and callees on the right; Settings can reverse them. The depth selector applies to both sides; click a branch to expand it independently. Variable selections still use the existing R/W filters. Both sides share a limit of 300 nodes including the root. The graph shows closer relationships first and gives unused space to the other side. If direct relationships exceed the limit, the footer shows how many were omitted. Select one direction or open a related function as the root to narrow the view.
- Selecting a declaration in symbol search opens its source location. When it has a unique definition, the graph shows that definition’s relationships. If there are several candidates, check their files and locations before choosing one.
- **Macro-expanded call** shows a call found after token expansion. **Inferred call** shows a possible function-pointer/callback target, with a dashed candidate icon and evidence. **Macro invocation**, **Indirect call** and **Unresolved call** leaves retain unavailable expansions, unknown indirect targets or names missing from the analyzed scope. Declared functions without an indexed body have no outgoing calls to expand.
- Variable selections keep their Read/Write filters and incoming caller tree, even when the remembered function mode is Callees. Returning to a function restores that mode.
- **1 level – 8 levels** controls the initial tree depth. Click a Relation symbol to preview it in Context and expand from that node by the selected depth. The root stays in place; already deeper branches remain open. Repeated clicks do not grow the same node indefinitely.
- **Double-click / Enter** opens the symbol or reference in the main editor.
- **Context code click** moves the main editor to that location. When following selection, Relation also follows the clicked symbol. Drag to select and copy text without navigating.
- **Git in Context** shows the latest change to the entire function beside its name. At a call site this is the caller. In the body, a gray line marks changes since the earliest locally tracked function commit. Consecutive lines changed by the same commit share one label with the short hash, author, date and subject, in that order. Hover over a line to see its own commit. When space is tight, the label moves below the code.
- **Uncommitted** marks each consecutive group of added or edited lines. Context compares the preview with HEAD, including staged changes and unsaved edits once they appear in the preview. Unchanged lines retain their commits. If you edit the function name line, the latest matching commit stays above the code. Select the function again in Relation after committing to refresh its history.
- **Commit details** open when you click a commit in the summary, beside the code, or in **History**. See the full hash, author and email, commit time, full message, and the first 100 changed files with added and removed line counts. Click the same label again or select **×** to close.
- **History** lists changes to the function. Select a commit to compare removed (−) and added (+) lines inside Context. Use **Load older commits** for earlier pages. Git reads local history in trusted workspaces. Untracked files and missing Git leave the preview unchanged. New functions have no history until their first commit. A notice appears if the comparison exceeds the size or time limit.
- **Following selection** means Relation follows symbols selected in the editor or Context. Select a node in Relation, then click this button to pin that symbol as the new root. If no node is selected, the current root is pinned. A small pushpin appears on that root node; hover over **Pinned · Follow paused** to see the pinned symbol's name. Right-click another resolved node and choose **Pin this symbol** to replace the pin, including while already pinned. Click **Pinned · Follow paused** to remove the pin and resume following. Pinning does not stop indexing or manual branch expansion.
- To pin or save a row marked **N candidates**, click the row and open the desired file under **Open definition** or **Open declaration** first. The pin or slot uses the candidate you opened.
- **↩ Pin** appears beside **Pinned · Follow paused**. Click it to open the pinned symbol in the main editor, preview it in Context and reveal its root in Relation. The pin, expanded branches and traversal settings stay in place. The button is disabled if the pinned symbol is unavailable.
- Hover over a node without moving for 500 ms, or press **Space** on a focused node, to see details and individual call/reference locations. Click a location to preview the exact use in Context. **Escape** closes details.
- **→** expands a focused node, **←** collapses it, and **Shift+→** lets you choose an expansion depth. The details popup also offers **Levels…**.
- If multiple definitions match, use **Select definition** to choose the correct file.
- Drag the divider to resize Context and Relation.

### Connection lines and Smart Analysis

Arrows point from caller to callee. A solid arrow identifies a direct call in the source. It does not tell you whether execution took that path.

Reversing the layout preserves the meaning of each line. Hover over the **Relation** heading for a quick key.

![Direct calls, a callback candidate, registration and argument passing for handle_event](media/relation-links.png)

| Line in the default themes | Example and meaning |
| --- | --- |
| Solid blue arrow | `poll_input` calls the selected function `handle_event` directly. |
| Solid green arrow | `handle_event` calls `log_event` and `update_display` directly. |
| Dashed amber arrow | `dispatch` calls `hooks.run()`, which may resolve to `handle_event`. Indirect calls, unresolved targets and unexpanded macros also use this line. |
| Dotted cyan line without an arrow | The function is registered in `hooks`. The call `enqueue(handle_event)` in `schedule` passes it as an argument. Neither use proves invocation. |
| Solid gray line without an arrow | **References** shows a plain reference or declaration. For a function returning `int`, `sizeof(target())` refers to `target` without calling it. |

A direct call takes precedence when a branch groups several relationships. This includes direct calls found through macro expansion. Without a direct call, callback candidates use the dashed arrow. Registrations and arguments alone keep the dotted line. Click a function marked **×N** to inspect each location.

Hover over a function or focus it and press **Space** to check the evidence.

- **Inferred call** identifies a local function-pointer or callback candidate. Click **Evidence** to preview the assignment or argument in Context.
- **Registration** identifies where code stores a function. **Registered candidate** identifies a possible target at an indirect call based on that registration.
- **AI candidate** is a suggestion from the selected provider. **User confirmed** records a manual choice. Neither confirms runtime execution.

To enable local inference, review **Include** and **Exclude** and keep **Smart Analysis: Macro** on. **AI** is optional and off by default. Turn on **Include Function Arguments** to see `schedule` in this example. Registrations and inferred calls remain available with that display option off.

## Settings and moving Context (v0.1.30)

Click **Settings** in Relation to open all Dynsight settings in one place. Sorting and layout choices are configured here:

- **Callees sorting → Name order / Source order**: the default is name order. Source order groups each target at its first original call location, including macro-expanded and inferred calls. Repeated calls stay in one node, with popup locations in source order. Tied locations retain discovery order. This is the order written in source, not runtime evaluation order. Callers/References keep name order.
- **Context layout** keeps Context and Relation together in Combined modes. Choose
  **Full width** for the entire bottom; **Left sidebar full height** for the center
  and right bottom area; **Right sidebar full height** for the left and center
  bottom area; or **Center** to preserve both sidebars' height. These use native
  VS Code panel alignment, so Terminal and other bottom-panel views share it.
  Default Combined preserves the current placement; returning to it or Separate
  from an explicit alignment restores Center. Separate opens **Dynsight Context**
  as an independent Explorer view; drag its header to another supported location.
  All modes share the same index, selection, syntax colors and source navigation.
- **Call Graph Direction → Callers left / Callees right**, or **Callees left / Callers right**: applies to Callers & Callees mode. Changing sides preserves expanded branches, selection and the Callees sorting rule. Changing sides requires no new analysis. Single-direction modes keep their existing orientation.

Right-click inside Relation (or focus a node and press **Shift+F10**) for **Settings…** and **Reset graph position**. Reset restores the initial position, centering the selected function vertically in tall graphs.

The five numbered slots beside **Following selection** save symbols for later.
Point at a function or variable in Relation, right-click, and choose **Save to
slot 1–5**. Each slot keeps the entire current Relation tree: its root, caller and
callee branches, expansion/collapse states and graph options, plus the symbol
you right-clicked.
Hover over a populated slot to see its symbol name; click it to restore the tree,
show Context and open the symbol's source. For example, saving B inside a tree
rooted at A restores the whole A tree, including other branches, and selects B.
Recall keeps the current **Following selection** or
**Pinned · Follow paused** state.

Use the padlock over each populated slot's number to protect it from replacement or
clearing. Locked slots still open normally. Unlock before replacing a slot, or
right-click the slot and choose **Clear slot**. Slots and locks persist in this
workspace. Relations are rebuilt from current code: unavailable symbols are
reported, and changed branches may be only partly restored.

Press **Backspace** while Relation has focus to undo the most recent expansion or collapse.
Expand B, then C; Backspace restores the
tree before expanding C, and another Backspace restores the tree before expanding B.
Collapsing a branch can also be undone to restore its previous expanded tree.
Undo keeps the current selection and Context preview, root, pin state and canvas position.
The latest 100 tree actions are
available during this session. Changing the root, graph options or indexed
sources or recalling a slot starts a new undo
history. Backspace keeps its normal deletion behavior in editable fields, and
does not act as graph navigation in the source editor or Context. Slot contents
stay as saved until you explicitly replace them.

For a full-width bottom panel beneath both sidebars, select **Settings → Context
Layout → Combined · Full width**. The same VS Code alignment is available manually
through **View → Appearance → Align Panel → Justify**.

Hold the left mouse button on the graph's **background** and drag to pan. A small movement threshold distinguishes a drag from a click. Dragging does not analyze files or change selection. Node clicks, double-clicks and Context text selection keep their existing behavior. A new root resets the graph position.

Sorting, Context layout and call graph direction are saved in workspace settings (user settings when no folder is open):

```json
{
  "dynsight.calleeSort": "source",
  "dynsight.contextLayout": "separate",
  "dynsight.callGraphDirection": "callees-left"
}
```

Both views share one analysis index. Separate Context receives preview updates; it does not start a second analysis pass. Actual responsiveness depends on project size and displayed relationships.

## Function arguments (v0.1.31)

Open **Settings → Include Function Arguments** to include functions passed as
arguments in **Callers**, **Callees** and **Callers & Callees**. This option is
off by default. Changing it reuses the existing index; it does not rebuild it.

```c
int priv_task_data(void *ctx) {
    return svc_call_nonblock(ctx, a_func);
}
```

With the option on, `a_func`'s Callers includes `priv_task_data`. The latter's
Callees includes both the call to `svc_call_nonblock` and the function argument
`a_func`. The popup identifies **Function argument #2 · via svc_call_nonblock**.
Click the argument relationship to preview the original argument in Context;
Enter/double-click opens that location in the editor. Expansion follows the
selected function normally. The API body need not be available for a literal
function argument to be found.

A dotted line groups arguments and registrations. A direct call on the same
branch takes precedence. See [Connection lines and Smart Analysis](#connection-lines-and-smart-analysis)
for the full key. A dashed icon border independently marks candidate, conditional
or recursive status.

Passing a function does not prove that the receiver invokes it, registers it,
queues it or runs it asynchronously. An executor found by pointer analysis keeps
its own inferred-call relationship. `svc(a_func())` passes the returned value;
it does not pass `a_func` itself. Passing an object that contains callbacks does
not automatically count as passing each callback.

Literal names and function addresses use a light collection path. Alias, member,
table and returned function values use existing pointer inference only when that
analysis already runs. No additional full pointer analysis is forced solely for
arguments, so unresolved aliases can remain absent. Candidate and partial-result
notices apply. References and variable R/W filters retain their original meaning.

JSON setting: `"dynsight.includeFunctionArguments": true`.

### Callback analysis

**Level 1** shows registrations and argument positions written in the source.
For example, `.cb_preprocess = prepare` stores a function in a table.

**Level 2** connects a registration to an indirect call. If the same table is
returned and installed, `saved->cb_preprocess()` can show `prepare` as a
**Registered candidate**. Use **Evidence** to inspect the path. This also
covers fixed array slots, explicit alternatives in a conditional expression
and simple structure copies. Basic analysis runs independently of the deep
pointer work budget. Ambiguous objects or overwrites can prevent a link.
The runtime choice still depends on state and execution order.

Level 2 also follows a constant table passed through a local structure with
`params.ops = &table` and `init(&params)`, then copied into a function pointer
with `saved = p->ops->done`. Select `handler` in `.done = handler` to see the
function that calls `saved()` in **Callers**. Select `done` to see where the
structure member is read or written.

**Level 3** follows assignment order and pointer values. For example,
`svc_send_event(..., handler)` provides an argument. When Dynsight can
connect the queue, message layout and field to a receive and indirect call,
**Callers** includes the delivery evidence. Runtime dispatch remains uncertain.

**Diagnostics** shows direct registrations (Level 1), basic candidate links
and combined basic time (Level 2), and the last ordered or candidate pass
(Level 3). Counts cover the latest worker request, which can be incremental.
`reused cached results` means existing detailed results were used.
`disabled` means deep callback analysis was off.

Use **Smart Analysis: Macro** to control macro expansion and full callback
propagation for indexed files. **Include Function Arguments** remains a
separate display preference. Explicit registrations and simple local
candidates remain available when Macro is off.
Uncertain conditions, unknown writes and omitted effects remain uncertain; turning
analysis off does not turn a registration into proof of invocation.

## Symbol icons and badges

![All Dynsight symbol icons: outlined and filled functions, variables, types, macros, unknown symbols, dashed states and variable-use badges](media/symbol-icons.png)

All icons remain **16×16**. Function icons retain the original rounded `ƒ` shape; fill distinguishes declarations from implementations.

| Icon | Meaning |
| --- | --- |
| Outlined `ƒ` | Function declaration: a prototype without a body |
| Filled `ƒ` | Function definition: an implementation with a body |
| Generic `ƒ` | Function reference whose declaration/definition form is not identified; uses the outlined style too, so inspect the popup label |
| Blue `v` | Variable, including a function-pointer variable or struct/union member |
| Green `T` | Type, such as a typedef |
| Amber `#` | Macro |
| `?` | Unknown symbol kind |

The popup names a known function form as **Function declaration** or **Function definition**. A **dashed border** independently marks one or more of **Conditional**, **Candidate** or **Recursive**. These states share the same dashed style; inspect the popup for the exact reason. A solid border means none of these special states is marked; it does not prove the code executes at runtime. Filled function icons leave a small gap inside a dashed border so the dashes remain visible.

Variable-use badges are **R** (read), **W** (write), **RW** (read/write) and **&** (address passed). Several badges can appear on one node. Function colors adapt to light and dark themes. The image above shows the dark theme and includes enlarged icons for comparison alongside their actual size.

## Variable reads and writes

Selecting a variable switches the relation filter to **Variable · All uses**, **R · Read**, **W · Write**, **RW · Read/write**, or **& · Address passed**. Read and write filters both include RW operations. Clicking a use node previews the first matching use; its details list other locations.

Address passing does not prove that a callee writes the variable. These R/W lists do not add uses through aliases or writes through pointers/to array elements. Callback target inference separately follows supported pointer values. Named struct/union fields are supported as described below.

## Struct and union members

With **Following selection** enabled, select the type name in a declaration such as `struct Motor`, `union Payload` or `enum Mode` to make that type the Relation root and preview its definition in Context. In `Motor_t motor;`, selecting `Motor_t` shows its `typedef` declaration. Select `motor` to see reads and writes to the field. Dynsight does not list uses of the type itself.

If several definitions match, choose one from the list. If no definition is found, Dynsight clears the previous graph and preview and displays a message.

From v0.1.26, click the field token in `m->state` or `m.state`, or its declaration. Relation uses the declared receiver type and shows a compact qualified name such as **Motor.state** with the existing blue `v` icon. The popup labels it **Member of Motor**. A different type's **Sensor.state** and a global variable named **state** stay separate.

```c
struct Motor { int state; };
struct Sensor { int state; };
void run(struct Motor *m, struct Sensor *s) {
    m->state = 1;  // Motor.state: write
    s->state++;   // Sensor.state: read/write
}
```

Use the existing R/W/RW/& filters to inspect actual field uses. Clicking a use previews its exact source position in Context; increasing depth follows the containing function's callers.

Supported paths include declared variables and parameters, typedefs and pointer typedefs, array indexing, parentheses, dereference/address expressions, named nested fields, unions and bit fields. Type definitions in headers must be inside the analysis scope. Transitive includes are followed; quoted includes prefer an existing relative path. Without compiler include paths or known conditional values, ambiguous definitions remain candidates.

From **v0.1.32**, explicit casts such as `((Motor *)p)->state`, declared return
types such as `get_motor()->state`, and fields promoted through anonymous
struct/union members also resolve. A cast uses its written type; it does not
prove the runtime object has that type. A function's declared return type is
enough; its implementation need not be indexed. Callback-return type binding is
separate from inferring which function a callback executes.

Field designators in initializers such as `Motor m = { .state = 1 }` resolve to
the field declaration. Nested designated paths, arrays, compound literals and
unambiguous braced positional nesting are supported. Terminal field designators
appear as **W** at their original field tokens. Intermediate path fields remain
selectable without claiming a write to the whole parent field. Function-local
initializers belong to their containing function; global ones belong to the
initialized variable. Anonymous fields use the outer containing type's name.

Macro-generated types, scalar brace elision and positional continuation after
designators are not fully supported. Conditional positional layouts may remain
unresolved. Unsupported receiver/initializer syntax produces **Analysis notices**;
unavailable types or out-of-scope headers can also leave relationships unresolved.
Unknown types are not guessed from field names. Writes through a pointer field
or to an array element do not imply a write to the whole field. Callback target
inference is a separate analysis described below. Type/expression traversal is
bounded to 32 steps and intermediate candidates to 64, so more complex cases
may have missing relationships.

## Macro-expanded calls and callback targets (v0.1.28)

Use the existing **Callees**, **Callers** and **References** modes. No build configuration is needed. Include the relevant headers, callback registrations and implementations in the analysis scope, and wait for **Index ready**.

### Follow a callback from its call site

With **Following selection** active, click `cb` in `cb()` or the `callback`
member in `ops->callback()` in the editor or Context. **Callback targets** lists
the indexed possible functions by name and file/line. Context shows the original
call. Choose a target to explore its normal Callers/Callees graph, then pin it if
desired. Even one result is a static candidate, not proof of runtime execution.

Assignments, pointer aliases, member/table values and registrations use the
existing inference results. **Include Function Arguments** is not required for
this call-site navigation; that option controls functions passed as arguments.
Clicking the object `ops` or an array index retains ordinary variable navigation.

**Other targets may exist** indicates incomplete results. If no target is known,
the view explicitly says so; check analysis scope and notices. Candidate lookup
reuses the selected file's index and does not start another analysis pass.
Macro-generated indirect calls remain available through the enclosing function's
Callees and inference details.

**Callback analysis** expands automatically when no target is resolved. It shows
recorded reasons such as a getter with no indexed body (**Return value unavailable**),
a registration parameter with no indexed supply (**Argument … has no indexed supply**),
or missing object/member values (**Object connection unavailable** / **Member value unavailable**).
**Structure layout unavailable** means positional fields cannot be determined.
These describe missing analysis information, not a proven runtime error. Include
the relevant getter, registration and table definitions when collecting a reproduction.

- Explicit member initializers such as `.cb_preprocess = target` remain attached to their object even if the structure definition is unavailable. Getter returns, argument passing and stored pointers can carry that object to a callback invocation. Positional initializers such as `{target, other}` still require a known field layout.
- Macro/callback analysis limits show **Partial index: analysis limits reached** in the status bar. Existing relations remain usable; inspect **Analysis notices** for the limit that left results incomplete.
- **Callback region limit: 1024 reachable objects** bounds abstract storage regions
  tracked by local callback flow analysis. **Stage=propagation** means function
  parameter, return and mutation effects were being propagated. Passing callback
  storage addresses to functions with unavailable bodies, or importing many
  callee effects, can fill the limit. Inspect the function/file location,
  `ordered-region` / `function-regions` / `reachable-regions` operation and
  `first omitted` storage in the notice. AI Analyze waits for local indexing and
  can use a stable partial result. Include and Exclude control both local analysis and AI requests.
- Object/function macros, nested argument expansion, stringizing, token pasting, variadics and literal indexed includes are supported. The popup shows the expansion chain and tinted effective code. Click **Call** in the popup to preview the original macro invocation in Context.
- Local pointer initialization/assignment, pointer aliases, branches/loops, callback argument forwarding/registration/returns, static state, struct tables and arrays supply possible targets. Constant array indices stay separate; unknown indices collect possible entries.
- Known object instances stay separate. Unknown pointer fields may merge by declaration and remain uncertain.
- Element addresses retain their offsets through helper calls, returned pointers
  and wrappers: `p[1]` after passing `&table[1]` refers to `table[2]`. Real nested
  arrays retain their dimensions. Unknown offsets merge aliases conservatively;
  unrelated numeric buffer writes do not become callback effects merely because
  the address uses an offset. Relevant callback selectors remain tracked.
- Valid GNU attribute groups in otherwise unsupported declaration positions are
  recovered while preserving original source locations. Malformed attributes and
  unrelated syntax errors still produce notices.
- Standard integer typedefs and array element types keep unrelated numeric/byte
  writes out of callback effect budgets. Callback selectors remain tracked.
- External `memcpy`, `memmove` and `memset` change destination storage without
  changing source objects or following pointer fields into their pointees. A
  zero-length operation preserves storage and the return value aliases the
  destination. Unknown byte counts may cover the containing destination array;
  copied or zero-filled callback bytes remain uncertain. Indexed user definitions
  use their own bodies. `sizeof`/alignment operands remain unevaluated and sizes
  without ABI information remain unknown, rather than being treated as zero.
- **Inferred call** identifies a possible target using static analysis. In the popup, click **Call** to preview the indirect call or **Evidence** to inspect a function address, assignment or argument. Enter or double-click opens the selected location in the main editor.
- Unknown values, opaque mutations and analysis limits retain an **Indirect call** leaf and **Other targets may exist** details. Arbitrary addresses, byte-level memory operations, every cast/pointer arithmetic case and runtime dynamic linking are not fully resolved.

In the example below, a dotted line links the registration in `ops` to `target`. In Callees for `run`, local inference links `target` with a dashed amber arrow. Click `target` to preview its definition. Click **Call** in the popup to see `ops.run()`.

```c
typedef void (*CB)(void);
void target(void) {}
struct Ops { CB run; };
struct Ops ops = { .run = target };
void run(void) { ops.run(); }
```

Analysis runs in the Worker. Macro expansion is bounded to 32 alternatives per function body and 64 per initializer, with 32 nested steps and 40,000 tokens per expansion. Callback propagation is bounded to 64 value/alias candidates, 1,024 mutation slots and reachable regions per function, 12 project passes and 4 initial loop passes. Automatic analysis continues changing loops for up to 12 passes in total. There is no project time cutoff; use **Stop local** to interrupt it. **Analysis notices** and unknown targets identify partial results; narrowing Include/Exclude scope can reveal more targets. Ordinary integer values are not propagated across functions, so array candidates may be broader; addresses stored in integer variables and converted back remain unknown. This is not a complete compiler preprocessor or a proof of every build/runtime path. A selected Make build configuration supports contextual header occurrences; computed include paths, unsupported options and compiler defaults can still leave them unresolved. See **Existing Make build configurations** below.

## Skip inactive branches

**Skip inactive branches** excludes branches known to be inactive from literal `#if` / `#elif` conditions of `0` or `1`, including their `#else` branches and nesting. Context still displays the original source.

It does not determine build-specific `#ifdef`, `#ifndef`, `defined(...)` or macro-expression conditions. Both possible branches remain visible as conditional candidates. Call expansion follows ordered `#define` / `#undef` events and indexed includes, but does not evaluate compiler build flags. Turn the option off to include `#if 0` code too.

## If results are missing or slow

### Locate callback limits (v0.1.62)

**Analysis notices** groups counts for source failures, syntax, macros and callbacks. Several warnings may belong to the same source. The first 100 entries prioritize callback and macro limits. Callback
details include the observed file, line and function, followed by `stage`,
`project` elapsed milliseconds, `scope` elapsed milliseconds and
`evaluations=current scope/project total`. Scope means the current function visit
or global initializer, not its accumulated cost across all propagation passes.
Each cause counts distinct source files. A file can appear under more than one cause. The index keeps up to 64 detailed callback examples. **Additional examples omitted** means that files without a detailed example still count. Older records with missing locations retain the **at least** qualifier.

FreeRTOS queue tracing follows a function pointer stored in a message through a matching send, receive and invocation. **Callers** shows the inferred target and its evidence. The unresolved alternative remains because delivery and execution depend on runtime control flow. Unsupported message layouts and ambiguous task contexts can leave a callback unresolved.

The former project-wide 10-second cutoff has been removed. The footer shows the
current function and elapsed time for that visit, resetting at the next function.
**Taking longer** highlights visits of at least five seconds without stopping
them. This measures a static function-summary evaluation, not a callback's runtime.
Hover for the round and function counts; rounds repeat until convergence, so the
count is not an overall completion percentage.

**Stop local** interrupts the busy Worker and retains discovered targets as
incomplete. **Resume local** resumes a paused analysis. Interrupted analysis offers
**Retry local**. Remaining limits show **Macros limited in N files** or
**Callbacks limited in N files** with **Re-run local**.
Re-running uses the same limits. It recomputes relationships using parsed sources; it does
not continue from the exact interrupted instruction. Both actions are also in the
command palette as **Dynsight: Stop Local Analysis / Resume Local Analysis**.
Stopped analysis remains paused across source edits until Retry or Rebuild.
Old fixed-deadline caches retain parsed sources but recompute relationships once.
These controls do not enable AI. Memory, work and convergence limits
remain. Macro scanning and callback propagation each start with 100,000 work units per function across all visits. Automatic callback propagation can add up to three batches of 100,000 units to a function that reaches its limit. These extensions share a total of 1,000,000 units across the project. After propagation settles, a separate read-only pass can spend up to 100,000 units checking late supplies for pointer fields read by a limited function. Recovered candidates remain incomplete. **Additional callback analysis** reports how many functions remain within the extended allowance, the batches granted and the extra work used. Explicit work limits remain fixed. The workspace mutation limit is 1,024 slots.

During one analysis, Dynsight tracks which pointer arguments, return values and
shared fields each function reads. Passing a different pointer to an unused
parameter or changing a discarded return value does not by itself rerun that
function. Writes through pointers still affect callers. Several pointers can
share a destination and still count separately toward the work limit.
After automatic propagation settles, a function, alias or loop limit
can leave an indirect call or callback argument without a target. Dynsight
checks the candidate graph once for those gaps even on small projects.
At 1,000,000 callback work units it runs this check for any of these limits.
The check preserves known targets and explicit clears from the ordered pass. Earlier assignments and other callers can contribute candidates, so
these links remain unverified. A matching queue trace takes precedence.

**Queue tracing** reports links added and checks performed. The limited
count records interruptions to paths, including multiple visits to the same
queue. The breakdown distinguishes project work, path work or storage,
evidence length and recursion or depth. An automatic cutoff preserves
completed, independent traces. See **Analysis notices** for affected files.

**Index ready · Callback candidates after ordered analysis limits** means
the extra pass finished. **Diagnostics → Candidate analysis** shows how many
calls were checked, how many links were added, and how many calls lacked a
target before queue tracing. **Analysis notices** retains the original limits.
Interruptions, memory pressure and other remaining limits stay visible.

A v41 cache saved under earlier callback rules refreshes relations once.
Dynsight reuses saved syntax where possible. It reparses files with older
compact flows that omitted positions or writes, certain array designators,
and loops with a literal zero condition.

Mutation slots count distinct storage locations retained in a function summary,
including effects imported from helpers. Repeated writes to the same exact slot
reuse one entry. Structure members and separately tracked array elements can
consume separate entries; this is not a count of files or callback functions.

Overflow details now show the operation (`write`, `branch-join`, `call-effects`,
`function-effects`, or a region operation), retained count, first omitted location
and up to eight retained examples. These examples describe the first recorded
overflow, not all omitted locations. Region records track possible mutation of
objects and pointees; they have separate limits from exact storage effects.

The first detailed notice also lists up to eight functions with the highest
cumulative propagation expression-evaluation counts. `runs` counts actual
function-analysis visits; `cache hits` counts visits reused without reevaluating
the body. `total` is accumulated wall time for noncached visits, including summary
processing, and can be affected by GC/system load. This list excludes setup and
global initialization and is not a CPU profiler. It can identify repeated work
without blaming the function where the project deadline happened to expire.

Names and storage examples stay in the local notice view/cache; Report issue
continues to exclude them. Diagnostics do not automatically send anything.
On an offline WSL host, install the VSIX, keep Analyze Callbacks enabled, reload,
and run **Dynsight: Rebuild Index**, then expand **Analysis notices** locally.

Capture the expanded warning to share its location. **Report issue** includes
`callbackLimits` categories and cost counters but omits function names and paths.
Safety limits remain unchanged; these diagnostics do not by themselves resolve
every missing callback target.

### Report a problem (v0.1.46)

1. Open **Diagnostics → Report issue**, or **Dynsight: Report Issue** in the Command
   Palette. This collects a current snapshot, recent saved runs and available host
   failure excerpts without requesting Worker analysis or rebuilding the index.
2. Review the editable Markdown draft, add the incident time and reproduction steps.
   **Host excerpts may contain private metadata**; review them before sharing.
3. Choose **Save report** in the notification to save the reviewed `.md` file and
   send it to the maintainer. Cancelling the save keeps the draft. You may also use
   **Save As** after dismissing the notification.
4. **Copy report** copies only. **Copy & Open GitHub** copies and opens a generic
   issue page; submit manually. Attach a saved report if it is too long to paste.
   No report or logs are uploaded automatically.

Small diagnostic records are saved to workspace-specific extension storage every
10 seconds, at analysis transitions and on navigation action types. They omit
source, symbol names, paths and setting values. At most three sessions are kept,
each with two 256 KiB segments. The write queue is bounded; overload can drop older
pending records. Saved records survive a host restart, but pending writes can be
lost and no samples are collected while the host is frozen. Worker values are the
last received samples (`sampledAt`); process RSS includes the shared host and its
Workers, not only Dynsight. This starts after installation, not retroactively.

Since v0.1.47, Diagnostics and reports include file counts for each rebuild:
**Search results** counts API results (possibly duplicates/non-C files); **Selected**
counts unique C/H files after filtering and the file limit. **Indexed**, **Failed**
and **Unaccounted** describe those selected files at rebuild end. Missing values
mean no final snapshot, for example a superseded rebuild. **Discovery: unfinished**
means collection stopped on an error or file limit. These counts do not prove the search API found
every file. Later edits/deletions can change the current index independently.
Failed source reads or analysis now report **Partial index**, not **Index ready**.

Report issue includes up to the last 16 KiB of each journal segment, without waiting for pending writes. Host collection
reads only known `exthost.log` / `remoteagent.log` files near the extension log
folder in the current and preceding VS Code log session, at most eight files and
the last 64 KiB of each. It selects lifecycle/OOM lines, not complete logs. Missing,
unreadable or unsupported locations are noted. Previous logs can belong to another
window/workspace. WSL cannot collect the Windows-side Window log this way.
Known home/workspace roots and URLs are redacted, but complete anonymization is not
guaranteed. No sources or other extensions' private log folders are scanned.
The in-memory Diagnostics view resets on reload; saved report history is separate.
If logging is unavailable, the current report remains usable. Capturing before a
manual reload/rebuild is still preferable.

[Browse existing issues or open one manually](https://github.com/mrdylee/vscode_extension_relation_window/issues).

### Unexpected reindexing (v0.1.45)

Open **Diagnostics** even if there are no Analysis notices. **Last rebuild** shows
when and why the most recent full indexing started: **Extension startup**,
**Analysis settings changed** (with setting names), **Workspace folders changed**,
**Rebuild command** or **Rebuild button**. The extension-session start time helps
separate a new activation from another rebuild in the same session.

Expand **Rebuild history and source activity** for the last five rebuilds,
results/durations, source-parse and relation-pass counters, and the last source
event. A file event can reuse unchanged source without increasing parse/pass
counts. Counters cover this extension session; they are not per-file timings.
Capture a photo or **Report issue** before manual Rebuild/Reload. The history is
in memory only and resets on a new extension session. It contains no source,
paths or setting values. The diagnostic addition does not establish or fix the
cause of an unexplained restart.

### Photograph a memory diagnostic (v0.1.38)

Click **Diagnostics** in the Relation footer. A new memory-limit incident or
Worker failure opens the summary once automatically. Close it to resume browsing;
the same incident will not keep reopening it.

1. Open Diagnostics **before Rebuild index or Reload Window**. Rebuild clears
   Worker measurements but retains the last five rebuild records; Reload clears
   both. Click **Refresh** if needed.
2. Increase the panel height if the summary needs scrolling.
3. Photograph the entire summary, from the version heading through the bottom
   measurements, and share it when reporting the problem.

It shows the environment (including WSL), index status, Worker JS heap used/limit,
the active analysis guard, sampled peak, external memory, source/macro/callback/transfer
checkpoints, first Worker heap limit hit and raw input counts. **Last Worker sample** is
timestamped; a busy Worker may not answer Refresh immediately. **Worker stopped**
preserves the last available sample rather than presenting it as current memory.

Values use **MiB** (1,048,576 bytes). **Extension host RSS (shared)** includes
other extensions. **Analysis engine RSS** shows resident memory for the analysis
process. With disk-backed navigation, a separate process prepares AI callback
contexts. **AI context engine RSS** shows its resident memory while active.
Engine samples arrive every five seconds. Click **Refresh** and check each
timestamp. RSS already includes resident JS memory. Adding heap usage would
count some memory twice. Diagnostics retains a bounded summary without source
text or automatic uploads.

From **v0.1.34**, the Worker reserves heap headroom before it exhausts its memory
limit. Macro expansion and callback propagation can stop with **Partial index:
memory budget reached**, while available source calls and literal function
arguments remain usable. Files that cannot be parsed within the remaining budget
are reported individually in **Analysis notices**. This is a best-effort safeguard;
a very large single allocation or system/WASM memory pressure can still fail.

An actual **ERR_WORKER_OUT_OF_MEMORY** now shows **Analysis stopped**, rather than
**Index ready**. Narrow **Settings → Include / Exclude**, then click **Rebuild
index** to create a fresh Worker after either memory condition. On older versions,
use **Developer: Reload Window** to replace a terminated Worker. Increasing graph
depth or toggling **Include Function Arguments** does not restart the analyzer.

From **v0.1.33**, macro include processing also bounds repeated header visits,
including headers with no macro definitions. A pathological include graph stops
with **Macro include traversal limit reached** instead of blocking later
source updates. Affected files retain source-call candidates marked incomplete;
with **Include Function Arguments** enabled, literal function arguments also
remain as incomplete candidates. Macro expansion and callback execution inference
for those files are skipped. Narrow the
analysis scope or correct the include graph to obtain fuller results. Editing a
relevant header automatically retries analysis. This limit does not exclude
the entire source file from ordinary symbol navigation.

1. Check **Following selection** versus **Pinned · Follow paused**.
2. Check the status and file count. If **Index ready** shows zero files, use **Settings** to check Include paths, casing and Exclude matches. An empty folder or a folder without C/H files also produces zero files.
3. **Partial index: source metadata limit reached** means some C/H paths did not fit in the 32 MiB inventory budget. Each unique path reserves 1 KiB plus the UTF-8 size of its URI, including pending reads. Deletion and failed reads release space.
   - When discovery exceeds the limit in a workspace with disk caching, Dynsight stops before parsing and keeps the previous cache. Use **Review exclusions** to exclude duplicate source trees or narrow **Include**. Changing the scope starts a new scan. To exclude only a top-level build folder, add `./build` to the current Exclude list.
   - Under **Diagnostics → Disk cache**, **Analysis v41 / saved v34** means the saved index still uses v34. A **blocked (source-metadata-limit)** cache cannot be updated by rebuilding the same scope. After a successful save, look for **updated** with matching versions.
   - **Diagnostics → Index without saving** indexes only the files that fit for this session. Relations involving omitted files may be missing.
4. Expand **Analysis notices**. For files over 2,000,000 UTF-16 code units the worker checks available heap before analysis. The upper bound is 8,000,000 units. The worker never indexes a truncated prefix. If a file fails, Dynsight can cache the successful files and retry missing files at startup. Unsupported C syntax can also produce notices. **Index ready** means indexing finished, not that every file was analyzed without errors.
5. **Rebuild index** repeats analysis with the current settings. It does not change the scope or limits.

**Partial index: call analysis failed** means follow-up call analysis did not finish.
If Analysis notices says **Analysis input changed unexpectedly**, click **Rebuild
index** to resynchronize the Worker. Obsolete reads after edits/deletion/rebuild
are discarded automatically.

The graph displays at most 300 nodes. Recursion stops expansion along that path. Macro and callback analysis is bounded, and compiler-specific syntax may remain unsupported. Missing relationships can therefore also be an analysis limitation.

## Observed C build inputs

Open the trusted local workspace before building as usual in a VS Code Task or integrated terminal with shell integration enabled. Run **Dynsight: Show Observed Build Inputs** to see the last observed target and local C sources and headers per folder. No AI or compilation database is required.

- **captured** saves an input list for an output. **map** matches linker MAP objects to GCC dependency files (`.d`) or Ninja v4 records. **inferred** uses observed objects without a MAP. Shared build directories can cause omissions or extra entries. **Remapped units** counts inferred mappings from a different absolute path, such as a container path.
- **reused** matches a no-op command to a saved target and checks its output contents. **restored** checks the saved output on reopening the same workspace. A disk change warning lists inputs whose contents have changed since observation. Recompilation is unconfirmed. Absence of a warning does not guarantee that a change took effect.
- **retained** keeps the previous list after a failed or overlapping command or insufficient evidence. Check the output path and last success time. **candidate** is unconfirmed. **File activity only** cannot establish command success. If the first build did no work or evidence is incomplete, run your usual full build.
- Local workspace storage keeps up to 32 outputs per folder and include/exclude configuration. These observations cannot establish final linkage, execution or change propagation. A verified MAP or observed direct link scopes the local index, Relation and Context to the observed inputs. Explicit Include and Exclude rules still apply. AI and the read API keep their existing file permissions.

## Select the local scope

1. Open **Dynsight: Manage Build Index**. **Automatic** prefers a successful build with a verified MAP or observed direct link target. Without a saved build, it can check a GNU MAP selected under **Build → Browse MAP…** against its output, local objects and dependency files. It uses the workspace scope if no list is available. A manually selected Makefile or compilation database has priority for that folder. Local library dependencies require a named GNU archive member and one byte-identical local object.
2. **Use inferred inputs** opts in for the displayed output only. Review the list for omissions. **Use workspace Include and Exclude** restores the workspace scope.
3. In Explorer use **Dynsight: Add Local C File or Folder**. Extra files have separate relations and appear as `[Local]` in symbol search. The selection persists in this workspace. Use **Remove** in **Manage Build Index** to undo it.

## Investigate code without a known entry point

Open **Dynsight Questions** in Explorer. Press Enter to search or Shift+Enter for a new line. Click a current or previous question to edit it. The circular arrow repeats a search. **Dynsight: Ask About Code (Local)** also focuses this input.

1. Enter an identifier or a question such as `Where is the motor voltage limit read at startup?`. The active index ranks up to 30 candidates by identifiers, callers, body terms and a small Korean and English vocabulary. Try project vocabulary if the matches are weak.
2. Select a result in **Dynsight Investigation** to open source and follow it in Relation and Context. Unlock a pinned root to follow selections. **Possible value paths** pairs writes and reads of a shared symbol. Check the instance and execution order separately.
3. Alternatively, select a variable or function and run **Dynsight: Trace Symbol and Callbacks**. Inspect assignment inputs, arguments, registrations, indirect calls and direct calls. `?` marks uncertainty. Follow **Trace Related Symbol** and use the back arrow to retrace your steps.
4. Expand **Test the hypothesis** for branch alternatives, watch expressions and candidate statements before and after a write. Check debug information and optimization for actual stoppable addresses. Review device and volatile reads for side effects. Dynsight does not evaluate expressions, set breakpoints or run the target.
5. Try `start command 시작위치 알려줘` and watch the search progress in **Dynsight Investigation**. Local searches include unsaved edits once parsed and use names while detailed analysis is pending. Unchanged symbol locations remain clickable after edits in other files. Search again to include new candidates and refresh evidence. Check **Analysis notices** when the index is partial. Closing the investigation clears its in-memory trail. Each workspace keeps the latest 30 distinct questions. Restarting restores the text without rerunning searches. Click × beside an earlier question to remove it.
6. Select one of up to three lines starting with `L` at the top of **Dynsight Investigation** to open the source. Expand **More evidence** for additional lines and **#if · Build conditions** for links to the preprocessor directives. Above 256 files or the full evidence limits (20,971,520 UTF-16 units or 300,000 code rows), **Related files only** searches up to 24 files from the ranked candidates with a combined limit of 2,097,152 UTF-16 units. Other files may contain additional evidence. **Symbol search only** appears when the evidence cannot fit. AI explanations require a saved analysis and confirmation before sending.
7. Optionally run **Dynsight: Explain Code Evidence with AI**. After confirmation the selected provider receives the question and scoped C and header snippets in up to two requests. Account usage may apply. For code questions, **Default model** in Codex uses GPT-6 Luna first. Dynsight requests GPT-6.3 Astra once only if the first answer lacks support and the search finds new relevant source lines. If you select a specific model, both requests use it. Automatic callback analysis settings stay unchanged. **보완** marks locally added lines. **Partial** indicates incomplete evidence. Verify runtime behavior separately.
8. For a supported answer, **답변 근거** in Relation shows up to three source locations. Relation follows the first available enclosing function or definition and Context previews the cited line. Select a button to open the source. A locked graph stays in place. If you navigate elsewhere while waiting, the answer leaves your selection in place. Local searches and partial answers do not automatically move the graph.

After you confirm a Codex code question, Dynsight starts a Codex process in that VS Code window. It reuses the process for later questions and follow-ups. Each request uses a new, empty, temporary thread with tools disabled. Dynsight releases the thread after the answer and closes the process after two minutes of inactivity, a model or sharing scope change, or extension shutdown. If Codex reports that it does not support isolated threads, Dynsight switches to single-use execution before sending the question. It never automatically resends a submitted request after an error.

### Investigate across files with AI

In **Dynsight Questions**, click **AI 조사** for the draft, or clear the draft to use the current question. The Command Palette also offers **Dynsight: Investigate Question with AI**. Enter and the circular arrow run local searches. Prefix a question with `./app/unit 에서` to restrict the search to that directory under the workspace roots.

Save your changes and wait for the index to update. Review the question and selected provider before confirming. Esc keeps the search local. A confirmed investigation can send the question, eligible C and header snippets, filenames, line numbers and conditions in up to five requests. The first request can include up to 8 KiB of project hints drawn from the shared scope, including parent folder names, direct header relationships, symbols, reads, writes, calls and positive build or link information. Account usage may apply. The Codex default starts with Luna and uses Astra for follow-ups with new evidence. An explicitly selected model stays selected. Cancel from the progress notification.

The model can request new symbol searches or combine up to five identifier fragments to locate source lines even if local search found nothing. Shared headers help narrow the search. A call needs separate source evidence. The engine can inspect function bodies, callers, callees, reads, writes, inputs, branches and callbacks. Each turn allows up to four lookups. An investigation retains up to 64 evidence items.

Open the cited lines in **Dynsight Investigation**. **Verified** covers the named static operation. **Conditional** adds source conditions. **Partial** signals a candidate, an interpretation requiring confirmation, a missing link or a search limit. **Unknown** keeps the local results when support is missing. The separate **AI 해석 (미검증)** text is the model's interpretation. Verify execution on the target separately.

## Existing Make build configurations

Open **Build** in the Relation footer to see the current linker MAP and optional compiler settings. Dynsight reads existing files without running a build.

- One supported GNU ld MAP in the workspace is selected automatically. For multiple builds, check the target path and choose **Apply**. **Browse MAP…** lets you select a workspace file directly. The selection is saved for this workspace.
- For direct calls to global C functions, Dynsight checks live `.text` symbols and the GCC `.d` files beside the objects for both sources. A unique match applies at every level of **Callers** and **Callees**. When you select a call in the editor, **4 definitions → 1 linked** identifies the linked implementation and shows its path and line number.
- A MAP alone cannot identify a function pointer’s runtime target. If a graph check exceeds 2,048 objects or 16 MiB of dependency files in total, the graph keeps source-based candidates.
- Unsaved or newer sources, ambiguous paths and missing evidence keep the file chooser available. Rebuild the project and use **Rescan**. Dynsight rechecks the match when the MAP or either dependency file changes. **Disable MAP** suspends matching and **Use automatic selection** restores it.

**Build** and **Diagnostics** show counts for compiled C files, included headers, linked sources and symbols. **Analysis notices** displays up to 100 rows. Source failures and analysis limits come first, followed by notices for verified inputs. The panel shows the overall total and a separate file notice count for verified inputs. The latter excludes project-wide diagnostics.

The engine retains up to 64 detailed callback diagnostics. **At least** gives a lower bound on the affected file count when additional locations were omitted. **Locations omitted** means no source location for that cause was retained. Check **Diagnostics** for examples with a file, line and function where available.

- **Linked via MAP** identifies a C file whose live code section and current `.d` record agree. Dynsight uses this evidence to resolve duplicate definitions.
- **Build input via MAP + .d** identifies a C file or header verified against linker inputs and compiler dependencies. Individual functions may have been discarded.
- **build membership unknown** means Dynsight lacks current evidence for this file. Save any edits, rebuild the target and use **Build → Rescan**. Ambiguous paths and stale records remain unverified.

In one trusted local folder, **Automatic** with **Skip Inactive** matches C sources and objects after a successful build and applies explicit GCC options such as `-D`, `-U` and `-I`. Supported evidence includes compiler lines from shell integration, a matching `compile_commands.json` and direct GCC rules from CMake-generated Ninja files. **link** indicates an observed link command with explicit objects and matching dependency files. Dynsight does not change or rerun the build.

Use **Dynsight: Show Observed Build Inputs** to check matched commands, fresh objects, changed commands and unverified rebuilds. Saved options require matching object contents and modification times. Confirmed recompiles release pending relation updates for saved inputs. Edits during linking or rebuilds of unrelated sources may leave a warning. These checks cannot establish program behavior or board execution.

After a build, Dynsight checks each local C source and object pair identified by the linker MAP or link command and compiler dependencies. Two outputs for one source count separately. External SDK sources and files added only for analysis do not count.

Click **⚠ Dynsight · 5/6 commands** in the status bar to open **Dynsight: Show Observed Build Inputs**. Under **Matched compiler commands**, the first fraction covers the whole target. The second covers only newly compiled objects. For example, **5/6 · 0/1 fresh C objects** means the only newly compiled object has no matching command. **No matched compiler options** lists each affected source and output. Both sides of an `#if` can appear, which can change references and call relations.

**5/6 commands · 1 estimated** means Dynsight matched five commands and provisionally reconstructed the sixth for navigation. The report identifies each source and object.

- **Recovered from live compiler** uses GCC arguments observed during a direct CMake build or Ninja invocation on macOS when a rule is unavailable. The fresh Ninja dependency record must agree with the object.
- **Estimated from this build** uses at least two agreeing C commands from the current build, the fresh dependency file and compatible GCC information. For different source directories, recorded startup macros must also match.
- **Estimated -I from compiler dependencies** retries preprocessing with one directory when the missing header uniquely matches a fresh dependency under the working directory.
- **Estimated -D from build text and object string** checks an unexpanded string macro against a literal Make flag and a read-only string in the Arm ELF32 object. With no peers in the source directory, this check requires at least two agreeing commands from child directories with the same output directory. Make expressions and recipes are never executed.
- **Estimated from identical rebuild** uses previously observed options only for the same target and build invocation with unchanged local inputs and identical object contents.

For Arm ELF32 objects without debug information, both the GCC version and Arm ABI records must agree. These alone cannot establish an option. Dynsight tries one file-specific flag at most. The local dependency set must match the build and a corrected macro must expand in the primary source. For other estimates, Dynsight requires either local preprocessing with matching dependencies or supported object macro records. File-specific defines or include paths may still differ. Confirm the original command before relying on a provisional result. Estimates do not count toward matched commands.

The warning persists across no-op builds and restarts. Rebuild the affected files with verbose output or refresh matching build metadata. The warning clears when every command matches. **Coverage unknown** means current evidence is insufficient to verify the target. Even when all commands match, check preprocessing and link evidence separately.

On a cold index, **Preview** can open first when all observed build inputs match the files on disk. Use symbol search to open definitions and Relation to follow direct calls. Wait for detailed analysis to check header contexts, macro expansions and indirect calls. Editing a source or switching configurations invalidates the preview.

- **GCC preprocessor output** counts C files with matching `.i` intermediates from the observed build. Their command, object and input timestamps must agree.
- **Local CPP estimate** counts C files reconstructed without a save option by the local GNU preprocessor. The local C and header set must agree with the build dependencies. Compiler versions, container environments and external headers can differ from the original build.
- **GCC object macros** counts C files with recorded macro events and the simple conditions resolved from those events when the matching preprocessor is unavailable. Header changes take effect at the corresponding include in the source. Later definitions and undefinitions take effect in order.

This path does not restart a container. It supports little-endian Arm ELF32 objects with GCC macro records (`.debug_macro` versions 4–5 and `.debug_line` versions 2–4). Missing records, unsupported formats and complex expressions fall back to static analysis. Dynsight retains the condition results without the macro bodies and withholds stale results when inputs or objects change.

On macOS and Linux, successful builds can trigger preprocessing of newly built C files when the extension host's `PATH` contains a matching GCC and sibling `cpp`. Dynsight does not rerun the build or a shell command. It processes up to three files at a time with output limits of 8 MiB per file and 128 MiB per observation. For direct `make`, `gmake`, `cmake --build` and `ninja` builds on macOS, Dynsight also checks the arguments of descendant GCC processes for up to 20 seconds to supplement quiet output. When Apple developer tools supply Python 3, opening a terminal prepares one helper. It inspects no processes until a supported build starts and exits after 15 seconds without a request. The helper queries up to eight detected GCC processes individually at a time. If a lookup returns no output argument, the helper can retry once while the same GCC process and parent are still present. At build exit, Dynsight stops new lookups and allows up to 80 ms for pending replies. Invocations that finish before observation can still be missed. Turn off **Dynsight: Automatic Preprocessing** to disable local preprocessing, process observation and option estimates.

Line markers resolve conditions in the original C file. Headers can remain ambiguous. Input changes, remapped lines, untracked local inputs and uncertain branches can leave decisions to static analysis. For build-produced intermediates you can still add `-save-temps=obj` to GCC's C compilation options and fully rebuild. The `.i` and `.s` files can contain source code and increase build time and disk usage.

Silent Make builds, tasks without compiler output, external headers, ambiguous paths and unsupported options can limit analysis. If commands are missing, enable verbose compiler output for a full build or choose an explicit configuration. Automatic analysis bounds repeated header expansion. Unproven branches remain visible. Manual selection takes priority. **Use workspace Include and Exclude** clears the build-based scope.

Matched compiler arguments may include macro values. Build history stays in local workspace storage, limited to 16 MiB per folder and scope. The full terminal transcript is discarded. Keep sensitive values out of build arguments.

You can also select an existing **compile_commands.json** using **Dynsight: Select Build Configuration**. Databases are discovered in the indexed sources' parent directories; choose a file manually for a separate build directory. Recorded C compile commands establish membership even if some preprocessing options remain unsupported. The database is read without running its commands. An incremental or stale database can omit files: absent files remain **build membership unknown**, not excluded. Select a current database produced for the same workspace and configuration; paths from another machine or project copy are not guessed or remapped. File changes and response-file changes invalidate the metadata cache. The supported format follows the [Clang compilation database specification](https://clang.llvm.org/docs/JSONCompilationDatabase.html).

If static analysis stops at a dynamic shell expression or Make recipe, compare **extracted** commands with **usable** commands in **Build**. Usable commands match indexed sources and have explicit settings Dynsight can apply. Enable **Skip inactive branches** to apply them. A valid GCC `-fmacro-prefix-map=old=new` no longer blocks explicit options. Compiler defaults and final link coverage may remain uncertain.

To use previously captured GNU Make output, save it as a UTF-8 `.log` or `.txt` in the compiler working directory. Select it explicitly through **Build → Choose compiler settings… → Choose build entry file…**. This replaces the current compiler selection. Dynsight reads single-line GCC or Diab commands with `-c` and one C source without executing them. Use a current compilation database for recursive builds, mixed working directories, shell expansions or response files.

In **Diagnostics**, **Source parsing** covers source input and **Build preprocessing** covers headers and conditional macros for the selected compile commands. **Failed** counts source failures. Check **Worker heap limit** for heap pressure and **Local analysis** for macro and callback limits. Returning focus to VS Code leaves a failed update idle. Use **Update now**, change the source or rebuild to retry.

Dynsight reuses a header guard only along paths that already passed it. Each compile command has a budget for repeatedly exploring the same header under uncertain conditions. **Conditional include alternative limit** means some possible relationships may be missing. Direct includes and other commands can still run. Indirect call results for the affected command are marked incomplete.

Run **Dynsight: Select Build Configuration**, or use **Build → Choose compiler settings…** in Relation, to choose an existing Makefile or shell/batch build entry. Discovery starts from the C/H files selected by Include/Exclude and checks their parent directories up to the workspace root. It finds multiple module `.mk` files and follows actual include and script calls. A nearby `.mk` alone is not treated as proof that its options apply. Use **Choose build entry file…** when a nested entry was not discovered.

When you select a `.sh`, `.bat` or `.cmd` file, enter only the arguments in **Build script arguments**. For `./build_ebsc.sh --debug`, enter **`--debug`**. Leave it blank for the default invocation. Esc keeps your previous choice. Open **Build → Edit script arguments…** or **Dynsight: Edit Build Script Arguments** to change the saved arguments. Keep secrets out of this field. The workspace stores the selection.

The preview shows the selected command, compiler commands, working directories and unresolved inputs. Selecting a script never runs it. For complex shell logic, run the displayed command from the workspace root in the integrated terminal. In **Manage Build Index → Automatic**, Dynsight can narrow the scope using a successful build with the same working directory, script path and ordered arguments when a MAP or link command and dependencies agree. It applies observed compiler options when available.

For example, to select `./build_ebsc.sh --debug`, enter only `--debug` in the arguments field. Dynsight can reuse the same configuration for `--clean --debug` and `--debug` after observing both builds and matching the output target, source per object, working directory, compiler and ordered options. Other arguments such as `--release` remain distinct. Check which arguments your script supports.

**Build → Show observed inputs** lists the selected command, working directory, verification status and blocked paths. For a confirmed dependency, choose **Build → Manage Build Index… → Allow local header** and confirm the exact path with **Allow locally**. Exclusions and AI permissions still apply. **Remove local header** revokes the exception. If the last successful selection is retained, the next observed build checks the additional header.

**Navigation only** means the file list is available for browsing without applying compiler conditions. This can happen with a selected MAP alone, a blocked header or an unconfirmed command. A failed rebuild keeps the last available file list where possible. **Using workspace files** means that Include/Exclude determines the source scope. Open **Build → Show observed inputs** to check the build record and up to eight example paths blocked by those settings.

**No compiler settings selected · N entries found** means compiler settings are available to select. The MAP selection is independent. Nested Makefiles use their own directory. Bounded computed variable names, outer `eval(call …)` module includes, `MAKEFILE_LIST` and simple final-component wildcard source lists are read statically. Nested eval inside call/foreach scopes and unsupported wildcard forms remain unresolved. Creating/removing a wildcard source invalidates cached build metadata.

In WSL the pinned Linux engine limits the analysis worker’s JavaScript heap to 1,872 MiB. The analysis guard normally activates at 1,404 MiB. During callback computation, new source parsing is suspended and the guard allows 1,536 MiB, leaving 336 MiB free. External buffers and total process memory are separate measurements.

On large projects, **Callback target limit** means that copying wide sets of possible targets across variables exhausted the graph's shared storage for extra candidates. Each value still has room for 64 candidates. Direct function arguments remain available. Inferred calls may omit targets and are marked as uncertain.

**Analysis notices** distinguish header traversal limits, definition candidates per macro name and expanded token counts. Repeated headers with a proven guard can reuse the earlier visit. Conditional guard removal and repeated section mapping headers retain their individual conditions and order.

Version 41 stores FreeRTOS queue callback candidates and file counts by limit. A v39 or v40 cache is rebuilt automatically once. If an older cache requests it, run **Dynsight: Rebuild Index** once. On restart the active file is checked first. Fixed limits remain marked when a verified result is reused. **Re-run local** retries the analysis. When macro alternatives or helper writes reach a limit, dependent callback results retain their known candidates and indicate uncertainty.

**No usable C commands** means the chosen build provides no usable C command in the current scope. Dynsight suggests a compilation database discovered in the same workspace folder and waits for you to select it. Other JSON files do not enter the C/H index. When the only unknown options are GCC `nano.specs` or `nosys.specs`, Dynsight uses the explicit defines and include paths and marks the command as partial because driver defaults are unknown.

Local specs files can override explicit options. Dynsight skips a command if a matching specs file exists in the command's working directory or if it cannot check for one. It also skips commands that combine `nano.specs` with `-isystem` because the header search order is uncertain.

Supported static GCC Define/Include options affect preprocessing, macro expansion and callback candidates. Build settings leave the Include/Exclude scope unchanged. Dynsight reports required headers outside that scope. Files whose build membership is unknown remain available through basic navigation. Header functions and static storage are distinguished by the source file that includes them. Select that source context when prompted. Opening a contextual definition from Relation preserves its context.

Build-file changes refresh the affected configuration. Ordinary C edits reuse cached build metadata. **Dynsight: Refresh Build Configuration** forces a fresh configuration check. **Use automatic build configuration** in the selection list clears the chosen build. With **Skip Inactive** disabled, all preprocessing branches remain visible and build conditions do not prune them.

Windows batch extraction handles case-insensitive environment names, `PATH` assignments, `call`, and direct `.bat`/`.cmd` transfers. Literal `del` and `echo >`/`>>` operations on `.cfg`/`.mk` metadata are modeled in memory without writing project files. Pure Make list/path/string functions, lazy `define` blocks, target-specific variables and inherited compilation flags are supported within extraction limits. Recognized literal read-only shell transforms are evaluated without starting a shell; arbitrary expressions and generators remain unresolved.

GCC and Diab `dcc` share ordered explicit `-D`, `-U` and `-I` extraction. Other Diab target/options, response-file semantics, compiler predefined macros/default include paths and final link membership remain unverified. Unknown options preserve partial results rather than pruning branches with unverified settings. An unsupported post-build script does not erase compiler invocations already found. Unknown pre-build generators can affect later metadata and remain conservative; generated headers that cannot be evaluated are reported separately.

The preview distinguishes **compile membership** from **Source coverage** of the final build/link set. Coverage remains partial even when an individual compile command is verified. `build membership unknown` means no reliable compile context was established for the active file; check the preview's file/line/expression and unit reasons. Use **Use automatic build configuration** to clear a selected build. Cross-translation-unit links retain explicit uncertainty. Changing a build configuration invalidates AI context and requires review of saved manual targets. Existing macro/callback work, alternative, memory and mutation limits remain in force.

## WSL and updates

In a WSL-connected VS Code window, install the VSIX into the WSL environment. Check that Dynsight — C Code Explorer appears under the WSL extension list. Configure workspace scope from that same window and match Linux path casing.

Use **Dynsight: Check for Updates** to check for a newer release. Updates require internet access and your approval; analysis and this guide work offline. After installing an update, run **Developer: Reload Window** and verify the version shown next to **Context**.

Automatic checks are enabled by default and run when the production extension activates, then when due. Successful checks are limited to once per 24 hours; an hourly timer checks whether one is due. New releases do not trigger an immediate notification. From v0.1.22, failed network/metadata checks retry on the next hourly tick while the extension remains active. Manual checks bypass the daily interval and report failures. Automatic checks stay quiet on network errors and are disabled in development/test mode. Use the user setting **Dynsight → Automatic Updates** to enable or disable them.
