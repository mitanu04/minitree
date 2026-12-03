// Thin wrapper around the git CLI. Every function takes the repo path first.
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const US = '\x1f'; // unit separator (fields)
const RS = '\x1e'; // record separator (records)

const MAX_OUTPUT = 64 * 1024 * 1024; // refuse to buffer more than 64 MB from one git command

// Settings forced on every git call. They override anything in the repository's own config,
// so a cloned repo can't make MiniTree run programs just by being looked at.
const SAFE_CONFIG = [
  '-c', 'core.fsmonitor=false',       // fsmonitor can name an arbitrary program to run on `git status`
  '-c', 'protocol.ext.allow=never',   // no "ext::" remote helper URLs (runs shell commands)
  '-c', 'protocol.fd.allow=never',
  '-c', 'color.ui=false',
  '-c', 'core.quotepath=false',       // keep non-ASCII file names readable
];

function run(cwd, args, { input, allowFail = false } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn('git', [...SAFE_CONFIG, ...args], {
      cwd,
      windowsHide: true,
      shell: false,
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: '0', // never hang waiting for a terminal password
        GIT_OPTIONAL_LOCKS: '0',  // don't fight with other tools over index.lock on status
        GIT_EDITOR: ':',          // no editor can ever open (there's no terminal to show it)
        GIT_SEQUENCE_EDITOR: ':',
        GIT_PAGER: 'cat',
        LC_ALL: 'C',
      },
    });
    const out = [];
    const err = [];
    let size = 0;
    let tooBig = false;
    const collect = (arr) => (d) => {
      size += d.length;
      if (size > MAX_OUTPUT) {
        if (!tooBig) { tooBig = true; child.kill(); }
        return;
      }
      arr.push(d);
    };
    child.stdout.on('data', collect(out));
    child.stderr.on('data', collect(err));
    child.on('error', (e) =>
      reject(new Error(e.code === 'ENOENT' ? 'Git was not found on PATH. Install Git for Windows.' : e.message))
    );
    child.on('close', (code) => {
      if (tooBig) return reject(new Error('Git returned more output than MiniTree can show (over 64 MB).'));
      const stdout = Buffer.concat(out).toString('utf8');
      // strip terminal escape codes and carriage-return progress lines from git's messages
      const stderr = Buffer.concat(err).toString('utf8')
        .replace(/\x1b\[[0-9;]*[A-Za-z]/g, '')
        .split('\n').map((l) => l.split('\r').pop()).join('\n');
      if (code !== 0 && !allowFail) {
        const e = new Error((stderr || stdout).trim() || `git ${args[0]} failed (${code})`);
        e.code = code;
        return reject(e);
      }
      resolve({ stdout, stderr, code });
    });
    if (input !== undefined) child.stdin.end(input, 'utf8');
    else child.stdin.end();
  });
}

// ---------- Input validation ----------
// Everything that reaches git as an argument is checked here, so a value can never be
// mistaken for an option (e.g. a "branch" named --upload-pack=...).
function bad(what, v) {
  return new Error(`Invalid ${what}: ${String(v).slice(0, 80)}`);
}
function str(v, what, max = 1000) {
  if (typeof v !== 'string' || !v || v.length > max || /[\x00-\x1f\x7f]/.test(v)) throw bad(what, v);
  return v;
}
// Git ref name rules (git help check-ref-format), plus "must not start with -"
function refName(v, what = 'branch name') {
  str(v, what, 255);
  if (
    v.startsWith('-') || v.startsWith('/') || v.endsWith('/') || v.endsWith('.') || v.endsWith('.lock') ||
    v === '@' || v.includes('..') || v.includes('//') || v.includes('@{') || /[\s~^:?*[\\]/.test(v) ||
    v.split('/').some((c) => c.startsWith('.'))
  ) throw bad(what, v);
  return v;
}
function hash(v, what = 'commit') {
  if (typeof v !== 'string' || !/^[0-9a-f]{4,64}$/i.test(v)) throw bad(what, v);
  return v;
}
// A commit hash or a ref name (branch, remote branch, tag)
function rev(v, what = 'revision') {
  return typeof v === 'string' && /^[0-9a-f]{4,64}$/i.test(v) ? v : refName(v, what);
}
function stashRef(v) {
  if (typeof v !== 'string' || !/^stash@\{\d{1,6}\}$/.test(v)) throw bad('stash', v);
  return v;
}
// Repository-relative file path (used after `--`, and for the one place we read files ourselves)
function relPath(v) {
  str(v, 'file path', 4096);
  const norm = path.posix.normalize(v.replace(/\\/g, '/'));
  if (path.isAbsolute(v) || /^[a-zA-Z]:/.test(v) || norm === '..' || norm.startsWith('../')) throw bad('file path', v);
  return v;
}
function paths(list) {
  if (!Array.isArray(list) || !list.length || list.length > 100000) throw bad('file list', list);
  return list.map(relPath);
}
async function remoteName(repo, v) {
  str(v, 'remote', 255);
  const remotes = (await run(repo, ['remote'])).stdout.split('\n').map((x) => x.trim()).filter(Boolean);
  if (!remotes.includes(v)) throw bad('remote', v);
  return v;
}

async function isRepo(dir) {
  try {
    const { stdout } = await run(dir, ['rev-parse', '--show-toplevel']);
    return stdout.trim();
  } catch {
    return null;
  }
}

async function hasHead(repo) {
  const r = await run(repo, ['rev-parse', '--verify', '-q', 'HEAD'], { allowFail: true });
  return r.code === 0;
}

// ---------- Status ----------
async function status(repo) {
  const { stdout } = await run(repo, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
  const parts = stdout.split('\0');
  const staged = [];
  const unstaged = [];
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i];
    if (!entry) continue;
    const x = entry[0];
    const y = entry[1];
    let file = entry.slice(3);
    let orig = null;
    if (x === 'R' || x === 'C') {
      orig = parts[++i]; // rename source follows as the next NUL field
    }
    if (x === '?' && y === '?') {
      unstaged.push({ path: file, code: '?', label: 'untracked' });
      continue;
    }
    const conflict = x === 'U' || y === 'U' || (x === 'A' && y === 'A') || (x === 'D' && y === 'D');
    if (conflict) {
      unstaged.push({ path: file, code: 'U', label: 'conflict' });
      continue;
    }
    if (x !== ' ') staged.push({ path: file, orig, code: x, label: codeLabel(x) });
    if (y !== ' ') unstaged.push({ path: file, code: y, label: codeLabel(y) });
  }
  return { staged, unstaged };
}

function codeLabel(c) {
  return { M: 'modified', A: 'added', D: 'deleted', R: 'renamed', C: 'copied', T: 'type changed', U: 'conflict', '?': 'untracked' }[c] || c;
}

// ---------- Repo info ----------
async function info(repo) {
  const head = await hasHead(repo);
  const branchR = await run(repo, ['symbolic-ref', '--short', '-q', 'HEAD'], { allowFail: true });
  const branch = branchR.stdout.trim() || null;
  let ahead = 0, behind = 0, upstream = null;
  if (branch && head) {
    const up = await run(repo, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], { allowFail: true });
    if (up.code === 0) {
      upstream = up.stdout.trim();
      const c = await run(repo, ['rev-list', '--left-right', '--count', `HEAD...@{u}`], { allowFail: true });
      if (c.code === 0) [ahead, behind] = c.stdout.trim().split(/\s+/).map(Number);
    }
  }
  let detached = null;
  if (!branch && head) {
    detached = (await run(repo, ['rev-parse', '--short', 'HEAD'])).stdout.trim();
  }
  const gitDir = (await run(repo, ['rev-parse', '--git-dir'])).stdout.trim();
  const abs = path.resolve(repo, gitDir);
  let state = null;
  if (fs.existsSync(path.join(abs, 'MERGE_HEAD'))) state = 'merging';
  else if (fs.existsSync(path.join(abs, 'rebase-merge')) || fs.existsSync(path.join(abs, 'rebase-apply'))) state = 'rebasing';
  else if (fs.existsSync(path.join(abs, 'CHERRY_PICK_HEAD'))) state = 'cherry-picking';
  return { path: repo, name: path.basename(repo), hasHead: head, branch, detached, upstream, ahead, behind, state };
}

// ---------- Refs ----------
async function refs(repo) {
  const fmt = ['%(refname)', '%(refname:short)', '%(objectname)', '%(upstream:short)', '%(upstream:track)', '%(HEAD)'].join(US);
  const { stdout } = await run(repo, ['for-each-ref', `--format=${fmt}`, 'refs/heads', 'refs/remotes', 'refs/tags']);
  const local = [], remote = {}, tags = [];
  for (const line of stdout.split('\n')) {
    if (!line) continue;
    const [full, short, sha, upstream, track, head] = line.split(US);
    if (full.startsWith('refs/heads/')) {
      local.push({ name: short, sha, upstream: upstream || null, track: track || '', current: head === '*' });
    } else if (full.startsWith('refs/remotes/')) {
      if (full.endsWith('/HEAD')) continue;
      const rest = full.slice('refs/remotes/'.length);
      const remoteName = rest.split('/')[0];
      (remote[remoteName] ||= []).push({ name: short, branch: rest.slice(remoteName.length + 1), sha });
    } else if (full.startsWith('refs/tags/')) {
      tags.push({ name: short, sha });
    }
  }
  const remotesR = await run(repo, ['remote'], { allowFail: true });
  for (const r of remotesR.stdout.split('\n').map((s) => s.trim()).filter(Boolean)) remote[r] ||= [];
  return { local, remote, tags };
}

// ---------- History + graph ----------
const LOG_FMT = ['%H', '%P', '%an', '%ae', '%at', '%D', '%s'].join('%x1f') + '%x1e';

function parseLog(stdout) {
  const commits = [];
  for (const rec of stdout.split(RS)) {
    const r = rec.replace(/^\n/, '');
    if (!r) continue;
    const [hash, parents, author, email, time, decor, subject] = r.split(US);
    commits.push({
      hash,
      parents: parents ? parents.split(' ') : [],
      author,
      email,
      time: Number(time) * 1000,
      refs: parseDecorations(decor),
      subject,
    });
  }
  return commits;
}

/**
 * History for the graph.
 * opts.scope: 'all' (all local branches + tags + HEAD) | 'current' (HEAD only)
 * opts.remotes: include remote-tracking branches (only for scope 'all')
 * Returns { commits, head, hasMore }
 */
async function log(repo, { limit = 1000, scope = 'all', remotes = true } = {}) {
  limit = Math.max(1, Math.min(Number(limit) || 1000, 200000));
  const head = await hasHead(repo);
  const headHash = head ? (await run(repo, ['rev-parse', 'HEAD'])).stdout.trim() : null;
  const revs = [];
  if (head) revs.push('HEAD');
  if (scope === 'all') {
    revs.push('--branches', '--tags');
    if (remotes) revs.push('--remotes');
  }
  if (!revs.length || (revs.length === 1 && !head)) return { commits: [], head: headHash, hasMore: false };
  if (!head && scope === 'all') {
    const any = await run(repo, ['for-each-ref', '--count=1', 'refs/heads', 'refs/tags', ...(remotes ? ['refs/remotes'] : [])], { allowFail: true });
    if (!any.stdout.trim()) return { commits: [], head: null, hasMore: false };
  }
  const { stdout } = await run(repo, ['log', ...revs, '--date-order', `-n${limit + 1}`, `--format=${LOG_FMT}`]);
  let commits = parseLog(stdout);
  const hasMore = commits.length > limit;
  if (hasMore) commits = commits.slice(0, limit);
  computeGraph(commits, headHash);
  return { commits, edges: commits.edges, lanes: commits.lanes, head: headHash, hasMore };
}

/**
 * Search the whole history (all refs). field: 'message' | 'author' | 'sha' | 'any'
 */
async function search(repo, text, { field = 'any', limit = 500 } = {}) {
  text = typeof text === 'string' ? text.trim().slice(0, 500) : '';
  if (!text || /[\x00-\x1f]/.test(text) || !(await hasHead(repo))) return [];
  limit = Math.max(1, Math.min(Number(limit) || 500, 5000));
  const base = ['log', 'HEAD', '--branches', '--remotes', '--tags', '--date-order', `--format=${LOG_FMT}`];
  const found = new Map();
  const add = (list) => list.forEach((c) => found.set(c.hash, c));
  if (field === 'message' || field === 'any') {
    add(parseLog((await run(repo, [...base, `-n${limit}`, '-i', '-F', `--grep=${text}`])).stdout));
  }
  if (field === 'author' || field === 'any') {
    add(parseLog((await run(repo, [...base, `-n${limit}`, '-i', '-F', `--author=${text}`])).stdout));
  }
  if ((field === 'sha' || field === 'any') && /^[0-9a-f]{4,40}$/i.test(text)) {
    const r = await run(repo, ['rev-parse', '--verify', '-q', `${text}^{commit}`], { allowFail: true });
    if (r.code === 0) {
      add(parseLog((await run(repo, ['log', '-1', `--format=${LOG_FMT}`, r.stdout.trim()])).stdout));
    }
  }
  return [...found.values()].sort((a, b) => b.time - a.time).slice(0, limit);
}

function parseDecorations(d) {
  if (!d) return [];
  const out = [];
  for (let part of d.split(', ')) {
    part = part.trim();
    if (!part) continue;
    if (part.startsWith('HEAD -> ')) {
      out.push({ type: 'head', name: 'HEAD' });
      out.push({ type: 'local', name: part.slice(8), current: true });
    } else if (part === 'HEAD') out.push({ type: 'head', name: 'HEAD' });
    else if (part.startsWith('tag: ')) out.push({ type: 'tag', name: part.slice(5) });
    else if (part.endsWith('/HEAD')) continue;
    else if (part.includes('/')) out.push({ type: 'remote', name: part });
    else out.push({ type: 'local', name: part });
  }
  // A local branch with a slash (feature/x) looks like a remote one here; the UI fixes the type using the remote list.
  return out;
}

/**
 * Sourcetree-style lane layout.
 *  - Every branch line keeps one color from its tip down to where it forked.
 *  - A branch runs in its own column until the commit it forked from, then curves into it.
 *  - HEAD is pinned to column 0 so the current branch is always the leftmost line.
 * Produces per commit: graph = { col, color }
 * and on the array: commits.edges = [{ from, to, lane, fromCol, toCol, color }], commits.lanes = max columns
 * (row indexes are commit indexes; to = commits.length means "continues below the loaded history").
 */
function computeGraph(commits, headHash) {
  const index = new Map(commits.map((c, i) => [c.hash, i]));
  const lanes = []; // { hash, color } | null
  let nextColor = 0;
  let maxLanes = 1;
  const edges = [];
  const free = () => {
    const i = lanes.indexOf(null);
    if (i !== -1) return i;
    lanes.push(null);
    return lanes.length - 1;
  };
  if (headHash && index.has(headHash)) lanes[0] = { hash: headHash, color: nextColor++ };

  commits.forEach((c, row) => {
    // Lanes that are waiting for this commit; the leftmost one becomes its column
    const waiting = [];
    lanes.forEach((l, i) => l && l.hash === c.hash && waiting.push(i));
    let col, color;
    if (waiting.length) {
      col = waiting[0];
      color = lanes[col].color;
    } else {
      col = free();
      color = nextColor++;
    }
    for (const i of waiting) lanes[i] = null;
    c.graph = { col, color };

    c.parents.forEach((p, k) => {
      let lane;
      if (k === 0) {
        // first parent continues this branch in the same column, same color
        lane = col;
        lanes[lane] = { hash: p, color };
      } else {
        // merged-in branch: reuse its column if it's already being drawn, else open a new one
        lane = lanes.findIndex((l) => l && l.hash === p);
        if (lane === -1) {
          lane = free();
          lanes[lane] = { hash: p, color: nextColor++ };
        }
      }
      const to = index.has(p) ? index.get(p) : commits.length;
      edges.push({ from: row, to, lane, fromCol: col, toCol: null, color: lanes[lane].color });
    });
    while (lanes.length && lanes[lanes.length - 1] === null) lanes.pop();
    maxLanes = Math.max(maxLanes, lanes.length, col + 1);
  });

  // Now that every commit has a column, fill in where each edge lands
  for (const e of edges) e.toCol = e.to < commits.length ? commits[e.to].graph.col : e.lane;
  commits.edges = edges;
  commits.lanes = maxLanes;
}

// ---------- Diffs ----------
async function diffFile(repo, file, { staged = false, untracked = false } = {}) {
  relPath(file);
  if (untracked) {
    const full = path.resolve(repo, file);
    const rel = path.relative(path.resolve(repo), full);
    if (rel.startsWith('..') || path.isAbsolute(rel)) throw bad('file path', file);
    try {
      const st = fs.lstatSync(full);
      // never follow a symlink out of the repository; just say where it points
      if (st.isSymbolicLink()) return { binary: true, text: `New symbolic link → ${fs.readlinkSync(full)}` };
      if (!st.isFile()) return { binary: true, text: 'Not a regular file' };
      if (st.size > 2 * 1024 * 1024) return { binary: true, text: `New file (${(st.size / 1024).toFixed(0)} KB)` };
      const buf = fs.readFileSync(full);
      if (buf.includes(0)) return { binary: true, text: 'New binary file' };
      const lines = buf.toString('utf8').split(/\r?\n/);
      if (lines[lines.length - 1] === '') lines.pop();
      return { text: `@@ -0,0 +1,${lines.length} @@ new file\n` + lines.map((l) => '+' + l).join('\n') };
    } catch (e) {
      return { text: e.message, binary: true };
    }
  }
  const args = ['diff', '--no-color', '--no-ext-diff', '-M'];
  if (staged) args.push('--cached');
  args.push('--', file);
  const { stdout } = await run(repo, args);
  return { text: stdout };
}

async function commitDetails(repo, sha) {
  const fmt = ['%H', '%P', '%an', '%ae', '%at', '%cn', '%B'].join('%x1f');
  const { stdout } = await run(repo, ['show', '-s', `--format=${fmt}`, hash(sha), '--']);
  const [h, parents, an, ae, at, cn, body] = stdout.split(US);
  const ps = parents ? parents.split(' ') : [];
  let files;
  if (ps.length) {
    files = (await run(repo, ['diff', '--name-status', '-M', '-z', ps[0], h])).stdout;
  } else {
    files = (await run(repo, ['diff-tree', '--root', '--no-commit-id', '-r', '--name-status', '-M', '-z', h])).stdout;
  }
  return {
    hash: h,
    parents: ps,
    author: an,
    email: ae,
    time: Number(at) * 1000,
    committer: cn,
    message: (body || '').trim(),
    files: parseNameStatusZ(files),
  };
}

function parseNameStatusZ(s) {
  const p = s.split('\0').filter((x) => x !== '');
  const out = [];
  for (let i = 0; i < p.length; i++) {
    const code = p[i];
    const c = code[0];
    if (c === 'R' || c === 'C') {
      out.push({ code: c, orig: p[i + 1], path: p[i + 2], label: codeLabel(c) });
      i += 2;
    } else {
      out.push({ code: c, path: p[i + 1], label: codeLabel(c) });
      i += 1;
    }
  }
  return out;
}

async function commitFileDiff(repo, sha, file, parent) {
  hash(sha);
  relPath(file);
  const args = parent
    ? ['diff', '--no-color', '--no-ext-diff', '-M', hash(parent, 'parent'), sha, '--', file]
    : ['show', '--no-color', '--no-ext-diff', '--format=', sha, '--', file];
  const { stdout } = await run(repo, args);
  return { text: stdout };
}

// ---------- Working tree actions ----------
async function stage(repo, files) {
  await run(repo, ['add', '-A', '--', ...paths(files)]);
}

async function unstage(repo, files) {
  paths(files);
  if (await hasHead(repo)) await run(repo, ['reset', '-q', 'HEAD', '--', ...files]);
  else await run(repo, ['rm', '--cached', '-r', '-q', '--', ...files]);
}

async function stageAll(repo) {
  await run(repo, ['add', '-A']);
}

async function unstageAll(repo) {
  if (await hasHead(repo)) await run(repo, ['reset', '-q']);
  else await run(repo, ['rm', '--cached', '-r', '-q', '.'], { allowFail: true });
}

async function discard(repo, files) {
  paths(files);
  const st = await status(repo);
  const untracked = new Set(st.unstaged.filter((f) => f.code === '?').map((f) => f.path));
  const u = files.filter((f) => untracked.has(f));
  const t = files.filter((f) => !untracked.has(f));
  if (t.length) await run(repo, ['checkout', '--', ...t]);
  if (u.length) await run(repo, ['clean', '-f', '-q', '--', ...u]);
}

async function commit(repo, message, { amend = false } = {}) {
  if (typeof message !== 'string' || !message.trim() || message.length > 1000000) throw bad('commit message', '');
  const args = ['commit', '-F', '-'];
  if (amend) args.push('--amend');
  const r = await run(repo, args, { input: message });
  return r.stdout.trim();
}

async function lastCommitMessage(repo) {
  if (!(await hasHead(repo))) return '';
  return (await run(repo, ['log', '-1', '--format=%B'])).stdout.trim();
}

// ---------- Branches ----------
// The trailing `--` in checkout calls makes git treat the name strictly as a branch/commit, never a file.
async function checkout(repo, name, { remote = false } = {}) {
  refName(name);
  if (remote) {
    // origin/feature -> create local "feature" tracking it (or just switch if it already exists)
    const local = refName(name.split('/').slice(1).join('/'));
    const exists = await run(repo, ['rev-parse', '--verify', '-q', `refs/heads/${local}`], { allowFail: true });
    if (exists.code === 0) return run(repo, ['checkout', local, '--']);
    return run(repo, ['checkout', '-b', local, '--track', `refs/remotes/${name}`, '--']);
  }
  return run(repo, ['checkout', name, '--']);
}

async function checkoutCommit(repo, target) {
  return run(repo, ['checkout', '--detach', rev(target), '--']);
}

async function createBranch(repo, name, { from, checkout: co = true } = {}) {
  refName(name);
  await run(repo, ['check-ref-format', '--branch', name]); // git's own rules on top of ours
  const args = co ? ['checkout', '-b', name] : ['branch', name];
  if (from) args.push(rev(from, 'start point'));
  if (co) args.push('--');
  return run(repo, args);
}

async function deleteBranch(repo, name, { force = false } = {}) {
  return run(repo, ['branch', force ? '-D' : '-d', refName(name)]);
}

async function createTag(repo, name, target) {
  refName(name, 'tag name');
  return run(repo, ['tag', name, rev(target)]);
}

async function merge(repo, name) {
  return run(repo, ['merge', '--no-edit', rev(name, 'branch')]);
}

// ---------- Remote ----------
/**
 * fetch(repo, { remote, all = true, prune = true, tags = false })
 */
async function fetch(repo, { remote = null, all = true, prune = true, tags = false } = {}) {
  const one = !all && remote ? await remoteName(repo, remote) : null;
  const args = ['fetch'];
  if (!one) args.push('--all');
  if (prune) args.push('--prune');
  if (tags) args.push('--tags');
  if (one) args.push(one);
  const r = await run(repo, args);
  return (r.stderr + r.stdout).trim();
}

/**
 * pull(repo, { remote, branch, rebase, ffOnly, noFf, noCommit, autostash })
 * remote/branch default to the branch's upstream.
 */
async function pull(repo, { remote, branch, rebase = false, ffOnly = false, noFf = false, noCommit = false, autostash = false } = {}) {
  const args = ['pull', '--no-edit'];
  if (rebase) args.push('--rebase');
  else {
    args.push('--no-rebase');
    if (ffOnly) args.push('--ff-only');
    else if (noFf) args.push('--no-ff');
    if (noCommit) args.push('--no-commit');
  }
  if (autostash) args.push('--autostash');
  if (remote) {
    args.push(await remoteName(repo, remote));
    if (branch) args.push(refName(branch));
  }
  const r = await run(repo, args);
  return (r.stdout + r.stderr).trim();
}

/**
 * push(repo, { remote, localBranch, remoteBranch, setUpstream, tags, force })
 * With no options: push current branch to its upstream (or origin, setting upstream).
 */
async function push(repo, opts = {}) {
  const i = await info(repo);
  const local = opts.localBranch || i.branch;
  if (!local) throw new Error('Not on a branch (detached HEAD) — nothing to push.');
  refName(local);
  const remotes = (await run(repo, ['remote'])).stdout.split('\n').filter(Boolean);
  if (!remotes.length) throw new Error('This repository has no remote. Add one with: git remote add origin <url>');
  let r;
  if (!opts.remote && i.upstream && local === i.branch) {
    r = await run(repo, ['push', ...(opts.tags ? ['--follow-tags'] : [])]);
  } else {
    const remote = opts.remote ? await remoteName(repo, opts.remote) : remotes.includes('origin') ? 'origin' : remotes[0];
    const remoteBranch = refName(opts.remoteBranch || local, 'remote branch name');
    const args = ['push'];
    if (opts.setUpstream !== false) args.push('-u');
    if (opts.force) args.push('--force-with-lease');
    if (opts.tags) args.push('--follow-tags');
    args.push(remote, `refs/heads/${local}:refs/heads/${remoteBranch}`);
    r = await run(repo, args);
  }
  return (r.stdout + r.stderr).trim();
}

// ---------- Stash ----------
async function stashList(repo) {
  const fmt = ['%gd', '%H', '%ct', '%gs'].join('%x1f');
  const r = await run(repo, ['stash', 'list', `--format=${fmt}`], { allowFail: true });
  if (r.code !== 0) return [];
  return r.stdout
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [ref, hash, time, subject] = line.split(US);
      // subject looks like "On main: my message" or "WIP on main: abc1234 last commit"
      const m = /^(?:WIP on|On) ([^:]+): (.*)$/.exec(subject || '');
      const auto = (subject || '').startsWith('WIP on');
      return {
        ref,
        hash,
        time: Number(time) * 1000,
        branch: m ? m[1] : '',
        // unnamed stashes get "WIP on <branch>" instead of the base commit's subject
        message: m ? (auto ? `WIP on ${m[1]}` : m[2]) : subject,
        auto,
      };
    });
}

async function stashSave(repo, message, { includeUntracked = true, keepIndex = false } = {}) {
  if (message !== undefined && message !== null && message !== '') str(message, 'stash message', 1000);
  const args = ['stash', 'push'];
  if (includeUntracked) args.push('--include-untracked');
  if (keepIndex) args.push('--keep-index');
  if (message) args.push('-m', message);
  const r = await run(repo, args);
  return (r.stdout + r.stderr).trim();
}

async function stashApply(repo, ref, { pop = false } = {}) {
  const r = await run(repo, ['stash', pop ? 'pop' : 'apply', stashRef(ref)]);
  return (r.stdout + r.stderr).trim();
}

async function stashDrop(repo, ref) {
  const r = await run(repo, ['stash', 'drop', stashRef(ref)]);
  return (r.stdout + r.stderr).trim();
}

async function hasRev(repo, rev) {
  const r = await run(repo, ['rev-parse', '--verify', '-q', rev], { allowFail: true });
  return r.code === 0;
}

// Files in a stash: tracked changes (stash vs its base) + untracked files (stored in the 3rd parent)
async function stashDetails(repo, ref) {
  const sha = (await run(repo, ['rev-parse', '--verify', stashRef(ref)])).stdout.trim();
  const tracked = parseNameStatusZ((await run(repo, ['diff', '--name-status', '-M', '-z', `${sha}^1`, sha, '--'])).stdout);
  let untracked = [];
  if (await hasRev(repo, `${sha}^3`)) {
    const ls = (await run(repo, ['ls-tree', '-r', '--name-only', '-z', `${sha}^3`])).stdout;
    untracked = ls.split('\0').filter(Boolean).map((p) => ({ code: '?', path: p, label: 'untracked', untracked: true }));
  }
  return { ref, hash: sha, files: [...tracked, ...untracked] };
}

async function stashFileDiff(repo, sha, file, { untracked = false } = {}) {
  hash(sha, 'stash');
  relPath(file);
  const args = untracked
    ? ['show', '--no-color', '--no-ext-diff', '--format=', `${sha}^3`, '--', file]
    : ['diff', '--no-color', '--no-ext-diff', '-M', `${sha}^1`, sha, '--', file];
  const { stdout } = await run(repo, args);
  return { text: stdout };
}

async function init(dir) {
  await run(dir, ['init']);
  return dir;
}

// Accepts https://, http://, ssh://, git:// and scp-style git@host:path URLs only.
function cloneUrl(v) {
  str(v, 'repository URL', 2048);
  v = v.trim();
  const ok = /^(https?|ssh|git):\/\/[^\s]+$/i.test(v) || /^[\w.-]+@[\w.-]+:[^\s]+$/.test(v);
  if (!ok || v.startsWith('-') || v.includes('::')) {
    throw new Error('Unsupported URL. Use an https:// link (or ssh:// / git@host:path).');
  }
  return v;
}

async function clone(url, parentDir) {
  url = cloneUrl(url);
  let name = url.replace(/[?#].*$/, '').replace(/\/+$/, '').split(/[/:]/).pop().replace(/\.git$/i, '');
  if (!/^[\w.-]{1,100}$/.test(name) || name === '.' || name === '..') name = 'repository';
  const dest = path.join(parentDir, name);
  if (fs.existsSync(dest)) throw new Error(`A folder named "${name}" already exists there.`);
  await run(parentDir, ['clone', '--', url, name]);
  return dest;
}

module.exports = {
  isRepo, info, status, refs, log, search, diffFile, commitDetails, commitFileDiff,
  stage, unstage, stageAll, unstageAll, discard, commit, lastCommitMessage,
  checkout, checkoutCommit, createBranch, deleteBranch, createTag, merge,
  fetch, pull, push, init, clone,
  stashList, stashSave, stashApply, stashDrop, stashDetails, stashFileDiff,
};
