'use strict';
// Bridge between the MiniTree page and the extension (replaces the desktop app's preload.js).
// Gives the page the same `window.api` it has in the desktop app.
(function () {
  const vscode = acquireVsCodeApi();
  let seq = 0;
  const pending = new Map();
  const focusListeners = [];

  function call(channel, ...args) {
    return new Promise((resolve, reject) => {
      const id = ++seq;
      pending.set(id, { resolve, reject });
      vscode.postMessage({ type: 'call', id, channel, args });
    });
  }

  window.addEventListener('message', (e) => {
    const m = e.data;
    if (!m || typeof m !== 'object') return;
    if (m.type === 'reply') {
      const p = pending.get(m.id);
      if (!p) return;
      pending.delete(m.id);
      if (m.ok) p.resolve(m.data);
      else p.reject(new Error(m.error));
    } else if (m.type === 'focus') {
      focusListeners.forEach((cb) => cb());
    } else if (m.type === 'openRepo' && typeof m.path === 'string') {
      window.openRepo && window.openRepo(m.path, false);
    } else if (m.type === 'cmd') {
      window.mtCommand && window.mtCommand(m.cmd);
    }
  });

  window.api = {
    git: (op, ...args) => call('git', op, ...args),
    store: () => call('store:get'),
    addRepo: (dir) => call('repo:add', dir),
    removeRepo: (dir) => call('repo:remove', dir),
    setLastRepo: (dir) => call('repo:setLast', dir),
    openFolder: (title) => call('dialog:openFolder', title),
    openPath: (p) => call('shell:openPath', p),
    showItem: (p) => call('shell:showItem', p),
    terminal: (dir) => call('shell:terminal', dir),
    onFocus: (cb) => focusListeners.push(cb),
  };

  // Clipboard through VS Code (works the same on every platform)
  window.copyText = (text) => call('clipboard:write', text).catch(() => {});

  // Small settings store (splitter sizes, filters, dialog options), saved by the extension so it
  // survives restarts. Same getItem/setItem shape as localStorage.
  let kv = {};
  try {
    const meta = document.querySelector('meta[name="mt-kv"]');
    kv = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(meta.content), (c) => c.charCodeAt(0)))) || {};
  } catch {}
  window.mtStorage = {
    getItem: (k) => (Object.prototype.hasOwnProperty.call(kv, k) ? kv[k] : null),
    setItem: (k, v) => {
      kv[k] = String(v);
      call('kv:set', k, String(v)).catch(() => {});
    },
  };
  window.mtHost = 'vscode';
})();
