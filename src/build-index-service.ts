import * as vscode from 'vscode';
import { observedProfile } from './observed-compiler';
import { analysisScope, configured } from './analysis-policy';
import { chooseInputs, expandAdditions, type IndexChoice } from './build-index-scope';
import type { BuildObservation } from './build-input-history';
import type { WorkspaceIndex } from './workspace';

function allowed(folder:vscode.WorkspaceFolder) {
  const config=vscode.workspace.getConfiguration('dynsight',folder.uri);
  return analysisScope({get:(key,fallback)=>configured<typeof fallback>(config,key) ?? fallback}).matches;
}

export function registerBuildIndex(context:vscode.ExtensionContext, workspace:WorkspaceIndex) {
  const records=new Map<string,BuildObservation>();
  const choices=(folder:vscode.WorkspaceFolder)=>context.workspaceState.get<IndexChoice>('localScope:'+folder.uri.toString(),{});
  const folders=()=>vscode.workspace.workspaceFolders ?? [];
  let profileRoot:string|undefined;
  let generation=0, timer:NodeJS.Timeout|undefined;
  async function apply() {
    const revision=++generation;
    const targets=new Map<string,Set<string>>(), extra=new Map<string,Set<string>>();
    for (const folder of folders()) {
      const key=folder.uri.toString();
      extra.set(key,new Set());
      if (folder.uri.scheme!=='file' || !vscode.workspace.isTrusted) continue;
      const choice=choices(folder), permit=allowed(folder);
      const names=chooseInputs(records.get(key),choice);
      if (profileRoot!==key && names?.every(permit)) targets.set(key,new Set(names));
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
    const data=key && targets.has(key) && !profileRoot ? records.get(key):undefined;
    const profile=key && data?.target && data.compilation?.length
      ? await observedProfile(key,data.target,data.compilation,data.conditionInputs) : undefined;
    if (revision===generation) await workspace.applyInputs(targets,extra,profile,data?.headerIndex);
  }
  async function save(folder:vscode.WorkspaceFolder,next:IndexChoice) {
    await context.workspaceState.update('localScope:'+folder.uri.toString(),next);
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
  async function manage() {
    const folder=await folderFor();
    if (!folder) return;
    const record=records.get(folder.uri.toString()), choice=choices(folder);
    const items=[
      {label:'Automatic · use verified build inputs',run:()=>save(folder,{additions:choice.additions})},
      {label:'Use workspace Include and Exclude',run:()=>save(folder,{workspace:true,additions:choice.additions})},
      {label:'Add local C file or folder…',run:()=>add(undefined,folder)},
      ...(choice.additions ?? []).map(name=>({label:'Remove · '+name,
        run:()=>save(folder,{...choice,additions:choice.additions?.filter(x=>x!==name)})}))
    ];
    if (record?.basis==='inferred') items.splice(1,0,{label:'Use inferred inputs · '+record.target+' (may omit files)',
      run:()=>save(folder,{accept:record.target,additions:choice.additions})});
    const item=await vscode.window.showQuickPick(items,{title:folder.name+' · '+describe(folder)});
    if (item) await item.run();
  }
  function describe(folder:vscode.WorkspaceFolder) {
    const record=records.get(folder.uri.toString()), choice=choices(folder);
    const mode=profileRoot===folder.uri.toString()?'Manual build configuration':
      chooseInputs(record,choice) ? 'Build · '+record!.basis : choice.workspace?'Workspace':'Workspace · awaiting evidence or selection';
    return mode+' · '+(choice.additions?.length ?? 0)+' local selections';
  }
  function refresh(uri:vscode.Uri) {
    const folder=vscode.workspace.getWorkspaceFolder(uri);
    if (!folder || !choices(folder).additions?.length) return;
    clearTimeout(timer);
    timer=setTimeout(()=>void apply(),150);
  }
  const watcher=vscode.workspace.createFileSystemWatcher('**/*.{c,h,C,H}');
  context.subscriptions.push(watcher,watcher.onDidCreate(refresh),watcher.onDidDelete(refresh),
    vscode.commands.registerCommand('dynsight.addLocalSource',(uri?:vscode.Uri)=>add(uri)),
    vscode.commands.registerCommand('dynsight.manageBuildIndex',manage),
    {dispose(){generation++;clearTimeout(timer);}});
  return {apply,describe,choices,save,reset(){ records.clear(); void apply(); },
    async selectProfile(root?:string) {
      if (root===profileRoot) return;
      profileRoot=root;
      await apply();
    },
    async update(folder:vscode.WorkspaceFolder,data:BuildObservation) {
      if (!['captured','reused','restored'].includes(data.decision)) return;
      records.set(folder.uri.toString(),data);
      await apply();
      if (data.decision==='captured' && data.saved && data.rebuilt?.length && !data.changedSince?.length &&
          folders().length===1 && !profileRoot && records.get(folder.uri.toString())===data &&
          chooseInputs(data,choices(folder))) {
        const hashes=new Map(data.builtInputs?.map(([name,hash])=>[vscode.Uri.joinPath(folder.uri,name).toString(),hash]));
        workspace.confirmBuild(data.saved,hashes);
      }
    }};
}
