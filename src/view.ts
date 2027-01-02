import * as vscode from 'vscode';
import { createHash, randomBytes } from 'node:crypto';
import { openContextGit, type ContextCommit, type ContextLine } from './context-git';
import type { FlowNode } from './context-flow';
import type { WorkspaceIndex } from './workspace';
import { FileAnalysis, GraphData, GraphNode, Location, SymbolRecord, fileKey, locationKey, symbolNameRank } from './model';
import { ViewState, nodePreviewId, canExpandNode, canPreviewSite, type JourneyStep, type SalguItem, type SymbolSearchResult } from './view-state';
import { analysisNotices } from './analysis-notices';
import type { CallbackActions } from './copilot-service';
import { highlightC, SyntaxToken } from './syntax';
import { matchSavedSymbol, readSlots, SavedBranch, SavedSlot, SavedSymbol, SlotViewOptions } from './relation-slots';
import type { NavigationQuery, NavigationResult } from './navigation-query';
import type { registerLinkMaps } from './link-map';

type GraphQuery = Extract<NavigationQuery, { kind: 'graph' }>;
type SlotRecall = { sequence: number; selectionRequest: number; editor?: vscode.TextEditor; selection?: vscode.Selection };
type SymbolSearchMatch = { symbol: SymbolRecord; index: WorkspaceIndex['index']; file: FileAnalysis };
const represents = (node: GraphNode, id: string) => node.symbolId === id ||
  (node.kind === 'function' && node.definitionCandidates?.some(candidate => candidate.id === id));

// VS Code can reopen the correct editor with its cursor reset when panels change.
function ensureSelection(editor: vscode.TextEditor, selection: vscode.Selection) {
  if (editor === vscode.window.activeTextEditor && !editor.selection.isEqual(selection)) editor.selection = selection;
}

function sourcePreview(text: string, { start, line, column }: Location, definition = false) {
  // Walk from the indexed offset so hovering never splits a whole source file.
  const lineStart = start - column, lines: string[] = [];
  const width = 512, skip = Math.max(0, column - width / 2);
  const read = (from: number, end: number, trim = 0) => {
    if (text[end - 1] === '\r') end--;
    const to = Math.min(end, from + trim + width);
    return (trim ? '…' : '') + text.slice(from + trim, to) + (to < end ? '…' : '');
  };
  let next = lineStart;
  const before = definition ? 0 : Math.min(3, line);
  while (next < text.length && lines.length < 7 - before) {
    const newline = text.indexOf('\n', next);
    lines.push(read(next, newline < 0 ? text.length : newline, next === lineStart ? skip : 0));
    if (newline < 0) break;
    next = newline + 1;
  }
  let previous = lineStart, firstLine = line;
  while (previous > 0 && lines.length < 7) {
    const end = previous - 1;
    previous = end ? text.lastIndexOf('\n', end - 1) + 1 : 0;
    lines.unshift(read(previous, end));
    firstLine--;
  }
  return { firstLine, line, column: skip ? column - skip + 1 : column, text: lines.join('\n') };
}

const panelAlignments: Partial<Record<ViewState['contextLayout'], string>> = {
  'combined-full-width': 'Justify', 'combined-center': 'Center',
  // Extend the bottom panel under the opposite sidebar to keep the named
  // sidebar full height, using native VS Code panel alignment commands.
  'combined-keep-left-sidebar': 'Right', 'combined-keep-right-sidebar': 'Left'
};

export class RelationView implements vscode.Disposable {
  state: ViewState = { slots: [], canGoBack: false, candidates: [], status: 'Open a C file and click a symbol name.', fileCount: 0,
    issues: [], mode: 'references', accessFilter: 'all', depth: 1, locked: false, skipInactive: true,
    calleeSort: 'name', contextLayout: 'combined', callGraphDirection: 'callers-left', includeFunctionArguments: false, analyzeCallbacks: true };
  readonly activity = new vscode.EventEmitter<string>();
  private windowFocused = vscode.window.state.focused;
  private webview?: vscode.WebviewView;
  private contextView?: vscode.WebviewView;
  private root?: { id: string; name: string; uri: string };
  private expanded: Record<string, number> = {};
  private locations = new Map<string, { location: Location; label: string }>();
  private nodes = new Map<string, GraphNode>();
  private selection?: string;
  private selectedNodeKey?: string;
  private callbackFocus?: { uri: string; offset: number; text: string };
  private contextChoices = new Map<string, string>();
  private choosingContext = false;
  private listener: vscode.Disposable;
  private preferences: vscode.Disposable;
  private diagnosticsListener: vscode.Disposable;
  private refreshTimer?: ReturnType<typeof setTimeout>;
  private refreshStarted = 0;
  private openingSource?: object;
  private lastEditor?: vscode.TextEditor;
  private lastSource?: string;
  private pendingHeader?: Promise<void>;
  private inactiveHeader?: vscode.TextEditorDecorationType;
  private pendingTrack?: 'selection' | 'dependencies';
  private pendingPin?: number;
  private syntaxCache?: { text: string; tokens: SyntaxToken[][] };
  private gitId = 0;
  private flowRequest?: { id:number; current:()=>boolean; nodes:FlowNode[] };
  private contextGit?: { controller: AbortController; source: ReturnType<typeof openContextGit>; hashes: Set<string> };
  private panelLayout = Promise.resolve();
  private graphSnapshot?: {
    key: string; root: GraphQuery['root']; index: WorkspaceIndex['index']; version: number; graph?: GraphData; maps?: ViewState['linkMaps'];
    options: SlotViewOptions; expanded: Record<string, number>;
  };
  private pendingGraph?: {
    key: string; index: WorkspaceIndex['index']; version: number; maps?: ViewState['linkMaps'];
    reply: Promise<{ value: NavigationResult<GraphQuery> } | undefined>;
  };
  private savedSlots: (SavedSlot | null)[];
  private slotActions = Promise.resolve();
  private treeActions = Promise.resolve();
  private expansionHistory: Record<string, number>[] = [];
  private historyContext?: { key: string; index?: WorkspaceIndex['index']; version?: number; maps?: ViewState['linkMaps'] };
  private selectionRequest = 0;
  private slotRecallRequest = 0;
  private symbolSearch?: { requestId: number; build?: string; matches: SymbolSearchMatch[] };
  private symbolSearchRevision?: string;
  private salguRequest?: { requestId: number; rootId: string; snapshot: RelationView['graphSnapshot']; locations: Location[] };
  private refreshRequest = 0;
  private disposed = false;
  constructor(private workspace: WorkspaceIndex, private extensionUri: vscode.Uri, private callbackActions?: CallbackActions,
    private storage?: Pick<vscode.Memento, 'get' | 'update'>, private linkMaps?: ReturnType<typeof registerLinkMaps>) {
    this.savedSlots = readSlots(storage?.get('relationSlots-v1'));
    this.slotSummaries();
    this.diagnosticsListener = workspace.diagnosticsChanged.event(() => {
      this.publishSymbolSearchIndex();
      if (!workspace.foreground) return;
      this.state.diagnostics = { ...workspace.diagnostics, status: this.editorStatus() };
      void this.webview?.webview.postMessage({ type: 'diagnostics', diagnostics: this.state.diagnostics });
    });
    this.readPreferences();
    this.preferences = vscode.workspace.onDidChangeConfiguration(event => {
      if (['enabled', 'automatic', 'codeGuide'].some(key => event.affectsConfiguration(`dynsight.salgu.${key}`))) this.publishMascotAvailability();
      const analysisChanged = ['include', 'exclude', 'analyzeCallbacks', 'smartAnalysis.macro'].some(key => event.affectsConfiguration(`dynsight.${key}`) || event.affectsConfiguration(`cRelation.${key}`));
      const graphOptionsChanged = event.affectsConfiguration('dynsight.calleeSort') || event.affectsConfiguration('dynsight.includeFunctionArguments');
      if (graphOptionsChanged || event.affectsConfiguration('dynsight.contextLayout') || analysisChanged) {
        if (graphOptionsChanged) this.slotRecallRequest++;
        const previousLayout = this.state.contextLayout;
        this.readPreferences();
        if (analysisChanged) {
          this.clearHistory();
          this.callbackFocus = undefined; this.state.callback = undefined;
          void this.trackOrRefresh(this.lastEditor, true);
        } else {
          void this.refresh();
        }
        if (previousLayout !== this.state.contextLayout) void this.applyPanelLayout(previousLayout);
        if (previousLayout !== 'separate' && this.state.contextLayout === 'separate') {
          void vscode.commands.executeCommand('dynsight.context.focus', { preserveFocus: true });
        }
      } else if (event.affectsConfiguration('dynsight.callGraphDirection')) {
        this.slotRecallRequest++;
        this.clearHistory(); this.readPreferences(); this.publish();
      }
    });
    this.listener = workspace.changed.event(() => {
      if(this.inactiveHeader && !workspace.headerContext) {
        this.inactiveHeader.dispose(); this.inactiveHeader=undefined;
      }
      this.publishSymbolSearchIndex();
      const mapChanged = this.linkMaps?.status !== this.state.linkMaps;
      const matchedIndexChanged = this.state.buildMatch && this.graphSnapshot &&
        (this.graphSnapshot.index !== this.index || this.graphSnapshot.version !== this.graphSnapshot.index.version);
      if (matchedIndexChanged || (mapChanged && (this.state.buildMatch || this.state.candidates.length))) {
        this.state.buildMatch = undefined;
        if (!this.state.locked) this.pendingTrack ??= 'dependencies';
      }
      // A stream of unrelated files must not keep resetting the first retry
      // once the selected file is available. Check unresolved dependencies
      // less often and keep ordinary refreshes debounced.
      if (!this.refreshTimer) this.refreshStarted = Date.now();
      else if (workspace.foreground && this.pendingTrack && this.lastEditor &&
          (this.pendingTrack === 'selection' || Date.now() - this.refreshStarted >= 750) &&
          (workspace.navigationPreview ?? workspace.basicIndex).files.has(this.lastEditor.document.uri.toString()) &&
          !workspace.isTyping(this.lastEditor.document.uri)) return;
      clearTimeout(this.refreshTimer);
      this.refreshTimer = undefined;
      if (!workspace.foreground) return;
      this.refreshTimer = setTimeout(() => {
        this.refreshTimer = undefined;
        // A status-only change (e.g. a cache save) must not supersede a
        // user pin. A new editor selection or index revision still can.
        if (this.pendingPin === this.selectionRequest && this.displayedGraph()) return;
        if (this.pendingTrack) void this.trackOrRefresh(this.lastEditor);
        else void this.refresh();
      }, 70);
    });
  }
  private readPreferences() {
    const config = vscode.workspace.getConfiguration('dynsight');
    this.state.calleeSort = config.get('calleeSort') === 'source' ? 'source' : 'name';
    const layout = config.get('contextLayout');
    this.state.contextLayout = layout === 'separate' || (typeof layout === 'string' && Object.hasOwn(panelAlignments, layout)) ? layout as ViewState['contextLayout'] : 'combined';
    this.state.callGraphDirection = config.get('callGraphDirection') === 'callees-left' ? 'callees-left' : 'callers-left';
    this.state.includeFunctionArguments = config.get('includeFunctionArguments') === true;
    this.state.analyzeCallbacks = this.workspace.analyzeCallbacks;
  }
  private applyPanelLayout(previousLayout?: ViewState['contextLayout']) {
    const layout = this.state.contextLayout, alignment = panelAlignments[layout];
    this.panelLayout = this.panelLayout.then(async () => {
      if (this.state.contextLayout !== layout) return;
      if (alignment) {
        await vscode.commands.executeCommand('workbench.action.positionPanelBottom');
        if (this.state.contextLayout === layout) await vscode.commands.executeCommand(`workbench.action.alignPanel${alignment}`);
      } else if (previousLayout && panelAlignments[previousLayout]) await vscode.commands.executeCommand('workbench.action.alignPanelCenter');
    }).catch(error => { void vscode.window.showErrorMessage(`Dynsight: Could not change panel layout: ${String(error)}`); });
    return this.panelLayout;
  }
  resolveWebviewView(view: vscode.WebviewView, contextOnly = false) {
    if (contextOnly) this.contextView = view; else this.webview = view;
    const assets = vscode.Uri.joinPath(this.extensionUri, 'dist');
    view.webview.options = { enableScripts: true, localResourceRoots: [assets] };
    const css = view.webview.asWebviewUri(vscode.Uri.joinPath(assets, 'webview.css'));
    const js = view.webview.asWebviewUri(vscode.Uri.joinPath(assets, 'webview.js'));
    let panel = 0, request = 0, ready = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const current = () => !this.disposed && (contextOnly ? this.contextView : this.webview) === view;
    const load = (failed = false) => {
      ready = false;
      if (!contextOnly) this.salguRequest = undefined;
      const nonce = randomBytes(18).toString('hex');
      const content = failed
        ? `<p role="alert">Dynsight could not load the panel.</p><button id="retry">Retry</button>
           <script nonce="${nonce}">const api = acquireVsCodeApi();
             document.getElementById('retry').onclick = () => api.postMessage({ type: 'retryPanel', panel: document.body.dataset.panel });
           </script>`
        : `<div id="loading" role="status">Loading Dynsight…</div><div id="app"></div><script nonce="${nonce}" src="${js}"></script>`;
      view.webview.html = `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
        <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${view.webview.cspSource}; style-src ${view.webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';">
        ${failed ? '' : `<link rel="stylesheet" href="${css}">`}<title>Dynsight</title></head>
        <body data-view="${contextOnly ? 'context' : 'relation'}" data-panel="${++panel}">${content}</body></html>`;
    };
    // Check only on startup and reveal. A slow or missing script gets one fresh document.
    const waitForPanel = (retried = false) => {
      timer = setTimeout(() => {
        if (!current() || !view.visible) return;
        if (retried) { load(true); return; }
        load();
        waitForPanel(true);
      }, 5000);
    };
    const checkPanel = () => {
      clearTimeout(timer);
      if (!view.visible) return;
      if (ready) void view.webview.postMessage({ type: 'checkPanel', request: ++request });
      else load();
      waitForPanel();
    };
    view.webview.onDidReceiveMessage(message => {
      if (!current()) return;
      if (message?.type === 'ready' || message?.type === 'panelStatus' || message?.type === 'retryPanel') {
        if (contextOnly || message.panel !== String(panel)) return;
        if (message.type === 'retryPanel') { checkPanel(); return; }
        if (message.type === 'panelStatus') {
          if (message.request === request) clearTimeout(timer);
          return;
        }
        ready = true;
        clearTimeout(timer);
      }
      void this.handleMessage(message).catch(error => vscode.window.showErrorMessage(`Dynsight: ${String(error)}`));
    });
    view.onDidDispose(() => {
      clearTimeout(timer);
      if (contextOnly && this.contextView === view) this.contextView = undefined;
      if (!contextOnly && this.webview === view) { this.webview = undefined; this.symbolSearch = undefined; this.updateForeground(); }
    });
    load();
    if (!contextOnly) {
      if (view.visible) waitForPanel();
      view.onDidChangeVisibility(() => {
        if (!current()) return;
        checkPanel();
        this.updateForeground();
      });
      this.updateForeground();
      this.publish(); void this.applyPanelLayout();
    }
  }
  setWindowFocused(focused: boolean) {
    if (this.windowFocused === focused) return;
    this.windowFocused = focused;
    this.updateForeground();
  }
  private updateForeground() {
    const active = this.webview?.visible === true && this.windowFocused;
    const resumed = active && !this.workspace.foreground;
    this.workspace.setForeground(active);
    if (!active) { this.selectionRequest++; this.refreshRequest++; this.pendingGraph = undefined; }
    if (resumed) void this.trackOrRefresh(vscode.window.activeTextEditor);
    this.publishSymbolSearchIndex();
    this.publishMascotAvailability();
  }
  private publishSymbolSearchIndex(force = false) {
    const view = this.webview;
    if (!view) return;
    const { foreground: active, basicReady } = this.workspace;
    const index = this.searchIndex, basicIndex = this.basicSearchIndex;
    const revision = `${active}:${!!this.workspace.navigationPreview}:${basicReady}:${index === basicIndex}:${index.version}:${basicIndex.version}`;
    if (!force && revision === this.symbolSearchRevision) return;
    this.symbolSearchRevision = revision;
    void view.webview.postMessage({ type: 'symbolSearchIndex', active });
  }
  private salguSettings() {
    const config = vscode.workspace.getConfiguration('dynsight');
    return { enabled: config.get('salgu.enabled', true), automatic: config.get('salgu.automatic', true), guide: config.get('salgu.codeGuide', true) };
  }
  publishMascotAvailability() {
    const view = this.webview;
    const { enabled, automatic, guide } = this.salguSettings();
    const available = !!view?.visible && this.windowFocused;
    if (!available || !guide) this.salguRequest = undefined;
    void view?.webview.postMessage({ type: 'mascotAvailability', available, enabled, automatic, guide });
  }
  private currentSalguRoot(request: NonNullable<RelationView['salguRequest']>) {
    const { rootId, snapshot } = request, { guide } = this.salguSettings();
    if (!guide || this.disposed || !this.workspace.foreground || !this.webview?.visible || !this.windowFocused ||
        !snapshot?.graph || snapshot !== this.graphSnapshot || snapshot.graph !== this.state.graph ||
        snapshot.index !== this.index || snapshot.version !== snapshot.index.version || snapshot.maps !== this.linkMaps?.status ||
        snapshot.graph.root.symbolId !== rootId || this.root?.id !== rootId) return;
    return this.root;
  }
  private async salguMessage(m: Record<string, unknown>) {
    const { requestId, rootId, question } = m, view = this.webview;
    if (!view || typeof requestId !== 'number' || !Number.isSafeInteger(requestId) || typeof rootId !== 'string') return;
    const result = { type: 'salguResult', requestId, rootId, items: [] as SalguItem[], truncated: false };
    const unavailable = () => view.webview.postMessage({ ...result, unavailable: true });
    if (m.type === 'salguOpen') {
      const previous = this.salguRequest;
      if (!previous || previous.requestId !== requestId || previous.rootId !== rootId || !this.currentSalguRoot(previous) ||
          typeof m.index !== 'number' || !Number.isSafeInteger(m.index) || !previous.locations[m.index]) return unavailable();
      return this.openSource(previous.locations[m.index]);
    }
    const snapshot = this.graphSnapshot;
    const request = { requestId, rootId, snapshot, locations: [] as Location[] };
    this.salguRequest = request;
    const root = this.currentSalguRoot(request), kind = snapshot?.graph?.root.kind;
    const calls = question === 'callers' || question === 'callees';
    const access = question === 'read' || question === 'write';
    if (!root || !snapshot || !(question === 'references' || (calls && kind === 'function') || (access && kind === 'variable'))) return unavailable();
    const reply = await this.queryWithMap(snapshot.index, { kind: 'salgu', id: rootId, mode: calls ? question : 'references',
      filter: access ? question : 'all', sort: this.state.calleeSort });
    if (this.disposed || this.webview !== view || this.salguRequest !== request) return;
    if (!reply || !this.currentSalguRoot(request)) return unavailable();
    result.truncated = reply.value.truncated;
    for (const { name, location, candidate } of reply.value.items) {
      request.locations.push(location);
      result.items.push({ name, path: vscode.workspace.asRelativePath(vscode.Uri.parse(location.uri)), line: location.line + 1, candidate });
    }
    return view.webview.postMessage(result);
  }
  private get searchIndex() { return this.workspace.navigationPreview ?? this.workspace.index; }
  private get basicSearchIndex() { return this.workspace.navigationPreview ?? this.workspace.basicIndex; }
  private navigationFor(uri: string) {
    const focused=this.workspace.headerContext;
    if(focused?.uri===uri)return focused.index;
    const preview = this.workspace.navigationPreview;
    return preview?.files.has(uri) ? preview : this.workspace.indexFor(uri);
  }
  private get index() { const uri = this.root?.uri ?? this.lastEditor?.document.uri.toString(); return uri ? this.navigationFor(uri) : this.searchIndex; }
  private contextKey(uri: string, index = this.index) { const key = this.contextChoices.get(uri); return key && index.files.has(key) ? key : uri; }
  private async chooseContext(editor: vscode.TextEditor, files: FileAnalysis[]) {
    if (this.choosingContext) return;
    this.choosingContext = true;
    try {
      const selected = await vscode.window.showQuickPick(files.map((file, n) => {
        const unit = this.workspace.buildProfile?.units.find(unit => unit.id === file.context?.unitId);
        return {label:unit ? vscode.workspace.asRelativePath(vscode.Uri.parse(unit.sourceUri)) : `Source context ${n+1}`, description:`Header variant ${n+1}`, key:fileKey(file)};
      }), {title:'Select the source file that includes this header'});
      if (selected && this.lastEditor === editor) { this.contextChoices.set(editor.document.uri.toString(), selected.key); await this.track(editor, true); }
    } finally { this.choosingContext = false; }
  }
  private async query<Q extends NavigationQuery>(index: WorkspaceIndex['index'], operation: Q) {
    try { return await this.workspace.navigate(index, operation); }
    catch (error) { console.warn('Dynsight navigation query failed', error); return undefined; }
  }
  private editorStatus() {
    let status = this.workspace.navigationPreview ? 'Preview · Definitions and direct calls · Detailed analysis…' : this.workspace.status;
    const activeUri = this.lastEditor?.document.uri.toString();
    if (activeUri) {
      const header=this.workspace.headerContext;
      if(header?.uri===activeUri) {
        const count=header.index.contextsAt(activeUri)[0]?.context?.headerVisits??1;
        return status+' · Header context · '+vscode.workspace.asRelativePath(vscode.Uri.parse(header.source))+
          (count>1?' · Active in any of '+count+' inclusions':'');
      }
      if (this.workspace.isAdditional?.(activeUri)) return status+' · Local addition (separate relations)';
      const linked = this.workspace.isLinkedSource?.(activeUri);
      const membership = this.workspace.buildProfile && this.workspace.buildMembership(activeUri);
      if (membership === 'unknown' || membership === 'excluded')
        status += ' · Basic navigation: build membership ' + membership;
      else {
        if (linked) status += ' · Linked via MAP';
        else if (this.workspace.isBuildDependency?.(activeUri)) status += ' · Build input via MAP + .d';
        if (membership && !this.workspace.skipInactive) status += ' · All preprocessing branches shown';
      }
    }
    return status;
  }
  private async trackOrRefresh(editor: vscode.TextEditor | undefined, explicit = false) {
    const tracking = this.track(editor, explicit), owner = this.selectionRequest;
    // An older request must not clear the retry timer for a newer selection.
    if (!await tracking && owner === this.selectionRequest && !this.refreshTimer) await this.refresh();
  }
  private async followHeader(editor:vscode.TextEditor,source:string) {
    const uri=editor.document.uri.toString(),version=editor.document.version;
    const index=await this.workspace.focusHeader(source,uri);
    if(!index || this.disposed || editor!==this.lastEditor || editor.document.version!==version ||
       this.workspace.headerContext?.index!==index)return;
    const file=index.contextsAt(uri)[0];
    this.contextChoices.set(uri,fileKey(file));
    this.inactiveHeader=vscode.window.createTextEditorDecorationType({opacity:'0.48'});
    editor.setDecorations(this.inactiveHeader,(file.inactive??[]).map(({start,end})=>
      new vscode.Range(editor.document.positionAt(start),editor.document.positionAt(end))));
    this.state.status=this.editorStatus();
    this.publish();
  }
  async track(editor: vscode.TextEditor | undefined, explicit = false) {
    const tracking = !this.state.locked && (!this.openingSource || explicit);
    const request = tracking ? ++this.selectionRequest : this.selectionRequest;
    if (this.disposed || !this.workspace.foreground || !editor || !/\.[ch]$/i.test(editor.document.uri.path)) return false;
    const switched = this.lastEditor?.document.uri.toString() !== editor.document.uri.toString();
    this.lastEditor = editor;
    // A blank line, a pinned root or an unchanged selection can bypass refresh.
    if (switched) {
      this.inactiveHeader?.dispose(); this.inactiveHeader=undefined;
      this.workspace.clearActiveHeader?.();
      this.pendingHeader=undefined;
      if(editor.document.uri.scheme!=='file')this.lastSource=undefined;
      else if(/\.c$/i.test(editor.document.uri.path))this.lastSource=editor.document.uri.toString();
      else if(this.lastSource && this.workspace.buildProfile?.observed)
        this.pendingHeader=this.followHeader(editor,this.lastSource);
      const previous = this.state.status;
      this.state.status = this.editorStatus();
      if (this.state.diagnostics) this.state.diagnostics = { ...this.state.diagnostics, status: this.state.status };
      if (previous !== this.state.status) this.publish();
    }
    if (!tracking) return false;
    if(this.pendingHeader) {
      await this.pendingHeader;
      if(editor!==this.lastEditor || request!==this.selectionRequest || this.disposed)return false;
    }
    if (this.workspace.isTyping(editor.document.uri)) {
      // Selection events also fire on each keystroke. The parsed revision
      // triggers the normal pending selection refresh.
      this.pendingTrack = 'selection';
      return false;
    }
    this.pendingTrack = undefined;
    const position = editor.selection.isEmpty ? editor.selection.active : editor.selection.start;
    const word = editor.document.getWordRangeAtPosition(position, /[A-Za-z_][A-Za-z0-9_]*/);
    if (!word) return false;
    const uri = editor.document.uri.toString(), offset = editor.document.offsetAt(word.start), index = this.navigationFor(uri);
    const contexts = index.contextsAt(uri);
    if (!contexts.length) { this.pendingTrack = 'selection'; return false; }
    if (contexts.length > 1 && this.contextKey(uri, index) === uri) { void this.chooseContext(editor, contexts); return false; }
    const finish = this.workspace.beginEditorNavigation();
    try { return await this.followSelection(editor, position, offset, index, request); }
    finally { finish?.(); }
  }
  private async followSelection(editor: vscode.TextEditor, position: vscode.Position, offset: number, index: WorkspaceIndex['index'], request: number) {
    const uri = editor.document.uri.toString();
    const documentVersion = editor.document.version, version = index.version;
    this.pendingTrack = 'selection';
    const reply = await this.query(index, { kind: 'selection', uri, key: this.contextKey(uri, index), offset });
    const maps = this.linkMaps?.status;
    const match = reply && !reply.value.callback && reply.value.candidates.length > 1
      ? await this.linkMaps?.match(uri, reply.value.candidates) : undefined;
    const currentPosition = editor.selection.isEmpty ? editor.selection.active : editor.selection.start;
    if (!reply || maps !== this.linkMaps?.status || request !== this.selectionRequest || this.disposed || !this.workspace.foreground || this.state.locked ||
      this.navigationFor(uri) !== index || index.version !== version || documentVersion !== editor.document.version ||
      editor.document.offsetAt(currentPosition) !== editor.document.offsetAt(position)) return false;
    const { callback: foundCallback, callbackText, candidates, selectedType } = reply.value;
    // A call may initially resolve to a prototype or the first of several
    // definitions. Recheck it while the next files arrive, including edits
    // that publish direct references ahead of the saved analysis.
    const symbol = match?.symbol ?? candidates[0];
    const provisional = (this.workspace.navigationPreview || this.workspace.savedBasicReady === false) &&
      (!symbol?.definition || symbol.location.uri !== uri || symbol.location.start !== offset);
    const recheck = selectedType || provisional ? 'dependencies' : undefined;
    this.pendingTrack = recheck;
    const callback = this.state.analyzeCallbacks || foundCallback?.targets.length ? foundCallback : undefined;
    if (callback && callbackText !== undefined) {
      if (this.callbackFocus?.uri === uri && this.callbackFocus.offset === offset && this.state.callback) return false;
      this.activity.fire('callback-selection');
      this.callbackFocus = { uri, offset, text: callbackText };
      this.root = undefined; this.selection = undefined; this.selectedNodeKey = undefined; this.expanded = {};
      this.state.buildMatch = undefined;
      this.state.graph = undefined; this.state.candidates = []; await this.refresh(true, callback); return true;
    }
    if (!candidates.length) {
      this.pendingTrack = 'dependencies';
      if (!selectedType) return false;
      this.state.unresolvedType = selectedType;
      await this.showCandidates([]);
      return true;
    }
    if (!match?.symbol && candidates.length > 1) {
      await this.showCandidates(candidates, match?.message); return true;
    }
    // Cursor movement inside an unchanged symbol must not resend a large graph to WSL.
    if (!match?.symbol && this.root?.id === symbol.id && this.currentGraph() && !this.state.buildMatch) return false;
    if (!match?.symbol) this.activity.fire('editor-selection');
    // A resolved name is not yet a displayed graph. A MAP change or a stale
    // graph reply must still leave this selection eligible for the first retry.
    this.pendingTrack = 'selection';
    const update = this.setRoot(symbol, match?.message);
    const owner = this.selectionRequest;
    await update;
    if (owner === this.selectionRequest && this.currentGraph()) this.pendingTrack = recheck;
    return true;
  }
  setEvidence(links: ViewState['evidence']) {
    if (!links?.length && !this.state.evidence) return;
    this.state.evidence = links?.length ? links : undefined;
    this.publish();
  }
  evidenceFollower() {
    const request=this.selectionRequest, context=this.state.context, locked=this.state.locked;
    return (key:number) => {
      if (!locked && request===this.selectionRequest && context===this.state.context)
        return this.focusEvidence(key,false);
    };
  }
  async focusEvidence(key:number, open:boolean) {
    const link=this.state.evidence?.find(item=>item.key===key);
    if (!link || this.disposed || !this.workspace.foreground) return;
    const {location,symbol}=link, index=this.navigationFor(location.uri), version=index.version;
    const current=()=>!this.disposed && this.workspace.foreground && !this.state.locked &&
      this.state.evidence?.includes(link) && this.navigationFor(location.uri)===index && index.version===version;
    if (open && !await this.openSource(location)) return;
    if (!current()) return;
    if (symbol) {
      const request=this.selectionRequest, context=this.state.context;
      const target=(await this.query(index,{kind:'symbol',id:symbol}))?.value;
      if (request!==this.selectionRequest || context!==this.state.context || !current() || !target?.definition ||
          target.location.uri!==location.uri || target.location.context!==location.context) return;
      const render=this.setRoot(target);
      const owner=this.selectionRequest;
      await render;
      if (!current() || owner!==this.selectionRequest || this.state.graph?.root.symbolId!==symbol) return;
    } else if (!open || this.index!==index) return;
    this.preview('evidence:'+key,{location,label:link.role+' · '+link.file});
    this.publish(true);
  }
  private showCandidates(candidates: SymbolRecord[], evidence?: string) {
    this.state.buildMatch = evidence;
    this.root = undefined; this.selection = undefined; this.selectedNodeKey = undefined; this.expanded = {};
    this.callbackFocus = undefined; this.state.callback = undefined;
    this.state.graph = undefined; this.clearContext();
    this.state.candidates = candidates; return this.refresh();
  }
  private setRoot(symbol: SymbolRecord, evidence?: string) {
    return this.showRoot({ id: symbol.id, name: symbol.name, uri: symbol.location.uri }, evidence);
  }
  private showRoot(root: GraphQuery['root'], evidence?: string) {
    this.state.buildMatch = evidence;
    this.selectionRequest++;
    this.callbackFocus = undefined; this.state.callback = undefined;
    if (root.id !== this.root?.id) this.expanded = {};
    this.root = root;
    this.state.candidates = []; return this.refresh();
  }
  async refresh(publish = true, selectedCallback?: ViewState['callback']) {
    clearTimeout(this.refreshTimer); this.refreshTimer = undefined;
    const request = ++this.refreshRequest;
    if (this.disposed || !this.workspace.foreground) return;
    const index = this.index, version = index.version, files = [...index.files.values()];
    const maps = this.linkMaps?.status;
    const current = () => request === this.refreshRequest && !this.disposed && this.workspace.foreground && this.index === index && index.version === version && maps === this.linkMaps?.status;
    this.state.status = this.editorStatus();
    this.state.diagnostics = { ...this.workspace.diagnostics, status: this.state.status };
    if (this.root || this.callbackFocus || this.state.candidates.length) this.state.unresolvedType = undefined;
    this.state.skipInactive = this.workspace.skipInactive;
    this.state.buildStatus = this.workspace.buildStatus && { ...this.workspace.buildStatus, selected: !!this.workspace.buildProfile };
    this.state.fileCount = new Set(files.map(file=>file.uri)).size;
    this.state.callbackDiagnostics = files.flatMap(file => file.callbackDiagnostics ?? []).slice(0, 64);
    const notices = analysisNotices(files, uri => vscode.workspace.asRelativePath(vscode.Uri.parse(uri)),
      this.workspace.buildMembershipUnknown && this.state.buildStatus?.state === 'partial' ? this.state.buildStatus.label : undefined,
      this.workspace.failures, maps?.compiledSources ?
        uri => this.workspace.isLinkedSource?.(uri) || this.workspace.isBuildDependency?.(uri) : undefined);
    this.state.inputNotices = notices.inputNotices;
    this.state.noticeCounts = notices.noticeCounts;
    this.state.noticeLimits = notices.limits;
    this.state.issues = notices.issues;
    this.state.issueCount = notices.issueCount;
    if (this.root) {
      const root = this.root, previous = this.graphSnapshot, options = this.slotOptions();
      const operation = this.graphQuery(root, options, { ...this.expanded });
      const key = JSON.stringify(operation);
      if (previous?.key === key && previous.index === index && previous.version === version && previous.maps === maps) this.state.graph = previous.graph;
      else {
        let pending = this.pendingGraph;
        if (pending?.key !== key || pending.index !== index || pending.version !== version || pending.maps !== maps) {
          pending = { key, index, version, maps, reply: this.queryWithMap(index, operation) };
          this.pendingGraph = pending;
        }
        const reply = await pending.reply;
        if (this.pendingGraph === pending) this.pendingGraph = undefined;
        if (!current()) return;
        if (!reply && previous?.maps === maps) { if (publish) this.publish(); return; }
        // A failed request cannot carry the previous MAP's graph into a new build.
        const { symbol, graph } = reply?.value ?? {};
        if (symbol && symbol.id !== root.id) {
          this.root = { ...root, id: symbol.id };
          this.expanded = {};
          operation.expanded = {};
        }
        // Keep the selection with the visible graph until its replacement
        // arrives. Other actions may publish the toolbar in the meantime.
        if (previous?.root.id !== this.root.id) {
          this.selection = this.root.id;
          this.selectedNodeKey = undefined;
        }
        this.state.graph = graph;
        this.graphSnapshot = reply && { key: JSON.stringify(this.graphQuery(this.root, options, operation.expanded)), root: this.root, index, version, graph, maps,
          options, expanded: operation.expanded };
        if (!symbol) this.clearContext();
      }
    } else this.graphSnapshot = undefined;
    this.state.linkMaps = maps;
    if (this.callbackFocus) {
      const focus = this.callbackFocus;
      const reply = selectedCallback ? undefined : await this.query(index, { kind: 'selection', uri: focus.uri, key: this.contextKey(focus.uri, index), offset: focus.offset });
      if (!current()) return;
      if (!selectedCallback && !reply) { if (publish) this.publish(); return; }
      this.state.callback = selectedCallback ?? (reply?.value.callbackText === focus.text ? reply?.value.callback : undefined);
    }
    this.locations.clear(); this.nodes.clear();
    if (this.callbackFocus) {
      if (this.state.callback) {
        this.selection = `callback:${this.callbackFocus.uri}@${this.state.callback.location.start}`;
        this.locations.set(this.selection, { location: this.state.callback.location, label: `Callback · ${this.state.callback.expression}` });
      }
    }
    const visit = (node: GraphNode) => {
      this.nodes.set(node.key, node);
      if (node.symbolId) this.locations.set(node.symbolId, { location: node.location, label: node.name });
      for (const definition of node.definitionCandidates ?? []) this.locations.set(definition.id, { location: definition.location,
        label: node.kind === 'function' ? node.name : `Macro definition · ${node.name}` });
      for (const site of node.sites) {
        this.locations.set(site.id, { location: site.location, label: `${site.name} · ${site.argument ? `Function argument #${site.argument.position} via ${site.argument.callee}` : site.callKind === 'registered' && site.kind === 'reference' ? 'Registration' : site.kind}` });
        site.inference?.evidence.forEach((frame, i) => this.locations.set(site.id + ':evidence:' + i, { location: frame.location, label: frame.reason }));
      }
      node.children.forEach(visit);
    };
    if (this.state.graph) visit(this.state.graph.root);
    this.state.graph?.callers?.forEach(visit);
    const historyKey = JSON.stringify(this.root ? this.graphQuery(this.root, this.slotOptions(), {}) : null), snapshot = this.graphSnapshot;
    const sameContext = this.historyContext?.key === historyKey && snapshot?.index === this.historyContext.index &&
      snapshot?.version === this.historyContext.version && snapshot?.maps === this.historyContext.maps;
    if (!sameContext) {
      this.state.sourceRevision = (this.state.sourceRevision ?? 0) + 1;
      this.clearHistory();
      this.state.journey = undefined;
      this.state.journeyIndex = undefined;
    }
    this.historyContext = { key: historyKey, index: snapshot?.index, version: snapshot?.version, maps: snapshot?.maps };
    if (this.selectedNodeKey && !this.nodes.has(this.selectedNodeKey)) this.selectedNodeKey = undefined;
    if (this.selection && this.locations.has(this.selection)) this.preview(this.selection);
    else if (!sameContext || !this.state.context || !this.state.graph) {
      if (this.state.graph?.root.symbolId) { this.selection = this.state.graph.root.symbolId; this.preview(this.selection); }
      else this.clearContext();
    }
    if (publish) this.publish();
  }
  private recordJourney(node: GraphNode, selectedId?: string) {
    const target = node.definition && !node.definitionCandidates?.length ? undefined : selectedId;
    const journey = this.state.journey ?? [], last = journey.at(-1);
    const path: JourneyStep[] = [];
    // Keys encode each path component, including direction and repeated symbols.
    let current: GraphNode | undefined = node;
    while (current && current.key !== last?.key) {
      // A function path can cross callback references and end at a declaration.
      if (current.kind !== 'function') return;
      const definition = current.definitionCandidates?.length ? undefined : current.symbolId;
      const id = current === node && target ? target : definition ?? nodePreviewId(current);
      const selected = id && this.locations.get(id);
      if (!id || !selected) return;
      path.unshift({ key: current.key, name: current.name, id, location: selected.location });
      if (current.key === 'root' || last?.key.startsWith(current.key + '/')) break;
      current = this.nodes.get(current.key.slice(0, current.key.lastIndexOf('/')));
    }
    if (!last && path.length < 2) return;
    if (last?.key === node.key && target) {
      const selected = this.locations.get(target);
      if (selected) Object.assign(last, { id: target, location: selected.location });
    }
    this.state.journey = journey.concat(path).slice(-100);
    this.state.journeyIndex = this.state.journey.length - 1;
  }
  private clearContext() {
    this.flowRequest = undefined;
    this.contextGit?.controller.abort();
    this.contextGit = undefined;
    this.state.context = undefined;
  }
  private preview(id: string, selected = this.locations.get(id)) {
    const file = selected && this.index.fileAt(selected.location.uri, selected.location.context);
    if (!selected || !file) { this.clearContext(); return; }
    const lines = file.text.split('\n');
    const firstLine = Math.max(0, selected.location.line - 80);
    const previous = this.state.context?.location;
    if (previous && (this.syntaxCache?.text !== file.text || previous.uri !== selected.location.uri ||
        previous.context !== selected.location.context || previous.start !== selected.location.start)) this.clearContext();
    if (this.syntaxCache?.text !== file.text) this.syntaxCache = { text: file.text, tokens: highlightC(file.text) };
    this.selection = id;
    this.state.context = { ...selected, revision:this.state.sourceRevision, gitId: this.state.context?.gitId ?? ++this.gitId, text: lines.slice(firstLine, selected.location.line + 121).join('\n'), firstLine,
      tokens: this.syntaxCache.tokens.slice(firstLine, selected.location.line + 121),
      path: vscode.workspace.asRelativePath(vscode.Uri.parse(selected.location.uri)) };
  }
  private publish(revealContext = false) {
    if (!this.workspace.foreground) return;
    if (this.state.diagnostics) this.state.diagnostics.navigation = this.workspace.navigationDiagnostics;
    const snapshot = this.graphSnapshot;
    if (this.salguRequest && this.salguRequest.snapshot !== snapshot) {
      const { requestId, rootId } = this.salguRequest;
      this.salguRequest = undefined;
      void this.webview?.webview.postMessage({ type: 'salguResult', requestId, rootId, items: [], truncated: false, unavailable: true });
    }
    if (snapshot?.graph && snapshot.graph === this.state.graph) snapshot.options.callGraphDirection = this.state.callGraphDirection;
    const selected = this.selectedNodeKey && this.nodes.get(this.selectedNodeKey);
    this.state.selectedNodeKey = selected && this.selection && represents(selected, this.selection) ? selected.key : undefined;
    void this.webview?.webview.postMessage({ type: 'state', state: this.state, revealContext });
    void this.contextView?.webview.postMessage({ type: 'context', context: this.state.context, revealContext });
  }
  private displayedGraph() {
    const snapshot = this.graphSnapshot;
    if (snapshot?.graph && snapshot.graph === this.state.graph && snapshot.graph.root.symbolId === snapshot.root.id &&
        snapshot.index === this.navigationFor(snapshot.root.uri) && snapshot.version === snapshot.index.version && snapshot.maps === this.linkMaps?.status)
      return snapshot;
  }
  private currentGraph() {
    const snapshot = this.displayedGraph();
    return snapshot?.root.id === this.root?.id && snapshot?.index === this.index ? snapshot : undefined;
  }
  private nodeTarget(node: GraphNode) {
    if (node.kind === 'function' && node.definitionCandidates?.length) {
      const chosen = node.key === this.selectedNodeKey && node.definitionCandidates.find(candidate => candidate.id === this.selection);
      if (chosen) return chosen;
      void vscode.window.showInformationMessage('Open a candidate before pinning or saving this function.');
      return;
    }
    if (node.symbolId) return { id: node.symbolId, location: node.location };
  }
  private async pinNode(key: string | undefined) {
    if (this.disposed || !this.workspace.foreground) return;
    const snapshot = this.displayedGraph();
    const stale = () => {
      if (key) void vscode.window.showInformationMessage('The displayed relation is out of date. Pin it again after the graph refreshes.');
    };
    if (!snapshot) return stale();
    const node = key && this.nodes.get(key);
    const target = node && this.nodeTarget(node);
    if (!target) return;
    const editing = () => this.workspace.isTyping(vscode.Uri.parse(snapshot.root.uri)) ||
      this.workspace.isTyping(vscode.Uri.parse(target.location.uri));
    if (editing()) return stale();
    // The next editor selection may already be building a different graph.
    // Keep the displayed tree until the pin has its own root. An older
    // response must not displace the child the user selected in that tree.
    let root = snapshot.root;
    if (target.id !== root.id) {
      this.refreshRequest++;
      const request = this.pendingPin = ++this.selectionRequest;
      const current = () => !this.disposed && this.workspace.foreground && request === this.selectionRequest;
      const rejectPin = () => {
        if (this.pendingTrack && !this.refreshTimer) void this.trackOrRefresh(this.lastEditor);
        stale();
      };
      try {
        const symbol = (await this.query(snapshot.index, { kind: 'symbol', id: target.id }))?.value;
        if (!current()) return;
        if (!symbol || this.displayedGraph() !== snapshot || editing()) return rejectPin();
        root = { id: symbol.id, name: symbol.name, uri: symbol.location.uri };
        const options = this.slotOptions(), operation = this.graphQuery(root, options, {});
        const graph = (await this.queryWithMap(snapshot.index, operation))?.value.graph;
        if (!current()) return;
        if (graph?.root.symbolId !== root.id || this.displayedGraph() !== snapshot || editing()) return rejectPin();
        this.graphSnapshot = { ...snapshot, key: JSON.stringify(operation), root, graph, options, expanded: {} };
        this.expanded = {};
      } finally {
        if (this.pendingPin === request) this.pendingPin = undefined;
      }
    } else if (this.root?.id !== root.id) {
      this.root = snapshot.root;
      this.expanded = { ...snapshot.expanded };
    }
    this.pendingTrack = undefined;
    this.state.locked = true;
    this.selection = root.id;
    this.selectedNodeKey = undefined;
    await this.showRoot(root);
  }
  private slotSummaries() {
    this.state.slots = this.savedSlots.map((slot, n) => ({ slot: n, name: slot?.target.name, kind: slot?.target.kind, locked: slot?.locked ?? false }));
  }
  private slotOptions(): SlotViewOptions {
    const { mode, depth, accessFilter, calleeSort, callGraphDirection, includeFunctionArguments } = this.state;
    return { mode, depth, accessFilter, calleeSort, callGraphDirection, includeFunctionArguments };
  }
  private graphQuery(root: NonNullable<RelationView['root']>, options: SlotViewOptions, expanded: Record<string, number>): GraphQuery {
    return { kind: 'graph', root: { id: root.id, name: root.name, uri: root.uri }, mode: options.mode, depth: options.depth, expanded,
      filter: options.accessFilter, sort: options.calleeSort, includeFunctionArguments: options.includeFunctionArguments };
  }
  private async queryWithMap<Q extends GraphQuery | Extract<NavigationQuery, { kind: 'salgu' | 'contextFlow' }>>(index: WorkspaceIndex['index'], operation: Q) {
    const maps = this.linkMaps?.status;
    if (!maps?.active || ('mode' in operation && operation.mode === 'references')) return this.query(index, operation);
    const links = await this.linkMaps?.graphLinks?.();
    if (maps !== this.linkMaps?.status || this.disposed) return;
    return this.query(index, { ...operation, links });
  }
  private effectiveLevels(key: string) {
    let levels = this.state.depth, path = '';
    for (const part of key.split('/')) {
      if (path) levels--;
      path = path ? `${path}/${part}` : part;
      levels = this.expanded[path] ?? levels;
    }
    return levels;
  }
  private clearHistory() { this.expansionHistory = []; this.state.canGoBack = false; }
  private queueTreeAction(action: (current: () => boolean) => Promise<void>) {
    const root = this.root, index = this.index, version = index.version, history = this.expansionHistory;
    const current = () => !this.disposed && this.workspace.foreground && this.root === root &&
      this.expansionHistory === history && this.index === index && index.version === version;
    const queued = this.treeActions.then(() => { if (current()) return action(current); });
    this.treeActions = queued.catch(() => {});
    return queued;
  }
  private changeExpansion(key: string, change: (node: GraphNode) => void) {
    return this.queueTreeAction(async current => {
      const node = this.nodes.get(key);
      if (!node) return;
      const before = { ...this.expanded }, keys = JSON.stringify([...this.nodes.keys()]);
      change(node); await this.refresh(false);
      if (current() && keys !== JSON.stringify([...this.nodes.keys()])) {
        this.expansionHistory.push(before);
        if (this.expansionHistory.length > 100) this.expansionHistory.shift();
      }
      this.state.canGoBack = this.expansionHistory.length > 0;
      this.publish();
    });
  }
  private slotSymbols(index: WorkspaceIndex['index'], uris: Set<string>): SavedSymbol[] {
    const result: SavedSymbol[] = [];
    for (const file of index.files.values()) {
      if (!uris.has(file.uri)) continue;
      const unit = file.context && this.workspace.buildProfile?.units.find(unit => unit.id === file.context!.unitId);
      if (file.context && !unit) continue;
      const sourceDigest = createHash('sha256').update(file.text).digest('hex');
      const symbols = file.symbols;
      for (const symbol of symbols) {
        if (symbol.kind !== 'function' && symbol.kind !== 'variable') continue;
        const owner = symbol.storage === 'local' ? symbols.find(fn => fn.kind === 'function' &&
          fn.extent.start <= symbol.location.start && fn.extent.end >= symbol.location.end) : undefined;
        result.push({ id: symbol.id, uri: symbol.location.uri, name: symbol.name, kind: symbol.kind, start: symbol.location.start,
          definition: symbol.definition, storage: symbol.storage, sourceDigest, containerName: symbol.containerName,
          ownerName: owner?.name, sourceUnitUri: unit?.sourceUri });
      }
    }
    return result;
  }
  private captureSlot(key: string): SavedSlot | undefined {
    const node = this.nodes.get(key), snapshot = this.currentGraph();
    if (!node || !snapshot?.graph) return;
    const chosen = this.nodeTarget(node);
    if (!chosen) return;
    const { graph, expanded, index } = snapshot, options = { ...snapshot.options };
    const uris = new Set([...this.nodes.values()].map(node => node.location.uri)).add(chosen.location.uri);
    const symbols = new Map(this.slotSymbols(index, uris).map(symbol => [symbol.id, symbol]));
    const target = symbols.get(chosen.id);
    if (!target) return;
    const branches: SavedBranch[] = [];
    let targetBranch: number | undefined;
    const visit = (child: GraphNode, parent: number | null) => {
      const symbol = child.key === key ? target : child.symbolId && symbols.get(child.symbolId);
      if (!symbol) return;
      const n = branches.length;
      if (child.key === key) targetBranch = n;
      branches.push({ parent, symbol, direction: child.direction ?? (options.mode === 'both' ? 'callees' : options.mode),
        levels: expanded[child.key] ?? (parent === null ? options.depth : undefined) });
      child.children.forEach(next => visit(next, n));
    };
    visit(graph.root, null);
    graph.callers?.forEach(child => visit(child, 0));
    if (targetBranch === undefined) return;
    return { target, targetBranch, options, branches, locked: false };
  }
  private async recallSlot(slot: SavedSlot, recall: SlotRecall) {
    const { editor, selection } = recall;
    const sameEditorSelection = () => this.state.locked || (vscode.window.activeTextEditor === editor &&
      (!selection || editor?.selection.isEqual(selection)));
    if (recall.sequence !== this.slotRecallRequest || recall.selectionRequest !== this.selectionRequest ||
        this.disposed || !this.workspace.foreground || !sameEditorSelection()) return;
    const savedRoot = slot.branches[0].symbol;
    const index = this.navigationFor(savedRoot.uri), symbols = this.slotSymbols(index, new Set(slot.branches.map(branch => branch.symbol.uri).concat(slot.target.uri)));
    const version = index.version, root = matchSavedSymbol(savedRoot, symbols);
    if (!root) { void vscode.window.showWarningMessage(`Saved symbol is unavailable: ${savedRoot.name}`); return; }
    const request = ++this.selectionRequest, maps = this.linkMaps?.status;
    this.pendingTrack = undefined;
    const current = () => recall.sequence === this.slotRecallRequest && request === this.selectionRequest &&
      !this.disposed && this.workspace.foreground && maps === this.linkMaps?.status &&
      this.navigationFor(savedRoot.uri) === index && index.version === version;
    const { mode } = slot.options;
    const expanded: Record<string, number> = {}, keys: (string | undefined)[] = [];
    let selectedNodeKey: string | undefined;
    const build = () => this.queryWithMap(index, this.graphQuery(root, slot.options, expanded));
    const initial = await build();
    if (!initial || !current()) return;
    const { symbol } = initial.value;
    if (!symbol) { void vscode.window.showWarningMessage(`Saved symbol is unavailable: ${savedRoot.name}`); return; }
    const target = matchSavedSymbol(slot.target, symbols);
    const selected = target && (await this.query(index, { kind: 'symbol', id: target.id }))?.value;
    if (!current()) return;
    let graph = initial.value.graph, partial = false;
    for (const [n, branch] of slot.branches.entries()) {
      let node = n === 0 ? graph?.root : undefined;
      if (branch.parent !== null) {
        const parentKey = keys[branch.parent];
        const find = (root: GraphNode): GraphNode | undefined => root.key === parentKey ? root : root.children.map(find).find(Boolean);
        const parent = graph && (find(graph.root) ?? graph.callers?.map(find).find(Boolean));
        const children = branch.parent === 0 && mode === 'both' && branch.direction === 'callers' ? graph?.callers : parent?.children;
        const current = matchSavedSymbol(branch.symbol, symbols);
        const matches = parentKey && current ? children?.filter(child => represents(child, current.id)) ?? [] : [];
        if (matches.length === 1) node = matches[0];
      }
      keys[n] = node?.key;
      if (n === (slot.targetBranch ?? 0)) selectedNodeKey = node?.key;
      if (!node) { partial = true; continue; }
      if (branch.levels !== undefined) {
        expanded[node.key] = branch.levels;
        const reply = await build();
        if (!reply || !current()) return;
        graph = reply.value.graph;
      }
    }
    if (!selected || !selectedNodeKey) partial = true;
    // VS Code may still be waiting for the cursor debounce when the query returns.
    if (!sameEditorSelection()) return;
    await this.openSource((selected ?? symbol).location);
    if (!current()) return;
    Object.assign(this.state, slot.options);
    this.clearHistory();
    this.state.buildMatch = undefined;
    this.state.candidates = []; this.state.callback = undefined;
    this.callbackFocus = undefined;
    this.root = { id: symbol.id, name: symbol.name, uri: symbol.location.uri };
    this.expanded = expanded; this.selection = (selected ?? symbol).id; this.selectedNodeKey = selectedNodeKey;
    this.graphSnapshot = { key: JSON.stringify(this.graphQuery(this.root, slot.options, expanded)), root: this.root, index, version, graph, maps,
      options: { ...slot.options }, expanded: { ...expanded } };
    await this.refresh(false);
    if (!current()) return;
    if (selected) { this.locations.set(selected.id, { location: selected.location, label: selected.name }); this.preview(selected.id); }
    this.publish();
    await this.webview?.webview.postMessage({ type: 'revealRoot', id: symbol.id });
    if (partial) void vscode.window.showInformationMessage(`Restored ${symbol.name}; some saved branches are unavailable.`);
  }
  private slotAction(m: Record<string, unknown>) {
    if (!Number.isInteger(m.slot) || Number(m.slot) < 0 || Number(m.slot) >= 5) return Promise.resolve();
    if (m.type === 'saveSlot' && m.symbolId !== undefined && (typeof m.key !== 'string' ||
      this.nodes.get(m.key)?.symbolId !== m.symbolId)) return Promise.resolve();
    const slot = Number(m.slot);
    const captured = m.type === 'saveSlot' && typeof m.key === 'string' ? this.captureSlot(m.key) : undefined;
    let recall: SlotRecall | undefined;
    if (m.type === 'recallSlot') {
      const editor = vscode.window.activeTextEditor;
      // The click supersedes older automatic retries even while a save is pending.
      this.pendingTrack = undefined;
      recall = { sequence: ++this.slotRecallRequest, selectionRequest: ++this.selectionRequest, editor, selection: editor?.selection };
    }
    const action = this.slotActions.then(async () => {
      const current = this.savedSlots[slot];
      if (recall) { if (current) await this.recallSlot(current, recall); return; }
      const next = readSlots(this.savedSlots);
      if (m.type === 'saveSlot') {
        if (current?.locked || !captured) return;
        next[slot] = captured;
      } else if (m.type === 'lockSlot') {
        if (!current || typeof m.locked !== 'boolean') return;
        next[slot]!.locked = m.locked;
      } else if (m.type === 'clearSlot') {
        if (!current || current.locked) return;
        next[slot] = null;
      }
      await this.storage?.update('relationSlots-v1', next);
      this.savedSlots = next; this.slotSummaries(); this.publish();
    });
    this.slotActions = action.catch(() => {});
    return action;
  }
  private async openSource(loc: Location) {
    const opening = this.openingSource = {};
    try {
      if (loc.context) this.contextChoices.set(loc.uri, loc.context);
      const selection = new vscode.Selection(loc.line, loc.column, loc.endLine, loc.endColumn);
      const editor = await vscode.window.showTextDocument(vscode.Uri.parse(loc.uri), {
        viewColumn: this.lastEditor?.viewColumn ?? vscode.ViewColumn.One, selection, preview: true });
      if (this.openingSource !== opening || this.disposed) return false;
      ensureSelection(editor, selection);
      this.lastEditor = editor;
      return true;
    } finally { setTimeout(() => { if (this.openingSource === opening) this.openingSource = undefined; }, 150); }
  }
  private async contextFlowMessage(m: Record<string,unknown>) {
    const {gitId,requestId}=m, preview=this.state.context;
    const pane=this.state.contextLayout==='separate' ? this.contextView : this.webview;
    if (!pane?.visible || this.disposed || !preview || typeof gitId!=='number' || gitId!==preview.gitId ||
        typeof requestId!=='number') return;
    if (m.type==='openContextFlow') {
      const flow=this.flowRequest;
      if (!flow || flow.id!==requestId || !flow.current() || typeof m.item!=='number') return;
      const node=flow.nodes[m.item];
      const target=m.site ? node?.site : node?.location;
      if (!target) return;
      const file=this.index.fileAt(target.uri,target.context);
      const doc=await vscode.workspace.openTextDocument(vscode.Uri.parse(target.uri));
      if (!flow.current() || !file || this.workspace.isTyping(doc.uri) || doc.getText()!==file.text) return;
      if (await this.openSource(target)) await this.track(this.lastEditor,true);
      return;
    }
    const index=this.index, version=index.version, maps=this.linkMaps?.status;
    const request=this.flowRequest={id:requestId,nodes:[] as FlowNode[],current:():boolean=>
      !this.disposed && this.flowRequest===request && index===this.index && version===index.version &&
      this.state.context?.gitId===gitId && maps===this.linkMaps?.status &&
      pane===(this.state.contextLayout==='separate' ? this.contextView : this.webview)};
    const flow=(await this.queryWithMap(index,{kind:'contextFlow',location:preview.location}))?.value;
    if (!request.current()) return;
    if (flow) request.nodes=[...flow.parents.flat(),flow.current,...flow.children];
    await pane.webview.postMessage({type:'contextFlowResult',gitId,requestId,flow});
  }
  private async contextGitMessage(m: Record<string, unknown>) {
    const preview = this.state.context, { gitId, action, offset, hash } = m;
    const pane = this.state.contextLayout === 'separate' ? this.contextView : this.webview;
    if (!preview || !pane?.visible || this.disposed || !vscode.workspace.isTrusted ||
        typeof gitId !== 'number' || gitId !== preview.gitId || typeof action !== 'string' ||
        !['summary', 'blame', 'history', 'diff', 'details'].includes(action)) return;
    const location = preview.location, uri = vscode.Uri.parse(location.uri);
    const file = this.index.fileAt(location.uri, location.context);
    const syntax = this.syntaxCache;
    if (uri.scheme !== 'file' || !file || !syntax || file.text !== syntax.text) return;
    if (!this.contextGit) {
      const controller = new AbortController();
      const encoding = vscode.workspace.getConfiguration('files', uri).get<string>('encoding', 'utf8');
      this.contextGit = { controller, source: openContextGit(uri.fsPath, file.text, encoding, controller.signal), hashes: new Set() };
    }
    const session = this.contextGit;
    const reply = (result: { commit?: ContextCommit; commits?: ContextCommit[]; lines?: ContextLine[]; [key: string]: unknown }) => {
      if (this.disposed || session !== this.contextGit || this.state.context?.gitId !== gitId ||
          pane !== (this.state.contextLayout === 'separate' ? this.contextView : this.webview)) return;
      for (const item of result.commits ?? result.lines ?? [result.commit]) {
        if (item && item !== 'uncommitted') session.hashes.add(item.hash);
      }
      const requestId = Number.isSafeInteger(m.requestId) ? m.requestId : undefined;
      return pane.webview.postMessage({ type: 'contextGitResult', action, gitId, requestId, ...result });
    };
    try {
      const git = await session.source;
      if (!git || git === 'changed') return reply({ status: git ?? 'missing' });
      if (action === 'details') {
        if (typeof hash !== 'string' || !session.hashes.has(hash)) return;
        return reply({ hash, details: await git.details(hash) });
      }
      const fn = file.symbols.find(s => s.kind === 'function' && s.definition &&
        s.extent.start <= location.start && location.start < s.extent.end);
      if (action === 'blame') {
        const last = Math.min(preview.firstLine + preview.tokens.length, syntax.tokens.length - Number(file.text.endsWith('\n')));
        const [lines, initialHash] = await Promise.all([
          git.blame(preview.firstLine + 1, last),
          fn && git.initialHash(fn.extent.line + 1, fn.extent.endLine + 1).catch(() => undefined)
        ]);
        return reply({ lines, initialHash, nameRow: fn && fn.location.line - preview.firstLine,
          firstRow: fn && fn.extent.line - preview.firstLine, lastRow: fn && fn.extent.endLine - preview.firstLine });
      }
      if (!fn) return reply({});
      const first = fn.extent.line + 1, last = fn.extent.endLine + 1;
      if (action === 'summary') return reply({ name: fn.name, nameRow: fn.location.line - preview.firstLine,
        nameChanged: git.isUncommitted(fn.location.line + 1), commit: (await git.history(first, last, 0, 1))[0] });
      if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0) return;
      if (action === 'history') {
        const commits = await git.history(first, last, offset, 21);
        return reply({ offset, commits: commits.slice(0, 20), more: commits.length > 20 });
      }
      if (typeof hash === 'string' && /^[\da-f]{40,64}$/.test(hash))
        return reply({ hash, patch: await git.diff(first, last, offset, hash) });
    } catch { return reply({ status: 'unavailable', hash }); }
  }
  async handleMessage(message: unknown) {
    if (!message || typeof message !== 'object') return;
    const m = message as Record<string, unknown>;
    if (m.type === 'contextFlow' || m.type === 'openContextFlow') return this.contextFlowMessage(m);
    if (m.type === 'contextGit') return this.contextGitMessage(m);
    if (typeof m.type === 'string' && ['saveSlot', 'recallSlot', 'lockSlot', 'clearSlot'].includes(m.type)) return this.slotAction(m);
    if (m.type === 'selectBuildConfiguration') { await vscode.commands.executeCommand('dynsight.selectBuildConfiguration'); return; }
    if (m.type === 'editBuildScriptArguments') { await vscode.commands.executeCommand('dynsight.editBuildScriptArguments'); return; }
    if (m.type === 'showBuildInputs') { await vscode.commands.executeCommand('dynsight.showBuildInputs'); return; }
    if (m.type === 'manageBuildIndex') { await vscode.commands.executeCommand('dynsight.manageBuildIndex'); return; }
    if (m.type === 'rescanLinkMaps') { await this.linkMaps?.scan(); return; }
    if (m.type === 'selectLinkMap' && typeof m.value === 'string') { await this.linkMaps?.select(m.value); return; }
    if(m.type === 'copyFunctionName') {
      if(typeof m.requestId !== 'string'||!m.requestId.length||m.requestId.length>128)return;
      let ok=false;if(typeof m.name==='string'&&m.name.length>0&&m.name.length<=4096)try{await vscode.env.clipboard.writeText(m.name);ok=true;}catch{/* UI keeps selectable text on clipboard failure. */}
      await this.webview?.webview.postMessage({type:'copyFunctionNameResult',requestId:m.requestId,ok});return;
    }
    if(typeof m.type==='string' && ['callbackSearch','callbackSetTarget','callbackAnalyze','callbackUseSuggestion','callbackRemoveOverride','callbackCancel'].includes(m.type)) {
      if(typeof m.requestId!=='string'||m.requestId.length>128||typeof m.actionId!=='string'||m.actionId.length>4096)return;
      try {
        if(!this.callbackActions)throw new Error('Callback actions are unavailable.');
        const site=[...this.nodes.values()].flatMap(node=>node.sites).find(site=>site.id===m.actionId&&site.kind==='call'&&site.access);
        if(!site)throw new Error('The callback changed. Open its popup again.');
        const handle={siteKey:`${locationKey(site.location)}:${site.location.start}:${site.location.end}`,targetId:site.targetId,overrideKey:site.manual?.overrideKey};
        let data:Record<string,unknown>={};
        if(m.type==='callbackSearch') {if(typeof m.query!=='string'||m.query.length>512)return;data={choices:await this.callbackActions.search(handle,m.query)};}
        if(m.type==='callbackSetTarget') {if(typeof m.targetId!=='string')return;await this.callbackActions.setTarget(handle,m.targetId);data={saved:true};await this.refresh();}
        if(m.type==='callbackRemoveOverride') {await this.callbackActions.removeOverride(handle);data={saved:true};await this.refresh();}
        if(m.type==='callbackAnalyze') data={...await this.callbackActions.analyze(handle,m.recheck===true)};
        if(m.type==='callbackUseSuggestion') {if(typeof m.suggestionId!=='string'||typeof m.targetId!=='string')return;await this.callbackActions.useSuggestion(handle,m.suggestionId,m.targetId);data={saved:true};await this.refresh();}
        if(m.type==='callbackCancel')this.callbackActions.cancel(handle);
        await this.webview?.webview.postMessage({type:'callbackActionResult',requestId:m.requestId,actionId:m.actionId,ok:true,...data});
      }catch(error){await this.webview?.webview.postMessage({type:'callbackActionResult',requestId:m.requestId,actionId:m.actionId,ok:false,error:String(error instanceof Error?error.message:error)});}
      return;
    }
    if (typeof m.type === 'string' && ['selectNode', 'pinNode', 'navigateContext', 'choose', 'mode', 'depth', 'lock', 'skip', 'refresh', 'expand', 'collapse', 'expandSpecial', 'open'].includes(m.type)) this.activity.fire(m.type);
    switch (m.type) {
      case 'openEvidence':
        if (this.state.evidence?.some(item=>item.key===m.key))
          await vscode.commands.executeCommand('dynsight.openEvidence',m.key);
        return;
      case 'requestCallSite': {
        const { requestId, rootId, key, id } = m;
        if (!Number.isSafeInteger(requestId) || typeof rootId !== 'string' || typeof key !== 'string' || typeof id !== 'string') return;
        const snapshot = this.currentGraph();
        const node = this.workspace.foreground && snapshot?.graph?.root.symbolId === rootId ? this.nodes.get(key) : undefined;
        const symbol = node?.kind === 'function'
          ? node.symbolId === id ? node : node.definitionCandidates?.find(candidate => candidate.id === id)
          : undefined;
        const location = symbol?.location ?? node?.sites.find(site => site.id === id && canPreviewSite(node, site))?.location;
        const file = location && snapshot?.index.fileAt(location.uri, location.context);
        const preview = file && location ? sourcePreview(file.text, location, symbol?.definition) : undefined;
        await this.webview?.webview.postMessage({ type: 'callSitePreview', requestId, preview });
        break;
      }
      case 'salguQuery': case 'salguOpen': await this.salguMessage(m); break;
      case 'diagnostics': this.workspace.refreshDiagnostics(); break;
      case 'reportIssue': await vscode.commands.executeCommand('dynsight.reportIssue'); break;
      case 'copilotStop': await vscode.commands.executeCommand('dynsight.stopAiAnalysis'); break;
      case 'localStop': this.workspace.stopAnalysis(); break;
      case 'localResume': await this.workspace.resumeAnalysis(); break;
      case 'ready': this.publishSymbolSearchIndex(true); await this.refresh(); await this.track(vscode.window.activeTextEditor); this.publishMascotAvailability(); break;
      case 'readyContext': void this.contextView?.webview.postMessage({ type: 'context', context: this.state.context }); break;
      case 'settings': await vscode.commands.executeCommand('dynsight.openSettings'); break;
      case 'reviewExclusions': await vscode.commands.executeCommand('dynsight.selectExcludeFolders'); break;
      case 'indexPartial': await this.workspace.reindex('partial'); await this.trackOrRefresh(vscode.window.activeTextEditor); break;
      case 'help': await vscode.commands.executeCommand('dynsight.help'); break;
      case 'searchSymbols': {
        const view = this.webview;
        if (!view || typeof m.requestId !== 'number' || !Number.isSafeInteger(m.requestId) ||
            typeof m.query !== 'string' || !m.query.trim() || m.query.length > 256) return;
        if (!this.workspace.foreground) {
          await view.webview.postMessage({ type: 'symbolSearchResults', requestId: m.requestId, results: [], unavailable: true });
          return;
        }
        const index = this.searchIndex, basic = this.basicSearchIndex;
        const version = index.version, basicVersion = basic.version;
        const text = m.query.trim(), folded = text.toLowerCase(), limit = 30;
        const search: NonNullable<RelationView['symbolSearch']> = { requestId: m.requestId, build: this.workspace.buildProfile?.fingerprint, matches: [] };
        this.symbolSearch = search;
        const operation = { kind: 'symbols', text, limit } as const;
        const extra=this.workspace.extraIndex, extraVersion=extra?.version;
        const [additional,active, fallback] = await Promise.all([extra && this.query(extra,operation),this.query(index, operation), index === basic ? undefined :
          this.query(basic, { ...operation, excludeUris: [...new Set([...index.files.values()].map(file => file.uri))] })]);
        if (this.disposed || this.webview !== view || this.symbolSearch !== search) return;
        const current = active && extra===this.workspace.extraIndex && extraVersion===extra?.version && this.searchIndex === index && index.version === version &&
          (index === basic || (fallback && basic.version === basicVersion));
        if (current) {
          for (const [scope, reply] of [[index, active], [basic, fallback], [extra,additional]] as const) {
            if (!scope) continue;
            for (const symbol of reply?.value ?? []) {
              const file = scope.fileAt(symbol.location.uri, symbol.location.context);
              if (file) search.matches.push({ symbol, index: scope, file });
            }
          }
          search.matches.sort((a, b) => symbolNameRank(a.symbol.name, text, folded) - symbolNameRank(b.symbol.name, text, folded));
          search.matches.length = Math.min(search.matches.length, limit);
        }
        const results: SymbolSearchResult[] = search.matches.map(({ symbol: { id, name, kind, definition, location } }) => ({ id, name, kind, definition,
          path: (this.workspace.isAdditional?.(location.uri)?'[Local] ':'') + vscode.workspace.asRelativePath(vscode.Uri.parse(location.uri)), line: location.line }));
        await view.webview.postMessage({ type: 'symbolSearchResults', requestId: search.requestId, results, unavailable: !current });
        break;
      }
      case 'openSearchSymbol': {
        const search = this.symbolSearch;
        if (!search || m.requestId !== search.requestId || !this.workspace.foreground) return;
        const match = search.matches.find(result => result.symbol.id === m.id);
        if (!match) return;
        const { symbol } = match, loc = symbol.location;
        const selectionRequest = ++this.selectionRequest, slotRequest = ++this.slotRecallRequest;
        const document = await vscode.workspace.openTextDocument(vscode.Uri.parse(loc.uri));
        if (this.disposed || !this.workspace.foreground || this.symbolSearch !== search ||
            this.selectionRequest !== selectionRequest || this.slotRecallRequest !== slotRequest) return;
        this.symbolSearch = undefined;
        const index = this.navigationFor(loc.uri);
        const sameIndex = index === match.index;
        const basicFallback = !sameIndex && index === this.workspace.basicIndex && search.build === this.workspace.buildProfile?.fingerprint;
        const file = sameIndex || basicFallback ? index.fileAt(loc.uri, sameIndex ? loc.context : undefined) : undefined;
        // The preview may have released its disk pages while the document was opening.
        if (!sameIndex && !match.index.files.size) {
          void vscode.window.showInformationMessage('Dynsight: Analysis changed. Reopen symbol search for the current location.');
          return;
        }
        const source = match.file.text, live = document.getText();
        const bom = source.startsWith('\uFEFF') && !live.startsWith('\uFEFF') ? 1 : 0;
        const sameText = source === live || source.slice(bom).replace(/\r\n/g, '\n') === live.replace(/\r\n/g, '\n');
        // Build IDs carry the preprocessing context; a switch to basic keeps the physical source range.
        const current = file === match.file ? symbol : file?.text === source ? file.symbols.find(candidate =>
          candidate.name === symbol.name && candidate.kind === symbol.kind && (sameIndex ? candidate.id === symbol.id :
            candidate.location.uri === loc.uri && candidate.location.start === loc.start && candidate.location.end === loc.end)) : undefined;
        if (!current || !sameText) {
          void vscode.window.showInformationMessage('Dynsight: The source or analysis changed. Reopen symbol search for the current location.');
          return;
        }
        this.activity.fire('open');
        const location = current.location, documentVersion = document.version;
        await this.openSource(bom ? { ...location, column: location.column - (location.line === 0 ? bom : 0),
          endColumn: location.endColumn - (location.endLine === 0 ? bom : 0) } : location);
        const following = () => !this.disposed && this.workspace.foreground && !this.state.locked &&
          this.selectionRequest === selectionRequest && this.slotRecallRequest === slotRequest && document.version === documentVersion &&
          this.navigationFor(loc.uri) === index && index.fileAt(location.uri, location.context) === file;
        if (!following()) break;
        if (current.definition) { await this.setRoot(current); break; }
        const version = index.version;
        const reply = await this.query(index, { kind: 'selection', uri: location.uri, key: locationKey(location), offset: location.start });
        if (!reply || !following() || index.version !== version) break;
        const candidates = reply.value.candidates.filter(s => s.kind === current.kind && s.name === current.name);
        if (!candidates.some(s => s.definition)) await this.setRoot(current);
        else if (candidates.length > 1) await this.showCandidates(candidates);
        else await this.setRoot(candidates[0]);
        break;
      }
      case 'previewJourney': {
        if (!Number.isInteger(m.index) || !this.currentGraph()) return;
        const index = Number(m.index), step = this.state.journey?.[index];
        if (!step || step.key !== m.key || step.id !== m.id) return;
        this.state.journeyIndex = index;
        this.selectedNodeKey = this.nodes.has(step.key) ? step.key : undefined;
        this.clearContext();
        this.preview(step.id, { location: step.location, label: step.name });
        this.publish(true);
        if (this.state.contextLayout === 'separate' && !this.contextView?.visible)
          await vscode.commands.executeCommand('dynsight.context.focus', { preserveFocus: true });
        break;
      }
      case 'preview': {
        if (typeof m.id !== 'string' || !this.locations.has(m.id)) return;
        const node = typeof m.key === 'string' && this.nodes.get(m.key);
        if (node && node.kind === 'function' && node.sites.some(site => site.id === m.id)) {
          this.selectedNodeKey = node.key;
          this.recordJourney(node, m.id);
        }
        this.clearContext();
        this.preview(m.id); this.publish();
        break;
      }
      case 'back': {
        await this.queueTreeAction(async current => {
          await this.refresh(false);
          if (!current()) { this.publish(); return; }
          const previous = this.expansionHistory.pop();
          if (previous) this.expanded = previous;
          this.state.canGoBack = this.expansionHistory.length > 0;
          await this.refresh();
        });
        break;
      }
      case 'selectNode': {
        if (typeof m.key !== 'string') return;
        await this.changeExpansion(m.key, node => {
          this.selectedNodeKey = node.key;
          this.selection = nodePreviewId(node);
          if (this.selection) this.clearContext();
          this.recordJourney(node);
          if (canExpandNode(node)) this.expanded[node.key] = Math.max(this.effectiveLevels(node.key), this.state.depth);
        });
        break;
      }
      case 'navigateContext': {
        const preview = this.state.context;
        if (!preview || m.uri !== preview.location.uri || !Number.isInteger(m.line) || !Number.isInteger(m.column)) return;
        const line = Number(m.line), column = Number(m.column);
        const text = preview.text.split('\n')[line - preview.firstLine]?.replace(/\r$/, '');
        if (text === undefined || m.text !== text || column < 0 || column > text.length) return;
        const document = await vscode.workspace.openTextDocument(vscode.Uri.parse(preview.location.uri));
        // A preview may lag behind an unsaved edit. Never jump using stale coordinates.
        if (line >= document.lineCount || document.lineAt(line).text !== text) return;
        const position = new vscode.Position(line, column);
        if(preview.location.context)this.contextChoices.set(preview.location.uri,preview.location.context);
        const selection = new vscode.Selection(position, position), version = document.version;
        const editor = await vscode.window.showTextDocument(document, {
          viewColumn: this.lastEditor?.viewColumn ?? vscode.ViewColumn.One, selection, preview: true
        });
        if (this.disposed || document.version !== version) return;
        ensureSelection(editor, selection);
        editor.revealRange(selection, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
        await this.track(editor, true);
        break;
      }
      case 'choose': if (typeof m.id === 'string') {
        if (this.callbackFocus) {
          const focus = this.callbackFocus, index = this.index, version = index.version;
          const reply = await this.query(index, { kind: 'selection', uri: focus.uri, key: this.contextKey(focus.uri, index), offset: focus.offset });
          if (!reply || this.callbackFocus !== focus || this.index !== index || index.version !== version) break;
          const symbol = reply.value.callbackText === focus.text ? reply.value.callback?.targets.find(s => s.id === m.id) : undefined;
          if (symbol) await this.setRoot(symbol); else await this.refresh();
          break;
        }
        const choices = this.state.candidates, selected = choices.find(s => s.id === m.id);
        if (!selected) break;
        const index = this.index, version = index.version, request = ++this.selectionRequest;
        const reply = await this.query(index, { kind: 'symbol', id: selected.id });
        if (!reply || this.disposed || !this.workspace.foreground || this.state.locked || this.selectionRequest !== request ||
            this.state.candidates !== choices || this.index !== index || index.version !== version) break;
        const current = reply.value;
        if (current && current.name === selected.name && current.kind === selected.kind && current.definition === selected.definition) {
          this.pendingTrack = undefined;
          await this.setRoot(current);
        } else { this.state.candidates = choices.filter(s => s !== selected); await this.refresh(); }
      } break;
      case 'mode': if (m.value === 'references' || m.value === 'callers' || m.value === 'callees' || m.value === 'both') { this.slotRecallRequest++; this.clearHistory(); this.state.mode = m.value; this.expanded = {}; await this.refresh(); } break;
      case 'access': if (m.value === 'all' || m.value === 'read' || m.value === 'write' || m.value === 'readwrite' || m.value === 'address') {
        this.slotRecallRequest++; this.clearHistory(); this.state.accessFilter = m.value; this.expanded = {}; await this.refresh();
      } break;
      case 'depth': if (Number.isInteger(m.value) && Number(m.value) >= 1 && Number(m.value) <= 8) { this.slotRecallRequest++; this.clearHistory(); this.state.depth = Number(m.value); this.expanded = {}; await this.refresh(); } break;
      case 'lock':
        if (this.state.locked) { this.state.locked = false; this.publish(); await this.track(this.lastEditor); }
        else await this.pinNode(this.selectedNodeKey ?? this.state.graph?.root.key);
        break;
      case 'pinNode': if (typeof m.key === 'string') await this.pinNode(m.key); break;
      case 'skip': if (typeof m.value === 'boolean') await vscode.workspace.getConfiguration('dynsight').update('skipInactive', m.value, vscode.workspace.workspaceFolders?.length ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global); break;
      case 'refresh': await this.workspace.reindex('toolbar'); await this.trackOrRefresh(vscode.window.activeTextEditor); break;
      case 'expand': case 'collapse': case 'expandSpecial': {
        if (typeof m.key !== 'string') return;
        const key = m.key, node = this.nodes.get(key);
        if (!node || !canExpandNode(node)) return;
        let levels = m.type === 'collapse' ? 0 : 1;
        if (m.type === 'expandSpecial') {
          const value = await vscode.window.showInputBox({ title: 'Additional levels to expand from the selected node', value: '2', validateInput: v => /^[1-8]$/.test(v) ? undefined : 'Enter a number from 1 to 8.' });
          if (!value || this.nodes.get(key) !== node || !/^[1-8]$/.test(value)) return;
          levels = Number(value);
        }
        await this.changeExpansion(key, node => {
          if (levels > 0) this.recordJourney(node);
          if (canExpandNode(node)) this.expanded[key] = levels;
        });
        break;
      }
      case 'open': {
        if (typeof m.id !== 'string') return;
        const target = this.locations.get(m.id);
        if (!target) return;
        const key = typeof m.key === 'string' ? m.key : this.selectedNodeKey;
        const node = key && this.nodes.get(key);
        const snapshot = this.currentGraph();
        if (this.graphSnapshot && !snapshot) return;
        if (!await this.openSource(target.location)) return;
        if (node && node.kind === 'function' && node.definitionCandidates?.some(candidate => candidate.id === m.id) &&
            snapshot && this.currentGraph() === snapshot) {
          this.selectedNodeKey = node.key;
          this.recordJourney(node, m.id);
          this.preview(m.id); this.publish();
        }
        break;
      }
    }
  }
  dispose() { this.disposed = true; this.inactiveHeader?.dispose(); this.contextGit?.controller.abort(); this.activity.dispose(); clearTimeout(this.refreshTimer); this.listener.dispose(); this.preferences.dispose(); this.diagnosticsListener.dispose(); }
}
