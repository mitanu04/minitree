'use strict';
// Plain-Node tests for the extension's message handler (no VS Code needed).
// Builds a throwaway repository in the temp folder, so it runs on any machine with git.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { createHost } = require('../src/host');

// realpath: on Windows the temp folder is often a short name (C:\Users\MIHAI~1\...) while git reports the long one
const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'mt-host-')));
const repo = path.join(tmp, 'repo');
const outside = path.join(tmp, 'outside');
fs.mkdirSync(repo);
fs.mkdirSync(outside);
const g = (...a) => execFileSync('git', a, { cwd: repo, stdio: 'pipe' }).toString();
g('init', '-q', '-b', 'main');
g('config', 'user.email', 't@t');
g('config', 'user.name', 'T');
fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n');
g('add', '.');
g('commit', '-qm', 'first');

const state = {};
const calls = [];
let nextPick = null;
const host = createHost({
  getState: (k) => state[k],
  setState: (k, v) => { state[k] = v; },
  pickFolder: async () => nextPick,
  openFile: async (p) => calls.push(['openFile', p]),
  revealInOS: async (p) => calls.push(['reveal', p]),
  openTerminal: (d, n) => calls.push(['terminal', d, n]),
  copy: (t) => calls.push(['copy', t]),
});
let id = 0;
const call = async (channel, ...args) => host.handle({ type: 'call', id: ++id, channel, args });
const ok = async (...a) => { const r = await call(...a); assert.ok(r.ok, `${a[0]} failed: ${r.error}`); return r.data; };
const blocked = async (re, ...a) => { const r = await call(...a); assert.ok(!r.ok, `${a[0]} should be blocked`); assert.match(r.error, re); };

let passed = 0;
const test = async (name, fn) => { await fn(); passed++; console.log('  ok  ' + name); };

(async () => {
  await test('malformed messages are ignored or refused', async () => {
    assert.strictEqual(await host.handle(null), null);
    assert.strictEqual(await host.handle({ type: 'call', id: 'x', channel: 'store:get', args: [] }), null);
    const r = await host.handle({ type: 'call', id: 1, channel: 'constructor', args: [] });
    assert.ok(!r.ok && /unknown request/.test(r.error));
    const r2 = await host.handle({ type: 'call', id: 2, channel: '__proto__', args: [] });
    assert.ok(!r2.ok);
    const r3 = await host.handle({ type: 'call', id: 3, channel: 'store:get', args: 'nope' });
    assert.ok(!r3.ok);
  });

  await test('git refused on a folder that is not in the list', async () => {
    await blocked(/not in your list/, 'git', 'status', repo);
  });
  await test('repo:add refused without the folder picker', async () => {
    await blocked(/folder picker/, 'repo:add', repo);
  });
  await test('init/clone refused without the folder picker', async () => {
    await blocked(/folder picker/, 'git', 'init', outside);
    await blocked(/folder picker/, 'git', 'clone', 'ext::sh -c touch% /tmp/pwned', outside);
  });
  await test('unknown git operation refused', async () => {
    nextPick = repo;
    await ok('dialog:openFolder', 'x');
    await ok('repo:add', repo);
    await blocked(/Unknown operation/, 'git', 'run', repo);
    await blocked(/Unknown operation/, 'git', 'constructor', repo);
  });
  await test('picked + added repository works: status, log, stage, commit', async () => {
    const st = await ok('store:get');
    assert.strictEqual(st.repos.length, 1);
    fs.writeFileSync(path.join(repo, 'b.txt'), 'new\n');
    const s = await ok('git', 'status', repo);
    assert.ok(s.unstaged.some((f) => f.path === 'b.txt'));
    await ok('git', 'stage', repo, ['b.txt']);
    await ok('git', 'commit', repo, 'second', {});
    const log = await ok('git', 'log', repo, { limit: 50, scope: 'all', remotes: true });
    assert.strictEqual(log.commits.length, 2);
  });
  await test('same repository written another way (link / short name) is recognised', async () => {
    const alias = path.join(tmp, 'alias');
    try {
      fs.symlinkSync(repo, alias, 'junction');
    } catch {
      return; // creating links not allowed here; nothing to check
    }
    await ok('git', 'status', alias);
  });
  await test('branch-name option injection refused', async () => {
    await blocked(/Invalid branch name/, 'git', 'checkout', repo, '--orphan=x');
  });
  await test('open/reveal only inside known repositories', async () => {
    await ok('shell:openPath', path.join(repo, 'a.txt'));
    assert.deepStrictEqual(calls.pop(), ['openFile', path.join(repo, 'a.txt')]);
    await ok('shell:openPath', repo);
    assert.deepStrictEqual(calls.pop(), ['reveal', repo]);
    await blocked(/outside your repositories/, 'shell:openPath', path.join(outside, 'x'));
    await blocked(/outside your repositories/, 'shell:showItem', path.join(repo, '..', 'outside'));
    await blocked(/outside your repositories/, 'shell:openPath', os.homedir());
  });
  await test('terminal only for known repositories', async () => {
    await ok('shell:terminal', repo);
    assert.strictEqual(calls.pop()[0], 'terminal');
    await blocked(/not in your list/, 'shell:terminal', outside);
  });
  await test('settings store validates keys and sizes', async () => {
    await ok('kv:set', 'split:sidebar', '260px');
    assert.strictEqual(host.kv()['split:sidebar'], '260px');
    await blocked(/Bad key/, 'kv:set', '__proto__', 'x');
    await blocked(/Bad key/, 'kv:set', 'a b', 'x');
    await blocked(/too large/, 'kv:set', 'big', 'x'.repeat(5000));
    assert.strictEqual(Object.getPrototypeOf(host.kv()), Object.prototype);
  });
  await test('clipboard text is capped', async () => {
    await ok('clipboard:write', 'y'.repeat(200000));
    assert.strictEqual(calls.pop()[1].length, 100000);
  });
  await test('remove repository then git is refused again', async () => {
    const st = await ok('store:get');
    await ok('repo:remove', st.repos[0]);
    await blocked(/not in your list/, 'git', 'status', repo);
  });
  await test('init in a picked folder works', async () => {
    const fresh = path.join(tmp, 'fresh');
    fs.mkdirSync(fresh);
    nextPick = fresh;
    await ok('dialog:openFolder');
    await ok('git', 'init', fresh);
    assert.ok(fs.existsSync(path.join(fresh, '.git')));
  });

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`\n${passed} passed`);
})().catch((e) => {
  console.error('FAILED:', e.message);
  process.exit(1);
});
