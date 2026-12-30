import * as vscode from 'vscode';
import path from 'node:path';
import { lstat } from 'node:fs/promises';
import { Worker } from 'node:worker_threads';
import { configured } from './analysis-policy';
import { auditScope } from './build-input-audit';
import type { InputWindow, ObservedInputs } from './build-input-discovery';
import type { WorkspaceIndex } from './workspace';

type Observation = Omit<ObservedInputs,'units'> & {
  since: number; until: number; status: string;
};
type Session = {
  folder: vscode.WorkspaceFolder; since: number; running: Set<object>; task: boolean;
  failed: boolean; timer?: NodeJS.Timeout; worker?: Worker;
};

export function registerBuildInputs(context: vscode.ExtensionContext, workspace: WorkspaceIndex) {
  const sessions = new Map<string, Session>(), results = new Map<string, Observation>();
  const shells = new WeakMap<vscode.Terminal,vscode.TerminalShellExecution>();
  let activated = Date.now();
  function session(folder?: vscode.WorkspaceFolder) {
    if (!vscode.workspace.isTrusted || !folder || folder.uri.scheme !== 'file') return;
    const key = folder.uri.toString();
    if (!sessions.has(key)) sessions.set(key, {folder, since: activated, running: new Set(), task: false, failed: false});
    return sessions.get(key)!;
  }

  function inspect(s: Session, until: number, status: string) {
    const key = s.folder.uri.toString(), since = s.since;
    const config = vscode.workspace.getConfiguration('dynsight',s.folder.uri);
    const options: InputWindow = { root:s.folder.uri.fsPath, since, until,
      include:configured<string[]>(config,'include'), exclude:configured<string[]>(config,'exclude') };
    const mark = (note: string) => {
      const previous = results.get(key);
      if (previous) previous.status = note + ' · Previous observation retained';
      else results.set(key,{ since, until, status:note, files:[], external:0, unresolved:0, remapped:0, blocked:0 });
    };
    void s.worker?.terminate();
    const worker = s.worker = new Worker(path.join(context.extensionPath,'dist','analysis-worker.cjs'), {
      workerData: {buildInputs:options}, resourceLimits:{maxOldGenerationSizeMb:192}
    });
    worker.on('message', (data: Omit<ObservedInputs,'units'>) => {
      if (s.worker !== worker) return;
      if (!data.files.length && !data.blocked && !data.unresolved) {
        if (status !== 'File activity only') mark('No new C dependencies');
        return;
      }
      results.set(key,{ ...data, since, until, status });
    });
    worker.on('error', () => { if (s.worker === worker) mark('Dependency scan incomplete'); });
    worker.on('exit', () => { if (s.worker === worker) s.worker = undefined; });
  }

  function start(key: object, folder: vscode.WorkspaceFolder | undefined, task = false) {
    const s = session(folder);
    // A Task can emit a second shell start and close without a matching shell end.
    if (!s || (!task && s.task && s.running.size)) return;
    clearTimeout(s.timer);
    if (!s.running.size) {
      s.since = Date.now();
      s.failed = s.task = false;
    }
    s.running.add(key);
    s.task ||= task;
  }
  function finish(key: object, code: number | undefined) {
    for (const s of sessions.values()) {
      if (!s.running.delete(key)) continue;
      s.failed ||= code !== 0;
      if (s.running.size) continue;
      const until = Date.now();
      if (s.failed) {
        const previous = results.get(s.folder.uri.toString());
        if (previous) previous.status = 'Command failed or interrupted · Previous observation retained';
      } else inspect(s,until,s.task ? 'Task exited 0' : 'Shell exited 0');
      s.since = until + 1;
    }
  }
  async function changed(uri: vscode.Uri) {
    const s = session(vscode.workspace.getWorkspaceFolder(uri));
    if (!s) return;
    if (s.running.size) return;
    // VS Code can deliver a task's last file events after its exit.
    if (s.since > activated) {
      const stat = await lstat(uri.fsPath).catch(() => undefined);
      if (!stat?.isFile() || stat.mtimeMs < s.since || s.running.size || sessions.get(s.folder.uri.toString()) !== s) return;
    }
    clearTimeout(s.timer);
    s.timer = setTimeout(() => {
      const until = Date.now();
      inspect(s,until,'File activity only');
      s.since = until + 1;
    },1800);
  }
  function reset() {
    activated = Date.now();
    for (const s of sessions.values()) {
      clearTimeout(s.timer);
      if (s.worker) { void s.worker.terminate(); s.worker = undefined; }
    }
    sessions.clear();
    results.clear();
  }

  async function report() {
    const lines = ['Dynsight · Observed C build inputs',
      'Latest nonempty observation per folder. Incremental builds can show only a subset.',
      'No proof of final linkage, active target or runtime execution. The search index is unchanged.',''];
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      const r = results.get(folder.uri.toString());
      lines.push(folder.name);
      if (!r) { lines.push('  No observed C dependencies yet.',''); continue; }
      const sourceCount = r.files.filter(f => f.endsWith('.c')).length;
      lines.push('  ' + r.status + ' · ' + new Date(r.until).toISOString(),
        '  C ' + sourceCount + ' · Headers ' + (r.files.length-sourceCount) + ' · Remapped units ' + r.remapped,
        '  External paths ' + r.external + ' · Unresolved ' + r.unresolved + ' · Blocked by settings ' + r.blocked);
      if (workspace.basicReady) {
        const current = workspace.buildSourceUris.filter(uri => vscode.workspace.getWorkspaceFolder(vscode.Uri.parse(uri)) === folder)
          .map(uri => path.relative(folder.uri.fsPath,vscode.Uri.parse(uri).fsPath).split(path.sep).join('/'));
        const audit = auditScope(r.files,[],current,[],false);
        lines.push('  Observed but outside the current index ' + audit.missing.length);
      }
      for (const file of r.files) lines.push(file);
      lines.push('');
    }
    const doc = await vscode.workspace.openTextDocument({language:'plaintext', content:lines.join('\n')});
    await vscode.window.showTextDocument(doc,{preview:true});
  }

  const watchers = new Map<string,vscode.FileSystemWatcher>();
  function watch(folder: vscode.WorkspaceFolder) {
    if (folder.uri.scheme !== 'file') return;
    const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(folder,'**/*.{d,ninja_deps,elf,axf}'));
    watchers.set(folder.uri.toString(),watcher);
    watcher.onDidChange(changed);
    watcher.onDidCreate(changed);
  }
  vscode.workspace.workspaceFolders?.forEach(watch);
  context.subscriptions.push(
    vscode.tasks.onDidStartTask(e => {
      const scope = e.execution.task.scope;
      start(e.execution,typeof scope === 'object' ? scope : undefined,true);
    }),
    vscode.tasks.onDidEndTaskProcess(e => finish(e.execution,e.exitCode)),
    vscode.tasks.onDidEndTask(e => finish(e.execution,undefined)),
    vscode.window.onDidStartTerminalShellExecution(e => {
      // A hint to schedule a scan only. Never retain the command line or infer membership from it.
      if (!/(?:^|[\s/\\'"])(?:g?make|cmake|ninja|build(?:[-_.][\w.-]+)?)(?:\.exe)?(?=$|[\s'"])/i.test(e.execution.commandLine.value)) return;
      const cwd = e.execution.cwd ?? e.shellIntegration.cwd;
      shells.set(e.terminal,e.execution);
      start(e.execution,cwd && vscode.workspace.getWorkspaceFolder(cwd));
    }),
    vscode.window.onDidEndTerminalShellExecution(e => {
      if (shells.get(e.terminal) === e.execution) shells.delete(e.terminal);
      finish(e.execution,e.exitCode);
    }),
    vscode.window.onDidCloseTerminal(terminal => {
      const execution = shells.get(terminal);
      if (execution) finish(execution,undefined);
      shells.delete(terminal);
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(e => {
      reset();
      for (const f of e.removed) {
        watchers.get(f.uri.toString())?.dispose();
        watchers.delete(f.uri.toString());
      }
      e.added.forEach(watch);
    }),
    vscode.workspace.onDidChangeConfiguration(e => {
      if (['include','exclude'].some(k => e.affectsConfiguration('dynsight.'+k))) reset();
    }),
    vscode.commands.registerCommand('dynsight.showBuildInputs',report), {dispose() { reset(); watchers.forEach(w => w.dispose()); }});
  return results;
}
