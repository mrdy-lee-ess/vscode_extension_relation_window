import * as vscode from 'vscode';
import assert from 'node:assert/strict';

export async function run() {
  const ext = vscode.extensions.getExtension('dylee.dynsight')!;
  await ext.activate();
  const api = await vscode.commands.executeCommand<any>('dynsight.test.getInternals');
  api.view.setWindowFocused(true);
  await vscode.commands.executeCommand('dynsight.explorer.focus');
  await api.workspace.ready;
  await api.workspace.whenIdle();
  const [first, second] = vscode.workspace.workspaceFolders!;
  assert.equal(vscode.workspace.workspaceFolders!.length, 2);
  const scope=api.buildIndex, w=api.workspace;
  await vscode.commands.executeCommand('dynsight.askCode','scope_test');
  const tree=api.investigation;
  const row=tree.rows().find((t:vscode.TreeItem)=>t.label==='scope_test');
  assert.ok(row?.command,'the question returns a clickable match');
  await vscode.commands.executeCommand(row.command.command,...row.command.arguments);
  assert.ok(vscode.window.activeTextEditor?.document.getText().includes('scope_test'));
  assert.ok(tree.rows().some((item:vscode.TreeItem)=>item.label==='Definition'));
  await vscode.commands.executeCommand('dynsight.investigationBack');
  assert.ok(tree.rows().some((item:vscode.TreeItem)=>item.label==='scope_test'));
  const target=vscode.Uri.joinPath(first.uri,'App','main.c').toString();
  const other=vscode.Uri.joinPath(first.uri,'App','alternate.c').toString();
  const record={basis:'map',target:'test.elf',files:['App/main.c'],decision:'captured',unresolved:0,blocked:0};
  await scope.update(first,record);
  await w.whenIdle();
  assert.ok(w.index.files.has(target) && !w.index.files.has(other));
  assert.ok(!tree.rows().some((item:vscode.TreeItem)=>item.command),'old results cannot navigate after a scope change');
  assert.ok(w.index.files.has(vscode.Uri.joinPath(second.uri,'App','alternate.c').toString()));
  const version=w.index.version;
  await scope.save(first,{additions:['App','App/alternate.c','sub/App']});
  await w.extraReady;
  assert.equal(w.index.version,version);
  assert.deepEqual([...w.extraIndex.files.keys()],[other]);
  assert.ok(!w.eligible(vscode.Uri.parse(other)));
  assert.equal(w.indexFor(other),w.extraIndex);
  assert.equal(w.indexFor(target),w.index);
  await scope.update(first,{...record,files:['App/alternate.c']});
  await w.whenIdle();
  assert.ok(w.index.files.has(other) && !w.index.files.has(target));
  await scope.save(first,{workspace:true});
  await w.whenIdle();
  assert.equal(w.extraIndex,undefined);
  assert.ok(w.index.files.has(target) && w.index.files.has(other));

  for (const [folder, actionIndex] of [[first, 3], [second, 4]] as const) {
    const config = vscode.workspace.getConfiguration('dynsight', folder.uri);
    assert.deepEqual(config.inspect('smartAnalysis.include')?.workspaceFolderValue, [], 'previous AI limits remain readable for consent');
    assert.deepEqual(config.get('smartAnalysis.exclude'), ['App/**']);
    const file = api.workspace.index.files.get(vscode.Uri.joinPath(folder.uri, 'App', 'main.c').toString());
    assert.equal(file?.analysisPolicy.expandMacros, true, 'previous Smart paths do not narrow local analysis');
    const nested = vscode.Uri.joinPath(folder.uri, 'sub', 'App');
    assert.equal(api.workspace.index.files.has(vscode.Uri.joinPath(nested, 'nested.h').toString()), folder === second, 'only the bare name includes nested App folders');
    assert.equal(api.workspace.index.files.has(vscode.Uri.joinPath(nested, 'Generated', 'skip.c').toString()), false, 'bare Exclude wins at any depth');
    // Selecting the root stages [], leaving Apply/Add/All/Settings/Exclusions.
    const picker = vscode.commands.executeCommand('dynsight.addIncludeFolders', folder.uri, [folder.uri]);
    await new Promise(resolve => setTimeout(resolve, 300));
    for (let step = 0; step < actionIndex; step++) await vscode.commands.executeCommand('workbench.action.quickOpenSelectNext');
    await vscode.commands.executeCommand('workbench.action.acceptSelectedQuickOpenItem');
    await picker;
    assert.equal(vscode.window.activeTextEditor?.document.uri.toString(), vscode.Uri.joinPath(folder.uri, '.vscode', 'settings.json').toString(), 'settings navigation opens the selected root, including its Exclude editor');
    assert.deepEqual(vscode.workspace.getConfiguration('dynsight', folder.uri).get('include'), [folder === first ? './App' : 'App'], 'opening settings discards staged root Include changes');
  }
  const picker = vscode.commands.executeCommand('dynsight.addIncludeFolders', second.uri, [second.uri]);
  await new Promise(resolve => setTimeout(resolve, 300));
  await vscode.commands.executeCommand('workbench.action.acceptSelectedQuickOpenItem');
  await picker;
  await new Promise(resolve => setTimeout(resolve, 500));
  await api.workspace.whenIdle();
  assert.deepEqual(vscode.workspace.getConfiguration('dynsight', second.uri).get('include'), []);
  assert.deepEqual(vscode.workspace.getConfiguration('dynsight', first.uri).get('include'), ['./App'], 'applying one root preserves other roots');
  console.log('Scope picker multi-root native checks passed');
}
