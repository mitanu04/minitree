/* MiniTree renderer — plain JS, no framework. */
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
// `api` is provided by preload.js via contextBridge (window.api)

const LANE_W = 16;
const ROW_H = 26;
const clip = (text) => (window.copyText ? window.copyText(text) : navigator.clipboard.writeText(text));
const COLORS = ['#60a5fa', '#34d399', '#f472b6', '#fbbf24', '#a78bfa', '#2dd4bf', '#fb923c', '#c084fc', '#a3e635', '#f87171'];

const S = {
  repo: null,
  info: null,
  status: { staged: [], unstaged: [] },
  refs: { local: [], remote: {}, tags: [] },
  commits: [],
  edges: [],
  lanes: 1,
  head: null,
  hasMore: false,
  logLimit: 1000,
  searchResults: null, // array when a search is active
  searchText: '',
  view: 'welcome',
  selCommit: null,
  selCommitFile: null,
  commitDetail: null,
  selFile: null, // {list: 'staged'|'unstaged', path, code}
  stashes: [],
  selStash: null, // stash ref, e.g. "stash@{0}"
  stashDetail: null,
  selStashFile: null,
  busy: false,
};

// ================= Utilities =================
function toast(msg, { error = false, ms } = {}) {
  if (!msg) return;
  const t = document.createElement('div');
  t.className = 'toast' + (error ? ' error' : '');
  t.textContent = msg;
  t.onclick = () => t.remove();
  $('#toasts').appendChild(t);
  setTimeout(() => t.remove(), ms ?? (error ? 12000 : 4000));
}

function setMsg(text, busy = false) {
  const m = $('#sb-msg');
  m.textContent = text || '';
  m.classList.toggle('busy', busy);
}

async function op(label, fn, { refresh = true, quiet = false } = {}) {
  if (S.busy) return;
  S.busy = true;
  setMsg(label + '…', true);
  updateToolbar();
  try {
    const r = await fn();
    setMsg(label + ' — done');
    if (!quiet && typeof r === 'string' && r.trim()) toast(r.trim());
    return r;
  } catch (e) {
    setMsg(label + ' — failed');
    toast(e.message, { error: true });
    throw e;
  } finally {
    S.busy = false;
    if (refresh) await refreshAll();
    updateToolbar();
  }
}

function relTime(ms) {
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  const time = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  if (sameDay) return `Today ${time}`;
  const y = new Date(now); y.setDate(now.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return `Yesterday ${time}`;
  return `${pad(d.getDate())}.${pad(d.getMonth() + 1)}.${d.getFullYear()} ${time}`;
}

function splitPath(p) {
  const i = p.lastIndexOf('/');
  return i === -1 ? { name: p, dir: '' } : { name: p.slice(i + 1), dir: p.slice(0, i) };
}

// ================= Context menu =================
function menu(e, items) {
  e.preventDefault();
  e.stopPropagation();
  const m = $('#ctx');
  m.innerHTML = '';
  for (const it of items) {
    if (!it) continue;
    if (it === '-') { m.insertAdjacentHTML('beforeend', '<div class="sep"></div>'); continue; }
    const d = document.createElement('div');
    d.className = 'mi' + (it.danger ? ' danger' : '') + (it.disabled ? ' disabled' : '');
    d.textContent = it.label;
    d.onclick = () => { hideMenu(); it.action(); };
    m.appendChild(d);
  }
  m.classList.remove('hidden');
  const r = m.getBoundingClientRect();
  m.style.left = Math.min(e.clientX, innerWidth - r.width - 6) + 'px';
  m.style.top = Math.min(e.clientY, innerHeight - r.height - 6) + 'px';
}
function hideMenu() { $('#ctx').classList.add('hidden'); }
document.addEventListener('click', hideMenu);
window.addEventListener('blur', hideMenu);

// ================= Modal =================
/**
 * ask({ title, message, input: {value, placeholder}, select: {options:[...], value}, checkbox: {label, checked},
 *       okText, danger, cancel:false, pre })
 * -> Promise<{ok, value, checked}>
 */
function ask(o) {
  return new Promise((resolve) => {
    const wrap = $('#modal-wrap');
    const m = $('#modal');
    m.innerHTML = `
      <h3>${esc(o.title || '')}</h3>
      ${o.message ? `<p>${esc(o.message)}</p>` : ''}
      ${o.pre ? `<pre>${esc(o.pre)}</pre>` : ''}
      ${o.input ? `<input type="text" id="m-input" placeholder="${esc(o.input.placeholder || '')}" value="${esc(o.input.value || '')}" spellcheck="false" />` : ''}
      ${o.select ? `<select id="m-select">${o.select.options.map((x) => `<option ${x === o.select.value ? 'selected' : ''}>${esc(x)}</option>`).join('')}</select>` : ''}
      ${o.checkbox ? `<label class="chk"><input type="checkbox" id="m-check" ${o.checkbox.checked ? 'checked' : ''}/> ${esc(o.checkbox.label)}</label>` : ''}
      ${(o.checks || []).map((c, i) => `<label class="chk"><input type="checkbox" class="m-checks" data-i="${i}" ${c.checked ? 'checked' : ''}/> ${esc(c.label)}</label>`).join('')}
      <div class="actions">
        ${o.cancel === false ? '' : '<button class="btn" id="m-cancel">Cancel</button>'}
        <button class="btn ${o.danger ? 'danger' : 'primary'}" id="m-ok">${esc(o.okText || 'OK')}</button>
      </div>`;
    wrap.classList.remove('hidden');
    const input = $('#m-input');
    const done = (ok) => {
      wrap.classList.add('hidden');
      document.removeEventListener('keydown', key, true);
      resolve({
        ok,
        value: input ? input.value.trim() : $('#m-select') ? $('#m-select').value : undefined,
        checked: $('#m-check') ? $('#m-check').checked : undefined,
        checks: $$('.m-checks').map((c) => c.checked),
      });
    };
    const key = (e) => {
      if (e.key === 'Escape') { e.stopPropagation(); done(false); }
      if (e.key === 'Enter') { e.stopPropagation(); e.preventDefault(); done(true); }
    };
    document.addEventListener('keydown', key, true);
    $('#m-ok').onclick = () => done(true);
    if ($('#m-cancel')) $('#m-cancel').onclick = () => done(false);
    wrap.onmousedown = (e) => { if (e.target === wrap) done(false); };
    setTimeout(() => (input ? (input.focus(), input.select()) : $('#m-ok').focus()), 0);
  });
}
const confirmBox = async (title, message, okText = 'OK', danger = false) => (await ask({ title, message, okText, danger })).ok;

// ================= Repo loading =================
async function loadStoreAndStart() {
  const store = await api.store();
  renderRepoSelect(store);
  if (store.last && store.repos.includes(store.last)) await openRepo(store.last, false);
  else showView('welcome');
}

let lastStore = { repos: [] };
function renderRepoSelect(store) {
  if (store) lastStore = store;
  const list = $('#tab-list');
  list.innerHTML = '';
  for (const r of lastStore.repos) {
    const active = r === S.repo;
    const t = document.createElement('button');
    t.className = 'tab' + (active ? ' active' : '');
    t.setAttribute('role', 'tab');
    t.setAttribute('aria-selected', active ? 'true' : 'false');
    t.title = r;
    const name = r.split(/[\\/]/).pop();
    const br = active && S.info ? S.info.branch || (S.info.detached ? '@' + S.info.detached : '') : '';
    t.innerHTML = `<span class="tab-dot"></span><span class="tab-name">${esc(name)}</span>${br ? `<span class="tab-br">${esc(br)}</span>` : ''}<span class="tab-x" title="Close (remove from list)">×</span>`;
    t.onclick = (e) => {
      if (e.target.classList.contains('tab-x')) return closeTab(r);
      if (!active) openRepo(r, false);
    };
    t.onauxclick = (e) => e.button === 1 && closeTab(r);
    t.oncontextmenu = (e) =>
      menu(e, [
        { label: 'Show in Explorer', action: () => api.openPath(r).catch(showError) },
        { label: 'Copy path', action: () => clip(r) },
        '-',
        { label: 'Remove from list', danger: true, action: () => closeTab(r) },
      ]);
    list.appendChild(t);
  }
}
async function closeTab(r) {
  const store = await api.removeRepo(r);
  renderRepoSelect(store);
  if (r !== S.repo) return;
  S.repo = null;
  if (store.repos.length) openRepo(store.repos[0], false);
  else showView('welcome');
}

async function openRepo(dir, add = true) {
  try {
    const top = add ? await api.addRepo(dir) : dir;
    if (!add) await api.setLastRepo(dir);
    S.repo = top;
    S.selCommit = null;
    S.selFile = null;
    S.commitDetail = null;
    S.logLimit = 1000;
    S.searchResults = null;
    S.searchText = '';
    $('#f-search').value = '';
    renderRepoSelect(await api.store());
    await refreshAll();
    showView(S.status.staged.length + S.status.unstaged.length ? 'status' : 'history');
  } catch (e) {
    toast(e.message, { error: true });
    if (!add) {
      // Repo vanished from disk
      if (await confirmBox('Repository not found', `${dir}\n\nRemove it from the list?`, 'Remove')) {
        renderRepoSelect(await api.removeRepo(dir));
      }
      S.repo = null;
      showView('welcome');
    }
  }
}

async function refreshAll() {
  if (!S.repo) return updateToolbar();
  const repo = S.repo;
  try {
    const [info, status, refs, commits, stashes] = await Promise.all([
      api.git('info', repo),
      api.git('status', repo),
      api.git('refs', repo),
      api.git('log', repo, { limit: S.logLimit, scope: F.scope, remotes: F.remotes }),
      api.git('stashList', repo),
    ]);
    if (repo !== S.repo) return;
    Object.assign(S, { info, status, refs, stashes });
    Object.assign(S, { commits: commits.commits, edges: commits.edges, lanes: commits.lanes, head: commits.head, hasMore: commits.hasMore });
  } catch (e) {
    toast(e.message, { error: true });
  }
  renderSidebar();
  updateToolbar();
  renderStatusBar();
  if (S.view === 'history') renderHistory();
  if (S.view === 'status') renderStatusView();
  if (S.view === 'stash') renderStashView();
}

let refreshTimer = null;
function softRefresh() {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => !S.busy && refreshAll(), 150);
}

// ================= Views =================
function showView(v) {
  if (!S.repo) v = 'welcome';
  S.view = v;
  $$('.view').forEach((el) => el.classList.toggle('active', el.id === 'view-' + v));
  $$('.side-item.nav').forEach((el) => el.classList.toggle('active', el.dataset.view === v));
  if (v === 'history') renderHistory();
  if (v === 'status') renderStatusView();
  if (v === 'stash') renderStashView();
  if (v !== 'stash') $$('#stash-list .side-item').forEach((el) => el.classList.remove('active'));
  updateToolbar();
}

function updateToolbar() {
  const has = !!S.repo;
  const i = S.info || {};
  $$('#toolbar .tb').forEach((b) => (b.disabled = !has || S.busy));
  if (has && !S.busy) $('#tb-stash').disabled = !(S.status.staged.length + S.status.unstaged.length);
  $('#badge-ahead').textContent = i.ahead ? i.ahead : '';
  $('#badge-behind').textContent = i.behind ? i.behind : '';
  renderRepoSelect();
  document.title = has ? `MiniTree — ${i.name || ''}` : 'MiniTree';
}

function renderStatusBar() {
  const i = S.info || {};
  let b = i.branch ? `⑂ ${i.branch}` : i.detached ? `HEAD detached at ${i.detached}` : '';
  if (i.upstream) b += `  →  ${i.upstream}` + (i.ahead || i.behind ? `  (↑${i.ahead} ↓${i.behind})` : '  (up to date)');
  $('#sb-branch').textContent = b;
  $('#sb-state').textContent = i.state ? `● ${i.state.toUpperCase()} in progress` : '';
}

// ================= Sidebar =================
const collapsed = new Set(JSON.parse(localStorageSafe('collapsed') || '[]'));
// In the VS Code extension the extension keeps these settings (window.mtStorage); in the desktop app, localStorage.
function localStorageSafe(k, v) {
  try {
    const store = window.mtStorage || localStorage;
    if (v === undefined) return store.getItem(k);
    store.setItem(k, v);
  } catch { return null; }
}

function renderSidebar() {
  const n = S.status.staged.length + S.status.unstaged.length;
  $('#status-count').textContent = n || '';

  // Local branches
  const bl = $('#branch-list');
  bl.innerHTML = '';
  for (const b of S.refs.local) {
    const d = document.createElement('div');
    d.className = 'side-item' + (b.current ? ' current' : '');
    const track = b.track ? b.track.replace(/[\[\]]/g, '').replace('ahead ', '↑').replace('behind ', '↓').replace(', ', ' ') : '';
    const col = tipColor(b.sha);
    d.innerHTML = `<span class="dot" style="--c:${col}"></span><span class="name">${esc(b.name)}</span><span class="track">${esc(track)}</span>`;
    d.title = b.upstream ? `${b.name} → ${b.upstream}` : b.name;
    d.ondblclick = () => !b.current && doCheckout(b.name);
    d.onclick = () => jumpTo(b.sha);
    d.oncontextmenu = (e) => menu(e, branchMenu(b));
    bl.appendChild(d);
  }
  if (!S.refs.local.length) bl.innerHTML = '<div class="side-item" style="color:var(--muted)">No branches yet</div>';

  // Remotes
  const rl = $('#remote-list');
  rl.innerHTML = '';
  for (const [remote, branches] of Object.entries(S.refs.remote)) {
    const g = document.createElement('div');
    const key = 'remote:' + remote;
    g.className = 'side-head remote-head' + (collapsed.has(key) ? ' collapsed' : '');
    g.innerHTML = `<svg class="i sm" viewBox="0 0 24 24" aria-hidden="true"><path d="M7 18h10a4 4 0 0 0 .6-8A6 6 0 0 0 6.2 9 4.5 4.5 0 0 0 7 18z"/></svg>REMOTE BRANCHES · ${esc(remote)}`;
    g.onclick = () => { toggleCollapsed(key); renderSidebar(); };
    g.oncontextmenu = (e) =>
      menu(e, [{ label: `Fetch ${remote}`, action: () => op(`Fetching ${remote}`, () => api.git('fetch', S.repo, { all: false, remote, prune: true })).catch(() => {}) }]);
    rl.appendChild(g);
    if (collapsed.has(key)) continue;
    for (const b of branches) {
      const d = document.createElement('div');
      d.className = 'side-item remote';
      const loc = S.refs.local.find((l) => l.upstream === b.name);
      const behind = loc && /behind (\d+)/.exec(loc.track || '');
      d.innerHTML = `<span class="dot hollow" style="--c:${tipColor(b.sha)}"></span><span class="name"><span class="pfx">${esc(remote)}/</span>${esc(b.branch)}</span>${behind ? `<span class="new">↓${behind[1]} new</span>` : ''}`;
      d.title = b.name;
      d.onclick = () => jumpTo(b.sha);
      d.ondblclick = () => doCheckout(b.name, true);
      d.oncontextmenu = (e) =>
        menu(e, [
          { label: `Checkout ${b.name}…`, action: () => doCheckout(b.name, true) },
          { label: `Merge ${b.name} into current`, action: () => doMerge(b.name) },
          { label: `Pull ${b.name} into current`, disabled: !S.info?.branch, action: () => op(`Pulling ${b.name}`, () => api.git('pull', S.repo, { remote, branch: b.branch })).catch(() => {}) },
          '-',
          { label: 'Copy name', action: () => clip(b.name) },
        ]);
      rl.appendChild(d);
    }
  }
  if (!Object.keys(S.refs.remote).length) rl.innerHTML = '<div class="side-head">REMOTE BRANCHES</div><div class="side-item" style="color:var(--muted)">No remotes</div>';

  // Stashes
  const stl = $('#stash-list');
  $('.side-head[data-target="stash-list"]').classList.toggle('collapsed', collapsed.has('stashes'));
  stl.innerHTML = '';
  if (!collapsed.has('stashes')) {
    for (const st of S.stashes) {
      const d = document.createElement('div');
      d.className = 'side-item' + (S.view === 'stash' && S.selStash === st.ref ? ' active' : '');
      d.innerHTML = `<span class="si-ic">⧉</span><span class="name">${esc(st.message || st.ref)}</span><span class="when">${esc(shortAge(st.time))}</span>`;
      d.title = `${st.ref} — on ${st.branch}\n${st.message}\n${new Date(st.time).toLocaleString()}`;
      d.onclick = () => openStash(st.ref);
      d.oncontextmenu = (e) => menu(e, stashMenu(st));
      stl.appendChild(d);
    }
    if (!S.stashes.length) stl.innerHTML = '<div class="side-item" style="color:var(--muted)">No stashes</div>';
  }

  // Tags
  const tl = $('#tag-list');
  const tagHead = $('.side-head[data-target="tag-list"]');
  tagHead.classList.toggle('collapsed', collapsed.has('tags'));
  tl.innerHTML = '';
  if (!collapsed.has('tags')) {
    for (const t of S.refs.tags) {
      const d = document.createElement('div');
      d.className = 'side-item';
      d.innerHTML = `<span class="si-ic">🏷</span><span class="name">${esc(t.name)}</span>`;
      d.onclick = () => jumpTo(t.sha);
      d.oncontextmenu = (e) =>
        menu(e, [
          { label: `Checkout tag ${t.name} (detached)`, action: () => doCheckoutCommit(t.name) },
          { label: 'Copy name', action: () => clip(t.name) },
        ]);
      tl.appendChild(d);
    }
    if (!S.refs.tags.length) tl.innerHTML = '<div class="side-item" style="color:var(--muted)">No tags</div>';
  }
}

function toggleCollapsed(key) {
  collapsed.has(key) ? collapsed.delete(key) : collapsed.add(key);
  localStorageSafe('collapsed', JSON.stringify([...collapsed]));
}
$('.side-head[data-target="tag-list"]').onclick = () => { toggleCollapsed('tags'); renderSidebar(); };
$('.side-head[data-target="stash-list"]').onclick = () => { toggleCollapsed('stashes'); renderSidebar(); };

function branchMenu(b) {
  const cur = S.info?.branch;
  return [
    { label: `Checkout ${b.name}`, action: () => doCheckout(b.name), disabled: b.current },
    { label: `Merge ${b.name} into ${cur || 'current'}`, action: () => doMerge(b.name), disabled: b.current || !cur },
    { label: `New branch from ${b.name}…`, action: () => doNewBranch(b.name) },
    '-',
    { label: 'Copy name', action: () => clip(b.name) },
    '-',
    { label: `Delete ${b.name}…`, action: () => doDeleteBranch(b.name), disabled: b.current, danger: true },
  ];
}

$$('.side-item.nav').forEach((el) => (el.onclick = () => showView(el.dataset.view)));

function jumpTo(sha) {
  if (S.searchResults) clearSearch();
  showView('history');
  selectCommit(sha, true);
}

// ================= History =================
function remoteNames() { return new Set(Object.keys(S.refs.remote)); }

function tipColor(sha) {
  const c = sha && S.commits && S.commits.find((x) => x.hash === sha || x.hash.startsWith(sha) || sha.startsWith(x.hash));
  return c && c.graph ? laneColor(c.graph.color) : 'var(--muted)';
}

function refBadges(refs, color) {
  const remotes = remoteNames();
  return refs
    .filter((r) => r.type !== 'head')
    .map((r) => {
      let type = r.type;
      if (type === 'remote' && !remotes.has(r.name.split('/')[0])) type = 'local'; // local branch with a slash in its name
      const ic = type === 'tag' ? '🏷 ' : type === 'remote' ? '<svg class="i xs" viewBox="0 0 24 24" aria-hidden="true"><path d="M7 18h10a4 4 0 0 0 .6-8A6 6 0 0 0 6.2 9 4.5 4.5 0 0 0 7 18z"/></svg>' : '';
      return `<span class="ref ${type}${r.current ? ' current' : ''}" style="--c:${color || 'var(--accent)'}">${ic}${esc(r.name)}</span>`;
    })
    .join('');
}

// ---- filter / search state (persisted) ----
const F = Object.assign(
  { scope: 'all', remotes: true, field: 'any' },
  JSON.parse(localStorageSafe('history-filter') || '{}')
);
const saveFilter = () => localStorageSafe('history-filter', JSON.stringify({ scope: F.scope, remotes: F.remotes, field: F.field }));

function displayedCommits() {
  return S.searchResults || S.commits;
}

// Smooth S-curve between two points one or more rows apart
function curve(x1, y1, x2, y2) {
  const h = y2 - y1;
  return `C${x1},${y1 + h * 0.5} ${x2},${y2 - h * 0.5} ${x2},${y2}`;
}

function laneColor(i) {
  return COLORS[i % COLORS.length];
}

function buildGraphSvg(off, widthPx) {
  const X = (i) => 11 + i * LANE_W;
  const Y = (r) => (r + off) * ROW_H + ROW_H / 2;
  const n = S.commits.length;
  const height = (n + off) * ROW_H;
  const paths = [];
  for (const e of S.edges) {
    const x1 = X(e.fromCol), y1 = Y(e.from);
    const xl = X(e.lane);
    let d = `M${x1},${y1}`;
    if (e.to >= n) {
      // parent is below the loaded history: run to the bottom edge
      if (e.lane !== e.fromCol) d += ` ${curve(x1, y1, xl, Y(e.from + 1))}`;
      d += ` L${xl},${height}`;
    } else if (e.to === e.from + 1) {
      d += e.fromCol === e.toCol ? ` L${X(e.toCol)},${Y(e.to)}` : ` ${curve(x1, y1, X(e.toCol), Y(e.to))}`;
    } else {
      if (e.lane !== e.fromCol) d += ` ${curve(x1, y1, xl, Y(e.from + 1))}`;
      d += ` L${xl},${Y(e.to - 1)}`;
      d += e.lane === e.toCol ? ` L${xl},${Y(e.to)}` : ` ${curve(xl, Y(e.to - 1), X(e.toCol), Y(e.to))}`;
    }
    paths.push(`<path d="${d}" stroke="${laneColor(e.color)}"/>`);
  }
  // Uncommitted changes: dashed link from the WIP dot to HEAD
  let wip = '';
  const headRow = S.commits.findIndex((c) => c.hash === S.head);
  if (off && headRow !== -1) {
    const hx = X(S.commits[headRow].graph.col);
    wip = `<path d="M${hx},${ROW_H / 2} L${hx},${Y(headRow)}" stroke="#8b8e95" stroke-dasharray="4 3"/>
      <circle cx="${hx}" cy="${ROW_H / 2}" r="5" fill="#1e1f22" stroke="#8b8e95" stroke-width="2"/>`;
  } else if (off) {
    wip = `<circle cx="${X(0)}" cy="${ROW_H / 2}" r="5" fill="#1e1f22" stroke="#8b8e95" stroke-width="2"/>`;
  }
  const nodes = S.commits.map((c, r) => {
    const cx = X(c.graph.col), cy = Y(r), col = laneColor(c.graph.color);
    if (c.hash === S.head) {
      return `<circle cx="${cx}" cy="${cy}" r="7" fill="none" stroke="${col}" stroke-width="2" opacity="0.55"/><circle cx="${cx}" cy="${cy}" r="4.5" fill="#fff" stroke="${col}" stroke-width="2.5"/>`;
    }
    if (c.parents.length > 1) return `<circle cx="${cx}" cy="${cy}" r="3.6" fill="${col}" stroke="#1e1f22" stroke-width="1.5"/>`;
    return `<circle cx="${cx}" cy="${cy}" r="4.6" fill="${col}" stroke="#1e1f22" stroke-width="1.5"/>`;
  });
  return `<svg id="graph-svg" width="${widthPx}" height="${height}" style="width:${widthPx}px;height:${height}px">
    <g fill="none" stroke-width="2" stroke-linecap="round">${paths.join('')}</g>${wip}${nodes.join('')}</svg>`;
}

function renderHistory() {
  const list = $('#commit-list');
  const scroll = list.scrollTop;
  const searching = !!S.searchResults;
  const commits = displayedCommits();
  const n = S.status.staged.length + S.status.unstaged.length;
  const showWip = !searching && n > 0;
  const lanes = Math.min(S.lanes || 1, 28);
  const graphPx = searching ? 0 : Math.max(lanes * LANE_W + 10, 40);
  $('.table-head .c-graph').style.width = Math.max(graphPx, 0) + 'px';
  $('.table-head .c-graph').style.display = searching ? 'none' : '';

  let html = '';
  if (searching) {
    html += `<div class="search-info">${S.searchResults.length} commit${S.searchResults.length === 1 ? '' : 's'} matching “${esc(S.searchText)}”${S.searchResults.length >= 500 ? ' (first 500)' : ''} <button class="mini" id="clear-search">Clear search</button></div>`;
  }
  if (showWip) {
    html += `<div class="crow uncommitted-row" data-hash="__wip"><div class="c-graph" style="width:${graphPx}px"></div><div class="c-desc uncommitted">Uncommitted changes (${n})</div><div class="c-date"></div><div class="c-author"></div><div class="c-hash">*</div></div>`;
  }
  const graphCell = searching ? '' : `<div class="c-graph" style="width:${graphPx}px"></div>`;
  for (const c of commits) {
    html += `<div class="crow${c.hash === S.selCommit ? ' sel' : ''}${c.hash === S.head ? ' head' : ''}" data-hash="${c.hash}">
      ${graphCell}
      <div class="c-desc" title="${esc(c.subject)}">${refBadges(c.refs, c.graph ? laneColor(c.graph.color) : null)}${searching ? highlight(c.subject, S.searchText) : esc(c.subject)}</div>
      <div class="c-date">${relTime(c.time)}</div>
      <div class="c-author" title="${esc(c.email)}">${searching ? highlight(c.author, S.searchText) : esc(c.author)}</div>
      <div class="c-hash">${c.hash.slice(0, 7)}</div></div>`;
  }
  if (!searching && S.hasMore) {
    html += `<div class="load-more"><button class="mini" id="load-more">Load ${LOG_STEP} more commits</button></div>`;
  }
  if (!commits.length && !showWip) {
    html += searching
      ? '<div class="empty">No commits match your search.</div>'
      : '<div class="empty">No commits yet. Stage some files and make your first commit.</div>';
  }
  list.innerHTML = (searching ? '' : buildGraphSvg(showWip ? 1 : 0, graphPx)) + html;
  list.scrollTop = scroll;
  $('#load-more') && ($('#load-more').onclick = loadMore);
  $('#clear-search') && ($('#clear-search').onclick = clearSearch);

  if (S.selCommit && !commits.some((c) => c.hash === S.selCommit)) S.selCommit = null;
  if (!S.selCommit && commits.length) selectCommit(commits[0].hash);
  else if (S.selCommit) loadCommitDetail(S.selCommit, true);
  else { $('#commit-meta').innerHTML = ''; $('#commit-files').innerHTML = ''; diffPlaceholder('#commit-diff', 'No commit selected'); }
}

function highlight(text, q) {
  const t = String(text ?? '');
  const i = q ? t.toLowerCase().indexOf(q.toLowerCase()) : -1;
  if (i === -1) return esc(t);
  return esc(t.slice(0, i)) + '<mark>' + esc(t.slice(i, i + q.length)) + '</mark>' + esc(t.slice(i + q.length));
}

const LOG_STEP = 1000;
function loadMore() {
  S.logLimit += LOG_STEP;
  refreshAll();
}

// ---- filter bar ----
$('#f-scope').value = F.scope;
$('#f-remotes').checked = F.remotes;
$('#f-field').value = F.field;
$('#f-scope').onchange = (e) => { F.scope = e.target.value; $('#f-remotes').disabled = F.scope !== 'all'; saveFilter(); refreshAll(); };
$('#f-remotes').disabled = F.scope !== 'all';
$('#f-remotes').onchange = (e) => { F.remotes = e.target.checked; saveFilter(); refreshAll(); };
$('#f-field').onchange = (e) => { F.field = e.target.value; saveFilter(); if (S.searchText) runSearch(); };
let searchTimer = null;
$('#f-search').addEventListener('input', () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(runSearch, 300);
});
$('#f-search').addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { $('#f-search').value = ''; clearSearch(); }
  if (e.key === 'Enter') { clearTimeout(searchTimer); runSearch(); }
});

let searchToken = 0;
async function runSearch() {
  const q = $('#f-search').value.trim();
  if (!q) return clearSearch();
  const tok = ++searchToken;
  setMsg('Searching…', true);
  try {
    const res = await api.git('search', S.repo, q, { field: F.field });
    if (tok !== searchToken) return;
    S.searchText = q;
    S.searchResults = res;
    S.selCommit = null;
    setMsg(`${res.length} result${res.length === 1 ? '' : 's'}`);
    $('#commit-list').scrollTop = 0;
    renderHistory();
  } catch (e) {
    setMsg('Search failed');
    toast(e.message, { error: true });
  }
}

function clearSearch() {
  searchToken++;
  const had = !!S.searchResults;
  S.searchResults = null;
  S.searchText = '';
  $('#f-search').value = '';
  if (had) { S.selCommit = null; renderHistory(); setMsg(''); }
}

$('#commit-list').addEventListener('click', (e) => {
  const row = e.target.closest('.crow');
  if (!row) return;
  if (row.dataset.hash === '__wip') return showView('status');
  selectCommit(row.dataset.hash);
});
$('#commit-list').addEventListener('dblclick', (e) => {
  // double-click a search result to show it in the full graph
  const row = e.target.closest('.crow');
  if (!row || !S.searchResults || row.dataset.hash === '__wip') return;
  const h = row.dataset.hash;
  clearSearch();
  if (S.commits.some((c) => c.hash === h)) selectCommit(h, true);
  else toast('That commit is beyond the loaded history or hidden by the branch filter. Use "Load more" or show all branches.', { ms: 5000 });
});
$('#commit-list').addEventListener('contextmenu', (e) => {
  const row = e.target.closest('.crow');
  if (!row || row.dataset.hash === '__wip') return;
  const c = displayedCommits().find((x) => x.hash === row.dataset.hash);
  if (!c) return;
  selectCommit(c.hash);
  menu(e, [
    { label: 'Checkout this commit (detached)…', action: () => doCheckoutCommit(c.hash) },
    { label: 'New branch here…', action: () => doNewBranch(c.hash) },
    { label: 'New tag here…', action: () => doTag(c.hash) },
    '-',
    { label: 'Copy SHA', action: () => clip(c.hash) },
    { label: 'Copy message', action: () => clip(c.subject) },
  ]);
});
$('#commit-list').addEventListener('keydown', (e) => {
  if (!['ArrowDown', 'ArrowUp'].includes(e.key)) return;
  e.preventDefault();
  const list = displayedCommits();
  const i = list.findIndex((c) => c.hash === S.selCommit);
  const j = Math.max(0, Math.min(list.length - 1, i + (e.key === 'ArrowDown' ? 1 : -1)));
  if (list[j]) selectCommit(list[j].hash, true);
});

function selectCommit(hash, scroll = false) {
  if (!hash) return;
  if (!displayedCommits().some((c) => c.hash === hash)) {
    if (S.searchResults) { clearSearch(); return selectCommit(hash, scroll); }
    // A ref may point to a commit beyond the loaded history or hidden by the filter
    toast('That commit is not in the loaded history. Try "Load more" or "All branches".', { ms: 4000 });
    return;
  }
  S.selCommit = hash;
  $$('#commit-list .crow').forEach((r) => r.classList.toggle('sel', r.dataset.hash === hash));
  if (scroll) $(`#commit-list .crow[data-hash="${hash}"]`)?.scrollIntoView({ block: 'nearest' });
  loadCommitDetail(hash);
}

let detailToken = 0;
async function loadCommitDetail(hash, keepFile = false) {
  const tok = ++detailToken;
  let d;
  try {
    d = await api.git('commitDetails', S.repo, hash);
  } catch (e) {
    return toast(e.message, { error: true });
  }
  if (tok !== detailToken) return;
  S.commitDetail = d;
  const short = (h) => `<span class="link" data-jump="${h}">${h.slice(0, 10)}</span>`;
  $('#commit-meta').innerHTML = `
    <div class="msg">${esc(d.message)}</div>
    <div class="kv">
      <div class="k">Commit</div><div class="v">${esc(d.hash)}</div>
      <div class="k">Parents</div><div class="v">${d.parents.map(short).join(', ') || '—'}</div>
      <div class="k">Author</div><div class="v plain">${esc(d.author)} &lt;${esc(d.email)}&gt;</div>
      <div class="k">Date</div><div class="v plain">${new Date(d.time).toLocaleString()}</div>
      ${d.committer !== d.author ? `<div class="k">Committer</div><div class="v plain">${esc(d.committer)}</div>` : ''}
    </div>`;
  $$('#commit-meta [data-jump]').forEach((el) => (el.onclick = () => selectCommit(el.dataset.jump, true)));

  const fl = $('#commit-files');
  fl.innerHTML = d.files.map((f) => fileRow(f, { sel: keepFile && f.path === S.selCommitFile })).join('') || '<div class="empty">No file changes</div>';
  $$('.frow', fl).forEach((row) => {
    row.onclick = () => {
      S.selCommitFile = row.dataset.path;
      $$('.frow', fl).forEach((r) => r.classList.toggle('sel', r === row));
      showCommitFileDiff();
    };
  });
  if (!keepFile || !d.files.some((f) => f.path === S.selCommitFile)) S.selCommitFile = d.files[0]?.path || null;
  $$('.frow', fl).forEach((r) => r.classList.toggle('sel', r.dataset.path === S.selCommitFile));
  if (S.selCommitFile) showCommitFileDiff();
  else diffPlaceholder('#commit-diff', 'No changes');
}

async function showCommitFileDiff() {
  const d = S.commitDetail;
  const file = S.selCommitFile;
  try {
    const r = await api.git('commitFileDiff', S.repo, d.hash, file, d.parents[0]);
    if (S.selCommitFile !== file) return;
    renderDiff('#commit-diff', file, r.text);
  } catch (e) {
    toast(e.message, { error: true });
  }
}

const ST_SVG = {
  plus: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 3.5v9M3.5 8h9"/></svg>',
  minus: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 8h9"/></svg>',
  dots: '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="4" cy="8" r="1.3"/><circle cx="8" cy="8" r="1.3"/><circle cx="12" cy="8" r="1.3"/></svg>',
  arrow: '<svg viewBox="0 0 16 16" aria-hidden="true"><path class="o" d="M3.5 8h8.5M9 5l3 3-3 3"/></svg>',
  copy: '<svg viewBox="0 0 16 16" aria-hidden="true"><path class="o" d="M6 6h6v6H6zM4 10V4h6"/></svg>',
  bang: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 3.5v5.5"/><circle cx="8" cy="12" r="1.2"/></svg>',
  swap: '<svg viewBox="0 0 16 16" aria-hidden="true"><path class="o" d="M4 6h8M10 4l2 2-2 2M12 10H4M6 8l-2 2 2 2"/></svg>',
};
// Status symbols: + added/new, − deleted, ··· modified, → renamed, ⧉ copied, ! conflict, ⇄ type change
const ST = {
  A: ['A', ST_SVG.plus, 'Added'],
  '?': ['A', ST_SVG.plus, 'New file (untracked)'],
  D: ['D', ST_SVG.minus, 'Deleted'],
  M: ['M', ST_SVG.dots, 'Modified'],
  R: ['R', ST_SVG.arrow, 'Renamed / moved'],
  C: ['C', ST_SVG.copy, 'Copied'],
  U: ['U', ST_SVG.bang, 'Conflict'],
  T: ['T', ST_SVG.swap, 'Type changed'],
};
(function renderLegend() {
  const pop = $('#sb-legend .lg-pop');
  const seen = new Set();
  pop.innerHTML = '<div class="lg-title">File status</div>' + Object.values(ST)
    .filter(([cls, , tip]) => !seen.has(tip) && seen.add(tip))
    .map(([cls, sym, tip]) => `<div class="lg-row"><span class="st ${cls}">${sym}</span>${tip}</div>`).join('');
  const chip = $('#sb-legend .lg-chip');
  chip.querySelectorAll('.st').forEach((el) => (el.innerHTML = ST[el.classList[1]][1]));
})();
function fileRow(f, { sel = false, action = null } = {}) {
  const { name, dir } = splitPath(f.path);
  const [cls, sym, tip] = ST[f.code] || [esc(f.code), esc(f.code), esc(f.code)];
  const title = f.orig ? `${f.orig} → ${f.path}` : f.path;
  return `<div class="frow${sel ? ' sel' : ''}" data-path="${esc(f.path)}" data-code="${esc(f.code)}" title="${tip}: ${esc(title)}">
    <span class="st ${cls}">${sym}</span><span class="fname">${esc(name)}</span><span class="fdir">${esc(dir)}</span>
    ${action ? `<button class="act">${esc(action)}</button>` : ''}</div>`;
}

// ================= Diff rendering =================
function diffPlaceholder(sel, text) {
  $(sel).innerHTML = `<div class="placeholder">${esc(text)}</div>`;
}

function renderDiff(sel, file, text, headerExtra = '') {
  const el = $(sel);
  if (!text || !text.trim()) {
    el.innerHTML = `<div class="file-head">${esc(file)}</div><div class="placeholder">No textual changes (mode change, empty file or binary)</div>`;
    return;
  }
  if (/^Binary files .* differ$/m.test(text) || /^GIT binary patch/m.test(text)) {
    el.innerHTML = `<div class="file-head">${esc(file)}</div><div class="placeholder">Binary file changed</div>`;
    return;
  }
  const lines = text.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  const MAX = 5000;
  const truncated = lines.length > MAX;
  let oldN = 0, newN = 0, started = false;
  const rows = [];
  for (const line of lines.slice(0, MAX)) {
    if (line.startsWith('@@')) {
      const m = /@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      if (m) { oldN = +m[1]; newN = +m[2]; }
      started = true;
      rows.push(`<tr class="hunk"><td class="ln"></td><td class="ln"></td><td class="code">${esc(line)}</td></tr>`);
      continue;
    }
    if (!started) continue; // skip "diff --git", "index", "---", "+++" headers
    const c = line[0];
    if (c === '+') rows.push(`<tr class="add"><td class="ln"></td><td class="ln">${newN++}</td><td class="code">${esc(line)}</td></tr>`);
    else if (c === '-') rows.push(`<tr class="del"><td class="ln">${oldN++}</td><td class="ln"></td><td class="code">${esc(line)}</td></tr>`);
    else if (c === '\\') rows.push(`<tr class="meta"><td class="ln"></td><td class="ln"></td><td class="code">${esc(line)}</td></tr>`);
    else rows.push(`<tr><td class="ln">${oldN++}</td><td class="ln">${newN++}</td><td class="code">${esc(line)}</td></tr>`);
  }
  el.innerHTML = `<div class="file-head"><span>${esc(file)}</span><span class="tb-spacer"></span>${headerExtra}</div>
    <table>${rows.join('')}</table>${truncated ? `<div class="placeholder">Diff truncated (${lines.length} lines)</div>` : ''}`;
  el.scrollTop = 0;
}

// ================= File status view =================
function renderStatusView() {
  const { staged, unstaged } = S.status;
  const sl = $('#staged-list');
  const ul = $('#unstaged-list');
  const isSel = (list, p) => S.selFile && S.selFile.list === list && S.selFile.path === p;
  sl.innerHTML = staged.map((f) => fileRow(f, { sel: isSel('staged', f.path), action: 'Unstage' })).join('') || '<div class="empty">Nothing staged</div>';
  ul.innerHTML = unstaged.map((f) => fileRow(f, { sel: isSel('unstaged', f.path), action: 'Stage' })).join('') || '<div class="empty">Working tree clean</div>';
  bindFileList(sl, 'staged');
  bindFileList(ul, 'unstaged');

  // keep selection valid
  const all = [...staged.map((f) => ({ ...f, list: 'staged' })), ...unstaged.map((f) => ({ ...f, list: 'unstaged' }))];
  if (!S.selFile || !all.some((f) => f.list === S.selFile.list && f.path === S.selFile.path)) {
    S.selFile = all[0] ? { list: all[0].list, path: all[0].path, code: all[0].code } : null;
    $$('.frow', sl).forEach((r) => r.classList.toggle('sel', S.selFile?.list === 'staged' && r.dataset.path === S.selFile.path));
    $$('.frow', ul).forEach((r) => r.classList.toggle('sel', S.selFile?.list === 'unstaged' && r.dataset.path === S.selFile.path));
  }
  if (S.selFile) showWorkingDiff();
  else diffPlaceholder('#status-diff', 'No changes to show');

  $('#unstage-all').disabled = !staged.length;
  $('#stage-all').disabled = !unstaged.length;
  $('#discard-all').disabled = !unstaged.length;
  const i = S.info || {};
  $('#commit-branch').textContent = i.branch ? `Committing to ${i.branch}` : i.detached ? `Detached HEAD (${i.detached})` : '';
  updateCommitButton();
}

function bindFileList(el, list) {
  $$('.frow', el).forEach((row) => {
    const p = row.dataset.path;
    const code = row.dataset.code;
    row.onclick = (e) => {
      if (e.target.classList.contains('act')) return;
      S.selFile = { list, path: p, code };
      $$('#view-status .frow').forEach((r) => r.classList.remove('sel'));
      row.classList.add('sel');
      showWorkingDiff();
    };
    row.ondblclick = () => (list === 'staged' ? unstage([p]) : stage([p]));
    const btn = $('.act', row);
    if (btn) btn.onclick = (e) => { e.stopPropagation(); list === 'staged' ? unstage([p]) : stage([p]); };
    row.oncontextmenu = (e) =>
      menu(e, [
        list === 'staged' ? { label: 'Unstage', action: () => unstage([p]) } : { label: 'Stage', action: () => stage([p]) },
        list === 'unstaged' ? { label: 'Discard changes…', action: () => discard([p]), danger: true } : null,
        '-',
        { label: 'Stash all changes…', action: () => doStash() },
        '-',
        { label: 'Open file', action: () => openFile(joinPath(S.repo, p)) },
        { label: 'Show in Explorer', action: () => api.showItem(joinPath(S.repo, p)).catch(showError) },
        { label: 'Copy path', action: () => clip(p) },
      ]);
  });
}

const showError = (e) => toast(e.message, { error: true });

async function openFile(full) {
  try {
    if ((await api.openPath(full)) === 'shown') toast('Programs and scripts are shown in Explorer instead of being run.', { ms: 5000 });
  } catch (e) {
    showError(e);
  }
}

function joinPath(a, b) {
  const sep = a.includes('\\') ? '\\' : '/';
  return a.replace(/[\\/]+$/, '') + sep + b.replace(/\//g, sep);
}

let wdToken = 0;
async function showWorkingDiff() {
  const f = S.selFile;
  if (!f) return;
  const tok = ++wdToken;
  try {
    const r = await api.git('diffFile', S.repo, f.path, { staged: f.list === 'staged', untracked: f.code === '?' });
    if (tok !== wdToken) return;
    if (f.code === 'U') {
      renderDiff('#status-diff', f.path, r.text || '', '<span style="color:var(--yellow)">Conflict — resolve in your editor, then stage</span>');
      return;
    }
    if (r.binary) {
      $('#status-diff').innerHTML = `<div class="file-head">${esc(f.path)}</div><div class="placeholder">${esc(r.text)}</div>`;
      return;
    }
    const btn = f.list === 'staged' ? '<button class="mini" id="d-act">Unstage file</button>' : '<button class="mini" id="d-disc">Discard file</button> <button class="mini" id="d-act">Stage file</button>';
    renderDiff('#status-diff', f.path, r.text, btn);
    $('#d-act').onclick = () => (f.list === 'staged' ? unstage([f.path]) : stage([f.path]));
    if ($('#d-disc')) $('#d-disc').onclick = () => discard([f.path]);
  } catch (e) {
    toast(e.message, { error: true });
  }
}

const stage = (files) => op('Staging', () => api.git('stage', S.repo, files), { quiet: true });
const unstage = (files) => op('Unstaging', () => api.git('unstage', S.repo, files), { quiet: true });
async function discard(files) {
  const ok = await confirmBox('Discard changes', `Permanently discard changes to:\n\n${files.slice(0, 12).join('\n')}${files.length > 12 ? `\n…and ${files.length - 12} more` : ''}\n\nThis cannot be undone.`, 'Discard', true);
  if (ok) await op('Discarding', () => api.git('discard', S.repo, files), { quiet: true });
}
$('#stage-all').onclick = () => op('Staging all', () => api.git('stageAll', S.repo), { quiet: true });
$('#unstage-all').onclick = () => op('Unstaging all', () => api.git('unstageAll', S.repo), { quiet: true });
$('#discard-all').onclick = () => discard(S.status.unstaged.map((f) => f.path));

// ---- Commit ----
const msgEl = $('#commit-msg');
msgEl.addEventListener('input', updateCommitButton);
function updateCommitButton() {
  const amend = $('#amend').checked;
  $('#commit-btn').disabled = S.busy || !msgEl.value.trim() || (!S.status.staged.length && !amend);
  const nStaged = S.status.staged.length;
  $('#commit-btn').textContent = amend ? 'Amend commit' : nStaged ? `Commit ${nStaged} file${nStaged === 1 ? '' : 's'}` : 'Commit';
  if ($('#staged-n')) $('#staged-n').textContent = nStaged ? `(${nStaged})` : '';
  if ($('#unstaged-n')) $('#unstaged-n').textContent = S.status.unstaged.length ? `(${S.status.unstaged.length})` : '';
}
$('#amend').onchange = async () => {
  if ($('#amend').checked && !msgEl.value.trim()) msgEl.value = await api.git('lastCommitMessage', S.repo);
  updateCommitButton();
};
msgEl.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && e.ctrlKey) { e.preventDefault(); doCommit(); }
});
$('#commit-btn').onclick = doCommit;

async function doCommit() {
  const msg = msgEl.value.trim();
  const amend = $('#amend').checked;
  if (!msg) return toast('Write a commit message first.', { error: true, ms: 3000 });
  if (!S.status.staged.length && !amend) {
    if (!S.status.unstaged.length) return;
    const ok = await confirmBox('Nothing staged', 'No files are staged. Stage all changes and commit?', 'Stage all & commit');
    if (!ok) return;
    await api.git('stageAll', S.repo);
  }
  if (amend && S.info?.upstream && !S.info.ahead) {
    const ok = await confirmBox('Amend a pushed commit?', 'The last commit has already been pushed. Amending rewrites it and you will need to force-push.', 'Amend anyway', true);
    if (!ok) return;
  }
  try {
    await op(amend ? 'Amending' : 'Committing', () => api.git('commit', S.repo, msg, { amend }), { quiet: true });
  } catch { return; }
  msgEl.value = '';
  $('#amend').checked = false;
  updateCommitButton();
  toast(amend ? 'Commit amended' : 'Committed');
  if ($('#push-after').checked) await doPush();
  else if (!S.status.staged.length && !S.status.unstaged.length) showView('history');
}

// ================= Branch / remote actions =================
async function doCheckout(name, remote = false) {
  let stashFirst = false;
  if (S.status.staged.length || S.status.unstaged.filter((f) => f.code !== '?').length) {
    const r = await ask({
      title: 'Uncommitted changes',
      message: `You have uncommitted changes on ${S.info?.branch || 'the current HEAD'}.\nStash them first, or let Git carry them over (it refuses if they conflict).`,
      checkbox: { label: 'Stash my changes before checkout', checked: true },
      okText: 'Checkout',
    });
    if (!r.ok) return;
    stashFirst = r.checked;
  }
  await op(`Checking out ${name}`, async () => {
    if (stashFirst) await api.git('stashSave', S.repo, `Auto-stash before checkout of ${name}`, { includeUntracked: false });
    await api.git('checkout', S.repo, name, { remote });
  }, { quiet: true })
    .then(() => stashFirst && toast('Your changes were stashed — find them under STASHES.'))
    .catch(() => {});
}

async function doCheckoutCommit(ref) {
  const ok = await confirmBox('Detached HEAD', `Checking out ${ref.length === 40 ? ref.slice(0, 10) : ref} puts you in "detached HEAD" state. New commits won't belong to any branch unless you create one.`, 'Checkout');
  if (ok) await op('Checking out', () => api.git('checkoutCommit', S.repo, ref), { quiet: true }).catch(() => {});
}

async function doNewBranch(from) {
  const r = await ask({
    title: 'New branch',
    message: from ? `Starting from ${from.length === 40 ? from.slice(0, 10) : from}` : `Starting from current HEAD${S.info?.branch ? ` (${S.info.branch})` : ''}`,
    input: { placeholder: 'feature/my-branch' },
    checkbox: { label: 'Checkout new branch', checked: true },
    okText: 'Create branch',
  });
  if (!r.ok || !r.value) return;
  const name = r.value.replace(/\s+/g, '-');
  await op(`Creating ${name}`, () => api.git('createBranch', S.repo, name, { from, checkout: r.checked }), { quiet: true }).catch(() => {});
}

async function doDeleteBranch(name) {
  const r = await ask({
    title: 'Delete branch',
    message: `Delete local branch "${name}"?`,
    checkbox: { label: 'Force delete even if not fully merged', checked: false },
    okText: 'Delete',
    danger: true,
  });
  if (r.ok) await op(`Deleting ${name}`, () => api.git('deleteBranch', S.repo, name, { force: r.checked }), { quiet: true }).catch(() => {});
}

async function doTag(hash) {
  const r = await ask({ title: 'New tag', message: `On commit ${hash.slice(0, 10)}`, input: { placeholder: 'v1.0.0' }, okText: 'Create tag' });
  if (r.ok && r.value) await op('Tagging', () => api.git('createTag', S.repo, r.value, hash), { quiet: true }).catch(() => {});
}

async function doMerge(name) {
  const cur = S.info?.branch;
  if (!cur) return toast('Checkout a branch before merging.', { error: true });
  if (!name) {
    const opts = [
      ...S.refs.local.filter((b) => !b.current).map((b) => b.name),
      ...Object.values(S.refs.remote).flat().map((b) => b.name),
    ];
    if (!opts.length) return toast('No other branches to merge.', { ms: 3000 });
    const r = await ask({ title: `Merge into ${cur}`, message: 'Choose the branch to merge:', select: { options: opts, value: opts[0] }, okText: 'Merge' });
    if (!r.ok) return;
    name = r.value;
  } else if (!(await confirmBox('Merge', `Merge "${name}" into "${cur}"?`, 'Merge'))) return;
  try {
    await op(`Merging ${name}`, () => api.git('merge', S.repo, name));
  } catch {
    if (S.info?.state === 'merging') {
      showView('status');
      toast('Merge has conflicts. Resolve the files marked U in your editor, stage them and commit.', { error: true });
    }
  }
}

// Quick push (used by "Push changes immediately" after commit)
const doPush = () => op('Pushing', () => api.git('push', S.repo)).catch(() => {});

// ================= Remote dialogs =================
/**
 * Generic form dialog. html = inner form markup. collect(m) -> values.
 * onOpen(m, okBtn) can wire up interactions. Resolves to values or null when cancelled.
 */
function formDialog({ title, html, okText = 'OK', danger = false, onOpen, collect }) {
  return new Promise((resolve) => {
    const wrap = $('#modal-wrap');
    const m = $('#modal');
    m.classList.add('wide');
    m.innerHTML = `<h3>${esc(title)}</h3><div class="form">${html}</div>
      <div class="actions"><button class="btn" id="m-cancel">Cancel</button><button class="btn ${danger ? 'danger' : 'primary'}" id="m-ok">${esc(okText)}</button></div>`;
    wrap.classList.remove('hidden');
    const done = (ok) => {
      const v = ok ? collect(m) : null;
      if (ok && v === undefined) return; // collect() refused (validation)
      wrap.classList.add('hidden');
      m.classList.remove('wide');
      document.removeEventListener('keydown', key, true);
      resolve(v);
    };
    const key = (e) => {
      if (e.key === 'Escape') { e.stopPropagation(); done(false); }
      if (e.key === 'Enter' && e.target.tagName !== 'TEXTAREA') { e.stopPropagation(); e.preventDefault(); done(true); }
    };
    document.addEventListener('keydown', key, true);
    $('#m-ok').onclick = () => done(true);
    $('#m-cancel').onclick = () => done(false);
    wrap.onmousedown = (e) => { if (e.target === wrap) done(false); };
    onOpen && onOpen(m, $('#m-ok'));
    setTimeout(() => $('#m-ok').focus(), 0);
  });
}

const remoteList = () => Object.keys(S.refs.remote);
const prefs = (k, def) => Object.assign({}, def, JSON.parse(localStorageSafe('opts:' + k) || '{}'));
const savePrefs = (k, v) => localStorageSafe('opts:' + k, JSON.stringify(v));
const opt = (v, label, sel) => `<option value="${esc(v)}" ${v === sel ? 'selected' : ''}>${esc(label ?? v)}</option>`;
const chk = (id, label, checked, hint = '') =>
  `<label class="chk" id="${id}-row"><input type="checkbox" id="${id}" ${checked ? 'checked' : ''}/> <span>${esc(label)}${hint ? `<small>${esc(hint)}</small>` : ''}</span></label>`;

function upstreamParts() {
  const up = S.info?.upstream;
  if (!up) return null;
  const remote = remoteList().find((r) => up.startsWith(r + '/'));
  return remote ? { remote, branch: up.slice(remote.length + 1) } : null;
}

// ---------- Fetch ----------
async function doFetch() {
  const remotes = remoteList();
  if (!remotes.length) return toast('This repository has no remotes.', { error: true });
  const p = prefs('fetch', { all: true, remote: remotes[0], prune: true, tags: false });
  const v = await formDialog({
    title: 'Fetch',
    okText: 'Fetch',
    html: `
      <label class="chk"><input type="radio" name="f-which" id="fd-all" ${p.all ? 'checked' : ''}/> <span>Fetch from all remotes</span></label>
      <label class="chk"><input type="radio" name="f-which" id="fd-one" ${!p.all ? 'checked' : ''}/> <span>Fetch from</span>
        <select id="fd-remote" class="inline">${remotes.map((r) => opt(r, r, p.remote)).join('')}</select></label>
      <div class="opts-title">Options</div>
      ${chk('fd-prune', 'Prune remote-tracking branches that no longer exist on the remote', p.prune, '--prune')}
      ${chk('fd-tags', 'Fetch all tags', p.tags, '--tags')}`,
    onOpen: (m) => {
      const sync = () => ($('#fd-remote', m).disabled = $('#fd-all', m).checked);
      $('#fd-all', m).onchange = sync; $('#fd-one', m).onchange = sync;
      $('#fd-remote', m).onclick = () => { $('#fd-one', m).checked = true; sync(); };
      sync();
    },
    collect: (m) => ({ all: $('#fd-all', m).checked, remote: $('#fd-remote', m).value, prune: $('#fd-prune', m).checked, tags: $('#fd-tags', m).checked }),
  });
  if (!v) return;
  savePrefs('fetch', v);
  await op(v.all ? 'Fetching all remotes' : `Fetching ${v.remote}`, () => api.git('fetch', S.repo, v)).catch(() => {});
}

// ---------- Pull ----------
async function doPull() {
  const remotes = remoteList();
  if (!remotes.length) return toast('This repository has no remotes.', { error: true });
  if (!S.info?.branch) return toast('Checkout a branch before pulling.', { error: true });
  const up = upstreamParts();
  const p = prefs('pull', { rebase: false, ffOnly: false, noFf: false, commit: true, autostash: false });
  const defRemote = up?.remote || (remotes.includes('origin') ? 'origin' : remotes[0]);
  const branchOptions = (remote, sel) => {
    const list = (S.refs.remote[remote] || []).map((b) => b.branch);
    if (!list.length) return '<option value="">(no branches — fetch first)</option>';
    const def = sel && list.includes(sel) ? sel : list.includes(S.info.branch) ? S.info.branch : list[0];
    return list.map((b) => opt(b, b, def)).join('');
  };
  const v = await formDialog({
    title: 'Pull',
    okText: 'Pull',
    html: `
      <div class="grid2">
        <span>Pull from remote</span><select id="pd-remote">${remotes.map((r) => opt(r, r, defRemote)).join('')}</select>
        <span>Remote branch</span><span class="row"><select id="pd-branch">${branchOptions(defRemote, up?.branch)}</select>
          <button class="mini" id="pd-refresh" title="Fetch this remote to refresh the branch list">↻</button></span>
        <span>Into local branch</span><b>${esc(S.info.branch)}</b>
      </div>
      <div class="opts-title">Options</div>
      ${chk('pd-rebase', 'Rebase instead of merge', p.rebase, '--rebase: replay your local commits on top')}
      ${chk('pd-ffonly', 'Fast-forward only', p.ffOnly, '--ff-only: refuse if a merge commit would be needed')}
      ${chk('pd-noff', 'Always create a merge commit', p.noFf, '--no-ff')}
      ${chk('pd-commit', 'Commit merged changes immediately', p.commit, 'unchecked = --no-commit, review before committing')}
      ${chk('pd-autostash', 'Stash local changes before pulling, then reapply', p.autostash, '--autostash')}`,
    onOpen: (m) => {
      const sync = () => {
        const reb = $('#pd-rebase', m).checked;
        for (const id of ['pd-ffonly', 'pd-noff', 'pd-commit']) {
          $('#' + id, m).disabled = reb;
          $('#' + id + '-row', m).classList.toggle('disabled', reb);
        }
      };
      $('#pd-rebase', m).onchange = sync;
      $('#pd-ffonly', m).onchange = () => { if ($('#pd-ffonly', m).checked) $('#pd-noff', m).checked = false; };
      $('#pd-noff', m).onchange = () => { if ($('#pd-noff', m).checked) $('#pd-ffonly', m).checked = false; };
      $('#pd-remote', m).onchange = () => ($('#pd-branch', m).innerHTML = branchOptions($('#pd-remote', m).value));
      $('#pd-refresh', m).onclick = async (e) => {
        e.preventDefault();
        const r = $('#pd-remote', m).value;
        e.target.disabled = true;
        try {
          await api.git('fetch', S.repo, { all: false, remote: r, prune: true });
          S.refs = await api.git('refs', S.repo);
          $('#pd-branch', m).innerHTML = branchOptions(r, $('#pd-branch', m).value);
        } catch (err) { toast(err.message, { error: true }); }
        e.target.disabled = false;
      };
      sync();
    },
    collect: (m) => {
      if (!$('#pd-branch', m).value) { toast('Choose a remote branch (fetch first if the list is empty).', { error: true }); return undefined; }
      return {
        remote: $('#pd-remote', m).value,
        branch: $('#pd-branch', m).value,
        rebase: $('#pd-rebase', m).checked,
        ffOnly: $('#pd-ffonly', m).checked,
        noFf: $('#pd-noff', m).checked,
        commit: $('#pd-commit', m).checked,
        autostash: $('#pd-autostash', m).checked,
      };
    },
  });
  if (!v) return;
  savePrefs('pull', { rebase: v.rebase, ffOnly: v.ffOnly, noFf: v.noFf, commit: v.commit, autostash: v.autostash });
  try {
    await op(`Pulling ${v.remote}/${v.branch}`, () => api.git('pull', S.repo, { ...v, noCommit: !v.commit }));
  } catch {
    if (S.info?.state) {
      showView('status');
      toast(`Pull stopped: ${S.info.state} in progress. Resolve the files marked U, stage them, then commit (or continue the rebase in a terminal).`, { error: true });
    }
  }
}

// ---------- Push ----------
async function doPushDialog() {
  const remotes = remoteList();
  if (!remotes.length) return toast('This repository has no remote. Add one with: git remote add origin <url>', { error: true });
  if (!S.refs.local.length) return toast('Nothing to push yet — make a commit first.', { error: true });
  const up = upstreamParts();
  const cur = S.info?.branch || S.refs.local[0].name;
  const p = prefs('push', { tags: false });
  const remoteBranchFor = (local) => {
    const b = S.refs.local.find((x) => x.name === local);
    if (b?.upstream) {
      const r = remotes.find((x) => b.upstream.startsWith(x + '/'));
      if (r) return b.upstream.slice(r.length + 1);
    }
    return local;
  };
  const v = await formDialog({
    title: 'Push',
    okText: 'Push',
    html: `
      <div class="grid2">
        <span>Push to remote</span><select id="ud-remote">${remotes.map((r) => opt(r, r, up?.remote || (remotes.includes('origin') ? 'origin' : remotes[0]))).join('')}</select>
        <span>Local branch</span><select id="ud-local">${S.refs.local.map((b) => opt(b.name, b.name + (b.current ? '  (current)' : ''), cur)).join('')}</select>
        <span>Remote branch</span><input type="text" id="ud-rbranch" value="${esc(remoteBranchFor(cur))}" spellcheck="false"/>
      </div>
      <div class="opts-title">Options</div>
      ${chk('ud-track', 'Track the remote branch (set upstream)', true, '-u')}
      ${chk('ud-tags', 'Push annotated tags on these commits', p.tags, '--follow-tags')}
      ${chk('ud-force', 'Force push', false, '--force-with-lease: overwrites remote history, refuses if someone else pushed')}`,
    onOpen: (m, ok) => {
      $('#ud-local', m).onchange = () => ($('#ud-rbranch', m).value = remoteBranchFor($('#ud-local', m).value));
      $('#ud-force', m).onchange = () => {
        const f = $('#ud-force', m).checked;
        ok.className = 'btn ' + (f ? 'danger' : 'primary');
        ok.textContent = f ? 'Force push' : 'Push';
      };
    },
    collect: (m) => {
      const rb = $('#ud-rbranch', m).value.trim();
      if (!rb) { toast('Enter a remote branch name.', { error: true }); return undefined; }
      return {
        remote: $('#ud-remote', m).value,
        localBranch: $('#ud-local', m).value,
        remoteBranch: rb,
        setUpstream: $('#ud-track', m).checked,
        tags: $('#ud-tags', m).checked,
        force: $('#ud-force', m).checked,
      };
    },
  });
  if (!v) return;
  savePrefs('push', { tags: v.tags });
  if (v.force && !(await confirmBox('Force push?', `This will overwrite ${v.remote}/${v.remoteBranch} with your local ${v.localBranch}. Commits on the remote that you don't have will be lost.`, 'Force push', true))) return;
  await op(`Pushing ${v.localBranch} → ${v.remote}/${v.remoteBranch}`, () => api.git('push', S.repo, v)).catch(() => {});
}

// ================= Stash =================
function shortAge(ms) {
  const s = (Date.now() - ms) / 1000;
  if (s < 60) return 'now';
  if (s < 3600) return Math.floor(s / 60) + 'm';
  if (s < 86400) return Math.floor(s / 3600) + 'h';
  if (s < 86400 * 30) return Math.floor(s / 86400) + 'd';
  return new Date(ms).toLocaleDateString();
}

function stashMenu(st) {
  return [
    { label: 'Apply (keep stash)', action: () => doStashApply(st.ref, false) },
    { label: 'Pop (apply and delete)', action: () => doStashApply(st.ref, true) },
    '-',
    { label: 'Copy message', action: () => clip(st.message) },
    '-',
    { label: 'Delete stash…', action: () => doStashDrop(st.ref), danger: true },
  ];
}

async function doStash() {
  const n = S.status.staged.length + S.status.unstaged.length;
  if (!n) return toast('Nothing to stash — the working tree is clean.', { ms: 3000 });
  const hasUntracked = S.status.unstaged.some((f) => f.code === '?');
  const r = await ask({
    title: 'Stash changes',
    message: `Save ${n} changed file${n > 1 ? 's' : ''} aside and clean the working tree${S.info?.branch ? ` on ${S.info.branch}` : ''}.`,
    input: { placeholder: 'Message (optional), e.g. "login form WIP"' },
    checks: [
      { label: 'Include untracked (new) files', checked: hasUntracked },
      { label: 'Keep staged changes in the working tree', checked: false },
    ],
    okText: 'Stash',
  });
  if (!r.ok) return;
  const [includeUntracked, keepIndex] = r.checks;
  await op('Stashing', () => api.git('stashSave', S.repo, r.value, { includeUntracked, keepIndex }), { quiet: true })
    .then(() => toast('Changes stashed'))
    .catch(() => {});
}

async function doStashApply(ref, pop) {
  const st = S.stashes.find((s) => s.ref === ref);
  const label = st?.message ? `"${st.message}"` : ref;
  if (pop && !(await confirmBox('Pop stash', `Apply ${label} to the working tree and delete it from the list?`, 'Pop'))) return;
  try {
    await op(pop ? 'Popping stash' : 'Applying stash', () => api.git('stashApply', S.repo, ref, { pop }), { quiet: true });
    toast(pop ? 'Stash applied and removed' : 'Stash applied');
    showView('status');
  } catch {
    if (S.status.unstaged.some((f) => f.code === 'U')) {
      showView('status');
      toast('The stash conflicts with your files. Resolve the files marked U, then stage them.' + (pop ? '\nThe stash was kept so nothing is lost.' : ''), { error: true });
    }
  }
}

async function doStashDrop(ref) {
  const st = S.stashes.find((s) => s.ref === ref);
  const ok = await confirmBox('Delete stash', `Delete ${st?.message ? `"${st.message}"` : ref}?\n\nThe changes in it will be lost.`, 'Delete', true);
  if (!ok) return;
  await op('Deleting stash', () => api.git('stashDrop', S.repo, ref), { quiet: true }).catch(() => {});
  if (S.selStash === ref) S.selStash = null;
  if (S.view === 'stash' && !S.stashes.length) showView('history');
}

function openStash(ref) {
  S.selStash = ref;
  S.selStashFile = null;
  showView('stash');
  $$('#stash-list .side-item').forEach((el, i) => el.classList.toggle('active', S.stashes[i]?.ref === ref));
}

let stashToken = 0;
async function renderStashView() {
  const st = S.stashes.find((s) => s.ref === S.selStash) || S.stashes[0];
  if (!st) {
    $('#stash-meta').innerHTML = '<div class="empty">No stashes</div>';
    $('#stash-files').innerHTML = '';
    return diffPlaceholder('#stash-diff', 'Nothing to show');
  }
  S.selStash = st.ref;
  const tok = ++stashToken;
  let d;
  try {
    d = await api.git('stashDetails', S.repo, st.ref);
  } catch (e) {
    return toast(e.message, { error: true });
  }
  if (tok !== stashToken) return;
  S.stashDetail = d;
  $('#stash-meta').innerHTML = `
    <div class="msg">${esc(st.message || st.ref)}</div>
    <div class="sub">${esc(st.ref)} · on ${esc(st.branch)} · ${esc(new Date(st.time).toLocaleString())} · ${d.files.length} file${d.files.length === 1 ? '' : 's'}</div>
    <div class="actions">
      <button class="btn primary" id="st-apply">Apply</button>
      <button class="btn" id="st-pop">Pop</button>
      <button class="btn danger" id="st-drop">Delete</button>
    </div>`;
  $('#st-apply').onclick = () => doStashApply(st.ref, false);
  $('#st-pop').onclick = () => doStashApply(st.ref, true);
  $('#st-drop').onclick = () => doStashDrop(st.ref);

  const fl = $('#stash-files');
  if (!d.files.some((f) => f.path === S.selStashFile)) S.selStashFile = d.files[0]?.path || null;
  fl.innerHTML = d.files.map((f) => fileRow(f, { sel: f.path === S.selStashFile })).join('') || '<div class="empty">Empty stash</div>';
  $$('.frow', fl).forEach((row) => {
    row.onclick = () => {
      S.selStashFile = row.dataset.path;
      $$('.frow', fl).forEach((r) => r.classList.toggle('sel', r === row));
      showStashFileDiff();
    };
  });
  if (S.selStashFile) showStashFileDiff();
  else diffPlaceholder('#stash-diff', 'No changes');
}

async function showStashFileDiff() {
  const d = S.stashDetail;
  const file = S.selStashFile;
  const f = d.files.find((x) => x.path === file);
  try {
    const r = await api.git('stashFileDiff', S.repo, d.hash, file, { untracked: !!f?.untracked });
    if (S.selStashFile !== file) return;
    // untracked files come back as a full "new file" patch; render the same way
    renderDiff('#stash-diff', file + (f?.untracked ? '  (untracked)' : ''), r.text);
  } catch (e) {
    toast(e.message, { error: true });
  }
}

// ================= Add repo: open / clone / init =================
async function addRepoFlow() {
  const r = await ask({ title: 'Add repository', select: { options: ['Open existing repository', 'Clone from URL', 'Create new repository'], value: 'Open existing repository' }, okText: 'Next' });
  if (!r.ok) return;
  if (r.value.startsWith('Open')) return openFlow();
  if (r.value.startsWith('Clone')) return cloneFlow();
  return initFlow();
}
async function openFlow() {
  const dir = await api.openFolder('Open repository folder');
  if (dir) await openRepo(dir);
}
async function cloneFlow() {
  const r = await ask({ title: 'Clone repository', input: { placeholder: 'https://github.com/user/repo.git' }, okText: 'Choose folder…' });
  if (!r.ok || !r.value) return;
  const parent = await api.openFolder('Choose where to clone (a subfolder will be created)');
  if (!parent) return;
  try {
    S.busy = true;
    setMsg('Cloning ' + r.value + '…', true);
    const dir = await api.git('clone', r.value, parent);
    S.busy = false;
    setMsg('Clone — done');
    await openRepo(dir);
  } catch (e) {
    S.busy = false;
    setMsg('Clone — failed');
    toast(e.message, { error: true });
  }
}
async function initFlow() {
  const dir = await api.openFolder('Choose a folder for the new repository');
  if (!dir) return;
  try {
    await api.git('init', dir);
    await openRepo(dir);
  } catch (e) {
    toast(e.message, { error: true });
  }
}

$('#tab-add').onclick = addRepoFlow;
$('#w-open').onclick = openFlow;
$('#w-clone').onclick = cloneFlow;
$('#w-init').onclick = initFlow;

// ================= Toolbar =================
$('#tb-commit').onclick = () => { showView('status'); msgEl.focus(); };
$('#tb-pull').onclick = doPull;
$('#tb-push').onclick = doPushDialog;
$('#tb-fetch').onclick = doFetch;
$('#tb-branch').onclick = () => doNewBranch();
$('#tb-merge').onclick = () => doMerge();
$('#tb-stash').onclick = () => doStash();
$('#tb-terminal').onclick = () => api.terminal(S.repo).catch(showError);
$('#tb-explorer').onclick = () => api.openPath(S.repo).catch(showError);
$('#tb-refresh').onclick = () => refreshAll();

// Shortcuts. Inside VS Code these come in as VS Code commands instead (see the extension's keybindings),
// so VS Code's own F5 / Ctrl+R / Ctrl+1 don't fire while MiniTree has focus.
function mtCommand(cmd) {
  if (cmd === 'refresh') refreshAll();
  else if (cmd === 'status') showView('status');
  else if (cmd === 'history') showView('history');
  else if (cmd === 'search' && S.repo) { showView('history'); $('#f-search').focus(); $('#f-search').select(); }
}
if (window.mtHost !== 'vscode') {
  document.addEventListener('keydown', (e) => {
    const k = e.key.toLowerCase();
    if (e.key === 'F5' || (e.ctrlKey && k === 'r')) { e.preventDefault(); mtCommand('refresh'); }
    if (e.ctrlKey && e.key === '1') mtCommand('status');
    if (e.ctrlKey && e.key === '2') mtCommand('history');
    if (e.ctrlKey && k === 'f') { e.preventDefault(); mtCommand('search'); }
  });
}

api.onFocus(softRefresh);
// light polling of the working tree so the File Status stays fresh while you edit
setInterval(async () => {
  if (!S.repo || S.busy || document.hidden || !document.hasFocus()) return;
  try {
    const st = await api.git('status', S.repo);
    if (JSON.stringify(st) !== JSON.stringify(S.status)) softRefresh();
  } catch {}
}, 4000);

// ================= Splitters =================
function makeSplitter(el) {
  const kind = el.dataset.resize;
  const vertical = el.classList.contains('vsplit');
  const target = {
    sidebar: '#sidebar',
    detailcol: '#history-detail',
    status: '#status-lists',
    stash: '#stash-left',
    lists: '#status-lists .list-panel',
  }[kind];
  el.addEventListener('mousedown', (e) => {
    e.preventDefault();
    const t = $(target);
    const start = vertical ? e.clientX : e.clientY;
    const startSize = vertical ? t.getBoundingClientRect().width : t.getBoundingClientRect().height;
    const move = (ev) => {
      const delta = ((vertical ? ev.clientX : ev.clientY) - start) * (kind === 'detailcol' ? -1 : 1);
      const size = Math.max(80, startSize + delta);
      if (vertical) { t.style.width = size + 'px'; t.style.flex = 'none'; }
      else { t.style.height = size + 'px'; t.style.flex = 'none'; }
    };
    const up = () => {
      document.removeEventListener('mousemove', move);
      document.removeEventListener('mouseup', up);
      document.body.style.cursor = '';
      localStorageSafe('split:' + kind, vertical ? t.style.width : t.style.height);
    };
    document.body.style.cursor = vertical ? 'col-resize' : 'row-resize';
    document.addEventListener('mousemove', move);
    document.addEventListener('mouseup', up);
  });
  const saved = localStorageSafe('split:' + kind);
  if (saved) {
    const t = $(target);
    if (vertical) t.style.width = saved; else t.style.height = saved;
    t.style.flex = 'none';
  }
}
$$('[data-resize]').forEach(makeSplitter);

// ================= Start =================
loadStoreAndStart();
