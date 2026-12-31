import * as vscode from 'vscode';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat } from 'node:fs/promises';
import { Worker } from 'node:worker_threads';
import { configured } from './analysis-policy';
import { auditScope } from './build-input-audit';
import { splitBuildWords } from './build-context';
import type { BuildRequest, BuildObservation } from './build-input-history';
import type { registerBuildIndex } from './build-index-service';
import type { WorkspaceIndex } from './workspace';

type Observation = BuildObservation & {
  since: number; until: number; status: string;
};
type Session = {
  folder: vscode.WorkspaceFolder; since: number; running: Set<object>; task: boolean;
  command?:string; failed: boolean; timer?: NodeJS.Timeout; worker?: Worker;
};

const hash = (value:unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
function commandId(cwd:string|undefined, command:string|string[]|undefined) {
  const args = typeof command==='string' ? splitBuildWords(command,process.platform==='win32' ? 'windows':'posix') : command;
  return args?.length ? hash([cwd,args]) : undefined;
}

export function registerBuildInputs(context: vscode.ExtensionContext, workspace: WorkspaceIndex, scope?: ReturnType<typeof registerBuildIndex>) {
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
    const options: BuildRequest = { root:s.folder.uri.fsPath, since, until,command:s.command,
      event:status==='Restore' ? 'restore' : status==='File activity only' ? 'files' : 'success',
      include:configured<string[]>(config,'include'), exclude:configured<string[]>(config,'exclude') };
    if (context.storageUri?.scheme==='file') {
      const id = hash([key,options.include,options.exclude]);
      options.cache = path.join(context.storageUri.fsPath,'build-inputs',id+'.json');
    }
    if (options.event==='restore' && (!options.cache || !existsSync(options.cache))) return;
    const mark = (note: string) => {
      const previous = results.get(key);
      if (previous) { previous.decision='retained'; previous.status = note + ' · Previous observation retained'; }
      else results.set(key,{ since, until, status:note, decision:'candidate', reason:note, files:[], external:0, unresolved:0, remapped:0, blocked:0 });
    };
    void s.worker?.terminate();
    const worker = s.worker = new Worker(path.join(context.extensionPath,'dist','analysis-worker.cjs'), {
      workerData: {buildInputs:options}, resourceLimits:{maxOldGenerationSizeMb:192}
    });
    let update: Promise<void>|undefined;
    worker.on('message', (data: BuildObservation) => {
      if (s.worker !== worker) return;
      update=scope?.update(s.folder,data);
      const current=results.get(key);
      if (current && current.until>=until && current.status.startsWith('Command failed')) {
        // A fast subsequent failure may finish before the preceding successful scan.
        if (data.files.length) results.set(key,{...data,since,until:current.until,status:current.status,
          decision:'retained',reason:'Last successful observation before failure'});
        return;
      }
      if (!data.files.length && !data.blocked && !data.unresolved) {
        if (options.event!=='files') mark(data.reason || 'No new C dependencies');
        return;
      }
      if (options.event==='files' && data.decision==='retained') {
        if (!results.has(key)) results.set(key,{ ...data, since, until, status });
        else mark('File activity only · exit status unknown');
      } else results.set(key,{ ...data, since, until, status });
    });
    worker.on('error', () => { if (s.worker === worker) mark('Dependency scan incomplete'); });
    return new Promise<void>(resolve=>worker.on('exit', () => {
      if (s.worker === worker) s.worker = undefined;
      resolve(update);
    }));
  }

  function start(key: object, folder: vscode.WorkspaceFolder | undefined, task = false, command?:string) {
    const s = session(folder);
    // A Task can emit a second shell start and close without a matching shell end.
    if (!s || (!task && s.task && s.running.size)) return;
    clearTimeout(s.timer);
    if (!s.running.size) {
      s.since = Date.now();
      s.failed = s.task = false;
      s.command=command;
    } else s.failed=true;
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
        const status='Command failed, overlapped or interrupted';
        if (previous) {
          previous.status = status+' · Previous observation retained';
          previous.decision='retained';
          previous.reason='No successful update';
          previous.until=until;
        } else results.set(s.folder.uri.toString(),{since:s.since,until,status,decision:'candidate',reason:status,
          files:[],external:0,remapped:0,blocked:0,unresolved:0});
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
    scope?.reset();
  }

  async function report() {
    const lines = ['Dynsight · Observed C build inputs',
      'Last successful observation per target. Inferred and partial results require confirmation.',
      'Open Manage Build Index to select the scope. No proof of runtime execution or final linkage.',''];
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      const r = results.get(folder.uri.toString());
      lines.push(folder.name);
      if (scope) {
        lines.push('  '+scope.describe(folder));
        for (const name of scope.choices(folder).additions ?? []) lines.push('  Local selection · '+name);
      }
      if (!r) { lines.push('  No observed C dependencies yet.',''); continue; }
      const sourceCount = r.files.filter(f => f.endsWith('.c')).length;
      lines.push('  ' + r.status + ' · ' + new Date(r.until).toISOString(),
        '  ' + (r.target ?? 'Target unconfirmed') + ' · ' + r.decision + ' · ' + (r.basis ?? 'unverified'),
        '  ' + r.reason + (r.saved ? ' · Last success ' + new Date(r.saved).toISOString() : ''),
        '  C ' + sourceCount + ' · Headers ' + (r.files.length-sourceCount) + ' · Remapped units ' + r.remapped,
        '  External paths ' + r.external + ' · Unresolved ' + r.unresolved + ' · Blocked by settings ' + r.blocked);
      if (r.changedSince?.length) {
        lines.push('  Changed on disk since last observation ('+r.changedSince.length+'). Rebuild not confirmed.');
        for (const name of r.changedSince) lines.push('    '+name);
      }
      if (workspace.basicReady) {
        const current = workspace.buildSourceUris.filter(uri => vscode.workspace.getWorkspaceFolder(vscode.Uri.parse(uri)) === folder)
          .map(uri => path.relative(folder.uri.fsPath,vscode.Uri.parse(uri).fsPath).split(path.sep).join('/'));
        const audit = auditScope(r.files,[],current,[],false);
        lines.push('  Observed but outside the current index ' + audit.missing.length);
      }
      for (const file of r.files) lines.push(file);
      if (r.libraryFiles?.length) lines.push('  Extra paths from verified local archive members · '+r.libraryFiles.length,...r.libraryFiles);
      lines.push('');
    }
    const doc = await vscode.workspace.openTextDocument({language:'plaintext', content:lines.join('\n')});
    await vscode.window.showTextDocument(doc,{preview:true});
  }

  function restore(folder:vscode.WorkspaceFolder) {
    const s = session(folder);
    if (s) return inspect(s,Date.now(),'Restore');
  }
  const watchers = new Map<string,vscode.FileSystemWatcher>();
  function watch(folder: vscode.WorkspaceFolder) {
    if (folder.uri.scheme !== 'file') return;
    const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(folder,'**/*.{d,ninja_deps,elf,axf}'));
    watchers.set(folder.uri.toString(),watcher);
    watcher.onDidChange(changed);
    watcher.onDidCreate(changed);
    return restore(folder);
  }
  const initial = vscode.workspace.workspaceFolders?.map(watch) ?? [];
  if (scope) workspace.inputStartup = Promise.all(initial).then(()=>scope.apply());
  context.subscriptions.push(
    vscode.tasks.onDidStartTask(e => {
      const scope = e.execution.task.scope;
      const folder = typeof scope==='object' ? scope : vscode.workspace.workspaceFolders?.length===1 ? vscode.workspace.workspaceFolders[0] : undefined;
      const exec = e.execution.task.execution;
      const args = exec && 'process' in exec ? [exec.process,...exec.args] :
        exec && 'commandLine' in exec ? exec.commandLine : undefined;
      const cwd = exec && 'options' in exec ? exec.options?.cwd : undefined;
      start(e.execution,folder,true,commandId(cwd ?? folder?.uri.fsPath,args));
    }),
    vscode.tasks.onDidEndTaskProcess(e => finish(e.execution,e.exitCode)),
    vscode.tasks.onDidEndTask(e => finish(e.execution,undefined)),
    vscode.window.onDidStartTerminalShellExecution(e => {
      // A hint to schedule a scan only. Never retain the command line or infer membership from it.
      if (!/(?:^|[\s/\\'"])(?:g?make|cmake|ninja|build(?:[-_.][\w.-]+)?)(?:\.exe)?(?=$|[\s'"])/i.test(e.execution.commandLine.value)) return;
      const cwd = e.execution.cwd ?? e.shellIntegration.cwd;
      shells.set(e.terminal,e.execution);
      start(e.execution,cwd && vscode.workspace.getWorkspaceFolder(cwd),false,commandId(cwd?.fsPath,e.execution.commandLine.value));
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
      vscode.workspace.workspaceFolders?.filter(f=>!e.added.includes(f)).forEach(restore);
    }),
    vscode.workspace.onDidChangeConfiguration(e => {
      if (['include','exclude'].some(k => e.affectsConfiguration('dynsight.'+k))) {
        reset();
        vscode.workspace.workspaceFolders?.forEach(restore);
      }
    }),
    vscode.commands.registerCommand('dynsight.showBuildInputs',report), {dispose() { reset(); watchers.forEach(w => w.dispose()); }});
  return results;
}
