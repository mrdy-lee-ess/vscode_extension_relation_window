import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { buildSync } from 'esbuild';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { createAnalyzer } from '../src/analyzer';
import { RelationIndex } from '../src/relations';
import { runNavigation, type NavigationQuery } from '../src/navigation-query';

const require = createRequire(path.resolve('package.json'));
const bundle = buildSync({ entryPoints: ['src/view.ts'], bundle: true, write: false, platform: 'node', format: 'cjs', external: ['vscode'] }).outputFiles[0].text;
class Emitter {
  private listeners = new Set<(value: any) => void>();
  event = (listener: (value: any) => void) => { this.listeners.add(listener); return { dispose: () => this.listeners.delete(listener) }; };
  fire(value?: any) { for (const listener of this.listeners) listener(value); }
  dispose() { this.listeners.clear(); }
}
function harness(layout = 'combined') {
  const settings = new Emitter(), config = new Map<string, unknown>([['contextLayout', layout]]);
  const commands: string[] = [], errors: string[] = [];
  const copied:string[]=[];
  let pause: (() => Promise<void>) | undefined;
  const vscode = { EventEmitter: Emitter,env:{clipboard:{writeText:async(value:string)=>{copied.push(value);}}},
    workspace: { isTrusted: true, getConfiguration: () => ({ get: (key: string, fallback: unknown) => config.get(key) ?? fallback }), onDidChangeConfiguration: settings.event,
      asRelativePath: (value: unknown) => String(value) }, Uri: { parse: (value: string) => ({ toString: () => value,
        scheme: value.split(':')[0], fsPath: value.startsWith('file:') ? fileURLToPath(value) : '' }) },
    commands: { executeCommand: async (name: string) => { commands.push(name); if (name.endsWith('positionPanelBottom')) await pause?.(); } },
    window: { state: { focused: true }, showErrorMessage: (message: string) => { errors.push(message); } } };
  const module = { exports: {} as any };
  runInNewContext(bundle, { module, exports: module.exports, process, Buffer, URL, AbortController, setTimeout, clearTimeout, require: (name: string) => name === 'vscode' ? vscode : require(name) });
  const index = new RelationIndex();
  const view = new module.exports.RelationView({ foreground: true, index, indexFor: () => index, navigate: async (target: RelationIndex, query: NavigationQuery) => ({ value: runNavigation(target, query) }), changed: new Emitter(), diagnosticsChanged: new Emitter(), failures: new Map(), skipInactive: true, status: 'Index ready' }, {});
  const set = (key: string, value: unknown) => { config.set(key, value); settings.fire({ affectsConfiguration: (name: string) => name === `dynsight.${key}` }); };
  const update = (value: string) => { set('contextLayout', value); return view.panelLayout; };
  return { view, index, commands, errors, copied, set, update, pause: (value?: () => Promise<void>) => { pause = value; } };
}

test('Relation starts without a journey before selecting the first symbol', async () => {
  const h = harness();
  try {
    await h.view.refresh();
    assert.equal(h.view.state.journey, undefined);
  } finally { h.view.dispose(); }
});

test('Salgu visibility and automatic appearances update independently in the open Relation view', () => {
  const h = harness(), states: boolean[][] = [];
  h.view.webview = { visible: true, webview: { postMessage: (message: any) => {
    if (message.type === 'mascotAvailability') states.push([message.available, message.enabled, message.automatic, message.guide]);
  } } };
  try {
    h.view.publishMascotAvailability();
    h.set('salgu.automatic', false);
    h.set('salgu.codeGuide', false);
    h.set('salgu.enabled', false);
    h.view.webview.visible = false;
    h.set('salgu.enabled', true);
    assert.deepEqual(states, [[true, true, true, true], [true, true, false, true], [true, true, false, false],
      [true, false, false, false], [false, true, false, false]]);
  } finally { h.view.dispose(); }
});

async function contextGitFixture(t: TestContext) {
  const cwd = mkdtempSync(path.join(tmpdir(), 'dynsight-panel-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const source = '\n'.repeat(90) + 'void leaf(void) {}\nvoid\nrun(void) {\n  int n = 2;\n  leaf();\n}\n';
  const name = path.join(cwd, 'a.c');
  execFileSync('git', ['init', '-q'], { cwd });
  const commit = (text: string, author: string, subject: string) => {
    writeFileSync(name, text);
    execFileSync('git', ['add', 'a.c'], { cwd });
    execFileSync('git', ['-c', 'user.email=test@example.com', '-c', 'user.name=' + author, '-c', 'commit.gpgsign=false', 'commit', '-qm', subject], { cwd });
  };
  const added = source.replace('n = 2', 'n = 1');
  commit(added.replace('  leaf();\n', ''), 'Kim', 'Add run');
  commit(added, 'Lee', 'Call leaf');
  const parser = await createAnalyzer(path.resolve('node_modules/web-tree-sitter/web-tree-sitter.wasm'), path.resolve('node_modules/tree-sitter-c/tree-sitter-c.wasm'));
  const file = parser.analyze(pathToFileURL(name).href, source);
  return { file, commitEdit: () => commit(source, 'Park', 'Adjust count') };
}

test('reselecting a Context preview after committing refreshes Git without an index change', async t => {
  const { file, commitEdit } = await contextGitFixture(t);
  const { view, index } = harness();
  const replies: any[] = [];
  view.webview = { visible: true, webview: { postMessage: (m: any) => {
    if (m.type === 'contextGitResult') replies.push(m);
  } } };
  try {
    index.update(file);
    const fn = file.symbols.find(s => s.name === 'run')!;
    view.locations.set(fn.id, { label: fn.name, location: fn.location });
    const select = () => view.handleMessage({ type: 'preview', id: fn.id });
    const summary = (gitId: number) => view.handleMessage({ type: 'contextGit', gitId, action: 'summary' });
    await select();
    const before = view.state.context.gitId;
    await summary(before);
    assert.equal(replies[0].commit?.subject, 'Call leaf');
    const ask = (action: string, extra = {}) => view.handleMessage({ type: 'contextGit', gitId: before, action, ...extra });
    await ask('details', { hash: replies[0].commit.hash });
    assert.equal(replies.at(-1).details?.message, 'Call leaf');
    replies.pop();
    await ask('blame');
    const rows = replies[1].lines.slice(replies[0].nameRow);
    assert.equal(rows[0].author, 'Kim');
    assert.equal(rows[1], 'uncommitted');
    assert.equal(rows[2].author, 'Lee');
    await ask('details', { hash: rows[0].hash });
    assert.equal(replies.at(-1).details.message, 'Add run');
    replies.pop();
    await ask('history', { offset: 0 });
    assert.deepEqual(Array.from(replies[2].commits, (c: any) => c.subject), ['Call leaf', 'Add run']);
    await ask('diff', { offset: 0, hash: replies[0].commit.hash });
    assert.match(replies[3].patch, /\+  leaf\(\);/);
    replies.length = 0;
    commitEdit();
    view.preview(fn.id);
    assert.equal(view.state.context.gitId, before, 'background refresh keeps the snapshot');
    await select();
    assert.notEqual(view.state.context.gitId, before, 'explicit selection starts a new Git snapshot');
    await summary(before);
    await summary(view.state.context.gitId);
    await view.handleMessage({ type: 'contextGit', gitId: view.state.context.gitId, action: 'details', hash: rows[0].hash });
    await ask('details', { hash: rows[0].hash });
    assert.equal(replies.length, 1);
    assert.equal(replies[0].commit.subject, 'Adjust count');
  } finally { view.dispose(); }
});

test('Context Git binds call sites to the enclosing function and only answers the current pane and preview', async t => {
  const { file, commitEdit } = await contextGitFixture(t);
  commitEdit();
  for (const layout of ['combined', 'separate']) {
    const { view, index } = harness(layout);
    const replies: any[] = [], other: any[] = [];
    const pane = (messages: any[]) => ({ visible: true, webview: { postMessage: (message: any) => messages.push(message) } });
    view.webview = pane(layout === 'combined' ? replies : other);
    view.contextView = pane(layout === 'separate' ? replies : other);
    try {
      index.update(file);
      const site = file.references.find(r => r.kind === 'call')!;
      view.locations.set(site.id, { label: site.name, location: site.location });
      view.preview(site.id);
      const gitId = view.state.context.gitId;
      assert.ok(Number.isSafeInteger(gitId));
      const ask = (action: string, extra = {}) => view.handleMessage({ type: 'contextGit', action, gitId, ...extra });
      await ask('summary', { path: '../other.c' });
      assert.equal(replies[0].name, 'run');
      assert.ok(view.state.context.firstLine > 0);
      assert.equal(replies[0].nameRow, 92 - view.state.context.firstLine);
      assert.equal(replies[0].commit.subject, 'Adjust count');
      assert.equal(replies[0].commit.author, 'Park');
      await ask('details', { hash: 'HEAD' });
      await ask('details', { hash: 'a'.repeat(40) });
      assert.equal(replies.length, 1, 'only commits issued for the current preview can be inspected');
      await ask('details', { hash: replies[0].commit.hash });
      assert.equal(replies.at(-1).details?.message, 'Adjust count');
      replies.pop();
      await ask('blame');
      assert.equal(replies[1].firstRow, 91 - view.state.context.firstLine);
      assert.equal(replies[1].lastRow, 95 - view.state.context.firstLine);
      const lines = replies[1].lines.slice(replies[0].nameRow);
      assert.equal(lines.length, 4);
      assert.equal(lines[0].author, 'Kim');
      assert.equal(lines[1].subject, 'Adjust count');
      assert.equal(lines[2].author, 'Lee');
      assert.equal(lines[2].subject, 'Call leaf');
      assert.equal(replies[1].initialHash, lines[0].hash);
      assert.equal(replies[1].nameRow, replies[0].nameRow);
      await ask('history', { offset: 0 });
      assert.equal(replies[2].commits.length, 3);
      const older = replies[2].commits[1].hash;
      await ask('details', { hash: older, requestId: 41 });
      assert.equal(replies.at(-1).requestId, 41);
      assert.equal(replies.at(-1).hash, older);
      assert.equal(replies.pop().details.message, 'Call leaf');
      await ask('diff', { offset: 1, hash: older, requestId: 41 });
      assert.equal(replies[3].requestId, 41);
      assert.match(replies[3].patch, /\+  leaf\(\);/);
      assert.doesNotMatch(replies[3].patch, /void leaf/);
      await ask('diff', { offset: 0, hash: older, requestId: 42 });
      assert.equal(replies.at(-1).status, 'unavailable');
      assert.equal(replies.pop().requestId, 42, 'failed lookups retain their request ID');
      await ask('history', { offset: -1 });
      const stale = ask('summary');
      const leaf = file.symbols.find(s => s.name === 'leaf')!;
      view.locations.set(leaf.id, { label: leaf.name, location: leaf.location });
      view.preview(leaf.id);
      await stale;
      await ask('summary');
      assert.equal(replies.length, 4);
      assert.equal(other.length, 0);
      const pending = ask('summary', { gitId: view.state.context.gitId });
      const signal = view.contextGit.controller.signal;
      view.preview('missing');
      await pending;
      assert.ok(signal.aborted, 'clearing the preview cancels its Git work');
      assert.equal(replies.length, 4);
    } finally { view.dispose(); }
  }
});

async function salguHarness() {
  const h = harness(), replies: any[] = [], opened: number[] = [];
  const parser = await createAnalyzer(path.resolve('node_modules/web-tree-sitter/web-tree-sitter.wasm'), path.resolve('node_modules/tree-sitter-c/tree-sitter-c.wasm'));
  const file = parser.analyze(pathToFileURL('demo.c').href, 'int count;\nvoid leaf(void){}\nvoid run(void) {\n leaf();\n unknown();\n count = 5;\n count++;\n int tmp = count;\n}');
  const symbol = (name: string) => file.symbols.find(s => s.name === name)!;
  h.view.webview = { visible: true, webview: { postMessage: (message: any) => {
    if (message.type === 'salguResult') replies.push(structuredClone(message));
  } } };
  h.view.openSource = async (location: { line: number }) => opened.push(location.line);
  const query = async (question: string, requestId: number, rootId = h.view.root.id) => {
    await h.view.handleMessage({ type: 'salguQuery', question, requestId, rootId });
    return replies.find(reply => reply.requestId === requestId);
  };
  const open = (requestId: number, index = 0) => h.view.handleMessage({ type: 'salguOpen', requestId, index, rootId: h.view.root.id });
  h.index.update(file);
  return { ...h, file, symbol, query, open, opened, replies };
}

test('Code Guide can find and open source locations with the Salgu animation disabled', async () => {
  const h = await salguHarness();
  try {
    await h.view.setRoot(h.symbol('run'));
    await h.query('callees', 1);
    h.set('salgu.enabled', false);
    await h.open(1);
    const reply = await h.query('callees', 2);
    assert.deepEqual(reply.items[0], { name: 'leaf', path: h.file.uri, line: 4, candidate: false });
    await h.open(2);
    assert.deepEqual(h.opened, [3, 3]);
  } finally { h.view.dispose(); }
});

test('Salgu answers from direct sites and local candidates without changing the displayed graph', async () => {
  const h = await salguHarness();
  try {
    const call = h.file.references.find(ref => ref.name === 'leaf')!;
    const extra = (['inferred', 'ai-candidate', 'registered'] as const).map((callKind, i) => ({
      ...call, id: callKind, callKind, targetId: h.symbol('leaf').id, location: { ...call.location, start: 100 + i, line: 10 + i }
    }));
    h.index.update({ ...h.file, references: [...h.file.references, ...extra] });
    await h.view.setRoot(h.symbol('run'));
    h.view.state.locked = true;
    const graph = h.view.state.graph;
    assert.deepEqual(await h.query('callees', 1), { type: 'salguResult', requestId: 1, rootId: h.symbol('run').id, truncated: false, items: [
      { name: 'leaf', path: h.file.uri, line: 4, candidate: false },
      { name: 'leaf', path: h.file.uri, line: 11, candidate: true },
      { name: 'unknown', path: h.file.uri, line: 5, candidate: true },
    ] });
    assert.equal(h.view.state.graph, graph);
    assert.equal(h.view.state.locked, true);
    await h.view.setRoot(h.symbol('leaf'));
    assert.deepEqual((await h.query('callers', 2)).items.map((item: any) => [item.name, item.line]), [['run', 4], ['run', 11]]);
  } finally { h.view.dispose(); }
});

test('Salgu uses read/write filters including readwrite, and refuses unrelated questions and roots', async () => {
  const h = await salguHarness();
  try {
    await h.view.setRoot(h.symbol('count'));
    let requestId = 0;
    for (const [question, lines] of [['read', [7, 8]], ['write', [6, 7]], ['references', [6, 7, 8]]] as const) {
      assert.deepEqual((await h.query(question, ++requestId)).items.map((item: any) => item.line), lines);
    }
    assert.ok((await h.query('callers', 10)).unavailable);
    assert.ok((await h.query('references', 11, h.symbol('run').id)).unavailable);
    await h.query('read', 12);
    h.set('salgu.codeGuide', false); await h.open(12);
    assert.ok((await h.query('read', 13)).unavailable);
    assert.deepEqual(h.opened, []);
  } finally { h.view.dispose(); }
});

test('Salgu keeps locally inferred calls when the displayed graph has AI suggestions at the same site', async () => {
  const h = await salguHarness();
  try {
    const call = h.file.references.find(ref => ref.name === 'leaf')!;
    const targetId = h.symbol('leaf').id;
    const local = { ...call, targetId, callKind: 'inferred' as const };
    const hint = { ...local, id: 'suggestion', callKind: 'ai-candidate' as const };
    h.index.update({ ...h.file, references: [local, hint] });
    await h.view.setRoot(h.symbol('run'));
    assert.equal(h.index.relations(h.symbol('run').id, 'callees')[0].callKind, 'ai-candidate');
    assert.deepEqual((await h.query('callees', 1)).items, [{ name: 'leaf', path: h.file.uri, line: 4, candidate: true }]);
    await h.view.setRoot(h.symbol('leaf'));
    assert.deepEqual((await h.query('callers', 2)).items, [{ name: 'run', path: h.file.uri, line: 4, candidate: true }]);
  } finally { h.view.dispose(); }
});

test('Salgu invalidates displayed locations when the index changes but the current graph looks the same', async () => {
  const h = await salguHarness();
  try {
    await h.view.setRoot(h.symbol('run'));
    const graph = JSON.stringify(h.view.state.graph);
    assert.ok((await h.query('callees', 1)).items.length);
    await h.view.refresh();
    assert.equal(h.replies.length, 1);
    h.index.update({ ...h.file });
    await h.view.refresh();
    assert.equal(JSON.stringify(h.view.state.graph), graph);
    assert.ok(h.replies.at(-1).unavailable);
    await h.open(1);
    assert.deepEqual(h.opened, []);
  } finally { h.view.dispose(); }
});

test('Salgu caps displayed locations after filtering out callback registrations', async () => {
  const h = await salguHarness();
  try {
    const call = h.file.references.find(ref => ref.name === 'leaf')!;
    const many = Array.from({ length: 61 }, (_, i) => ({ ...call, id: String(i), location: { ...call.location, line: i } }));
    h.index.update({ ...h.file, references: many });
    await h.view.setRoot(h.symbol('run'));
    const reply = await h.query('callees', 1);
    assert.equal(reply.items.length, 60);
    assert.equal(reply.truncated, true);
    await h.open(1, 60);
    assert.deepEqual(h.opened, []);
    const registrations = Array.from({ length: 300 }, (_, i) => ({ ...call, id: String(i), name: 'cb' + i, callKind: 'registered' as const }));
    h.index.update({ ...h.file, references: [call], callbackRegistrations: registrations });
    await h.view.refresh();
    const limited = await h.query('callees', 2);
    assert.deepEqual(limited.items, [{ name: 'leaf', path: h.file.uri, line: 4, candidate: false }]);
    assert.equal(limited.truncated, false);
  } finally { h.view.dispose(); }
});

test('Salgu opens only the latest validated locations and drops stale responses', async () => {
  const h = await salguHarness();
  try {
    await h.view.setRoot(h.symbol('run'));
    const navigate = h.view.workspace.navigate;
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    h.view.workspace.navigate = async (...args: unknown[]) => { await wait; return navigate(...args); };
    const pending = h.query('callers', 1);
    h.view.workspace.navigate = navigate;
    await h.query('callees', 2);
    release();
    assert.equal(await pending, undefined);
    await h.open(2); await h.open(2, 99);
    assert.deepEqual(h.opened, [3]);
    await h.query('callers', 3); await h.open(2);
    await h.query('callees', 4);
    h.set('salgu.codeGuide', false); h.set('salgu.codeGuide', true); await h.open(4);
    await h.query('callees', 5);
    await h.view.handleMessage({ type: 'depth', value: 2 }); await h.open(5);
    await h.query('callees', 6);
    h.index.remove(h.file.uri); await h.open(6);
    assert.ok((await h.query('callees', 7)).unavailable);
    h.index.update(h.file); await h.view.refresh();
    const stale = h.query('callees', 8);
    h.index.remove(h.file.uri);
    assert.ok((await stale).unavailable);
    assert.deepEqual(h.opened, [3]);
  } finally { h.view.dispose(); }
});

test('function-name copying accepts Unicode snapshots and reports over-limit failure',async()=>{
  const h=harness(),replies:any[]=[];h.view.webview={webview:{postMessage:async(message:unknown)=>{replies.push(message);}}};
  try{
    await h.view.handleMessage({type:'copyFunctionName',requestId:'unicode',name:'task_함수'});
    assert.deepEqual(h.copied,['task_함수']);assert.equal(replies.at(-1)?.ok,true);
    await h.view.handleMessage({type:'copyFunctionName',requestId:'too-long',name:'a'.repeat(4097)});
    assert.equal(h.copied.length,1);assert.equal(replies.at(-1)?.requestId,'too-long');assert.equal(replies.at(-1)?.ok,false);
  }finally{h.view.dispose();}
});
test('macro candidate definitions use the current validated location registry',async()=>{
  const h=harness(),main=pathToFileURL('main.c').href,a=pathToFileURL('a.h').href,b=pathToFileURL('b.h').href;
  const location=(uri:string)=>({uri,start:0,end:5,line:0,column:0,endLine:0,endColumn:5});
  const macro=(id:string,uri:string)=>({id,name:'CHECK',kind:'macro' as const,definition:true,pointer:false,storage:'global' as const,conditions:[],location:location(uri),extent:location(uri)});
  const first=macro('macro-a',a),second=macro('macro-b',b),run={...macro('run',main),kind:'function' as const,name:'run'};
  for(const symbol of [first,second])h.index.update({uri:symbol.location.uri,text:'#define CHECK(x) x',symbols:[symbol],references:[],includes:[],issues:[]});
  h.index.update({uri:main,text:'void run(void){CHECK(1);}',symbols:[run],references:[{id:'macro-use',name:'CHECK',kind:'call',access:'read',functionId:run.id,ownerId:run.id,location:location(main),conditions:[],macroIds:[first.id,second.id]}],includes:[],issues:[]});
  h.view.root={id:run.id,name:run.name,uri:main};h.view.state.mode='callees';
  try{
    await h.view.refresh();assert.equal(h.view.state.graph.root.children.length,1);
    assert.equal(h.view.locations.get(first.id).location.uri,a);assert.equal(h.view.locations.get(second.id).location.uri,b);
    h.index.remove(b);await h.view.refresh();assert.equal(h.view.locations.has(second.id),false);
    await h.view.handleMessage({type:'open',id:second.id});
  }finally{h.view.dispose();}
});

test('status-only refresh preserves the graph while source and graph settings invalidate it', async () => {
  const h = harness(), uri = pathToFileURL('graph-refresh.c').href;
  const location = { uri, start: 5, end: 9, line: 0, column: 5, endLine: 0, endColumn: 9 };
  const symbol = { id: uri + '#5', name: 'root', kind: 'function' as const, definition: true, pointer: false,
    storage: 'global' as const, conditions: [], location, extent: location };
  const file = { uri, text: 'void root(void){}', symbols: [symbol], references: [], includes: [], issues: [] };
  h.index.update(file); h.view.root = { id: symbol.id, name: symbol.name, uri };
  const original = h.index.graph.bind(h.index); let builds = 0;
  h.index.graph = (...args: Parameters<typeof original>) => { builds++; return original(...args); };
  try {
    await h.view.refresh(); const first = h.view.state.graph;
    await h.view.refresh(); await h.view.refresh();
    assert.equal(h.view.state.graph, first);
    assert.equal(builds, 1);
    h.index.update({ ...file, text: 'void root(void){ }' }); await h.view.refresh();
    assert.equal(builds, 2);
    h.view.state.depth = 2; await h.view.refresh();
    assert.equal(builds, 3);
  } finally { h.view.dispose(); }
});

test('Combined alignments keep the requested sidebar full height and restore center on exit', async () => {
  const h = harness();
  try {
    for (const [layout, alignment] of [['combined-keep-left-sidebar', 'Right'], ['combined-center', 'Center'], ['combined-keep-right-sidebar', 'Left'], ['combined-full-width', 'Justify']]) {
      h.commands.length = 0;
      await h.update(layout);
      assert.equal(h.view.state.contextLayout, layout);
      assert.deepEqual(h.commands, ['workbench.action.positionPanelBottom', `workbench.action.alignPanel${alignment}`]);
    }
    h.commands.length = 0;
    await h.update('separate');
    assert.ok(h.commands.includes('workbench.action.alignPanelCenter'));
    assert.ok(h.commands.includes('dynsight.context.focus'));
    await h.update('combined-keep-left-sidebar'); h.commands.length = 0;
    await h.update('combined');
    assert.deepEqual(h.commands, ['workbench.action.alignPanelCenter']);
    assert.deepEqual(h.errors, []);
  } finally { h.view.dispose(); }
});

test('stored explicit alignment is restored on opening; default Combined leaves user alignment alone', async () => {
  for (const layout of ['combined', 'combined-keep-left-sidebar', 'combined-center', 'combined-keep-right-sidebar']) {
    const h = harness(layout);
    try {
      await h.view.applyPanelLayout();
      assert.equal(h.commands.length, layout === 'combined' ? 0 : 2);
      assert.equal(h.view.state.contextLayout, layout);
    } finally { h.view.dispose(); }
  }
});

test('rapid changes cannot apply an older panel alignment after the final choice', async () => {
  const h = harness();
  let release!: () => void, entered!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  h.pause(async () => { entered(); await pending; });
  try {
    const first = h.update('combined-full-width'); await started;
    const middle = h.update('combined-keep-left-sidebar');
    const last = h.update('combined-keep-right-sidebar');
    h.pause(); release(); await Promise.all([first, middle, last]);
    assert.equal(h.view.state.contextLayout, 'combined-keep-right-sidebar');
    assert.deepEqual(h.commands.filter(command => command.includes('alignPanel')), ['workbench.action.alignPanelLeft']);
    assert.deepEqual(h.errors, []);
  } finally { release(); h.view.dispose(); }
});
