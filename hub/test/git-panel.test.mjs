// The Git panel (git panel plan, Phase D): the pure functions of public/git.js, the panel's clicks with a stand-in page, the commit
// files and diff page on the server side. No browser, no real git.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { makeTmp } from './helpers/tmp.mjs';
import { othersHTML, othersSummary, mergeGraph, filterLane, searchHTML, moreHTML, hitsHTML, authorName, ago, timeShort, normRef, mainLine, reachNote, prPlates, buildLanes, layoutGraph, prsHTML, prSummary, graphHTML, legendHTML, commitDetailHTML, activityLine, activityHTML, worktreeRows, worktreeSummary, worktreesHTML, GitPanel, WAKE_RULE, ROW } from '../public/git.js';
import { diffPage } from '../lib/git-diff-page.mjs';
import { Hub } from '../lib/hub.mjs';
import { Memory } from '../lib/memory.mjs';
import { HubSettings } from '../lib/settings.mjs';

const NOW = Date.parse('2026-12-01T12:00:00');
const SHA = n => String(n).padStart(40, '0');
const commit = (n, parents, subject, refs = [], author = 'Matt', at = NOW - n * 60000) => ({ sha: SHA(n), parents: parents.map(SHA), author, at, subject, refs });
const agents = [{ name: 'elevation', model: 'claude-sonnet-5-5' }, { name: 'offline-maps', model: 'claude-opus-5-5' }];

// 5 commits: main 1<-2<-5(merge of 4), feature branch 3<-4 on feat/elevation, a deleted branch's commit 6 under a merge
const GRAPH = [
  commit(9, [5, 8], 'Merge #72', ['HEAD -> main', 'origin/main']),
  commit(8, [7], 'Gain per section', ['origin/feat/elevation', 'feat/elevation'], 'elevation'),
  commit(7, [5], 'Smooth samples', [], 'elevation'),
  commit(6, [5], 'Record D0004', ['origin/docs/decisions'], 'orchestrator'),
  commit(5, [4], 'Map style', []),
  commit(4, [], 'Trail search')
];
const STATE = { project: 'proj', checkedAt: NOW - 40000, reachedAt: NOW - 40000, you: 'matt-gh', errors: [], gh: { available: true, login: 'matt-gh' },
  main: { branch: 'main', dirty: 0, ahead: 0, behind: 0, upToDate: true },
  owners: { 'feat/elevation': 'elevation' },
  prs: [{ number: 74, title: 'Elevation gain per section', branch: 'feat/elevation', headSha: SHA(8), draft: false, author: 'matt-gh', mergeable: 'MERGEABLE', ci: 'passing', checks: [{ name: 'build', conclusion: 'SUCCESS' }, { name: 'tiles.test', conclusion: 'FAILURE' }], ready: 'ready per elevation\'s last summary' },
    { number: 75, title: 'Offline maps', branch: 'feat/offline-vector', headSha: SHA(7), draft: true, author: 'matt-gh', mergeable: 'CONFLICTING', ci: 'failing', checks: [], ready: 'no worker summary names it' }],
  runs: [], graph: GRAPH,
  worktrees: [{ path: 'C:/p', branch: 'main', main: true, mine: false, dirty: 0 }, { path: 'C:/p/.claude/worktrees/elevation', branch: 'feat/elevation', main: false, mine: true, dirty: 3, unpushed: 2 }, { path: 'C:/p/.claude/worktrees/decisions', branch: 'docs/decisions', main: false, mine: false, dirty: 0, unpushed: 0 }],
  feed: [{ key: 'a:1', kind: 'push', ref: 'main', actor: 'you', hubMade: false, sha: 'abc1234', wouldWake: 'push_to_main_outside', woke: true, at: '2026-12-01T11:30:00' },
    { key: 'r:2', kind: 'ci_failed', ref: 'main', pr: null, run: 8123, wouldWake: 'ci_failed_main', woke: true, at: '2026-12-01T11:00:00' },
    { key: 'a:3', kind: 'push', ref: 'feat/elevation', actor: 'matt-gh', hubMade: true, sha: 'def5678', wouldWake: null, at: '2026-12-01T10:00:00' }] };

// ---------- small things ----------
test('relative times and the main line', () => {
  assert.equal(ago(NOW - 2000, NOW), 'just now'); assert.equal(ago(NOW - 40000, NOW), '40 s ago'); assert.equal(ago(NOW - 4 * 60000, NOW), '4 min ago');
  assert.equal(ago(NOW - 3 * 3600e3, NOW), '3 h ago'); assert.equal(ago(NOW - 3 * 86400e3, NOW), '3 d ago');
  assert.equal(timeShort('2026-12-01T08:05:00', NOW), '8:05'); assert.equal(timeShort('2026-11-30T08:05:00', NOW), 'Mon'); assert.equal(timeShort('2026-10-02T08:05:00', NOW), '2 Oct'); assert.equal(timeShort('nope', NOW), '');
  assert.deepEqual(['HEAD -> main', 'origin/main', 'refs/remotes/origin/feat/x', 'feat/x'].map(normRef), ['main', 'main', 'feat/x', 'feat/x']);
  const m = mainLine(STATE, NOW);
  assert.deepEqual([m.branch, m.chips.map(c => c.text), m.checked], ['main', ['clean', 'up to date with GitHub'], 'checked 40 s ago']);
  const dirty = mainLine({ main: { branch: 'main', dirty: 2, behind: 3, upToDate: false }, checkedAt: NOW }, NOW);
  assert.deepEqual(dirty.chips.map(c => [c.tone, c.text]), [['warn', '2 changed'], ['warn', 'behind GitHub by 3']]);
  assert.equal(mainLine({}, NOW).checked, 'waiting for the first check');
});

test('what the panel says when GitHub is not reached, gh is missing or signed out', () => {
  assert.equal(reachNote(STATE, NOW), null);
  assert.match(reachNote({ ...STATE, gh: { available: false } }, NOW), /not found.*Local git still shows/);
  assert.match(reachNote({ ...STATE, errors: ['gh user: To get started with GitHub CLI, please run: gh auth login'] }, NOW), /signed out/);
  assert.match(reachNote({ ...STATE, reachedAt: null }, NOW), /not reached yet/);
  assert.equal(reachNote({ ...STATE, checkedAt: NOW, reachedAt: NOW - 4 * 60000 }, NOW), 'GitHub not reached, last checked 4 min ago.');
  assert.equal(reachNote({ watching: false }, NOW), null);
});

// ---------- pull requests ----------
test('the red plate is only for a question the merge pass accepts, and names a PR that is open', () => {
  const cards = [{ id: 'c1', open: [{ i: 0, text: 'Which colour?' }, { i: 1, text: 'Merge PR #74 now?' }] }, { id: 'c2', open: [{ i: 0, text: 'Merge #75 once CI is green?' }, { i: 1, text: 'Merge PR #99?' }, { i: 2, text: 'May I merge #75?' }] }];
  const plates = prPlates(STATE.prs, cards);
  assert.deepEqual([...plates.keys()], [74, 75]);
  assert.deepEqual(plates.get(74), { card: 'c1', index: 1, text: 'Merge PR #74 now?' });
  assert.equal(plates.get(75).card, 'c2'); assert.equal(plates.get(75).index, 2, 'the conditional one does not count');
  assert.equal(prPlates(STATE.prs, [{ id: 'x', open: [{ i: 0, text: 'Merge PR #99?' }] }]).size, 0, 'a PR that is not open makes no plate');
  assert.equal(prSummary(STATE, plates), '2 open · 2 need you'); assert.equal(prSummary(STATE, new Map()), '2 open');
});

test('a PR row: red "your call" with Yes and Not yet only when a plate exists; CI failed is amber, never red', () => {
  const plates = prPlates(STATE.prs, [{ id: 'c1', open: [{ i: 1, text: 'Merge PR #74 now?' }] }]);
  const html = prsHTML(STATE, { plates, open: new Set([74]), agents });
  const pr = n => html.split(/(?=<div class="gp-pr(?: |"))/).find(c => c.includes(`data-pr="${n}"`));
  assert.match(pr(74), /gp-pr you open/); assert.match(pr(74), /gp-chip bad">your call/);
  assert.match(pr(74), /data-act="yes" data-card="c1" data-index="1"[^>]*>[\s\S]*?Yes, merge/); assert.match(pr(74), /data-act="notyet"/);
  assert.match(pr(74), /ready per elevation/); assert.match(pr(74), /tiles\.test/);
  assert.doesNotMatch(pr(75), /your call|data-act="yes"/);
  assert.match(pr(75), /gp-chip warn">CI failed/); assert.doesNotMatch(pr(75), /gp-chip bad/);
  assert.match(pr(75), /gp-chip">draft/); assert.match(pr(75), /has conflicts/);
  assert.match(pr(74), /style="--c:#38d9ec"><i><\/i>elevation</, 'the author is the owning agent, in its model hue, not the shared GitHub login');
  assert.match(pr(75), /gp-author you"[^>]*><i><\/i>You</, 'a branch nobody owns shows as You when it is your login');
  assert.match(prsHTML({ prs: [], owners: {} }), /No open pull requests/);
  assert.doesNotMatch(prsHTML({ ...STATE, prs: [{ ...STATE.prs[0], title: '<img src=x onerror=alert(1)>' }] }, {}), /<img/);
});

// ---------- the graph ----------
test('lanes: main first, then docs and each branch; merged branches share a quiet lane; hues come from the owning agent\'s model', () => {
  const m = buildLanes({ graph: GRAPH, prs: STATE.prs, worktrees: STATE.worktrees, owners: STATE.owners, agents, runs: [] });
  assert.deepEqual(m.lanes.map(l => [l.name, l.color]), [['main', 'var(--hud-ice)'], ['docs/decisions', 'var(--accent)'], ['feat/elevation', '#38d9ec']]);
  const lane = n => m.rows.find(r => r.sha === SHA(n)).lane;
  assert.deepEqual([9, 5, 4].map(lane), [0, 0, 0], 'the first-parent line of main');
  assert.deepEqual([8, 7].map(lane), [2, 2]); assert.equal(lane(6), 1);
  assert.deepEqual(m.rows[0].tips, ['main']); assert.deepEqual(m.rows[1].tips, ['feat/elevation']);
  assert.equal(m.rows[0].merge, true);
  assert.equal(m.rows.find(r => r.sha === SHA(8)).ci, 'passing', 'a PR head carries the PR\'s CI');
  // a commit on no branch (a deleted branch) gets a quiet shared lane
  const lone = buildLanes({ graph: [commit(9, [5, 7], 'Merge', ['origin/main']), commit(7, [5], 'old branch work'), commit(5, [], 'base')] });
  assert.deepEqual(lone.lanes.map(l => l.name), ['main', 'merged branches']);
  assert.equal(lone.rows[1].lane, 1);
  // runs give a main commit its CI
  const runs = buildLanes({ graph: [commit(9, [], 'x', ['origin/main'])], runs: [{ headSha: SHA(9), status: 'completed', conclusion: 'failure' }] });
  assert.equal(runs.rows[0].ci, 'failing');
  // never more than 6 lanes
  const many = Array.from({ length: 10 }, (_, i) => commit(10 + i, [1], `b${i}`, [`origin/b${i}`]));
  assert.ok(buildLanes({ graph: [commit(1, [], 'base', ['origin/main']), ...many] }).lanes.length <= 6);
  assert.deepEqual(buildLanes({}).rows, []);
});

test('the lane art draws one path per parent link and a dot per commit', () => {
  const m = buildLanes({ graph: GRAPH, prs: STATE.prs, worktrees: STATE.worktrees, owners: STATE.owners, agents });
  const L = layoutGraph(m.rows, m.lanes);
  assert.equal(L.dots.length, m.rows.length);
  const links = m.rows.reduce((n, r) => n + r.parents.filter(p => m.rows.some(x => x.sha === p)).length, 0);
  assert.equal(L.paths.length, links);
  assert.equal(L.gw, 11 + 2 * 13 + 12);
  assert.equal(L.height, m.rows.length * ROW);
  assert.ok(L.paths.every(p => /^M[\d. -]+/.test(p.d) && p.color));
  assert.ok(L.dots[0].merge && !L.dots[1].merge);
});

test('the graph is drawn as one or two lane pictures, never one per row; opening a commit splits it and carries the lanes through', () => {
  const m = buildLanes({ graph: GRAPH, prs: STATE.prs, worktrees: STATE.worktrees, owners: STATE.owners, agents });
  const closed = graphHTML(m, { project: 'proj' });
  assert.equal((closed.match(/<svg class="gp-lanes"/g) || []).length, 1);
  assert.equal((closed.match(/class="gp-crow/g) || []).length, GRAPH.length);
  assert.match(closed, /<span class="gp-bchip" style="--c:var\(--hud-ice\)">main<\/span>/);
  const open = graphHTML(m, { sel: SHA(7), detail: '<div class="gp-cdetail">DETAIL</div>', project: 'proj' });
  assert.equal((open.match(/<svg class="gp-lanes"/g) || []).length, 2, 'above and below the opened commit');
  assert.ok(open.indexOf('DETAIL') > open.indexOf('gp-crow sel') && open.indexOf('DETAIL') < open.lastIndexOf('gp-seg'));
  assert.match(open, /<div class="gp-gapsvg"><svg[^>]*><line/, 'lanes that run through the opened commit carry on beside it');
  assert.equal((open.match(/class="gp-crow/g) || []).length, GRAPH.length);
  assert.match(graphHTML({ lanes: [], rows: [] }), /No commits read yet/);
  const evil = buildLanes({ graph: [commit(1, [], '<img src=x onerror=alert(1)> subject', ['origin/main'], '<b>x</b>')] });
  assert.doesNotMatch(graphHTML(evil), /<img|<b>/);
  assert.match(legendHTML(m.lanes), /feat\/elevation/);
});

test('a commit opens its files with +/- bars, paths cut from the left, and a Show diff link to the sandboxed page', () => {
  const m = buildLanes({ graph: GRAPH, owners: STATE.owners, agents });
  const row = m.rows[1];
  const html = commitDetailHTML(row, { sha: row.sha, files: [{ path: 'src/elevation/gain.js', add: 88, del: 31 }, { path: 'a<b>.js', add: 1, del: 0 }] }, { project: 'my proj', lane: m.lanes[row.lane] });
  assert.match(html, /<h4>Gain per section<\/h4>/); assert.match(html, /\+88 −31/); assert.match(html, /class="a" style="width:73\.9/);
  assert.match(html, new RegExp(`href="/git-diff/my%20proj/${row.sha}" target="_blank" rel="noopener"`));
  assert.doesNotMatch(html, /<b>/);
  assert.match(commitDetailHTML(row, null), /Reading the files/); assert.match(commitDetailHTML(row, { error: 'boom' }), /boom/);
  assert.match(commitDetailHTML(row, { files: [] }), /No file changes/);
  const css = readFileSync(new URL('../public/git.css', import.meta.url), 'utf8');
  assert.match(css, /\.gp-files \.p\{[^}]*direction:rtl/, 'file paths are cut from the left');
  assert.match(css, /prefers-reduced-motion/); assert.doesNotMatch(css, /overflow-x:\s*(auto|scroll)/);
});

// ---------- activity and worktrees ----------
test('the feed: fixed words, who did it, a bolt only on what would wake, none on seeded history', () => {
  const l = ev => activityLine(ev, { owners: STATE.owners, now: NOW });
  const [a, b, c] = STATE.feed.map(l);
  assert.deepEqual([a.who, a.you, a.wake, a.at], ['You', true, true, '11:30']); assert.match(a.html, /pushed <span class="gp-mono">abc1234<\/span> to <span class="gp-mono">main<\/span>/);
  assert.deepEqual([b.who, b.cls, b.wake], ['CI', 'gp-fail', true]); assert.match(b.html, /failed on main · run 8123/);
  assert.deepEqual([c.who, c.wake], ['elevation', false], 'the hub\'s own push is named by its agent');
  assert.equal(l({ kind: 'push', ref: 'main', actor: 'x', wouldWake: 'push_to_main_outside', seeded: true }).wake, false);
  // a bolt for what really woke it; an event that would wake but has not (a paused project) is "waiting"; Matt's own merge has neither
  const held = l({ kind: 'pr_merged', pr: 83, ref: 'feat/b', actor: 'colleague-gh', wouldWake: 'pr_closed_outside', woke: false });
  assert.deepEqual([held.wake, held.held], [false, true]);
  assert.deepEqual([l({ kind: 'pr_merged', pr: 81, ref: 'feat/a', actor: 'you', wouldWake: null, woke: false }).wake, l({ kind: 'pr_merged', pr: 81, ref: 'feat/a', actor: 'you', wouldWake: null }).held], [false, false]);
  assert.match(activityHTML({ feed: [{ kind: 'pr_merged', pr: 83, ref: 'feat/b', actor: 'colleague-gh', wouldWake: 'pr_closed_outside', woke: false, key: 'k' }] }), /waiting to wake the orchestrator/);
  assert.doesNotMatch(activityHTML({ feed: [{ kind: 'pr_merged', pr: 81, ref: 'feat/a', actor: 'you', key: 'k2' }] }), /orchestrator/);
  assert.match(l({ kind: 'pr_merged', pr: 72, ref: 'feat/a', sha: 'abc1234', actor: 'you' }).html, /merged <b>#72<\/b>/);
  assert.match(l({ kind: 'ci_failed', pr: 75, ref: 'feat/x', run: 5 }).html, /failed on <b>#75<\/b>/);
  assert.equal(l({ kind: 'weird<script>' }).html, 'weird&lt;script&gt;');
  const html = activityHTML(STATE, { shown: 2, now: NOW });
  assert.equal((html.match(/class="gp-ev"/g) || []).length, 2); assert.match(html, /Show older/); assert.match(html, /woke the orchestrator/);
  assert.doesNotMatch(activityHTML(STATE, { shown: 7, now: NOW }), /Show older/);
  assert.match(activityHTML({ feed: [] }), /Nothing yet/);
  assert.match(WAKE_RULE, /woke the orchestrator/); assert.match(WAKE_RULE, /merged by someone other than you/); assert.doesNotMatch(WAKE_RULE, /nothing is sent|written down/);
});

test('worktrees: owner hue, what each still holds, the standing one marked', () => {
  const rows = worktreeRows(STATE, { owners: STATE.owners, agents });
  assert.deepEqual(rows.map(r => [r.name, r.holds, r.status, r.standing]), [['elevation', true, '3 changed files, 2 commits not pushed', false], ['decisions', false, 'standing worktree for the decision records', true]]);
  assert.equal(rows[0].color, '#38d9ec');
  assert.equal(worktreeSummary(rows), '2 · 1 holds unfinished work');
  const html = worktreesHTML(rows);
  assert.match(html, /gp-chip warn">unfinished/); assert.match(html, /gp-chip">standing/); assert.doesNotMatch(html, /Delete|Give to a worker/, 'those wait for Phase E');
  assert.match(worktreesHTML([]), /No worktrees/);
});

// ---------- the panel with a stand-in page ----------
function page() {
  const els = {};
  const mk = id => (els[id] ||= { id, innerHTML: '', textContent: '', dataset: {}, scrollTop: 0, classList: { add() { }, remove() { } }, offsetWidth: 0 });
  const handlers = {};
  const root = { addEventListener: (ev, fn) => { handlers[ev] = fn; }, contains: () => true, querySelector: sel => mk(sel.replace(/^#/, '')) };
  const btn = (act, data = {}, parent = {}) => ({ dataset: { act, ...data }, parentElement: { dataset: parent }, closest: () => btn.self, matches: () => true });
  const click = (act, data = {}, parent = {}) => { const t = { dataset: { act, ...data }, parentElement: { dataset: parent } }; t.closest = () => t; return handlers.click({ target: t }); };
  const type = v => handlers.input({ target: { matches: s => s === '[data-search]', value: v } });
  return { root, els, click, mk, type };
}
function panel(over = {}) {
  const p = page(), calls = { get: [], post: [], answer: [], thread: 0 }, timers = { set: [], cleared: [], timeouts: [] };
  const gp = new GitPanel({ root: p.root, project: () => ({ name: over.name || 'proj' }), agents: () => agents, cards: () => over.cards || [{ id: 'c1', open: [{ i: 1, text: 'Merge PR #74 now?' }] }],
    get: async path => { calls.get.push(path); if (over.route) { const r = await over.route(path); if (r !== undefined) return r; } if (/\/commit\//.test(path)) return { sha: path.split('/').pop(), files: [{ path: 'a.js', add: 1, del: 0 }] }; if (over.fail) throw new Error('hub says no'); return over.data || STATE; },
    post: async (path, body) => { calls.post.push([path, body]); return { ...STATE, checkedAt: NOW }; },
    answer: (card, index, text) => calls.answer.push([card, index, text]), openThread: () => { calls.thread++; }, now: () => NOW,
    timers: { setInterval: (f, ms) => { timers.set.push(ms); return timers.set.length; }, clearInterval: t => timers.cleared.push(t),
      setTimeout: (f, ms) => { timers.timeouts.push({ f, ms, live: true }); return timers.timeouts.length; }, clearTimeout: t => { if (timers.timeouts[t - 1]) timers.timeouts[t - 1].live = false; } } });
  return { gp, p, calls, timers };
}

test('opening loads the state and starts polling; closing stops; a refusal is shown in plain words', async () => {
  const { gp, p, calls, timers } = panel();
  gp.opened(true); await new Promise(r => setTimeout(r, 5));
  assert.deepEqual(calls.get, ['/api/git/proj']);
  assert.deepEqual(timers.set, [60000, 1000], 'a slow fallback poll; the hub nudges the page when something changed');
  assert.match(p.els['git-body'].innerHTML, /Pull requests/); assert.match(p.els['git-body'].innerHTML, /GitHub activity/);
  assert.equal(p.els['git-project'].textContent, 'proj');
  assert.match(p.els['git-mainline'].innerHTML, /clean/);
  gp.opened(false); assert.equal(timers.cleared.length, 2);
  const bad = panel({ fail: true }); bad.gp.opened(true); await new Promise(r => setTimeout(r, 5));
  assert.match(bad.p.els['git-body'].innerHTML, /hub says no/);
  const off = panel({ data: { project: 'proj', watching: false, note: 'The git watch is off on a test hub.', feed: [] } }); off.gp.opened(true); await new Promise(r => setTimeout(r, 5));
  assert.match(off.p.els['git-body'].innerHTML, /off on a test hub/);
});

test('Yes on the red plate answers the same Needs you card with a plain "Yes"; Not yet likewise; Refresh posts', async () => {
  const { gp, p, calls } = panel();
  await gp.load();
  assert.match(p.els['git-body'].innerHTML, /your call/);
  await p.click('yes', { card: 'c1', index: '1' });
  assert.deepEqual(calls.answer, [['c1', 1, 'Yes']]);
  const no = panel(); await no.gp.load(); await no.p.click('notyet', { card: 'c1', index: '1' });
  assert.deepEqual(no.calls.answer, [['c1', 1, 'Not yet']]);
  await gp.refresh();
  assert.deepEqual(calls.post, [['/api/git/proj/refresh', {}]]);
  await p.click('thread'); assert.equal(calls.thread, 1);
});

test('a click on a commit opens it, reads its files once, and a second click closes it; sections and PRs fold', async () => {
  const { gp, p, calls } = panel();
  await gp.load();
  await p.click('commit', { sha: SHA(8) });
  assert.deepEqual(calls.get.filter(c => /commit/.test(c)), [`/api/git/proj/commit/${SHA(8)}`]);
  assert.match(p.els['git-body'].innerHTML, /gp-cdetail/); assert.match(p.els['git-body'].innerHTML, /a\.js/);
  await p.click('commit', { sha: SHA(8) });
  assert.doesNotMatch(p.els['git-body'].innerHTML, /gp-cdetail/);
  await p.click('commit', { sha: SHA(8) });
  assert.equal(calls.get.filter(c => /commit/.test(c)).length, 1, 'cached');
  assert.match(p.els['git-body'].innerHTML, /data-sec="wt"/);
  assert.match(p.els['git-body'].innerHTML, /gp-sec closed" data-sec="wt"/, 'worktrees are folded by default');
  await p.click('sec', {}, { sec: 'wt' }); assert.doesNotMatch(p.els['git-body'].innerHTML, /gp-sec closed" data-sec="wt"/);
  await p.click('pr', {}, { pr: '74' }); assert.match(p.els['git-body'].innerHTML, /gp-pr (you )?open" data-pr="74"/);
  await p.click('older'); assert.equal(gp.actsShown, 17);
});

test('one tap, one answer: both plate buttons are disabled once one is tapped, and a failed answer frees them', async () => {
  const { gp, p, calls } = panel();
  await gp.load();
  const first = p.click('yes', { card: 'c1', index: '1' });
  await p.click('notyet', { card: 'c1', index: '1' }); await p.click('yes', { card: 'c1', index: '1' });
  await first;
  assert.deepEqual(calls.answer, [['c1', 1, 'Yes']]);
  assert.match(p.els['git-body'].innerHTML, /data-act="yes"[^>]*disabled/); assert.match(p.els['git-body'].innerHTML, /data-act="notyet"[^>]*disabled/);
  // a refused answer: the buttons come back and the reason is shown
  const msgs = [], q = panel(); q.gp.toast = m => msgs.push(m); q.gp.answer = async () => { throw new Error('no such card'); };
  await q.gp.load(); await q.p.click('yes', { card: 'c1', index: '1' });
  assert.deepEqual(msgs, ['no such card']); assert.doesNotMatch(q.p.els['git-body'].innerHTML, /disabled/);
});

test('a reply that comes back after the project changed is dropped', async () => {
  let name = 'proj', release; const gate = new Promise(r => { release = r; });
  const p = page(), calls = [];
  const gp = new GitPanel({ root: p.root, project: () => ({ name }), get: async path => { calls.push(path); if (/proj$/.test(path)) { await gate; return STATE; } return { ...STATE, project: 'other', prs: [] }; }, post: async () => ({}), now: () => NOW });
  const slow = gp.load(); name = 'other'; await gp.load();
  release(); await slow;
  assert.equal(gp.data.project, 'other', 'the slow reply for the first project did not overwrite');
  assert.match(p.els['git-project'].textContent, /other/);
});

test('one name for you: the GitHub login or the repo\'s git user reads as You in pull requests, commits and activity', () => {
  const S = { ...STATE, gitUser: 'Matt S' };
  assert.equal(authorName('MATT-GH', S), 'You'); assert.equal(authorName('matt s', S), 'You'); assert.equal(authorName('elevation', S), 'elevation'); assert.equal(authorName('', S), '');
  const m = buildLanes({ graph: [commit(1, [], 'x', ['origin/main'], 'Matt S'), commit(2, [1], 'y', [], 'matt-gh'), commit(3, [2], 'z', [], 'someone')], you: S });
  assert.deepEqual(m.rows.map(r => r.author), ['You', 'You', 'someone']);
  assert.match(graphHTML(m), /gp-author you"[^>]*><i><\/i>You</);
  assert.match(prsHTML({ ...S, prs: [{ ...S.prs[0], branch: 'nobody', author: 'Matt S' }], owners: {} }), /gp-author you"[^>]*><i><\/i>You</);
  assert.equal(activityLine({ kind: 'push', ref: 'main', actor: 'Matt S' }, { gitUser: 'Matt S', now: NOW }).who, 'You');
});

// ---------- the server's side ----------
test('the Show diff page is escaped text in a dark page with no scripts of its own', () => {
  const html = diffPage('abcdef1234', 'diff --git a/x b/x\n+<script>alert(1)</script>\n-old & "gone"\n@@ -1 +1 @@');
  assert.ok(!/<script/i.test(html)); assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(html, /<span class="a">\+&lt;script/); assert.match(html, /<span class="d">-old &amp; &quot;gone&quot;/); assert.match(html, /<span class="k">@@/);
  assert.match(html, /Diff · abcdef1/);
});

test('the hub reads one commit\'s files and patch through the queue, refuses anything that is not a sha, and the state carries owners and readiness', async t => {
  const root = makeTmp('crux-gp-', t), dir = join(root, 'proj');
  mkdirSync(join(dir, '.git'), { recursive: true });
  const calls = [];
  const run = async (cmd, args) => {
    calls.push([cmd, ...args].join(' '));
    if (args[0] === 'show' && args.includes('--numstat')) return '88\t31\tsrc/a.js\n-\t-\tlogo.png\n3\t0\tdir/with\ttab.txt\n';
    if (args[0] === 'show') return 'commit abc\n+hello\n';
    if (args[0] === 'rev-list' && args[1] === '--left-right') return '0\t0\n';
    if (args[0] === 'worktree') return `worktree ${dir}\nbranch refs/heads/main\n`;
    if (cmd === 'git' && args[0] === 'status') return '';
    if (args[0] === 'pr' && args[1] === 'list') return args.includes('open') ? JSON.stringify([{ number: 74, title: 'T', headRefName: 'feat/e', headRefOid: SHA(1), statusCheckRollup: [] }]) : '[]';
    if (args[0] === 'api' && args[1] === 'user') return 'matt\n';
    if (args[0] === 'api') return '[]';
    if (args[0] === 'run') return '[]';
    if (args[0] === 'for-each-ref') return '';
    if (args[0] === 'rev-parse') return `${SHA(3)}\n`;
    return '';
  };
  const hub = new Hub({ projects: [dir], memory: new Memory(join(root, 'home')), settings: new HubSettings({ file: null }), noAgents: true, watchGit: true, gitRun: () => run });
  const p = hub.project('proj');
  const out = await hub.gitCommit('proj', SHA(5));
  assert.deepEqual(out.files, [{ path: 'src/a.js', add: 88, del: 31 }, { path: 'logo.png', add: 0, del: 0 }, { path: 'dir/with\ttab.txt', add: 3, del: 0 }]);
  await hub.gitCommit('proj', SHA(5)); assert.equal(calls.filter(c => c.startsWith('git show --numstat')).length, 1, 'cached');
  assert.match(await hub.gitDiff('proj', SHA(5)), /\+hello/);
  await assert.rejects(() => hub.gitCommit('proj', '--output=/tmp/x'), /not a commit/);
  await assert.rejects(() => hub.gitDiff('proj', 'HEAD~1'), /not a commit/);
  // the state: an owner per branch the hub saw pushed, and readiness from the worker summaries
  p.log.append('summary', { thread: 'feat-e', from: 'elevation', done: ['Opened PR #74, ready for review'], questions: [], blocked_on: [], changed: [] });
  await p.gitWatch.recordToolResult({ agent: 'elevation', command: 'git push origin feat/e', ok: true, cwd: dir });
  const v = hub.gitView('proj');
  assert.match(v.prs.length ? 'x' : 'y', /y/, 'nothing polled yet');
  await hub.gitRefresh('proj');
  const w = hub.gitView('proj');
  assert.match(w.prs[0].ready, /ready per elevation/); assert.deepEqual(w.owners, { 'feat/e': 'elevation' });
  assert.equal(w.worktrees.length, 1);
  p.gitWatch.stop();
});

test('the page wires the panel: refresh button, stylesheet, symbols, and the route for one commit', () => {
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  assert.match(html, /id="git-refresh"[^>]*data-tip="Check GitHub now"/); assert.match(html, /<link rel="stylesheet" href="git\.css">/);
  for (const s of ['branch', 'merge', 'push', 'refresh', 'wake', 'run', 'dot']) assert.match(html, new RegExp(`<symbol id="i-${s}"`), s);
  const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  assert.match(app, /gitPanel\?\.opened\(panel === 'git'\)/);
  assert.match(app, /api\('\/api\/answer', \{ project: proj\(\)\.name, question: card, answers: \[\{ index, text, own: true \}\] \}\)/, 'the plate answers through the same route as the card, marked as your own tap');
  assert.match(readFileSync(new URL('../public/git.css', import.meta.url), 'utf8'), /@media \(pointer:coarse\)\{\.gp-crow::before\{[^}]*top:-6px;bottom:-6px/, 'commit rows reach 44 px on a phone');
  const server = readFileSync(new URL('../server.mjs', import.meta.url), 'utf8');
  assert.match(server, /'GET \/api\/git\/commit'/); assert.match(server, /git-diff/); assert.match(server, /\.\.\.AGENT_CONTENT/);
});

// ---------- history: pages, branch filter, search ----------
const many = (from, n) => Array.from({ length: n }, (_, i) => commit(from + i, [from + i + 1], `c${from + i}`, i === 0 && from === 1000 ? ['origin/main'] : []));

test('lanes stay right across pages: a second page extends the lines of the first, and a commit is never counted twice', () => {
  const first = [commit(30, [20], 'tip of main', ['origin/main']), commit(29, [20], 'branch work', ['origin/feat/elevation'], 'elevation')];
  const second = [commit(20, [10], 'older main'), commit(10, [], 'root'), commit(30, [20], 'tip of main', ['origin/main'])];
  const all = mergeGraph(first, second);
  assert.deepEqual(all.map(c => c.sha), [SHA(30), SHA(29), SHA(20), SHA(10)]);
  const prs = [{ number: 1, branch: 'feat/elevation', headSha: SHA(29) }];
  const one = buildLanes({ graph: first, prs, owners: STATE.owners, agents });
  const two = buildLanes({ graph: all, prs, owners: STATE.owners, agents });
  assert.equal(one.rows.find(r => r.sha === SHA(30)).lane, two.rows.find(r => r.sha === SHA(30)).lane, 'the first page keeps its lanes');
  assert.deepEqual([20, 10].map(n => two.rows.find(r => r.sha === SHA(n)).lane), [0, 0], 'the new commits sit on the main line');
  assert.equal(layoutGraph(two.rows, two.lanes).paths.length, 3, 'links across the page seam are drawn');
});

test('the legend is the filter: one branch alone, drawn in its own lane; tap again for all; no toggle switch', () => {
  const m = buildLanes({ graph: GRAPH, prs: STATE.prs, worktrees: STATE.worktrees, owners: STATE.owners, agents });
  const f = filterLane(m, 'feat/elevation');
  assert.deepEqual(f.lanes.map(l => l.name), ['feat/elevation']); assert.deepEqual(f.rows.map(r => [r.sha, r.lane]), [[SHA(8), 0], [SHA(7), 0]]);
  assert.equal(filterLane(m, 'gone'), m); assert.equal(filterLane(m, null), m);
  const html = graphHTML(f, { project: 'proj' });
  assert.equal((html.match(/class="gp-crow/g) || []).length, 2);
  const lit = legendHTML(m.lanes, 'feat/elevation');
  assert.match(lit, /class="gp-legend picked"/); assert.match(lit, /<button type="button" data-act="lane" data-lane="feat\/elevation" aria-pressed="true" class="on"/);
  assert.match(lit, /data-lane="main" aria-pressed="false" class=""/); assert.doesNotMatch(lit, /type="checkbox"|role="switch"/);
  assert.doesNotMatch(legendHTML(m.lanes), /picked/);
});

test('Show next 100: the panel asks for the next page by what it holds, adds it, and the button goes when a page comes back short', async () => {
  const first = many(1000, 100).map((c, i, a) => ({ ...c, parents: a[i + 1] ? [a[i + 1].sha] : [SHA(5000)] }));
  const second = Array.from({ length: 40 }, (_, i) => commit(5000 + i, [5001 + i], `old${i}`));
  const { gp, p, calls } = panel({ data: { ...STATE, graph: first, prs: [], owners: {} }, route: path => (/\/log\?skip=/.test(path) ? { skip: 100, commits: second, more: false } : undefined) });
  await gp.load();
  assert.match(p.els['git-body'].innerHTML, /data-act="morelog"[^>]*>Show next 100</);
  await p.click('morelog');
  assert.deepEqual(calls.get.filter(c => /\/log/.test(c)), ['/api/git/proj/log?skip=100&key=']);
  assert.equal((p.els['git-body'].innerHTML.match(/class="gp-crow/g) || []).length, 140);
  assert.doesNotMatch(p.els['git-body'].innerHTML, /Show next/);
  await gp.load(); assert.equal((p.els['git-body'].innerHTML.match(/class="gp-crow/g) || []).length, 140, 'a poll keeps the pages already read');
  const short = panel(); await short.gp.load();
  assert.doesNotMatch(short.p.els['git-body'].innerHTML, /Show next/, 'a short first page has no button');
});

test('tapping a branch filters the graph, tapping it again shows all', async () => {
  const { gp, p } = panel();
  await gp.load();
  const rows = () => (p.els['git-body'].innerHTML.match(/class="gp-crow/g) || []).length;
  assert.equal(rows(), GRAPH.length);
  await p.click('lane', { lane: 'feat/elevation' });
  assert.equal(rows(), 2); assert.match(p.els['git-body'].innerHTML, /only feat\/elevation/); assert.match(p.els['git-body'].innerHTML, /gp-legend picked/);
  await p.click('lane', { lane: 'feat/elevation' });
  assert.equal(rows(), GRAPH.length);
});

test('search: waits for a pause in typing, asks the server once, shows plain rows, drops a late reply, and clearing returns to the graph', async () => {
  const hits = { q: 'gain', commits: [{ sha: SHA(8), author: 'matt-gh', at: NOW - 60000, subject: 'Gain <b>per</b> section' }, { sha: SHA(7), author: 'elevation', at: NOW - 120000, subject: 'Smooth samples' }], more: false };
  const { gp, p, calls, timers } = panel({ route: path => (/\/search\?q=/.test(path) ? hits : undefined) });
  await gp.load();
  p.type('g'); p.type('ga'); p.type('gain');
  assert.equal(timers.timeouts.filter(t => t.live).length, 1, 'only the last key counts'); assert.equal(timers.timeouts.at(-1).ms, 350);
  assert.equal(calls.get.filter(c => /search/.test(c)).length, 0);
  timers.timeouts.at(-1).f(); await new Promise(r => setTimeout(r, 5));
  assert.deepEqual(calls.get.filter(c => /search/.test(c)), ['/api/git/proj/search?q=gain']);
  const html = p.els['git-body'].innerHTML;
  assert.equal((html.match(/class="gp-hit/g) || []).length, 2); assert.match(html, /2 found/); assert.doesNotMatch(html, /<b>per/); assert.match(html, /gp-author you"[^>]*><i><\/i>You</);
  assert.doesNotMatch(html, /gp-crow/, 'the graph gives way to the results'); assert.match(html, /data-search[^>]*value="gain"/);
  await p.click('hit', { sha: SHA(8) });
  assert.match(p.els['git-body'].innerHTML, /gp-hit sel/); assert.match(p.els['git-body'].innerHTML, /gp-cdetail/);
  await p.click('clear');
  assert.match(p.els['git-body'].innerHTML, /gp-crow/); assert.doesNotMatch(p.els['git-body'].innerHTML, /gp-hit/);
  // a reply that arrives after the words changed is dropped
  let late; const slow = panel({ route: path => (/\/search\?q=/.test(path) ? new Promise(r => { late = r; }) : undefined) });
  await slow.gp.load(); slow.p.type('old'); slow.timers.timeouts.at(-1).f(); await new Promise(r => setTimeout(r, 2));
  slow.p.type(''); late(hits); await new Promise(r => setTimeout(r, 2));
  assert.doesNotMatch(slow.p.els['git-body'].innerHTML, /gp-hit/);
  assert.match(hitsHTML({ commits: [], more: false }), /Nothing in the history matches/);
  assert.match(hitsHTML({ commits: hits.commits, more: true }), /newest 2/);
});

test('the server pages the graph and searches the whole history with arguments only: fixed strings, case-insensitive, input checked', async t => {
  const root = makeTmp('crux-gh-', t), dir = join(root, 'proj');
  mkdirSync(join(dir, '.git'), { recursive: true });
  const calls = [];
  const line = (n, who, subj, at = 1000 + n) => `${SHA(n)}\0${n > 1 ? SHA(n - 1) : ''}\0${who}\0${at}\0${subj}\0`;
  const run = async (cmd, args) => {
    calls.push([cmd, ...args]);
    if (args[0] === 'log' && args.includes('--branches')) {
      if (args.some(a => a.startsWith('--grep='))) return `${line(5, 'a', 'Fix gain')}\n${line(3, 'b', 'Fix gain too')}\n`;
      if (args.some(a => a.startsWith('--author='))) return `${line(5, 'a', 'Fix gain')}\n${line(4, 'Gail', 'other')}\n`;
      return `${line(2, 'c', 'touches gain.js')}\n`;
    }
    if (args[0] === 'log') return Array.from({ length: 100 }, (_, i) => line(500 - i, 'x', `s${i}`)).join('\n');
    if (args[0] === 'for-each-ref') return 'refs/remotes/origin/main\nrefs/remotes/origin/docs/decisions\n';
    if (args[0] === 'worktree') return `worktree ${dir}\nbranch refs/heads/main\n`;
    if (args[0] === 'rev-list' && args[1] === '--left-right') return '0\t0\n';
    if (args[0] === 'pr') return '[]'; if (args[0] === 'api' && args[1] === 'user') return 'matt\n'; if (args[0] === 'api') return '[]'; if (args[0] === 'run') return '[]';
    if (args[0] === 'rev-parse') return `${SHA(3)}\n`;
    return '';
  };
  const hub = new Hub({ projects: [dir], memory: new Memory(join(root, 'home')), settings: new HubSettings({ file: null }), noAgents: true, watchGit: true, gitRun: () => run });
  const w = hub.project('proj').gitWatch;
  assert.deepEqual(await hub.gitLog('proj', 0), { skip: 0, commits: [], more: false, key: '' }, 'nothing before the first poll');
  await hub.gitRefresh('proj');
  const first = calls.find(c => c[1] === 'log' && !c.includes('--skip'));
  assert.deepEqual(first.slice(1, 5), ['log', '--date-order', '-n', '100']); assert.ok(first.includes('refs/remotes/origin/main'));
  const page = await hub.gitLog('proj', 100);
  const pc = calls.filter(c => c[1] === 'log' && c.includes('--skip')).at(-1);
  assert.deepEqual(pc.slice(1, 5), ['log', '--date-order', '--skip', '100']); assert.equal(pc[pc.indexOf('-n') + 1], '100'); assert.ok(pc.includes('refs/remotes/origin/main'));
  assert.equal(page.commits.length, 100); assert.equal(page.more, true);
  for (const bad of [-1, 1.5, 'abc', '1; rm -rf', 99999, '--output=x']) await assert.rejects(() => hub.gitLog('proj', bad), /not a place/, String(bad));
  // search
  calls.length = 0;
  const r = await hub.gitSearch('proj', '  Fix gain ');
  const s = calls.filter(c => c[1] === 'log');
  assert.equal(s.length, 3); assert.ok(s.every(c => c[0] === 'git' && c.includes('--branches') && c.includes('--remotes') && c[c.indexOf('-n') + 1] === '100'));
  assert.ok(s[0].includes('--grep=Fix gain') && s[0].includes('-F') && s[0].includes('-i'));
  assert.ok(s[1].includes('--author=Fix gain') && s[1].includes('-F') && s[1].includes('-i'));
  assert.deepEqual(s[2].slice(s[2].indexOf('--')), ['--', ':(glob,icase)**/*Fix gain*', ':(glob,icase)**/*Fix gain*/**']);
  assert.deepEqual(r.commits.map(c => c.sha), [SHA(5), SHA(4), SHA(3), SHA(2)], 'newest first, a commit found twice once');
  assert.deepEqual(Object.keys(r.commits[0]), ['sha', 'author', 'at', 'subject']);
  calls.length = 0; await hub.gitSearch('proj', 'a*[b]\\?.js');
  assert.equal(calls.filter(c => c[1] === 'log').at(-1).at(-2), ':(glob,icase)**/*a\\*\\[b\\]\\\\\\?.js*', 'glob characters in a file name are matched as letters');
  for (const [q, msg] of [['a', /at least two/], ['', /at least two/], ['x'.repeat(81), /under 80/], ['bad\nline', /cannot take/], ['bad\0nul', /cannot take/]]) await assert.rejects(() => hub.gitSearch('proj', q), msg);
  assert.equal((await hub.gitSearch('proj', 'x'.repeat(80))).q.length, 80);
  // a failing git in one of the three searches still answers; all three failing says so plainly
  const keep = w.run;
  w.run = async (c, a) => { if (a.some(x => String(x).startsWith('--author='))) throw new Error('boom'); return keep(c, a); };
  assert.ok((await hub.gitSearch('proj', 'gain')).commits.length > 0);
  w.run = async () => { throw new Error('boom'); };
  await assert.rejects(() => hub.gitSearch('proj', 'gain'), /could not search/);
  w.stop();
});

async function watchWith(t, run) {
  const root = makeTmp('crux-gh2-', t), dir = join(root, 'proj');
  mkdirSync(join(dir, '.git'), { recursive: true });
  const hub = new Hub({ projects: [dir], memory: new Memory(join(root, 'home')), settings: new HubSettings({ file: null }), noAgents: true, watchGit: true, gitRun: () => run });
  return { hub, w: hub.project('proj').gitWatch };
}
const lineOf = (n, who = 'a', subj = `s${n}`) => `${SHA(n)}\0${n > 1 ? SHA(n - 1) : ''}\0${who}\0${1000 + n}\0${subj}\0`;
const quietRun = refs => async (cmd, args) => {
  if (args[0] === 'for-each-ref') return refs();
  if (args[0] === 'worktree') return 'worktree /x\nbranch refs/heads/main\n';
  if (args[0] === 'rev-list' && args[1] === '--left-right') return '0\t0\n';
  if (args[0] === 'log') return Array.from({ length: 100 }, (_, i) => lineOf(900 - i)).join('\n');
  if (args[0] === 'pr' || args[0] === 'run') return '[]'; if (args[0] === 'api' && args[1] === 'user') return 'matt\n'; if (args[0] === 'api') return '[]';
  if (args[0] === 'rev-parse') return `${SHA(3)}\n`;
  return '';
};

test('one search at a time per project: a newer one replaces any that is waiting, so typing cannot pile git calls up', async t => {
  const gates = [], ran = [];
  const run = async (cmd, args) => {
    if (args[0] === 'log' && args.includes('--branches')) { const g = args.find(a => a.startsWith('--grep=')); if (g) { ran.push(g); await new Promise(r => gates.push(r)); } return ''; }
    return quietRun(() => '')(cmd, args);
  };
  const { w } = await watchWith(t, run);
  const a = w.searchCommits('aa'), b = w.searchCommits('bb'), c = w.searchCommits('cc');
  const bErr = assert.rejects(b, /replaced/);
  await new Promise(r => setImmediate(r));
  assert.deepEqual(ran, ['--grep=aa'], 'only the first search is running; the others wait');
  gates.shift()(); await a; await bErr;
  await new Promise(r => setImmediate(r)); await new Promise(r => setImmediate(r));
  assert.deepEqual(ran, ['--grep=aa', '--grep=cc'], 'the newest one ran next; the replaced one never did');
  gates.shift()(); assert.equal((await c).q, 'cc');
  assert.equal(w.searching, false); assert.equal(w.waiting, null);
  const d = w.searchCommits('dd'); await new Promise(r => setImmediate(r)); gates.shift()(); assert.equal((await d).q, 'dd', 'idle again: runs straight away');
  w.stop();
});

test('a page is only read against the branches it was counted for: a changed set of branches makes it stale', async t => {
  let refs = 'refs/remotes/origin/main\n';
  const { hub, w } = await watchWith(t, quietRun(() => refs));
  await hub.gitRefresh('proj');
  const key = hub.gitView('proj').graphKey;
  assert.match(key, /^[0-9a-f]{12}$/);
  const ok = await hub.gitLog('proj', 100, key);
  assert.equal(ok.commits.length, 100); assert.equal(ok.key, key); assert.equal(ok.stale, undefined);
  refs = 'refs/remotes/origin/main\nrefs/remotes/origin/docs/decisions\n';
  w.lastPollAt = 0; await hub.gitRefresh('proj');
  const now = hub.gitView('proj').graphKey; assert.notEqual(now, key, 'the key follows the set of branches');
  const stale = await hub.gitLog('proj', 100, key);
  assert.deepEqual([stale.stale, stale.commits.length, stale.key], [true, 0, now]);
  assert.equal((await hub.gitLog('proj', 100, now)).commits.length, 100); assert.equal((await hub.gitLog('proj', 100)).commits.length, 100, 'no key: as before');
  w.stop();
});

test('pages read before the first page moved on are dropped, never joined to it; the button hides at the deepest page', async () => {
  const first = n => Array.from({ length: 100 }, (_, i) => commit(n - i, [n - i - 1], `c${n - i}`, i === 0 ? ['origin/main'] : []));
  const second = Array.from({ length: 100 }, (_, i) => commit(700 - i, [699 - i], `old${i}`));
  let page = first(900), key = 'k1';
  const { gp, p, calls } = panel({ data: { ...STATE, prs: [], owners: {}, get graph() { return page; }, get graphKey() { return key; } }, route: path => (/\/log\?skip=/.test(path) ? { skip: 100, commits: second, more: true, key } : undefined) });
  await gp.load(); await p.click('morelog');
  assert.match(calls.get.at(-1), /\/log\?skip=100&key=k1$/);
  assert.equal(gp.graphRows().length, 200);
  page = first(901); await gp.load();   // a new commit arrived: the first page now ends one commit later
  assert.equal(gp.graphRows().length, 100, 'the old second page would leave a gap, so it is dropped');
  assert.match(p.els['git-body'].innerHTML, /Show next 100/);
  await p.click('morelog'); assert.equal(gp.graphRows().length, 200);
  key = 'k2'; await gp.load();   // the set of branches changed
  assert.equal(gp.graphRows().length, 100, 'dropped when the branches change');
  // a reply that is marked stale starts over instead of being joined
  const stale = panel({ data: { ...STATE, prs: [], owners: {}, graph: first(900), graphKey: 'k1' }, route: path => (/\/log\?skip=/.test(path) ? { commits: [], more: false, stale: true } : undefined) });
  await stale.gp.load(); await stale.p.click('morelog'); assert.equal(stale.gp.graphRows().length, 100); assert.match(stale.p.els['git-body'].innerHTML, /Show next 100/);
  // the deepest page the server reads
  const deep = panel({ data: { ...STATE, prs: [], owners: {}, graph: first(900), graphKey: 'k' } });
  await deep.gp.load(); assert.equal(deep.gp.hasMore(), true);
  deep.gp.extra = Array.from({ length: 19900 }, (_, i) => commit(5000 + i, [], 'x')); deep.gp.extraSig = deep.gp.sig(); deep.gp.moreFlag = true;
  assert.equal(deep.gp.graphRows().length, 20000); assert.equal(deep.gp.hasMore(), false, 'no button at the limit');
});

test('A to B to A: nothing started for A is shown after a trip through B; the counters only count up', async () => {
  let name = 'a'; const late = [];
  const p = page();
  const gp = new GitPanel({ root: p.root, project: () => ({ name }), agents: () => agents, now: () => NOW, post: async () => ({}),
    get: async path => { if (/\/search/.test(path)) return new Promise(r => late.push(r)); return { ...STATE, project: path.split('/')[3], prs: [] }; },
    timers: { setInterval: () => 1, clearInterval() { }, setTimeout: (f) => { f(); return 1; }, clearTimeout() { } } });
  await gp.load(); p.type('gain'); await new Promise(r => setImmediate(r));
  const seqA = gp.searchSeq, epochA = gp.epoch;
  assert.equal(late.length, 1);
  name = 'b'; await gp.load();                  // the project changes: the view is reset at once
  assert.ok(gp.epoch > epochA && gp.searchSeq > seqA, 'counters moved up, not back to zero'); assert.equal(gp.query, ''); assert.equal(gp.results, null);
  name = 'a'; await gp.load();                  // and back
  assert.equal(gp.query, ''); assert.equal(gp.results, null, 'the search of the first visit is gone');
  late[0]({ q: 'gain', commits: [{ sha: SHA(8), author: 'x', at: NOW, subject: 'stale hit' }], more: false }); await new Promise(r => setImmediate(r));
  assert.equal(gp.results, null); assert.doesNotMatch(p.els['git-body'].innerHTML, /stale hit/);
  // a project change seen by a click (no poll yet) resets the view too
  gp.query = 'zz'; gp.results = { commits: [] }; name = 'c'; await p.click('sec', {}, { sec: 'wt' });
  assert.equal(gp.query, ''); assert.equal(gp.loadedFor, 'c');
});

// ---------- the page reloads when the hub says the git state changed ----------
test('a "git state changed" note reloads the open panel at once, one read at a time; other projects, a closed panel and the app\'s own wiring', async () => {
  let release; const gate = () => new Promise(r => { release = r; });
  let slow = false;
  const { gp, p, calls } = panel({ route: path => (slow && path === '/api/git/proj' ? gate().then(() => undefined) : undefined) });
  await gp.changed('proj'); assert.equal(calls.get.length, 0, 'a closed panel does nothing');
  gp.opened(true); await new Promise(r => setTimeout(r, 5));
  const reads = () => calls.get.filter(c => c === '/api/git/proj').length;
  const base = reads();
  await gp.changed('proj'); assert.equal(reads(), base + 1, 'read again at once');
  await gp.changed('other'); await gp.changed(''); await gp.changed(undefined); assert.equal(reads(), base + 1, 'another project\'s note does nothing');
  // notes that arrive while a read is on its way ask for one more read, not one each
  slow = true;
  const first = gp.changed('proj'); await new Promise(r => setTimeout(r, 2));
  gp.changed('proj'); gp.changed('proj'); gp.changed('proj');
  assert.equal(reads(), base + 2, 'one read is on its way');
  slow = false; release(); await first;
  assert.equal(reads(), base + 3, 'and exactly one more after it');
  gp.opened(false); await gp.changed('proj'); assert.equal(reads(), base + 3, 'closed again: nothing');
  const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  assert.match(app, /ev\.type === 'git_changed'\) \{ gitPanel\?\.changed\(ev\.project\); return; \}/);
  const server = readFileSync(new URL('../server.mjs', import.meta.url), 'utf8');
  assert.match(server, /ev\.type !== 'git_changed'/, 'a nudge is not kept for resuming pages');
  assert.match(server, /'GET \/api\/git': \(\{ project \}\) => hub\.gitView\(project, true\)/, 'the page\'s read is what says someone is looking');
});

// ---------- other branches ----------
const OTHERS = [{ name: 'chore/lint-pass', sha: SHA(7), author: 'Ana Test', at: NOW - 3600e3 }, { name: 'feat/offline-sync', sha: SHA(6), author: 'matt-gh', at: NOW - 3 * 86400e3 }, { name: 'feat/<b>x</b>', sha: SHA(5), author: '<i>Eve</i>', at: NOW - 60e3 }];

test('other branches: a folded section with a count, rows of name, last pusher and time, escaped; nothing to list says so', async () => {
  const { gp, p } = panel({ data: { ...STATE, others: OTHERS } });
  await gp.load();
  const html = p.els['git-body'].innerHTML;
  assert.match(html, /gp-sec closed" data-sec="others"[^>]*><button class="gp-sec-head"[^>]*><span class="lbl">Other branches<\/span><span class="sum">3<\/span>/, 'folded by default, count on the fold');
  assert.deepEqual([...html.matchAll(/data-act="obranch" data-name="([^"]*)"/g)].map(m => m[1]), ['chore/lint-pass', 'feat/offline-sync', 'feat/&lt;b&gt;x&lt;/b&gt;'], 'in the order the server sent them (newest first)');
  assert.match(html, /<span class="gp-author"><i><\/i>Ana Test<\/span><span class="gp-time">60 min ago<\/span>/); assert.match(html, /gp-author you"><i><\/i>You<\/span><span class="gp-time">3 d ago/, 'Matt reads as You');
  assert.doesNotMatch(html, /<b>x<\/b>|<i>Eve/);
  assert.match(othersHTML({ others: [] }), /already shown above/); assert.equal(othersSummary({}), '0');
  assert.equal(othersSummary({ others: OTHERS, othersMore: 30 }), '33', 'the count on the fold includes the ones the cap left out');
  assert.match(othersHTML({ others: OTHERS, othersMore: 30 }), /<p class="gp-hits-note">30 more branches not listed \(the newest 3 are shown\)\.<\/p>$/);
  assert.match(othersHTML({ others: OTHERS, othersMore: 1 }), /1 more branch not listed/); assert.doesNotMatch(othersHTML({ others: OTHERS, othersMore: 0 }), /not listed/);
  await p.click('sec', {}, { sec: 'others' }); assert.doesNotMatch(p.els['git-body'].innerHTML, /gp-sec closed" data-sec="others"/, 'unfolds on a tap');
  const css = readFileSync(new URL('../public/git.css', import.meta.url), 'utf8');
  assert.match(css, /\.gp-ob-top\{[^}]*grid-template-columns:auto minmax\(0,1fr\) minmax\(0,110px\) 64px/); assert.match(css, /@media \(pointer:coarse\)\{\.gp-ob-top\{min-height:44px\}\}/); assert.doesNotMatch(css, /overflow-x:\s*(auto|scroll)/);
});

test('a tap on a row opens that branch\'s commits (100 at a time), a commit in it opens its files, a second tap closes; a new push to it reloads it', async () => {
  const commits = n => Array.from({ length: n }, (_, i) => ({ sha: SHA(300 - i), author: 'Ana Test', at: NOW - i * 60e3, subject: `work ${i}` }));
  let tip = SHA(7);
  const { gp, p, calls } = panel({ data: { ...STATE, get others() { return [{ ...OTHERS[0], sha: tip }, OTHERS[1]]; } },
    route: path => { const m = /\/branch\?name=([^&]+)&skip=(\d+)/.exec(path); return m ? { name: decodeURIComponent(m[1]), skip: Number(m[2]), tip, commits: Number(m[2]) ? commits(30).map(c => ({ ...c, sha: c.sha.replace(/^0{4}/, '1111') })) : commits(100), more: !Number(m[2]) } : undefined; } });
  await gp.load();
  await p.click('obranch', { name: 'chore/lint-pass' });
  assert.deepEqual(calls.get.filter(c => /branch\?/.test(c)), ['/api/git/proj/branch?name=chore%2Flint-pass&skip=0']);
  let html = p.els['git-body'].innerHTML;
  assert.match(html, /gp-ob open/); assert.equal((html.match(/data-act="ohit"/g) || []).length, 100); assert.match(html, /data-act="obmore"[^>]*>Show next 100</);
  await p.click('obmore');
  assert.ok(calls.get.at(-1).endsWith('skip=100')); html = p.els['git-body'].innerHTML;
  assert.equal((html.match(/data-act="ohit"/g) || []).length, 130); assert.doesNotMatch(html, /Show next 100/, 'a short page ends the list');
  await p.click('ohit', { sha: SHA(300) });
  assert.match(p.els['git-body'].innerHTML, /gp-hit sel/); assert.match(p.els['git-body'].innerHTML, /gp-cdetail/); assert.ok(calls.get.some(c => c.endsWith(`/commit/${SHA(300)}`)));
  await p.click('ohit', { sha: SHA(300) }); assert.doesNotMatch(p.els['git-body'].innerHTML, /gp-cdetail/);
  tip = SHA(17); const reads = calls.get.filter(c => /branch\?/.test(c)).length;
  await gp.load(); await new Promise(r => setTimeout(r, 5));
  assert.equal(calls.get.filter(c => /branch\?/.test(c)).length, reads + 1, 'the branch moved: its first page is read again');
  await p.click('obranch', { name: 'chore/lint-pass' });
  assert.doesNotMatch(p.els['git-body'].innerHTML, /gp-ob open/);
  // a branch that is gone from the list closes by itself
  await p.click('obranch', { name: 'feat/offline-sync' }); assert.match(p.els['git-body'].innerHTML, /gp-ob open/);
  gp.data = { ...gp.data, others: [] }; gp.sync(); gp.obranch = 'feat/offline-sync';
  await gp.load();
});

test('the feed line for someone else\'s push: who, how many commits, which branch; singular for one; escaped', () => {
  const l = ev => activityLine(ev, { you: 'matt-gh', now: NOW });
  const a = l({ kind: 'other_push', ref: 'feat/offline-sync', actor: 'Ana Test', count: 3, at: '2026-12-01T11:30:00' });
  assert.deepEqual([a.who, a.wake, a.icon], ['Ana Test', false, 'push']); assert.equal(a.html, 'pushed 3 commits to <span class="gp-mono">feat/offline-sync</span>');
  assert.match(l({ kind: 'other_push', ref: 'x', actor: 'Ana', count: 1 }).html, /^pushed 1 commit to /); assert.match(l({ kind: 'other_push', ref: 'x', actor: 'Ana' }).html, /^pushed 1 commit to /);
  assert.match(l({ kind: 'other_push', ref: '<img src=x>', actor: 'A', count: 2 }).html, /&lt;img src=x&gt;/);
  assert.equal(l({ kind: 'other_push', ref: 'x', actor: 'Ana', count: 2, wouldWake: null }).wake, false, 'no bolt: the server never marks it');
});

test('the server routes a page of an other branch', () => {
  const server = readFileSync(new URL('../server.mjs', import.meta.url), 'utf8');
  assert.match(server, /'GET \/api\/git\/branch': \(\{ project, name, skip \}\) => hub\.gitBranch\(project, name, skip\)/);
});

test('the server routes the page and the search, and the page wires the box and the button', () => {
  const server = readFileSync(new URL('../server.mjs', import.meta.url), 'utf8');
  assert.match(server, /'GET \/api\/git\/log': \(\{ project, skip, key \}\) => hub\.gitLog\(project, skip, key\)/);
  assert.match(server, /'GET \/api\/git\/search': \(\{ project, q \}\) => hub\.gitSearch\(project, q\)/);
  assert.match(server, /\(\?!refresh\$\|commit\$\|log\$\|search\$\|branch\$\)/);
  const css = readFileSync(new URL('../public/git.css', import.meta.url), 'utf8');
  assert.match(css, /\.gp-search input\{/); assert.match(css, /@media \(pointer:coarse\)\{\.gp-hit\{min-height:44px\}\}/); assert.match(css, /@media \(pointer:coarse\)\{\.gp-legend button\{min-height:44px/);
  assert.doesNotMatch(css, /overflow-x:\s*(auto|scroll)/);
  assert.match(searchHTML('a"b'), /value="a&quot;b"/); assert.match(searchHTML('a"b'), /data-act="clear"/); assert.doesNotMatch(searchHTML(''), /data-act="clear"/);
  assert.match(moreHTML(true), /disabled/);
});
