import * as vscode from 'vscode';
import { observedProfile } from './observed-compiler';
import { analysisScope, configured } from './analysis-policy';
import { chooseInputs, expandAdditions, localHeaderFile, safeHeader, type IndexChoice } from './build-index-scope';
import type { BuildEntry } from './build-context';
import { scriptIdentity, scriptPath } from './build-script';
import type { BuildObservation } from './build-input-history';
import type { WorkspaceIndex } from './workspace';

type Selection={names:string[]; selectedMap:boolean; verified:boolean; note?:string};

function allowed(folder:vscode.WorkspaceFolder) {
  const config=vscode.workspace.getConfiguration('dynsight',folder.uri);
  return analysisScope({get:(key,fallback)=>configured<typeof fallback>(config,key) ?? fallback}).matches;
}
function headerCandidate(folder:vscode.WorkspaceFolder) {
  const config=vscode.workspace.getConfiguration('dynsight',folder.uri);
  const permit=allowed(folder);
  const outsideExclude=analysisScope({get:(key,fallback)=>key==='exclude'?config.get(key,fallback):fallback}).matches;
  return (name:string)=>safeHeader(name) && !permit(name) && outsideExclude(name) &&
    vscode.workspace.getWorkspaceFolder(vscode.Uri.joinPath(folder.uri,name))?.uri.toString()===folder.uri.toString();
}

// Reconcile a changed local permission against the last dependency list. Only
// a subsequent successful observation may establish flags for the new scope.
function withHeaders(record:BuildObservation,headers:string[]):BuildObservation {
  const removed=record.localHeaders?.filter(name=>!headers.includes(name))??[];
  const added=record.decision==='candidate' && record.navigationOnly ?
    record.blockedExamples?.filter(name=>headers.includes(name))??[] : [];
  if (!removed.length && !added.length) return record;
  const files=record.files.filter(name=>!removed.includes(name)).concat(added).sort();
  const libraryFiles=record.libraryFiles?.filter(name=>!removed.includes(name));
  const blockedExamples=[...removed,...record.blockedExamples??[]].filter(name=>!added.includes(name)).slice(0,8);
  return {...record,files,libraryFiles,blockedExamples,blocked:record.blocked+removed.length-added.length,
    decision:'candidate',navigationOnly:record.navigationOnly==='selected-map'?'selected-map':'filtered-headers',
    compilation:undefined,commandAudit:undefined,headerIndex:undefined,reason:'Local header selection changed. Compiler options unverified.'};
}

export function registerBuildIndex(context:vscode.ExtensionContext, workspace:WorkspaceIndex) {
  const records=new Map<string,BuildObservation>();
  // Retain only paths when a newer build cannot establish the selected configuration.
  let previous=new Map<string,Selection>();
  const choices=(folder:vscode.WorkspaceFolder)=>context.workspaceState.get<IndexChoice>('localScope:'+folder.uri.toString(),{});
  const unavailable=new Map<string,Set<string>>();
  const permittedHeaders=(folder:vscode.WorkspaceFolder)=>choices(folder).localHeaders?.filter(headerCandidate(folder))??[];
  const localHeaders=(folder:vscode.WorkspaceFolder)=>permittedHeaders(folder).filter(name=>!unavailable.get(folder.uri.toString())?.has(name));
  const adjusted=(folder:vscode.WorkspaceFolder,record:BuildObservation)=>withHeaders(record,localHeaders(folder));
  const folders=()=>vscode.workspace.workspaceFolders ?? [];
  let profileRoot:string|undefined;
  let script:BuildEntry|undefined, invocation:string|undefined, variant:string|undefined;
  const matchesScript = (command?:string, other?:string) => !!invocation && (variant??invocation)===(other??command);
  function scopeInputs(folder:vscode.WorkspaceFolder,retainPrevious=true):Selection|undefined {
    const key=folder.uri.toString(), raw=records.get(key), choice=choices(folder);
    if (choice.workspace || !raw || (profileRoot===key && !invocation)) return;
    const record=adjusted(folder,raw);
    const old=retainPrevious && previous.get(key);
    const manual=profileRoot===key;
    const match=!manual || (record.basis!=='inferred' && (invocation===record.invocation ||
      !!invocation && record.equivalentInvocations?.includes(invocation)));
    const fromMap=record.navigationOnly==='selected-map';
    const names=chooseInputs(record,choice);
    const incomplete=manual && (!record.compilation?.length || record.compilation.some(row=>!row.argv?.length) ||
      !!record.commandAudit && record.commandAudit.matched!==record.commandAudit.expected);
    if (names && match && !record.navigationOnly && !incomplete) return {names,verified:true,selectedMap:false};
    const candidate=names && (match || fromMap || record.basis!=='inferred' && matchesScript(record.invocation,record.variant));
    const blocked=record.blocked?' · '+record.blocked+' blocked by Include/Exclude':'';
    if (old && (!candidate || old.verified))
      return {...old,note:'Previous file list · Navigation only · '+old.names.length+' files'+blocked+' · Compiler options unverified'};
    if (names && candidate) {
      const label=fromMap?'Selected MAP':record.navigationOnly==='previous'?'Previous file list':
        record.navigationOnly==='filtered-headers'?(record.blocked?'Filtered headers':'Build dependencies'):'Script options unconfirmed';
      return {names,verified:false,selectedMap:fromMap,note:label+' · Navigation only · '+names.length+' files'+blocked+' · Compiler options unverified'};
    }
  }
  let generation=0, timer:NodeJS.Timeout|undefined;
  async function apply() {
    const revision=++generation;
    const targets=new Map<string,Set<string>>(), extra=new Map<string,Set<string>>();
    const notes=new Map<string,string>(), accepted=new Map<string,Selection>();
    for (const folder of folders()) {
      const key=folder.uri.toString();
      extra.set(key,new Set());
      if (folder.uri.scheme!=='file' || !vscode.workspace.isTrusted) continue;
      const choice=choices(folder), permit=allowed(folder);
      if (choice.localHeaders?.length) {
        const invalid=new Set<string>();
        for (const name of permittedHeaders(folder)) {
          if (!await localHeaderFile(folder.uri.fsPath,name)) invalid.add(name);
          if (revision!==generation) return;
        }
        unavailable.set(key,invalid);
        if (previous.get(key)?.names.some(name=>invalid.has(name))) previous.delete(key);
      } else unavailable.delete(key);
      const held=previous.get(key);
      if (choice.workspace && held && records.get(key)?.basis!=='inferred') accepted.set(key,held);
      const selection=scopeInputs(folder);
      const headers=new Set(localHeaders(folder));
      if (selection?.names.every(name=>permit(name)||headers.has(name))) {
        targets.set(key,new Set(selection.names));
        accepted.set(key,selection);
        if (selection.note) notes.set(key,selection.note);
      }
      if (choice.additions?.length) {
        const added=await expandAdditions(folder.uri.fsPath,choice.additions,permit);
        const active=targets.get(key);
        for (const name of added) {
          const uri=vscode.Uri.joinPath(folder.uri,name);
          if (vscode.workspace.getWorkspaceFolder(uri)?.uri.toString()!==key) continue;
          if (!(active ? active.has(name) : workspace.shareable(uri))) extra.get(key)!.add(name);
        }
      }
    }
    // WorkspaceIndex has one build projection. Never let one automatic
    // target hide other roots or replace an explicit manual configuration.
    const key=folders().length===1 ? folders()[0].uri.toString():undefined;
    const data=key && targets.has(key) && !notes.has(key) && (!profileRoot || profileRoot===key) ? records.get(key):undefined;
    const profile=key && data?.target && data.compilation?.length
      ? await observedProfile(key,data.target,data.compilation,data.conditionInputs,script) : undefined;
    if (revision!==generation) return;
    previous=accepted;
    await workspace.applyInputs(targets,extra,profile,notes,data?.headerIndex);
  }
  let restoreInputs:((folder:vscode.WorkspaceFolder)=>Promise<void>|undefined)|undefined;
  async function save(folder:vscode.WorkspaceFolder,next:IndexChoice) {
    const current=choices(folder), reenable=current.workspace && !next.workspace;
    const key=folder.uri.toString();
    if (!workspace.basicReady && (!!current.workspace!==!!next.workspace || current.accept!==next.accept ||
        JSON.stringify(current.localHeaders??[])!==JSON.stringify(next.localHeaders??[]) ||
        JSON.stringify(current.additions??[])!==JSON.stringify(next.additions??[]))) workspace.sourceChanged?.fire('configuration');
    if (current.accept!==next.accept || current.localHeaders?.some(name=>
        !next.localHeaders?.includes(name) && previous.get(key)?.names.includes(name))) previous.delete(key);
    await context.workspaceState.update('localScope:'+folder.uri.toString(),next);
    if (reenable && !records.has(folder.uri.toString())) await restoreInputs?.(folder);
    await apply();
  }
  async function folderFor(uri?:vscode.Uri) {
    if (!vscode.workspace.isTrusted) return;
    if (uri) return uri.scheme==='file' ? vscode.workspace.getWorkspaceFolder(uri) : undefined;
    const roots=folders().filter(f=>f.uri.scheme==='file');
    if (roots.length<=1) return roots[0];
    const item=await vscode.window.showQuickPick(roots.map(folder=>({label:folder.name,folder})),{title:'Select workspace folder'});
    return item?.folder;
  }
  async function add(uri?:vscode.Uri, root?:vscode.WorkspaceFolder) {
    const folder=root ?? await folderFor(uri);
    if (!folder) return;
    if (!uri) {
      const kind=await vscode.window.showQuickPick(['C file or header','Folder'],{title:'Add to local analysis'});
      if (!kind) return;
      const directory=kind==='Folder';
      uri=(await vscode.window.showOpenDialog({defaultUri:folder.uri,canSelectFiles:!directory,canSelectFolders:directory,canSelectMany:false} ))?.[0];
    }
    if (!uri || uri.scheme!=='file' || vscode.workspace.getWorkspaceFolder(uri)?.uri.toString()!==folder.uri.toString()) return;
    const name=vscode.workspace.asRelativePath(uri,false).replace(/\\/g,'/');
    const choice=choices(folder);
    if (choice.additions?.includes(name)) return;
    const files=await expandAdditions(folder.uri.fsPath,[name],allowed(folder));
    if (!files.length) {
      void vscode.window.showWarningMessage('Dynsight: No permitted local C files or headers. Check explicit Include/Exclude rules and symbolic links.');
      return;
    }
    const confirm=await vscode.window.showInformationMessage('Add '+name+' to local analysis?',{modal:true,
      detail:files.length+' permitted C/H files. Additional files have separate relations. No changes to the build or AI permissions.'},'Add');
    if (confirm==='Add') await save(folder,{...choice,additions:[...choice.additions ?? [],name]});
  }
  // The preview and picker must offer the same actions. A retained snapshot
  // can describe a new dependency without adding it to its own file list.
  async function headerActions(folder:vscode.WorkspaceFolder):Promise<string[]> {
    const key=folder.uri.toString(), raw=records.get(key), choice=choices(folder);
    if (!raw || choice.workspace || !vscode.workspace.isTrusted) return [];
    const record=adjusted(folder,raw);
    const pending=record.decision==='retained' && record.pendingHeaderEvidence &&
      (profileRoot!==key || invocation===record.invocation);
    if (!(pending || record.decision==='candidate' && record.navigationOnly) || !scopeInputs(folder,!!pending)) return [];
    const candidate=headerCandidate(folder), names:string[]=[];
    for (const name of record.blockedExamples??[]) {
      if (!choice.localHeaders?.includes(name) && candidate(name) && await localHeaderFile(folder.uri.fsPath,name)) names.push(name);
    }
    return records.get(key)===raw ? names : [];
  }
  async function manage() {
    const folder=await folderFor();
    if (!folder) return;
    const key=folder.uri.toString(), raw=records.get(key), choice=choices(folder);
    const record=raw && adjusted(folder,raw);
    const {additions,localHeaders:headers}=choice;
    const items=[
      {label:'Automatic · use build inputs or selected MAP',run:()=>save(folder,{additions,localHeaders:headers})},
      {label:'Use workspace Include and Exclude',run:()=>save(folder,{workspace:true,additions,localHeaders:headers})},
      {label:'Add local C file or folder…',run:()=>add(undefined,folder)},
      ...(headers??[]).map(name=>({label:'Remove local header · '+name,
        run:()=>save(folder,{...choice,localHeaders:headers?.filter(x=>x!==name)})})),
      ...(choice.additions ?? []).map(name=>({label:'Remove · '+name,
        run:()=>save(folder,{...choice,additions:choice.additions?.filter(x=>x!==name)})}))
    ];
    if (record?.basis==='inferred') items.splice(1,0,{label:'Use inferred inputs · '+record.target+' (may omit files)',
      run:()=>save(folder,{accept:record.target,additions,localHeaders:headers})});
    for (const name of await headerActions(folder)) {
      items.push({label:'Allow local header · '+name,run:async()=>{
        const pending=record?.pendingHeaderEvidence?'The previous list stays in use until the next build confirms this dependency. ':'';
        const answer=await vscode.window.showInformationMessage('Allow this header for local build analysis?',{modal:true,
          detail:name+'\nOnly this dependency in '+folder.name+' will be allowed. '+pending+
            'Include, Exclude and AI permissions stay unchanged. Remove it in Manage Build Index.'},'Allow locally');
        if (answer!=='Allow locally') return;
        if (!(await headerActions(folder)).includes(name) || records.get(key)!==raw ||
            JSON.stringify(choices(folder))!==JSON.stringify(choice)) {
          void vscode.window.showWarningMessage('Dynsight: Build inputs or permissions changed. Reopen Manage Build Index.');
          return;
        }
        await save(folder,{...choice,localHeaders:[...headers??[],name]});
      }});
    }
    const item=await vscode.window.showQuickPick(items,{title:folder.name+' · '+describe(folder)});
    if (item) await item.run();
  }
  function describe(folder:vscode.WorkspaceFolder) {
    const record=records.get(folder.uri.toString()), choice=choices(folder);
    const selection=scopeInputs(folder);
    const mode=selection ? selection.note ?? 'Build · '+record!.basis+(profileRoot===folder.uri.toString()?' · selected script':'') :
      choice.workspace?'Workspace':profileRoot===folder.uri.toString() ? (script?'Workspace · no matching script inputs':'Manual build configuration') :
      'Workspace · awaiting evidence or selection';
    return mode+' · '+(choice.additions?.length ?? 0)+' local selections'+
      (choice.localHeaders?.length?' · '+choice.localHeaders.length+' local header permissions':'');
  }
  function refresh(uri:vscode.Uri) {
    const folder=vscode.workspace.getWorkspaceFolder(uri);
    if (!folder) return;
    const choice=choices(folder);
    if (!choice.additions?.length && !choice.localHeaders?.includes(vscode.workspace.asRelativePath(uri,false).replace(/\\/g,'/'))) return;
    clearTimeout(timer);
    timer=setTimeout(()=>void apply(),150);
  }
  const watcher=vscode.workspace.createFileSystemWatcher('**/*.{c,h,C,H}');
  context.subscriptions.push(watcher,watcher.onDidCreate(refresh),watcher.onDidDelete(refresh),
    vscode.commands.registerCommand('dynsight.addLocalSource',(uri?:vscode.Uri)=>add(uri)),
    vscode.commands.registerCommand('dynsight.manageBuildIndex',manage),
    {dispose(){generation++;clearTimeout(timer);}});
  return {apply,describe,choices,save,matchesScript,localHeaders,adjusted,headerActions,
    selectedScript(folder:vscode.WorkspaceFolder) { return folder.uri.toString()===profileRoot ? script : undefined; },
    onAutomaticMode(restore:NonNullable<typeof restoreInputs>) { restoreInputs=restore; },
    couldBeScript(text:string) { return !!script && text.includes(scriptPath(script)); },
    reset(){ records.clear(); previous.clear(); unavailable.clear(); void apply(); },
    async clearSelectedMap(folder:vscode.WorkspaceFolder) {
      const key=folder.uri.toString();
      if (records.get(key)?.navigationOnly!=='selected-map' && !previous.get(key)?.selectedMap) return;
      if (records.get(key)?.navigationOnly==='selected-map') records.delete(key);
      previous.delete(key);
      await apply();
    },
    async selectProfile(root?:string, entry?:BuildEntry) {
      const identity = entry && entry.rootUri===root ? scriptIdentity(entry) : undefined;
      const command=identity?.command;
      if (root===profileRoot && invocation===command) return;
      if (profileRoot) previous.delete(profileRoot);
      if (root) previous.delete(root);
      profileRoot=root;
      invocation=command;
      variant=identity?.variant;
      script=command ? entry : undefined;
      await apply();
    },
    async update(folder:vscode.WorkspaceFolder,data:BuildObservation) {
      if (!['captured','reused','restored','retained'].includes(data.decision) && !data.navigationOnly) return;
      const key=folder.uri.toString();
      records.set(key,data);
      await apply();
      if (data.decision==='captured' && data.saved && data.rebuilt?.length && !data.changedSince?.length &&
          folders().length===1 && records.get(key)===data && workspace.hasBuildInputs(key) && !workspace.inputNotes.has(key)) {
        const hashes=new Map(data.builtInputs?.map(([name,hash])=>[vscode.Uri.joinPath(folder.uri,name).toString(),hash]));
        workspace.confirmBuild(data.saved,hashes);
      }
    }};
}
