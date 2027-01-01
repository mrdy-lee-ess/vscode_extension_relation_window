import * as vscode from 'vscode';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat } from 'node:fs/promises';
import { Worker } from 'node:worker_threads';
import { configured } from './analysis-policy';
import { mergeBuildCommands, prepareObserver, watchBuildProcesses } from './build-processes';
import { compilerLine, usesDefaultMake } from './observed-compiler';
import { auditScope } from './build-input-audit';
import { splitBuildWords } from './build-context';
import type { BuildRequest, BuildObservation } from './build-input-history';
import type { registerBuildIndex } from './build-index-service';
import type { WorkspaceIndex } from './workspace';

type Observation = BuildObservation & {
  since: number; until: number; status: string;
};
type Session = {
  folder: vscode.WorkspaceFolder; since: number; running: Set<object>; task: boolean; defaultMake?:boolean;
  buildCommand?:boolean; make?:boolean; ninja?:boolean; stopSampling?:ReturnType<typeof watchBuildProcesses>; output?:Promise<string[]>; command?:string; failed: boolean; timer?: NodeJS.Timeout; worker?: Worker;
};

async function readCommands(execution:vscode.TerminalShellExecution) {
  const commands:string[]=[];
  let pending='', size=0;
  try {
    for await (const chunk of execution.read()) {
      if ((size+=chunk.length)>16*1024*1024) return [];
      const lines=(pending+chunk).split(/[\r\n]/);
      pending=lines.pop()!;
      if (pending.length>65536) return [];
      for (const line of lines) {
        const command=compilerLine(line);
        if (command) commands.push(command);
        if(commands.length>10000)return [];
      }
    }
    const last=compilerLine(pending);
    if(last)commands.push(last);
    return commands;
  } catch { return []; }
}

const hash = (value:unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
function retained(previous:Observation,status:string,until=previous.until):Observation {
  const {rebuilt,optionsChanged,builtInputs,...last}=previous;
  return {...last,decision:'retained',status:status+' · Previous observation retained',until};
}
function commandId(cwd:string|undefined, command:string|string[]|undefined) {
  const args = typeof command==='string' ? splitBuildWords(command,process.platform==='win32' ? 'windows':'posix') : command;
  return args?.length ? hash([cwd,args]) : undefined;
}

export function registerBuildInputs(context: vscode.ExtensionContext, workspace: WorkspaceIndex, scope?: ReturnType<typeof registerBuildIndex>) {
  const sessions = new Map<string, Session>(), results = new Map<string, Observation>();
  const warning=vscode.window.createStatusBarItem('dynsight.commandCoverage',vscode.StatusBarAlignment.Left);
  warning.name='Dynsight · Compiler commands';
  warning.command='dynsight.showBuildInputs';
  context.subscriptions.push(warning);
  function publish(key:string,result:Observation) {
    const prior=results.get(key);
    if (result.decision==='retained' && !result.commandAudit && result.target===prior?.target && result.saved===prior?.saved) {
      result.commandAudit=prior?.commandAudit;
    }
    results.set(key,result);
    const gaps=[...results.values()].filter(r=>r.commandAudit?.missing.length || r.commandAudit?.estimated);
    if (!gaps.length) { warning.hide(); return; }
    const first=gaps[0].commandAudit!;
    warning.text='$(warning) Dynsight · '+(gaps.length===1 ? first.matched+'/'+first.expected+' commands'+
      (first.estimated?' · '+first.estimated+' estimated':'') :
      gaps.length+' builds with unconfirmed commands');
    warning.tooltip=gaps.map(r=>(r.decision==='retained'?'Previous observation · ':'')+
      r.target+' · unmatched C objects: '+r.commandAudit!.missing.length+
      (r.commandAudit!.estimated?' · estimated options: '+r.commandAudit!.estimated:'')).join('\n')+
      '\nOpen the build input report to check affected files and #if conditions.';
    warning.show();
  }
  const shells = new WeakMap<vscode.Terminal,vscode.TerminalShellExecution>();
  let activated = Date.now();
  function session(folder?: vscode.WorkspaceFolder) {
    if (!vscode.workspace.isTrusted || !folder || folder.uri.scheme !== 'file') return;
    const key = folder.uri.toString();
    if (!sessions.has(key)) sessions.set(key, {folder, since: activated, running: new Set(), task: false, failed: false});
    return sessions.get(key)!;
  }

  function automatic(s:Session) {
    return vscode.workspace.isTrusted && vscode.workspace.workspaceFolders?.length===1 &&
      !scope?.choices(s.folder).workspace &&
      vscode.workspace.getConfiguration('dynsight').get?.<boolean>('automaticPreprocessing',true)!==false;
  }

  function inspect(s: Session, until: number, status: string, commands?:string[], started=s.since, ninjaCommands?:string[]) {
    const key = s.folder.uri.toString(), since = started, before = results.get(key);
    const config = vscode.workspace.getConfiguration('dynsight',s.folder.uri);
    const options: BuildRequest = { root:s.folder.uri.fsPath, since, until,command:s.command,commands,ninjaCommands,defaultMake:s.defaultMake,
      event:status==='Restore' ? 'restore' : status==='File activity only' ? 'files' : 'success',
      include:configured<string[]>(config,'include'), exclude:configured<string[]>(config,'exclude') };
    if (automatic(s) && process.platform!=='win32' && (options.event==='restore' || (options.event==='success' && s.buildCommand))) {
      options.preprocessorPath=process.env.PATH;
    }
    if (context.storageUri?.scheme==='file') {
      const id = hash([key,options.include,options.exclude]);
      options.cache = path.join(context.storageUri.fsPath,'build-inputs',id+'.json');
    }
    if (options.event==='restore' && (!options.cache || !existsSync(options.cache))) return;
    const mark = (note: string) => {
      const previous = results.get(key);
      if (previous) publish(key,retained(previous,note));
      else publish(key,{ since, until, status:note, decision:'candidate', reason:note, files:[], external:0, unresolved:0, remapped:0, blocked:0 });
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
      if (current && current!==before && current.until>=until && current.status.startsWith('Command failed')) {
        // A fast subsequent failure may finish before the preceding successful scan.
        if (data.files.length) publish(key,retained({...data,since,until,
          status,reason:'Last successful observation before failure'},'Command failed',current.until));
        return;
      }
      if (!data.files.length && !data.blocked && !data.unresolved) {
        if (options.event!=='files') mark(data.reason || 'No new C dependencies');
        return;
      }
      if (options.event==='files' && data.decision==='retained') {
        if (!results.has(key)) publish(key,{ ...data, since, until, status });
        else mark('File activity only · exit status unknown');
      } else publish(key,{ ...data, since, until, status });
    });
    worker.on('error', () => { if (s.worker === worker) mark('Dependency scan incomplete'); });
    return new Promise<void>(resolve=>worker.on('exit', () => {
      if (s.worker === worker) s.worker = undefined;
      resolve(update);
    }));
  }

  const buildTool=/(?:^|[\s/\\'"])(?:(?:g|gnu)?make|cmake|ninja|build(?:[-_.][\w.-]+)?)(?:\.exe)?(?=$|[\s'"])/i;
  const directMake=/^(?:\S*\/)?(?:g|gnu)?make(?:\s|$)/;
  const directNinja=/^(?:\S*\/)?(?:ninja(?:\s|$)|cmake\s+--build\s)/;
  let waiting:ReturnType<typeof prepareObserver>;
  function sample(s:Session | undefined,pid:PromiseLike<number|undefined>) {
    if ((s?.make || s?.ninja) && !s.failed && !s.stopSampling && process.platform==='darwin' && pid && automatic(s)) {
      s.stopSampling=watchBuildProcesses(context.extensionPath,pid,waiting);
      waiting=undefined;
    }
  }

  function start(key: object, folder: vscode.WorkspaceFolder | undefined, task = false, command?:string, text='') {
    const s = session(folder);
    // A Task can emit a second shell start and close without a matching shell end.
    if (!s) return;
    if (!task && s.task && s.running.size) {
      s.buildCommand ||= buildTool.test(text);
      s.defaultMake=usesDefaultMake(text);
      s.make ||= directMake.test(text);
      s.ninja ||= directNinja.test(text);
      return;
    }
    clearTimeout(s.timer);
    if (!s.running.size) {
      s.since = Date.now();
      s.failed = s.task = false;
      s.command=command;
      s.buildCommand=buildTool.test(text);
      s.defaultMake=usesDefaultMake(text);
      s.make=directMake.test(text);
      s.ninja=directNinja.test(text);
      s.output=undefined;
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
      const sampled=s.stopSampling?.();
      s.stopSampling=undefined;
      if (s.failed) {
        const previous = results.get(s.folder.uri.toString());
        const status='Command failed, overlapped or interrupted';
        if (previous) {
          publish(s.folder.uri.toString(),{...retained(previous,status,until),reason:'No successful update'});
        } else publish(s.folder.uri.toString(),{since:s.since,until,status,decision:'candidate',reason:status,
          files:[],external:0,remapped:0,blocked:0,unresolved:0});
      } else {
        const started=s.since;
        const status=s.task ? 'Task exited 0' : 'Shell exited 0', output=s.output;
        if(!output && !sampled) inspect(s,until,status,[]);
        else {
          const printed=output ? Promise.race([output,new Promise<undefined>(done=>setTimeout(done,500))]) : undefined;
          // Bind this drain to one build, including process Tasks without a shell stream.
          const ninja=s.ninja && !s.make;
          let backup:string[]|undefined;
          const pending=s.output=Promise.all([printed,sampled]).then(([commands,observed])=>{
            if (!ninja) return mergeBuildCommands(commands??[],observed??[]);
            backup=observed;
            return commands??[];
          });
          void pending.then(commands=>{
            if(s.output!==pending || sessions.get(s.folder.uri.toString())!==s || s.running.size) return;
            s.output=undefined;
            inspect(s,until,status,commands,started,backup);
          });
        }
      }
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
    waiting?.stdin.end();
    waiting=undefined;
    activated = Date.now();
    for (const s of sessions.values()) {
      clearTimeout(s.timer);
      s.stopSampling?.();
      if (s.worker) { void s.worker.terminate(); s.worker = undefined; }
    }
    sessions.clear();
    results.clear();
    warning.hide();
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
      const inputs = [...r.files,...r.libraryFiles ?? []];
      const sourceCount = inputs.filter(f => f.endsWith('.c')).length;
      lines.push('  ' + r.status + ' · ' + new Date(r.until).toISOString(),
        '  ' + (r.target ?? 'Target unconfirmed') + ' · ' + r.decision + ' · ' + (r.basis ?? 'unverified'),
        '  ' + r.reason + (r.saved ? ' · Last success ' + new Date(r.saved).toISOString() : ''),
        '  C ' + sourceCount + ' · Headers ' + (inputs.length-sourceCount) + ' · Remapped units ' + r.remapped,
        '  External paths ' + r.external + ' · Unresolved ' + r.unresolved + ' · Blocked by settings ' + r.blocked);
      const audit=r.commandAudit;
      if (!audit || r.decision==='retained') lines.push('  Local C command coverage unknown · '+r.reason);
      if(r.compilation) {
        const seen=r.compilation.filter(row=>row.argv);
        const fresh=audit ? (audit.fresh ? audit.freshMatched+'/'+audit.fresh+' fresh C objects' : 'no fresh C objects') :
          (r.rebuilt?.length??0)+' fresh C objects';
        lines.push('  Matched compiler commands '+(audit?.matched??seen.length)+'/'+(audit?.expected??r.compilation.length)+
          (r.decision==='retained'?' · last successful build only':
            ' · '+fresh+' · '+(r.optionsChanged?.length??0)+' changed commands'));
        if (audit?.estimated) lines.push('  Estimated options are provisional. File-specific defines or include paths can differ.');
        for (const row of r.compilation) {
          const label=row.origin==='repeat'?'Estimated from identical rebuild':row.origin==='peer'?'Estimated from this build':
            row.origin==='define'?'Estimated -D from build text and object string':
            row.origin==='include'?'Estimated -I from compiler dependencies':
            row.origin==='process'?'Recovered from live compiler':undefined;
          if (label) lines.push('  '+label+' · '+row.source+' → '+row.object);
        }
        if (audit?.missing.length) {
          lines.push('  Missing options · verify #if conditions and relations in these files. Rebuild with verbose output or matching compile_commands.json.');
          for (const m of audit.missing) lines.push('  No matched compiler options · '+
            (r.decision==='retained'?'previous':m.fresh?'fresh':'existing')+' · '+m.source+' → '+m.object);
        }
        const replayed=r.compilation.filter(row=>row.lineOrigin==='local' && row.emitted).length;
        if (replayed) lines.push('  Local CPP estimate · '+replayed+'/'+r.compilation.length+
          (r.conditionInputs?' C files · local dependencies match, toolchain may differ':' C files · input match unconfirmed'));
        const savedLines=r.compilation.filter(row=>row.emitted && !row.lineOrigin).length;
        if (savedLines) lines.push('  GCC preprocessor output · '+savedLines+'/'+r.compilation.length+
          (r.conditionInputs?' C files with saved line evidence':' C files · input match unconfirmed'));
        const macroFiles=r.compilation.filter(row=>row.macroConditions);
        if (macroFiles.length) lines.push('  GCC object macros · '+macroFiles.length+'/'+r.compilation.length+
          ' C files · '+macroFiles.reduce((n,row)=>n+row.macroConditions!.length,0)+' resolved conditions'+
          (r.conditionInputs?'':' · input match unconfirmed'));
        const staticOnly=seen.length-savedLines-replayed-macroFiles.length;
        if (staticOnly) {
          const s=sessions.get(folder.uri.toString());
          const hint=s && automatic(s) && process.platform!=='win32'
            ? 'Check for matching GCC and cpp on the extension host PATH, supported flags and matching dependencies.'
            : 'No saved GCC line evidence. Local preprocessing is off or unavailable.';
          lines.push('  Static conditions only · '+staticOnly+' of '+seen.length+' matched C files · '+hint);
        }
        if (!audit && seen.length<r.compilation.length) {
          lines.push('  Missing options · use a verbose build or a matching compile_commands.json. Unproven branches stay visible.');
          for(const row of r.compilation) if(!row.argv) lines.push('  No matched compiler options · '+row.source);
        }
        if (workspace.observedBuild && workspace.buildProfile===workspace.observedBuild) {
          lines.push(workspace.index===workspace.basicIndex
            ? '  Source view active · automatic conditions are not filtering the index.'
            : '  Automatic build view active · unresolved includes and analysis limits can leave both branches visible.');
        }
        for(const name of r.optionsChanged??[])lines.push('  Compiler command changed · '+name);
        for(const name of r.unverified??[])lines.push('  Rebuild unverified · '+name);
      }
      if (r.changedSince?.length) {
        lines.push('  Changed on disk since last observation ('+r.changedSince.length+'). Rebuild not confirmed.');
        for (const name of r.changedSince) lines.push('    '+name);
      }
      if (workspace.basicReady) {
        const current = workspace.buildSourceUris.filter(uri => vscode.workspace.getWorkspaceFolder(vscode.Uri.parse(uri)) === folder)
          .map(uri => path.relative(folder.uri.fsPath,vscode.Uri.parse(uri).fsPath).split(path.sep).join('/'));
        const audit = auditScope(inputs,[],current,[],false);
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
    vscode.window.onDidOpenTerminal(() => {
      if (process.platform!=='darwin' || waiting?.exitCode===null) return;
      const s=session(vscode.workspace.workspaceFolders?.[0]);
      if (s && !s.running.size && automatic(s)) waiting=prepareObserver(context.extensionPath);
    }),
    vscode.tasks.onDidStartTaskProcess(e => {
      for (const s of sessions.values()) if (s.running.has(e.execution)) sample(s,Promise.resolve(e.processId));
    }),
    vscode.tasks.onDidStartTask(e => {
      const scope = e.execution.task.scope;
      const folder = typeof scope==='object' ? scope : vscode.workspace.workspaceFolders?.length===1 ? vscode.workspace.workspaceFolders[0] : undefined;
      const exec = e.execution.task.execution;
      const args = exec && 'process' in exec ? [exec.process,...exec.args] :
        exec && 'commandLine' in exec ? exec.commandLine : undefined;
      const cwd = exec && 'options' in exec ? exec.options?.cwd : undefined;
      const text=Array.isArray(args) ? args.join(' ') : args;
      start(e.execution,folder,true,commandId(cwd ?? folder?.uri.fsPath,args),text);
    }),
    vscode.tasks.onDidEndTaskProcess(e => finish(e.execution,e.exitCode)),
    vscode.tasks.onDidEndTask(e => finish(e.execution,undefined)),
    vscode.window.onDidStartTerminalShellExecution(e => {
      // Match only build sessions and keep complete compiler invocations, not the terminal transcript.
      const text=e.execution.commandLine.value.trim();
      if (!buildTool.test(text)) return;
      const cwd = e.execution.cwd ?? e.shellIntegration.cwd;
      shells.set(e.terminal,e.execution);
      const folder=cwd && vscode.workspace.getWorkspaceFolder(cwd);
      start(e.execution,folder,false,commandId(cwd?.fsPath,e.execution.commandLine.value),text);
      const s=session(folder);
      sample(s,e.terminal.processId);
      if(s && !s.failed && !s.output && typeof e.execution.read==='function')s.output=readCommands(e.execution);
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
      if (['include','exclude','automaticPreprocessing'].some(k => e.affectsConfiguration('dynsight.'+k))) {
        reset();
        vscode.workspace.workspaceFolders?.forEach(restore);
      }
    }),
    vscode.commands.registerCommand('dynsight.showBuildInputs',report), {dispose() { reset(); watchers.forEach(w => w.dispose()); }});
  return results;
}
