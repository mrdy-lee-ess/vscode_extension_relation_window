import * as vscode from 'vscode';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { RelationView } from '../src/view';
import { createCliCallbackProvider } from '../src/cli-callback-provider';
import type { RelationTransfer } from '../src/analysis-worker';

export async function run() {
  const ext = vscode.extensions.getExtension('dylee.dynsight');
  assert.ok(ext, 'extension registered');
  const root = vscode.workspace.workspaceFolders![0].uri;
  const excludedUri = vscode.Uri.joinPath(root, 'Tools', 'Polyspace', 'generated.c');
  const excludedPatterns = ['**/Tools/Polyspace/**', '**/{generated,vendor}/**'];
  await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(root, 'Tools', 'Polyspace'));
  await vscode.workspace.fs.writeFile(excludedUri, Buffer.from('void excluded(void){check_fault(1);}'));
  await vscode.workspace.getConfiguration('dynsight').update('exclude', excludedPatterns, vscode.ConfigurationTarget.Workspace);
  const originalFetch = globalThis.fetch;
  let automaticReleaseChecks = 0;
  globalThis.fetch = async (input, init) => {
    if (String(input).includes('/repos/mrdy-lee-ess/dyTools/releases')) {
      automaticReleaseChecks++;
      return new Response('', { status: 404 });
    }
    return originalFetch(input, init);
  };
  await ext.activate();
  const api = await vscode.commands.executeCommand<any>('dynsight.test.getInternals');
  const waitFor = async (condition: () => boolean, message: string, timeoutMs = 5000) => {
    const deadline = Date.now() + timeoutMs;
    while (!condition() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25));
    assert.ok(condition(), `${message} (window focused=${vscode.window.state.focused}, panel visible=${api.view.webview?.visible})`);
  };
  // A native selection event can supersede the explicit track request before the engine responds.
  const waitForRoot = (name: string) => waitFor(() => api.view.state.graph?.root.name === name, `the selection displays ${name}`);
  const waitForCallback = (uri: vscode.Uri) => waitFor(() =>
    !!api.view.state.callback && api.view.state.context?.location.uri === uri.toString(), 'the selected callback and its source are displayed');
  // Native dialogs can take OS focus on a headless runner. The test drives focus explicitly.
  let focused = true;
  const focusListener = vscode.window.onDidChangeWindowState(() => api.view.setWindowFocused(focused));
  api.view.setWindowFocused(focused);
  await vscode.commands.executeCommand('workbench.action.terminal.focus');
  await waitFor(() => !api.workspace.foreground, 'Terminal does not activate Dynsight analysis');
  assert.equal(api.workspace.worker, undefined, 'cold startup leaves the analysis process unstarted');
  await vscode.commands.executeCommand('dynsight.explorer.focus');
  await waitFor(() => api.workspace.foreground, 'the visible Dynsight panel starts analysis');
  const previousClipboard=await vscode.env.clipboard.readText();
  try{for(const name of ['product_network_act_write_nv_data','task_함수']){await api.view.handleMessage({type:'copyFunctionName',requestId:'native-copy',name});assert.equal(await vscode.env.clipboard.readText(),name);}}
  finally{await vscode.env.clipboard.writeText(previousClipboard);}
  assert.ok(api.workspace, 'workspace analysis service exported');
  assert.equal(ext.packageJSON.publisher, 'dylee');
  assert.equal(ext.packageJSON.name, 'dynsight');
  assert.ok(Object.keys(ext.packageJSON.contributes.configuration.properties).every(key => key.startsWith('dynsight.')));
  assert.equal(vscode.workspace.getConfiguration('dynsight').inspect('calleeSort')!.workspaceValue, 'source', 'legacy workspace preference migrated');
  assert.equal(vscode.workspace.getConfiguration('cRelation').inspect('calleeSort')?.workspaceValue, undefined, 'legacy workspace key removed after migration');
  assert.deepEqual(vscode.workspace.getConfiguration('dynsight', root).get('include'), ['**/*.{c,h}'], 'legacy include scope migrated');
  await vscode.workspace.getConfiguration('dynsight').update('calleeSort', 'name', vscode.ConfigurationTarget.Workspace);
  assert.ok((await vscode.commands.getCommands()).includes('cRelation.open'), 'legacy keybinding command remains available');
  let indexTimeout: ReturnType<typeof setTimeout>;
  try {
    await Promise.race([api.workspace.ready.then(() => api.workspace.whenIdle()), new Promise((_, reject) => { indexTimeout = setTimeout(() => reject(new Error('Initial indexing did not finish within 15 seconds')), 15000); })]);
  } finally { clearTimeout(indexTimeout!); }
  await api.workspace.whenIdle();
  globalThis.fetch = originalFetch;
  const updateRelations = async () => {
    await api.workspace.whenIdle();
    if (api.workspace.diagnostics.index.deferredUpdate) await api.workspace.resumeAnalysis();
    await api.workspace.whenIdle(); await api.view.refresh();
  };
  assert.equal(automaticReleaseChecks, 0, 'test-mode activation never checks GitHub automatically');
  assert.ok((await vscode.commands.getCommands()).includes('dynsight.checkForUpdates'));
  assert.ok((await vscode.commands.getCommands()).includes('dynsight.openSettings'), 'scope settings command registered');
  for (const command of ['selectIncludeFolders', 'selectExcludeFolders', 'addIncludeFolders', 'addExcludeFolders']) {
    assert.ok((await vscode.commands.getCommands()).includes(`dynsight.${command}`), `scope folder command registered: ${command}`);
  }
  const includeBeforePicker = vscode.workspace.getConfiguration('dynsight', root).get('include');
  const scopePicker = vscode.commands.executeCommand('dynsight.addIncludeFolders', root, [root]);
  await new Promise(resolve => setTimeout(resolve, 300));
  await vscode.commands.executeCommand('workbench.action.closeQuickOpen');
  await scopePicker;
  assert.deepEqual(vscode.workspace.getConfiguration('dynsight', root).get('include'), includeBeforePicker, 'cancelling native scope review preserves settings');
  for (const command of ['dynsight.selectBuildConfiguration', 'dynsight.editBuildScriptArguments', 'dynsight.refreshBuildConfiguration']) assert.ok((await vscode.commands.getCommands()).includes(command), command);
  assert.ok((await vscode.commands.getCommands()).includes('dynsight.help'), 'offline help command registered');
  for (const command of ['dynsight.helpKorean', 'dynsight.helpEnglish'])
    assert.ok((await vscode.commands.getCommands()).includes(command), `${command} opens a specific guide language`);
  assert.ok((await vscode.commands.getCommands()).includes('dynsight.selectCopilotModel'), 'Copilot model picker command registered');
  assert.equal(ext.packageJSON.contributes.configuration.properties['dynsight.copilotModel'].included,false,'raw model setting is hidden');
  for (const key of ['include', 'exclude']) {
    const properties = ext.packageJSON.contributes.configuration.properties;
    assert.ok(properties[`dynsight.${key}`] && properties[`dynsight.${key}`].included !== false);
    const legacy = properties[`dynsight.smartAnalysis.${key}`];
    assert.ok(!legacy || legacy.included === false, `only the shared ${key} setting is visible`);
  }
  assert.equal(vscode.workspace.getConfiguration('dynsight', root).get('smartAnalysis.macro'), true, 'Macro defaults to on');
  assert.equal(vscode.workspace.getConfiguration('dynsight').get('smartAnalysis.ai'), false, 'AI requests are opt-in');
  assert.equal(ext.packageJSON.contributes.configuration.properties['dynsight.smartAnalysis.provider'].included,false,'separate provider setting is hidden');
  assert.match(ext.packageJSON.contributes.configuration.properties['dynsight.smartAnalysis.ai'].markdownDescription,/command:dynsight.configureAi/,'the single AI row opens the whole picker flow');
  for(const key of ['dynsight.smartAnalysis.claudePath','dynsight.smartAnalysis.codexPath','dynsight.smartAnalysis.claudeModel','dynsight.smartAnalysis.codexModel'])
    assert.equal(ext.packageJSON.contributes.configuration.properties[key],undefined,'installed-extension integration needs no path or model ID settings');
  for (const command of ['configureAi','selectAiProvider','selectAiModel','analyzeCallbacksWithAI','reanalyzeCallbacksWithAI','stopAiAnalysis'])
    assert.ok((await vscode.commands.getCommands()).includes(`dynsight.${command}`), `AI command registered: ${command}`);
  const cliFixture=await mkdtemp(path.join(tmpdir(),'dynsight-native-cli-'));
  try {
    const executable=path.join(cliFixture,'fixture.cjs');
    await writeFile(executable,`if(process.argv.includes('--version')){console.log('fixture 1');process.exit(0);}process.stdin.resume();process.stdin.on('end',()=>console.log(JSON.stringify({type:'result',is_error:false,result:'{"status":"not-found","candidates":[]}'})));`);
    const provider=await createCliCallbackProvider({provider:'claude',executable,model:''});
    assert.equal(JSON.parse(await provider.complete('synthetic callback context',new AbortController().signal)).status,'not-found','CLI transport works inside the actual Electron extension host');
  } finally {await rm(cliFixture,{recursive:true,force:true});}
  assert.equal(api.workspace.index.files.size, 93, `all files indexed beyond the document cache limit (${api.workspace.status}; ${JSON.stringify([...api.workspace.failures].slice(0,2))})`);
  assert.equal(api.workspace.diagnostics.index.cache.saved, 93, 'native workspace writes the saved index');
  assert.equal(api.workspace.diagnostics.index.rebuilds[0].reason, 'startup');
  let openedByReindex = 0;
  const opening = vscode.workspace.onDidOpenTextDocument(() => openedByReindex++);
  try { await api.view.handleMessage({ type: 'refresh' }); } finally { opening.dispose(); }
  assert.equal(api.workspace.diagnostics.index.rebuilds.at(-1).reason, 'toolbar');
  assert.equal(api.workspace.diagnostics.index.rebuilds.at(-1).outcome, 'completed');
  assert.deepEqual(api.workspace.diagnostics.index.rebuilds.at(-1).files, {
    searchResults: 93, selected: 93, discoveryComplete: true, indexed: 93, failed: 0, missing: 0
  }, 'native discovery and successful analysis counts agree');
  assert.equal(openedByReindex, 0, 'background indexing must not open VS Code documents');
  assert.equal(api.workspace.index.files.has(excludedUri.toString()), false, 'initial indexing excludes configured folders');
  // Real editor navigation must not restart analysis when documents are unchanged.
  await api.workspace.whenIdle();
  const navigationRevision = api.workspace.revision;
  let navigationCloses = 0;
  const closedDuringNavigation = vscode.workspace.onDidCloseTextDocument(doc => {
    if (/\/index-\d+\.h$/.test(doc.uri.path)) navigationCloses++;
  });
  try {
    for (let i = 0; i < 90; i++) {
      const unchanged = await vscode.workspace.openTextDocument(vscode.Uri.joinPath(root, `index-${i}.h`));
      await vscode.window.showTextDocument(unchanged, { preview: false });
      await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
    }
    await new Promise(resolve => setTimeout(resolve, 250));
    api.view.setWindowFocused(true);
    await api.workspace.whenIdle();
  } finally { closedDuringNavigation.dispose(); }
  assert.ok(navigationCloses > 0, 'exercise actual VS Code document-close events');
  assert.equal(api.workspace.revision, navigationRevision, 'unchanged editor navigation reuses the index');
  const document = await vscode.workspace.openTextDocument(vscode.Uri.joinPath(root, 'control.c'));
  const editor = await vscode.window.showTextDocument(document);
  await vscode.commands.executeCommand('dynsight.open');
  const offset = document.getText().indexOf('check_fault(1)');
  editor.selection = new vscode.Selection(document.positionAt(offset), document.positionAt(offset));
  if (api.workspace.index.navigationView) {
    const index = api.workspace.index, graph = index.graph;
    index.graph = () => { throw new Error('The host must not build a Relation graph when the engine view is available'); };
    try {
      await api.view.track(editor, true);
      await waitFor(() => api.view.state.graph?.root.name === 'check_fault', 'the engine supplies the selected graph');
    } finally { index.graph = graph; }
  } else await api.view.track(editor, true);
  const selected = { ...api.view.state };
  assert.ok(api.workspace.diagnostics.worker.sample.heapUsed > 0, 'real Worker measurements reach the host');
  const graphBeforeDiagnostics = api.view.state.graph;
  await api.view.handleMessage({ type: 'diagnostics' });
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(api.view.state.graph, graphBeforeDiagnostics, 'diagnostic refresh must not rebuild the graph');
  assert.ok(api.workspace.diagnostics.host.heapUsed > 0);
  assert.ok(api.workspace.diagnostics.environment.includes(process.platform));
  assert.equal(selected.calleeSort, 'name');
  assert.equal(selected.contextLayout, 'combined');
  assert.equal(selected.callGraphDirection, 'callers-left');
  assert.ok(selected.graph, JSON.stringify({ status: api.workspace.status, failures: [...api.workspace.failures], files: [...api.workspace.index.files.keys()], selected }));
  assert.equal(selected.graph.root.name, 'check_fault', 'selected symbol is graph root');
  const groups = selected.graph.root.children;
  assert.ok(groups.some((g: any) => g.name === 'fault_handlers' && g.kind === 'variable'));
  const control = groups.find((g: any) => g.name === 'control_task');
  assert.equal(control.sites.length, 2);
  const before = editor.selection.active;
  await api.view.handleMessage({ type: 'preview', id: control.sites[1].id });
  assert.equal(api.view.state.context.location.start, control.sites[1].location.start);
  assert.ok(api.view.state.context.tokens.flat().some((token: any) => token.kind === 'function' && token.text === 'check_fault'));
  assert.ok(editor.selection.active.isEqual(before), 'preview preserves main editor');
  assert.equal(api.view.state.graph.root.name, 'check_fault');
  const controlOffset = document.getText().indexOf('control_task(void)');
  const panel: vscode.Webview = api.view.webview.webview;
  let renderedRoot: string | undefined, reloads = 0;
  const panelListener = panel.onDidReceiveMessage(message => {
    if (message.type === 'ready') reloads++;
    if (message.type === 'panelStatus') renderedRoot = message.root;
  });
  const waitForPanel = async (name: string) => {
    const check = () => panel.postMessage({ type: 'checkPanel', request: 'test' });
    const timer = setInterval(check, 100);
    try { await check(); await waitFor(() => renderedRoot === name, 'the Dynsight toolbar and graph display ' + name); }
    finally { clearInterval(timer); }
  };
  try {
    await waitForPanel('check_fault');
    reloads = 0;
    await vscode.commands.executeCommand('workbench.action.terminal.focus');
    await waitFor(() => !api.view.webview.visible, 'Terminal hides Dynsight');
    editor.selection = new vscode.Selection(document.positionAt(controlOffset), document.positionAt(controlOffset));
    await vscode.commands.executeCommand('dynsight.explorer.focus');
    await waitForRoot('control_task');
    await waitForPanel('control_task');
    assert.equal(reloads, 0, 'returning from Terminal reuses the healthy panel');
  } finally { panelListener.dispose(); }
  await api.view.handleMessage({ type: 'mode', value: 'callees' });
  assert.equal(api.view.state.mode, 'callees');
  assert.equal(api.view.state.graph.root.name, 'control_task');
  const outgoing = api.view.state.graph.root.children.find((g: any) => g.name === 'check_fault');
  assert.ok(outgoing, 'Callees exposes called function');
  assert.equal(outgoing.sites.length, 2);
  await api.view.handleMessage({ type: 'selectNode', key: outgoing.key });
  assert.equal(api.view.state.context.location.start, outgoing.location.start, 'Callees click previews the function definition');
  assert.equal(api.view.state.context.location.uri, outgoing.location.uri);
  assert.ok(editor.selection.active.isEqual(document.positionAt(controlOffset)), 'Callees preview preserves editor');
  assert.equal(api.view.state.graph.root.name, 'control_task');
  const journey = api.view.state.journey;
  assert.deepEqual(journey.map((step: any) => step.name), ['control_task', 'check_fault']);
  await api.view.handleMessage({ type: 'previewJourney', index: 1, key: outgoing.key, id: journey[1].id });
  assert.equal(api.view.state.context.location.uri, outgoing.location.uri);
  assert.equal(api.view.state.context.location.start, outgoing.location.start);
  assert.ok(editor.selection.active.isEqual(document.positionAt(controlOffset)), 'journey replay only changes Context');
  await api.view.handleMessage({ type: 'lock' });
  assert.equal(api.view.state.journey, undefined);
  assert.equal(api.view.state.graph.root.name, 'check_fault', 'pin uses the clicked callee symbol, not its call-site owner');
  assert.equal(api.view.state.locked, true);
  await api.view.handleMessage({ type: 'mode', value: 'callers' });
  const repin = api.view.state.graph.root.children.find((g: any) => g.name === 'control_task');
  await api.view.handleMessage({ type: 'pinNode', key: repin.key });
  assert.equal(api.view.state.graph.root.name, 'control_task', 'explicit pin replaces the pinned symbol');
  assert.equal(api.view.state.locked, true, 'replacing a pin keeps following paused');
  await api.view.handleMessage({ type: 'pinNode', key: 'stale-node' });
  assert.equal(api.view.state.graph.root.name, 'control_task', 'stale pin requests preserve the current pin');
  await api.view.handleMessage({ type: 'lock' });
  assert.equal(api.view.state.locked, false);
  await api.view.handleMessage({ type: 'mode', value: 'callees' });
  await api.view.handleMessage({ type: 'mode', value: 'invalid' });
  assert.equal(api.view.state.mode, 'callees', 'invalid mode rejected');
  editor.selection = new vscode.Selection(document.positionAt(offset), document.positionAt(offset));
  await waitForRoot('check_fault');
  await api.view.handleMessage({ type: 'mode', value: 'callers' });
  const handlerArray = api.view.state.graph.root.children.find((g: any) => g.name === 'fault_handlers');
  assert.equal(handlerArray?.kind, 'variable');
  assert.deepEqual(handlerArray.sites.map((site: any) => [site.kind, site.callKind]), [['reference', 'registered']],
    'Callers keeps the array initializer as a registration without an invocation');
  await api.view.handleMessage({ type: 'depth', value: 2 });
  assert.ok(api.view.state.graph.root.children.find((g: any) => g.name === 'control_task').children.some((g: any) => g.name === 'main'));
  await api.view.handleMessage({ type: 'collapse', key: control.key });
  assert.equal(api.view.state.graph.root.children.find((g: any) => g.name === 'control_task').children.length, 0);
  await api.view.handleMessage({ type: 'expand', key: control.key });
  assert.ok(api.view.state.graph.root.children.find((g: any) => g.name === 'control_task').children.length);
  const chainUri = vscode.Uri.joinPath(root, 'click-expansion.c');
  await vscode.workspace.fs.writeFile(chainUri, Buffer.from('void launch(void){main();}'));
  await new Promise(resolve => setTimeout(resolve, 500));
  await api.workspace.whenIdle();
  for (const depth of [1, 2]) {
    await api.view.handleMessage({ type: 'depth', value: depth });
    await api.view.handleMessage({ type: 'collapse', key: control.key });
    await api.view.handleMessage({ type: 'selectNode', key: control.key });
    const clicked = api.view.state.graph.root.children.find((g: any) => g.name === 'control_task');
    const main = clicked.children.find((g: any) => g.name === 'main');
    assert.ok(main, 'click expands callers from selected node');
    assert.equal(main.children.some((g: any) => g.name === 'launch'), depth === 2, 'click uses toolbar depth from selected node');
    assert.equal(api.view.state.context.location.start, control.location.start, 'click still previews symbol');
    assert.equal(api.view.state.graph.root.name, 'check_fault', 'click preserves root');
    assert.ok(editor.selection.active.isEqual(before), 'click preserves main editor');
    const expandedGraph = JSON.stringify(api.view.state.graph);
    await api.view.handleMessage({ type: 'selectNode', key: control.key });
    assert.equal(JSON.stringify(api.view.state.graph), expandedGraph, 'repeated click does not collapse or grow indefinitely');
  }
  await vscode.workspace.fs.delete(chainUri);
  await new Promise(resolve => setTimeout(resolve, 500));
  await api.workspace.whenIdle();
  await api.view.handleMessage({ type: 'selectNode', key: api.view.state.graph.root.key });
  await api.view.handleMessage({ type: 'lock' });
  const other = document.getText().indexOf('background_task(void)');
  editor.selection = new vscode.Selection(document.positionAt(other), document.positionAt(other));
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(api.view.state.graph.root.name, 'check_fault', 'locked root preserved');
  editor.selection = new vscode.Selection(document.positionAt(offset), document.positionAt(offset));
  await api.view.handleMessage({ type: 'lock' });
  await api.view.handleMessage({ type: 'open', id: control.sites[1].id });
  await new Promise(resolve => setTimeout(resolve, 250));
  await waitFor(() => {
    const active = vscode.window.activeTextEditor;
    return active?.document === document && document.offsetAt(active.selection.start) === control.sites[1].location.start;
  }, 'explicit open selects the second call in control.c');
  assert.equal(api.view.state.graph.root.name, 'check_fault', 'explicit open preserves root');
  await api.view.handleMessage({ type: 'preview', id: 'file:///invalid@0' });
  assert.equal(api.view.state.graph.root.name, 'check_fault', 'unknown message targets ignored');
  const disabledOn = api.workspace.index.relations(selected.graph.root.symbolId, 'callers').find((g: any) => g.name === 'background_task').sites.length;
  assert.equal(disabledOn, 1);
  await vscode.workspace.getConfiguration('dynsight').update('skipInactive', false, vscode.ConfigurationTarget.Workspace);
  await new Promise(resolve => setTimeout(resolve, 200));
  await api.workspace.whenIdle();
  const disabledOff = api.workspace.index.relations(selected.graph.root.symbolId, 'callers').find((g: any) => g.name === 'background_task').sites.length;
  assert.equal(disabledOff, 2);
  const beforeTyping = api.workspace.diagnostics.index;
  await editor.edit(edit => edit.replace(new vscode.Range(document.positionAt(offset), document.positionAt(offset + 'check_fault(1)'.length)), 'check_fault(10)'));
  await new Promise(resolve => setTimeout(resolve, 300));
  await api.workspace.whenIdle();
  assert.ok(api.workspace.index.files.get(document.uri.toString()).text.includes('check_fault(10)'));
  assert.equal(document.isDirty, true);
  assert.equal(api.workspace.diagnostics.index.sourceParses, beforeTyping.sourceParses + 1, 'typing reparses only the edited source');
  assert.equal(api.workspace.diagnostics.index.relationPasses, beforeTyping.relationPasses, 'native typing does not restart project relations');
  assert.equal(api.workspace.diagnostics.index.callbackAnalysis.running, false);
  await api.view.refresh(false);
  assert.match(api.view.state.status, /Unsaved.*Save/i, 'the bottom status explains deferred detail without restarting progress');
  await document.save();
  await new Promise(resolve => setTimeout(resolve, 300)); await api.workspace.whenIdle();
  assert.equal(api.workspace.diagnostics.index.sourceParses, beforeTyping.sourceParses + 1, 'save reuses the parsed buffer');
  assert.equal(api.workspace.diagnostics.index.relationPasses, beforeTyping.relationPasses, 'save keeps project relations deferred until idle');
  assert.match(api.workspace.status, /Relations pending/);
  assert.equal(api.workspace.diagnostics.index.deferredUpdate.files, 1);
  await api.view.handleMessage({ type: 'localResume' }); await api.workspace.whenIdle();
  assert.equal(api.workspace.diagnostics.index.relationPasses, beforeTyping.relationPasses + 1, 'Update now derives relations once without reparsing');
  assert.equal(api.workspace.diagnostics.index.deferredUpdate, undefined);
  const tempUri = vscode.Uri.joinPath(root, 'delete-me.c');
  await vscode.workspace.fs.writeFile(tempUri, Buffer.from('void extra(void){check_fault(1);}'));
  await new Promise(resolve => setTimeout(resolve, 500));
  await api.workspace.whenIdle();
  assert.ok(api.workspace.index.files.has(tempUri.toString()));
  await vscode.workspace.fs.delete(tempUri);
  await new Promise(resolve => setTimeout(resolve, 500));
  await api.workspace.whenIdle();
  assert.equal(api.workspace.index.files.has(tempUri.toString()), false);
  const ambiguousUris = ['port-a.h', 'port-b.h', 'use-port.c'].map(name => vscode.Uri.joinPath(root, name));
  for (const [i, uri] of ambiguousUris.entries()) await vscode.workspace.fs.writeFile(uri, Buffer.from(i < 2 ? '#define PORT_READY() 1\n' : '#if BOARD\n#include "port-a.h"\n#else\n#include "port-b.h"\n#endif\nvoid use_port(void) { PORT_READY(); }\n'));
  await new Promise(resolve => setTimeout(resolve, 500));
  await api.workspace.whenIdle();
  const ambiguousDocument = await vscode.workspace.openTextDocument(ambiguousUris[2]);
  const ambiguousEditor = await vscode.window.showTextDocument(ambiguousDocument);
  const ambiguousPosition = ambiguousDocument.positionAt(ambiguousDocument.getText().indexOf('PORT_READY'));
  ambiguousEditor.selection = new vscode.Selection(ambiguousPosition, ambiguousPosition);
  await api.view.track(ambiguousEditor);
  await waitFor(() => api.view.state.candidates.length === 2, 'the selection displays both macro definitions');
  assert.equal(api.view.state.graph, undefined, 'ambiguous new symbol clears previous graph');
  assert.equal(api.view.state.context, undefined, 'ambiguous new symbol clears previous Context');
  await api.view.refresh();
  assert.equal(api.view.state.graph, undefined, 'index refresh cannot restore stale graph');
  await api.view.handleMessage({ type: 'choose', id: api.view.state.candidates[0].id });
  assert.equal(api.view.state.graph.root.name, 'PORT_READY');
  assert.equal(api.view.state.candidates.length, 0);
  assert.ok(api.view.state.context.tokens.flat().some((token: any) => token.kind === 'preprocessor'));
  const variableUri = vscode.Uri.joinPath(root, 'variable-access.c');
  await vscode.workspace.fs.writeFile(variableUri, await readFile(path.resolve(__dirname, '../test/fixtures/variable-access.c')));
  await new Promise(resolve => setTimeout(resolve, 500));
  await api.workspace.whenIdle();
  const variableDocument = await vscode.workspace.openTextDocument(variableUri);
  const variableEditor = await vscode.window.showTextDocument(variableDocument);
  const variablePosition = variableDocument.positionAt(variableDocument.getText().indexOf('state'));
  variableEditor.selection = new vscode.Selection(variablePosition, variablePosition);
  await api.view.track(variableEditor);
  await waitForRoot('state');
  assert.equal(api.view.state.mode, 'callers', 'function preference persists for variable selection');
  assert.equal(api.view.state.graph.root.children.length, 4);
  await api.view.handleMessage({ type: 'access', value: 'write' });
  assert.deepEqual(api.view.state.graph.root.children.map((n: any) => n.name), ['updater', 'writer']);
  const writer = api.view.state.graph.root.children.find((n: any) => n.name === 'writer');
  assert.equal(writer.children[0].name, 'entry', 'variable uses continue into callers');
  await api.view.handleMessage({ type: 'preview', id: writer.sites[1].id });
  assert.equal(api.view.state.context.location.start, variableDocument.getText().indexOf('state = 2'));
  assert.ok(variableEditor.selection.active.isEqual(variablePosition));
  await api.view.handleMessage({ type: 'access', value: 'invalid' });
  assert.equal(api.view.state.accessFilter, 'write');
  await api.view.handleMessage({ type: 'access', value: 'address' });
  assert.deepEqual(api.view.state.graph.root.children.map((n: any) => n.name), ['escape']);
  assert.equal(api.view.state.context.location.start, variableDocument.getText().indexOf('state'), 'hidden selected site resets preview to root');
  // Keep all tracking regressions running so failures identify each lost-selection path.
  const trackingFailures: string[] = [];
  const expectRoot = (name: string, message: string) => {
    if (api.view.state.graph?.root.name !== name) trackingFailures.push(`${message}: expected ${name}, got ${api.view.state.graph?.root.name}`);
  };
  // A double-click selects the whole identifier, with the active cursor at its end.
  const writerOffset = variableDocument.getText().indexOf('writer(void)');
  variableEditor.selection = new vscode.Selection(variableDocument.positionAt(writerOffset), variableDocument.positionAt(writerOffset + 'writer'.length));
  await new Promise(resolve => setTimeout(resolve, 250));
  expectRoot('writer', 'unlocked tracking follows a selected identifier');
  variableEditor.selection = new vscode.Selection(variableDocument.positionAt(writerOffset + 2), variableDocument.positionAt(writerOffset + 2));
  await api.view.track(variableEditor);
  const sameGraph = api.view.state.graph;
  await api.view.track(variableEditor);
  if (api.view.state.graph !== sameGraph) trackingFailures.push('moving within the same symbol rebuilds its graph');
  const pendingFile = api.workspace.index.files.get(variableUri.toString());
  api.workspace.index.remove(variableUri.toString());
  const entryOffset = variableDocument.getText().indexOf('entry(void)');
  variableEditor.selection = new vscode.Selection(variableDocument.positionAt(entryOffset), variableDocument.positionAt(entryOffset));
  await api.view.track(variableEditor); // Selection arrives while this file has no index entry.
  await new Promise(resolve => setTimeout(resolve, 200));
  api.workspace.index.update(pendingFile);
  api.workspace.changed.fire();
  await new Promise(resolve => setTimeout(resolve, 200));
  expectRoot('entry', 'selection during indexing is retried automatically');
  await api.view.handleMessage({ type: 'lock' });
  const switchedEditor = await vscode.window.showTextDocument(document);
  const switchedPosition = document.positionAt(document.getText().indexOf('background_task(void)'));
  switchedEditor.selection = new vscode.Selection(switchedPosition, switchedPosition);
  await new Promise(resolve => setTimeout(resolve, 200));
  await api.view.handleMessage({ type: 'lock' });
  expectRoot('background_task', 'unlock follows the most recently selected C editor');
  assert.deepEqual(trackingFailures, []);
  const contextPosition = document.positionAt(document.getText().indexOf('control_task(void)'));
  const contextClick = { type: 'navigateContext', uri: document.uri.toString(), line: contextPosition.line,
    column: contextPosition.character, text: document.lineAt(contextPosition.line).text };
  await api.view.handleMessage(contextClick);
  assert.equal(vscode.window.activeTextEditor?.document.uri.toString(), document.uri.toString());
  assert.ok(vscode.window.activeTextEditor?.selection.active.isEqual(contextPosition), 'Context click moves the main editor to the clicked token');
  await waitForRoot('control_task');
  await api.view.handleMessage({ type: 'lock' });
  await api.view.handleMessage({ ...contextClick, line: switchedPosition.line, column: switchedPosition.character,
    text: document.lineAt(switchedPosition.line).text });
  assert.ok(vscode.window.activeTextEditor?.selection.active.isEqual(switchedPosition));
  assert.equal(api.view.state.graph?.root.name, 'control_task', 'locked Context navigation preserves the Relation root');
  for (const invalid of [{ ...contextClick, uri: 'file:///unrelated.c' }, { ...contextClick, line: -1 },
    { ...contextClick, column: 999999 }, { ...contextClick, text: 'outdated source' }]) await api.view.handleMessage(invalid);
  assert.ok(vscode.window.activeTextEditor?.selection.active.isEqual(switchedPosition), 'invalid and stale Context requests do not navigate');
  await api.view.handleMessage({ type: 'lock' });
  const callPosition = document.positionAt(document.getText().indexOf('check_fault(10)'));
  await api.view.handleMessage({ ...contextClick, line: callPosition.line, column: callPosition.character,
    text: document.lineAt(callPosition.line).text });
  await waitForRoot('check_fault');
  const faultDocument = await vscode.workspace.openTextDocument(vscode.Uri.joinPath(root, 'fault.c'));
  const countPosition = faultDocument.positionAt(faultDocument.getText().indexOf('fault_count'));
  await api.view.handleMessage({ type: 'navigateContext', uri: faultDocument.uri.toString(), line: countPosition.line,
    column: countPosition.character, text: faultDocument.lineAt(countPosition.line).text });
  assert.equal(vscode.window.activeTextEditor?.document.uri.toString(), faultDocument.uri.toString(), 'Context can navigate into a different file');
  assert.ok(vscode.window.activeTextEditor?.selection.active.isEqual(countPosition));
  await waitForRoot('fault_count');
  for (const [requestId, name, query] of [[1, 'background_task', 'BACKGROUND'], [2, 'fault_count', 'FAULT_COU']] as const) {
    await api.view.handleMessage({ type: 'searchSymbols', requestId, query });
    const match = api.view.symbolSearch?.matches.find(({ symbol }: { symbol: { name: string } }) => symbol.name === name)?.symbol;
    assert.ok(match, `the index supplies a ${name} search result`);
    await api.view.handleMessage({ type: 'openSearchSymbol', requestId, id: match.id });
    assert.equal(vscode.window.activeTextEditor?.document.uri.toString(), requestId === 1 ? document.uri.toString() : faultDocument.uri.toString());
    assert.equal(vscode.window.activeTextEditor?.document.getText(vscode.window.activeTextEditor.selection), name);
    await waitForRoot(name);
  }
  const excludedDocument = await vscode.workspace.openTextDocument(excludedUri);
  if (process.platform === 'win32') {
    assert.equal(api.workspace.eligible(excludedUri.with({ path: excludedUri.path.toLowerCase() })), false, 'Windows exclusions ignore path casing');
    assert.equal(api.workspace.eligible(excludedUri.with({ path: excludedUri.path.toUpperCase() })), false, 'Windows drive and folder casing do not change exclusions');
  }
  const excludedEditor = await vscode.window.showTextDocument(excludedDocument);
  await excludedEditor.edit(edit => edit.insert(new vscode.Position(0, 0), '// unsaved excluded edit\n'));
  const generatedUri = vscode.Uri.joinPath(root, 'generated', 'late.c');
  await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(root, 'generated'));
  await vscode.workspace.fs.writeFile(generatedUri, Buffer.from('void excluded_late(void){}'));
  await new Promise(resolve => setTimeout(resolve, 500));
  await api.workspace.whenIdle();
  assert.equal(api.workspace.index.files.has(excludedUri.toString()), false, `editing excluded files does not add them: ${excludedUri} / ${excludedDocument.uri}`);
  assert.equal(api.workspace.index.files.has(excludedDocument.uri.toString()), false, 'normalized editor URI is also excluded');
  assert.equal(api.workspace.index.files.has(generatedUri.toString()), false, 'watchers honor glob exclusions');
  await vscode.workspace.getConfiguration('dynsight').update('exclude', [], vscode.ConfigurationTarget.Workspace);
  await new Promise(resolve => setTimeout(resolve, 500));
  await api.workspace.whenIdle();
  assert.ok(api.workspace.index.files.get(excludedUri.toString())?.text.includes('unsaved excluded edit'), 'removing exclusions reindexes unsaved buffers');
  assert.ok(api.workspace.index.files.has(generatedUri.toString()));
  await vscode.workspace.getConfiguration('dynsight').update('exclude', excludedPatterns, vscode.ConfigurationTarget.Workspace);
  await new Promise(resolve => setTimeout(resolve, 500));
  await api.workspace.whenIdle();
  assert.equal(api.workspace.index.files.has(excludedUri.toString()), false, 'adding exclusions removes old index entries');
  const settings = vscode.workspace.getConfiguration('dynsight');
  await settings.update('include', ['control.c', '*.h', 'Tools/**'], vscode.ConfigurationTarget.Workspace);
  await new Promise(resolve => setTimeout(resolve, 500));
  await api.workspace.whenIdle();
  assert.equal(api.workspace.index.files.has(faultDocument.uri.toString()), false, 'include removes files outside its patterns');
  assert.equal(api.workspace.index.files.has(document.uri.toString()), true, 'include retains matching files');
  assert.equal(api.workspace.index.files.has(excludedUri.toString()), false, 'exclude wins over include');
  await excludedEditor.edit(edit => edit.insert(new vscode.Position(0, 0), '// still excluded\n'));
  await settings.update('include', ['App/**', 'App/*.c', 'control.c'], vscode.ConfigurationTarget.Workspace);
  await new Promise(resolve => setTimeout(resolve, 500));
  await api.workspace.whenIdle();
  const appUri = vscode.Uri.joinPath(root, 'App', 'new.c');
  const outsideUri = vscode.Uri.joinPath(root, 'outside.c');
  await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(root, 'App'));
  await vscode.workspace.fs.writeFile(appUri, Buffer.from('void app_new(void){}'));
  await vscode.workspace.fs.writeFile(vscode.Uri.joinPath(root, 'App', 'notes.txt'), Buffer.from('not C source'));
  await vscode.workspace.fs.writeFile(outsideUri, Buffer.from('void outside(void){}'));
  const outsideEditor = await vscode.window.showTextDocument(faultDocument);
  await outsideEditor.edit(edit => edit.insert(new vscode.Position(0, 0), '// outside include\n'));
  await new Promise(resolve => setTimeout(resolve, 500));
  await api.workspace.whenIdle();
  assert.deepEqual([...api.workspace.index.files.keys()].sort(), [appUri.toString(), document.uri.toString()].sort(), 'watchers and edits honor include; non-C files stay out');
  await api.workspace.reindex();
  assert.equal(api.workspace.index.files.size, 2, 'overlapping include patterns do not duplicate files');
  const commaUri = vscode.Uri.joinPath(root, 'App,Main', 'comma.c');
  await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(root, 'App,Main'));
  await vscode.workspace.fs.writeFile(commaUri, Buffer.from('void comma_target(void){}'));
  const bracketUri = vscode.Uri.joinPath(root, 'App[old]', 'literal.c');
  await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(root, 'App[old]'));
  await vscode.workspace.fs.writeFile(bracketUri, Buffer.from('void literal_folder_target(void){}'));
  for (const [patterns, expected] of [
    [['App/**/*.{c,h}', 'control.c', 'App/**'], [appUri.toString(), document.uri.toString()]],
    [['App,Main/**', 'control.c'], [commaUri.toString(), document.uri.toString()]],
    [['App[[]old[]]/**', 'control.c'], [bracketUri.toString(), document.uri.toString()]]
  ]) {
    await settings.update('include', patterns, vscode.ConfigurationTarget.Workspace);
    await new Promise(resolve => setTimeout(resolve, 500));
    await api.workspace.whenIdle();
    await api.workspace.reindex();
    assert.deepEqual([...api.workspace.index.files.keys()].sort(), expected.sort(), 'independent include patterns preserve braces and literal commas');
    await vscode.workspace.fs.writeFile(appUri, Buffer.from('void app_edited(void){}'));
    await new Promise(resolve => setTimeout(resolve, 500));
    await api.workspace.whenIdle();
    const afterEdit = [...api.workspace.index.files.keys()].sort();
    await api.workspace.reindex();
    assert.deepEqual([...api.workspace.index.files.keys()].sort(), afterEdit, 'watcher and rebuild agree for complex include patterns');
  }
  await settings.update('include', ['no-such-folder/**'], vscode.ConfigurationTarget.Workspace);
  await new Promise(resolve => setTimeout(resolve, 500));
  await api.workspace.whenIdle();
  assert.equal(api.workspace.index.files.size, 0, 'no include matches means zero files, not fallback to all');
  const rootPicker = vscode.commands.executeCommand('dynsight.addIncludeFolders', root, [root]);
  await new Promise(resolve => setTimeout(resolve, 300));
  await vscode.commands.executeCommand('workbench.action.acceptSelectedQuickOpenItem');
  await rootPicker;
  assert.deepEqual(vscode.workspace.getConfiguration('dynsight', root).get('include'), [], 'root picker restores bounded default discovery instead of a wildcard Include');
  await new Promise(resolve => setTimeout(resolve, 500));
  await api.workspace.whenIdle();
  assert.ok(api.workspace.index.files.has(outsideUri.toString()), 'empty include restores the full scope');
  assert.ok(api.workspace.index.files.get(faultDocument.uri.toString()).text.includes('outside include'), 'restored scope uses unsaved content');
  assert.equal(api.workspace.index.files.has(excludedUri.toString()), false, 'empty include still respects exclude');
  await faultDocument.save(); await excludedDocument.save();
  await api.workspace.whenIdle();
  await api.workspace.reindex();
  assert.equal(api.workspace.diagnostics.index.rebuilds.at(-1).files.searchResults, api.workspace.index.files.size, 'root picker discovery returns C/H files, not non-source assets');
  for (const file of [bracketUri, commaUri]) {
    assert.ok(api.workspace.index.files.has(file.toString()));
    const folder = vscode.Uri.joinPath(file, '..');
    const picker = vscode.commands.executeCommand('dynsight.addExcludeFolders', folder, [folder]);
    await new Promise(resolve => setTimeout(resolve, 300));
    await vscode.commands.executeCommand('workbench.action.acceptSelectedQuickOpenItem');
    await picker;
    await new Promise(resolve => setTimeout(resolve, 500));
    await api.workspace.whenIdle();
    assert.equal(api.workspace.index.files.has(file.toString()), false, 'native folder picker exclusions match literal special characters');
    await settings.update('exclude', excludedPatterns, vscode.ConfigurationTarget.Workspace);
    await new Promise(resolve => setTimeout(resolve, 500));
    await api.workspace.whenIdle();
    assert.ok(api.workspace.index.files.has(file.toString()), 'removing picker exclusion restores the folder');
  }
  const rootBeforeHelp = api.view.state.graph?.root.symbolId;
  assert.equal(vscode.extensions.getExtension('vscode.markdown-language-features')?.isActive ?? false, false, 'builtin Markdown starts inactive');
  const assertPlainGuide = async (filename: string) => {
    const active = vscode.window.tabGroups.activeTabGroup.activeTab;
    assert.ok(active?.input instanceof vscode.TabInputText, 'default Help opens a text guide, not a Markdown preview');
    assert.equal(active.input.uri.scheme, 'dynsight-guide');
    assert.equal(active.input.uri.path, '/' + filename.replace(/\.md$/, '.txt'));
    const document = await vscode.workspace.openTextDocument(active.input.uri);
    assert.equal(document.languageId, 'plaintext', 'Help cannot activate onLanguage:markdown');
    assert.equal(document.isDirty, false, 'Help does not create an unsaved copy');
    assert.match(document.getText(), /Dynsight/);
    assert.equal(vscode.extensions.getExtension('vscode.markdown-language-features')?.isActive ?? false, false, 'Help leaves builtin Markdown inactive');
  };
  const guideUri = vscode.Uri.joinPath(ext.extensionUri, 'USER_GUIDE.md');
  const guide = Buffer.from(await vscode.workspace.fs.readFile(guideUri)).toString('utf8');
  assert.ok(guide.includes('Exclude always wins.') && guide.includes('dynsight.include'), 'bundled guide explains scope precedence');
  assert.ok(guide.includes('media/symbol-icons.png'), 'offline Help links to the symbol legend');
  const legend = await vscode.workspace.fs.readFile(vscode.Uri.joinPath(ext.extensionUri, 'media', 'symbol-icons.png'));
  assert.deepEqual([...legend.slice(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10], 'bundled icon legend is an accessible PNG');
  await api.view.handleMessage({ type: 'help' });
  await new Promise(resolve => setTimeout(resolve, 500));
  const defaultGuide = /^ko(?:-|$)/i.test(vscode.env.language) ? 'USER_GUIDE.ko.md' : 'USER_GUIDE.md';
  console.log(`Offline guide: VS Code language=${vscode.env.language}, default=${defaultGuide}`);
  await assertPlainGuide(defaultGuide);
  assert.equal(api.view.state.graph?.root.symbolId, rootBeforeHelp, 'Help preserves Relation root');
  const helpState = JSON.stringify({ locked: api.view.state.locked, graph: api.view.state.graph, context: api.view.state.context, canGoBack: api.view.state.canGoBack });
  for (const [command, filename] of [['dynsight.helpKorean', 'USER_GUIDE.ko.md'], ['dynsight.helpEnglish', 'USER_GUIDE.md']]) {
    await vscode.commands.executeCommand(command);
    await new Promise(resolve => setTimeout(resolve, 500));
    await assertPlainGuide(filename);
    assert.equal(api.view.state.graph?.root.symbolId, rootBeforeHelp, 'language selection preserves Relation root');
    assert.equal(JSON.stringify({ locked: api.view.state.locked, graph: api.view.state.graph, context: api.view.state.context, canGoBack: api.view.state.canGoBack }), helpState, 'language selection preserves following, branches, Context and undo');
  }
  await api.view.handleMessage({ type: 'settings' });
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.ok(vscode.window.tabGroups.all.flatMap(group => group.tabs).some(tab => tab.label === 'Settings'), 'Settings opens the native settings editor');
  assert.equal(api.view.state.graph?.root.symbolId, rootBeforeHelp, 'Settings preserves Relation root');
  const memberUri = vscode.Uri.joinPath(root, 'members.c');
  const memberSource = 'typedef struct { int state; } Motor;\ntypedef struct { int state; } Sensor;\nvoid motor_run(Motor *m){m->state=1;}\nvoid sensor_run(Sensor *s){s->state++;}\nvoid entry(Motor *m){motor_run(m);}\n' +
    'struct PackedLimits { int max; };\nstruct __attribute__((packed)) PackedCommand {\n  struct PackedLimits limits;\n};\n' +
    'int read_limits(struct PackedCommand *cmd){return cmd->limits.max;}\n' +
    'union PackedBits { int raw; }; enum PackedMode { OFF, ON };\n' +
    'struct Packet { union PackedBits bits; enum PackedMode mode; Motor motor; };\n';
  await vscode.workspace.fs.writeFile(memberUri, Buffer.from(memberSource));
  await new Promise(resolve => setTimeout(resolve, 500));
  await api.workspace.whenIdle();
  const memberDocument = await vscode.workspace.openTextDocument(memberUri);
  const memberEditor = await vscode.window.showTextDocument(memberDocument);
  if (api.view.state.locked) await api.view.handleMessage({ type: 'lock' });
  await api.view.handleMessage({ type: 'access', value: 'all' });
  await api.view.handleMessage({ type: 'mode', value: 'both' });
  await api.view.handleMessage({ type: 'depth', value: 1 });
  const outerPosition = memberDocument.positionAt(memberSource.indexOf('PackedCommand'));
  memberEditor.selection = new vscode.Selection(outerPosition, outerPosition);
  await waitForRoot('PackedCommand');
  const tagOffset = memberSource.lastIndexOf('PackedLimits');
  memberEditor.selection = new vscode.Selection(memberDocument.positionAt(tagOffset), memberDocument.positionAt(tagOffset + 'PackedLimits'.length));
  await waitForRoot('PackedLimits');
  assert.equal(api.view.state.context.location.start, memberSource.indexOf('PackedLimits'), 'the selected tag previews its definition');
  for (const type of ['PackedBits', 'PackedMode', 'Motor']) {
    const position = memberDocument.positionAt(memberSource.lastIndexOf(type) + 1);
    memberEditor.selection = new vscode.Selection(position, position);
    await waitForRoot(type);
    assert.equal(api.view.state.context.location.start, memberSource.indexOf(type), type + ' previews its definition');
  }
  const fieldPosition = memberDocument.positionAt(memberSource.indexOf('limits;'));
  memberEditor.selection = new vscode.Selection(fieldPosition, fieldPosition);
  await waitForRoot('PackedCommand.limits');
  assert.equal(api.view.state.graph.root.children[0].name, 'read_limits');
  const memberPosition = memberDocument.positionAt(memberSource.indexOf('m->state') + 3);
  memberEditor.selection = new vscode.Selection(memberPosition, memberPosition);
  await api.view.handleMessage({ type: 'mode', value: 'callees' });
  await api.view.handleMessage({ type: 'depth', value: 2 });
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal(api.view.state.graph.root.name, 'Motor.state');
  assert.deepEqual(api.view.state.graph.root.children.map((node: any) => node.name), ['motor_run']);
  const memberUse = api.view.state.graph.root.children[0];
  assert.equal(memberUse.children[0].name, 'entry');
  await api.view.handleMessage({ type: 'selectNode', key: memberUse.key });
  assert.equal(api.view.state.context.location.start, memberSource.indexOf('m->state') + 3);
  assert.ok(memberEditor.selection.active.isEqual(memberPosition));
  const sensorPosition = memberDocument.positionAt(memberSource.indexOf('s->state') + 3);
  memberEditor.selection = new vscode.Selection(sensorPosition, sensorPosition);
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal(api.view.state.graph.root.name, 'Sensor.state');
  assert.equal(api.view.state.graph.root.children[0].name, 'sensor_run');
  await api.view.handleMessage({ type: 'access', value: 'write' });
  assert.equal(api.view.state.graph.root.children[0].sites[0].access, 'readwrite');
  const reviewUri = vscode.Uri.joinPath(root, 'review-members.c');
  const reviewSource = 'void local_run(void){struct Local *p; struct Local {int state;}; p->state=1;}\nstruct ReviewMotor {int state;}; struct ReviewSensor {int state;};\nvoid conditional_run(void){struct ReviewMotor x;{\n#if BOARD\nstruct ReviewSensor x;\n#endif\nx.state=1;}}';
  await vscode.workspace.fs.writeFile(reviewUri, Buffer.from(reviewSource));
  await new Promise(resolve => setTimeout(resolve, 500));
  await api.workspace.whenIdle();
  const reviewDocument = await vscode.workspace.openTextDocument(reviewUri);
  const reviewEditor = await vscode.window.showTextDocument(reviewDocument);
  const localPosition = reviewDocument.positionAt(reviewSource.indexOf('p->state') + 3);
  reviewEditor.selection = new vscode.Selection(localPosition, localPosition);
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal(api.view.state.graph.root.name, 'Local.state');
  assert.equal(api.view.state.graph.root.children[0].name, 'local_run');
  const conditionalPosition = reviewDocument.positionAt(reviewSource.indexOf('x.state') + 2);
  reviewEditor.selection = new vscode.Selection(conditionalPosition, conditionalPosition);
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.deepEqual(api.view.state.candidates.map((s: any) => s.containerName).sort(), ['ReviewMotor', 'ReviewSensor']);
  const motorCandidate = api.view.state.candidates.find((s: any) => s.containerName === 'ReviewMotor');
  await api.view.handleMessage({ type: 'choose', id: motorCandidate.id });
  assert.equal(api.view.state.graph.root.name, 'ReviewMotor.state');
  assert.equal(api.view.state.graph.root.children[0].name, 'conditional_run');
  const syntaxUri = vscode.Uri.joinPath(root, 'member-syntax.c');
  const syntaxSource = 'typedef struct SyntaxMotor {union {int state;};} SyntaxMotor;\nSyntaxMotor *syntax_get(void);\nSyntaxMotor syntax_global={.state=1};\nvoid syntax_task(void *p){((SyntaxMotor*)p)->state=2;syntax_get()->state++;}\n';
  await vscode.workspace.fs.writeFile(syntaxUri, Buffer.from(syntaxSource));
  await new Promise(resolve => setTimeout(resolve, 500)); await api.workspace.whenIdle();
  const syntaxDocument = await vscode.workspace.openTextDocument(syntaxUri);
  const syntaxEditor = await vscode.window.showTextDocument(syntaxDocument);
  for (const token of ['state=1', 'state=2', 'state++']) {
    const position = syntaxDocument.positionAt(syntaxSource.indexOf(token));
    syntaxEditor.selection = new vscode.Selection(position, position);
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.equal(api.view.state.graph.root.name, 'SyntaxMotor.state', token);
    assert.deepEqual(api.view.state.graph.root.children.map((node: any) => node.name), ['syntax_global', 'syntax_task']);
  }
  const syntaxTask = api.view.state.graph.root.children.find((node: any) => node.name === 'syntax_task');
  assert.deepEqual(syntaxTask.sites.map((site: any) => site.access), ['write', 'readwrite']);
  await api.view.handleMessage({ type: 'selectNode', key: syntaxTask.key });
  assert.equal(api.view.state.context.location.start, syntaxSource.indexOf('state=2'));
  await api.view.handleMessage({ type: 'open', id: syntaxTask.sites[0].id });
  assert.equal(vscode.window.activeTextEditor!.document.uri.toString(), syntaxUri.toString());
  assert.equal(syntaxDocument.offsetAt(vscode.window.activeTextEditor!.selection.start), syntaxSource.indexOf('state=2'));
  const includeRoot = vscode.Uri.joinPath(root, 'repeated-includes');
  await vscode.workspace.fs.createDirectory(includeRoot);
  const includeUri = vscode.Uri.joinPath(includeRoot, 'main.c');
  const includeSource = '#include "h27.h"\nvoid include_target(void){}void include_other(void){}void include_argument(void){}void include_zsend(void (*)(void));void include_task(void){include_target();include_zsend(include_argument);}\n';
  await vscode.workspace.fs.writeFile(vscode.Uri.joinPath(includeRoot, 'h0.h'), Buffer.from(''));
  for (let n = 1; n <= 27; n++) await vscode.workspace.fs.writeFile(vscode.Uri.joinPath(includeRoot, `h${n}.h`), Buffer.from(`#include "h${n-1}.h"\n#include "h${n-1}.h"\n`));
  await vscode.workspace.fs.writeFile(includeUri, Buffer.from(includeSource));
  const includeIdle = async () => {
    await new Promise(resolve => setTimeout(resolve, 500));
    let timeout: ReturnType<typeof setTimeout>;
    try {
      await Promise.race([updateRelations(), new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error('Repeated includes blocked editor indexing')), 10000); })]);
    } finally { clearTimeout(timeout!); }
    await new Promise(resolve => setTimeout(resolve, 100));
  };
  await includeIdle();
  assert.ok(api.workspace.index.files.get(includeUri.toString()).issues.some((issue: string) => /Macro include.*limit/.test(issue)));
  const includeDocument = await vscode.workspace.openTextDocument(includeUri);
  const includeEditor = await vscode.window.showTextDocument(includeDocument);
  const includePosition = includeDocument.positionAt(includeSource.indexOf('include_task'));
  includeEditor.selection = new vscode.Selection(includePosition, includePosition);
  await api.view.track(includeEditor, true);
  await waitForRoot('include_task');
  await api.view.handleMessage({ type: 'mode', value: 'callees' });
  assert.equal(api.view.state.graph.root.name, 'include_task');
  assert.equal(api.view.state.graph.root.children[0].name, 'include_target');
  assert.equal(api.view.state.graph.root.children[0].sites[0].ambiguous, true);
  await vscode.workspace.getConfiguration('dynsight').update('includeFunctionArguments', true, vscode.ConfigurationTarget.Workspace);
  await waitFor(() => api.view.state.graph?.root.children.some((node: any) => node.name === 'include_argument') === true,
    'the graph includes the partial function argument after the setting changes');
  const partialArgument = api.view.state.graph.root.children.find((node: any) => node.name === 'include_argument');
  assert.ok(partialArgument); assert.ok(partialArgument.sites[0].argument);
  assert.ok(partialArgument.sites[0].ambiguous && partialArgument.sites[0].inference.incomplete);
  await api.view.handleMessage({ type: 'selectNode', key: partialArgument.key });
  assert.equal(api.view.state.context.location.start, includeSource.indexOf('include_argument);'), 'partial argument previews its original location');
  const includeArgumentPosition = includeDocument.positionAt(includeSource.indexOf('include_argument(void)'));
  includeEditor.selection = new vscode.Selection(includeArgumentPosition, includeArgumentPosition);
  await api.view.track(includeEditor, true);
  await waitForRoot('include_argument');
  await api.view.handleMessage({ type: 'mode', value: 'callers' });
  assert.deepEqual(api.view.state.graph.root.children.map((node: any) => node.name), ['include_task']);
  includeEditor.selection = new vscode.Selection(includePosition, includePosition);
  await api.view.track(includeEditor, true);
  await waitForRoot('include_task');
  await api.view.handleMessage({ type: 'mode', value: 'callees' });
  await vscode.workspace.fs.writeFile(vscode.Uri.joinPath(includeRoot, 'h27.h'), Buffer.from(''));
  await includeIdle();
  assert.equal(api.workspace.index.files.get(includeUri.toString()).issues.some((issue: string) => /Macro include.*limit/.test(issue)), false);
  assert.equal(api.view.state.graph.root.children.find((node: any) => node.name === 'include_argument').sites[0].inference?.incomplete, undefined);
  await vscode.workspace.getConfiguration('dynsight').update('includeFunctionArguments', false, vscode.ConfigurationTarget.Workspace);
  await waitFor(() => api.view.state.graph?.root.children.some((node: any) => node.name === 'include_argument') === false,
    'the graph removes the function argument after the setting changes');
  await vscode.workspace.fs.writeFile(includeUri, Buffer.from(includeSource.replace('include_target();', 'include_other();')));
  await includeIdle();
  assert.equal(api.view.state.graph.root.children[0].name, 'include_other', 'later source edits still update Relation');
  const macroHeader = vscode.Uri.joinPath(root, 'macro-review.h'), macroUri = vscode.Uri.joinPath(root, 'macro-review.c');
  await vscode.workspace.fs.writeFile(macroHeader, Buffer.from('#define CALL(x) macro_target(x)\n#define WRAP(x) CALL(x)\n'));
  const macroSource = '#include "macro-review.h"\nvoid leaf(void){} void macro_target(int x){leaf();} void changed_target(int x){}\nvoid macro_run(void){WRAP(7);}\n';
  await vscode.workspace.fs.writeFile(macroUri, Buffer.from(macroSource));
  await new Promise(resolve => setTimeout(resolve, 500)); await updateRelations();
  const macroDocument = await vscode.workspace.openTextDocument(macroUri);
  const macroEditor = await vscode.window.showTextDocument(macroDocument);
  const macroPosition = macroDocument.positionAt(macroSource.indexOf('macro_run'));
  macroEditor.selection = new vscode.Selection(macroPosition, macroPosition);
  await api.view.handleMessage({ type: 'mode', value: 'callees' });
  await api.view.handleMessage({ type: 'depth', value: 1 });
  await new Promise(resolve => setTimeout(resolve, 300));
  const expandedCall = api.view.state.graph.root.children.find((node: any) => node.name === 'macro_target');
  assert.ok(expandedCall); assert.equal(expandedCall.callKind, 'expanded');
  await api.view.handleMessage({ type: 'selectNode', key: expandedCall.key });
  assert.equal(api.view.state.context.location.start, macroSource.indexOf('macro_target(int x)'));
  await api.view.handleMessage({ type: 'preview', key: expandedCall.key, id: expandedCall.sites[0].id });
  assert.equal(api.view.state.context.location.start, macroSource.indexOf('WRAP(7)'));
  assert.equal(api.view.state.graph.root.children.find((node: any) => node.name === 'macro_target').children[0].name, 'leaf');
  await vscode.workspace.fs.writeFile(macroHeader, Buffer.from('#define WRAP(x) changed_target(x)\n'));
  await new Promise(resolve => setTimeout(resolve, 500)); await updateRelations();
  assert.deepEqual(api.view.state.graph.root.children.map((node: any) => node.name), ['changed_target']);
  const macroSettings = vscode.workspace.getConfiguration('dynsight');
  const indexedBeforePolicy = [...api.workspace.index.files.keys()].sort();
  await macroSettings.update('smartAnalysis.macro', false, vscode.ConfigurationTarget.Workspace);
  await new Promise(resolve => setTimeout(resolve, 500)); await updateRelations();
  assert.deepEqual([...api.workspace.index.files.keys()].sort(), indexedBeforePolicy, 'disabling Macro preserves the index');
  assert.ok([...api.workspace.index.files.values()].every((file: any) => file.expandMacros === false && !file.references.some((ref: any) => ref.expansion)), 'Macro off disables expansion across the index');
  assert.ok(api.workspace.index.files.get(document.uri.toString()).references.some((ref: any) => ref.kind === 'call'), 'basic calls remain with expansion off');
  assert.equal(api.workspace.index.files.has(excludedUri.toString()), false, 'changing Macro never restores excluded files');
  const uncheckedMacroUri = vscode.Uri.joinPath(root, 'unchecked-macro.c');
  await vscode.workspace.fs.writeFile(uncheckedMacroUri, Buffer.from('#include "macro-review.h"\nvoid unchecked_run(void){WRAP(1);leaf();}'));
  await new Promise(resolve => setTimeout(resolve, 500)); await updateRelations();
  const unchecked = api.workspace.index.files.get(uncheckedMacroUri.toString());
  assert.equal(unchecked.expandMacros, false, 'new source uses the current macro policy');
  assert.equal(unchecked.references.some((ref: any) => ref.expansion), false);
  assert.ok(unchecked.references.some((ref: any) => ref.name === 'leaf' && ref.kind === 'call'));
  await macroSettings.update('include', ['macro-review.c', 'macro-review.h'], vscode.ConfigurationTarget.Workspace);
  await new Promise(resolve => setTimeout(resolve, 500)); await updateRelations();
  assert.deepEqual([...api.workspace.index.files.keys()].sort(), [macroUri.toString(), macroHeader.toString()], 'Include narrows the index while Macro is off');
  await macroSettings.update('smartAnalysis.macro', true, vscode.ConfigurationTarget.Workspace);
  await new Promise(resolve => setTimeout(resolve, 500)); await updateRelations();
  assert.equal(api.workspace.index.files.has(uncheckedMacroUri.toString()), false, 'enabling Macro respects Include');
  assert.ok(api.workspace.index.files.get(macroUri.toString()).references.some((ref: any) => ref.name === 'changed_target' && ref.expansion), 'included headers supply macro definitions');
  await macroSettings.update('exclude', [...excludedPatterns, 'macro-review.h'], vscode.ConfigurationTarget.Workspace);
  await new Promise(resolve => setTimeout(resolve, 500)); await updateRelations();
  assert.equal(api.workspace.index.files.has(macroHeader.toString()), false, 'Exclude overrides Include for the header');
  assert.equal(api.workspace.index.files.get(macroUri.toString()).references.some((ref: any) => ref.expansion), false, 'excluded headers cannot supply macro definitions');
  await macroSettings.update('exclude', excludedPatterns, vscode.ConfigurationTarget.Workspace);
  await new Promise(resolve => setTimeout(resolve, 500)); await updateRelations();
  await macroSettings.update('include', [], vscode.ConfigurationTarget.Workspace);
  await new Promise(resolve => setTimeout(resolve, 500)); await updateRelations();
  assert.ok(api.workspace.index.files.get(uncheckedMacroUri.toString()).references.some((ref: any) => ref.name === 'changed_target' && ref.expansion), 'empty Include restores expansion for all indexed sources');
  assert.ok(api.workspace.index.files.get(macroUri.toString()).references.some((ref: any) => ref.name === 'changed_target' && ref.expansion), 'restoring the header restores expansion automatically');
  await vscode.workspace.fs.delete(macroHeader);
  await waitFor(() => !api.workspace.sourceFiles.has(macroHeader.toString()), 'the deleted macro header leaves the index');
  // A second watcher event can defer relations again while the first update is running.
  const deletionDeadline = Date.now() + 5000;
  do {
    await updateRelations();
  } while (api.workspace.diagnostics.index.deferredUpdate && Date.now() < deletionDeadline);
  assert.equal(api.workspace.index.files.get(macroUri.toString()).references.some((ref: any) => ref.name === 'changed_target' && ref.expansion),
    false, 'the source index drops the deleted macro expansion');
  await waitFor(() => api.view.state.graph?.root.name === 'macro_run' &&
    !api.view.state.graph.root.children.some((node: any) => node.name === 'changed_target'),
    'deleting the macro header removes the expanded call');
  const pointerUri = vscode.Uri.joinPath(root, 'pointer-review.c');
  const pointerSource = '#define POINTER_CHECK(x) (x)\ntypedef void (*CB)(void);\nvoid pointer_leaf(void){} void pointer_target(void){pointer_leaf();} void pointer_changed(void){}\nstruct ReviewOps{CB run;};struct ReviewOps review_ops={.run=pointer_target};\nvoid pointer_run(void){if(POINTER_CHECK(1))review_ops.run();}\n';
  await vscode.workspace.fs.writeFile(pointerUri, Buffer.from(pointerSource));
  await new Promise(resolve=>setTimeout(resolve,500)); await updateRelations();
  const pointerDocument = await vscode.workspace.openTextDocument(pointerUri);
  const pointerEditor = await vscode.window.showTextDocument(pointerDocument);
  const parsesBeforeCallbackNavigation = api.workspace.diagnostics.index.sourceParses;
  const callbackPosition = pointerDocument.positionAt(pointerSource.indexOf('review_ops.run()') + 'review_ops.'.length);
  pointerEditor.selection = new vscode.Selection(callbackPosition, callbackPosition);
  await api.view.track(pointerEditor, true);
  await waitForCallback(pointerUri);
  assert.deepEqual(api.view.state.callback?.targets.map((s: any) => s.name), ['pointer_target'],
    'selecting a callback member exposes its inferred target');
  for (const enabled of [false, true]) {
    focused = false;
    api.view.setWindowFocused(focused);
    await vscode.workspace.getConfiguration('dynsight').update('smartAnalysis.macro', enabled, vscode.ConfigurationTarget.Workspace);
    await waitFor(() => api.view.state.analyzeCallbacks === enabled, 'callback setting updates while the window is unfocused');
    focused = true;
    api.view.setWindowFocused(focused);
    await updateRelations();
    await api.view.track(pointerEditor, true); await api.view.refresh();
    assert.equal(api.view.state.analyzeCallbacks, enabled);
    assert.equal(!!api.view.state.callback, enabled, 'callback selection follows its independent setting');
    if (!enabled) assert.equal(api.view.state.graph?.root.kind, 'variable', 'off preserves ordinary member navigation');
  }
  assert.ok(api.workspace.diagnostics.index.sourceParses >= parsesBeforeCallbackNavigation);
  const parsesAfterCallbackModeChanges = api.workspace.diagnostics.index.sourceParses;
  assert.equal(api.view.state.context.location.start, pointerSource.indexOf('review_ops.run()'));
  assert.equal(api.view.state.graph, undefined, 'candidate is not silently treated as a certain target');
  await api.view.handleMessage({ type: 'choose', id: 'stale-callback-target' });
  assert.equal(api.view.state.graph, undefined);
  const callbackFile = api.workspace.index.files.get(pointerUri.toString());
  const callbackTargetId = api.view.state.callback.targets[0].id;
  api.workspace.index.remove(pointerUri.toString());
  await api.view.handleMessage({ type: 'choose', id: callbackTargetId });
  api.workspace.index.update(callbackFile);
  await api.view.refresh();
  assert.equal(api.view.state.callback?.targets[0].name, 'pointer_target', 'stale candidate clicks preserve the call-site selection for recovery');
  await api.view.handleMessage({ type: 'choose', id: api.view.state.callback.targets[0].id });
  await waitForRoot('pointer_target');
  assert.equal(api.view.state.callback, undefined);
  await api.view.handleMessage({ type: 'lock' });
  await api.view.track(pointerEditor, true);
  assert.equal(api.view.state.graph.root.name, 'pointer_target', 'pin pauses callback tracking too');
  await api.view.handleMessage({ type: 'lock' });
  assert.equal(api.view.state.callback?.targets[0].name, 'pointer_target', 'unpin resumes callback tracking');
  assert.equal(api.workspace.diagnostics.index.sourceParses, parsesAfterCallbackModeChanges, 'callback navigation reuses the existing index');
  const pointerPosition = pointerDocument.positionAt(pointerSource.indexOf('pointer_run'));
  pointerEditor.selection = new vscode.Selection(pointerPosition,pointerPosition);
  await new Promise(resolve=>setTimeout(resolve,300));
  const inferred = api.view.state.graph.root.children.find((node:any)=>node.name==='pointer_target');
  assert.ok(inferred); assert.equal(inferred.callKind,'inferred'); assert.ok(inferred.ambiguous);
  await api.view.handleMessage({type:'selectNode',key:inferred.key});
  assert.equal(api.view.state.context.location.start,pointerSource.indexOf('pointer_target(void)'));
  assert.equal(api.view.state.graph.root.children.find((node:any)=>node.name==='pointer_target').children[0].name,'pointer_leaf');
  await api.view.handleMessage({type:'preview',key:inferred.key,id:inferred.sites[0].id});
  assert.equal(api.view.state.context.location.start,pointerSource.indexOf('review_ops.run()'));
  const evidenceId=inferred.sites[0].id+':evidence:0';
  await api.view.handleMessage({type:'preview',id:evidenceId});
  assert.equal(api.view.state.context.location.start,inferred.sites[0].inference.evidence[0].location.start);
  assert.equal(vscode.window.activeTextEditor,pointerEditor,'evidence preview preserves the main editor');
  await vscode.workspace.fs.writeFile(pointerUri,Buffer.from(pointerSource.replace('.run=pointer_target','.run=pointer_changed')));
  await new Promise(resolve=>setTimeout(resolve,500)); await updateRelations();
  assert.deepEqual(api.view.state.graph.root.children.map((node:any)=>node.name),['pointer_changed']);
  await vscode.workspace.fs.delete(pointerUri);
  await new Promise(resolve=>setTimeout(resolve,500)); await updateRelations();
  assert.equal(api.workspace.index.symbols().some((symbol:any)=>symbol.name==='pointer_target'),false);
  const shortCircuitUri=vscode.Uri.joinPath(root,'conditional-review.c');
  const shortCircuitSource='typedef void(*CB)(void);void short_circuit_first(void){}void short_circuit_second(void){}void short_circuit_run(int flag){CB cb=short_circuit_first;flag && (cb=short_circuit_second);cb();}';
  await vscode.workspace.fs.writeFile(shortCircuitUri,Buffer.from(shortCircuitSource));
  const shortCircuitDocument=await vscode.workspace.openTextDocument(shortCircuitUri);
  const shortCircuitEditor=await vscode.window.showTextDocument(shortCircuitDocument);
  await new Promise(resolve=>setTimeout(resolve,500));await updateRelations();
  const shortCircuitPosition=shortCircuitDocument.positionAt(shortCircuitSource.indexOf('cb();'));
  shortCircuitEditor.selection=new vscode.Selection(shortCircuitPosition,shortCircuitPosition);
  await api.view.track(shortCircuitEditor,true);
  await waitForCallback(shortCircuitUri);
  assert.deepEqual(api.view.state.callback?.targets.map((symbol:any)=>symbol.name).sort(),['short_circuit_first','short_circuit_second'],'packaged callback selection preserves both short-circuit paths');
  await vscode.workspace.fs.delete(shortCircuitUri);
  await new Promise(resolve=>setTimeout(resolve,500));await updateRelations();
  const registeredUri = vscode.Uri.joinPath(root, 'registered-review.c');
  const registeredSource = 'void registered_target(void){}struct Registered{void(*cb_preprocess)(void);};' +
    'static const struct Registered bbb={.cb_preprocess=registered_target};' +
    'void registered_run(void){const struct Registered *ccc=&bbb;ccc->cb_preprocess();}';
  await vscode.workspace.getConfiguration('dynsight').update('smartAnalysis.macro', false, vscode.ConfigurationTarget.Workspace);
  await vscode.workspace.fs.writeFile(registeredUri, Buffer.from(registeredSource));
  await new Promise(resolve => setTimeout(resolve, 500)); await updateRelations();
  const registeredDocument = await vscode.workspace.openTextDocument(registeredUri);
  const registeredEditor = await vscode.window.showTextDocument(registeredDocument);
  const registeredPosition = registeredDocument.positionAt(registeredSource.indexOf('ccc->cb_preprocess') + 5);
  registeredEditor.selection = new vscode.Selection(registeredPosition, registeredPosition);
  await api.view.track(registeredEditor, true);
  await waitForCallback(registeredUri);
  assert.equal(api.view.state.analyzeCallbacks, false);
  assert.deepEqual(api.view.state.callback?.targets.map((symbol: any) => symbol.name), ['registered_target'], 'static OFF exposes explicit registrations at the actual call site');
  await api.view.handleMessage({ type: 'choose', id: api.view.state.callback.targets[0].id });
  assert.equal(api.view.state.graph.root.name, 'registered_target');
  await vscode.workspace.fs.delete(registeredUri);
  await vscode.workspace.getConfiguration('dynsight').update('smartAnalysis.macro', true, vscode.ConfigurationTarget.Workspace);
  await new Promise(resolve => setTimeout(resolve, 500)); await updateRelations();
  const sparseUri = vscode.Uri.joinPath(root, 'callback-effects.c');
  const sparseSource = 'typedef unsigned int uint32_t;typedef void(*SparseCB)(void);void sparse_target(void){}' +
    'struct Sparse{' + Array.from({length:270},(_,n)=>`uint32_t status${n};`).join('') + 'SparseCB cb;};static struct Sparse sparse __attribute__((section(".data"))),sparse_copy;' +
    'static unsigned char sparse_bytes[1024];void *memcpy(void*,const void*,unsigned long);' +
    'static void sparse_configure(unsigned char*regs){' + Array.from({length:270},(_,n)=>`sparse.status${n}=0;regs[${n}]=0;`).join('') +
    'sparse.cb=sparse_target;memcpy(&sparse_copy,&sparse,sizeof(sparse));}' +
    'void sparse_run(unsigned offset){sparse_configure(&sparse_bytes[offset]);sparse.cb();}' +
    'void sparse_opaque(void*);void sparse_array(void){struct Sparse items[2];sparse_opaque(items);items[0].cb=sparse_target;items[0].cb();}';
  await vscode.workspace.fs.writeFile(sparseUri, Buffer.from(sparseSource));
  await new Promise(resolve=>setTimeout(resolve,500)); await updateRelations();
  const sparseDocument = await vscode.workspace.openTextDocument(sparseUri);
  const sparseEditor = await vscode.window.showTextDocument(sparseDocument);
  await api.view.handleMessage({type:'mode',value:'both'});
  for (const name of ['sparse_run', 'sparse_array']) {
    const position = sparseDocument.positionAt(sparseSource.indexOf(name + '('));
    sparseEditor.selection = new vscode.Selection(position,position); await api.view.track(sparseEditor,true);
    await waitForRoot(name);
    const target = api.view.state.graph.root.children.find((node:any)=>node.name==='sparse_target');
    assert.equal(target.callKind,'inferred');
    assert.ok(target.sites.every((site:any)=>site.inference.incomplete===false));
    assert.equal(api.view.state.callbackDiagnostics.some((detail:any)=>detail.location?.uri===sparseUri.toString()),false);
  }
  const sparseTarget = api.workspace.index.symbols().find((symbol:any)=>symbol.name==='sparse_target');
  const sparseCallers = api.workspace.index.relations(sparseTarget.id,'callers');
  assert.deepEqual(sparseCallers.map((group:any)=>group.name).sort(),['sparse_array','sparse_configure','sparse_run']);
  const registration = sparseCallers.find((group:any)=>group.name==='sparse_configure');
  assert.ok(registration.sites.length > 0);
  assert.ok(registration.sites.every((site:any)=>site.callKind === 'registered' && site.kind !== 'call'));
  await vscode.workspace.fs.delete(sparseUri);
  await new Promise(resolve=>setTimeout(resolve,500)); await updateRelations();
  const limitUri = vscode.Uri.joinPath(root, 'callback-limits.c');
  await vscode.workspace.fs.writeFile(limitUri, Buffer.from('typedef void(*LimitCB)(void);void limit_target(void){}LimitCB data[1100];void limit_update(void){\n' +
    Array.from({length:1030},(_,n)=>`data[${n}]=limit_target;`).join('\n') +
    '\n}void limit_run(void){LimitCB cb=limit_target;cb();}'));
  const waitForLimit = async (expected:boolean) => {
    const deadline=Date.now()+10_000;
    do {
      await updateRelations();
      // Worker idle does not include the file watcher or the View's 70ms refresh timer.
      await api.view.refresh();
      const detail=api.view.state.callbackDiagnostics.find((item:any)=>item.symbol==='limit_update');
      if(api.workspace.sourceFiles.has(limitUri.toString())===expected&&!!detail===expected)return detail;
      await new Promise(resolve=>setTimeout(resolve,50));
    } while(Date.now()<deadline);
    assert.fail(`limit_update diagnostic did not become ${expected?'present':'absent'}: ${api.workspace.status}`);
  };
  const limit = await waitForLimit(true);
  assert.equal(limit.kind,'mutation');
  assert.equal(limit.location.uri,limitUri.toString());
  assert.ok(limit.scopeEvaluations>0);
  assert.ok(api.view.state.issues.some((issue:string)=>/callback-limits.c:\d+ · limit_update: Callback mutation limit/.test(issue)));
  assert.match(api.workspace.status,/Partial index: analysis limits/);
  await vscode.workspace.fs.delete(limitUri);
  await waitForLimit(false);
  assert.equal(api.view.state.callbackDiagnostics.some((detail:any)=>detail.symbol==='limit_update'),false,'deleted limits must not persist in the view');
  const layoutUri = vscode.Uri.joinPath(root, 'layout-review.c');
  const layoutSource = 'void layout_leaf(void){} void layout_a(void){layout_leaf();} void layout_z(void){} void layout_pivot(void){layout_z();layout_a();layout_z();} void layout_entry(void){layout_pivot();}';
  await vscode.workspace.fs.writeFile(layoutUri, Buffer.from(layoutSource));
  await new Promise(resolve => setTimeout(resolve, 500)); await updateRelations();
  const layoutDocument = await vscode.workspace.openTextDocument(layoutUri);
  const layoutEditor = await vscode.window.showTextDocument(layoutDocument);
  const layoutPosition = layoutDocument.positionAt(layoutSource.indexOf('layout_pivot(void)'));
  layoutEditor.selection = new vscode.Selection(layoutPosition, layoutPosition);
  await api.view.track(layoutEditor, true);
  await waitForRoot('layout_pivot');
  await api.view.handleMessage({ type: 'mode', value: 'both' });
  await api.view.handleMessage({ type: 'depth', value: 1 });
  assert.equal(api.view.state.graph.root.name, 'layout_pivot');
  assert.deepEqual(api.view.state.graph.root.children.map((node: any) => node.name), ['layout_a', 'layout_z']);
  assert.deepEqual(api.view.state.graph.callers.map((node: any) => node.name), ['layout_entry']);
  const incoming = api.view.state.graph.callers[0];
  await api.view.handleMessage({ type: 'selectNode', key: incoming.key });
  assert.equal(api.view.state.context.location.start, layoutSource.indexOf('layout_pivot();'));
  assert.equal(api.view.state.graph.root.name, 'layout_pivot');
  const originalAnalysis = api.workspace.index.files.get(layoutUri.toString());
  await vscode.workspace.getConfiguration('dynsight').update('calleeSort', 'source', vscode.ConfigurationTarget.Workspace);
  await waitFor(() => api.view.state.graph?.root.children[0]?.name === 'layout_z', 'source order arrives from the engine');
  assert.deepEqual(api.view.state.graph.root.children.map((node: any) => node.name), ['layout_z', 'layout_a']);
  assert.equal(vscode.workspace.getConfiguration('dynsight').inspect('calleeSort')!.workspaceValue, 'source');
  for (const layout of ['combined-keep-left-sidebar', 'combined-center', 'combined-keep-right-sidebar', 'combined-full-width']) {
    await vscode.workspace.getConfiguration('dynsight').update('contextLayout', layout, vscode.ConfigurationTarget.Workspace);
    await api.view.panelLayout;
    assert.equal(api.view.state.contextLayout, layout);
    assert.equal(api.workspace.index.files.get(layoutUri.toString()), originalAnalysis, 'native panel alignment reuses analysis');
  }
  const originalGraph = api.view.state.graph, originalPreview = api.view.state.context;
  await vscode.workspace.getConfiguration('dynsight').update('callGraphDirection', 'callees-left', vscode.ConfigurationTarget.Workspace);
  assert.equal(api.view.state.callGraphDirection, 'callees-left');
  assert.equal(api.view.state.graph, originalGraph, 'orientation does not query or rebuild graph data');
  assert.equal(api.view.state.context, originalPreview, 'orientation preserves preview selection');
  assert.equal(vscode.workspace.getConfiguration('dynsight').inspect('callGraphDirection')!.workspaceValue, 'callees-left');
  await vscode.workspace.getConfiguration('dynsight').update('contextLayout', 'separate', vscode.ConfigurationTarget.Workspace);
  assert.equal(api.view.state.contextLayout, 'separate');
  assert.equal(vscode.workspace.getConfiguration('dynsight').inspect('contextLayout')!.workspaceValue, 'separate');
  for (let attempt = 0; attempt < 50 && !api.view.contextView; attempt++) await new Promise(resolve => setTimeout(resolve, 50));
  assert.ok(api.view.contextView, 'separate native Context view resolves in the Extension Host');
  assert.ok(api.view.contextView.webview.html.includes('data-view="context"'));
  assert.equal(api.workspace.index.files.get(layoutUri.toString()), originalAnalysis, 'layout and sorting reuse the existing index');
  await api.view.handleMessage({ type: 'navigateContext', uri: layoutUri.toString(), line: 0,
    column: layoutSource.indexOf('layout_a(void)'), text: layoutSource });
  const layoutTarget = layoutDocument.positionAt(layoutSource.indexOf('layout_a(void)'));
  await waitFor(() => {
    const editor = vscode.window.activeTextEditor;
    return editor?.document === layoutDocument && editor.selection.active.isEqual(layoutTarget);
  }, 'the separate Context view moves the editor selection to layout_a');
  await waitForRoot('layout_a');
  await vscode.workspace.getConfiguration('dynsight').update('contextLayout', 'combined', vscode.ConfigurationTarget.Workspace);
  await vscode.workspace.getConfiguration('dynsight').update('callGraphDirection', 'callers-left', vscode.ConfigurationTarget.Workspace);
  assert.equal(api.view.state.callGraphDirection, 'callers-left');
  assert.equal(api.view.state.contextLayout, 'combined');
  await vscode.workspace.getConfiguration('dynsight').update('calleeSort', 'name', vscode.ConfigurationTarget.Workspace);
  assert.equal(api.view.state.calleeSort, 'name', 'Settings changes synchronize the controller');
  const beforeSettings = vscode.window.tabGroups.activeTabGroup.activeTab?.label;
  let settingsError: unknown;
  void vscode.commands.executeCommand('dynsight.openSettings').then(undefined, error => { settingsError = error; });
  await waitFor(() => {
    const active = vscode.window.tabGroups.activeTabGroup.activeTab;
    return !!settingsError || !!active && active.label !== beforeSettings;
  }, 'the native Settings editor opens');
  if (settingsError) throw settingsError;
  await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
  await vscode.commands.executeCommand('dynsight.explorer.focus');
  api.view.setWindowFocused(true);
  await waitFor(() => api.workspace.foreground, 'returning from Settings resumes Dynsight analysis');
  await api.view.handleMessage({ type: 'mode', value: 'references' });
  await vscode.workspace.fs.delete(layoutUri);
  const argumentsUri = vscode.Uri.joinPath(root, 'function-arguments.c');
  const argumentsSource = 'typedef void (*CB)(void);\nvoid arg_leaf(void){}\nvoid arg_target(void){arg_leaf();}\nvoid arg_changed(void){}\nint arg_svc(CB cb);\nvoid arg_origin(void){arg_svc(arg_target);}\n';
  await vscode.workspace.fs.writeFile(argumentsUri, Buffer.from(argumentsSource));
  await new Promise(resolve => setTimeout(resolve, 500)); await updateRelations();
  const argumentsDocument = await vscode.workspace.openTextDocument(argumentsUri);
  const argumentsEditor = await vscode.window.showTextDocument(argumentsDocument);
  const selectArgumentSymbol = async (name: string) => {
    const pos = argumentsDocument.positionAt(argumentsSource.indexOf(name + '(void)'));
    argumentsEditor.selection = new vscode.Selection(pos, pos); await api.view.track(argumentsEditor, true);
    await waitForRoot(name);
  };
  await selectArgumentSymbol('arg_target'); await api.view.handleMessage({ type: 'mode', value: 'callers' });
  await api.view.handleMessage({ type: 'depth', value: 1 });
  assert.equal(api.view.state.includeFunctionArguments, false);
  assert.deepEqual(api.view.state.graph.root.children, []);
  const argumentAnalysis = api.workspace.index.files.get(argumentsUri.toString());
  await vscode.workspace.getConfiguration('dynsight').update('includeFunctionArguments', true, vscode.ConfigurationTarget.Workspace);
  await api.view.refresh();
  assert.equal(api.view.state.graph.root.name, 'arg_target');
  assert.equal(api.workspace.index.files.get(argumentsUri.toString()), argumentAnalysis, 'argument option reuses the index');
  const originArgument = api.view.state.graph.root.children.find((node: any) => node.name === 'arg_origin');
  assert.ok(originArgument); assert.ok(originArgument.sites[0].argument);
  await api.view.handleMessage({ type: 'selectNode', key: originArgument.key });
  const argumentOffset = argumentsSource.indexOf('arg_target);');
  assert.equal(api.view.state.context.location.start, argumentOffset, 'incoming argument previews the original argument');
  await api.view.handleMessage({ type: 'open', id: originArgument.sites[0].id });
  assert.equal(argumentsDocument.offsetAt(vscode.window.activeTextEditor!.selection.start), argumentOffset);
  await selectArgumentSymbol('arg_origin'); await api.view.handleMessage({ type: 'mode', value: 'callees' });
  assert.deepEqual(api.view.state.graph.root.children.map((node: any) => node.name), ['arg_svc', 'arg_target']);
  const outgoingArgument = api.view.state.graph.root.children.find((node: any) => node.name === 'arg_target');
  await api.view.handleMessage({ type: 'selectNode', key: outgoingArgument.key });
  assert.equal(api.view.state.context.location.start, argumentOffset);
  assert.deepEqual(api.view.state.graph.root.children.find((node: any) => node.name === 'arg_target').children.map((node: any) => node.name), ['arg_leaf']);
  await vscode.workspace.getConfiguration('dynsight').update('includeFunctionArguments', false, vscode.ConfigurationTarget.Workspace);
  await api.view.refresh();
  assert.deepEqual(api.view.state.graph.root.children.map((node: any) => node.name), ['arg_svc']);
  assert.equal(api.workspace.index.files.get(argumentsUri.toString()), argumentAnalysis);
  await vscode.workspace.fs.delete(argumentsUri);
  await new Promise(resolve => setTimeout(resolve, 500)); await updateRelations();
  assert.equal(api.workspace.index.files.has(argumentsUri.toString()), false);
  const failedWorker = api.workspace.worker, originalRequest = api.workspace.request;
  let injectedWorkerFailure = false;
  api.workspace.request = function(message: any) {
    const request = originalRequest.call(this, message);
    if (message.type === 'derive' && !injectedWorkerFailure) {
      injectedWorkerFailure = true;
      const error = Object.assign(new Error('Worker terminated due to reaching memory limit: JS heap out of memory'), { code: 'ERR_WORKER_OUT_OF_MEMORY' });
      failedWorker.emit('error', error);
      void failedWorker.terminate();
    }
    return request;
  };
  try { await api.workspace.reindex(); } finally { api.workspace.request = originalRequest; }
  assert.ok(injectedWorkerFailure);
  assert.match(api.workspace.status, /memory/i, 'a fatal Worker failure must not be overwritten with Index ready');
  assert.ok(api.workspace.failures.has('worker'), 'the fatal Worker failure remains visible in Analysis notices');
  assert.ok(api.workspace.diagnostics.worker, 'preserve the last measurement when the Worker stops');
  assert.match(api.workspace.diagnostics.workerError, /memory/i);
  assert.match(api.workspace.diagnostics.workerError, /ERR_WORKER_OUT_OF_MEMORY/);
  await api.workspace.reindex(); await api.workspace.whenIdle();
  assert.notEqual(api.workspace.worker, failedWorker, 'Rebuild index replaces a failed Worker');
  assert.equal(api.workspace.status, 'Index ready');
  assert.equal(api.workspace.failures.has('worker'), false);
  assert.equal(api.workspace.diagnostics.workerError, undefined, 'fresh Worker clears the stopped state');
  assert.ok(api.workspace.index.files.size > 90, 'rebuilding after Worker failure restores the index');
  const limitedWorker = api.workspace.worker;
  let injectedMemoryNotice = false;
  const injectMemoryNotice = (message: RelationTransfer) => {
    if (message.type !== 'derived-file' || injectedMemoryNotice) return;
    injectedMemoryNotice = true;
    message.file.issues.push('Macro analysis memory budget reached; results may be incomplete.');
  };
  limitedWorker.prependListener('message', injectMemoryNotice);
  try { await api.workspace.reindex(); } finally { limitedWorker.off('message', injectMemoryNotice); }
  assert.ok(injectedMemoryNotice);
  assert.match(api.workspace.status, /^Partial index: memory budget/);
  await api.workspace.reindex(); await api.workspace.whenIdle();
  assert.notEqual(api.workspace.worker, limitedWorker, 'rebuilding a memory-limited index releases the old Worker');
  assert.equal(api.workspace.status, 'Index ready');
  assert.ok((await vscode.commands.getCommands()).includes('dynsight.reportIssue'), 'issue report command registered');
  const reportGraph = api.view.state.graph, reportRequest = api.workspace.request;
  const savedClipboard = await vscode.env.clipboard.readText();
  api.workspace.request = () => { throw new Error('Reporting must not request Worker analysis'); };
  api.workspace.workerError = new Error('ERR_WORKER_OUT_OF_MEMORY PRIVATE_ERROR_PATH');
  let reportDocument: vscode.TextDocument | undefined;
  try { reportDocument = await vscode.commands.executeCommand<vscode.TextDocument>('dynsight.reportIssue'); }
  finally { api.workspace.request = reportRequest; api.workspace.workerError = undefined; }
  assert.ok(reportDocument);
  assert.equal(reportDocument.languageId, 'markdown');
  assert.equal(reportDocument.isUntitled, true);
  const report = reportDocument.getText();
  assert.match(report, /worker-out-of-memory/);
  assert.match(report, /Reproduction steps/);
  assert.match(report, /Previous runs and recent activity/);
  assert.match(report, /Host log excerpts/);
  assert.match(report, /"event":"(?:activation|analysis-state|sample|report-request)"/);
  assert.doesNotMatch(report, /Diagnostic history unavailable/);
  assert.ok(report.includes(ext.packageJSON.version));
  assert.doesNotMatch(report, /PRIVATE_ERROR_PATH|check_fault|control\.c|Polyspace/);
  assert.equal(api.view.state.graph, reportGraph, 'report preview preserves the relation graph');
  assert.equal(await vscode.env.clipboard.readText(), savedClipboard, 'preview does not touch the clipboard');
  const buildSourceUri=vscode.Uri.joinPath(root,'native-build-context.c'),makeUri=vscode.Uri.joinPath(root,'Makefile');
  const buildSource='typedef void(*CB)(void);void native_first(void){}void native_second(void){}\n#if MODE==1\nCB native_cb=native_first;\n#else\nCB native_cb=native_second;\n#endif\nvoid native_run(void){native_cb();}';
  await vscode.workspace.getConfiguration('dynsight').update('skipInactive',true,vscode.ConfigurationTarget.Workspace);
  await vscode.workspace.fs.writeFile(buildSourceUri,Buffer.from(buildSource));
  const makeText=(mode:number)=>`MODE=${mode}\nifeq "$(MODE)" "1"\nCC=gcc\nelse\nCC=dcc\nendif\ndefine FLAGS_${mode}\n$(foreach key,MODE,-D$(key)=${mode})\nendef\nOBJS := $(addprefix objects/,native.o)\nall: $(OBJS)\n$(OBJS): CFLAGS := $(FLAGS_$(MODE))\nobjects/native.o: native-build-context.c\n\t$(CC) $(CFLAGS) -c $< -o $@\n`;
  await vscode.workspace.fs.writeFile(makeUri,Buffer.from(makeText(1)));
  await new Promise(resolve=>setTimeout(resolve,500));await api.workspace.whenIdle();
  await vscode.commands.executeCommand('dynsight.refreshBuildConfiguration');
  const buildPicker=vscode.commands.executeCommand('dynsight.selectBuildConfiguration');
  await new Promise(resolve=>setTimeout(resolve,300));await vscode.commands.executeCommand('workbench.action.acceptSelectedQuickOpenItem');await buildPicker;
  await api.workspace.whenIdle();
  assert.equal(api.workspace.buildProfile.units[0].sourceUri,buildSourceUri.toString(),'native build picker applies the Make source command');
  assert.equal(api.workspace.callbackIndexes.length,2);
  assert.ok(api.workspace.callbackIndexes.includes(api.workspace.indexFor(pointerUri.toString())),
    'AI retains the basic callback index used by files outside the selected compile projection');
  const buildDocument=await vscode.workspace.openTextDocument(buildSourceUri),buildEditor=await vscode.window.showTextDocument(buildDocument);
  const buildPosition=buildDocument.positionAt(buildSource.lastIndexOf('native_cb();')+2);
  buildEditor.selection=new vscode.Selection(buildPosition,buildPosition);api.view.state.locked=false;await api.view.track(buildEditor,true);
  await waitForCallback(buildSourceUri);
  assert.deepEqual(api.view.state.callback.targets.map((target:any)=>target.name),['native_first']);
  assert.equal(api.view.state.context.location.uri,buildSourceUri.toString(),'Context uses the original source URI');
  const sourceParses=api.workspace.diagnostics.index.sourceParses;
  await vscode.workspace.fs.writeFile(makeUri,Buffer.from(makeText(2)));
  await vscode.commands.executeCommand('dynsight.refreshBuildConfiguration');await api.workspace.whenIdle();
  await api.view.track(buildEditor,true);await api.view.refresh();
  assert.equal(api.workspace.buildProfile.units[0].compiler,'diab');
  assert.equal(api.workspace.buildProfile.units[0].status,'resolved');
  assert.deepEqual(api.workspace.index.callbackAt(buildSourceUri.toString(),buildSource.lastIndexOf('native_cb();')+2).targets.map((target:any)=>target.name),['native_second']);
  assert.equal(api.workspace.diagnostics.index.sourceParses,sourceParses,'Make options refresh reuses the generic source parse');
  const slotUri = vscode.Uri.joinPath(root, 'saved-slots.c');
  const slotSource = 'void slot_D(void){}\nvoid slot_C(void){slot_D();}\nvoid slot_B(void){slot_C();}\nvoid slot_SideLeaf(void){}\nvoid slot_Side(void){slot_SideLeaf();}\nvoid slot_A(void){slot_B();slot_Side();}\n';
  await vscode.workspace.fs.writeFile(slotUri, Buffer.from(slotSource));
  await waitFor(() => api.workspace.sourceFiles.has(slotUri.toString()), 'saved slots source is indexed');
  await updateRelations();
  const slotDocument = await vscode.workspace.openTextDocument(slotUri), slotEditor = await vscode.window.showTextDocument(slotDocument);
  const slotPosition = slotDocument.positionAt(slotSource.indexOf('slot_A('));
  slotEditor.selection = new vscode.Selection(slotPosition, slotPosition);
  api.view.state.locked = false; await api.view.track(slotEditor, true);
  await waitForRoot('slot_A');
  await api.view.handleMessage({ type: 'mode', value: 'callees' });
  await api.view.handleMessage({ type: 'depth', value: 1 });
  await api.view.handleMessage({ type: 'selectNode', key: api.view.state.graph.root.children.find((node: any) => node.name === 'slot_Side').key });
  const slotInitial = JSON.stringify(api.view.state.graph);
  const savedSlotKey = api.view.state.graph.root.children.find((node: any) => node.name === 'slot_B').key;
  await api.view.handleMessage({ type: 'selectNode', key: savedSlotKey });
  const slotAfterB = JSON.stringify(api.view.state.graph);
  await api.view.handleMessage({ type: 'selectNode', key: api.view.state.graph.root.children[0].children.find((node: any) => node.name === 'slot_C').key });
  const slotExpanded = JSON.stringify(api.view.state.graph);
  const slotContext = JSON.stringify(api.view.state.context);
  await api.view.handleMessage({ type: 'saveSlot', slot: 0, key: savedSlotKey });
  await api.view.handleMessage({ type: 'lockSlot', slot: 0, locked: true });
  await api.view.handleMessage({ type: 'clearSlot', slot: 0 });
  assert.equal(api.view.state.slots[0].name, 'slot_B', 'native lock protects the slot');
  await api.view.handleMessage({ type: 'collapse', key: api.view.state.graph.root.children[0].key });
  await api.view.handleMessage({ type: 'back' });
  assert.equal(JSON.stringify(api.view.state.graph), slotExpanded, 'native undo restores a collapsed branch');
  await api.view.handleMessage({ type: 'back' }); assert.equal(JSON.stringify(api.view.state.graph), slotAfterB);
  assert.equal(JSON.stringify(api.view.state.context), slotContext, 'native undo keeps the currently selected function preview');
  await api.view.handleMessage({ type: 'back' }); assert.equal(JSON.stringify(api.view.state.graph), slotInitial);
  assert.equal(JSON.stringify(api.view.state.context), slotContext, 'native undo keeps Context when its branch disappears');
  await vscode.window.showTextDocument(buildDocument); await api.view.track(buildEditor, true);
  await api.view.handleMessage({ type: 'recallSlot', slot: 0 });
  assert.equal(JSON.stringify(api.view.state.graph), slotExpanded, 'native recall restores saved expansions');
  assert.equal(api.view.state.locked, false, 'native recall preserves Following Selection');
  assert.equal(vscode.window.activeTextEditor!.document.uri.toString(), slotUri.toString());
  assert.ok(vscode.window.activeTextEditor!.selection.start.isEqual(slotDocument.positionAt(slotSource.indexOf('slot_B('))), 'native recall opens the saved target definition');
  assert.equal(api.view.state.context.location.uri, slotUri.toString());
  assert.equal(api.view.state.context.label, 'slot_B'); assert.equal(api.view.selectedNodeKey, savedSlotKey);
  assert.equal(api.view.state.canGoBack, false, 'recall begins a new expansion history');
  await new Promise(resolve => setTimeout(resolve, 250));
  assert.equal(JSON.stringify(api.view.state.graph), slotExpanded, 'delayed source events preserve the full recalled tree');
  const leafPosition = slotDocument.positionAt(slotSource.indexOf('slot_D('));
  vscode.window.activeTextEditor!.selection = new vscode.Selection(leafPosition, leafPosition);
  await waitFor(() => api.view.state.graph?.root.name === 'slot_D', 'following still tracks editor selections after recall');
  await api.view.handleMessage({ type: 'pinNode', key: 'root' });
  await api.view.handleMessage({ type: 'recallSlot', slot: 0 });
  assert.equal(api.view.state.locked, true, 'native recall also retains an existing pin');
  assert.equal(JSON.stringify(api.view.state.graph), slotExpanded);
  const reloadedSlots = new RelationView(api.workspace, ext.extensionUri, undefined, api.view.storage);
  try {
    assert.equal(reloadedSlots.state.slots[0].locked, true, 'native Memento retains locks');
    await reloadedSlots.handleMessage({ type: 'recallSlot', slot: 0 });
    assert.equal(JSON.stringify(reloadedSlots.state.graph), slotExpanded, 'reloaded view restores persisted branches');
    assert.equal(reloadedSlots.state.context!.label, 'slot_B');
  } finally { reloadedSlots.dispose(); }
  const savedHeader = vscode.Uri.joinPath(root, 'saved-shared.h');
  const savedAlpha = vscode.Uri.joinPath(root, 'saved-alpha.c'), savedBeta = vscode.Uri.joinPath(root, 'saved-beta.c');
  await vscode.workspace.fs.writeFile(savedHeader, Buffer.from('typedef void(*SaveCB)(void);\n#define SAVE_JOIN(a,b) a##b\n'));
  await vscode.workspace.fs.writeFile(savedAlpha, Buffer.from('#include "saved-shared.h"\nstatic void save_alpha_target(void){}void saved_alpha(void){SaveCB cb=SAVE_JOIN(save_alpha,_target);cb();int n=1;}'));
  await vscode.workspace.fs.writeFile(savedBeta, Buffer.from('#include "saved-shared.h"\nstatic void save_beta_target(void){}void saved_beta(void){SaveCB cb=save_beta_target;cb();}'));
  await new Promise(resolve => setTimeout(resolve, 500)); await api.workspace.whenIdle();
  await api.workspace.resumeAnalysis(); await api.workspace.whenIdle();
  const savedDocument = await vscode.workspace.openTextDocument(savedAlpha), savedEditor = await vscode.window.showTextDocument(savedDocument);
  const savedBefore = api.workspace.diagnostics.index, untouchedBeta = api.workspace.sourceFiles.get(savedBeta.toString());
  const savedOffset = savedDocument.getText().indexOf('n=1') + 2;
  await savedEditor.edit(edit => edit.replace(new vscode.Range(savedDocument.positionAt(savedOffset), savedDocument.positionAt(savedOffset + 1)), '2'));
  await api.workspace.whenIdle();
  assert.equal(api.workspace.diagnostics.index.relationPasses, savedBefore.relationPasses);
  const savedProgress: any[] = [], savedWorker = api.workspace.worker;
  // relationPasses counts attempts. A late file notification can invalidate an in-flight attempt.
  const interrupted = new Set<number>();
  const saveEvents = api.workspace.sourceChanged.event((kind: string) => {
    const index = api.workspace.diagnostics.index;
    if (kind === 'file-change' && index.callbackAnalysis.running) interrupted.add(index.relationPasses);
  });
  const collectSavedProgress = (message: any) => { if (message.type === 'callback-progress') savedProgress.push(message.progress); };
  savedWorker.on('message', collectSavedProgress);
  try {
    await savedDocument.save(); await new Promise(resolve => setTimeout(resolve, 300)); await api.workspace.whenIdle();
    await waitFor(() => api.workspace.diagnostics.index.detailedCurrent, 'native save updates relations automatically after idle', 10_000);
    await api.workspace.whenIdle();
    assert.equal(api.workspace.diagnostics.index.deferredUpdate, undefined);
  }
  finally { saveEvents.dispose(); savedWorker.off('message', collectSavedProgress); }
  const savedAfter = api.workspace.diagnostics.index;
  assert.equal(savedAfter.sourceParses, savedBefore.sourceParses + 1);
  assert.equal(savedAfter.detailedCurrent, true, 'the saved revision has current relations');
  interrupted.delete(savedAfter.relationPasses);
  assert.equal(savedAfter.relationPasses, savedBefore.relationPasses + 1 + interrupted.size);
  assert.equal(api.workspace.sourceFiles.get(savedBeta.toString()), untouchedBeta, 'save retains the unrelated shared-header consumer');
  assert.ok(savedProgress.length && savedProgress.every(progress => progress.functionsTotal <= 2), 'native save analyzes only the changed file and its header context');
  assert.equal(savedProgress.some(progress => /saved_beta|save_beta_target/.test(progress.symbol ?? '')), false);
  console.log('Incremental native save passed: one source parse, two related functions, unrelated shared-header consumer retained');
  // Use the actual VS Code filesystem, document events and MAP watcher.
  const mapOutput = vscode.Uri.joinPath(root, 'map-fixture');
  const writeArtifact = (file: string, data: string) => vscode.workspace.fs.writeFile(vscode.Uri.joinPath(mapOutput, file), Buffer.from(data));
  const makePath = (file: vscode.Uri) => file.fsPath.replace(/\\/g,'/').replace(/ /g,'\\ ');
  await vscode.workspace.fs.createDirectory(mapOutput);
  await writeArtifact('alpha.d', 'map-fixture/alpha.o: ' + makePath(savedAlpha) + ' ' + makePath(savedHeader));
  await writeArtifact('beta.d', 'map-fixture/beta.o: ' + makePath(savedBeta) + ' ' + makePath(savedHeader));
  await writeArtifact('demo.map', [
    'Linker script and memory map', 'LOAD map-fixture/alpha.o', 'LOAD map-fixture/beta.o',
    ' .text 0x1000 0x10 map-fixture/alpha.o', ' 0x1000 saved_alpha', 'OUTPUT(map-fixture/demo elf32-littlearm)'
  ].join('\n'));
  await api.view.linkMaps.scan();
  await waitFor(() => api.workspace.isBuildDependency(savedHeader.toString()), 'the MAP confirms the header');
  assert.ok(api.workspace.isLinkedSource(savedAlpha.toString()));
  assert.ok(api.workspace.isBuildDependency(savedBeta.toString()));
  assert.equal(api.workspace.isLinkedSource(savedBeta.toString()), false);
  const headerEditor = await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(savedHeader));
  await api.view.track(headerEditor);
  await waitFor(() => api.view.state.status.includes('Build input via MAP + .d'), 'header evidence reaches the editor');
  await headerEditor.edit(edit => edit.insert(new vscode.Position(0,0), '/* unsaved */\n'));
  await waitFor(() => !api.workspace.isBuildDependency(savedHeader.toString()), 'unsaved header loses membership');
  await vscode.commands.executeCommand('workbench.action.files.revert');
  await waitFor(() => api.workspace.isBuildDependency(savedHeader.toString()), 'reverting the header restores membership');
  await vscode.workspace.fs.delete(vscode.Uri.joinPath(mapOutput, 'demo.map'));
  await waitFor(() => !api.workspace.isBuildDependency(savedBeta.toString()), 'removing the MAP revokes input evidence');
  await updateRelations();
  console.log('Native MAP input, header edit, revert and removal passed');
  if(process.env.DYNSIGHT_AI_SETUP_TEST==='1') {
    const config=vscode.workspace.getConfiguration('dynsight');
    const currentConfig=()=>vscode.workspace.getConfiguration('dynsight');
    const originalInclude=config.inspect<string[]>('include')?.workspaceValue;
    await config.update('smartAnalysis.ai',false,vscode.ConfigurationTarget.Workspace);
    await config.update('include',['no-such-folder/**'],vscode.ConfigurationTarget.Workspace);
    await api.workspace.whenIdle();
    await waitFor(()=>api.workspace.callbackIndexes.every((index:any)=>index.files.size===0),'all callback indexes are empty before enabling AI');
    async function drivePicker(done:()=>boolean,next=false,cancel=false) {
      const deadline=Date.now()+30_000;
      while(!done()&&Date.now()<deadline) {
        await new Promise(resolve=>setTimeout(resolve,150));
        if(cancel)await vscode.commands.executeCommand('workbench.action.closeQuickOpen');
        else {
          if(next)await vscode.commands.executeCommand('workbench.action.quickOpenSelectNext');
          await vscode.commands.executeCommand('workbench.action.acceptSelectedQuickOpenItem');
        }
      }
      assert.ok(done(),'native AI picker did not finish');
    }
    let chosen:any;
    const configured=vscode.commands.executeCommand('dynsight.configureAi').then(value=>{chosen=value;});
    await drivePicker(()=>!!chosen);await configured;
    assert.equal(chosen.provider,'codex');assert.equal(chosen.modelId,'');assert.equal(chosen.modelLabel,'Default model');
    assert.equal(currentConfig().get('smartAnalysis.ai'),false,'choosing via the link does not enable source transmission');
    await config.update('smartAnalysis.ai',true,vscode.ConfigurationTarget.Workspace);
    await drivePicker(()=>!!api.workspace.copilotDiagnostics?.model&&api.workspace.copilotDiagnostics.model!=='Default model',true);
    const model=api.workspace.copilotDiagnostics.model;
    assert.equal(api.workspace.copilotDiagnostics.provider,'Codex');assert.equal(api.workspace.copilotDiagnostics.requests,0,'catalog lookup and empty scope send no inference prompts');
    await config.update('smartAnalysis.ai',false,vscode.ConfigurationTarget.Workspace);
    await config.update('smartAnalysis.ai',true,vscode.ConfigurationTarget.Workspace);
    await drivePicker(()=>currentConfig().get('smartAnalysis.ai')===false,false,true);
    assert.equal(api.workspace.copilotDiagnostics.model,model,'cancelled setup keeps the completed selection');
    await config.update('smartAnalysis.ai',undefined,vscode.ConfigurationTarget.Workspace);
    await config.update('smartAnalysis.ai',true,vscode.ConfigurationTarget.Global);
    await drivePicker(()=>currentConfig().inspect<boolean>('smartAnalysis.ai')?.globalValue===false,false,true);
    assert.equal(currentConfig().inspect('smartAnalysis.ai')?.workspaceValue,undefined,'cancelling a User checkbox does not leave a hidden workspace override');
    assert.equal(currentConfig().get('smartAnalysis.ai'),false);
    assert.equal(api.workspace.copilotDiagnostics.requests,0,'AI setup sends no inference requests');
    await config.update('include',originalInclude,vscode.ConfigurationTarget.Workspace);
    await waitFor(()=>api.workspace.sourceFiles.has(savedAlpha.toString()),'restoring Include restores indexed sources');
    await updateRelations();
    console.log('Native AI setup passed: two real pickers, default/live-catalog model choice, checkbox enable/cancel, zero inference requests');
  }
  focusListener.dispose();
  const foregroundUri = vscode.Uri.joinPath(root, 'foreground-check.c'), worker = api.workspace.worker;
  const beforeForeground = api.workspace.diagnostics.index;
  api.view.setWindowFocused(false);
  assert.equal(api.workspace.foreground, false, 'losing window focus pauses the visible Dynsight panel');
  api.view.setWindowFocused(true);
  assert.equal(api.workspace.foreground, true, 'window focus resumes the visible Dynsight panel');
  await vscode.commands.executeCommand('workbench.action.terminal.focus');
  await waitFor(() => !api.workspace.foreground, 'switching to Terminal suspends the opened Dynsight panel');
  await vscode.workspace.fs.writeFile(foregroundUri, Buffer.from('void foreground_check(void){}'));
  await waitFor(() => api.workspace.deferredSources.has(foregroundUri.toString()), 'the hidden panel records changes without parsing');
  assert.equal(api.workspace.diagnostics.index.sourceParses, beforeForeground.sourceParses);
  assert.equal(api.workspace.index.files.has(foregroundUri.toString()), false);
  await vscode.commands.executeCommand('dynsight.explorer.focus');
  await waitFor(() => api.workspace.index.files.has(foregroundUri.toString()), 'the pending source is parsed on return to Dynsight');
  assert.equal(api.workspace.worker, worker);
  assert.equal(api.workspace.diagnostics.index.rebuildCount, beforeForeground.rebuildCount);
  await vscode.workspace.fs.delete(foregroundUri);
  await waitFor(() => !api.workspace.index.files.has(foregroundUri.toString()), 'the temporary source is removed from the saved index');
  await api.workspace.resumeAnalysis();
  console.log('Native foreground tab suspension and warm resume passed');
  await vscode.commands.executeCommand('workbench.action.terminal.focus');
  await waitFor(() => !api.view.webview?.visible && !api.workspace.foreground, 'hide Dynsight before a command Rebuild');
  const beforeBackground = api.workspace.diagnostics.index.rebuildCount;
  let backgroundProgress = false, panelReopened = false;
  const background = api.workspace.changed.event(() => {
    panelReopened ||= !!api.view.webview?.visible;
    backgroundProgress ||= !!api.workspace.indexProgress && !api.workspace.foreground;
  });
  try {
    await Promise.all([vscode.commands.executeCommand('dynsight.reindex'), vscode.commands.executeCommand('dynsight.reindex')]);
  } finally { background.dispose(); }
  assert.equal(panelReopened, false, 'the command leaves the panel hidden');
  assert.equal(backgroundProgress, true, 'a hidden command reports active index progress');
  assert.equal(api.workspace.analysisRunnable, false, 'the background job releases the engine after saving');
  assert.equal(api.workspace.diagnostics.index.rebuildCount, beforeBackground + 1, 'identical native commands share a Rebuild');
  assert.equal(api.workspace.diagnostics.index.cache.saved, api.workspace.sourceFiles.size);
  console.log('Native hidden Rebuild command, duplicate requests and cache publication passed');
  const output = process.env.C_RELATION_TEST_OUTPUT!;
  await mkdir(path.dirname(output), { recursive: true });
  await writeFile(path.join(path.dirname(output), 'diagnostic-report.md'), report);
  await writeFile(process.env.DYNSIGHT_ENGINE_PID_OUTPUT!, String(worker.pid));
  await writeFile(output, JSON.stringify({ passed: true, functionArguments: true, memberSyntax: true, boundedIncludeTraversal: true, partialFunctionArguments: true, workerRecovery: true, checks: ['cast, returned, anonymous and initialized member navigation', 'workspace-persistent sorting, layout and direction preferences', 'native Settings entry point, separate Context registration and shared navigation', 'dual-direction call-site preview and index reuse', 'Context source navigation and relation reroot', 'Context cross-file variable navigation', 'Context lock and stale-message checks', 'selected identifier tracking', 'selection retry after indexing', 'unlock follows latest editor', 'same-symbol graph reuse', 'variable selection and access filters', 'variable actual-site preview preserves editor', 'variable access filter validation', 'variable uses continue into caller tree', 'activation', '93-file index completion', 'indexing does not open documents', 'WASM worker', 'click tracking', 'variable icon data', 'call sites', 'Context preserves editor', 'mode/depth/expand/collapse', 'locked root', 'explicit source open', 'invalid message target', '#if0 setting reindex', 'unsaved buffer', 'file create/delete', 'ambiguous symbol clears stale graph and Context', 'candidate selection'] }, null, 2));
  console.log('Dynsight extension integration checks passed');
}
