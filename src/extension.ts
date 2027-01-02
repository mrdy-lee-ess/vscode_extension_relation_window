import * as vscode from 'vscode';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { resolveEngineRuntime } from './engine-runtime';
import { WorkspaceIndex } from './workspace';
import { RelationView } from './view';
import { registerUpdates } from './update-service';
import { registerIssueReporting } from './issue-report-service';
import { migrateSettings, prepareUpgrade } from './branding-migration';
import { registerCopilotCallbacks } from './copilot-service';
import { registerScopeFolders } from './scope-folders';
import { registerInvestigation } from './investigation-service';
import { registerBuildIndex } from './build-index-service';
import { registerBuildInputs } from './build-input-service';
import { registerBuildConfigurations } from './build-service';
import { registerLinkMaps } from './link-map';
import { registerMarkdownPreview } from './markdown-preview';

let activeWorkspace: WorkspaceIndex | undefined;

export async function activate(context: vscode.ExtensionContext) {
  if (!await prepareUpgrade()) return;
  try { await migrateSettings(context.extension.packageJSON.contributes.configuration.properties); }
  catch (error) {
    await vscode.window.showErrorMessage(`Dynsight: Could not migrate settings: ${String(error)}. Check settings-file access, then reload.`);
    throw error;
  }
  registerUpdates(context);
  registerScopeFolders(context);
  const workspace = activeWorkspace = new WorkspaceIndex(context.extensionPath, context.storageUri?.fsPath, false, async signal => {
    const dist = path.join(context.extensionPath, 'dist');
    if (context.extensionMode !== vscode.ExtensionMode.Production) {
      // Created by the local build; never included in a distributed VSIX.
      return JSON.parse(await readFile(path.join(dist, 'development-node.json'), 'utf8')).execPath;
    }
    const manifest = JSON.parse(await readFile(path.join(dist, 'engine-manifest.json'), 'utf8'));
    const offlineDirectory = vscode.workspace.getConfiguration('dynsight').get<string>('engine.offlineDirectory')?.trim();
    return resolveEngineRuntime(context.globalStorageUri.fsPath, context.extension.packageJSON.version, manifest, { signal, offlineDirectory });
  });
  const buildIndex = registerBuildIndex(context,workspace);
  const buildInputs = registerBuildInputs(context, workspace, buildIndex);
  registerBuildConfigurations(context, workspace, buildIndex.selectProfile);
  const copilot = registerCopilotCallbacks(context, workspace);
  const view = new RelationView(workspace, context.extensionUri, copilot.actions, context.workspaceState, registerLinkMaps(context, workspace,buildInputs.refreshSelectedMap));
  const investigation = registerInvestigation(context,workspace,view,copilot.questionProvider);
  registerIssueReporting(context, workspace, view);
  const reveal = () => vscode.commands.executeCommand('dynsight.explorer.focus');
  const progress = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left);
  let progressTimer: ReturnType<typeof setTimeout> | undefined;
  let displayedProgress: string | undefined;
  const showProgress = () => {
    progressTimer ??= setTimeout(() => {
      progressTimer = undefined;
      const current = workspace.indexProgress;
      if (current === displayedProgress) return;
      displayedProgress = current;
      if (current) { progress.text = '$(sync~spin) Dynsight · ' + current; progress.show(); }
      else progress.hide();
    }, 200);
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const openGuide = registerMarkdownPreview(context);
  context.subscriptions.push(workspace, view, progress, workspace.changed.event(showProgress), workspace.diagnosticsChanged.event(showProgress),
    vscode.window.registerWebviewViewProvider('dynsight.explorer', { resolveWebviewView: webview => view.resolveWebviewView(webview) },
      { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.window.registerWebviewViewProvider('dynsight.context', { resolveWebviewView: webview => view.resolveWebviewView(webview, true) }),
    vscode.commands.registerCommand('dynsight.open', async () => {
      await reveal();
      await workspace.ready;
      await view.track(vscode.window.activeTextEditor);
    }),
    vscode.commands.registerCommand('dynsight.reindex', () => workspace.reindex()),
    vscode.commands.registerCommand('dynsight.stopLocalAnalysis', () => workspace.stopAnalysis()),
    vscode.commands.registerCommand('dynsight.resumeLocalAnalysis', () => workspace.resumeAnalysis()),
    vscode.commands.registerCommand('dynsight.openSettings', () => vscode.commands.executeCommand(
      vscode.workspace.workspaceFolders?.length ? 'workbench.action.openWorkspaceSettings' : 'workbench.action.openSettings',
      { query: '@ext:dylee.dynsight', jsonEditor: false })),
    vscode.commands.registerCommand('dynsight.help', () => openGuide(vscode.env.language)),
    vscode.commands.registerCommand('dynsight.helpKorean', () => openGuide('ko')),
    vscode.commands.registerCommand('dynsight.helpEnglish', () => openGuide('en')),
    vscode.window.onDidChangeTextEditorSelection(event => {
      clearTimeout(timer);
      if (workspace.foreground) timer = setTimeout(() => { void view.track(event.textEditor); }, 80);
    }),
    vscode.window.onDidChangeActiveTextEditor(editor => { clearTimeout(timer); void view.track(editor); }),
    vscode.window.onDidChangeWindowState(state => view.setWindowFocused(state.focused)),
    { dispose: () => { clearTimeout(timer); clearTimeout(progressTimer); } });
  void workspace.ready.then(() => view.track(vscode.window.activeTextEditor));
  // Preserve existing custom keybindings without exposing old command labels.
  for (const { command } of context.extension.packageJSON.contributes.commands as { command: string }[])
    context.subscriptions.push(vscode.commands.registerCommand(command.replace(/^dynsight\./, 'cRelation.'),
      (...args: unknown[]) => vscode.commands.executeCommand(command, ...args)));
  if (context.extensionMode === vscode.ExtensionMode.Test)
    context.subscriptions.push(vscode.commands.registerCommand('dynsight.test.getInternals', () => ({ workspace, view, buildInputs, buildIndex, investigation })));
  return workspace.readApi();
}

export function deactivate() {
  const workspace = activeWorkspace;
  activeWorkspace = undefined;
  return workspace?.dispose();
}
