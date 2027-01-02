import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import { buildSync } from 'esbuild';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';
import path from 'node:path';
import { createAnalyzer } from '../src/analyzer';
import { contextualizeFacts } from '../src/build-analysis';
import { RelationIndex } from '../src/relations';
import { runNavigation, type NavigationQuery } from '../src/navigation-query';

const require = createRequire(path.resolve('package.json'));
const bundle = buildSync({ entryPoints: ['src/view.ts'], bundle: true, write: false, platform: 'node', format: 'cjs', external: ['vscode'] }).outputFiles[0].text;
let analyzer: Awaited<ReturnType<typeof createAnalyzer>>;
before(async () => { analyzer = await createAnalyzer(path.resolve('node_modules/web-tree-sitter/web-tree-sitter.wasm'), path.resolve('node_modules/tree-sitter-c/tree-sitter-c.wasm')); });
class Emitter {
  listeners = new Set<(value: any) => void>();
  event = (listener: (value: any) => void) => { this.listeners.add(listener); return { dispose: () => this.listeners.delete(listener) }; };
  fire(value?: any) { for (const listener of this.listeners) listener(value); }
  dispose() { this.listeners.clear(); }
}
const uri = 'file:///navigation.c';
const source = 'int value; void D(void){} void C(void){D();} void B(void){C();} void SideLeaf(void){} void Side(void){SideLeaf();} void A(void){B();Side();value++;} void Entry(void){A();} void Top(void){Entry();}';
async function harness(saved = new Map<string, unknown>()) {
  const changed = new Emitter(), settings = new Emitter(), diagnosticsChanged = new Emitter();
  const index = new RelationIndex(); index.update(analyzer.analyze(uri, source));
  const opened: any[] = [], messages: any[] = [], notices: string[] = [];
  const liveText = new Map<string, string>();
  const config = new Map<string, unknown>(); let writing: (() => Promise<void>) | undefined, notifying: (() => Promise<void>) | undefined,
    opening: (() => Promise<unknown>) | undefined, input: string | undefined, activeEditor: unknown;
  const storage = { get: (key: string) => saved.get(key), update: async (key: string, value: unknown) => {
    await writing?.(); saved.set(key, JSON.parse(JSON.stringify(value)));
  } };
  const vscode = { EventEmitter: Emitter,
    Selection: class { constructor(public start: number, public column: number, public end: number, public endColumn: number) {} },
    Range: class { constructor(public start: number, public column: number, public end: number, public endColumn: number) {} },
    ViewColumn: { One: 1 }, Uri: { parse: (value: string) => ({ toString: () => value, path: value }), joinPath: (_base: unknown, file: string) => file },
    workspace: { getConfiguration: () => ({ get: (key: string, fallback: unknown) => config.get(key) ?? fallback }),
      onDidChangeConfiguration: settings.event, asRelativePath: (value: unknown) => String(value),
      openTextDocument: async (document: { toString(): string }) => ({ getText: (range?: { start: number; column: number; endColumn: number }) => {
        const key = document.toString(), text = liveText.get(key) ?? index.fileAt(key)?.text ?? '';
        return range ? text.split(/\r?\n/)[range.start]?.slice(range.column, range.endColumn) : text;
      } }) },
    window: { state: { focused: true }, get activeTextEditor() { return activeEditor; }, showTextDocument: async (document: any, options: any) => {
      opened.push({ uri: document.toString(), options }); return await opening?.() ?? { document: { uri: document } };
    },
      showWarningMessage: async (message: string) => { notices.push(message); await notifying?.(); }, showInformationMessage: async (message: string) => { notices.push(message); await notifying?.(); },
      showInputBox: async () => input }, commands: { executeCommand: async () => {} } };
  const module = { exports: {} as any };
  runInNewContext(bundle, { module, exports: module.exports, process, Buffer, URL, setTimeout, clearTimeout,
    require: (name: string) => name === 'vscode' ? vscode : require(name) });
  const workspace = { foreground: true, setForeground(active: boolean) { this.foreground = active; }, isTyping: () => false,
    index, basicIndex: index, indexFor: (_uri: string) => index, beginEditorNavigation: () => undefined,
    changed, diagnosticsChanged, failures: new Map(), skipInactive: true,
    analyzeCallbacks: true, status: 'Index ready', buildMembership: () => 'included', buildProfile: undefined as any,
    navigate: async <Q extends NavigationQuery>(target: RelationIndex, query: Q) => ({ value: runNavigation(target, query) }) };
  const view = new module.exports.RelationView(workspace, {}, undefined, storage);
  view.webview = { visible: true, webview: { postMessage: async (message: any) => { messages.push(message); } } };
  view.state.mode = 'callees';
  const root = (name = 'A') => view.setRoot(index.symbols().find(s => s.name === name && s.definition));
  await root();
  const node = (name: string, direction?: string) => [...view.nodes.values()].find((n: any) => n.name === name && (!direction || n.direction === direction)) as any;
  const update = (text: string) => { index.update(analyzer.analyze(uri, text)); return view.refresh(); };
  return { view, workspace, index, root, node, opened, notices, messages, saved, update, liveText,
    activateEditor: (editor: unknown) => { activeEditor = editor; },
    writing: (action?: () => Promise<void>) => { writing = action; }, notifying: (action?: () => Promise<void>) => { notifying = action; }, input: (value?: string) => { input = value; },
    opening: (action?: () => Promise<unknown>) => { opening = action; },
    preference: (key: string, value: unknown) => { config.set(key, value); settings.fire({ affectsConfiguration: (name: string) => name === 'dynsight.' + key }); } };
}
const graph = (view: any) => JSON.stringify(view.state.graph);

for (const mode of ['callees', 'both']) test(`${mode} previews function bodies and keeps individual call sites selectable`, async () => {
  const h = await harness();
  try {
    const product = 'file:///product.c', stage = 'file:///stage.c';
    const source = 'static void preprocess(void);\nvoid (*cb)(void) = preprocess;\nstatic void preprocess(void){}\nvoid direct(void){}';
    const caller = 'extern void (*cb)(void);\nvoid direct(void);\nvoid run(void){direct(); cb(); direct();}';
    analyzer.derive([analyzer.analyze(product, source), analyzer.analyze(stage, caller)]).forEach(file => h.index.update(file));
    h.view.state.mode = mode;
    await h.root('run');
    for (const [name, kind, call] of [['direct', 'direct', 'direct();'], ['preprocess', 'inferred', 'cb();']]) {
      const node = h.node(name);
      assert.equal(node.callKind, kind);
      await h.view.handleMessage({ type: 'selectNode', key: node.key });
      assert.equal(h.view.state.context.location.uri, product);
      assert.equal(h.view.state.context.location.start, source.lastIndexOf(name + '(void)'));
      await h.view.handleMessage({ type: 'preview', key: node.key, id: node.sites.at(-1).id });
      assert.equal(h.view.state.context.location.uri, stage);
      assert.equal(h.view.state.context.location.start, caller.lastIndexOf(call));
    }
    assert.equal(h.view.state.graph.root.name, 'run');
    assert.equal(h.opened.length, 0);
  } finally { h.view.dispose(); }
});

test('a registered callback previews its definition only when invoked', async () => {
  const h = await harness();
  try {
    const text = 'void target(void){}\nvoid setup(void){void (*fp)(void)=target;}\nvoid run(void){void (*fp)(void)=target; fp();}';
    analyzer.derive([analyzer.analyze(uri, text)], undefined, undefined, false).forEach(file => h.index.update(file));
    for (const [root, expected] of [['setup', 'target;'], ['run', 'target(void)']]) {
      await h.root(root);
      const node = h.node('target');
      assert.equal(node.callKind, 'registered');
      await h.view.handleMessage({ type: 'selectNode', key: node.key });
      assert.equal(h.view.state.context.location.start, text.indexOf(expected));
    }
  } finally { h.view.dispose(); }
});

test('call journey remembers separate paths and replays a hidden function in Context without changing the tree', async () => {
  const h = await harness();
  try {
    const select = (name: string) => h.view.handleMessage({ type: 'selectNode', key: h.node(name).key });
    await select('B'); await select('C'); await select('C'); await select('Side');
    const steps = h.view.state.journey;
    assert.deepEqual(Array.from(steps, (s: any) => s.name), ['A', 'B', 'C', 'A', 'Side']);
    const replay = { type: 'previewJourney', index: 2, key: steps[2].key, id: steps[2].id };
    await h.view.handleMessage({ type: 'collapse', key: h.node('B').key });
    assert.equal(h.node('C'), undefined);
    const tree = graph(h.view), history = h.view.expansionHistory.length;
    await h.view.handleMessage(replay);
    assert.equal(h.view.state.context.label, 'C');
    assert.equal(h.view.state.context.location.start, source.indexOf('C(void)'));
    assert.equal(h.view.state.journeyIndex, 2);
    assert.equal(h.view.expansionHistory.length, history);
    assert.equal(graph(h.view), tree);
    assert.equal(h.opened.length, 0);
    await h.view.handleMessage({ type: 'back' });
    assert.equal(h.view.state.journey.length, 5);
    await h.root('Side');
    await h.view.handleMessage(replay);
    assert.equal(h.view.state.context.label, 'Side');
    assert.equal(h.view.state.journey?.length ?? 0, 0);
  } finally { h.view.dispose(); }
});

test('call journey explicitly reveals the same line on repeat visits but leaves ordinary refreshes alone', async () => {
  const h = await harness();
  try {
    const separate: any[] = [];
    h.view.contextView = { visible: true, webview: { postMessage: (message: any) => separate.push(message) } };
    await h.view.handleMessage({ type: 'selectNode', key: h.node('B').key });
    const { key, id } = h.view.state.journey[1];
    for (const layout of ['combined', 'separate']) {
      h.view.state.contextLayout = layout;
      const messages = layout === 'combined' ? h.messages : separate;
      for (let i = 0; i < 2; i++) {
        await h.view.handleMessage({ type: 'previewJourney', index: 1, key, id });
        assert.equal(messages.at(-1).revealContext, true);
      }
      await h.view.refresh();
      assert.ok(!messages.at(-1).revealContext);
    }
  } finally { h.view.dispose(); }
});

test('call journey follows exact deep branches in both directions and rejects stale source', async () => {
  const h = await harness();
  try {
    h.view.state.mode = 'both'; h.view.state.depth = 2; await h.root();
    for (const name of ['Top', 'C']) await h.view.handleMessage({ type: 'selectNode', key: h.node(name).key });
    const steps = h.view.state.journey;
    assert.deepEqual(Array.from(steps, (s: any) => s.key), ['A', 'Entry', 'Top', 'A', 'B', 'C'].map(name => h.node(name).key));
    h.preference('callGraphDirection', 'callees-left');
    await h.view.refresh();
    assert.equal(h.view.state.journey.length, 6);
    h.index.update(analyzer.analyze(uri, '\n' + source));
    const previous = h.view.state.context;
    await h.view.handleMessage({ type: 'previewJourney', index: 1, key: steps[1].key, id: steps[1].id });
    assert.equal(h.view.state.context, previous);
    await h.view.refresh();
    assert.equal(h.view.state.journey?.length ?? 0, 0);
  } finally { h.view.dispose(); }
});

test('call journey follows callback references through the last function and its sibling declaration', async () => {
  const h = await harness();
  try {
    await h.update([
      'void apply(void);',
      'void bind(void (*callback)(void));',
      'void analyze(void){}',
      'void on_data(void){analyze();}',
      'void apply(void){bind(on_data);}',
      'void configure(void){apply();}',
      'void start(void){bind(configure);}'
    ].join('\n'));
    h.view.state.mode = 'references'; h.view.state.depth = 4; await h.root('analyze');
    const visit = (node: any) => h.view.handleMessage({ type: 'selectNode', key: node.key });
    const names = () => Array.from(h.view.state.journey, (step: any) => step.name);
    await visit(h.node('on_data'));
    await visit(h.node('start'));
    assert.deepEqual(names(), ['analyze', 'on_data', 'apply', 'configure', 'start']);
    const declaration = h.node('apply').children.find((n: any) => n.definition === false);
    await visit(declaration);
    const step = h.view.state.journey.at(-1);
    assert.equal(step.key, declaration.key);
    assert.equal(step.location.line, 0);
    const apply = h.view.state.journey[2];
    await h.view.handleMessage({ type: 'previewJourney', index: 2, key: apply.key, id: apply.id });
    assert.equal(h.view.state.context.location.line, 4);
  } finally { h.view.dispose(); }
});

test('call journey records a function reference selected in the details popup', async () => {
  const h = await harness();
  try {
    await h.update('void A(void){}\nvoid bind(void (*fn)(void));\nvoid setup(void){bind(A);}');
    h.view.state.mode = 'references'; await h.root();
    const { key, sites } = h.node('setup');
    assert.equal(sites[0].kind, 'reference');
    await h.view.handleMessage({ type: 'preview', key, id: sites[0].id });
    assert.equal(h.view.state.journey?.at(-1).key, key);
    assert.equal(h.view.state.context.location.start, sites[0].location.start);
  } finally { h.view.dispose(); }
});

test('call journey distinguishes recursive occurrences and ignores variable references', async () => {
  const h = await harness();
  try {
    await h.update('void A(void){A();} void (*fp)(void) = A;');
    h.view.state.mode = 'references'; await h.root();
    const [recursive, reference] = h.view.state.graph.root.children;
    await h.view.handleMessage({ type: 'selectNode', key: recursive.key });
    await h.view.handleMessage({ type: 'selectNode', key: reference.key });
    assert.deepEqual(Array.from(h.view.state.journey, (s: any) => s.key), ['root', recursive.key]);
  } finally { h.view.dispose(); }
});

test('call journey from the previous root cannot change Context while switching roots', async () => {
  const h = await harness();
  try {
    await h.view.handleMessage({ type: 'selectNode', key: h.node('B').key });
    const { key, id } = h.view.state.journey[0];
    const switching = h.root('Entry');
    await h.view.handleMessage({ type: 'previewJourney', index: 0, key, id });
    await switching;
    assert.equal(h.view.state.context.label, 'Entry');
  } finally { h.view.dispose(); }
});

for (const order of ['before', 'after']) test('call journey replays the unique definition when previewing a site ' + order + ' visiting the node', async () => {
  const h = await harness();
  try {
    await h.update('void B(void){}\nvoid A(void){\n  B();\n  B();\n}');
    await h.root();
    const { key, sites } = h.node('B');
    if (order === 'after') await h.view.handleMessage({ type: 'selectNode', key });
    await h.view.handleMessage({ type: 'preview', key, id: sites[1].id });
    assert.equal(h.view.state.context.location.line, 3);
    const [root, step] = h.view.state.journey;
    await h.view.handleMessage({ type: 'previewJourney', index: 0, key: root.key, id: root.id });
    await h.view.handleMessage({ type: 'previewJourney', index: 1, key, id: step.id });
    assert.equal(h.view.state.context.location.line, 0);
  } finally { h.view.dispose(); }
});

test('call journey retains the chosen grouped caller site and definition', async () => {
  const h = await harness();
  try {
    for (const folder of ['a', 'b']) h.index.update(analyzer.analyze('file:///' + folder + '/data.c', 'static void apply(void){\nD();\n}'));
    h.view.state.mode = 'callers'; await h.root('D');
    const group = h.node('apply'), key = group.key;
    await h.view.handleMessage({ type: 'selectNode', key });
    for (const [type, id] of [['preview', group.sites[1].id], ['open', group.definitionCandidates[1].id]]) {
      await h.view.handleMessage({ type, id, key });
      await h.view.handleMessage({ type: 'preview', id: h.node('D').symbolId });
      await h.view.handleMessage({ type: 'previewJourney', index: 1, key, id });
      assert.equal(h.view.state.context.location.uri, 'file:///b/data.c');
      assert.equal(h.view.state.context.location.line, type === 'open' ? 0 : 1);
    }
  } finally { h.view.dispose(); }
});

test('opening a call restores a missed native selection only in the active editor', async () => {
  const h = await harness();
  try {
    const site = h.node('B').sites[0], missed = { isEqual: () => false };
    const editor = { selection: missed };
    h.opening(async () => editor);
    await h.view.handleMessage({ type: 'open', id: site.id });
    assert.equal(editor.selection, missed, 'do not move the cursor in a different editor');
    h.activateEditor(editor);
    await h.view.handleMessage({ type: 'open', id: site.id });
    assert.equal(editor.selection, h.opened.at(-1).options.selection);
    assert.equal(h.opened.at(-1).options.selection.column, site.location.column);
    const correct = editor.selection = { isEqual: () => true };
    await h.view.handleMessage({ type: 'open', id: site.id });
    assert.equal(editor.selection, correct, 'do not emit another selection when VS Code already applied it');
  } finally { h.view.dispose(); }
});

test('a grouped caller previews and opens the non-first file and definition', async () => {
  const h = await harness();
  try {
    for (const folder of ['a', 'b']) h.index.update(analyzer.analyze('file:///' + folder + '/data.c',
      'static void apply(void){\nD();\n}'));
    h.view.state.mode = 'callers';
    await h.root('D');
    const group = h.node('apply');
    assert.equal(group.sites.length, 2);
    await h.view.handleMessage({ type: 'selectNode', key: group.key });
    const id = group.sites[1].id;
    await h.view.handleMessage({ type: 'preview', id });
    assert.equal(h.view.state.context.location.uri, 'file:///b/data.c');
    assert.equal(h.view.state.context.location.line, 1);
    await h.view.handleMessage({ type: 'open', id });
    assert.equal(h.opened.at(-1).uri, 'file:///b/data.c');
    assert.equal(h.opened.at(-1).options.selection.start, 1);
    await h.view.handleMessage({ type: 'open', id: group.definitionCandidates[1].id });
    assert.equal(h.opened.at(-1).uri, 'file:///b/data.c');
    assert.equal(h.opened.at(-1).options.selection.start, 0);
  } finally { h.view.dispose(); }
});

async function openPanel() {
  const h = await harness(), incoming = new Emitter(), visibility = new Emitter(), disposed = new Emitter();
  const panel = h.view.webview;
  Object.assign(panel.webview, { asWebviewUri: (file: string) => file, onDidReceiveMessage: incoming.event });
  Object.assign(panel, { onDidChangeVisibility: visibility.event, onDidDispose: disposed.event });
  h.view.resolveWebviewView(panel);
  const html = (): string => panel.webview.html;
  const id = () => html().match(/data-panel="(\d+)"/)?.[1];
  const show = (visible: boolean) => { panel.visible = visible; visibility.fire(); };
  return { ...h, html, id, incoming, show, close: () => { disposed.fire(); h.view.dispose(); } };
}

test('an unresponsive panel retries once, rejects late readiness and supports manual recovery', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const p = await openPanel();
  try {
    const first = p.html(), old = p.id();
    t.mock.timers.tick(5000);
    assert.notEqual(p.html(), first, 'reload a missing startup script');
    assert.match(p.html(), /webview\.js/);
    p.incoming.fire({ type: 'ready', panel: old });
    t.mock.timers.tick(5000);
    const failed = p.html();
    assert.match(failed, /Retry/);
    assert.doesNotMatch(failed, /webview\.js/);
    t.mock.timers.tick(30000);
    assert.equal(p.html(), failed, 'no retry loop');
    p.incoming.fire({ type: 'retryPanel', panel: p.id() });
    const recovered = p.html();
    assert.match(recovered, /webview\.js/);
    p.incoming.fire({ type: 'ready', panel: p.id() });
    t.mock.timers.tick(15000);
    assert.equal(p.html(), recovered);
  } finally { p.close(); }
});

test('panel recovery suspends while hidden and checks the retained document on each return', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const p = await openPanel();
  try {
    const first = p.html();
    p.show(false);
    t.mock.timers.tick(15000);
    assert.equal(p.html(), first);
    p.show(true);
    const loaded = p.html();
    assert.notEqual(loaded, first, 'immediately replace an uninitialized document on return');
    p.incoming.fire({ type: 'ready', panel: p.id() });
    p.show(false); p.show(true);
    const check = p.messages.find(m => m.type === 'checkPanel');
    assert.ok(check);
    const reply = { type: 'panelStatus', panel: p.id(), request: check.request };
    p.incoming.fire(reply);
    t.mock.timers.tick(15000);
    assert.equal(p.html(), loaded);
    p.show(false); p.show(true);
    p.incoming.fire(reply);
    t.mock.timers.tick(5000);
    assert.notEqual(p.html(), loaded, 'an old reply cannot mask a dead panel');
  } finally { p.close(); }
});

test('symbol search opens indexed function and variable declarations from the current results', async () => {
  const h = await harness();
  try {
    await h.view.handleMessage({ type: 'searchSymbols', requestId: 1, query: '  VAL ' });
    const values = h.messages.find(m => m.type === 'symbolSearchResults' && m.requestId === 1)?.results;
    assert.equal(values?.[0]?.name, 'value');
    assert.equal(values?.[0]?.kind, 'variable');
    await h.view.handleMessage({ type: 'openSearchSymbol', requestId: 1, id: values[0].id });
    assert.equal(h.opened.at(-1)?.uri, uri);
    assert.equal(h.opened.at(-1)?.options.selection.column, source.indexOf('value'));
    assert.equal(h.view.state.graph.root.name, 'value');

    await h.view.handleMessage({ type: 'searchSymbols', requestId: 2, query: 'D' });
    const functions = h.messages.find(m => m.type === 'symbolSearchResults' && m.requestId === 2)?.results;
    assert.equal(functions?.[0]?.kind, 'function');
    assert.equal(functions?.[0]?.name, 'D');
    await h.view.handleMessage({ type: 'openSearchSymbol', requestId: 1, id: functions[0].id });
    assert.equal(h.opened.length, 1, 'an older search cannot open a result');
    h.view.state.locked = true;
    await h.view.handleMessage({ type: 'openSearchSymbol', requestId: 2, id: functions[0].id });
    assert.equal(h.opened.at(-1)?.options.selection.column, source.indexOf('D(void)'));
    assert.equal(h.view.state.graph.root.name, 'value', 'explicit source navigation preserves a pinned relation');
  } finally { h.view.dispose(); }
});

test('symbol search distinguishes prototypes and opens their source while showing both sides of the definition', async () => {
  const h = await harness();
  try {
    await h.update('int A(void);\nint B(void){return 2;}\nint A(void){return B();}\nint Caller(void){return A();}');
    h.view.state.mode = 'both';
    await h.view.handleMessage({ type: 'searchSymbols', requestId: 1, query: 'A' });
    const results = h.messages.find(m => m.type === 'symbolSearchResults').results;
    const declaration = results.find((s: any) => s.line === 0), definition = results.find((s: any) => s.line === 2);
    assert.equal(declaration.definition, false);
    assert.equal(definition.definition, true);
    await h.view.handleMessage({ type: 'openSearchSymbol', requestId: 1, id: declaration.id });
    assert.equal(h.opened.at(-1).options.selection.start, 0);
    assert.equal(h.view.state.graph.root.symbolId, definition.id);
    assert.equal(h.view.state.graph.callers[0].symbolId, h.index.symbolsNamed('Caller')[0].id);
    assert.equal(h.view.state.graph.root.children[0].symbolId, h.index.symbolsNamed('B')[0].id);
  } finally { h.view.dispose(); }
});

test('searching an extern opens the header and shows references at the variable definition', async () => {
  const h = await harness(), header = 'file:///state.h';
  try {
    h.index.update(analyzer.analyze(header, 'extern int value;'));
    const decl = h.index.fileAt(header)!.symbols[0];
    await h.view.handleMessage({ type: 'searchSymbols', requestId: 1, query: 'value' });
    await h.view.handleMessage({ type: 'openSearchSymbol', requestId: 1, id: decl.id });
    assert.equal(h.opened.at(-1).uri, header);
    assert.equal(h.view.state.graph.root.symbolId, h.index.symbolsNamed('value').find(s => s.definition)!.id);
    assert.equal(h.view.state.graph.root.children[0].sites[0].access, 'readwrite');
  } finally { h.view.dispose(); }
});

test('searching an ambiguous prototype preserves a pin or offers the actual definitions when following', async () => {
  const h = await harness(), header = 'file:///api.h';
  try {
    h.index.update(analyzer.analyze(header, 'void D(void);'));
    h.index.update(analyzer.analyze('file:///other.c', 'void D(void){}'));
    const decl = h.index.fileAt(header)!.symbols[0];
    const ids = h.index.symbolsNamed('D').filter(s => s.definition).map(s => s.id);
    const open = async (requestId: number) => {
      await h.view.handleMessage({ type: 'searchSymbols', requestId, query: 'D' });
      await h.view.handleMessage({ type: 'openSearchSymbol', requestId, id: decl.id });
    };
    h.view.state.locked = true;
    await open(1);
    assert.equal(h.opened.at(-1).uri, header);
    assert.equal(h.view.state.graph.root.name, 'A');
    assert.equal(h.view.state.candidates.length, 0);
    h.view.state.locked = false;
    await open(2);
    assert.equal(h.view.state.graph, undefined);
    assert.deepEqual(Array.from(h.view.state.candidates, (s: any) => s.id).sort(), ids.sort());
    await h.view.handleMessage({ type: 'choose', id: ids[1] });
    assert.equal(h.view.state.graph.root.symbolId, ids[1]);
    assert.equal(h.opened.at(-1).uri, header);
  } finally { h.view.dispose(); }
});

test('a search candidate replaced at the same offset cannot select a different symbol kind', async () => {
  const h = await harness(), header = 'file:///api.h', other = 'file:///other.c';
  try {
    h.index.update(analyzer.analyze(header, 'void D(void);'));
    h.index.update(analyzer.analyze(other, 'void D(void){}'));
    const decl = h.index.fileAt(header)!.symbols[0], old = h.index.fileAt(other)!.symbols[0];
    await h.view.handleMessage({ type: 'searchSymbols', requestId: 1, query: 'D' });
    await h.view.handleMessage({ type: 'openSearchSymbol', requestId: 1, id: decl.id });
    h.index.update(analyzer.analyze(other, 'int  D;'));
    assert.equal(h.index.fileAt(other)!.symbols[0].id, old.id);
    await h.view.handleMessage({ type: 'choose', id: old.id });
    assert.equal(h.view.state.graph, undefined);
    assert.equal(h.view.state.candidates.length, 1);
    assert.equal(h.view.state.candidates[0].location.uri, uri);
  } finally { h.view.dispose(); }
});

test('a static prototype with an implementation in only one including file still needs a choice', async () => {
  const h = await harness(), header = 'file:///api.h';
  try {
    h.index.update(analyzer.analyze(header, 'static void local(void);'));
    h.index.update(analyzer.analyze('file:///one.c', '#include "api.h"\nstatic void local(void){}'));
    h.index.update(analyzer.analyze('file:///two.c', '#include "api.h"\n'));
    const decl = h.index.fileAt(header)!.symbols[0];
    await h.view.handleMessage({ type: 'searchSymbols', requestId: 1, query: 'local' });
    await h.view.handleMessage({ type: 'openSearchSymbol', requestId: 1, id: decl.id });
    assert.equal(h.view.state.graph, undefined);
    assert.deepEqual(Array.from(h.view.state.candidates, (s: any) => s.location.uri).sort(), [header, 'file:///one.c']);
  } finally { h.view.dispose(); }
});

test('search keeps the selected declaration when no matching definition exists', async () => {
  const h = await harness(), header = 'file:///missing.h';
  try {
    h.index.update(analyzer.analyze(header, 'int missing(void);\nint missing(void);'));
    const decl = h.index.fileAt(header)!.symbols[1];
    await h.view.handleMessage({ type: 'searchSymbols', requestId: 1, query: 'missing' });
    await h.view.handleMessage({ type: 'openSearchSymbol', requestId: 1, id: decl.id });
    assert.equal(h.view.state.graph.root.symbolId, decl.id);
    assert.equal(h.view.state.candidates.length, 0);
  } finally { h.view.dispose(); }
});

test('a declaration replaced while opening the editor cannot redirect the relation', async () => {
  const h = await harness(), header = 'file:///api.h';
  try {
    h.index.update(analyzer.analyze(header, 'void D(void);'));
    const decl = h.index.fileAt(header)!.symbols[0];
    await h.view.handleMessage({ type: 'searchSymbols', requestId: 1, query: 'D' });
    h.opening(async () => { h.index.update(analyzer.analyze(header, 'void B(void);')); });
    await h.view.handleMessage({ type: 'openSearchSymbol', requestId: 1, id: decl.id });
    assert.equal(h.view.state.graph?.root.name, 'A');
  } finally { h.view.dispose(); }
});

test('search resolves a prototype in the selected paged build context', async () => {
  const h = await harness(), build = new RelationIndex('paged');
  try {
    const text = 'static int f(void);\nstatic int f(void){return 0;}';
    h.liveText.set(uri, text);
    for (const key of ['first', 'second']) build.update(contextualizeFacts(analyzer.analyze(uri, text),
      { profileId: 'p', unitId: key, key, prepared: { resolvedIncludes: [] } as any }));
    h.workspace.index = build;
    h.workspace.indexFor = () => build;
    const [decl, definition] = build.fileAt(uri, 'second')!.symbols;
    await h.view.handleMessage({ type: 'searchSymbols', requestId: 1, query: 'f' });
    await h.view.handleMessage({ type: 'openSearchSymbol', requestId: 1, id: decl.id });
    assert.equal(h.view.state.graph?.root.symbolId, definition.id);
    assert.equal(h.opened.at(-1).options.selection.start, 0);
  } finally { h.view.dispose(); build.dispose(); }
});

test('symbol search refuses stale editor coordinates and opens the refreshed symbol', async () => {
  const h = await harness();
  try {
    await h.view.handleMessage({ type: 'searchSymbols', requestId: 1, query: 'value' });
    const result = h.messages.find(m => m.type === 'symbolSearchResults')!.results[0];
    const edited = '// a line inserted before the declaration\n' + source;
    h.liveText.set(uri, edited);
    await h.view.handleMessage({ type: 'openSearchSymbol', requestId: 1, id: result.id });
    assert.equal(h.opened.length, 0, 'the index can lag an unsaved edit');

    h.index.update(analyzer.analyze(uri, edited));
    await h.view.handleMessage({ type: 'searchSymbols', requestId: 2, query: 'value' });
    const refreshed = h.messages.find(m => m.type === 'symbolSearchResults' && m.requestId === 2)!.results[0];
    await h.view.handleMessage({ type: 'openSearchSymbol', requestId: 2, id: refreshed.id });
    assert.equal(h.opened.at(-1)?.options.selection.start, 1);
  } finally { h.view.dispose(); }
});

test('symbol search can open a result after an unrelated file changes the index revision', async () => {
  const h = await harness();
  try {
    await h.view.handleMessage({ type: 'searchSymbols', requestId: 1, query: 'value' });
    const result = h.messages.find(m => m.type === 'symbolSearchResults')!.results[0];
    h.index.update(analyzer.analyze('file:///unrelated.c', 'int changed;'));
    await h.view.handleMessage({ type: 'openSearchSymbol', requestId: 1, id: result.id });
    assert.equal(h.opened.at(-1)?.uri, uri);
    assert.equal(h.opened.at(-1)?.options.selection.column, source.indexOf('value'));
  } finally { h.view.dispose(); }
});

test('symbol search revalidates a build result in the basic index after an unrelated save', async () => {
  const h = await harness(), build = new RelationIndex();
  try {
    build.update(contextualizeFacts(analyzer.analyze(uri, source), { profileId: 'p', unitId: 'unit', key: 'context-key', prepared: {} as any }));
    h.workspace.index = build;
    h.workspace.indexFor = () => h.workspace.index;
    await h.view.handleMessage({ type: 'searchSymbols', requestId: 1, query: 'value' });
    const result = h.messages.find(m => m.type === 'symbolSearchResults')!.results[0];
    assert.match(result.id, /^context-key#/);
    h.index.update(analyzer.analyze('file:///unrelated.c', 'int changed;'));
    h.workspace.index = h.index;
    await h.view.handleMessage({ type: 'openSearchSymbol', requestId: 1, id: result.id });
    assert.equal(h.opened.at(-1)?.uri, uri);
    assert.equal(h.view.state.graph.root.name, 'value');
  } finally { h.view.dispose(); build.dispose(); }
});

test('symbol search acknowledges a valid request sent as the extension loses foreground', async () => {
  const h = await harness();
  try {
    h.workspace.foreground = false;
    await h.view.handleMessage({ type: 'searchSymbols', requestId: 1, query: 'value' });
    const reply = h.messages.find(m => m.type === 'symbolSearchResults' && m.requestId === 1);
    assert.equal(reply?.unavailable, true);
    assert.equal(reply?.results.length, 0);
  } finally { h.view.dispose(); }
});

test('symbol search receives an index update and foreground transitions without duplicate notifications', async () => {
  const h = await harness();
  try {
    h.view.setWindowFocused(false);
    h.view.setWindowFocused(true);
    h.workspace.changed.fire();
    h.index.update(analyzer.analyze('file:///fresh.c', 'int newly_indexed;'));
    h.workspace.changed.fire();
    assert.deepEqual(h.messages.filter(m => m.type === 'symbolSearchIndex').map(m => m.active), [false, true, true]);
  } finally { h.view.dispose(); }
});

test('symbol search includes source-only files and keeps the build projection for covered files', async () => {
  const h = await harness(), uncovered = 'file:///outside-build.c', build = new RelationIndex();
  try {
    h.index.update(analyzer.analyze(uncovered, 'int candidate;'));
    h.index.update(analyzer.analyze(uri, 'int candidate_inactive;\n' +
      Array.from({ length: 35 }, (_, n) => `int candidate_covered_${n};`).join('\n')));
    build.update(analyzer.analyze(uri, 'int candidate_built;'));
    h.workspace.index = build;
    h.workspace.indexFor = target => target === uri ? build : h.index;
    await h.view.handleMessage({ type: 'searchSymbols', requestId: 1, query: 'candidate' });
    const results = h.messages.find(m => m.type === 'symbolSearchResults')!.results;
    assert.deepEqual(Array.from(results, (result: { name: string }) => result.name), ['candidate', 'candidate_built']);
    await h.view.handleMessage({ type: 'openSearchSymbol', requestId: 1, id: results[0].id });
    assert.equal(h.opened.at(-1)?.uri, uncovered);
    assert.equal(h.view.state.graph.root.name, 'candidate');
  } finally { h.view.dispose(); build.dispose(); }
});

test('symbol search refuses a symbol disabled by a refreshed build configuration', async () => {
  const h = await harness(), build = new RelationIndex();
  const buildSource = '#if MODE\nint candidate;\n#endif\nint always;';
  try {
    const file = analyzer.analyze(uri, buildSource);
    h.index.update(file); build.update(file);
    h.workspace.index = build;
    h.workspace.indexFor = () => build;
    await h.view.handleMessage({ type: 'searchSymbols', requestId: 1, query: 'candidate' });
    const result = h.messages.find(m => m.type === 'symbolSearchResults')!.results[0];
    build.update({ ...file, symbols: file.symbols.filter(symbol => symbol.name !== 'candidate') });
    await h.view.handleMessage({ type: 'openSearchSymbol', requestId: 1, id: result.id });
    assert.equal(h.opened.length, 0, 'an updated build can exclude a symbol without editing its source');
  } finally { h.view.dispose(); build.dispose(); }
});

test('symbol search adjusts the first line when VS Code decodes a source BOM', async () => {
  const h = await harness();
  try {
    h.index.update(analyzer.analyze(uri, '\uFEFFint candidate;\r\nint always;\n'));
    h.liveText.set(uri, 'int candidate;\nint always;\n');
    await h.view.handleMessage({ type: 'searchSymbols', requestId: 1, query: 'candidate' });
    const result = h.messages.find(m => m.type === 'symbolSearchResults')!.results[0];
    await h.view.handleMessage({ type: 'openSearchSymbol', requestId: 1, id: result.id });
    assert.equal(h.opened.at(-1)?.options.selection.column, 4);
    assert.equal(h.opened.at(-1)?.options.selection.endColumn, 13);
  } finally { h.view.dispose(); }
});

for (const [prefix, definition] of [['struct ', 'struct Safety { int state; };'], ['union ', 'union Safety { int state; };'],
  ['enum ', 'enum Safety { SAFE };'], ['', 'typedef int Safety;']])
test(`a missing ${prefix.trim() || 'typedef'} name clears stale previews and retries when the included header arrives`, async () => {
  const h = await harness();
  try {
    const text = `#include "types.h"\nstruct Command { ${prefix}Safety control; };`;
    h.index.update(analyzer.analyze(uri, text));
    await h.root('Command');
    const offset = text.indexOf('Safety');
    const editor = { document: { uri: { path: '/navigation.c', toString: () => uri },
      getWordRangeAtPosition: () => ({ start: offset }), offsetAt: (position: number) => position },
      selection: { isEmpty: false, start: offset, active: offset + 6 } };
    await h.view.handleMessage({ type: 'lock' });
    await h.view.track(editor);
    assert.equal(h.view.state.graph.root.name, 'Command');
    await h.view.handleMessage({ type: 'lock' });
    assert.equal(h.view.state.unresolvedType?.name, 'Safety');
    assert.equal(h.view.state.unresolvedType?.tag, prefix.trim() || undefined);
    assert.equal(h.view.state.graph, undefined);
    assert.equal(h.view.state.context, undefined);
    h.index.update(analyzer.analyze('file:///types.h', definition));
    h.workspace.changed.fire();
    await new Promise(resolve => setTimeout(resolve, 120));
    assert.equal(h.view.state.graph?.root.name, 'Safety');
    assert.equal(h.view.state.context.location.uri, 'file:///types.h');
    assert.equal(h.view.state.unresolvedType, undefined);
    h.index.remove('file:///types.h');
    h.workspace.changed.fire();
    await new Promise(resolve => setTimeout(resolve, 120));
    assert.equal(h.view.state.unresolvedType?.name, 'Safety');
  } finally { h.view.dispose(); }
});

for (const [prefix, definition] of [['struct ', 'struct Safety { int state; };'], ['', 'typedef int Safety;']])
test(`selecting an ambiguous ${prefix.trim() || 'typedef'} name offers only visible definitions`, async () => {
  const h = await harness();
  try {
    const text = `#include "a.h"\n#include "b.h"\nstruct Command { ${prefix}Safety control; };`;
    h.index.update(analyzer.analyze(uri, text));
    for (const name of ['a', 'other']) h.index.update(analyzer.analyze('file:///' + name + '.h', definition));
    const offset = text.indexOf('Safety');
    await h.view.track({ document: { uri: { path: '/navigation.c', toString: () => uri },
      getWordRangeAtPosition: () => ({ start: offset }), offsetAt: () => offset }, selection: { isEmpty: true, active: offset } });
    assert.equal(h.view.state.context.location.uri, 'file:///a.h');
    h.index.update(analyzer.analyze('file:///b.h', definition));
    h.workspace.changed.fire();
    await new Promise(resolve => setTimeout(resolve, 120));
    assert.deepEqual(h.view.state.candidates.map((s: any) => s.location.uri), ['file:///a.h', 'file:///b.h']);
    assert.equal(h.view.state.graph, undefined);
    await h.view.handleMessage({ type: 'choose', id: h.view.state.candidates[1].id });
    h.workspace.changed.fire();
    await new Promise(resolve => setTimeout(resolve, 120));
    assert.equal(h.view.state.context.location.uri, 'file:///b.h');
  } finally { h.view.dispose(); }
});

test('a cursor move during typing follows the replacement function once its source arrives', async () => {
  const h = await harness();
  try {
    const offset = source.indexOf('B(void)');
    const editor = { document: { uri: { path: '/navigation.c', toString: () => uri },
      getWordRangeAtPosition: () => ({ start: offset }), offsetAt: () => offset }, selection: { isEmpty: true, active: offset } };
    h.workspace.isTyping = () => true;
    await h.view.track(editor);
    assert.equal(h.view.state.graph.root.name, 'A');
    h.index.update(analyzer.analyze(uri, source.replace('B(void)', 'replacement(void)')));
    h.workspace.isTyping = () => false;
    h.workspace.changed.fire();
    await new Promise(resolve => setTimeout(resolve, 120));
    assert.equal(h.view.state.graph.root.name, 'replacement');
  } finally { h.view.dispose(); }
});

const selectedFunction = (name: string) => {
  const start = source.indexOf(name + '(void)');
  return { document: { uri: { path: '/navigation.c', toString: () => uri },
    getWordRangeAtPosition: () => ({ start }), offsetAt: (offset: number) => offset },
    selection: { isEmpty: false, start, active: start + name.length } };
};

test('selecting the same identifier again retries a lost graph and publishes both views', async () => {
  const h = await harness(), navigate = h.workspace.navigate;
  const contexts: any[] = [];
  h.view.contextView = { webview: { postMessage: async (message: any) => contexts.push(message) } };
  try {
    const editor = selectedFunction('B');
    h.workspace.navigate = async (index, query) => query.kind === 'graph' ? undefined as any : navigate(index, query);
    await h.view.track(editor);
    h.workspace.navigate = navigate;
    await h.view.track(editor);
    assert.equal(h.messages.filter(message => message.type === 'state').at(-1).state.graph.root.name, 'B');
    assert.equal(contexts.at(-1).context.label, 'B');
    assert.equal(contexts.at(-1).context.location.start, editor.selection.start);
  } finally { h.view.dispose(); }
});

for (const cause of ['missing file', 'editing', 'prior MAP match', 'MAP change during graph', 'lost graph'])
test('continuous source arrivals cannot postpone an editor selection after ' + cause, async () => {
  const h = await harness();
  try {
    const editor = selectedFunction('D');
    const navigate = h.workspace.navigate;
    if (cause === 'prior MAP match') h.view.state.buildMatch = 'Previous definition via MAP';
    if (cause === 'missing file' || cause === 'prior MAP match') h.index.remove(uri);
    if (cause === 'editing') h.workspace.isTyping = () => true;
    if (cause === 'lost graph' || cause === 'MAP change during graph') {
      h.workspace.navigate = async (index, query) => {
        if (query.kind === 'graph') {
          if (cause === 'lost graph') return undefined as any;
          h.view.linkMaps = { status: { active: 'updated.map' } };
        }
        return navigate(index, query);
      };
    }
    await h.view.track(editor);
    h.workspace.navigate = navigate;
    h.workspace.isTyping = () => false;
    h.index.update(analyzer.analyze(uri, source));
    for (let n = 0; n < 12; n++) {
      h.index.update(analyzer.analyze('file:///other-' + n + '.c', 'int other_' + n + ';'));
      h.workspace.changed.fire();
      await new Promise(resolve => setTimeout(resolve, 15));
    }
    assert.equal(h.view.state.graph?.root.name, 'D');
    assert.equal(h.view.state.context?.label, 'D');
  } finally { h.view.dispose(); }
});

test('an unresolved function click follows its definition during a continuous rebuild', async () => {
  const h = await harness();
  try {
    const caller = 'void test(void){D();}';
    h.index.update(analyzer.analyze(uri, caller));
    const start = caller.indexOf('D()');
    await h.view.track({ document: { uri: { path: '/navigation.c', toString: () => uri },
      getWordRangeAtPosition: () => ({ start }), offsetAt: (value: number) => value },
      selection: { isEmpty: true, active: start } });
    h.index.update(analyzer.analyze('file:///callee.c', 'void D(void){}'));
    for (let n = 0; n < 50 && h.view.state.context?.label !== 'D'; n++) {
      h.workspace.changed.fire();
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.equal(h.view.state.graph?.root.name, 'D');
    assert.equal(h.view.state.context?.location.uri, 'file:///callee.c');
  } finally { h.view.dispose(); }
});

for (const direct of [false,true]) test('a selected prototype follows a newly indexed definition during ' +
    (direct ? 'deferred analysis' : 'a rebuild'), async () => {
  const h = await harness();
  try {
    const caller = 'extern void work(void); void test(void){work();}';
    const start = caller.lastIndexOf('work');
    h.index.update(analyzer.analyze(uri, caller));
    Object.assign(h.workspace, { basicReady: direct, savedBasicReady: false });
    const editor = { document: { uri: { path: '/navigation.c', toString: () => uri },
      getWordRangeAtPosition: () => ({ start }), offsetAt: (p: number) => p }, selection: { isEmpty: true, active: start } };
    await h.view.track(editor);
    assert.equal(h.view.state.context?.location.uri, uri);
    await h.view.track(editor);
    h.index.update(analyzer.analyze('file:///work.c', 'void work(void){}'));
    Object.assign(h.workspace, { basicReady: true, savedBasicReady: !direct });
    h.workspace.changed.fire();
    await new Promise(resolve => setTimeout(resolve, 125));
    assert.equal(h.view.state.graph?.root.name, 'work');
    assert.equal(h.view.state.context?.location.uri, 'file:///work.c');
  } finally { h.view.dispose(); }
});

test('a late automatic retry cannot clear a new editor’s pending selection', { timeout: 3000 }, async () => {
  const h = await harness(), navigate = h.workspace.navigate;
  let enter!: () => void, release!: () => void;
  const waiting = new Promise<void>(resolve => { enter = resolve; });
  const delayed = new Promise<void>(resolve => { release = resolve; });
  try {
    h.workspace.isTyping = () => true;
    await h.view.track(selectedFunction('D'));
    h.workspace.isTyping = () => false;
    h.workspace.navigate = async (index, query) => {
      if (query.kind === 'selection' && query.uri === uri) { enter(); await delayed; }
      return navigate(index, query);
    };
    h.workspace.changed.fire();
    await waiting;
    const next = selectedFunction('B');
    next.document.uri = { path: '/new.c', toString: () => 'file:///new.c' };
    await h.view.track(next);
    h.index.update(analyzer.analyze(next.document.uri.toString(), source));
    h.workspace.changed.fire();
    release();
    await new Promise(resolve => setTimeout(resolve, 125));
    assert.equal(h.view.state.context?.location.uri, 'file:///new.c');
    assert.equal(h.view.state.graph?.root.name, 'B');
  } finally { release(); h.view.dispose(); }
});

test('a late engine selection cannot replace the latest cursor result', async () => {
  const h = await harness(), calls: number[] = [];
  const old = source.indexOf('B(void)'), latest = source.indexOf('D(void)');
  let unblock!: () => void;
  const held = new Promise<void>(resolve => { unblock = resolve; });
  const navigate = h.workspace.navigate;
  h.workspace.navigate = async (index, query) => {
    if (query.kind === 'selection') {
      calls.push(query.offset);
      if (query.offset === old) await held;
    }
    return navigate(index, query);
  };
  const editor = (offset: number) => ({ document: { uri: { path: '/navigation.c', toString: () => uri },
    getWordRangeAtPosition: () => ({ start: offset }), offsetAt: () => offset }, selection: { isEmpty: true, active: offset } });
  const earlier = h.view.track(editor(old), true);
  try {
    await h.view.track(editor(latest), true);
    assert.deepEqual(calls, [old, latest]);
    assert.equal(h.view.state.graph.root.name, 'D');
    unblock();
    assert.equal(await earlier, false);
    assert.equal(h.view.state.graph.root.name, 'D');
  } finally { unblock(); await earlier; h.view.dispose(); }
});

test('the toolbar pins the displayed root while a new selection is still building its graph', async () => {
  const h = await harness(), navigate = h.workspace.navigate;
  await h.view.handleMessage({ type: 'expand', key: h.node('B').key });
  const expanded = graph(h.view);
  let enter!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { enter = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  const calls: string[] = [];
  h.workspace.navigate = async (index, query) => {
    calls.push(query.kind);
    if (query.kind === 'graph' && query.root.name === 'D') { enter(); await held; }
    return navigate(index, query);
  };
  const loading = h.view.track(selectedFunction('D'));
  try {
    await started;
    assert.equal(h.view.state.graph.root.name, 'A');
    await h.view.handleMessage({ type: 'lock' });
    assert.equal(h.view.state.locked, true);
    assert.deepEqual(calls, ['selection', 'graph'], 'pinning the visible root must not wait behind the graph');
    release(); await loading;
    assert.equal(graph(h.view), expanded);
    assert.equal(h.view.state.graph.root.name, 'A');
    assert.equal(h.view.state.context.label, 'A');
    await h.view.handleMessage({ type: 'lock' });
    assert.equal(h.view.state.graph.root.name, 'D');
    assert.equal(h.view.state.context.label, 'D');
  } finally { release(); await loading; h.view.dispose(); }
});

test('pinning the same root during a depth change does not reinstate the old collapsed tree', async () => {
  const h = await harness();
  try {
    await h.view.handleMessage({ type: 'collapse', key: h.node('A').key });
    assert.equal(h.node('B'), undefined);
    const changing = h.view.handleMessage({ type: 'depth', value: 2 });
    await Promise.all([changing, h.view.handleMessage({ type: 'lock' })]);
    assert.equal(h.view.state.locked, true);
    assert.ok(h.node('B'));
    assert.ok(h.node('C'));
  } finally { h.view.dispose(); }
});

test('the toolbar keeps the visible child as pin target even when the next graph finishes before symbol lookup', async () => {
  const h = await harness(), navigate = h.workspace.navigate;
  let start!: () => void, release!: () => void, lookup!: () => void;
  const started = new Promise<void>(resolve => { start = resolve; });
  const graphReply = new Promise<void>(resolve => { release = resolve; });
  const symbolReply = new Promise<void>(resolve => { lookup = resolve; });
  try {
    await h.view.handleMessage({ type: 'selectNode', key: h.node('B').key });
    assert.equal(h.view.state.context.label, 'B');
    h.workspace.navigate = async (index, query) => {
      if (query.kind === 'graph' && query.root.name === 'D') { start(); await graphReply; }
      if (query.kind === 'symbol') await symbolReply;
      return navigate(index, query);
    };
    const loading = h.view.track(selectedFunction('D'));
    await started;
    h.preference('callGraphDirection', 'callees-left');
    const pin = h.view.handleMessage({ type: 'lock' });
    release(); await loading;
    h.workspace.changed.fire(); // Cache-save status without a new index revision.
    await new Promise(resolve => setTimeout(resolve, 125));
    lookup(); await pin;
    assert.equal(h.view.state.locked, true);
    assert.equal(h.view.state.graph.root.name, 'B');
    assert.equal(h.view.state.context.label, 'B');
  } finally { release(); lookup(); h.view.dispose(); }
});

test('a MAP change rejecting a child pin keeps the latest editor selection eligible for retry', async () => {
  const h = await harness(), navigate = h.workspace.navigate;
  let release!: () => void, start!: () => void;
  const graphReply = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { start = resolve; });
  try {
    await h.view.handleMessage({ type: 'selectNode', key: h.node('B').key });
    h.workspace.navigate = async (index, query) => {
      if (query.kind === 'graph' && query.root.name === 'D') { start(); await graphReply; }
      return navigate(index, query);
    };
    const loading = h.view.track(selectedFunction('D'));
    await started;
    const pin = h.view.handleMessage({ type: 'lock' });
    h.view.linkMaps = { status: { active: undefined } };
    h.workspace.changed.fire();
    release(); await Promise.all([pin, loading]);
    assert.equal(h.view.state.locked, false);
    await new Promise(resolve => setTimeout(resolve, 125));
    assert.equal(h.view.state.graph.root.name, 'D');
    assert.equal(h.view.state.context.label, 'D');
  } finally { release(); h.view.dispose(); }
});

test('a pin cannot use a source awaiting reparse before the index version advances', async () => {
  const h = await harness();
  try {
    h.workspace.isTyping = () => true;
    await h.view.track(selectedFunction('D'));
    await h.view.handleMessage({ type: 'lock' });
    assert.equal(h.view.state.locked, false);
    assert.match(h.notices.at(-1)!, /refresh/);
    h.workspace.isTyping = () => false;
    const pin = h.view.handleMessage({ type: 'pinNode', key: h.node('B').key });
    h.workspace.isTyping = () => true;
    await pin;
    assert.equal(h.view.state.locked, false);
  } finally { h.view.dispose(); }
});

test('a failed child graph does not lock a different root or lose the selected child', async () => {
  const h = await harness(), navigate = h.workspace.navigate;
  try {
    await h.view.handleMessage({ type: 'selectNode', key: h.node('B').key });
    h.workspace.navigate = async (index, query) => {
      if (query.kind === 'graph' && query.root.name === 'B') throw new Error('graph unavailable');
      return navigate(index, query);
    };
    await h.view.handleMessage({ type: 'lock' });
    assert.equal(h.view.state.locked, false);
    assert.equal(h.view.state.graph.root.name, 'A');
    assert.equal(h.view.state.context.label, 'B');
    h.workspace.navigate = navigate;
    await h.view.handleMessage({ type: 'lock' });
    assert.equal(h.view.state.locked, true);
    assert.equal(h.view.state.graph.root.name, 'B');
  } finally { h.view.dispose(); }
});

test('the toolbar cannot pin an obsolete root after a source replacement', async () => {
  const h = await harness();
  try {
    h.index.update(analyzer.analyze(uri, 'void replacement(void) {}'));
    await h.view.handleMessage({ type: 'lock' });
    assert.equal(h.view.state.locked, false);
  } finally { h.view.dispose(); }
});

test('an older graph reply cannot overwrite the graph after changing directions', async () => {
  const h = await harness();
  let unblock!: () => void;
  const held = new Promise<void>(resolve => { unblock = resolve; });
  const navigate = h.workspace.navigate;
  h.workspace.navigate = async (index, query) => {
    if (query.kind === 'graph' && query.mode === 'callers') await held;
    return navigate(index, query);
  };
  const older = h.view.handleMessage({ type: 'mode', value: 'callers' });
  try {
    await h.view.handleMessage({ type: 'mode', value: 'both' });
    assert.ok(h.node('Entry', 'callers'));
    assert.ok(h.node('B', 'callees'));
    const current = h.view.state.graph;
    unblock(); await older;
    assert.equal(h.view.state.graph, current);
  } finally { unblock(); await older; h.view.dispose(); }
});

test('saving during a direction change restores the tree visible when saved', async () => {
  const h = await harness(), key = h.node('B').key;
  let release!: () => void, changing: Promise<void> | undefined;
  const held = new Promise<void>(resolve => { release = resolve; });
  try {
    await h.view.handleMessage({ type: 'expand', key });
    assert.ok(h.node('C'));
    const displayed = graph(h.view), navigate = h.workspace.navigate;
    h.workspace.navigate = async (index, query) => {
      if (query.kind === 'graph' && query.mode === 'callers') await held;
      return navigate(index, query);
    };
    changing = h.view.handleMessage({ type: 'mode', value: 'callers' });
    assert.equal(graph(h.view), displayed);
    await h.view.handleMessage({ type: 'saveSlot', slot: 0, key, symbolId: h.node('B').symbolId });
    release(); await changing;
    assert.ok(h.node('Entry'));
    await h.view.handleMessage({ type: 'recallSlot', slot: 0 });
    assert.equal(h.view.state.mode, 'callees');
    assert.equal(graph(h.view), displayed);
    assert.equal(h.view.state.context.label, 'B');
  } finally { release(); await changing; h.view.dispose(); }
});

test('Back undoes two rapid expansions individually when engine replies are delayed', async () => {
  const h = await harness(), b = h.node('B').key, side = h.node('Side').key;
  const navigate = h.workspace.navigate;
  let started!: () => void, releaseFirst!: () => void, releaseSecond!: () => void;
  const firstStarted = new Promise<void>(resolve => { started = resolve; });
  const firstReply = new Promise<void>(resolve => { releaseFirst = resolve; });
  const secondReply = new Promise<void>(resolve => { releaseSecond = resolve; });
  h.workspace.navigate = async (index, query) => {
    if (query.kind === 'graph' && query.expanded[b]) {
      if (!query.expanded[side]) { started(); await firstReply; }
      else await secondReply;
    }
    return navigate(index, query);
  };
  const first = h.view.handleMessage({ type: 'expand', key: b });
  let second: Promise<void> | undefined;
  try {
    await firstStarted;
    second = h.view.handleMessage({ type: 'expand', key: side });
    releaseFirst(); await first;
    releaseSecond(); await second;
    assert.ok(h.node('C'));
    assert.ok(h.node('SideLeaf'));
    await h.view.handleMessage({ type: 'back' });
    assert.ok(h.node('C'));
    assert.equal(h.node('SideLeaf'), undefined);
    assert.equal(h.view.state.canGoBack, true);
    await h.view.handleMessage({ type: 'back' });
    assert.equal(h.node('C'), undefined);
    assert.equal(h.view.state.canGoBack, false);
  } finally { releaseFirst(); releaseSecond(); await Promise.allSettled([first, second]); h.view.dispose(); }
});

test('refreshing the same expansion in flight preserves its Back entry', async () => {
  const h = await harness(), key = h.node('B').key, navigate = h.workspace.navigate;
  let started!: () => void, releaseFirst!: () => void, releaseRefresh!: () => void, queries = 0;
  const firstStarted = new Promise<void>(resolve => { started = resolve; });
  const firstReply = new Promise<void>(resolve => { releaseFirst = resolve; });
  const refreshReply = new Promise<void>(resolve => { releaseRefresh = resolve; });
  h.workspace.navigate = async (index, query) => {
    if (query.kind === 'graph' && query.expanded[key]) {
      if (++queries === 1) { started(); await firstReply; }
      else await refreshReply;
    }
    return navigate(index, query);
  };
  const expansion = h.view.handleMessage({ type: 'expand', key });
  let refresh: Promise<void> | undefined;
  try {
    await firstStarted;
    refresh = h.view.refresh();
    releaseFirst(); await expansion;
    releaseRefresh(); await refresh;
    assert.ok(h.node('C'));
    assert.equal(h.view.state.canGoBack, true);
    await h.view.handleMessage({ type: 'back' });
    assert.equal(h.node('C'), undefined);
  } finally { releaseFirst(); releaseRefresh(); await Promise.allSettled([expansion, refresh]); h.view.dispose(); }
});

test('Back undoes the latest tree action without returning to a previously selected function', async () => {
  const h = await harness();
  try {
    await h.view.handleMessage({ type: 'selectNode', key: h.node('B').key });
    const afterB = graph(h.view);
    await h.view.handleMessage({ type: 'selectNode', key: h.node('C').key });
    const selection = h.view.selection, context = JSON.stringify(h.view.state.context), selectedKey = h.view.selectedNodeKey;
    await h.view.handleMessage({ type: 'back' });
    assert.equal(graph(h.view), afterB); assert.equal(h.node('D'), undefined);
    assert.equal(h.view.selection, selection);
    assert.equal(JSON.stringify(h.view.state.context), context);
    assert.equal(h.view.selectedNodeKey, selectedKey);
    await h.view.handleMessage({ type: 'back' });
    assert.equal(h.node('C'), undefined); assert.equal(h.view.selection, selection);
    assert.equal(JSON.stringify(h.view.state.context), context, 'a hidden node still keeps its current Context');
    assert.equal(h.opened.length, 0);
    await h.update('\n' + source);
    assert.equal(h.view.state.context.label, 'A', 'source changes discard hidden previews');
    assert.equal(h.view.state.context.location.line, 1);
  } finally { h.view.dispose(); }
});

test('unchanged graph history cannot retain a callback preview after the call is removed', async () => {
  const h = await harness();
  try {
    const text = 'void Handler(void){} void Run(void (*cb)(void)){cb();}';
    h.index.update(analyzer.derive([analyzer.analyze(uri, text)])[0]);
    const editor = { document: { uri: { path: '/navigation.c', toString: () => uri },
      getWordRangeAtPosition: () => ({ start: 0 }), offsetAt: () => text.indexOf('cb();') }, selection: { isEmpty: true, active: 0 } };
    await h.view.track(editor, true);
    assert.ok(h.view.state.callback); assert.ok(h.view.state.context);
    await h.update(text.replace('cb();', 'Handler();'));
    assert.equal(h.view.state.callback, undefined);
    assert.equal(h.view.state.context, undefined);
  } finally { h.view.dispose(); }
});

test('Back reverses collapse before earlier expansions and ignores repeated no-op collapse', async () => {
  const h = await harness();
  try {
    await h.view.handleMessage({ type: 'selectNode', key: h.node('Side').key });
    const initial = graph(h.view);
    await h.view.handleMessage({ type: 'selectNode', key: h.node('B').key }); const afterB = graph(h.view);
    await h.view.handleMessage({ type: 'selectNode', key: h.node('C').key }); const afterC = graph(h.view);
    await h.view.handleMessage({ type: 'collapse', key: h.node('B').key });
    await h.view.handleMessage({ type: 'collapse', key: h.node('B').key });
    assert.equal(h.node('C'), undefined); assert.equal(h.view.state.canGoBack, true);
    await h.view.handleMessage({ type: 'back' }); assert.equal(graph(h.view), afterC);
    await h.view.handleMessage({ type: 'back' }); assert.equal(graph(h.view), afterB);
    await h.view.handleMessage({ type: 'back' }); assert.equal(graph(h.view), initial);
    assert.ok(h.node('SideLeaf')); assert.equal(h.opened.length, 0);
  } finally { h.view.dispose(); }
});

test('each slot recall preserves Following Selection or the existing pin', async () => {
  const h = await harness();
  try {
    for (let slot = 0; slot < 5; slot++) await h.view.handleMessage({ type: 'saveSlot', slot, key: 'root' });
    for (const locked of [false, true]) for (let slot = 0; slot < 5; slot++) {
      await h.root('B'); h.view.state.locked = locked;
      await h.view.handleMessage({ type: 'recallSlot', slot });
      assert.equal(h.view.state.graph.root.name, 'A');
      assert.equal(h.view.state.locked, locked, `slot ${slot + 1} must preserve follow state`);
    }
  } finally { h.view.dispose(); }
});

test('following-enabled recall uses the saved file index across source and build files', async () => {
  const h = await harness(), otherUri = 'file:///built.c';
  try {
    await h.view.handleMessage({ type: 'selectNode', key: h.node('B').key });
    await h.view.handleMessage({ type: 'saveSlot', slot: 0, key: 'root' });
    const built = new RelationIndex(); built.update(analyzer.analyze(otherUri, 'void Built(void){}'));
    h.workspace.indexFor = (file = otherUri) => file === uri ? h.index : built;
    h.view.lastEditor = { document: { uri: { toString: () => otherUri } } };
    await h.view.setRoot(built.symbols().find(s => s.name === 'Built'));
    await h.view.handleMessage({ type: 'recallSlot', slot: 0 });
    assert.equal(h.view.state.graph?.root.name, 'A'); assert.ok(h.node('C'));
    assert.equal(h.view.state.locked, false);
    assert.equal(h.view.lastEditor.document.uri.toString(), uri);
    await h.view.refresh(); assert.equal(h.view.state.graph?.root.name, 'A');
  } finally { h.view.dispose(); }
});

test('saving a descendant restores the entire root tree, both directions and collapsed branches after reload', async () => {
  const h = await harness();
  try {
    await h.view.handleMessage({ type: 'mode', value: 'both' });
    for (const name of ['B', 'C', 'Side']) await h.view.handleMessage({ type: 'selectNode', key: h.node(name, 'callees').key });
    await h.view.handleMessage({ type: 'selectNode', key: h.node('Entry', 'callers').key });
    await h.view.handleMessage({ type: 'collapse', key: h.node('C', 'callees').key });
    const original = graph(h.view), selected = h.node('B', 'callees');
    await h.view.handleMessage({ type: 'saveSlot', slot: 0, key: selected.key });
    assert.equal(h.view.state.slots[0].name, 'B');
    await h.root('D'); await h.view.handleMessage({ type: 'recallSlot', slot: 0 });
    assert.equal(graph(h.view), original); assert.equal(h.view.selectedNodeKey, selected.key);
    assert.equal(h.view.state.selectedNodeKey, selected.key, 'the webview receives the exact selected occurrence');
    assert.equal(h.view.state.context.label, 'B'); assert.equal(h.view.state.locked, false);
    assert.equal(h.opened.at(-1).options.selection.column, selected.location.column);
    const loaded = await harness(h.saved);
    try {
      await loaded.view.handleMessage({ type: 'recallSlot', slot: 0 });
      assert.equal(graph(loaded.view), original); assert.equal(loaded.view.selectedNodeKey, selected.key);
      assert.ok(loaded.node('SideLeaf')); assert.ok(loaded.node('Top', 'callers')); assert.equal(loaded.node('D'), undefined);
    } finally { loaded.view.dispose(); }
    await h.update(source.replace('void A(', 'void Z(')); await h.root('D'); const current = graph(h.view);
    await h.view.handleMessage({ type: 'recallSlot', slot: 0 });
    assert.equal(graph(h.view), current, 'a missing saved root must not become the selected descendant');
    assert.match(h.notices.at(-1)!, /A/);
  } finally { h.view.dispose(); }
});

test('full-tree recall selects the exact caller occurrence when the target also occurs as a callee', async () => {
  const h = await harness();
  try {
    await h.update('void A(void){B();} void B(void){A();}'); await h.root();
    await h.view.handleMessage({ type: 'mode', value: 'both' });
    const selected = h.node('B', 'callers').key, original = graph(h.view);
    await h.view.handleMessage({ type: 'saveSlot', slot: 0, key: selected });
    await h.root('B'); await h.view.handleMessage({ type: 'recallSlot', slot: 0 });
    assert.equal(graph(h.view), original); assert.equal(h.view.selectedNodeKey, selected);
    assert.equal(h.view.state.context.label, 'B');
  } finally { h.view.dispose(); }
});

test('legacy root-target records still restore without a selected-branch index', async () => {
  const h = await harness();
  try {
    await h.root('B'); await h.view.handleMessage({ type: 'selectNode', key: h.node('C').key });
    const original = graph(h.view);
    await h.view.handleMessage({ type: 'saveSlot', slot: 0, key: 'root' });
    const records = JSON.parse(JSON.stringify(h.saved.get('relationSlots-v1'))); delete records[0].targetBranch;
    const loaded = await harness(new Map([['relationSlots-v1', records]]));
    try {
      await loaded.view.handleMessage({ type: 'recallSlot', slot: 0 });
      assert.equal(graph(loaded.view), original); assert.equal(loaded.view.state.context.label, 'B');
    } finally { loaded.view.dispose(); }
  } finally { h.view.dispose(); }
});

test('unavailable selected branches restore the remaining full tree and report partial restoration', async () => {
  const h = await harness();
  try {
    await h.view.handleMessage({ type: 'selectNode', key: h.node('Side').key });
    await h.view.handleMessage({ type: 'saveSlot', slot: 0, key: h.node('B').key });
    for (const removeTarget of [false, true]) {
      let text = source.replace('B();Side();', 'Side();');
      if (removeTarget) text = text.replace('void B(void){C();}', '');
      await h.update(text); await h.root('D');
      await h.view.handleMessage({ type: 'recallSlot', slot: 0 });
      assert.equal(h.view.state.graph.root.name, 'A'); assert.ok(h.node('SideLeaf'));
      assert.equal(h.view.state.context.label, removeTarget ? 'A' : 'B');
      assert.match(h.notices.at(-1)!, /some saved branches/);
    }
  } finally { h.view.dispose(); }
});

test('a full tree uses its root index while its saved target opens in another source/build file', async () => {
  const h = await harness(), otherUri = 'file:///built.c';
  try {
    await h.update(source.replace('void B(void){C();}', ''));
    const text = 'void B(void){C();}';
    h.index.update(analyzer.analyze(otherUri, text)); await h.view.refresh();
    await h.view.handleMessage({ type: 'selectNode', key: h.node('B').key });
    await h.view.handleMessage({ type: 'selectNode', key: h.node('Side').key });
    const original = graph(h.view);
    await h.view.handleMessage({ type: 'saveSlot', slot: 0, key: h.node('B').key });
    const built = new RelationIndex(); built.update(analyzer.analyze(otherUri, text));
    h.workspace.indexFor = (file = uri) => file === otherUri ? built : h.index;
    await h.root('D'); await h.view.handleMessage({ type: 'recallSlot', slot: 0 });
    assert.equal(graph(h.view), original); assert.equal(h.view.state.context.label, 'B');
    assert.equal(h.view.lastEditor.document.uri.toString(), otherUri); assert.equal(h.view.state.locked, false);
    await h.view.refresh(); assert.equal(graph(h.view), original);
    const editor = (file: string, offset: number) => ({ document: { uri: { path: '/file.c', toString: () => file },
      getWordRangeAtPosition: () => ({ start: 0 }), offsetAt: () => offset }, selection: { isEmpty: true, active: 0 } });
    await h.view.track(editor(otherUri, text.indexOf('B(')), true); assert.equal(h.view.state.graph.root.name, 'B');
    await h.view.track(editor(uri, h.index.symbols().find(s => s.name === 'A')!.location.start), true);
    assert.equal(h.view.state.graph.root.name, 'A', 'editor tracking resolves through the editor index');
  } finally { h.view.dispose(); }
});

test('a failed slot source open keeps the current tree, options and undo history', async () => {
  const h = await harness();
  try {
    await h.view.handleMessage({ type: 'saveSlot', slot: 0, key: 'root' });
    await h.root('B'); await h.view.handleMessage({ type: 'mode', value: 'both' });
    await h.view.handleMessage({ type: 'selectNode', key: h.node('C', 'callees').key });
    const original = graph(h.view), context = JSON.stringify(h.view.state.context);
    h.opening(async () => { throw new Error('source unavailable'); });
    await assert.rejects(h.view.handleMessage({ type: 'recallSlot', slot: 0 }), /source unavailable/);
    assert.equal(h.view.state.mode, 'both'); assert.equal(h.view.state.canGoBack, true);
    assert.equal(h.view.state.locked, false); assert.equal(JSON.stringify(h.view.state.context), context);
    await h.view.refresh(); assert.equal(graph(h.view), original);
    h.opening(); await h.view.handleMessage({ type: 'recallSlot', slot: 0 });
    assert.equal(h.view.state.graph.root.name, 'A', 'a failed recall does not block the next one');
  } finally { h.view.dispose(); }
});

test('an earlier open timer cannot resume following during a later slot source open', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = await harness(); let release: (() => void) | undefined, recalling: Promise<void> | undefined;
  try {
    await h.view.handleMessage({ type: 'saveSlot', slot: 0, key: 'root' });
    await h.root('B'); await h.view.handleMessage({ type: 'saveSlot', slot: 1, key: 'root' });
    await h.view.handleMessage({ type: 'recallSlot', slot: 0 });
    t.mock.timers.tick(100);
    h.opening(() => new Promise<void>(resolve => { release = resolve; }));
    recalling = h.view.handleMessage({ type: 'recallSlot', slot: 1 });
    await new Promise(setImmediate);
    t.mock.timers.tick(50);
    const editor = { document: { uri: { path: '/navigation.c', toString: () => uri },
      getWordRangeAtPosition: () => ({ start: 0 }), offsetAt: () => source.indexOf('D(void)') }, selection: { isEmpty: true, active: 0 } };
    assert.equal(await h.view.track(editor), false, 'source-open events must not replace the saved tree');
    release!(); await recalling;
    assert.equal(h.view.state.graph.root.name, 'B'); assert.equal(h.view.state.locked, false);
    t.mock.timers.tick(150);
    assert.equal(await h.view.track(editor), true, 'following resumes after the latest open');
    assert.equal(h.view.state.graph.root.name, 'D');
  } finally { release?.(); await recalling; h.view.dispose(); }
});

test('an expansion racing with a source refresh cannot retain an obsolete Back snapshot', async () => {
  const h = await harness();
  try {
    await h.view.handleMessage({ type: 'selectNode', key: h.node('B').key });
    const key = h.node('C').key;
    h.index.update(analyzer.analyze(uri, '\n' + source));
    await h.view.handleMessage({ type: 'selectNode', key });
    assert.equal(h.view.state.canGoBack, false);
    const current = graph(h.view);
    await h.view.handleMessage({ type: 'back' }); assert.equal(graph(h.view), current);
  } finally { h.view.dispose(); }
});

test('unavailable-slot notification does not block recalling the next slot', async () => {
  const h = await harness(); let release: (() => void) | undefined;
  try {
    await h.view.handleMessage({ type: 'saveSlot', slot: 0, key: 'root' }); await h.root('B');
    await h.view.handleMessage({ type: 'saveSlot', slot: 1, key: 'root' });
    await h.update(source.replace('void A(', 'void Z(')); await h.root('D');
    h.notifying(() => new Promise<void>(resolve => { release = resolve; }));
    void h.view.handleMessage({ type: 'recallSlot', slot: 0 });
    let completed = false;
    void h.view.handleMessage({ type: 'recallSlot', slot: 1 }).then(() => { completed = true; });
    await new Promise(setImmediate);
    assert.equal(completed, true); assert.equal(h.view.state.graph.root.name, 'B');
  } finally { release?.(); h.view.dispose(); }
});

test('stale context-menu identity and changed source cannot save a different symbol', async () => {
  const h = await harness();
  try {
    const symbolId = h.view.state.graph.root.symbolId;
    await h.root('B'); await h.view.handleMessage({ type: 'saveSlot', slot: 0, key: 'root', symbolId });
    assert.equal(h.view.state.slots[0].name, undefined);
    await h.root(); h.index.update(analyzer.analyze(uri, source.replace('void A(', 'void Z(')));
    await h.view.handleMessage({ type: 'saveSlot', slot: 0, key: 'root' });
    assert.equal(h.view.state.slots[0].name, undefined);
  } finally { h.view.dispose(); }
});

test('queued save keeps the exact right-clicked symbol when an earlier recall changes the root', async () => {
  const h = await harness();
  try {
    await h.view.handleMessage({ type: 'saveSlot', slot: 0, key: 'root' }); await h.root('B');
    let release!: () => void; h.writing(() => new Promise<void>(resolve => { release = resolve; }));
    const locking = h.view.handleMessage({ type: 'lockSlot', slot: 0, locked: true });
    await new Promise(resolve => setTimeout(resolve, 0));
    const recalling = h.view.handleMessage({ type: 'recallSlot', slot: 0 });
    const saving = h.view.handleMessage({ type: 'saveSlot', slot: 1, key: 'root' });
    h.writing(); release(); await Promise.all([locking, recalling, saving]);
    assert.equal(h.view.state.slots[1].name, 'B');
  } finally { h.view.dispose(); }
});
test('header slots distinguish including sources and refuse a missing saved context', async () => {
  const h = await harness(), header = 'file:///shared.h';
  try {
    h.workspace.buildProfile = { units: [{ id: 'u1', sourceUri: 'file:///one.c' }, { id: 'u2', sourceUri: 'file:///two.c' }] };
    for (const unit of ['u1', 'u2']) {
      const file = analyzer.analyze(header, 'static void shared(void){}');
      file.context = { profileId: 'p', unitId: unit, key: unit, prepared: {} as any };
      file.symbols.forEach(symbol => { symbol.id += ':' + unit; symbol.location.context = unit; symbol.extent.context = unit; });
      h.index.update(file);
    }
    const first = h.index.symbols().find(s => s.name === 'shared' && s.location.context === 'u1')!;
    const second = h.index.symbols().find(s => s.name === 'shared' && s.location.context === 'u2')!;
    h.view.state.locked = true; await h.view.setRoot(first);
    await h.view.handleMessage({ type: 'saveSlot', slot: 0, key: 'root' });
    await h.view.setRoot(second); await h.view.handleMessage({ type: 'recallSlot', slot: 0 });
    assert.equal(h.view.state.graph.root.location.context, 'u1');
    h.index.remove('u1'); await h.view.setRoot(second);
    await h.view.handleMessage({ type: 'recallSlot', slot: 0 });
    assert.equal(h.view.state.graph.root.location.context, 'u2'); assert.match(h.notices.at(-1)!, /unavailable/);
  } finally { h.view.dispose(); }
});
test('missing saved branches restore the root with a partial message', async () => {
  const h = await harness();
  try {
    await h.view.handleMessage({ type: 'selectNode', key: h.node('B').key });
    await h.view.handleMessage({ type: 'saveSlot', slot: 0, key: 'root' });
    await h.update(source.replace('B();Side();', 'Side();'));
    await h.view.handleMessage({ type: 'recallSlot', slot: 0 });
    assert.equal(h.view.state.graph.root.name, 'A'); assert.ok(h.node('Side'));
    assert.match(h.notices.at(-1)!, /some saved branches/);
  } finally { h.view.dispose(); }
});
test('Back is bounded, handles both directions, and ignores leaves and cancelled Levels', async () => {
  const h = await harness();
  try {
    await h.view.handleMessage({ type: 'expandSpecial', key: h.node('B').key }); assert.equal(h.view.state.canGoBack, false);
    await h.view.handleMessage({ type: 'mode', value: 'both' });
    const initial = graph(h.view);
    await h.view.handleMessage({ type: 'selectNode', key: h.node('Entry', 'callers').key });
    assert.ok(h.node('Top', 'callers'));
    await h.view.handleMessage({ type: 'back' }); assert.equal(graph(h.view), initial);
    await h.view.handleMessage({ type: 'selectNode', key: h.node('B', 'callees').key });
    await h.view.handleMessage({ type: 'selectNode', key: h.node('C', 'callees').key });
    await h.view.handleMessage({ type: 'selectNode', key: h.node('D', 'callees').key });
    await h.view.handleMessage({ type: 'back' }); await h.view.handleMessage({ type: 'back' });
    assert.equal(graph(h.view), initial); assert.equal(h.view.state.canGoBack, false);
    await h.update(Array.from({ length: 105 }, (_, n) => `void F${n}(void){${n < 104 ? `F${n+1}();` : ''}}`).join('\n'));
    await h.root('F0'); h.view.state.mode = 'callees'; await h.view.refresh();
    for (let n = 1; n < 104; n++) await h.view.handleMessage({ type: 'selectNode', key: h.node(`F${n}`).key });
    for (let n = 0; n < 100; n++) await h.view.handleMessage({ type: 'back' });
    assert.equal(h.view.state.canGoBack, false); assert.ok(h.node('F4')); assert.equal(h.node('F5'), undefined);
  } finally { h.view.dispose(); }
});

test('right-click target, five slots, locks, recall and reload preserve saved trees', async () => {
  const h = await harness();
  try {
    assert.equal(h.view.state.slots.length, 5);
    await h.view.handleMessage({ type: 'selectNode', key: h.node('B').key });
    await h.view.handleMessage({ type: 'selectNode', key: h.node('C').key });
    const original = graph(h.view), rootKey = h.view.state.graph.root.key;
    await h.view.handleMessage({ type: 'saveSlot', slot: 0, key: rootKey });
    assert.equal(graph(h.view), original);
    await h.view.handleMessage({ type: 'saveSlot', slot: 1, key: h.node('B').key });
    assert.equal(h.view.state.slots[1].name, 'B');
    await h.view.handleMessage({ type: 'lockSlot', slot: 1, locked: true });
    await h.view.handleMessage({ type: 'saveSlot', slot: 1, key: rootKey });
    await h.view.handleMessage({ type: 'clearSlot', slot: 1 });
    assert.equal(h.view.state.slots[1].name, 'B');
    await h.root('D'); await h.view.handleMessage({ type: 'recallSlot', slot: 0 });
    assert.equal(graph(h.view), original); assert.equal(h.view.state.locked, false);
    assert.equal(h.opened.at(-1).uri, uri); assert.equal(h.view.state.context.location.start, h.index.symbols().find(s => s.name === 'A')!.location.start);
    await h.view.handleMessage({ type: 'recallSlot', slot: 1 });
    assert.equal(graph(h.view), original); assert.equal(h.view.state.context.label, 'B'); assert.ok(h.node('D'));
    const loaded = await harness(h.saved);
    try { assert.equal(loaded.view.state.slots[1].locked, true); await loaded.view.handleMessage({ type: 'recallSlot', slot: 1 }); assert.ok(loaded.node('D')); }
    finally { loaded.view.dispose(); }
    await h.view.handleMessage({ type: 'lockSlot', slot: 1, locked: false });
    await h.view.handleMessage({ type: 'clearSlot', slot: 1 }); assert.equal(h.view.state.slots[1].name, undefined);
  } finally { h.view.dispose(); }
});
test('variable filters and both directions survive recall without writing settings', async () => {
  const h = await harness();
  try {
    await h.root('value'); h.view.state.accessFilter = 'write'; await h.view.refresh();
    await h.view.handleMessage({ type: 'saveSlot', slot: 4, key: 'root' });
    await h.root(); await h.view.handleMessage({ type: 'mode', value: 'both' });
    await h.view.handleMessage({ type: 'selectNode', key: h.node('B', 'callees').key });
    await h.view.handleMessage({ type: 'selectNode', key: h.node('Entry', 'callers').key });
    const original = graph(h.view);
    await h.view.handleMessage({ type: 'saveSlot', slot: 2, key: 'root' });
    await h.view.handleMessage({ type: 'recallSlot', slot: 4 });
    assert.equal(h.view.state.accessFilter, 'write'); assert.equal(h.view.state.graph.root.name, 'value');
    await h.view.handleMessage({ type: 'recallSlot', slot: 2 }); assert.equal(graph(h.view), original);
  } finally { h.view.dispose(); }
});
test('moved symbols and branches resolve to current source, missing targets keep current view', async () => {
  const h = await harness();
  try {
    await h.view.handleMessage({ type: 'selectNode', key: h.node('B').key });
    await h.view.handleMessage({ type: 'saveSlot', slot: 0, key: 'root' });
    await h.update('\n\n' + source); await h.root('D');
    await h.view.handleMessage({ type: 'recallSlot', slot: 0 });
    assert.equal(h.view.state.graph.root.name, 'A'); assert.ok(h.node('C'));
    assert.equal(h.view.state.context.location.line, 2);
    await h.update('void D(void){}'); await h.root('D'); const original = graph(h.view);
    await h.view.handleMessage({ type: 'recallSlot', slot: 0 });
    assert.equal(graph(h.view), original); assert.match(h.notices.at(-1)!, /unavailable/i);
  } finally { h.view.dispose(); }
});
test('slot writes are ordered, failures keep saved state and later writes recover', async () => {
  const h = await harness();
  try {
    let release!: () => void; h.writing(() => new Promise<void>(resolve => { release = resolve; }));
    const first = h.view.handleMessage({ type: 'saveSlot', slot: 0, key: 'root' });
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(h.view.state.slots[0].name, undefined);
    const locked = h.view.handleMessage({ type: 'lockSlot', slot: 0, locked: true });
    h.writing(); release(); await Promise.all([first, locked]);
    assert.equal(h.view.state.slots[0].locked, true);
    h.writing(async () => { throw new Error('disk denied'); });
    await assert.rejects(h.view.handleMessage({ type: 'lockSlot', slot: 0, locked: false }), /disk denied/);
    assert.equal(h.view.state.slots[0].locked, true);
    h.writing(); await h.view.handleMessage({ type: 'lockSlot', slot: 0, locked: false });
    assert.equal(h.view.state.slots[0].locked, false);
    for (const slot of [-1, 5, '0', 1.5]) await h.view.handleMessage({ type: 'clearSlot', slot });
    assert.equal(h.view.state.slots[0].name, 'A');
  } finally { h.view.dispose(); }
});

test('Back reverses expansions one at a time and preserves unrelated branches', async () => {
  const h = await harness();
  try {
    await h.view.handleMessage({ type: 'selectNode', key: h.node('Side').key });
    const original = graph(h.view);
    await h.view.handleMessage({ type: 'selectNode', key: h.node('B').key }); const afterB = graph(h.view);
    await h.view.handleMessage({ type: 'selectNode', key: h.node('C').key });
    assert.ok(h.node('D')); assert.equal(h.view.state.canGoBack, true);
    await h.view.handleMessage({ type: 'back' }); assert.equal(graph(h.view), afterB);
    await h.view.handleMessage({ type: 'back' }); assert.equal(graph(h.view), original);
    assert.ok(h.node('SideLeaf')); assert.equal(h.opened.length, 0);
    await h.view.handleMessage({ type: 'back' }); assert.equal(h.view.state.canGoBack, false);
  } finally { h.view.dispose(); }
});
test('no-op clicks, previews and diagnostics do not consume history; root/options/source changes reset it', async () => {
  const h = await harness();
  try {
    await h.view.handleMessage({ type: 'selectNode', key: h.node('B').key }); const expanded = graph(h.view);
    await h.view.handleMessage({ type: 'selectNode', key: h.node('B').key });
    await h.view.handleMessage({ type: 'preview', id: h.node('B').symbolId }); await h.view.refresh();
    await h.view.handleMessage({ type: 'back' }); assert.notEqual(graph(h.view), expanded); assert.equal(h.view.state.canGoBack, false);
    for (const change of [() => h.root('D'), () => h.view.handleMessage({ type: 'depth', value: 2 }),
      () => h.update('\n' + source), () => h.preference('callGraphDirection', 'callees-left')]) {
      await h.root(); h.view.state.depth = 1; h.view.expanded = {}; await h.view.refresh();
      await h.view.handleMessage({ type: 'selectNode', key: h.node('B').key }); assert.equal(h.view.state.canGoBack, true);
      await change(); assert.equal(h.view.state.canGoBack, false);
    }
  } finally { h.view.dispose(); }
});

test('a delayed saved graph cannot replace a newer editor selection', { timeout: 3000 }, async () => {
  const h = await harness();
  await h.view.handleMessage({ type: 'saveSlot', slot: 0, key: h.node('B').key });
  await h.root('Top');
  const navigate = h.workspace.navigate;
  let enter!: () => void, release!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const delayed = new Promise<void>(resolve => { release = resolve; });
  h.workspace.navigate = async (index, query) => {
    if (query.kind === 'graph' && query.root.name === 'A') { enter(); await delayed; }
    return navigate(index, query);
  };
  const recalling = h.view.handleMessage({ type: 'recallSlot', slot: 0 });
  try {
    await entered;
    const offset = source.indexOf('D(void)');
    const editor = { document: { uri: { path: '/navigation.c', toString: () => uri },
      getWordRangeAtPosition: () => ({ start: offset }), offsetAt: () => offset },
      selection: { isEmpty: true, active: offset } };
    assert.equal(await h.view.track(editor, true), true);
    assert.equal(h.view.state.graph.root.name, 'D');
    release(); await recalling;
    assert.equal(h.view.state.graph.root.name, 'D', 'an older slot recall replaced the new cursor root');
    assert.equal(h.opened.length, 0, 'an older slot recall reopened a source file');
  } finally { release(); await recalling; h.view.dispose(); }
});

test('opening the saved source does not cancel its own slot recall', async () => {
  const h = await harness();
  try {
    await h.view.handleMessage({ type: 'saveSlot', slot: 0, key: h.node('B').key });
    await h.root('Top');
    const offset = source.indexOf('B(void)');
    const editor = { document: { uri: { path: '/navigation.c', toString: () => uri },
      getWordRangeAtPosition: () => ({ start: offset }), offsetAt: () => offset },
      selection: { isEmpty: true, active: offset } };
    h.opening(async () => { await h.view.track(editor); });
    await h.view.handleMessage({ type: 'recallSlot', slot: 0 });
    assert.equal(h.view.state.graph.root.name, 'A');
    assert.equal(h.view.state.context.label, 'B');
  } finally { h.view.dispose(); }
});

test('moving the editor cursor supersedes a recall before debounced tracking runs', { timeout: 3000 }, async () => {
  const h = await harness();
  await h.view.handleMessage({ type: 'saveSlot', slot: 0, key: h.node('B').key });
  await h.root('Top');
  class Selection {
    constructor(readonly offset: number) {}
    isEqual(other: Selection) { return this.offset === other.offset; }
  }
  const editor = { selection: new Selection(source.indexOf('Top(void)')) };
  h.activateEditor(editor);
  const navigate = h.workspace.navigate;
  let enter!: () => void, release!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const delayed = new Promise<void>(resolve => { release = resolve; });
  h.workspace.navigate = async (index, query) => {
    if (query.kind === 'graph' && query.root.name === 'A') { enter(); await delayed; }
    return navigate(index, query);
  };
  const recalling = h.view.handleMessage({ type: 'recallSlot', slot: 0 });
  try {
    await entered;
    editor.selection = new Selection(source.indexOf('D(void)'));
    release(); await recalling;
    assert.equal(h.view.state.graph.root.name, 'Top', 'the recall ran before the latest editor event was tracked');
    assert.equal(h.opened.length, 0);
  } finally { release(); await recalling; h.view.dispose(); }
});

test('a delayed saved graph cannot undo a newer direction change', { timeout: 3000 }, async () => {
  const h = await harness();
  await h.view.handleMessage({ type: 'saveSlot', slot: 0, key: h.node('B').key });
  await h.root('Top');
  const navigate = h.workspace.navigate;
  let enter!: () => void, release!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const delayed = new Promise<void>(resolve => { release = resolve; });
  h.workspace.navigate = async (index, query) => {
    if (query.kind === 'graph' && query.root.name === 'A') { enter(); await delayed; }
    return navigate(index, query);
  };
  const recalling = h.view.handleMessage({ type: 'recallSlot', slot: 0 });
  try {
    await entered;
    await h.view.handleMessage({ type: 'mode', value: 'both' });
    assert.equal(h.view.state.mode, 'both');
    assert.equal(h.view.state.graph.root.name, 'Top');
    release(); await recalling;
    assert.equal(h.view.state.mode, 'both', 'the delayed slot recall overwrote the newer direction');
    assert.equal(h.view.state.graph.root.name, 'Top');
    assert.equal(h.opened.length, 0);
  } finally { release(); await recalling; h.view.dispose(); }
});

for (const prior of [false, true])
test('queued slot recall respects the latest cursor action, prior automatic retry = ' + prior, { timeout: 3000 }, async () => {
  const h = await harness();
  await h.view.handleMessage({ type: 'saveSlot', slot: 0, key: h.node('B').key });
  await h.root('Top');
  let enter!: () => void, release!: () => void, recall: Promise<void> | undefined;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const delayed = new Promise<void>(resolve => { release = resolve; });
  h.writing(async () => { enter(); await delayed; });
  const writing = h.view.handleMessage({ type: 'saveSlot', slot: 1, key: 'root' });
  try {
    await entered;
    if (prior) {
      h.workspace.isTyping = () => true;
      await h.view.track(selectedFunction('D'));
      h.workspace.isTyping = () => false;
    }
    recall = h.view.handleMessage({ type: 'recallSlot', slot: 0 });
    if (prior) {
      h.workspace.changed.fire();
      await new Promise(resolve => setTimeout(resolve, 125));
    } else assert.equal(await h.view.track(selectedFunction('D'), true), true);
    release(); await Promise.all([writing, recall]);
    assert.equal(h.view.state.graph.root.name, prior ? 'A' : 'D');
    assert.equal(h.view.state.slots[1].name, 'Top', 'the original slot write still succeeds');
    assert.equal(h.opened.length, prior ? 1 : 0);
  } finally { release(); await Promise.allSettled([writing, recall]); h.view.dispose(); }
});

async function mapGraph() {
  const h = await harness(), paths = ['mock','real'].map(name => 'file:///p/' + name + '.c');
  for (const [i, file] of paths.entries()) h.index.update(analyzer.analyze(file,
    'void before(void){A();} void after(void){' + (i ? 'actual' : 'stub') + '();}'));
  h.index.update(analyzer.analyze(uri, 'void A(void){after();}'));
  const maps = h.view.linkMaps = { status: { active: 'real.map' as string | undefined }, graphLinks: async () => {
    const chosen = paths[maps.status.active === 'real.map' ? 1 : 0];
    return { root:'file://', sources:[uri,chosen], symbols:[['A',uri],['before',chosen],['after',chosen]] };
  } };
  h.view.state.mode = 'both';
  await h.root();
  return { ...h, paths, maps };
}

test('Code Guide uses the active MAP for calls and rejects locations after a MAP switch', async () => {
  const h = await mapGraph();
  try {
    const rootId = h.view.state.graph.root.symbolId;
    const query = async (question: string, requestId: number) => {
      await h.view.handleMessage({ type: 'salguQuery', rootId, question, requestId });
      return h.messages.find(m => m.type === 'salguResult' && m.requestId === requestId);
    };
    const callers = await query('callers', 1);
    assert.deepEqual(Array.from(callers.items, (item: any) => [item.name, item.path]), [['before', h.paths[1]]]);
    const callees = await query('callees', 2);
    assert.deepEqual(Array.from(callees.items, (item: any) => [item.name, item.candidate]), [['after', false]]);

    h.maps.status = { active: 'mock.map' };
    await h.view.handleMessage({ type: 'salguOpen', rootId, requestId: 2, index: 0 });
    assert.deepEqual(h.opened, []);
    assert.equal((await query('callers', 3)).unavailable, true);
    await h.view.refresh();
    const switched = await query('callers', 4);
    assert.deepEqual(Array.from(switched.items, (item: any) => item.path), [h.paths[0]]);
  } finally { h.view.dispose(); }
});

test('Code Guide lists each invocation once when several definitions share a name', async () => {
  const h = await mapGraph();
  try {
    h.maps.status = { active: undefined };
    const source = 'void A(void){after();after();}';
    await h.update(source);
    const rootId = h.view.state.graph.root.symbolId;
    const requestId = 1;
    await h.view.handleMessage({ type: 'salguQuery', rootId, question: 'callees', requestId });
    const reply = h.messages.find(m => m.type === 'salguResult' && m.requestId === requestId);
    assert.deepEqual(Array.from(reply.items, (item: any) => [item.name, item.line, item.candidate]),
      [['after', 1, true], ['after', 1, true]]);
    for (const index of [0, 1]) await h.view.handleMessage({ type: 'salguOpen', rootId, requestId, index });
    assert.deepEqual(h.opened.map(open => open.options.selection.column), [source.indexOf('after'), source.lastIndexOf('after')]);
  } finally { h.view.dispose(); }
});

test('MAP slot recall restores a saved implementation inside a non-first grouped branch', async () => {
  const h = await mapGraph();
  try {
    const key = h.node('after').key;
    await h.view.handleMessage({ type:'expand', key });
    assert.ok(h.node('actual'));
    await h.view.handleMessage({ type:'saveSlot', slot:0, key });
    h.maps.status = { active:undefined };
    await h.view.refresh();
    await h.view.handleMessage({ type:'recallSlot', slot:0 });
    assert.equal(h.node('after').definitionCandidates[1].location.uri, h.paths[1]);
    assert.ok(h.node('actual'));
    assert.equal(h.view.state.selectedNodeKey, h.node('after').key);
    assert.equal(h.view.state.context.location.uri, h.paths[1]);
    assert.deepEqual(h.notices, []);
  } finally { h.view.dispose(); }
});

for (const [mode, name] of [['callers','before'],['callees','after']]) test('grouped ' + mode + ' pin and save the explicitly opened candidate', async () => {
  const h = await mapGraph();
  try {
    h.maps.status = { active:undefined };
    await h.view.handleMessage({ type:'mode', value:mode });
    const { key, symbolId, definitionCandidates } = h.node(name);
    await h.view.handleMessage({ type:'selectNode', key });
    await h.view.handleMessage({ type:'lock' });
    assert.equal(h.view.state.locked, false, 'an unresolved group must not silently pin its first member');
    await h.view.handleMessage({ type:'saveSlot', slot:0, key, symbolId });
    assert.equal(h.view.state.slots[0].name, undefined);
    await h.view.handleMessage({ type:'open', key, id:definitionCandidates[1].id });
    await h.view.handleMessage({ type:'saveSlot', slot:0, key, symbolId });
    await h.view.handleMessage({ type:'lock' });
    assert.equal(h.view.state.graph.root.location.uri, h.paths[1]);
    await h.view.handleMessage({ type:'recallSlot', slot:0 });
    assert.equal(h.view.state.graph.root.name, 'A');
    assert.equal(h.opened.at(-1).uri, h.paths[1]);
    assert.equal(h.view.state.selectedNodeKey, key);
  } finally { h.view.dispose(); }
});

test('republishing the toolbar during loading preserves the explicitly opened grouped candidate', async () => {
  const h = await mapGraph();
  try {
    h.maps.status = { active: undefined };
    await h.view.refresh();
    const { key, definitionCandidates } = h.node('after');
    await h.view.handleMessage({ type: 'open', key, id: definitionCandidates[1].id });
    const loading = h.root('before');
    h.preference('callGraphDirection', 'callees-left');
    const pin = h.view.handleMessage({ type: 'lock' });
    await Promise.all([loading, pin]);
    assert.equal(h.view.state.locked, true);
    assert.equal(h.view.state.graph.root.location.uri, h.paths[1]);
    assert.equal(h.view.state.graph.root.name, 'after');
  } finally { h.view.dispose(); }
});

test('a delayed candidate open cannot replace a newer selection in the same group', async () => {
  const h = await mapGraph();
  try {
    h.maps.status = { active:undefined };
    await h.view.refresh();
    const { key, definitionCandidates } = h.node('after');
    let release!: () => void;
    h.opening(() => new Promise<void>(resolve => { release = resolve; }));
    const first = h.view.handleMessage({ type:'open', key, id:definitionCandidates[0].id });
    h.opening();
    await h.view.handleMessage({ type:'open', key, id:definitionCandidates[1].id });
    release(); await first;
    assert.equal(h.view.lastEditor.document.uri.toString(), h.paths[1]);
    assert.equal(h.view.state.context.location.uri, h.paths[1]);
    assert.equal(h.view.state.selectedNodeKey, key);
  } finally { h.view.dispose(); }
});

test('MAP changes reject stale pins and slot captures before the graph refresh', async () => {
  const h = await mapGraph();
  try {
    const { key, symbolId } = h.node('after');
    const pin = h.view.handleMessage({ type:'pinNode', key });
    h.maps.status = { active:'mock.map' };
    h.workspace.changed.fire();
    await pin;
    assert.equal(h.view.state.locked, false, 'in-flight pin');
    await h.view.handleMessage({ type:'saveSlot', slot:0, key, symbolId });
    await h.view.handleMessage({ type:'pinNode', key });
    assert.equal(h.view.state.slots[0].name, undefined);
    assert.equal(h.view.state.locked, false);
  } finally { h.view.dispose(); }
});

test('failed navigation after a MAP change drops stale graph data and allows a retry', async () => {
  const h = await mapGraph(), navigate = h.workspace.navigate;
  try {
    const old = h.node('after').symbolId;
    h.maps.status = { active:'mock.map' };
    h.workspace.navigate = async () => undefined as any;
    await h.view.refresh();
    assert.equal(h.view.state.graph, undefined);
    assert.equal(h.view.state.context, undefined);
    assert.equal(h.view.locations.has(old), false);
    h.workspace.navigate = navigate;
    await h.view.refresh();
    assert.equal(h.node('after').location.uri, h.paths[0]);
  } finally { h.view.dispose(); }
});

test('graph MAP changes update both directions without a cursor move, retaining non-first candidate navigation', async () => {
  const h = await mapGraph(), { maps, paths } = h;
  try {
    for (const name of ['before','after']) {
      assert.equal(h.node(name).location.uri,paths[1]);
      assert.equal(h.node(name).definitionCandidates,undefined);
    }
    maps.status = { active: undefined };
    h.workspace.changed.fire();
    await h.view.refresh();
    for (const name of ['before','after']) {
      const node = h.node(name);
      assert.equal(node.definitionCandidates.length,2);
      await h.view.handleMessage({ type:'open', id:node.definitionCandidates[1].id });
      assert.equal(h.opened.at(-1).uri,paths[1]);
    }
    await h.view.handleMessage({ type:'selectNode', key:h.node('before').key });
    assert.equal(h.view.state.context.location.uri,paths[0]);
    maps.status = { active:'real.map' };
    await h.view.refresh();
    assert.equal(h.node('after').location.uri,paths[1]);
    assert.equal(h.view.state.context.location.uri,uri);
    await h.view.handleMessage({ type:'selectNode', key:h.node('before').key });
    maps.status = { active:'mock.map' };
    await h.view.refresh();
    assert.equal(h.node('before').location.uri,paths[0]);
    assert.equal(h.view.state.context.location.uri,uri);
  } finally { h.view.dispose(); }
});
test('changing MAP evidence rechecks an open definition chooser and removes a stale match', async () => {
  const h = await harness();
  const caller = 'file:///p/task.c', text = 'void run(void){report();}', offset = text.indexOf('report');
  const editor = { document: { uri: { path: '/p/task.c', toString: () => caller },
    getWordRangeAtPosition: () => ({ start: offset }), offsetAt: () => offset }, selection: { isEmpty: true, active: offset } };
  try {
    h.index.update(analyzer.analyze(caller, text));
    for (const dir of ['a53','m7','mock','unit']) h.index.update(analyzer.analyze('file:///p/'+dir+'/service.c', 'void report(void){}'));
    const matches = h.index.resolveAt(caller,offset);
    assert.equal(matches.length,4);
    const maps = h.view.linkMaps = {status:{files:[],mode:'auto'}, match: async()=>maps.status.active
      ? {symbol:matches[1],message:'app.map · 4 definitions → 1 linked'} : undefined} as any;
    await h.view.track(editor,true);
    assert.equal(h.view.state.candidates.length,4);
    maps.status={...maps.status,active:'file:///p/app.map'};
    h.workspace.changed.fire();
    await new Promise(resolve=>setTimeout(resolve,130));
    assert.equal(h.view.state.graph?.root.location.uri,matches[1].location.uri);
    assert.match(h.view.state.buildMatch,/4 definitions/);
    const verify = maps.match;
    maps.match = async () => ({ message:'Stale MAP' });
    h.index.update(analyzer.analyze(matches[1].location.uri, 'void report(void){ /* edit */ }'));
    h.workspace.changed.fire();
    await new Promise(resolve=>setTimeout(resolve,130));
    assert.equal(h.view.state.candidates.length,4,'recheck an existing MAP match after edits');
    maps.match = verify;
    await h.view.track(editor,true);
    maps.status={files:[],mode:'auto'};
    h.workspace.changed.fire();
    await new Promise(resolve=>setTimeout(resolve,130));
    assert.equal(h.view.state.candidates.length,4);
    assert.equal(h.view.state.buildMatch,undefined);
  } finally { h.view.dispose(); }
});

test('call site preview invalidates on source edits even when the graph is identical', async () => {
  const h = await harness();
  try {
    const text = 'void B(int x){}\nvoid A(void){\n  B(1);\n}';
    await h.update(text); await h.root();
    const tree = graph(h.view), revision = h.view.state.sourceRevision;
    await h.view.refresh();
    assert.equal(h.view.state.sourceRevision, revision, 'ordinary state updates leave the preview alone');
    await h.update(text.replace('B(1)', 'B(2)'));
    assert.equal(graph(h.view), tree);
    assert.notEqual(h.view.state.sourceRevision, revision);
  } finally { h.view.dispose(); }
});

test('call site preview returns the hovered occurrence without changing Context or navigation', async () => {
  const h = await harness();
  try {
    const lines = ['void B(void) {}', 'void A(void) {', '  B();', '', '  // send', '  B();',
      '  // done', '', '  B();', '}'];
    await h.update(lines.join('\r\n'));
    await h.root();
    const node = h.node('B'), rootId = h.view.state.graph.root.symbolId;
    const state = JSON.stringify(h.view.state), selection = h.view.selection;
    h.messages.length = 0;
    for (const [i, firstLine] of [0, 2, 3].entries()) {
      const site = node.sites[i];
      await h.view.handleMessage({ type: 'requestCallSite', requestId: i, rootId, key: node.key, id: site.id });
      assert.equal(h.messages.length, i + 1);
      assert.deepEqual({ ...h.messages[i].preview }, { firstLine, line: site.location.line, column: 2,
        text: lines.slice(firstLine, firstLine + 7).join('\n') });
      assert.equal(h.messages[i].type, 'callSitePreview');
      assert.equal(h.messages[i].requestId, i);
    }
    assert.equal(JSON.stringify(h.view.state), state);
    assert.equal(h.view.selection, selection);
    assert.equal(h.opened.length, 0);
  } finally { h.view.dispose(); }
});

test('call site preview uses the selected build context and bounds long source lines around the call', async () => {
  const h = await harness(), build = new RelationIndex('paged');
  try {
    for (const key of ['first', 'second']) {
      const text = 'static void B(void){}\nstatic void A(void){' + ' '.repeat(6000) + 'B(); /* ' + key + ' */' + ' '.repeat(6000) + '}';
      build.update(contextualizeFacts(analyzer.analyze(uri, text), { profileId: 'p', unitId: key, key, prepared: { resolvedIncludes: [] } as any }));
    }
    h.workspace.indexFor = () => build;
    const root = build.fileAt(uri, 'second')!.symbols.find(s => s.name === 'A')!;
    await h.view.setRoot(root);
    const node = h.node('B');
    await h.view.handleMessage({ type: 'requestCallSite', requestId: 9, rootId: root.id, key: node.key, id: node.sites[0].id });
    const preview = h.messages.at(-1).preview;
    assert.equal(preview.firstLine, 0);
    assert.equal(preview.line, 1);
    assert.ok(preview.text.length < 1024);
    assert.match(preview.text.split('\n')[1].slice(preview.column), /^B\(\); \/\* second \*\//);
  } finally { h.view.dispose(); build.dispose(); }
});

test('function popup starts at the root or child definition and shifts back at EOF', async () => {
  const h = await harness();
  try {
    const lines = ['void B(void);', '', '// entry', 'void A(void) {', '  B();', '  B();', '  B();', '  B();', '  B();', '}', '', 'void B(void) {}'];
    await h.update(lines.join('\r\n')); await h.root();
    const rootId = h.node('A').symbolId, state = JSON.stringify(h.view.state);
    for (const [node, firstLine] of [[h.node('A'), 3], [h.node('B'), 5]] as const) {
      await h.view.handleMessage({ type: 'requestCallSite', requestId: 1, rootId, key: node.key, id: node.symbolId });
      assert.deepEqual({ ...h.messages.at(-1).preview }, { firstLine, line: node.location.line, column: 5,
        text: lines.slice(firstLine, firstLine + 7).join('\n') });
    }
    assert.equal(JSON.stringify(h.view.state), state);
    assert.equal(h.opened.length, 0);
  } finally { h.view.dispose(); }
});

test('function popup shows the exact declaration, reference, callback argument or registration', async () => {
  const h = await harness();
  try {
    const lines = ['typedef void (*CB)(void);', 'void bind(CB callback);', '', 'void A(void);', 'void A(void) {}', '',
      'void setup(void){', '  bind(A);', '}', '', 'CB hook;', 'void store(void) {', '  hook = A;', '}'];
    analyzer.derive([analyzer.analyze(uri, lines.join('\n'))]).forEach(file => h.index.update(file));
    h.view.state.includeFunctionArguments = true;
    for (const mode of ['references', 'callers']) {
      h.view.state.mode = mode; await h.root();
      const root = h.view.state.graph.root;
      assert.equal(root.children.length, mode === 'references' ? 3 : 2);
      for (const node of root.children) {
        const site = node.sites[0], { line, column } = site.location;
        const firstLine = Math.min(line - 3, lines.length - 7);
        await h.view.handleMessage({ type: 'requestCallSite', requestId: 2, rootId: root.symbolId, key: node.key, id: site.id });
        assert.deepEqual({ ...h.messages.at(-1).preview }, { firstLine, line, column, text: lines.slice(firstLine, firstLine + 7).join('\n') });
      }
    }
  } finally { h.view.dispose(); }
});

test('function popup resolves a grouped definition from the requested file only', async () => {
  const h = await harness();
  try {
    for (const file of ['a', 'b']) h.index.update(analyzer.analyze('file:///' + file + '.c', 'static void apply(void){ D(); /* ' + file + ' */ }'));
    h.view.state.mode = 'callers'; await h.root('D');
    const group = h.node('apply'), candidate = group.definitionCandidates[1];
    await h.view.handleMessage({ type: 'requestCallSite', requestId: 3, rootId: h.node('D').symbolId, key: group.key, id: candidate.id });
    assert.equal(h.messages.at(-1).preview?.text, 'static void apply(void){ D(); /* b */ }');
  } finally { h.view.dispose(); }
});

test('call site preview rejects unrelated sites, variable uses and stale snapshots', async () => {
  const h = await harness();
  try {
    const node = h.node('B');
    const request = { type: 'requestCallSite', requestId: 42, rootId: h.view.state.graph.root.symbolId, key: node.key, id: node.sites[0].id };
    const unavailable = async (patch = {}) => {
      h.messages.length = 0;
      await h.view.handleMessage({ ...request, ...patch });
      assert.equal(h.messages[0]?.type, 'callSitePreview');
      assert.equal(h.messages[0].requestId, 42);
      assert.equal(h.messages[0].preview, undefined);
    };
    await unavailable({ rootId: node.symbolId });
    await unavailable({ key: h.node('Side').key });
    await unavailable({ id: h.node('Side').symbolId });
    h.index.update(analyzer.analyze(uri, '\n' + source));
    await unavailable();
    await unavailable({ id: node.symbolId });
    h.view.state.mode = 'references';
    await h.root('value');
    await unavailable({ rootId: h.node('value').symbolId, key: 'root', id: h.node('value').symbolId });
    const reference = h.view.state.graph.root.children[0];
    await unavailable({ rootId: h.view.state.graph.root.symbolId, key: reference.key, id: reference.sites[0].id });
  } finally { h.view.dispose(); }
});

test('call site preview keeps the full call at the clipping boundary', async () => {
  const h = await harness();
  try {
    await h.update('void EMS_WRITE(void){} void A(void){\n' + ' '.repeat(511) + 'EMS_WRITE();\n}');
    await h.root();
    const node = h.node('EMS_WRITE');
    await h.view.handleMessage({ type: 'requestCallSite', requestId: 1, rootId: h.view.state.graph.root.symbolId,
      key: node.key, id: node.sites[0].id });
    const preview = h.messages.at(-1).preview;
    assert.match(preview.text.split('\n')[1].slice(preview.column), /^EMS_WRITE\(\);/);
  } finally { h.view.dispose(); }
});

test('editor status identifies a verified MAP source even when the script has no commands', async () => {
  const h = await harness();
  try {
    const workspace: any = h.workspace;
    h.view.lastEditor = { document: { uri: { toString: () => uri } } };
    workspace.buildProfile = { units: [] };
    workspace.buildMembership = () => 'included';
    workspace.isLinkedSource = (name: string) => name === uri;
    await h.view.refresh();
    assert.match(h.view.state.status, /Linked via MAP/);
    assert.doesNotMatch(h.view.state.status, /membership unknown/);
    workspace.isLinkedSource = () => false;
    workspace.isBuildDependency = (name: string) => name === uri;
    await h.view.refresh();
    assert.match(h.view.state.status, /Build input via MAP \+ \.d/);
    assert.doesNotMatch(h.view.state.status, /Linked via MAP/);
    workspace.isBuildDependency = () => false;
    workspace.buildMembership = () => 'unknown';
    await h.view.refresh();
    assert.match(h.view.state.status, /build membership unknown/);
    assert.doesNotMatch(h.view.state.status, /Linked via MAP/);
  } finally { h.view.dispose(); }
});

test('tracking a blank line while locked retires the previous editor MAP status without a graph query', async () => {
  const h = await harness();
  try {
    const w: any = h.workspace;
    w.buildProfile = {units:[]};
    w.isLinkedSource = (key: string) => key === uri;
    w.buildMembership = (key: string) => key === uri ? 'included' : 'unknown';
    const blank = (path: string) => ({document:{uri:{path,toString:()=>path},getWordRangeAtPosition:()=>undefined},selection:{isEmpty:true}});
    let queries = 0;
    w.navigate = () => { queries++; };
    await h.view.track(blank(uri));
    assert.match(h.view.state.status,/Linked via MAP/);
    h.view.state.locked = true;
    await h.view.track(blank('file:///next.c'));
    assert.match(h.view.state.status,/membership unknown/);
    assert.doesNotMatch(h.view.state.status,/Linked via MAP/);
    assert.equal(queries,0);
  } finally { h.view.dispose(); }
});

test('answer evidence previews a cited line under its owning function without opening an editor', async () => {
  const h = await harness();
  try {
    const owner = h.index.symbols().find(s => s.name==='B' && s.definition)!;
    const at = source.indexOf('C();');
    const location = { ...owner.location, start:at, column:at, end:at+3, endColumn:at+3 };
    const link = {key:40, symbol:owner.id, location, role:'Call', file:'navigation.c'};
    h.view.setEvidence([link]);
    await h.view.focusEvidence(40,false);
    assert.equal(h.view.state.graph.root.name,'B');
    assert.equal(h.view.state.context.location.start,at);
    assert.equal(h.opened.length,0);
    await h.view.focusEvidence(40,true);
    assert.equal(h.opened.length,1);
    assert.equal(h.opened[0].options.selection.column,at);
    h.view.setEvidence([]);
    await h.view.focusEvidence(40,true);
    assert.equal(h.opened.length,1);
  } finally { h.view.dispose(); }
});

test('a pin protects graph and Context and a later selection wins over a pending answer', async () => {
  const h = await harness();
  try {
    const symbol = h.index.symbols().find(s=>s.name==='B' && s.definition)!;
    const link = {key:14, symbol:symbol.id, location:symbol.location, role:'Call',file:'navigation.c'};
    h.view.setEvidence([link]);
    h.view.state.locked=true;
    const context=h.view.state.context;
    await h.view.focusEvidence(14,true);
    assert.equal(h.view.state.graph.root.name,'A');
    assert.equal(h.view.state.context,context);
    assert.equal(h.opened.length,1);
    h.view.state.locked=false;
    const follow=h.view.evidenceFollower();
    await h.root('C');
    await follow(14);
    assert.equal(h.view.state.graph.root.name,'C');
    const pending=h.view.focusEvidence(14,false);
    h.view.setEvidence([]);
    await pending;
    assert.equal(h.view.state.graph.root.name,'C');
  } finally { h.view.dispose(); }
});

test('pinning the displayed preview follows its own index until the detailed graph replaces it', async () => {
  const h = await harness();
  try {
    const detailed = new RelationIndex();
    h.workspace.indexFor = () => detailed;
    Object.assign(h.workspace, { navigationPreview: h.index });
    await h.view.handleMessage({ type: 'pinNode', key: h.node('B').key });
    assert.equal(h.view.state.graph.root.name, 'B');
    assert.equal(h.view.state.locked, true);
    Object.assign(h.workspace, { navigationPreview: undefined });
    assert.equal(h.view.displayedGraph(), undefined);
  } finally { h.view.dispose(); }
});
