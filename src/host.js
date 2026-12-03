'use strict';
// Message handling between the MiniTree page (webview) and the extension.
// Kept free of `vscode` so it can be tested in plain Node: everything VS Code-specific is passed in as `env`.
const path = require('path');
const fs = require('fs');
const os = require('os');
const git = require('./git');

const samePath = (a, b) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);
// One spelling per folder: resolves symlinks/junctions and Windows short names (C:\Users\MIHAI~1\...),
// so the same folder always compares equal however it was written.
function canon(p) {
  const abs = path.resolve(p);
  try {
    return fs.realpathSync.native(abs);
  } catch {
    return abs;
  }
}

// Git operations the page may run. The first argument is always a repository from your list;
// init and clone instead take a folder you just chose in the folder picker.
const REPO_OPS = new Set([
  'info', 'status', 'refs', 'log', 'search', 'diffFile', 'commitDetails', 'commitFileDiff',
  'stage', 'unstage', 'stageAll', 'unstageAll', 'discard', 'commit', 'lastCommitMessage',
  'checkout', 'checkoutCommit', 'createBranch', 'deleteBranch', 'createTag', 'merge',
  'fetch', 'pull', 'push',
  'stashList', 'stashSave', 'stashApply', 'stashDrop', 'stashDetails', 'stashFileDiff',
]);

// Keys the page may keep in its small settings store (splitter sizes, filters, dialog options...)
const KV_KEY = /^[a-z][a-z0-9:_-]{0,63}$/i;
const KV_MAX = 4096;

/**
 * env = {
 *   getState(key) / setState(key, value)   persistent storage (VS Code globalState)
 *   pickFolder(title) -> string|null        native folder picker
 *   openFile(abs) / revealInOS(abs) / openTerminal(dir, name) / copy(text)
 * }
 */
function createHost(env) {
  const pickedFolders = new Set();

  function loadStore() {
    const s = env.getState('store') || {};
    return {
      repos: Array.isArray(s.repos) ? s.repos.filter((r) => typeof r === 'string') : [],
      last: typeof s.last === 'string' ? s.last : null,
    };
  }
  const saveStore = (s) => env.setState('store', { repos: s.repos, last: s.last });
  const knownRepos = () => loadStore().repos.map(canon);

  function requireRepo(p) {
    if (typeof p !== 'string' || !p) throw new Error('No repository selected.');
    const abs = canon(p);
    if (!knownRepos().some((r) => samePath(r, abs))) throw new Error('Repository is not in your list. Open it first.');
    return abs;
  }
  function requirePicked(p) {
    if (typeof p !== 'string' || !p) throw new Error('No folder selected.');
    const abs = canon(p);
    if (![...pickedFolders].some((f) => samePath(f, abs))) throw new Error('Choose the folder with the folder picker first.');
    return abs;
  }
  function requireInsideRepo(p) {
    if (typeof p !== 'string' || !p) throw new Error('No path.');
    const abs = canon(p);
    const ok = knownRepos().some((r) => {
      const rel = path.relative(r, abs);
      return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
    });
    if (!ok) throw new Error('That path is outside your repositories.');
    return abs;
  }

  async function addRepoTrusted(dir) {
    const top = await git.isRepo(path.resolve(dir));
    if (!top) throw new Error(`Not a Git repository:\n${dir}`);
    const norm = path.normalize(top);
    const s = loadStore();
    s.repos = [norm, ...s.repos.filter((r) => !samePath(path.normalize(r), norm))];
    s.last = norm;
    saveStore(s);
    return norm;
  }

  // First run: bring over the repository list from the MiniTree desktop app, if it was used on this machine.
  function importDesktopList() {
    if (env.getState('store')) return;
    const dirs = [
      process.env.APPDATA && path.join(process.env.APPDATA, 'MiniTree'),
      path.join(os.homedir(), 'Library', 'Application Support', 'MiniTree'),
      path.join(os.homedir(), '.config', 'MiniTree'),
    ].filter(Boolean);
    for (const d of dirs) {
      try {
        const s = JSON.parse(fs.readFileSync(path.join(d, 'minitree.json'), 'utf8'));
        const repos = (Array.isArray(s.repos) ? s.repos : []).filter((r) => typeof r === 'string' && fs.existsSync(r));
        if (repos.length) {
          saveStore({ repos, last: typeof s.last === 'string' && repos.includes(s.last) ? s.last : repos[0] });
          return;
        }
      } catch {}
    }
  }

  const handlers = {
    'store:get': () => loadStore(),
    'repo:add': async (dir) => addRepoTrusted(requirePicked(dir)),
    'repo:remove': (dir) => {
      const s = loadStore();
      s.repos = s.repos.filter((r) => r !== dir);
      if (s.last === dir) s.last = s.repos[0] || null;
      saveStore(s);
      return s;
    },
    'repo:setLast': (dir) => {
      const abs = requireRepo(dir);
      const s = loadStore();
      s.last = s.repos.find((r) => samePath(canon(r), abs)) || s.last;
      saveStore(s);
    },
    'dialog:openFolder': async (title) => {
      const dir = await env.pickFolder(typeof title === 'string' ? title.slice(0, 120) : 'Open repository');
      if (!dir) return null;
      pickedFolders.add(canon(dir));
      return dir;
    },
    'shell:openPath': async (p) => {
      const abs = requireInsideRepo(p);
      if (fs.existsSync(abs) && fs.statSync(abs).isDirectory()) return env.revealInOS(abs);
      // Opens the file in a VS Code editor tab. VS Code never runs a file it opens, so scripts are safe to view.
      await env.openFile(abs);
    },
    'shell:showItem': (p) => env.revealInOS(requireInsideRepo(p)),
    'shell:terminal': (dir) => {
      const repo = requireRepo(dir);
      env.openTerminal(repo, 'MiniTree: ' + path.basename(repo));
    },
    'clipboard:write': (text) => env.copy(String(text).slice(0, 100000)),
    'kv:set': (key, value) => {
      if (typeof key !== 'string' || !KV_KEY.test(key)) throw new Error('Bad key');
      const kv = Object.assign({}, env.getState('kv') || {});
      if (value === null || value === undefined) delete kv[key];
      else {
        const v = String(value);
        if (v.length > KV_MAX) throw new Error('Value too large');
        kv[key] = v;
      }
      if (Object.keys(kv).length > 300) throw new Error('Too many settings');
      env.setState('kv', kv);
    },
    git: async (op, ...args) => {
      if (op === 'init') {
        const dir = requirePicked(args[0]);
        await git.init(dir);
        return dir;
      }
      if (op === 'clone') {
        const parent = requirePicked(args[1]);
        const dest = await git.clone(args[0], parent);
        pickedFolders.add(canon(dest)); // allow adding the fresh clone to the list
        return dest;
      }
      if (typeof op !== 'string' || !REPO_OPS.has(op)) throw new Error(`Unknown operation ${op}`);
      const repo = requireRepo(args[0]);
      return git[op](repo, ...args.slice(1));
    },
  };

  // One request from the page. Always answers {ok, data} or {ok:false, error}; never throws.
  async function handle(msg) {
    if (!msg || typeof msg !== 'object' || msg.type !== 'call') return null;
    const { id, channel, args } = msg;
    if (!Number.isInteger(id)) return null;
    const reply = (r) => Object.assign({ type: 'reply', id }, r);
    if (typeof channel !== 'string' || !Object.prototype.hasOwnProperty.call(handlers, channel) || !Array.isArray(args)) {
      return reply({ ok: false, error: 'Blocked: unknown request.' });
    }
    try {
      return reply({ ok: true, data: await handlers[channel](...args) });
    } catch (err) {
      return reply({ ok: false, error: String(err && err.message ? err.message : err) });
    }
  }

  return { handle, loadStore, saveStore, addRepoTrusted, importDesktopList, kv: () => env.getState('kv') || {} };
}

module.exports = { createHost, REPO_OPS };
