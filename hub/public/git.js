// The Git panel (git panel plan, Phase D): head, main line, pull requests, the branch graph, worktrees and GitHub activity.
// Plain ES module. Everything that works something out is a pure function (tested without a browser); GitPanel only fetches and draws.
// Built from public/lab/git-panel-lab.html. Data comes from GET /api/git/<project> (lib/git-watch.mjs); a commit's files from
// GET /api/git/<project>/commit/<sha>; Show diff opens /git-diff/<project>/<sha> in a new, sandboxed tab.
//
// House rules: no sideways scroll (subjects ellipsize, file paths are cut from the left), drawn icons only, motion under 300 ms and
// none under Reduce Motion (git.css), 44 px hit areas, phone width works. CI failed is amber, never red; red is "your call" only.
import { hueOf, modelOf } from './models.js';
import { mergeQuestion } from './merge-question.js';

export const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const icon = (id, cls = '') => `<svg class="icon ${cls}" aria-hidden="true"><use href="#i-${id}"/></svg>`;
export const ROW = 32, MAX_LANES = 6;
export const WAKE_RULE = 'A bolt marks what would wake the orchestrator (for now it is only written down, nothing is sent): a CI failure on main or on a worker\'s PR, a push to main or a PR merged or closed from outside the hub, a force push to a worker\'s branch.';

// ---------- small things ----------
export function ago(ms, now = Date.now()) {
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 5) return 'just now';
  if (s < 90) return `${s} s ago`;
  if (s < 5400) return `${Math.round(s / 60)} min ago`;
  if (s < 129600) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
}
// The time beside a commit or an event: 8:12 today, else the weekday within a week, else the date.
export function timeShort(t, now = Date.now()) {
  const d = new Date(t); if (Number.isNaN(d.getTime())) return '';
  const n = new Date(now);
  if (d.toDateString() === n.toDateString()) return `${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`;
  if (now - d.getTime() < 6 * 86400e3) return ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][d.getDay()];
  return `${d.getDate()} ${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][d.getMonth()]}`;
}
export const normRef = r => String(r || '').replace(/^HEAD -> /, '').replace(/^refs\/(heads|remotes)\//, '').replace(/^origin\//, '');
const FALLBACK = ['#8ea8ff', '#ffcf5c', '#6ee7b7', '#ff9f6e', '#c4a1ff'];

// ---------- the main line ----------
export function mainLine(state, now = Date.now()) {
  const m = state?.main || {};
  const chips = [];
  if (m.dirty === 0) chips.push({ tone: 'good', text: 'clean' });
  else if (m.dirty > 0) chips.push({ tone: 'warn', text: `${m.dirty} changed` });
  if (m.upToDate === true) chips.push({ tone: 'good', text: 'up to date with GitHub' });
  else if (m.behind > 0) chips.push({ tone: 'warn', text: `behind GitHub by ${m.behind}` });
  else if (m.ahead > 0) chips.push({ tone: 'warn', text: `${m.ahead} not on GitHub` });
  return { branch: m.branch || 'main', chips, checked: state?.checkedAt ? `checked ${ago(state.checkedAt, now)}` : 'waiting for the first check' };
}
// What to say when GitHub could not be reached or gh is missing. Local git still shows either way.
export function reachNote(state, now = Date.now()) {
  if (!state || state.watching === false) return null;
  if (state.gh?.available === false) return 'GitHub CLI (gh) was not found, so pull requests and activity are unknown. Local git still shows.';
  if ((state.errors || []).some(e => /auth login|not logged|gh auth/i.test(e))) return 'The GitHub CLI is signed out (run gh auth login). Local git still shows.';
  if (state.checkedAt && !state.reachedAt) return 'GitHub not reached yet. Local git still shows.';
  if (state.reachedAt && state.checkedAt && state.checkedAt - state.reachedAt > 60000) return `GitHub not reached, last checked ${ago(state.reachedAt, now).replace(' ago', '')} ago.`;
  return null;
}

// ---------- pull requests ----------
// The PR a waiting merge question names, among the open question cards (cards: [{ id, open: [{ i, text }] }]). Only a question the merge
// pass accepts (mergeQuestion) makes the red plate; anything else about a PR is just a PR.
export function prPlates(prs, cards) {
  const out = new Map();
  for (const c of cards || []) for (const q of c.open || []) {
    const n = mergeQuestion(q.text)?.number;
    if (n && !out.has(n) && (prs || []).some(p => p.number === n)) out.set(n, { card: c.id, index: q.i, text: q.text });
  }
  return out;
}
const ciChip = ci => (ci === 'passing' ? { tone: 'good', text: 'passing' } : ci === 'failing' ? { tone: 'warn', text: 'CI failed' } : ci === 'pending' ? { tone: 'work', text: 'running' } : { tone: '', text: 'no checks' });
const checkState = c => { const v = String(c.conclusion || c.state || '').toUpperCase(); return ['SUCCESS', 'NEUTRAL', 'SKIPPED'].includes(v) ? 'passing' : ['FAILURE', 'TIMED_OUT', 'CANCELLED', 'ERROR', 'ACTION_REQUIRED', 'STARTUP_FAILURE'].includes(v) ? 'failing' : 'pending'; };
const ciIcon = ci => (ci === 'passing' ? icon('check', 'gp-ok') : ci === 'failing' ? icon('x', 'gp-fail') : ci === 'pending' ? icon('run', 'gp-run') : '');

// ---------- the graph ----------
// Lanes: main first (the first-parent line of origin/main), then docs/decisions, then each open PR's branch and each worker worktree's
// branch; commits on none of them (merged and deleted branches) share anonymous lanes. A lane takes the model hue of the agent that
// owns the branch (owners: branch -> agent name, from what the hub saw it push). agents: [{ name, model, modelSeen }].
// Whether a name from GitHub or from git is you: your GitHub login or the repo's git user (state.you, state.gitUser). One label everywhere.
export const isYou = (name, state) => !!name && [state?.you, state?.gitUser].some(n => n && String(n).toLowerCase() === String(name).toLowerCase());
export const authorName = (name, state) => (isYou(name, state) ? 'You' : name);
export function buildLanes({ graph = [], prs = [], worktrees = [], owners = {}, agents = [], runs = [], you = null } = {}) {
  const bySha = new Map(graph.map(c => [c.sha, c]));
  const tipOf = new Map();
  for (const c of graph) for (const r of c.refs || []) { if (/^tag:|origin\/HEAD$/.test(r)) continue; const b = normRef(r); if (b && b !== 'HEAD' && !tipOf.has(b)) tipOf.set(b, c.sha); }
  const order = ['main', 'docs/decisions', ...prs.map(p => p.branch), ...worktrees.filter(w => w.mine).map(w => w.branch), ...tipOf.keys()];
  const names = [...new Set(order.filter(b => b && tipOf.has(b)))].slice(0, MAX_LANES);
  if (!names.includes('main')) names.unshift('main');
  const agentOf = name => agents.find(a => a.name === name);
  let fb = 0;
  const lanes = names.map(name => {
    const owner = owners[name] || null, ag = owner ? agentOf(owner) : null;
    const color = name === 'main' ? 'var(--hud-ice)' : name === 'docs/decisions' ? 'var(--accent)' : (ag && hueOf(modelOf(ag))) || FALLBACK[fb++ % FALLBACK.length];
    return { name, color, owner, kind: name === 'main' ? 'main' : name === 'docs/decisions' ? 'docs' : 'branch' };
  });
  const laneOf = new Map();
  lanes.forEach((l, i) => { for (let sha = tipOf.get(l.name); sha && bySha.has(sha) && !laneOf.has(sha); sha = bySha.get(sha).parents[0]) laneOf.set(sha, i); });
  for (const c of graph) {   // what is on none of them: merged branches share quiet lanes
    if (laneOf.has(c.sha)) continue;
    let idx = lanes.findIndex(l => l.kind === 'merged');
    if (idx < 0) { if (lanes.length < MAX_LANES) { lanes.push({ name: 'merged branches', color: 'var(--hud-dim)', owner: null, kind: 'merged' }); idx = lanes.length - 1; } else idx = lanes.length - 1; }
    for (let sha = c.sha; sha && bySha.has(sha) && !laneOf.has(sha); sha = bySha.get(sha).parents[0]) laneOf.set(sha, idx);
  }
  const ciBy = new Map();
  for (const p of prs) if (p.headSha) ciBy.set(p.headSha, p.ci);
  for (const r of runs || []) if (r.headSha && !ciBy.has(r.headSha)) ciBy.set(r.headSha, String(r.status).toLowerCase() !== 'completed' ? 'pending' : String(r.conclusion).toLowerCase() === 'success' ? 'passing' : 'failing');
  const rows = graph.map(c => ({ sha: c.sha, lane: laneOf.get(c.sha) ?? 0, parents: c.parents, subject: c.subject, author: authorName(c.author, you), at: c.at, merge: c.parents.length > 1,
    tips: [...new Set((c.refs || []).filter(r => !/^tag:|origin\/HEAD$/.test(r)).map(normRef))].filter(b => tipOf.get(b) === c.sha), ci: ciBy.get(c.sha) || null }));
  return { lanes, rows };
}

// The lane art: one path per parent link, a dot per commit; lane x positions as in the mockup. verts: the straight runs a gap opened
// under a row has to carry on through.
export function layoutGraph(rows, lanes, { row = ROW } = {}) {
  const LX = l => 11 + l * 13, gw = LX(Math.max(0, lanes.length - 1)) + 12, R = 13;
  const idx = new Map(rows.map((c, i) => [c.sha, i]));
  const Y = i => i * row + row / 2;
  const paths = [], verts = [];
  rows.forEach((c, i) => c.parents.forEach(pid => {
    const j = idx.get(pid); if (j == null) return;
    const p = rows[j], x1 = LX(c.lane), x2 = LX(p.lane), y1 = Y(i), y2 = Y(j);
    let d, color;
    if (c.lane === p.lane) { d = `M${x1} ${y1}V${y2}`; color = lanes[c.lane]?.color; verts.push({ x: x1, from: y1, to: y2, color }); }
    else if (c.lane !== 0) { d = `M${x1} ${y1}V${y2 - R}C${x1} ${y2 - R / 3} ${x2} ${y2 - R / 2} ${x2} ${y2}`; color = lanes[c.lane]?.color; verts.push({ x: x1, from: y1, to: y2 - R, color }); }
    else { d = `M${x1} ${y1}C${x1} ${y1 + R / 2} ${x2} ${y1 + R / 3} ${x2} ${y1 + R}V${y2}`; color = lanes[p.lane]?.color; verts.push({ x: x2, from: y1 + R, to: y2, color }); }
    paths.push({ d, color });
  }));
  const dots = rows.map((c, i) => ({ x: LX(c.lane), y: Y(i), color: lanes[c.lane]?.color, merge: c.merge }));
  return { gw, paths, dots, verts, height: rows.length * row };
}
const artSVG = (L, from, to, row = ROW) => {
  const art = L.paths.map(p => `<path d="${p.d}" fill="none" stroke="${p.color}" stroke-width="2" stroke-opacity=".75" stroke-linecap="round"/>`).join('')
    + L.dots.map(d => d.merge ? `<circle cx="${d.x}" cy="${d.y}" r="5" fill="#0b1018" stroke="${d.color}" stroke-width="2"/><circle cx="${d.x}" cy="${d.y}" r="1.8" fill="${d.color}"/>` : `<circle cx="${d.x}" cy="${d.y}" r="4.2" fill="${d.color}" stroke="#0b1018" stroke-width="2"/>`).join('');
  return `<svg class="gp-lanes" width="${L.gw}" height="${(to - from) * row}" viewBox="0 ${from * row} ${L.gw} ${(to - from) * row}" aria-hidden="true">${art}</svg>`;
};
const gapSVG = (L, atRow, row = ROW) => {
  const b = (atRow + 1) * row;
  return `<svg width="${L.gw}" height="100%" aria-hidden="true">${L.verts.filter(v => v.from < b && v.to > b).map(v => `<line x1="${v.x}" x2="${v.x}" y1="0" y2="100%" stroke="${v.color}" stroke-width="2" stroke-opacity=".75"/>`).join('')}</svg>`;
};

// ---------- activity ----------
// One line of the feed from one git_event: fixed words and the fixed fields only.
export function activityLine(ev, { you = null, gitUser = null, owners = {}, now = Date.now() } = {}) {
  const who = ev.actor === 'you' || isYou(ev.actor, { you, gitUser: gitUser }) ? 'You' : ev.hubMade ? (owners[ev.ref] || 'An agent') : ev.actor && ev.actor !== 'unknown' ? ev.actor : 'Someone';
  const ref = ev.ref ? `<span class="gp-mono">${esc(ev.ref)}</span>` : '';
  const sha = ev.sha ? `<span class="gp-mono">${esc(ev.sha)}</span>` : '';
  const T = {
    push: { i: 'push', tx: `pushed ${sha} to ${ref}` },
    force_push: { i: 'push', tx: `force-pushed ${sha} to ${ref}` },
    branch_created: { i: 'branch', tx: `made the branch ${ref}` },
    branch_deleted: { i: 'x', tx: `deleted the branch ${ref}` },
    pr_merged: { i: 'merge', tx: `merged <b>#${esc(ev.pr)}</b> ${ref ? `(${ref}) ` : ''}${sha ? `as ${sha}` : ''}` },
    pr_closed: { i: 'x', tx: `closed <b>#${esc(ev.pr)}</b> ${ref ? `(${ref})` : ''}` },
    ci_failed: { i: 'x', cls: 'gp-fail', tx: `${ev.pr ? `failed on <b>#${esc(ev.pr)}</b> ${ref}` : 'failed on main'}${ev.run ? ` · run ${esc(ev.run)}` : ''}`, who: 'CI' }
  }[ev.kind] || { i: 'dot', tx: esc(ev.kind || 'event') };
  return { key: ev.key, icon: T.i, cls: T.cls || '', who: T.who || who, you: !T.who && who === 'You', html: T.tx, at: timeShort(ev.at || ev.ts, now), wake: !!ev.wouldWake && !ev.seeded };
}

// ---------- worktrees ----------
export function worktreeRows(state, { owners = {}, agents = [] } = {}) {
  const base = p => String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').split('/').pop();
  return (state?.worktrees || []).filter(w => !w.main).map(w => {
    const standing = /\/decisions$/.test(String(w.path).replace(/\\/g, '/'));
    const owner = owners[w.branch] || null, ag = owner ? agents.find(a => a.name === owner) : null;
    const holds = [];
    if (w.dirty > 0) holds.push(`${w.dirty} changed file${w.dirty === 1 ? '' : 's'}`);
    if (w.unpushed > 0) holds.push(`${w.unpushed} commit${w.unpushed === 1 ? '' : 's'} not pushed`);
    return { name: base(w.path), branch: w.branch, owner, color: (ag && hueOf(modelOf(ag))) || (standing ? 'var(--accent)' : 'var(--muted)'), standing, holds: holds.length > 0,
      status: holds.length ? holds.join(', ') : standing ? 'standing worktree for the decision records' : w.dirty === 0 ? 'clean' : 'not read' };
  });
}
export const worktreeSummary = rows => `${rows.length}${rows.some(r => r.holds) ? ` · ${rows.filter(r => r.holds).length} hold${rows.filter(r => r.holds).length === 1 ? 's' : ''} unfinished work` : ''}`;

// ---------- drawing ----------
const chip = c => `<span class="gp-chip ${c.tone || ''}">${esc(c.text)}</span>`;
export function prsHTML(state, { plates = new Map(), open = new Set(), agents = [], answering = new Set() } = {}) {
  const prs = state?.prs || [];
  if (!prs.length) return '<p class="gp-none">No open pull requests.</p>';
  return prs.map(p => {
    const plate = plates.get(p.number), isOpen = open.has(p.number);
    const ag = (state.owners || {})[p.branch] ? agents.find(a => a.name === state.owners[p.branch]) : null;
    // Agents share your GitHub login, so the agent the hub saw push the branch comes first; "You" only when nobody owns it.
    const by = (state.owners || {})[p.branch] || authorName(p.author || '', state);
    const color = (ag && hueOf(modelOf(ag))) || 'var(--muted)';
    return `<div class="gp-pr${plate ? ' you' : ''}${isOpen ? ' open' : ''}" data-pr="${p.number}">
      <button class="gp-pr-top" data-act="pr" aria-expanded="${isOpen}"><span class="gp-pr-num">#${p.number}</span>
        <span class="gp-pr-title"><b>${esc(p.title)}</b><small><span class="gp-author${by === 'You' ? ' you' : ''}" style="--c:${color}"><i></i>${esc(by)}</span><span>·</span><span class="gp-mono">${esc(p.branch)}</span>${p.draft ? '<span class="gp-chip">draft</span>' : ''}</small></span>
        ${plate ? '<span class="gp-chip bad">your call</span>' : chip(ciChip(p.ci))}</button>
      <div class="gp-pr-detail"><div><div class="gp-pad">
        ${p.checks?.length ? `<ul class="gp-checks">${p.checks.map(c => `<li>${ciIcon(checkState(c))}${esc(c.name)}</li>`).join('')}</ul>` : '<p class="gp-ready">No checks on this branch.</p>'}
        <p class="gp-ready">${esc(p.ready || '')}${p.mergeable === 'CONFLICTING' ? ' <span class="gp-chip warn">has conflicts</span>' : ''}</p>
        <div class="gp-acts">${plate ? (dis => `<button class="gp-btn go" data-act="yes" data-card="${esc(plate.card)}" data-index="${plate.index}"${dis}>${icon('check')}Yes, merge</button><button class="gp-btn" data-act="notyet" data-card="${esc(plate.card)}" data-index="${plate.index}"${dis}>Not yet</button>`)(answering.has(`${plate.card}:${plate.index}`) ? ' disabled' : '') : ''}
          <button class="gp-btn" data-act="thread">Open thread</button></div>
      </div></div></div>
    </div>`;
  }).join('');
}
export function prSummary(state, plates) {
  const n = (state?.prs || []).length;
  return `${n} open${plates?.size ? ` · ${plates.size} need${plates.size === 1 ? 's' : ''} you` : ''}`;
}
export function graphHTML(model, { sel = null, detail = '', project = '' } = {}) {
  const { lanes, rows } = model;
  if (!rows.length) return '<p class="gp-none">No commits read yet.</p>';
  const L = layoutGraph(rows, lanes);
  const row = (c, i) => `<div class="gp-crow${sel === c.sha ? ' sel' : ''}" data-act="commit" data-sha="${esc(c.sha)}" role="button" tabindex="0" style="--gw:${L.gw}px">
      <span class="gp-subj${c.merge ? ' merge' : ''}">${c.tips.map(t => `<span class="gp-bchip" style="--c:${lanes[c.lane]?.color}">${esc(t)}</span>`).join('')}<span class="gp-s">${esc(c.subject)}</span></span>
      <span class="gp-who">${ciIcon(c.ci)}<span class="gp-author${c.author === 'You' ? ' you' : ''}" style="--c:${lanes[c.lane]?.owner ? lanes[c.lane].color : 'var(--muted)'}"><i></i>${esc(c.author)}</span></span>
      <span class="gp-time">${esc(timeShort(c.at))}</span></div>`;
  const seg = (from, to) => `<div class="gp-seg" style="--gw:${L.gw}px;height:${(to - from) * ROW}px">${artSVG(L, from, to)}${rows.slice(from, to).map((c, k) => row(c, from + k)).join('')}</div>`;
  const si = sel ? rows.findIndex(c => c.sha === sel) : -1;
  if (si < 0) return seg(0, rows.length);
  return `${seg(0, si + 1)}<div class="gp-cgap" style="--gw:${L.gw}px"><div class="gp-gapsvg">${gapSVG(L, si)}</div>${detail}</div>${si + 1 < rows.length ? seg(si + 1, rows.length) : ''}`;
}
export const legendHTML = lanes => `<div class="gp-legend">${lanes.map(l => `<span style="--c:${l.color}"><i></i>${esc(l.name)}</span>`).join('')}</div>`;
export function commitDetailHTML(row, files, { project = '', lane = null } = {}) {
  const list = files?.files;
  const max = list?.length ? Math.max(1, ...list.map(f => f.add + f.del)) : 1;
  const body = !files ? '<p class="gp-none">Reading the files…</p>' : files.error ? `<p class="gp-none">${esc(files.error)}</p>`
    : `<ul class="gp-files">${list.map(f => `<li><span class="p" title="${esc(f.path)}">${esc(f.path)}</span><span class="n">+${f.add} −${f.del}</span><span class="gp-bar"><span class="a" style="width:${f.add / max * 100}%"></span><span class="d" style="width:${f.del / max * 100}%"></span></span></li>`).join('')}</ul>${list.length ? '' : '<p class="gp-none">No file changes (a merge with nothing of its own).</p>'}`;
  return `<div class="gp-cdetail"><h4>${esc(row.subject)}</h4>
    <div class="gp-meta"><span>${esc(row.sha.slice(0, 7))}</span>${lane ? `<span>${esc(lane.name)}</span>` : ''}<span>${esc(row.author)} · ${esc(timeShort(row.at))}</span>${row.ci ? chip(ciChip(row.ci)) : ''}</div>
    ${body}
    <div class="gp-acts"><a class="gp-btn" href="/git-diff/${encodeURIComponent(project)}/${esc(row.sha)}" target="_blank" rel="noopener">Show diff${icon('external', 'gp-ext')}</a></div></div>`;
}
export function worktreesHTML(rows) {
  if (!rows.length) return '<p class="gp-none">No worktrees besides the main folder.</p>';
  return rows.map(w => `<div class="gp-wt"><span style="color:${w.color}">${icon('folder')}</span>
    <span class="gp-nm"><b>${esc(w.name)}</b><small><span${w.holds ? ' class="holds"' : ''}>${esc(w.status)}</span> · <span class="gp-mono">${esc(w.branch)}</span></small></span>
    ${w.standing ? '<span class="gp-chip">standing</span>' : w.holds ? '<span class="gp-chip warn">unfinished</span>' : '<span class="gp-chip work">working</span>'}</div>`).join('');
}
export function activityHTML(state, { shown = 7, now = Date.now() } = {}) {
  const feed = state?.feed || [];
  if (!feed.length) return '<p class="gp-none">Nothing yet. The first check only notes what is already there.</p>';
  const lines = feed.slice(0, shown).map(e => activityLine(e, { you: state.you, gitUser: state.gitUser, owners: state.owners || {}, now }));
  return lines.map(a => `<div class="gp-ev"><span class="gp-evi" style="color:${a.cls ? '' : 'var(--muted)'}">${icon(a.icon, a.cls)}</span>
    <span class="gp-tx"><span class="${a.you ? 'gp-you' : ''}">${esc(a.who)}</span> ${a.html}${a.wake ? `<small><span class="gp-woke">${icon('wake')}would wake the orchestrator</span></small>` : ''}</span>
    <span class="gp-time">${esc(a.at)}</span></div>`).join('') + (feed.length > shown ? '<div class="gp-more"><button class="gp-btn" data-act="older">Show older</button></div>' : '');
}

// ---------- the panel ----------
const POLL_OPEN_MS = 30000;
export class GitPanel {
  // root: the #git aside. project(): the current project object ({ name }). agents(): its agents. cards(): its open question cards.
  // get(path) / post(path, body) -> json. answer(cardId, index, text), openThread(). toast(msg). now(): the clock.
  constructor({ root, project, agents = () => [], cards = () => [], get, post, answer, openThread, toast = () => { }, now = () => Date.now(), timers = { setInterval, clearInterval } }) {
    Object.assign(this, { root, project, agents, cards, get, post, answer, openThread, toast, now, timers });
    this.data = null; this.loadedFor = null; this.sel = null; this.files = new Map(); this.openPR = new Set(); this.answering = new Set(); this.closed = new Set(['wt']); this.actsShown = 7;
    this.pollTimer = null; this.tickTimer = null; this.busy = false;
    root.addEventListener('click', e => this.click(e));
    root.addEventListener('keydown', e => { if ((e.key === 'Enter' || e.key === ' ') && e.target.matches?.('[data-act="commit"]')) { e.preventDefault(); this.click(e); } });
  }
  name() { return this.project()?.name || ''; }
  // The panel was opened or closed.
  opened(on) {
    if (!on) { this.timers.clearInterval(this.pollTimer); this.timers.clearInterval(this.tickTimer); this.pollTimer = this.tickTimer = null; return; }
    this.load();
    if (!this.pollTimer) this.pollTimer = this.timers.setInterval(() => this.load(), POLL_OPEN_MS);
    if (!this.tickTimer) this.tickTimer = this.timers.setInterval(() => this.renderMainLine(), 1000);
  }
  async load({ refresh = false } = {}) {
    const name = this.name(); if (!name) return;
    if (this.loadedFor !== name) { this.data = null; this.sel = null; this.files = new Map(); this.openPR = new Set(); this.answering = new Set(); this.loadedFor = name; this.render(); }
    let data = null, error = null;
    try { data = refresh ? await this.post(`/api/git/${encodeURIComponent(name)}/refresh`, {}) : await this.get(`/api/git/${encodeURIComponent(name)}`); }
    catch (e) { error = e.message || 'Could not read the git state.'; }
    if (this.name() !== name) return;   // the project changed while this was in flight: its reply is not for what is shown now
    if (error) this.error = error; else { this.data = data; this.error = null; }
    this.render();
  }
  rerender() { if (this.data) this.render(); }
  model() { return buildLanes({ graph: this.data.graph, prs: this.data.prs, worktrees: this.data.worktrees, owners: this.data.owners || {}, agents: this.agents(), runs: this.data.runs, you: this.data }); }
  q(sel) { return this.root.querySelector(sel); }
  renderMainLine() {
    const el = this.q('#git-mainline'); if (!el || !this.data || this.data.watching === false) return;
    const m = mainLine(this.data, this.now());
    const html = `<span class="gp-branch">${icon('branch')}${esc(m.branch)}</span>${m.chips.map(chip).join('')}<span class="gp-checked">${esc(m.checked)}</span>`;
    if (el.dataset.html !== html) { el.dataset.html = html; el.innerHTML = html; }
  }
  render() {
    const body = this.q('#git-body'); if (!body) return;
    const d = this.data;
    this.q('#git-project').textContent = this.name();
    if (!d) { body.innerHTML = `<p class="gp-none">${esc(this.error || 'Reading the git state…')}</p>`; this.q('#git-mainline').innerHTML = ''; return; }
    if (d.watching === false) { body.innerHTML = `<p class="gp-none">${esc(d.note || 'This project is not watched.')}</p>`; this.q('#git-mainline').innerHTML = ''; return; }
    const keep = body.scrollTop;
    const plates = prPlates(d.prs, this.cards());
    const model = this.model(), wts = worktreeRows(d, { owners: d.owners, agents: this.agents() });
    const si = this.sel ? model.rows.find(r => r.sha === this.sel) : null;
    const detail = si ? commitDetailHTML(si, this.files.get(si.sha), { project: this.name(), lane: model.lanes[si.lane] }) : '';
    const note = reachNote(d, this.now());
    const sec = (id, label, sum, inner, extra = '') => `<div class="gp-sec${this.closed.has(id) ? ' closed' : ''}" data-sec="${id}"><button class="gp-sec-head" data-act="sec" aria-expanded="${!this.closed.has(id)}"><span class="lbl">${label}</span><span class="sum">${esc(sum)}</span>${icon('chev', 'chev')}</button><div class="gp-sec-body"><div><div class="gp-inner">${extra}${inner}</div></div></div></div>`;
    const html = (note ? `<p class="gp-note">${icon('warn')}<span>${esc(note)}</span></p>` : '')
      + (this.error ? `<p class="gp-note">${icon('warn')}<span>${esc(this.error)}</span></p>` : '')
      + sec('pr', 'Pull requests', prSummary(d, plates), prsHTML(d, { plates, open: this.openPR, agents: this.agents(), answering: this.answering }))
      + sec('graph', 'Branches', `${model.lanes.length === 1 ? 'main' : `main + ${model.lanes.length - 1} more`}`, graphHTML(model, { sel: this.sel, detail, project: this.name() }), legendHTML(model.lanes))
      + sec('wt', 'Worktrees', worktreeSummary(wts), worktreesHTML(wts))
      + sec('act', 'GitHub activity', 'every 90 s', activityHTML(d, { shown: this.actsShown, now: this.now() }), `<div class="gp-rule"><span class="gp-woke">${icon('wake')}</span> ${esc(WAKE_RULE)}</div>`);
    if (body.dataset.html !== html) { body.dataset.html = html; body.innerHTML = html; body.scrollTop = keep; }
    this.renderMainLine();
  }
  async click(e) {
    const t = e.target.closest?.('[data-act]'); if (!t || !this.root.contains(t)) return;
    const act = t.dataset.act;
    if (act === 'sec') { const id = t.parentElement.dataset.sec; this.closed.has(id) ? this.closed.delete(id) : this.closed.add(id); return this.render(); }
    if (act === 'pr') { const n = Number(t.parentElement.dataset.pr); this.openPR.has(n) ? this.openPR.delete(n) : this.openPR.add(n); return this.render(); }
    if (act === 'older') { this.actsShown += 10; return this.render(); }
    if (act === 'thread') return this.openThread?.();
    if (act === 'yes' || act === 'notyet') {   // a plain answer through the same Needs you card; one question gets one answer
      const card = t.dataset.card, index = Number(t.dataset.index), key = `${card}:${index}`;
      if (this.answering.has(key)) return;
      this.answering.add(key); this.render();
      try { await this.answer?.(card, index, act === 'yes' ? 'Yes' : 'Not yet'); }
      catch (err) { this.answering.delete(key); this.render(); this.toast(err?.message || 'The answer did not go through.'); }
      return;
    }
    if (act === 'commit') {
      const sha = t.dataset.sha, name = this.name();
      this.sel = this.sel === sha ? null : sha;
      this.render();
      if (this.sel && !this.files.has(sha)) {
        let got;
        try { got = await this.get(`/api/git/${encodeURIComponent(name)}/commit/${sha}`); }
        catch (err) { got = { error: err.message || 'Could not read the files.' }; }
        if (this.name() !== name) return;
        this.files.set(sha, got);
        if (this.sel === sha) this.render();
      }
    }
  }
  async refresh() {
    if (this.busy) return; this.busy = true;
    const b = this.q('#git-refresh'); b?.classList.remove('spin'); void b?.offsetWidth; b?.classList.add('spin');
    try { await this.load({ refresh: true }); } finally { this.busy = false; }
  }
}
