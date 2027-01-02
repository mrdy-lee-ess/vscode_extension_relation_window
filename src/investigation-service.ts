import * as vscode from 'vscode';
import { runInvestigation, maxInvestigationTurns, type InvestigationResult } from './investigation-agent';
import { locateEvidence } from './investigation-locate';
import { questionScope, inQuestionFolder } from './question-scope';
import { registerQuestionPanel } from './question-panel';
import type { EvidenceKind, Investigation } from './code-investigation';
import { locationKey, type Location } from './model';
import type { RelationIndex } from './relations';
import type { WorkspaceIndex } from './workspace';
import type { EvidenceItem, EvidenceResult } from './evidence-search';
import type { registerCopilotCallbacks } from './copilot-service';
import type { RelationView } from './view';

const titles: Record<EvidenceKind,string> = {
  definition:'Definition', declaration:'Declaration', write:'Write', elementWrite:'Element write', input:'Assignment input',
  read:'Read', address:'Address', caller:'Caller', call:'Call', argument:'Passed as argument',
  registration:'Callback registration', indirect:'Indirect call', reference:'Reference'
};
type Focus = { write:Location; read:Location };
type Entry = { detail?:string; evidence?:boolean; empty?:boolean; focus?:Focus; label:string; description?:string; source?:string; location?:Location; next?:string; select?:boolean; children?:Entry[] };
type Page = { question?:string; inquiry?:InvestigationResult; evidence?:EvidenceResult; note?:string; title:string; entries:Entry[]; index:RelationIndex; version:number;
  sources?:Map<string,number>; candidateUris?:string[] };
type Row = vscode.TreeItem & { entry:Entry; children?:Row[] };
const pathAt=(p:Location)=>vscode.workspace.asRelativePath(vscode.Uri.parse(p.uri))+' · '+(p.line+1);

function workspaceRoots() {
  return vscode.workspace.workspaceFolders?.map(folder=>folder.uri?.toString()).filter(Boolean) ?? [];
}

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

export function registerInvestigation(context:vscode.ExtensionContext,w:WorkspaceIndex,view:RelationView,questionProvider:ReturnType<typeof registerCopilotCallbacks>['questionProvider']) {
  const changed=new vscode.EventEmitter<void>();
  const stack:Page[]=[];
  const panel=registerQuestionPanel(context,ask,investigate);
  let rows:Row[]=[], generation=0, serial=0;
  let active:AbortController|undefined, searching=false;
  let endWait:(()=>void)|undefined;
  function cancel() { active?.abort(); active=undefined; searching=false; generation++; endWait?.(); }
  const links=new Map<number,Row>();
  const tree=vscode.window.createTreeView<Row>('dynsight.investigation',{treeDataProvider:{
    onDidChangeTreeData:changed.event,
    getTreeItem:item=>item, getChildren:item=>item ? item.children ?? [] : rows
  }});
  tree.title='Dynsight Investigation';
  const command=vscode.commands.executeCommand;
  function row(entry:Entry):Row {
    const item=Object.assign(new vscode.TreeItem(entry.label,entry.children?vscode.TreeItemCollapsibleState.Collapsed:0),{entry}) as Row;
    item.description=entry.description;
    item.tooltip=[entry.label,entry.description,entry.detail ?? entry.source].filter(Boolean).join('\n');
    if (entry.children) item.children=entry.children.map(row);
    if (entry.location) {
      links.set(++serial,item);
      item.command={command:'dynsight.openEvidence',title:'Go to source',arguments:[serial]};
      if (entry.next && !entry.select) item.contextValue='dynsight.related';
    }
    return item;
  }
  function evidenceRow(item:EvidenceItem):Entry {
    const {location,source,code,role,scope,conditions,local}=item;
    const file=vscode.Uri.parse(location.uri).path.split('/').at(-1);
    return {location,source,evidence:true,label:(local?'보완 ':'')+'L'+(location.line+1)+'  '+code.replace(/\s+/g,' ').slice(0,140),
      description:role+' · '+file,
      detail:[pathAt(location),scope,...conditions,code].join('\n')};
  }
  const latestQuestion=()=>[...stack].reverse().find(page=>page.question);
  function render(message?:string) {
    links.clear();
    const current=message ? undefined : stack.at(-1);
    const question=current && latestQuestion();
    panel.show(question?.question);
    const result=current?.evidence;
    const inquiry=current?.inquiry?.items.length ? current.inquiry : undefined;
    const unknown=current?.inquiry?.state==='Unknown' ? current.inquiry : undefined;
    const evidence=(inquiry?.items ?? result?.items ?? []).map(evidenceRow);
    const first=evidence.slice(0,3);
    if (evidence.length>3) first.push({label:'More evidence',description:String(evidence.length-3),children:evidence.slice(3)});
    const guards=!inquiry ? result?.directives?.map(evidenceRow) : undefined;
    if (guards?.length) first.push({label:'#if · Build conditions',description:String(guards.length),children:guards});
    if (inquiry && result?.items.length) first.push({label:'로컬 검색 후보',children:result.items.map(evidenceRow)});
    const report=unknown ? ['Unknown · '+unknown.summary,result?.items.length && '로컬 검색 후보',result?.answer].filter(Boolean).join('\n')
      : inquiry && [inquiry.state+' · 정적 근거 · '+inquiry.summary,
      inquiry.interpretation && 'AI 해석 (미검증) · '+inquiry.interpretation].filter(Boolean).join('\n');
    tree.description=current?.question ? [current.note,!inquiry && result?.scoped && 'Related files only'].filter(Boolean).join(' · ') : undefined;
    tree.message=message ?? (current?.question ? report || result?.answer || (panel.visible ? undefined : current.question) :
      current && [question?.title,current.title,w.status].filter(Boolean).join('\n'));
    rows=[...first,...(current?.entries ?? []).filter(entry=>!entry.empty || !evidence.length)].map(row);
    const verified=!inquiry && result?.status==='supported' ? result.items.slice(0,3) : [];
    view.setEvidence(verified.map(({location,role,relationId},i)=>({
      key:rows[i].command!.arguments![0], location, role, symbol:relationId,
      file:vscode.Uri.parse(location.uri).path.split('/').at(-1) ?? ''
    })));
    void command('setContext','dynsight.canExplainEvidence',!!current?.question && !inquiry && !!result?.items.length && !active);
    void command('setContext','dynsight.canGoBack',stack.length>1);
    changed.fire();
  }
  function valid(page:Page) {
    return page.version===page.index.version && (!page.question || w.index===page.index) && (w.index===page.index || w.basicIndex===page.index || w.extraIndex===page.index);
  }
  function invalidate(message='Source or target changed. Run the search again.') {
    cancel();
    stack.length=0;
    render(message);
  }
  // A different file can invalidate a value path or an AI answer without
  // moving a definition. Keep only unchanged file-local symbol locations.
  function retainSymbols() {
    const page=latestQuestion();
    if (!page?.question || !page.sources || page.index!==w.index || !w.sourceSearchReady) return invalidate();
    const entries=page.entries.filter(entry=>{
      const loc=entry.location;
      if (!entry.select || !entry.next || !loc || w.isTyping(vscode.Uri.parse(loc.uri))) return false;
      const revision=page.sources!.get(loc.uri);
      if (revision===undefined || revision!==w.sourceVersion(loc.uri)) return false;
      const symbol=page.index.symbol(entry.next);
      return symbol?.name===entry.label && locationKey(symbol.location)===locationKey(loc) &&
        symbol.location.start===loc.start && symbol.location.end===loc.end;
    });
    if (!entries.length) return invalidate();
    cancel();
    stack.length=0;
    stack.push({...page,entries,version:page.index.version,inquiry:undefined,evidence:undefined,candidateUris:undefined,
      note:'Unchanged symbols · Run the search again to include edits'});
    render();
  }
  async function reveal() {
    await command('setContext','dynsight.hasInvestigation',true);
    await command('dynsight.investigation.focus',{preserveFocus:true});
  }
  async function present(page:Page,focus=true) {
    if (!valid(page)) return invalidate();
    if (stack.some(p=>!valid(p))) stack.length=0;
    if (stack.length===12) stack.shift();
    stack.push(page);
    render();
    if (focus) await reveal();
  }
  async function trace(index:RelationIndex,id:string,focus?:Focus) {
    cancel();
    const ticket=generation, version=index.version;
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
    if (!valid(page) || w.isTyping(uri) || page.index.fileAt(location.uri,location.context)?.text!==doc.getText() ||
        location.line>=doc.lineCount ||
        doc.lineAt(location.line).text.trim().slice(0,240)!==entry.source) return invalidate();
    if (view.state.evidence?.some(link=>link.key===key)) {
      await view.focusEvidence(key,true);
      return;
    }
    const selection=new vscode.Range(doc.positionAt(location.start),doc.positionAt(location.end));
    const editor=await vscode.window.showTextDocument(doc,{selection,preview:true});
    if (stack.at(-1)!==page || !valid(page)) return;
    await view.track(editor,true);
    if (entry.select && entry.next && stack.at(-1)===page && valid(page)) await trace(page.index,entry.next,entry.focus);
  }
  async function start() {
    await command('dynsight.explorer.focus',{preserveFocus:true});
    if (!w.sourceSearchReady) await w.ready;
    if (!w.foreground || !w.sourceSearchReady) {
      void vscode.window.showInformationMessage('Dynsight: Local search unavailable. '+w.status);
      return false;
    }
    return true;
  }
  // Give a just-typed identifier time to reach the index. Do not wait for
  // project-wide analysis, or indefinitely for an ongoing burst of edits.
  async function waitForSources(ticket:number) {
    const until=Date.now()+1500;
    while (ticket===generation && w.foreground && w.updatingSources && Date.now()<until)
      await new Promise(done=>setTimeout(done,30));
  }
  async function ask(text?:string):Promise<boolean|void> {
    if (typeof text!=='string') return panel.focus();
    const question=text.trim();
    if (!question || question.length>512) return;
    if (questionScope(question).invalid) {
      const message='검색할 폴더를 확인하세요. 예시처럼 경로와 질문을 띄어 쓰세요. ./app/unit 에서 함수 호출부';
      void vscode.window.showInformationMessage(message);
      return false;
    }
    cancel();
    const ticket=generation;
    searching=true;
    render('Searching local C sources…\n'+question);
    await command('dynsight.explorer.focus',{preserveFocus:true});
    if (ticket!==generation) return;
    await reveal();
    if (ticket!==generation) return;
    if (!w.sourceSearchReady) {
      const waiting=()=> 'Waiting for local sources · '+(w.indexProgress ?? w.status)+'\n'+question;
      render(waiting());
      // ready also waits for the detailed pass and the disk write. Direct
      // symbol lookup can start when the source inventory has been checked.
      await new Promise<void>(resolve=>{
        let stage=w.status, updated=Date.now();
        const listener=w.changed.event(()=>{
          if (w.sourceSearchReady) return finish();
          // A file can generate several events. Show stage changes promptly
          // and update the count without rebuilding the evidence tree.
          const now=Date.now();
          if (w.status===stage && now-updated<1000) return;
          stage=w.status; updated=now;
          const message=waiting();
          if (tree.message!==message) tree.message=message;
        });
        const finish=()=>{
          if (endWait!==finish) return;
          endWait=undefined;
          listener.dispose();
          resolve();
        };
        endWait=finish;
        void w.ready.then(finish,finish);
      });
    }
    return search(question,ticket,true);
  }
  async function search(question:string,ticket:number,retry:boolean):Promise<boolean|void> {
    await waitForSources(ticket);
    if (ticket!==generation) return;
    if (!w.foreground || !w.sourceSearchReady) return invalidate('Local search unavailable. '+w.status);
    const index=w.index,version=index.version;
    const symbolsOnly=!w.savedBasicReady;
    const result=(await w.navigate(index,{kind:'question',question,symbolsOnly,roots:workspaceRoots()},()=>ticket===generation && w.foreground).catch(()=>undefined))?.value;
    if (ticket!==generation) return;
    if (retry && (w.index!==index || version!==index.version || (!symbolsOnly && !w.savedBasicReady)))
      return search(question,ticket,false);
    searching=false;
    if (!result || !w.sourceSearchReady || w.index!==index || version!==index.version)
      return invalidate('Search interrupted. Run the search again. '+w.status);
    const hits=result.hits.filter(hit=>!w.isTyping(vscode.Uri.parse(hit.location.uri)));
    const sources=new Map<string,number>();
    const candidateUris=[...new Set(hits.map(hit=>locationKey(hit.location)))];
    for (const key of candidateUris) {
      const file=index.files.get(key);
      const revision=file && w.sourceVersion(file.uri);
      if (file && revision!==undefined) sources.set(file.uri,revision);
    }
    const entries:Entry[]=hits.map(hit=>({
      label:hit.name,location:hit.location,source:hit.source,next:hit.id,select:true,
      description:[hit.definition?hit.kind:'declaration',pathAt(hit.location),hit.matches.join(', '),
        hit.bodyMatches.length?'body · '+hit.bodyMatches.join(', '):''].filter(Boolean).join(' · ')
    }));
    if (result.links.length && w.savedBasicReady) entries.unshift({label:'Possible value paths',description:'write → read · verify instance',
      children:result.links.map(link=>({label:(link.conditional?'? ':'')+link.name,location:link.write,focus:link,source:link.source,next:link.id,select:true,
        description:link.from+' L'+(link.write.line+1)+' → '+link.to+' L'+(link.read.line+1)}))});
    if (!entries.length) entries.push({empty:true,label:'No matching symbol. Try an identifier or a shorter question.'});
    if (result.truncated) entries.push({label:'Limited results. Refine the question.'});
    // Keep the existing symbol list and links accessible while the worker
    // prepares its first row index for this revision.
    const page:Page={title:question+' · candidates',entries,version,index,question,sources,candidateUris,note:'Finding source lines…'};
    const updating=w.updatingSources;
    if (updating) page.note='Sources updating · Run the search again to include edits';
    await present(page,false);
    if (ticket!==generation || stack.at(-1)!==page) return;
    if (updating) return true;
    const evidence=await w.navigate(index,{kind:'evidence',question,roots:workspaceRoots(),candidateUris}).catch(()=>undefined);
    if (ticket!==generation || stack.at(-1)!==page || !valid(page)) return;
    page.evidence=evidence?.value;
    page.note=[!page.evidence || (page.evidence.status==='limited' && !page.evidence.items.length) ? 'Symbol search only' :
      page.evidence.status==='partial' ? '로컬 후보 · 연결 미확인' : '로컬 검색 후보',symbolsOnly && 'Detailed relations pending'].filter(Boolean).join(' · ');
    render();
    return true;
  }
  function readyToShare() {
    if (!vscode.workspace.isTrusted || !w.copilotSnapshotReady || w.hasDirtySources || w.updatingSources) return false;
    const snapshot=w.diagnostics.index;
    return snapshot?.fileLimitReached===false && snapshot.failedSources===0;
  }
  async function investigate(text?:string):Promise<boolean|void> {
    const question=typeof text==='string' ? text.trim() : latestQuestion()?.question;
    if (!question || question.length>512) return panel.focus();
    if (active || searching) return;
    if (stack.at(-1)?.question!==question && !await ask(question)) return;
    const page=stack.at(-1);
    if (active || searching || !page || page.question!==question || !valid(page)) return;
    const request=active=new AbortController();
    const current=()=>!request.signal.aborted && stack.at(-1)===page && valid(page) &&
      readyToShare();
    const allowed=(source:string)=>{
      const uri=vscode.Uri.parse(source);
      return w.eligible(uri) && w.shareable(uri);
    };
    try {
      if (!current()) {
        page.note='AI 조사에는 신뢰된 작업 영역과 누락 없이 저장된 인덱스가 필요합니다.';
        return true;
      }
      const provider=await questionProvider();
      if (!current()) return true;
      if (!provider) { page.note='사용 가능한 AI 확장과 모델을 선택하세요.'; return true; }
      const choice=await vscode.window.showQuickPick([{label:'AI 조사 · '+provider.label, description:question,
        detail:'질문과 공유 범위 내 폴더·파일명, 헤더 관계, 빌드 정보, 심볼 및 관련 C/H 코드·조건을 전송합니다. 최대 '+maxInvestigationTurns+'회, 계정 사용량이 차감될 수 있습니다.'}],
        {title:'Dynsight · AI 조사',placeHolder:'Enter로 전송 · Esc로 로컬 결과 유지'});
      if (!choice || !current()) return true;
      page.inquiry=undefined;
      const {folder}=questionScope(question);
      await vscode.window.withProgress({location:vscode.ProgressLocation.Notification,
        title:'Dynsight · AI 조사',cancellable:true},async(progress,token)=>{
        const listener=token.onCancellationRequested(()=>request.abort());
        try {
          if (token.isCancellationRequested) request.abort();
          let previousFacts=0, pass=0;
          if (!current()) return;
          const roots=workspaceRoots();
          const leads=page.evidence?.answer ? [] : (page.evidence?.items ?? []).filter(i=>allowed(i.location.uri)).slice(0,3);
          // Build inputs can be broader than the sharing scope. Filter metadata
          // before the worker spends its sample on inaccessible headers or modules.
          const matches=inQuestionFolder(folder,roots);
          const excludedUris:string[]=[];
          const seen=new Set<string>();
          for (const {uri} of page.index.files.values()) {
            if (seen.has(uri) || !matches(uri)) continue;
            seen.add(uri);
            if (!allowed(uri)) excludedUris.push(uri);
            if (seen.size%256===0) {
              await new Promise<void>(resolve=>setImmediate(resolve));
              if (!current()) return;
            }
          }
          const overview=await w.navigate(page.index,{kind:'investigationContext',request:{
            question,roots,excludedUris,candidates:page.candidateUris ?? [],
            leads:leads.map(({location,relationId})=>({location,relationId}))
          }},current);
          if (!overview || !current()) throw new Error('Stale source overview');
          const result=await runInvestigation({question,folder,roots,signal:request.signal,current,allowed,leads,
            context:overview.value,linked:uri=>w.isLinkedSource(uri),included:uri=>w.buildMembership(uri)==='included',
            locate:words=>locateEvidence(words,{folder,roots,current,allowed,navigate:q=>w.navigate(page.index,q,current)}),
            lookup:async request=>(await w.navigate(page.index,{kind:'probe',request},current))?.value,
            complete:(prompt,signal)=>provider.complete(prompt,signal,pass),
            progress:(turn,facts)=>{
              pass=turn>1 && facts>previousFacts?1:0;
              previousFacts=facts;
              page.note='AI 조사 '+turn+'/'+maxInvestigationTurns+' · 근거 '+facts+'개';
              progress.report({message:page.note});
              render();
            }
          });
          if (!current()) throw new Error('Source changed');
          page.inquiry=result;
          page.note=[result.state,provider.label+' × '+result.requests].join(' · ');
        } finally { listener.dispose(); }
      });
      return true;
    } catch {
      page.note=request.signal.aborted?'AI 조사 취소됨':'AI 조사 중단 · 소스 상태와 AI 연결을 확인하세요.';
      return true;
    } finally {
      if (active===request) { active=undefined; render(); }
    }
  }
  async function explain() {
    const page=stack.at(-1);
    if (active || !page?.question || page.inquiry?.items.length || !page.evidence?.items.length || !valid(page)) return;
    const {question,index}=page;
    const request=active=new AbortController();
    const current=()=>!request.signal.aborted && stack.at(-1)===page && valid(page) &&
      readyToShare();
    const answers:string[]=[];
    const follow=view.evidenceFollower();
    let answered=false;
    try {
      if (!current()) { page.note='AI requires a trusted workspace and a saved index without missing sources.'; return; }
      const provider=await questionProvider();
      if (!provider || !current()) { page.note='Choose an available AI extension and model.'; return; }
      const choice=await vscode.window.showQuickPick([{label:'Send this question to '+provider.label,
        detail:'Includes indexed C/H snippets from Include and Exclude scope. Up to two requests. Account usage applies.'}],
        {title:'Dynsight · Explain code evidence',placeHolder:'Enter to send · Escape to keep the search local'});
      if (!choice || !current()) return;
      page.inquiry=undefined;
      await vscode.window.withProgress({location:vscode.ProgressLocation.Notification,
        title:'Dynsight · '+provider.label,cancellable:true},async(progress,token)=>{
        const listener=token.onCancellationRequested(()=>request.abort());
        try {
          while (current()) {
            const result=(await w.navigate(index,{kind:'evidence',question,roots:workspaceRoots(),answers,candidateUris:page.candidateUris},current))?.value;
            if (!result || !current()) break;
            if (!result.prompt) {
              if (result.answer) {
                page.evidence=result;
                answered=result.status==='supported';
                const used=answers.length===1 ? provider.firstLabel : provider.combined;
                page.note=(result.status==='supported'?'':'Partial · ')+used+' × '+answers.length;
              } else page.note='No verified AI answer. Local evidence retained.';
              return;
            }
            if (answers.length>=2 || !result.sources?.length || !result.sources.every(source=>{
              const uri=vscode.Uri.parse(source);
              return w.eligible(uri) && w.shareable(uri);
            })) { page.note='Evidence outside the shared source scope. Nothing further was sent.'; return; }
            progress.report({message:answers.length?'Checking additional evidence…':'Checking source conditions…'});
            answers.push(await provider.complete(result.prompt,request.signal,answers.length));
          }
          page.note='Analysis stopped. Run the local search again.';
        } finally { listener.dispose(); }
      });
    } catch {
      page.note=request.signal.aborted?'AI cancelled.':'AI unavailable or answer could not be verified. Check the selected extension and sign-in.';
    } finally {
      if (active===request) {
        active=undefined;
        render();
        const first=view.state.evidence?.find((link,i)=>link.symbol && page.evidence?.items[i].scope!=='file') ??
          view.state.evidence?.find(link=>link.symbol);
        if (answered && first && current()) await follow(first.key);
      }
    }
  }
  async function selected() {
    const editor=vscode.window.activeTextEditor;
    if (!editor || !await start()) return;
    const ticket=generation;
    await waitForSources(ticket);
    if (ticket!==generation || editor!==vscode.window.activeTextEditor) return;
    const uri=editor.document.uri.toString(), index=w.indexFor(uri), version=index.version;
    const current=()=>ticket===generation && index===w.indexFor(uri) && version===index.version &&
      !w.isTyping(editor.document.uri) && index.fileAt(uri)?.text===editor.document.getText();
    if (!current()) { void vscode.window.showInformationMessage('Dynsight: Waiting for the current source file.'); return; }
    const offset=editor.document.offsetAt(editor.selection.start);
    const selection=await w.navigate(index,{kind:'selection',uri,key:uri,offset});
    const items=selection?.value.candidates.map(symbol=>({label:symbol.name,description:pathAt(symbol.location),symbol}));
    if (!items?.length) { void vscode.window.showInformationMessage('Dynsight: Select an indexed function or variable.'); return; }
    const choice=items.length===1?items[0]:await vscode.window.showQuickPick(items,{title:'Select a definition'});
    if (choice && current()) await trace(index,choice.symbol.id);
  }
  context.subscriptions.push(tree,changed,{dispose:cancel},w.sourceChanged.event(kind=>{
    if (kind==='configuration') invalidate();
    else if (searching) stack.length=0;
    else if (stack.length) retainSymbols();
    else cancel();
  }),
    vscode.workspace.onDidChangeConfiguration(e=>{ if (active && e.affectsConfiguration('dynsight')) active.abort(); }),
    vscode.commands.registerCommand('dynsight.explainEvidence',explain),
    w.changed.event(()=>{ if (!searching && stack.some(p=>!valid(p))) retainSymbols(); }),
    vscode.commands.registerCommand('dynsight.askCode',ask),
    vscode.commands.registerCommand('dynsight.investigateQuestion',investigate),
    vscode.commands.registerCommand('dynsight.traceSymbol',selected),
    vscode.commands.registerCommand('dynsight.openEvidence',open),
    vscode.commands.registerCommand('dynsight.followEvidence',(item:Row)=>{
      const current=stack.at(-1);
      if (current && valid(current) && [...links.values()].includes(item) && item.entry.next) return trace(current.index,item.entry.next);
    }),
    vscode.commands.registerCommand('dynsight.investigationBack',()=>{ if (stack.length>1) { cancel(); stack.pop(); render(); } }),
    vscode.commands.registerCommand('dynsight.closeInvestigation',()=>{
      cancel(); stack.length=0; render(); return command('setContext','dynsight.hasInvestigation',false);
    }));
  return {rows:()=>rows,message:()=>tree.message,description:()=>tree.description};
}
