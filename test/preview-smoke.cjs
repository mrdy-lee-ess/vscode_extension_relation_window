const assert = require('node:assert/strict');
const { ChildProcess } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const vscode = require('vscode');

exports.activate = () => {};
exports.run = async () => {
  const mode = process.env.DYNSIGHT_PREVIEW_MODE;
  assert.equal(process.arch, process.env.PREVIEW_ARCH);
  const extension = vscode.extensions.getExtension('dylee.dynsight');
  assert.equal(extension?.packageJSON.displayName, 'Dynsight — C Code Explorer (Windows Preview)');
  const spawn = ChildProcess.prototype.spawn;
  let engineOptions, workspace;
  ChildProcess.prototype.spawn = function (options) {
    if (/node\.exe$/i.test(options.file) && options.args.some(arg => /analysis-worker\.cjs$/i.test(arg))) {
      engineOptions = {windowsHide: options.windowsHide, stdio: [...options.stdio]};
    }
    return spawn.call(this, options);
  };
  try {
    const { view, workspace: activeWorkspace } = await extension.activate();
    workspace = activeWorkspace;
    const root = vscode.workspace.workspaceFolders[0].uri;
    const document = await vscode.workspace.openTextDocument(vscode.Uri.joinPath(root, 'caller.c'));
    await vscode.window.showTextDocument(document);
    view.setWindowFocused(true);
    await vscode.commands.executeCommand('dynsight.explorer.focus');
    const deadline = Date.now() + 60_000;
    for (;;) {
      if (workspace.workerError || workspace.cacheBlocked || Date.now() >= deadline) throw new Error(workspace.status);
      const cache = workspace.indexDiagnostics.cache;
      if (workspace.stable && workspace.sourceFiles.size === 3 &&
          (mode === 'cold' ? cache?.saved === 3 : cache?.restored === 3 && cache.state === 'restored')) break;
      if (!workspace.foreground) {
        view.setWindowFocused(true);
        await vscode.commands.executeCommand('dynsight.explorer.focus');
      }
      await delay(50);
    }
  } finally {
    ChildProcess.prototype.spawn = spawn;
  }
  assert.equal(engineOptions?.windowsHide, true);
  assert.deepEqual(engineOptions.stdio, ['pipe', 'ignore', 'pipe', 'ipc']);
  const engine = workspace.worker?.child?.spawnfile;
  assert.ok(engine && /engines[\\/]0\.1\.103[\\/]win32-(x64|arm64)[\\/]node\.exe$/i.test(engine));
  assert.ok(workspace.worker.pid && workspace.worker.pid !== process.pid);
  const manifest = JSON.parse(fs.readFileSync(path.join(extension.extensionPath, 'dist', 'engine-manifest.json'), 'utf8'));
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(engine)) hash.update(chunk);
  assert.equal(hash.digest('hex'), manifest.assets[`win32-${process.arch}`].sha256);
  const index = workspace.index;
  const [caller] = index.findFunctions('caller', 5);
  assert.equal(caller?.name, 'caller');
  const { value } = await workspace.navigate(index, {
    kind: 'graph', root: { id: caller.id, name: caller.name, uri: caller.location.uri },
    mode: 'callees', depth: 1, expanded: {}, filter: 'all', sort: 'name', includeFunctionArguments: false,
  });
  assert.ok(value.graph.root.children.some(item => item.name === 'callee'));
  const { sourceParses, relationPasses, cache } = workspace.indexDiagnostics;
  assert.equal(sourceParses, mode === 'cold' ? 3 : 0);
  assert.equal(relationPasses, mode === 'cold' ? 1 : 0);
  fs.writeFileSync(process.env.DYNSIGHT_PREVIEW_RESULT, JSON.stringify({ arch: process.arch, mode, cache, sourceParses, relationPasses, bundledEngine: true }));
};
