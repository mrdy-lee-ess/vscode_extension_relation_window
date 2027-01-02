import * as vscode from 'vscode';
import { randomBytes } from 'node:crypto';

const key = 'investigation.questions';
const limit = 30;

export function registerQuestionPanel(context: vscode.ExtensionContext, ask: (text: string) => Promise<boolean | void>, investigate: typeof ask) {
  // The build and source revision may change between visits. Never persist evidence or answers.
  const storage = vscode.workspace.workspaceFolders?.length ? context.workspaceState : undefined;
  const saved = storage?.get<unknown>(key);
  let questions: string[] = Array.isArray(saved)
    ? saved.filter(q => typeof q === 'string' && q.trim() && q.length <= 512).slice(0,limit) : [];
  let panel: vscode.WebviewView | undefined;
  let active = false, focusRequested = false, ready = false;

  function publish() {
    void panel?.webview.postMessage({ type:'questions', questions, active });
  }
  function save() {
    void storage?.update(key, questions).then(undefined, () => {
      void vscode.window.showWarningMessage('Dynsight could not save question history in this workspace.');
    });
  }

  context.subscriptions.push(vscode.window.registerWebviewViewProvider('dynsight.questions', {
    resolveWebviewView(view) {
      panel = view;
      ready = false;
      const web = view.webview;
      const assets = vscode.Uri.joinPath(context.extensionUri,'dist');
      const resource = (file: string) => web.asWebviewUri(vscode.Uri.joinPath(assets,file));
      const nonce = randomBytes(18).toString('hex');
      web.options = { enableScripts:true, localResourceRoots:[assets] };
      view.onDidDispose(() => { if (panel === view) panel = undefined; });
      web.onDidReceiveMessage(async message => {
        if (view !== panel || !message) return;
        if (message.type === 'ready') {
          ready = true;
          publish();
          if (focusRequested) void web.postMessage({ type:'focus' });
          focusRequested = false;
          return;
        }
        if (typeof message.text !== 'string') return;
        const text = message.text.trim();
        if (!text || text.length > 512) return;
        if (message.type === 'remove' && questions.indexOf(text) > 0) {
          questions = questions.filter(q => q !== text);
          save();
          publish();
        } else if (message.type === 'search' || message.type === 'investigate') {
          let ok = false;
          try { ok = !!await (message.type === 'search' ? ask : investigate)(text); }
          finally { if (view === panel) void web.postMessage({ type:'finished', ok, text }); }
        }
      });
      web.html = `<!doctype html><html lang="ko"><head><meta charset="utf-8">
        <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${web.cspSource}; script-src 'nonce-${nonce}'">
        <link rel="stylesheet" href="${resource('questions.css')}"></head>
        <body><script nonce="${nonce}" src="${resource('questions.js')}"></script></body></html>`;
    }
  }));
  // VS Code initially collapses third-party Explorer views. Respect later layout choices.
  if (storage && !storage.get('investigation.questionsShown')) {
    void vscode.commands.executeCommand('dynsight.questions.focus', { preserveFocus:true })
      .then(() => storage.update('investigation.questionsShown',true), () => undefined);
  }
  return {
    show(question?: string) {
      active = !!question;
      if (question && questions[0] !== question) {
        questions = [question,...questions.filter(q => q !== question)].slice(0,limit);
        save();
      }
      publish();
    },
    get visible() { return panel?.visible; },
    async focus() {
      focusRequested = true;
      await vscode.commands.executeCommand('dynsight.questions.focus');
      if (panel && ready && focusRequested && await panel.webview.postMessage({ type:'focus' })) focusRequested = false;
    }
  };
}
