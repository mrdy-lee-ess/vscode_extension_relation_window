import * as vscode from 'vscode';
import type { WorkspaceIndex } from './workspace';
import { scopePattern } from './analysis-policy';
import { BuildMetadataCache } from './build-discovery';
import { BuildEntry, BuildFileSystem, BuildProfile, BuildIssue, buildEntryDialect, canUseCompileOptions, countUsableCompileCommands, fingerprintBuildInput, resolveBuildUri, splitBuildWords } from './build-context';

// Show the first actionable blocker, without sending the command line to the webview.
function buildReason(profile: BuildProfile, usable: number) {
  for (const unit of profile.units) {
    if (canUseCompileOptions(unit)) continue;
    const issue = unit.issues.find(item => item.code !== 'gcc-driver-specs');
    if (!issue) continue;
    const flag = /(?:^|\s)(--?[\w-]+)/.exec(issue.message)?.[1];
    if (issue.code === 'unsupported-option' && flag) return 'Unsupported compiler option ' + flag;
    return 'Cannot apply compiler options (' + issue.code + ')';
  }
  if (usable < profile.units.length) return 'Some commands do not match sources in the current analysis scope.';
  if (usable) return;
  const issue = profile.issues.find(item => item.code === 'unsupported-recipe') ??
    profile.issues.find(item => item.code === 'unsupported-expression') ?? profile.issues[0];
  if (!issue) return;
  const where = issue.evidence ? ' · ' + decodeURIComponent(issue.evidence.uri.split('/').pop()!) + ':' + (issue.evidence.line + 1) : '';
  if (issue.code === 'unsupported-recipe') return 'Cannot evaluate a Make recipe statically' + where;
  return issue.code.replaceAll('-', ' ') + where;
}

const storageKey = 'buildConfiguration-v1';
export function registerBuildConfigurations(context: vscode.ExtensionContext, workspace: WorkspaceIndex, selectProfile?:(root?:string)=>Promise<void>) {
  const missing = (error: unknown) => ['FileNotFound', 'ENOENT'].includes((error as { code?: string }).code ?? '');
  const fs: BuildFileSystem = {
    exists: async uri => {
      if (workspace.analysisRunnable === false && !await workspace.waitForAnalysis()) throw new Error('Build check cancelled');
      try { await vscode.workspace.fs.stat(vscode.Uri.parse(uri)); return true; }
      catch (error) { if (missing(error)) return false; throw error; }
    },
    readText: async uri => {
      if (workspace.analysisRunnable === false && !await workspace.waitForAnalysis()) return;
      try {
        const data = await vscode.workspace.fs.readFile(vscode.Uri.parse(uri));
        return data.byteLength > (/(?:\/compile_commands\.json|\.(?:log|txt))$/i.test(uri) ? 16*1024*1024 : 1_048_576) ? undefined : Buffer.from(data).toString('utf8');
      } catch (error) { if (missing(error)) return; throw error; }
    },
    list: async uri => {
      if (workspace.analysisRunnable === false && !await workspace.waitForAnalysis()) return [];
      try { return (await vscode.workspace.fs.readDirectory(vscode.Uri.parse(uri))).map(([name, type]) => ({ uri: resolveBuildUri(uri, name), kind: type & vscode.FileType.SymbolicLink ? 'link' as const : type & vscode.FileType.Directory ? 'directory' as const : 'file' as const })); }
      catch (error) { if (missing(error)) return []; throw error; }
    }
  };
  const cache = new BuildMetadataCache(fs);
  let selected = context.workspaceState.get<BuildEntry>(storageKey), entries: BuildEntry[] = [], current: BuildProfile | undefined;
  let discoveryIssues:BuildIssue[]=[];
  let disposed = false, initialized = false, revision = 0, inputKey = '', timer: ReturnType<typeof setTimeout> | undefined;
  workspace.buildPending = !!selected;
  if (selected) void selectProfile?.(selected.rootUri);
  const sources = () => workspace.buildSourceUris;
  const changed = () => workspace.changed.fire();
  let usable = 0;
  function suggestedDatabase() {
    if (!current || usable) return;
    const { entryUri, rootUri } = current.entry;
    return entries.find(entry => entry.dialect === 'compilation-database' && entry.rootUri === rootUri && entry.entryUri !== entryUri);
  }
  function commandSummary(profile: BuildProfile) {
    if (!usable) return 'No usable C commands';
    return profile.units.length === 1 ? '1 C command usable' : `${usable} of ${profile.units.length} C commands usable`;
  }
  async function refresh(force = false, initial = false) {
    if (!initial) await workspace.ready;
    if (workspace.analysisRunnable === false && !await workspace.waitForAnalysis()) return;
    if (disposed) return;
    if (force) { cache.clear(); inputKey = ''; }
    const files = sources(), folders = vscode.workspace.workspaceFolders ?? [];
    const scopes = folders.map(folder => {
      const config = vscode.workspace.getConfiguration('dynsight', folder.uri);
      return [folder.uri.toString(), config.get<string[]>('include', []).map(scopePattern), config.get<string[]>('exclude', []).map(scopePattern)];
    });
    const key = fingerprintBuildInput([files.sort(), scopes, selected,workspace.observedBuild?.fingerprint]);
    if (key === inputKey) return;
    inputKey = key; const epoch = ++revision;
    workspace.buildPending = !!selected;
    workspace.buildStatus = { label: selected ? 'Checking build configuration' : 'Finding build configurations', state: 'discovering', candidates: entries.length, resolved: 0, unresolved: 0 }; changed();
    try {
      const discovered: BuildEntry[] = [];
      const notices:BuildIssue[]=[];
      for (const folder of folders) {
        const rootUri = folder.uri.toString().replace(/\/$/, '');
        const result = await cache.discover({ rootUri, sourceUris: files.filter(uri => uri.startsWith(rootUri + '/')), explicitEntryUri: selected?.rootUri === rootUri ? selected.entryUri : undefined });
        discovered.push(...result.entries);
        notices.push(...result.issues);
      }
      if (disposed || epoch !== revision) return;
      entries = discovered;
      discoveryIssues=notices;
      if (selected) {
        const entry = entries.find(e => e.entryUri === selected!.entryUri && e.rootUri === selected!.rootUri);
        if (!entry) { await workspace.setBuildProfile(undefined); throw new Error('The selected build entry is outside the open workspace. Select a build configuration again.'); }
        const profile = await cache.profile({ ...entry, id: selected.id, args: selected.args }, files, process.env);
        if (disposed || epoch !== revision) return;
        // Scope is part of the meaning of a build projection, not of the Make files themselves.
        current = { ...profile, fingerprint: fingerprintBuildInput([profile.fingerprint, scopes]) };
        usable = countUsableCompileCommands(current, files);
        await workspace.setBuildProfile(current);
        if (disposed || epoch !== revision) return;
      }
      if (!selected) {
        current=workspace.observedBuild;
        usable=current ? countUsableCompileCommands(current,files) : 0;
      }
      const resolved = current?.units.filter(unit => unit.status === 'resolved').length ?? 0;
      const label = current
        ? `${(selected?'':'Automatic · ')+decodeURIComponent(current.entry.entryUri.split('/').pop()!)} · ${commandSummary(current)}${suggestedDatabase() ? ' · Try compile_commands.json' : ''}`
        : `No build selected · ${entries.length} found${discoveryIssues.length?' · Discovery incomplete':''}`;
      workspace.buildStatus = { label, usable: current ? usable : undefined, reason: current && buildReason(current, usable),
        state: discoveryIssues.length||current && (current.coverage !== 'complete' || current.units.length !== resolved) ? 'partial' : 'ready', candidates: entries.length, resolved, unresolved: (current?.units.length ?? 0) - resolved };
      changed();
    } catch (error) {
      if (disposed || epoch !== revision) return;
      current = selected ? undefined : workspace.observedBuild;
      if (selected) await workspace.setBuildProfile(undefined).catch(()=>{});
      workspace.buildStatus = { label: `Build configuration: ${String(error)}`, state: 'error', candidates: entries.length, resolved: 0, unresolved: 0 }; changed();
    }
  }
  function schedule(force = false) { if (!initialized) return; clearTimeout(timer); if (workspace.foreground !== false) timer = setTimeout(() => { void refresh(force); }, 150); }
  function report() {
    if (!current) {
      if(!discoveryIssues.length)return;
      return vscode.workspace.openTextDocument({language:'plaintext',content:discoveryIssues.map(issue=>issue.code+': '+issue.message).join('\n')}).then(document=>vscode.window.showTextDocument(document,{preview:true}));
    }
    const suggestion = suggestedDatabase();
    const lines = [`Build configuration: ${current.entry.entryUri}`, `Arguments: ${current.entry.args.join(' ')}`, `Source coverage: ${current.coverage}`,
      commandSummary(current), 'Usable commands match a workspace source and have explicit options that can be applied. Driver defaults may remain unknown.',
      ...(suggestion ? [`Try ${suggestion.entryUri} in Select Build Configuration if it matches this checkout.`] : []), '',
      ...current.units.flatMap(unit => [unit.sourceUri, `  ${unit.status} · ${unit.compiler} · compile membership: ${unit.membership}`, `  cwd: ${unit.cwdUri}`, `  ${unit.argv.join(' ')}`, ...unit.evidence.map(e => `  ${e.uri}:${e.line + 1}: ${e.expression}`), ...unit.issues.map(issue=>`  ${issue.code}: ${issue.message}`), '']),
      'Source coverage describes the final build/link set; partial coverage can still contain verified compile commands.',
      ...[...discoveryIssues,...current.issues].map(issue => `${issue.code}: ${issue.message}${issue.evidence?`\n  ${issue.evidence.uri}:${issue.evidence.line+1}: ${issue.evidence.expression}`:''}`)];
    return vscode.workspace.openTextDocument({ language: 'plaintext', content: lines.join('\n') }).then(document => vscode.window.showTextDocument(document, { preview: true }));
  }
  async function select() {
    await ready; await refresh();
    const suggestion = suggestedDatabase();
    const candidates = suggestion ? [suggestion, ...entries.filter(entry => entry !== suggestion)] : entries;
    const choices = candidates.map(entry => ({ label: decodeURIComponent(entry.entryUri.split('/').pop()!), description: entry.entryUri, entry,
      detail: entry === suggestion ? 'Suggested because the selected build has no usable C commands. Check that the database matches this checkout.' : undefined }));
    const choice = await vscode.window.showQuickPick([...choices, { label: 'Choose build entry file…', description: '', entry: undefined }, { label: 'Use automatic build configuration', description: 'Clear manual selection and use observed compiler options when available', entry: undefined }], { title: 'Select build configuration' });
    if (!choice || disposed) return;
    let entry = choice.entry;
    if (choice.label === 'Choose build entry file…') {
      const files = await vscode.window.showOpenDialog({ canSelectMany: false, canSelectFiles: true, canSelectFolders: false, title: 'Select a Makefile, script, compile_commands.json or Make output (.log, .txt)' });
      const file = files?.[0]; if (!file) return;
      const folder = vscode.workspace.getWorkspaceFolder(file); if (!folder) { await vscode.window.showErrorMessage('Choose a build entry inside an open workspace folder.'); return; }
      const rootUri = folder.uri.toString().replace(/\/$/, ''), uri = file.toString();
      const dialect = buildEntryDialect(uri);
      entry = { id: fingerprintBuildInput([rootUri, uri]), rootUri, entryUri: uri, cwdUri: dialect === 'make' || dialect === 'compilation-database' || dialect === 'make-output' ? uri.slice(0, uri.lastIndexOf('/')) : rootUri, dialect, args: [], evidence: [] };
    }
    if (entry) {
      const preview = await cache.profile(entry, sources(), process.env);
      if (preview.issues.some(issue => issue.code === 'missing-script-argument')) {
        const text = await vscode.window.showInputBox({ title: 'Build script arguments', prompt: 'Enter the arguments normally passed to this build script.' });
        if (text === undefined) return;
        const args = splitBuildWords(text, entry.dialect === 'cmd' ? 'windows' : 'posix');
        if (!args) { await vscode.window.showErrorMessage('The build arguments contain unclosed quotes.'); return; }
        entry = { ...entry, id: fingerprintBuildInput([entry.rootUri, entry.entryUri, args]), args };
      }
    }
    selected = entry; current = undefined; inputKey = ''; revision++;
    workspace.setBuildInitializer(selected ? () => refresh(false, true) : undefined);
    await context.workspaceState.update(storageKey, selected);
    await selectProfile?.(selected?.rootUri);
    if (!selected) { await workspace.setBuildProfile(workspace.observedBuild); }
    await refresh(); await report();
  }
  const watcher = vscode.workspace.createFileSystemWatcher('**/*');
  const onMetadata = (uri: vscode.Uri, structure = false) => { if (cache.invalidate(uri.toString(),structure)) { inputKey = ''; schedule(); } };
  const subscriptions = [watcher, watcher.onDidCreate(uri=>onMetadata(uri,true)), watcher.onDidChange(uri=>onMetadata(uri)), watcher.onDidDelete(uri=>onMetadata(uri,true)),
    workspace.changed.event(() => schedule()), vscode.workspace.onDidChangeWorkspaceFolders(() => schedule(true)),
    vscode.workspace.onDidChangeConfiguration(event => { if (['include', 'exclude'].some(key => event.affectsConfiguration('dynsight.' + key))) schedule(true); }),
    vscode.commands.registerCommand('dynsight.selectBuildConfiguration', async () => {
      if (workspace.foreground === false) await vscode.commands.executeCommand('dynsight.explorer.focus');
      await select();
    }),
    vscode.commands.registerCommand('dynsight.refreshBuildConfiguration', async () => {
      if (workspace.foreground === false) await vscode.commands.executeCommand('dynsight.explorer.focus');
      await refresh(true); await report();
    })];
  if (selected) workspace.setBuildInitializer(() => refresh(false, true));
  const ready = workspace.ready.then(async () => { initialized = true; await refresh(); });
  const service = { ready, refresh, dispose() { disposed = true; revision++; clearTimeout(timer); subscriptions.forEach(value => value.dispose()); cache.clear(); } };
  context.subscriptions.push(service);
  return service;
}
