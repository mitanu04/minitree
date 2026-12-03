'use strict';
const vscode = require('vscode');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { createHost } = require('./src/host');

const VIEW_TYPE = 'minitree';
let panel = null;
let host = null;

function activate(context) {
  host = createHost({
    getState: (k) => context.globalState.get(k),
    setState: (k, v) => context.globalState.update(k, v),
    pickFolder: async (title) => {
      const r = await vscode.window.showOpenDialog({ canSelectFolders: true, canSelectFiles: false, canSelectMany: false, title, openLabel: 'Select folder' });
      return r && r[0] ? r[0].fsPath : null;
    },
    openFile: (abs) => vscode.commands.executeCommand('vscode.open', vscode.Uri.file(abs), { preview: true }),
    revealInOS: (abs) => vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(abs)),
    openTerminal: (cwd, name) => {
      const existing = vscode.window.terminals.find((t) => t.name === name);
      (existing || vscode.window.createTerminal({ cwd, name })).show();
    },
    copy: (text) => vscode.env.clipboard.writeText(text),
  });
  host.importDesktopList();

  const post = (msg) => panel && panel.webview.postMessage(msg);

  context.subscriptions.push(
    vscode.commands.registerCommand('minitree.open', (uri) => openPanel(context, uri && uri.fsPath)),
    vscode.commands.registerCommand('minitree.openWorkspaceRepo', () => {
      const f = vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders[0];
      if (!f) return vscode.window.showInformationMessage('MiniTree: no folder is open in VS Code.');
      openPanel(context, f.uri.fsPath, true);
    }),
    vscode.commands.registerCommand('minitree.refresh', () => post({ type: 'cmd', cmd: 'refresh' })),
    vscode.commands.registerCommand('minitree.showChanges', () => post({ type: 'cmd', cmd: 'status' })),
    vscode.commands.registerCommand('minitree.showHistory', () => post({ type: 'cmd', cmd: 'history' })),
    vscode.commands.registerCommand('minitree.search', () => post({ type: 'cmd', cmd: 'search' })),
    vscode.window.onDidChangeWindowState((s) => s.focused && panel && panel.visible && post({ type: 'focus' })),
    vscode.window.registerWebviewPanelSerializer(VIEW_TYPE, {
      // MiniTree was open when VS Code closed: bring it back.
      async deserializeWebviewPanel(p) {
        setupPanel(context, p);
      },
    })
  );

  const sb = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  sb.text = '$(git-merge) MiniTree';
  sb.tooltip = 'Open MiniTree (Ctrl+Alt+G)';
  sb.command = 'minitree.open';
  sb.show();
  context.subscriptions.push(sb);
}

// Open (or focus) the MiniTree tab. `dir` is a folder to open in it; when not given, the
// workspace's repository is opened if the workspace is trusted, otherwise the last one used.
async function openPanel(context, dir, explicit = false) {
  const target = dir || (vscode.workspace.isTrusted && vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders[0].uri.fsPath);
  let repo = null;
  if (target && (explicit || dir || vscode.workspace.isTrusted)) {
    try {
      repo = await host.addRepoTrusted(target);
    } catch (e) {
      if (explicit || dir) vscode.window.showWarningMessage('MiniTree: ' + e.message);
    }
  }
  if (panel) {
    panel.reveal(vscode.ViewColumn.Active);
    if (repo) panel.webview.postMessage({ type: 'openRepo', path: repo });
    return;
  }
  const p = vscode.window.createWebviewPanel(VIEW_TYPE, 'MiniTree', vscode.ViewColumn.Active, webviewOptions(context));
  setupPanel(context, p);
}

function webviewOptions(context) {
  return {
    enableScripts: true,
    enableCommandUris: false,
    enableForms: false,
    retainContextWhenHidden: true, // keep the graph, selection and scroll position when you switch tabs
    localResourceRoots: [vscode.Uri.file(path.join(context.extensionPath, 'media'))],
  };
}

function setupPanel(context, p) {
  panel = p;
  p.webview.options = webviewOptions(context);
  p.iconPath = vscode.Uri.file(path.join(context.extensionPath, 'media', 'icon.png'));
  p.webview.html = renderHtml(context, p.webview);
  p.webview.onDidReceiveMessage(async (msg) => {
    const reply = await host.handle(msg);
    if (reply && panel === p) p.webview.postMessage(reply);
  });
  p.onDidChangeViewState((e) => e.webviewPanel.active && p.webview.postMessage({ type: 'focus' }));
  p.onDidDispose(() => {
    if (panel === p) panel = null;
  });
}

function renderHtml(context, webview) {
  const media = path.join(context.extensionPath, 'media');
  const uri = (f) => webview.asWebviewUri(vscode.Uri.file(path.join(media, f))).toString();
  const nonce = crypto.randomBytes(18).toString('base64');
  const csp = [
    "default-src 'none'",
    `script-src 'nonce-${nonce}'`,
    `style-src ${webview.cspSource} 'unsafe-inline'`,
    `img-src ${webview.cspSource} data:`,
    `font-src ${webview.cspSource}`,
    "connect-src 'none'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join('; ');
  // Settings the page saved last time (splitter sizes, filters...), handed over before it starts.
  const kv = Buffer.from(JSON.stringify(host.kv()), 'utf8').toString('base64');
  let html = fs.readFileSync(path.join(media, 'index.html'), 'utf8');
  html = html
    .replace(/<meta http-equiv="Content-Security-Policy"[^>]*>/, `<meta http-equiv="Content-Security-Policy" content="${csp}" />\n  <meta name="mt-kv" content="${kv}" />`)
    // our own right-click menus only (no VS Code Cut/Copy/Paste menu on top of them)
    .replace('<body>', `<body data-vscode-context='{"preventDefaultContextMenuItems":true}'>`)
    .replace('<link rel="stylesheet" href="styles.css" />', `<link rel="stylesheet" href="${uri('styles.css')}" />`)
    .replace('<script src="renderer.js"></script>', `<script nonce="${nonce}" src="${uri('api.js')}"></script>\n  <script nonce="${nonce}" src="${uri('renderer.js')}"></script>`);
  return html;
}

function deactivate() {}

module.exports = { activate, deactivate };
