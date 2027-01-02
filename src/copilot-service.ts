import * as vscode from 'vscode';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { WorkspaceIndex } from './workspace';
import { CopilotCallbackController, CallbackHint, CopilotSnapshot, CopilotProgress, CopilotProvider } from './copilot-callbacks';
import { createCodexQuestionSession, createCliCallbackProvider, listCliModels, AiModelChoice, CliProvider } from './cli-callback-provider';
import { bundledAiEngine, installedAiExtensions } from './ai-extensions';
import { isCallbackSite, CallbackSite } from './copilot-context';
import { applyCallbackHints } from './copilot-relations';
import { CallbackOverrideStore, makeCallbackOverride, ResolvedOverride } from './callback-overrides';
import { Location, SymbolRecord, fileKey, locationKey } from './model';
import { analysisConfiguration, configured, previousAiScope } from './analysis-policy';

export interface CallbackActionHandle { siteKey: string; targetId?: string; overrideKey?: string }
export interface CallbackTargetChoice { id: string; name: string; location: Location; compatibility: 'compatible' | 'unknown' | 'incompatible'; reason?: string }
export interface CallbackActionResult { hint?: CallbackHint; suggestionId?: string; comparison?: 'agrees' | 'different' | 'insufficient' }
interface SavedModel { id: string; version: string }
interface AiSelection { provider: 'copilot' | CliProvider; modelId: string; modelLabel: string }
const selectionKey='smartAiSelection-v1';
const sharedScopeKey='sharedAiScope-v1';
const storageKey = 'callbackOverrides-v1';
export function registerCopilotCallbacks(context: vscode.ExtensionContext, workspace: WorkspaceIndex) {
  let savedModel = context.workspaceState.get<SavedModel>('copilotCallbackModel');
  let model: vscode.LanguageModelChat | undefined, controller: CopilotCallbackController | undefined;
  let cliProvider: CopilotProvider | undefined;
  let questions: ReturnType<typeof createCodexQuestionSession> | undefined;
  function closeQuestions() { questions?.dispose(); questions=undefined; }
  let selection=context.workspaceState.get<AiSelection>(selectionKey);
  let configuring=false,setupAbort:AbortController|undefined,pickerCancellation:vscode.CancellationTokenSource|undefined;
  let overrides = new CallbackOverrideStore(context.workspaceState.get(storageKey));
  let revision = 0, manualRevision = 0, disposed = false, selecting = false, running: Promise<unknown> | undefined, timer: ReturnType<typeof setTimeout> | undefined;
  let automaticPaused = false;
  let stopSequence = 0;
  const inspectAi=()=>{const value=vscode.workspace.getConfiguration('dynsight').inspect<boolean>('smartAnalysis.ai');return{globalValue:value?.globalValue,workspaceValue:value?.workspaceValue};};
  let aiScope=inspectAi();
  let writing = Promise.resolve();
  const hints = new Map<string, CallbackHint>();
  const suggestions = new Map<string, {id: string; result: CallbackHint; manualRevision: number}>();
  const provider = () => selection?.provider ?? vscode.workspace.getConfiguration('dynsight').get<'auto' | 'copilot' | CliProvider>('smartAnalysis.provider', 'auto');
  const providerLabel = () => ({auto:'AI',copilot:'Copilot',claude:'Claude Code',codex:'Codex'})[provider()];
  const activity = {state: 'off', provider: providerLabel(), model:selection?.modelLabel, error: undefined as string | undefined, manualReview: 0, manualInactive: 0, automatic: false, total: 0, completed: 0, requests: 0, cacheHits: 0, remaining: 0, failures: 0, candidates: 0, notFound: 0, contextLimited: 0, excluded: 0};
  const enabled = () => { const config = analysisConfiguration(vscode.workspace.getConfiguration('dynsight'), vscode.workspace.getConfiguration('cRelation')); return vscode.workspace.isTrusted &&
    (configured<boolean>(config, 'smartAnalysis.ai') ?? configured<boolean>(config, 'smartAnalysis.copilot') ?? config.get('copilotCallbacks', false)); };
  const canAnalyze = () => !workspace.hasDirtySources && (workspace.copilotSnapshotReady ?? workspace.stable);
  const configuredModel = () => selection?.modelId ?? (provider()==='copilot' ? vscode.workspace.getConfiguration('dynsight').get<string>('copilotModel', '').trim() : '');
  const indexes=()=>workspace.callbackIndexes??[workspace.index];
  const automaticKey = () => [workspace.generation, revision, manualRevision, ...indexes().map(index => index.analysisVersion)].join(':');
  let completedAutomatic: string | undefined;
  let settledCount = 0;
  const indexForSite=(site:CallbackSite)=>indexes().find(index=>index.files.has(fileKey(site.file)))??workspace.index;
  function resolvedOverrides(){
    const values=new Map<string,ResolvedOverride>(),rank={'inactive':0,'needs-review':1,'active':2};
    for(const index of indexes())for(const value of overrides.resolve(index))if(!values.has(value.record.key)||rank[value.status]>rank[values.get(value.record.key)!.status])values.set(value.record.key,value);
    return [...values.values()];
  }
  function status(value: string) { activity.state = value; activity.provider = providerLabel(); activity.model=selection?.modelLabel ?? model?.name; workspace.copilotDiagnostics = {...activity}; workspace.diagnosticsChanged.fire(); }
  function progress(value: CopilotProgress) {
    for (const key of ['total', 'completed', 'remaining', 'failures', 'candidates', 'notFound', 'contextLimited', 'excluded'] as const) activity[key] = value[key] ?? 0;
    activity.cacheHits = value.cached;
  }
  const eligible = (uri: string) => {
    const file = vscode.Uri.parse(uri);
    return workspace.eligible(file) && (workspace.shareable?.(file) ?? true);
  };
  function expandsAiScope(snapshot: CopilotSnapshot) {
    if (context.workspaceState.get<boolean>(sharedScopeKey)) return false;
    const previous = new Map<string, ReturnType<typeof previousAiScope>>();
    return snapshot.files.some(file => {
      const uri = vscode.Uri.parse(file.uri), root = vscode.workspace.getWorkspaceFolder(uri)?.uri;
      if (!root) return true;
      let allowed = previous.get(root.toString());
      if (!allowed) {
        allowed = previousAiScope(analysisConfiguration(vscode.workspace.getConfiguration('dynsight', root), vscode.workspace.getConfiguration('cRelation', root)));
        previous.set(root.toString(), allowed);
      }
      return !allowed(vscode.workspace.asRelativePath(uri, false).replace(/\\/g, '/'));
    });
  }
  function project() {
    if (disposed || workspace.foreground === false) return;
    const resolved=resolvedOverrides();
    activity.manualReview=resolved.filter(value=>value.status==='needs-review').length;activity.manualInactive=resolved.filter(value=>value.status==='inactive').length;
    const manual = resolved.filter(value => value.status !== 'active' || eligible(value.record.uri));
    for(const index of indexes())applyCallbackHints(index, [...hints.values()].filter(hint => enabled() && eligible(hint.callsite.uri)), workspace.hasDirtySources ? [] : manual);
    workspace.copilotDiagnostics={...activity};workspace.diagnosticsChanged.fire();workspace.changed.fire();
  }
  function snapshot(): CopilotSnapshot {
    const all = new Map(indexes().flatMap(index => [...index.files.values()].map(file => [fileKey(file), file] as const)));
    const files = [...all.values()].filter(file => eligible(file.uri));
    const input = automaticKey();
    return {generation: workspace.generation, settingsKey: workspace.analysisKey, scopeRevision: revision, files,
      inputsCurrent: () => input === automaticKey(),
      prepareContexts: workspace.prepareEngineContexts?.bind(workspace)};
  }
  function stop(value = 'stopped') {
    if (value === 'stopped') { automaticPaused = true; stopSequence++; }
    else { revision++; controller?.invalidate(); }
    controller?.stop(); suggestions.clear(); activity.automatic = false; status(value);
  }
  async function pickSelection() {
    const abort=setupAbort=new AbortController(),cancellation=pickerCancellation=new vscode.CancellationTokenSource();
    const current=()=>!disposed&&!abort.signal.aborted&&vscode.workspace.isTrusted;
    try {
      if(!current())return false;
      const choices=installedAiExtensions();
      choices.sort((a,b)=>Number(b.value===provider())-Number(a.value===provider()));
      if(!choices.length)throw new Error('Install and sign in to Copilot, Claude Code or Codex in this VS Code environment.');
      const chosen=await vscode.window.showQuickPick(choices,{title:'Smart Analysis AI · 1/2: Choose an extension',placeHolder:'When AI is enabled, this extension receives snippets from files selected by Include and Exclude. Empty Include covers all indexed files.'},cancellation.token);
      if(!chosen||!current())return false;
      let choicesForModel:AiModelChoice[];
      if(chosen.value==='copilot') {
        const available=await vscode.lm.selectChatModels({vendor:'copilot'});
        if(!current())return false;
        choicesForModel=available.map(value=>({id:value.id,label:value.name,description:value.family}));
        if(!choicesForModel.length)throw new Error('No Copilot models are available. Open Copilot and sign in, then choose again.');
      } else {
        const executable=await bundledAiEngine(chosen.value);
        let catalog:AiModelChoice[]=[],unavailable=false;
        try {catalog=await listCliModels({provider:chosen.value,executable,model:''},abort.signal);}
        catch(error) {if(abort.signal.aborted)return false;unavailable=true;}
        if(!current())return false;
        const description=chosen.value==='codex' ? 'Code questions use Luna first, then Astra only for new evidence. Callbacks use the extension default.'
          : unavailable?'Additional models could not be loaded. Use the installed extension default.':'Use the installed extension default.';
        choicesForModel=[{id:'',label:'Default model',description},...catalog];
      }
      const chosenModel=await vscode.window.showQuickPick(choicesForModel.map(value=>({label:value.label,description:value.description,value})),
        {title:`Smart Analysis AI · 2/2: Choose a ${chosen.label} model`,placeHolder:'Choose a model from the list. No source is sent during setup.'},cancellation.token);
      if(!chosenModel||!current())return false;
      const next:AiSelection={provider:chosen.value,modelId:chosenModel.value.id,modelLabel:chosenModel.value.label};
      await context.workspaceState.update(selectionKey,next);
      if(!current()){await context.workspaceState.update(selectionKey,selection);return false;}
      closeQuestions();
      selection=next;controller?.dispose();controller=undefined;cliProvider=undefined;model=undefined;hints.clear();suggestions.clear();activity.error=undefined;
      status(enabled()?'waiting-for-saved-index':'off');project();
      return true;
    } finally {
      cancellation.dispose();
      if(setupAbort===abort){setupAbort=undefined;pickerCancellation=undefined;}
    }
  }
  async function selectModel(value: CopilotSnapshot) {
    const epoch = revision;
    if (expandsAiScope(value)) {
      const allow = 'Use Include and Exclude';
      const answer = await vscode.window.showWarningMessage(
        'Allow Dynsight AI to use the wider Include and Exclude scope?',
        { modal: true, detail: 'The selected AI provider may receive source snippets from additional files in this workspace. Empty Include covers all indexed C/H files. Cancel to pause AI and review the paths in Dynsight Settings.' }, allow);
      if (disposed || !enabled()) return false;
      if (answer !== allow) { stop(); return false; }
      if (epoch !== revision) return false;
      await context.workspaceState.update(sharedScopeKey, true);
      if (disposed || epoch !== revision || !enabled()) return false;
    }
    if((provider()==='auto'||provider()==='copilot'&&!configuredModel())&&!await pickSelection()){status('provider-unavailable');return false;}
    if(disposed||epoch!==revision)return false;
    const id = configuredModel();
    const selectedProvider=provider();
    if(selectedProvider!=='copilot') {
      if(selectedProvider!=='claude'&&selectedProvider!=='codex')throw new Error('Choose one supported Smart Analysis AI extension.');
      if(!cliProvider) {
        const selected=await createCliCallbackProvider({provider:selectedProvider,
          executable:await bundledAiEngine(selectedProvider),model:configuredModel()});
        if(disposed||epoch!==revision)return false;
        cliProvider=selected;
      }
      return !disposed&&epoch===revision;
    }
    const models = await vscode.lm.selectChatModels({vendor: 'copilot', id});
    if (disposed || epoch !== revision) return false;
    const chosen = models.find(value => value.id === id);
    if (disposed || epoch !== revision) return false;
    if (!chosen) { status('model-unavailable'); return false; }
    if (savedModel?.id !== chosen.id || savedModel.version !== chosen.version) { controller?.dispose(); controller = undefined; }
    model = chosen; savedModel = {id: chosen.id, version: chosen.version};
    await context.workspaceState.update('copilotCallbackModel', savedModel);
    if (disposed || epoch !== revision) return false;
    return epoch === revision && !disposed;
  }
  // A single explicit investigation uses the selected account, without
  // turning on automatic callback requests or publishing callback hints.
  async function questionProvider() {
    if (disposed || !vscode.workspace.isTrusted || configuring) return;
    if ((provider()==='auto' || (provider()==='copilot' && !configuredModel())) && !await pickSelection()) return;
    const kind=provider(), id=configuredModel(), epoch=revision;
    const current=()=>!disposed && vscode.workspace.isTrusted && epoch===revision && provider()===kind && configuredModel()===id;
    if (!current() || kind==='auto') return;
    const label=[providerLabel(),selection?.modelLabel ?? id].filter(Boolean).join(' · ');
    if (kind==='copilot') {
      const chat=(await vscode.lm.selectChatModels({vendor:'copilot',id})).find(item=>item.id===id);
      if (!chat || !current()) return;
      return {label,firstLabel:label,combined:label,complete:(prompt:string,signal:AbortSignal)=>completeCopilot(chat,prompt,signal,current,()=>{})};
    }
    // Only the Codex default uses two models. A pinned model stays pinned.
    const hybrid=kind==='codex' && !id;
    const first=hybrid?'gpt-6-luna':id;
    const followUp=hybrid?'gpt-6.3-astra':undefined;
    const executable=await bundledAiEngine(kind);
    const cli=kind==='claude' ? await createCliCallbackProvider({provider:kind,executable,model:first}) : undefined;
    if (!current()) return;
    const firstLabel=hybrid?'Codex · '+first:label;
    const combined=followUp?firstLabel+' → '+followUp:firstLabel;
    return {label:followUp?combined+' if needed':label,firstLabel,combined,
      complete:async(prompt:string,signal:AbortSignal,pass:number)=>{
        if (!current() || signal.aborted) throw new Error('AI selection changed');
        let response:string;
        if (cli) response=await cli.complete(prompt,signal);
        else {
          if (questions && questions.executable!==executable) closeQuestions();
          questions ??= createCodexQuestionSession(executable);
          const next=pass===1 && followUp;
          response=await questions.complete(next || first,hybrid && !next ? 'low' : undefined,prompt,signal);
        }
        if (!current()) throw new Error('AI selection changed');
        return response;
    }};
  }
  async function completeCopilot(selected:SavedModel,prompt:string,signal:AbortSignal,current:()=>boolean,onRequest:()=>void) {
    const cancellation = new vscode.CancellationTokenSource();
    let cancelled=false;
    let rejectWait!: (error: Error) => void;
    const interrupted = new Promise<never>((_, reject) => { rejectWait = reject; });
    const abort = () => { cancelled=true; cancellation.cancel(); rejectWait(new Error('Copilot request cancelled')); };
    signal.addEventListener('abort', abort, {once: true});
    const timeout = setTimeout(() => { cancelled=true; cancellation.cancel(); rejectWait(new Error('Callback request timed out')); }, 60_000);
    const check = () => { if (cancelled || signal.aborted || cancellation.token.isCancellationRequested || !current()) throw new Error('Copilot request cancelled'); };
    try { return await Promise.race([interrupted, (async () => {
      check(); const selectedModel = model?.id === selected.id && model.version === selected.version ? model :
        (await vscode.lm.selectChatModels({vendor: 'copilot', id: selected.id})).find(value => value.version === selected.version);
      check(); if (!selectedModel) throw new Error('Copilot model unavailable');
      const message = vscode.LanguageModelChatMessage.User(prompt), tokens = await selectedModel.countTokens(message, cancellation.token);
      check(); if (tokens > selectedModel.maxInputTokens - 1024) throw new Error('Callback context exceeds model input limit');
      onRequest();
      const response = await selectedModel.sendRequest([message], {}, cancellation.token); check(); let text = '';
      for await (const fragment of response.text) { check(); text += fragment; if (Buffer.byteLength(text) > 64 * 1024) throw new Error('Callback response too large'); }
      return text;
    })()]); } finally { clearTimeout(timeout); signal.removeEventListener('abort', abort); cancellation.dispose(); }
  }
  function setup() {
    if (controller || (!cliProvider && !savedModel) || !context.storageUri) return;
    const selected = cliProvider ? {id:configuredModel(),version:cliProvider.modelKey} : savedModel!;
    const selectedProvider=provider(), cacheKey = createHash('sha256').update(cliProvider?.modelKey ?? JSON.stringify([selected.id, selected.version])).digest('hex');
    controller = new CopilotCallbackController({cacheDir: path.join(context.storageUri.fsPath, 'copilot-callbacks', cacheKey),
      isCurrent: value => !disposed && enabled() && (workspace.copilotSnapshotCurrent ?? canAnalyze()) &&
        value.generation === workspace.generation && value.settingsKey === workspace.analysisKey && value.scopeRevision === revision &&
        provider() === selectedProvider && configuredModel() === selected.id,
      onProgress: value => {
        if (!activity.automatic) return;
        progress(value); status('analyzing');
      },
      onHints: (values, final) => {
        // The awaiting command publishes the final snapshot once, including
        // removals and results completed before a manual Stop.
        if (final || !activity.automatic) return;
        for (const hint of values) hints.set(hint.key, hint);
        project();
      },
      provider: cliProvider ? {modelKey:cliProvider.modelKey,complete:async(prompt,signal)=>{
        activity.requests++;status('analyzing');
        try {return await cliProvider!.complete(prompt,signal);}
        catch(error) {if(!signal.aborted)activity.error=error instanceof Error?error.message:'AI request failed';throw error;}
      }} : {modelKey: `copilot:${selected.id}:${selected.version}`, complete: async (prompt, signal) => {
        return completeCopilot(selected,prompt,signal,()=>enabled() && configuredModel()===selected.id,()=>{
          activity.requests++; status('analyzing');
        });
      }}});
  }
  async function analyzeAutomatically() {
    if (disposed || running || configuring || workspace.foreground === false) return;
    if (automaticPaused) { project(); return; }
    if (!enabled()) { project(); status('off'); return; }
    if (!canAnalyze()) { activity.automatic = true; status('waiting-for-saved-index'); return; }
    const epoch = revision, confirmedRevision = manualRevision, settledAtStart = settledCount, input = automaticKey();
    activity.error=undefined;
    const task = (async () => {
      const value = snapshot();
      if (!value.files.length) {
        hints.clear();
        Object.assign(activity, {total: 0, completed: 0, cacheHits: 0, remaining: 0, failures: 0, candidates: 0, notFound: 0, contextLimited: 0, excluded: 0, automatic: false});
        project(); completedAutomatic = input; status('ready'); return;
      }
      activity.automatic = true; status('restoring-cache');
      if (!await selectModel(value)) {
        if (epoch === revision && !disposed) { automaticPaused = true; activity.automatic = false; status(activity.state); }
        return;
      }
      if (epoch !== revision || disposed || automaticPaused) return;
      if (!canAnalyze() || input !== automaticKey()) { status('waiting-for-saved-index'); return; }
      setup(); if (!controller) throw new Error('AI storage is unavailable.');
      value.excludedCallsiteKeys = new Set(resolvedOverrides().filter(item => item.status === 'active').map(item => `${locationKey(item.site!.location)}:${item.site!.location.start}:${item.site!.location.end}`));
      const result = await controller.analyzeUnresolved(value, {reason: 'enabled', automatic: true});
      if (result.stale || input !== automaticKey()) {
        if (activity.automatic && !disposed) status('waiting-for-saved-index');
        return;
      }
      if (!result.stopped && !result.failures) hints.clear();
      for (const hint of result.hints) hints.set(hint.key, hint);
      progress(result); activity.automatic = false;
      if (result.failures) automaticPaused = true;
      project(); status(result.stopped ? 'stopped' : result.failures ? 'request-failed' : 'ready');
      if (!result.stopped && !result.failures) completedAutomatic = input;
    })();
    running = task;
    try { await task; }
    catch(error) { if (!disposed && epoch === revision) { activity.error=error instanceof Error?error.message:'AI request failed';automaticPaused = true; activity.automatic = false; status('request-failed'); } }
    finally {
      if (running === task) running = undefined;
      const missedUpdate = !automaticPaused && settledAtStart !== settledCount && canAnalyze() &&
        (activity.automatic || input !== automaticKey());
      if (!disposed && (epoch !== revision || confirmedRevision !== manualRevision || missedUpdate)) schedule();
    }
  }
  function schedule() {
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (activity.state === 'ready' && completedAutomatic === automaticKey()) return;
      void analyzeAutomatically().catch(() => status('request-failed'));
    }, 10);
  }
  async function siteFor(action: CallbackActionHandle) {
    if (!canAnalyze()) throw new Error('Save source changes and wait for basic navigation to be ready.');
    const confirmed=action.overrideKey&&resolvedOverrides().find(value=>value.record.key===action.overrideKey&&value.status==='active'&&
      `${locationKey(value.site!.location)}:${value.site!.location.start}:${value.site!.location.end}`===action.siteKey);
    const value = snapshot();
    if(confirmed)value.preferredTargetId=confirmed.target!.id;
    const owner = action.siteKey.replace(/:\d+:\d+$/, '');
    const file = value.files.find(f => fileKey(f) === owner);
    const covered = file && !file.context && value.files.some(f => f.context && f.uri === file.uri);
    const index = indexes().find(candidate => candidate.files.has(owner));
    const references = file && !covered && index ? file.references : [];
    const call = file && index && references.find(ref =>
      `${locationKey(ref.location)}:${ref.location.start}:${ref.location.end}` === action.siteKey &&
      isCallbackSite(file, ref, index, !!confirmed));
    const site = file && call && { key: action.siteKey, file, call, expression: call.inference?.expression ?? call.name };
    if (!site || value.generation !== workspace.generation || !canAnalyze()) throw new Error('This callback changed. Open its popup again.');
    return {site, snapshot: value, references};
  }
  function callbackSignatures(site: CallbackSite, references: CallbackSite['file']['references']) {
    const index=indexForSite(site);
    const members=references.filter(ref=>ref.member&&ref.location.start>=site.call.location.start&&ref.location.end<=site.call.location.end);
    const bindings = members.length ? members.flatMap(ref=>index.resolveReference(ref)) : index.resolveReference(site.call);
    const signatures = bindings.flatMap(symbol => symbol.signature ? [symbol.signature] : index.symbolsNamed(symbol.type?.name ?? '').filter(type => type.kind === 'type' && type.signature).map(type => type.signature!));
    return signatures.filter(value => value.parameters);
  }
  function compatibility(known: ReturnType<typeof callbackSignatures>, target: SymbolRecord): CallbackTargetChoice['compatibility'] {
    const actual = target.signature;
    if (!actual?.parameters || !known.length) return 'unknown';
    const builtin = (text: string) => /^(?:(?:unsigned|signed|long|short)\s*)*(?:void|char|int|float|double)?\**$/.test(text) && text.length > 0;
    const mismatch = (expected: NonNullable<SymbolRecord['signature']>) => expected.parameters!.length !== actual.parameters!.length || expected.variadic !== actual.variadic ||
      expected.parameters!.some((type, n) => builtin(type) && builtin(actual.parameters![n] ?? '') && type !== actual.parameters![n]) ||
      (!!expected.result && !!actual.result && builtin(expected.result) && builtin(actual.result) && expected.result !== actual.result);
    return known.every(mismatch) ? 'incompatible' : 'unknown';
  }
  const persist = (change: (next: CallbackOverrideStore) => void) => {
    const result = writing.then(async () => { const next = new CallbackOverrideStore(overrides.records()); change(next); await context.workspaceState.update(storageKey, next.records()); overrides = next; manualRevision++; controller?.invalidate(); suggestions.clear(); project(); });
    writing = result.catch(() => {}); return result;
  };
  const actions = {
    async search(action: CallbackActionHandle, query: string): Promise<CallbackTargetChoice[]> {
      const {site, references, snapshot} = await siteFor(action), text = query.trim().toLowerCase();
      const signatures = callbackSignatures(site, references);
      const reply = await workspace.navigate(indexForSite(site), { kind: 'functions', text, limit: 50 });
      if (!reply || !canAnalyze() || snapshot.generation !== workspace.generation) throw new Error('The index changed. Search again.');
      return reply.value.map(target => {
        const match = compatibility(signatures, target);
        return {id: target.id, name: target.name, location: target.location, compatibility: match,
          reason: match === 'incompatible' ? 'Function signature does not match the callback.' : undefined};
      });
    },
    async setTarget(action: CallbackActionHandle, targetId: string) {
      const {site, references} = await siteFor(action), index=indexForSite(site),target = index.symbol(targetId);
      if (!target || compatibility(callbackSignatures(site, references), target) === 'incompatible') throw new Error('Choose a compatible indexed function.');
      const existing = action.overrideKey ? overrides.records().find(value => value.key === action.overrideKey) : undefined;
      const original = existing ? resolvedOverrides().find(value => value.record.key === existing.key)?.original?.id : action.targetId;
      if (!original) throw new Error('Choose an AI candidate to replace.');
      const dependencies = [...(existing?.dependencies.map(value=>value.context??value.uri)??[]),
        ...(hints.get(action.siteKey)?.candidates.flatMap(value => value.evidence.map(locationKey)) ?? []),
        ...(suggestions.get(action.siteKey)?.result.candidates.filter(value=>value.targetId===targetId).flatMap(value=>value.evidence.map(locationKey))??[])];
      const record = makeCallbackOverride(index, site.call.location, original, targetId, dependencies), generation = workspace.generation;
      await persist(next => { if (generation !== workspace.generation || !canAnalyze()) throw new Error('The source changed. Choose the target again.'); if (existing) next.remove(existing.key); next.set(record); });
    },
    async removeOverride(action: CallbackActionHandle) { if (!action.overrideKey) throw new Error('No manual override selected.'); await persist(next => next.remove(action.overrideKey!)); },
    async analyze(action: CallbackActionHandle, recheck: boolean): Promise<CallbackActionResult> {
      if (!enabled()) throw new Error('Enable Smart Analysis: AI in Settings before requesting AI analysis.');
      if (running || configuring) throw new Error('Another callback analysis is running.');
      const startRevision = revision, startManualRevision = manualRevision, stoppedAtStart = stopSequence;
      const settledAtStart = settledCount, input = automaticKey();
      const task = (async () => {
        const {site, snapshot: value} = await siteFor(action);
        if(disposed||startRevision!==revision||startManualRevision!==manualRevision)throw new Error('The callback or selection changed during AI analysis.');
        if (!eligible(site.file.uri)) throw new Error('This callback is outside the configured Include and Exclude paths.');
        const epoch = revision, confirmedRevision = manualRevision;
        if (stoppedAtStart !== stopSequence || !await selectModel(value) || epoch !== revision ||
            confirmedRevision !== manualRevision || stoppedAtStart !== stopSequence) throw new Error('AI model selection cancelled.');
        setup(); if (!controller) throw new Error('AI storage is unavailable.');
        value.scopeRevision = revision;
        if(action.overrideKey)value.preferredTargetId=resolvedOverrides().find(value=>value.record.key===action.overrideKey)?.target?.id;
        const active = controller; activity.error = undefined; status('analyzing');
        const result = await active.analyzeSite(value, action.siteKey, {recheck}).catch(error => {
          if (!disposed && controller === active && epoch === revision && confirmedRevision === manualRevision && stoppedAtStart === stopSequence) {
            activity.error = error instanceof Error ? error.message : 'Callback analysis failed';
            status('request-failed');
          }
          throw error;
        });
        if (result.stale || epoch !== revision || confirmedRevision !== manualRevision || value.inputsCurrent?.() === false) {
          if (!disposed && activity.state === 'analyzing') status('waiting-for-saved-index');
          throw new Error('The callback or selection changed during AI analysis.');
        }
        if (result.failures) { activity.failures += result.failures; status('request-failed'); throw new Error('Copilot could not analyze this callback.'); }
        const hint = result.hints[0]; if (!hint) throw new Error('No current callback result is available.');
        if(!action.overrideKey){
          const previous=hints.get(hint.key);
          if(!previous)activity.completed++;
          activity.total=Math.max(activity.total,activity.completed);activity.remaining=Math.max(0,activity.total-activity.completed);
          activity.candidates+=hint.candidates.length-(previous?.candidates.length??0);
          activity.notFound+=Number(hint.status==='not-found')-Number(previous?.status==='not-found');
          activity.contextLimited+=Number(hint.contextLimited===true)-Number(previous?.contextLimited===true);
          hints.set(hint.key,hint);project();
        }
        activity.cacheHits += Number(hint.cached); status(result.stopped ? 'stopped' : 'ready');
        if (!action.overrideKey) return {hint};
        const selected = resolvedOverrides().find(value => value.record.key === action.overrideKey)?.target;
        const suggestionId = randomUUID(); suggestions.set(action.siteKey, {id: suggestionId, result: hint, manualRevision});
        return {hint, suggestionId, comparison: hint.candidates.some(value => value.targetId === selected?.id) ? 'agrees' as const : hint.candidates.length ? 'different' as const : 'insufficient' as const};
      })(); running = task;
      try { return await task; } finally {
        if (running === task) running = undefined;
        const missedUpdate = !automaticPaused && settledAtStart !== settledCount && canAnalyze() && input !== automaticKey();
        if (!disposed && (startRevision !== revision || startManualRevision !== manualRevision || missedUpdate)) schedule();
      }
    },
    async useSuggestion(action: CallbackActionHandle, suggestionId: string, targetId: string) {
      const saved = suggestions.get(action.siteKey);
      if (!saved || saved.id !== suggestionId || saved.manualRevision !== manualRevision || !saved.result.candidates.some(value => value.targetId === targetId)) throw new Error('The AI suggestion changed. Recheck this callback.');
      await actions.setTarget(action, targetId);
    },
    cancel(_action?: CallbackActionHandle) { stop(); }
  };
  async function command(recheck = false, action?: CallbackActionHandle) {
    if (!enabled()) { await vscode.window.showInformationMessage('Enable Smart Analysis: AI in Dynsight Settings to analyze unresolved callbacks automatically.'); return; }
    if (workspace.foreground === false) {
      await vscode.commands.executeCommand('dynsight.explorer.focus');
      if (!await workspace.waitForForeground()) return;
    }
    if (!action) { automaticPaused = false; await running?.catch(() => {}); await analyzeAutomatically(); return; }
    await actions.analyze(action, recheck);
  }
  const configureAi=async(enabling?:vscode.ConfigurationTarget)=>{
    if(configuring)return;
    const wasPaused=automaticPaused,wasEnabled=enabled();
    configuring=true;setupAbort?.abort();pickerCancellation?.cancel();stop('waiting-for-saved-index');automaticPaused=true;
    const turnOff=async()=>{selecting=true;try{await vscode.workspace.getConfiguration('dynsight').update('smartAnalysis.ai',false,enabling??vscode.ConfigurationTarget.Workspace);}finally{aiScope=inspectAi();selecting=false;}status('off');};
    try {
      await running?.catch(()=>{});
      if(disposed||wasEnabled&&!enabled())return;
      if(await pickSelection()){
        if(enabling)await context.workspaceState.update(sharedScopeKey,true);
        automaticPaused=false;return selection;
      }
      if(enabling)await turnOff();else automaticPaused=wasPaused;
    }catch(error){
      if(enabling)await turnOff();
      activity.error=error instanceof Error?error.message:'AI setup failed';status(enabled()?'request-failed':'off');
      await vscode.window.showErrorMessage(activity.error);
    }finally{configuring=false;if(!automaticPaused&&enabled())schedule();}
  };
  context.subscriptions.push(
    vscode.commands.registerCommand('dynsight.configureAi',()=>configureAi()),
    vscode.commands.registerCommand('dynsight.selectAiProvider',()=>configureAi()),
    vscode.commands.registerCommand('dynsight.analyzeCallbacksWithAI', (action?: CallbackActionHandle) => command(false, action)),
    vscode.commands.registerCommand('dynsight.reanalyzeCallbacksWithAI', (action?: CallbackActionHandle) => command(true, action)),
    vscode.commands.registerCommand('dynsight.selectAiModel',()=>configureAi()),
    vscode.commands.registerCommand('dynsight.stopAiAnalysis',()=>stop()),
    vscode.commands.registerCommand('dynsight.analyzeCallbacksWithCopilot', (action?: CallbackActionHandle) => command(false, action)),
    vscode.commands.registerCommand('dynsight.reanalyzeCallbacksWithCopilot', (action?: CallbackActionHandle) => command(true, action)),
    vscode.commands.registerCommand('dynsight.selectCopilotModel',()=>configureAi()),
    vscode.commands.registerCommand('dynsight.stopCopilotAnalysis', () => stop()),
    workspace.sourceChanged.event(() => {
      const pausedState = ['request-failed', 'model-unavailable'].includes(activity.state) ? activity.state : 'stopped';
      stop('waiting-for-saved-index'); hints.clear(); project(); if (automaticPaused) status(pausedState);
    }),
    workspace.settled.event(() => {
      settledCount++;
      // Settling an unchanged file or refocusing the same index needs no new
      // engine. A detail pass can change analysisVersion at the same generation.
      if (activity.state !== 'ready' || completedAutomatic !== automaticKey()) schedule();
    }),
    ...(workspace.foregroundChanged ? [workspace.foregroundChanged.event(active => {
      if (active) return;
      clearTimeout(timer);
      if (running) stop('waiting-for-saved-index');
    })] : []),
    vscode.workspace.onDidChangeConfiguration(event => {
      if (selecting) return;
      if(event.affectsConfiguration('dynsight.smartAnalysis.ai')) {
        const current=inspectAi(),changed=current.globalValue!==aiScope.globalValue||current.workspaceValue!==aiScope.workspaceValue;
        const target=current.workspaceValue!==aiScope.workspaceValue?vscode.ConfigurationTarget.Workspace:vscode.ConfigurationTarget.Global;
        aiScope=current;
        if(changed&&enabled()){void configureAi(target);return;}
        setupAbort?.abort();pickerCancellation?.cancel();
      }
      if (['copilotCallbacks', 'copilotModel', 'smartAnalysis.copilot', 'smartAnalysis.ai', 'smartAnalysis.provider', 'include', 'exclude'].some(key => event.affectsConfiguration(`dynsight.${key}`) || event.affectsConfiguration(`cRelation.${key}`))) {
        closeQuestions();
        automaticPaused = false;
        stop(enabled() ? 'waiting-for-saved-index' : 'off'); controller?.dispose(); controller = undefined; model = undefined; cliProvider=undefined; activity.error=undefined; hints.clear(); project(); schedule();
      }
    }),
    {dispose() { disposed = true;closeQuestions();setupAbort?.abort();pickerCancellation?.cancel();clearTimeout(timer); controller?.dispose(); }}
  );
  return {ready: workspace.ready.then(analyzeAutomatically), actions, questionProvider};
}
export type CallbackActions = ReturnType<typeof registerCopilotCallbacks>['actions'];
