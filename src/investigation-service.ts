import * as vscode from 'vscode';
import type { EvidenceKind, Investigation } from './code-investigation';
import type { Location } from './model';
import type { RelationIndex } from './relations';
import type { WorkspaceIndex } from './workspace';
import type { RelationView } from './view';

const titles: Record<EvidenceKind,string> = {
  definition:'Definition', declaration:'Declaration', write:'Write', elementWrite:'Element write', input:'Assignment input',
  read:'Read', address:'Address', caller:'Caller', call:'Call', argument:'Passed as argument',
  registration:'Callback registration', indirect:'Indirect call', reference:'Reference'
};
type Focus = { write:Location; read:Location };
type Entry = { focus?:Focus; label:string; description?:string; source?:string; location?:Location; next?:string; select?:boolean; children?:Entry[] };
type Page = { title:string; entries:Entry[]; index:RelationIndex; version:number };
type Row = vscode.TreeItem & { entry:Entry; children?:Row[] };
const pathAt=(p:Location)=>vscode.workspace.asRelativePath(vscode.Uri.parse(p.uri))+' · '+(p.line+1);

function checks(report:Investigation,focus?:Focus):Entry {
  const obs=report.observations, children:Entry[]=[];
  if (!obs?.points.length) children.push({label:'No distinct source stop found',description:'Check the selected build and source manually.'});
  const title={branch:'Which path?',switch:'Which case?',write:'Does the value change?',callback:'Is this site reached?',use:'Is this statement reached?'};
  const points=obs?.points ?? [];
  function rank(p:typeof points[number]) {
    const at=(loc:Location)=>p.sites.some(site=>site.uri===loc.uri && site.context===loc.context && site.start===loc.start);
    if (focus && at(focus.write)) return p.kind==='write'?0:1;
    return focus && at(focus.read)?2:3;
  }
  if (focus) children.push({label:'Compare the same instance',description:'Verify the address, value and units at both sites.'});
  for (const p of [...points].sort((a,b)=>rank(a)-rank(b))) {
    const details:Entry[]=[{label:'Inspect before execution',description:p.source,location:p.location,source:p.source}];
    if (p.watches.length) details.push({label:'Watch',description:p.watches.join(' · ')});
    if (p.condition) details.push({label:'Condition candidate',description:p.condition});
    for (const arm of p.outcomes) details.push({...arm,label:arm.label+' → '+pathAt(arm.location),description:arm.source});
    if (p.after) details.push({label:'Compare after Step Over · '+pathAt(p.after.location),description:p.after.source,...p.after});
    children.push({label:title[p.kind]+' · '+pathAt(p.location),description:p.source,children:details});
  }
  if (obs?.limited) children.push({label:'Partial coverage. Inspect other sites manually.'});
  return {label:'Test the hypothesis',description:'Source candidates · verify on target',children};
}

function evidenceEntries(report:Investigation,focus?:Focus) {
  const entries:Entry[]=[];
  for (const kind of Object.keys(titles) as EvidenceKind[]) {
    const rows=report.items.filter(t=>t.kind===kind);
    if (!rows.length) continue;
    const children=rows.map(item=>({
      label:(item.candidate?'? ':'')+item.name+(item.via?' · '+item.via:''),
      source:item.source, location:item.location, next:item.next,
      description:[pathAt(item.location),...item.conditions].join(' · ')
    }));
    if (kind==='definition' || kind==='declaration') entries.push({...children[0],label:titles[kind]});
    else entries.push({label:titles[kind],description:String(children.length),children});
  }
  entries.splice(1,0,checks(report,focus));
  if (report.truncated) entries.push({label:'Result limit reached. Trace a narrower symbol.'});
  return entries;
}

export function registerInvestigation(context:vscode.ExtensionContext,w:WorkspaceIndex,view:RelationView) {
  const changed=new vscode.EventEmitter<void>();
  const stack:Page[]=[];
  let rows:Row[]=[], generation=0, serial=0;
  const links=new Map<number,Row>();
  const tree=vscode.window.createTreeView<Row>('dynsight.investigation',{treeDataProvider:{
    onDidChangeTreeData:changed.event,
    getTreeItem:item=>item, getChildren:item=>item ? item.children ?? [] : rows
  }});
  const command=vscode.commands.executeCommand;
  function row(entry:Entry):Row {
    const item=Object.assign(new vscode.TreeItem(entry.label,entry.children?vscode.TreeItemCollapsibleState.Collapsed:0),{entry}) as Row;
    item.description=entry.description;
    item.tooltip=[entry.label,entry.description,entry.source].filter(Boolean).join('\n');
    if (entry.children) item.children=entry.children.map(row);
    if (entry.location) {
      links.set(++serial,item);
      item.command={command:'dynsight.openEvidence',title:'Go to source',arguments:[serial]};
      if (entry.next && !entry.select) item.contextValue='dynsight.related';
    }
    return item;
  }
  function render(message?:string) {
    links.clear();
    const current=stack.at(-1);
    const question=[...stack].reverse().find(p=>p.title.endsWith(' · candidates'));
    tree.message=message ?? (current && [question!==current?question?.title:undefined,current.title,w.status].filter(Boolean).join('\n'));
    rows=(current?.entries ?? []).map(row);
    void command('setContext','dynsight.canGoBack',stack.length>1);
    changed.fire();
  }
  function valid(page:Page) {
    return page.version===page.index.version && (w.index===page.index || w.basicIndex===page.index || w.extraIndex===page.index);
  }
  function invalidate() {
    generation++;
    stack.length=0;
    render('Source or target changed. Run the search again.');
  }
  async function present(page:Page) {
    if (!valid(page)) return invalidate();
    if (stack.length===12) stack.shift();
    stack.push(page);
    render();
    await command('setContext','dynsight.hasInvestigation',true);
    await command('dynsight.investigation.focus',{preserveFocus:true});
  }
  async function trace(index:RelationIndex,id:string,focus?:Focus) {
    const ticket=++generation, version=index.version;
    const result=(await w.navigate(index,{kind:'investigate',id}))?.value;
    if (ticket!==generation) return;
    if (!result) return invalidate();
    await present({title:result.name+' · static evidence',index,version,entries:evidenceEntries(result,focus)});
  }
  async function open(key:number) {
    const entry=links.get(key)?.entry, location=entry?.location, page=stack.at(-1);
    if (!entry || !location || !page) return;
    if (!valid(page)) return invalidate();
    const uri=vscode.Uri.parse(location.uri), doc=await vscode.workspace.openTextDocument(uri);
    if (stack.at(-1)!==page) return;
    if (!valid(page) || doc.isDirty || location.line>=doc.lineCount ||
        doc.lineAt(location.line).text.trim().slice(0,240)!==entry.source) return invalidate();
    const selection=new vscode.Range(doc.positionAt(location.start),doc.positionAt(location.end));
    const editor=await vscode.window.showTextDocument(doc,{selection,preview:true});
    if (stack.at(-1)!==page || !valid(page)) return;
    await view.track(editor,true);
    if (entry.select && entry.next && stack.at(-1)===page && valid(page)) await trace(page.index,entry.next,entry.focus);
  }
  async function start() {
    await command('dynsight.explorer.focus',{preserveFocus:true});
    await w.ready;
    if (!w.foreground || !w.basicReady || w.hasDirtySources || w.buildPending) {
      void vscode.window.showInformationMessage('Dynsight: Save edits and wait for the local index. '+w.status);
      return false;
    }
    return true;
  }
  async function ask(text?:string) {
    const question=typeof text==='string'?text.trim():(await vscode.window.showInputBox({
      title:'Ask about local C code',prompt:'Describe a symptom or type a symbol. Searches the active index without AI.',
      validateInput:s=>s.trim().length>512?'Use at most 512 characters.':undefined}))?.trim();
    if (!question || !await start()) return;
    const ticket=++generation,index=w.index,version=index.version;
    const result=(await w.navigate(index,{kind:'question',question}))?.value;
    if (ticket!==generation) return;
    if (!result) return invalidate();
    const entries:Entry[]=result.hits.map(hit=>({
      label:hit.name,location:hit.location,source:hit.source,next:hit.id,select:true,
      description:[hit.definition?hit.kind:'declaration',pathAt(hit.location),hit.matches.join(', '),
        hit.bodyMatches.length?'body · '+hit.bodyMatches.join(', '):''].filter(Boolean).join(' · ')
    }));
    if (result.links.length) entries.unshift({label:'Possible value paths',description:'write → read · verify instance',
      children:result.links.map(link=>({label:(link.conditional?'? ':'')+link.name,location:link.write,focus:link,source:link.source,next:link.id,select:true,
        description:link.from+' L'+(link.write.line+1)+' → '+link.to+' L'+(link.read.line+1)}))});
    if (!entries.length) entries.push({label:'No matching symbol. Try an identifier or a shorter question.'});
    if (result.truncated) entries.push({label:'Limited results. Refine the question.'});
    await present({title:question+' · candidates',entries,version,index});
  }
  async function selected() {
    const editor=vscode.window.activeTextEditor;
    if (!editor || !await start()) return;
    const uri=editor.document.uri.toString(), index=w.indexFor(uri), version=index.version;
    const offset=editor.document.offsetAt(editor.selection.start);
    const selection=await w.navigate(index,{kind:'selection',uri,key:uri,offset});
    const items=selection?.value.candidates.map(symbol=>({label:symbol.name,description:pathAt(symbol.location),symbol}));
    if (!items?.length) { void vscode.window.showInformationMessage('Dynsight: Select an indexed function or variable.'); return; }
    const choice=items.length===1?items[0]:await vscode.window.showQuickPick(items,{title:'Select a definition'});
    if (choice && index.version===version) await trace(index,choice.symbol.id);
  }
  context.subscriptions.push(tree,changed,w.sourceChanged.event(()=>{ if (stack.length) invalidate(); }),
    w.changed.event(()=>{ if (stack.some(p=>!valid(p))) invalidate(); }),
    vscode.commands.registerCommand('dynsight.askCode',ask),
    vscode.commands.registerCommand('dynsight.traceSymbol',selected),
    vscode.commands.registerCommand('dynsight.openEvidence',open),
    vscode.commands.registerCommand('dynsight.followEvidence',(item:Row)=>{
      const current=stack.at(-1);
      if (current && valid(current) && [...links.values()].includes(item) && item.entry.next) return trace(current.index,item.entry.next);
    }),
    vscode.commands.registerCommand('dynsight.investigationBack',()=>{ if (stack.length>1) { generation++; stack.pop(); render(); } }),
    vscode.commands.registerCommand('dynsight.closeInvestigation',()=>{
      generation++; stack.length=0; render(); return command('setContext','dynsight.hasInvestigation',false);
    }));
  return {rows:()=>rows};
}
