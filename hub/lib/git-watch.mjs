// The git watch (git panel plan, Phase C1): one GitWatch per project, polling git and GitHub (gh) every 90 seconds and on Refresh.
//
// It reads, it never changes anything in the repo except `git fetch --prune` (the hub's own call, no auto-gc). Every command goes
// through the repo's one async queue (lib/git-queue.mjs), 15 s each, so a slow network never freezes the hub and the decisions
// desk's pushes take turns with the polls. Plain functions plus an injected runner, so tests fake git and gh (nothing real runs).
//
//  - state: worktrees, the main folder against origin/main, open PRs with their checks, recent runs, the commit graph. Built in memory,
//    rebuilt by every poll, served by GET /api/git/<project> (never logged).
//  - events: pushes, force pushes, branch made or deleted, PR merged or closed, CI failed. Each is one `git_event` in events.jsonl
//    (fixed fields only), so the feed is rebuilt after a restart. Who did it: a push or merge an agent ran through the hub is recorded
//    from its tool RESULT (see hubMade below) and matched here; anything else came from outside the hub.
//  - wakes: the events that would wake the orchestrator are worked out and written down as `git_would_wake` with the exact message
//    text, and sent nowhere (phase C2 turns the sending on). One message per poll at most; each event key is sent once, ever
//    (git-seen.json, through safe-json). A missing or damaged git-seen.json means: everything seen now counts as seen, wake nothing.
//    While the project is paused, wakes are held and sent after Resume.
//  - the message has fixed fields only: never a commit message, PR title or body (anyone who can open a PR could write them), and a
//    branch or check name only when it is plain characters.
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { jsonFile } from './safe-json.mjs';
import { prReadiness } from './handoff-facts.mjs';

// Decision 84 said every 90 s; Matt asked for faster (2026-12-03), so this tunes it: the project whose Git panel is open is polled every 30 s
// (the panel's own reads keep that going for FOCUS_WINDOW_MS), every project's folders are checked locally every 5 s (no network),
// and the others stay at 90 s.
export const POLL_MS = 90 * 1000, FOCUS_MS = 30 * 1000, FOCUS_WINDOW_MS = 150 * 1000, LOCAL_MS = 5 * 1000, LOCAL_GAP_MS = 15 * 1000, REFRESH_GAP_MS = 15 * 1000, BACKOFF_MAX_MS = 10 * 60 * 1000;
const RATE_OR_AUTH = /rate limit|secondary rate|HTTP 40[13]|bad credentials|requires authentication|auth login|not logged in/i;   // gh errors that mean "slow down" or "sign in"
const NET_ERR =/^(git fetch|gh user|open PRs|closed PRs|runs|activity|ls-remote|GitHub and the remote)/;   // errors a local-only rebuild leaves as they were
const SETTLED = 'baseline:settled';   // kept among the seen keys once a first complete look is done, so git-seen.json is never empty
const HOLD_KINDS = new Set(['push', 'force_push', 'pr_merged', 'pr_closed']);   // the hub's own may still be on its way (its tool result)
const GH = ['gh', 'C:/Program Files/GitHub CLI/gh.exe'];
const OTHERS_MAX = 100;   // other branches listed
const GRAPH_PAGE = 100, SEARCH_MAX = 100, SEARCH_LEN = 80, SKIP_MAX = 20000;   // commits per page of the graph; most search hits shown; longest search; deepest page
const refsKey = refs => createHash('sha1').update(refs.join('\n')).digest('hex').slice(0, 12);   // names the set of branches the graph was read from
const LOG_FORMAT ='%H%x00%P%x00%an%x00%at%x00%s%x00%D';
const KEEP_PENDING = 50;
const WAKES = new Set(['ci_failed_main', 'ci_failed_pr', 'push_to_main_outside', 'force_push_worker_branch', 'pr_closed_outside']);
// A held wake read back from git-seen.json: only the fixed fields, each through its plain-name check; anything else is dropped.
const restoreWake = r => {
  if (!r || typeof r !== 'object' || typeof r.key !== 'string' || r.key.length > 200 || !WAKES.has(r.wouldWake)) return null;
  return { key: r.key, kind: ['push', 'force_push', 'ci_failed', 'pr_merged', 'pr_closed'].includes(r.kind) ? r.kind : null, ref: plainBranch(r.ref), pr: Number.isInteger(r.pr) ? r.pr : null,
    actor: r.actor == null ? null : plainLogin(r.actor) || 'unknown', sha: short(r.sha), run: Number.isInteger(r.run) ? r.run : null, url: runUrl(r.url), wouldWake: r.wouldWake };
};
const KEEP_KEYS = 4000, KEEP_HUBMADE = 200, HUBMADE_MS = 14 * 24 * 3600e3, FEED_SHOWN = 100;

// ---------- small pure helpers ----------
const first = e => String(e?.stderr || e?.message || e || '').split(/\r?\n/).find(Boolean)?.slice(0, 160) || 'error';
export const plainBranch = b => (/^[\w][\w./-]{0,99}$/.test(String(b || '')) ? String(b) : null);
export const plainName = s => (/^[\w][\w .:/()#+-]{0,59}$/.test(String(s || '')) ? String(s) : null);
export const plainLogin = s => (/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(String(s || '')) ? String(s) : null);
export const plainSha = s => (/^[0-9a-f]{7,40}$/i.test(String(s || '')) ? String(s).toLowerCase() : null);
const short = s => (plainSha(s) ? String(s).slice(0, 7) : null);
const runUrl = u => (/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/actions\/runs\/\d+$/.test(String(u || '')) ? String(u) : null);
const branchOf = ref => String(ref || '').replace(/^refs\/heads\//, '');
const samePath = (a, b) => String(a).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase() === String(b).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
export const isMainRef = ref => branchOf(ref) === 'main';

// `git worktree list --porcelain` -> [{ path, branch, detached }]
export function parseWorktrees(text) {
  const out = [];
  for (const block of String(text || '').split(/\r?\n\r?\n/).filter(b => b.trim())) {
    const path = /^worktree (.+)$/m.exec(block)?.[1]?.trim();
    if (!path) continue;
    const branch = /^branch refs\/heads\/(.+)$/m.exec(block)?.[1]?.trim() || null;
    out.push({ path, branch, detached: /^detached$/m.test(block) });
  }
  return out;
}

// The origin branches that are not drawn as lanes: refRows are for-each-ref lines split on tabs (refname, sha, committer, unix time);
// shown is the set of branch names already on the page (main, docs/decisions, open-PR branches, worker lanes). Newest first, at most 100.
// info (optional) gets .more: how many were left out by the cap.
export function otherBranches(refRows, shown, info = {}) {
  const all = refRows.filter(r => String(r[0]).startsWith('refs/remotes/origin/')).map(([ref, sha, who, at]) => ({ name: ref.slice('refs/remotes/origin/'.length), sha: String(sha || '').toLowerCase(), who, at }))
    .filter(o => o.name !== 'HEAD' && plainBranch(o.name) && plainSha(o.sha) && !shown.has(o.name))
    .map(o => ({ name: o.name, sha: o.sha, author: plainName(o.who) || 'someone', at: (Number(o.at) || 0) * 1000 }))
    .sort((a, b) => b.at - a.at);
  info.more = Math.max(0, all.length - OTHERS_MAX);
  return all.slice(0, OTHERS_MAX);
}
// Every origin branch's tip (name -> sha), shown or not: what the other-branch watch compares the next poll with, so a branch that moves
// into the list (its PR closed, a worktree removed, the cap) is not taken for a fresh push.
export function originTips(refRows) {
  return new Map(refRows.filter(r => String(r[0]).startsWith('refs/remotes/origin/') && plainSha(r[1])).map(r => [r[0].slice('refs/remotes/origin/'.length), String(r[1]).toLowerCase()]).filter(([n]) => n !== 'HEAD'));
}

// `git log --format=%H%x00%P%x00%an%x00%at%x00%s%x00%D` -> commits for the graph (the page draws the lanes).
export function parseLog(text) {
  const out = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [sha, parents, author, at, subject, refs] = line.split('\0');
    if (!plainSha(sha)) continue;
    out.push({ sha, parents: (parents || '').split(' ').filter(Boolean), author: author || '', at: Number(at) * 1000 || 0, subject: subject || '',
      refs: (refs || '').split(',').map(s => s.trim().replace(/^HEAD -> /, '')).filter(Boolean) });
  }
  return out;
}

// The checks on one PR or run, boiled down: failing > pending > passing > none.
export function rollup(checks) {
  const list = Array.isArray(checks) ? checks : [];
  if (!list.length) return 'none';
  const bad = c => ['FAILURE', 'TIMED_OUT', 'CANCELLED', 'STARTUP_FAILURE', 'ACTION_REQUIRED', 'ERROR'].includes(String(c.conclusion || c.state || '').toUpperCase());
  const wait = c => !c.conclusion && !['SUCCESS', 'NEUTRAL', 'SKIPPED'].includes(String(c.state || '').toUpperCase()) && String(c.status || c.state || '').toUpperCase() !== 'COMPLETED';
  if (list.some(bad)) return 'failing';
  if (list.some(wait)) return 'pending';
  return 'passing';
}

// What a command an agent ran did to GitHub: `git push` (the branches it names, or the current one) and `gh pr merge|close N`.
// Never run as a shell: only read for words. Returns [{ kind: 'push', remote, branches: [..]|null } | { kind: 'merge'|'close', pr }].
export function parseGitCommand(command) {
  const out = [];
  for (const seg of String(command || '').split(/&&|\|\||;|\n/).map(s => s.trim()).filter(Boolean)) {
    const words = seg.match(/"[^"]*"|'[^']*'|\S+/g)?.map(w => w.replace(/^["']|["']$/g, '')) || [];
    const gi = words.indexOf('git');
    if (gi === 0 || (gi > 0 && /^(env|sudo|command)$/.test(words[0]))) {
      const rest = words.slice(gi + 1);
      // git [-C dir] [-c k=v] push [flags] [remote] [refspec...]
      let i = 0;
      while (i < rest.length && rest[i].startsWith('-')) i += (rest[i] === '-C' || rest[i] === '-c') ? 2 : 1;
      if (rest[i] === 'push') {
        const args = rest.slice(i + 1).filter(w => !w.startsWith('-'));
        const remote = args[0] || null;
        const branches = args.slice(1).map(r => branchOf(r.replace(/^\+/, '').split(':').pop())).filter(b => b && b !== 'HEAD');   // a bare HEAD is the current branch: read from git then
        out.push({ kind: 'push', remote, branches: branches.length ? branches : null, force: /(^|\s)(-f|--force|--force-with-lease(=\S+)?)(\s|$)/.test(seg) || args.some(a => a.startsWith('+')) });
      }
      continue;
    }
    const ghi = words.findIndex(w => /(^|[\\/])gh(\.exe)?$/.test(w));
    if (ghi >= 0 && words[ghi + 1] === 'pr' && ['merge', 'close'].includes(words[ghi + 2])) {
      const pr = words.slice(ghi + 3).find(w => /^#?\d+$/.test(w));
      if (pr) out.push({ kind: words[ghi + 2], pr: Number(pr.replace('#', '')) });
    }
  }
  return out;
}

// ---------- who did it: what the hub saw its agents do ----------
// Recorded from a tool RESULT that was not an error (a denied or failed push is never recorded): { kind, agent, ref, sha, pr, mergeCommit, ts }.
export class HubMade {
  constructor(file, { now = () => Date.now() } = {}) {
    this.now = now;
    this.json = file ? jsonFile(file, { kind: 'array', label: 'Pushes and merges the hub saw' }) : null;
    const saved = this.json?.load();
    this.list = Array.isArray(saved) ? saved.filter(r => r && typeof r === 'object') : [];
  }
  add(rec) {
    this.list.push({ ...rec, ts: rec.ts ?? this.now() });
    const cutoff = this.now() - HUBMADE_MS;
    this.list = this.list.filter(r => r.ts >= cutoff).slice(-KEEP_HUBMADE);
    try { this.json?.update(() => this.list, { space: 0 }); } catch { }   // damaged: kept in memory, shown on the page
  }
  // A push of exactly this commit to this branch.
  push(ref, sha) {
    const b = branchOf(ref), s = plainSha(sha);
    return this.list.find(r => r.kind === 'push' && s && r.sha && (r.sha === s || r.sha.startsWith(s) || s.startsWith(r.sha)) && (!r.ref || branchOf(r.ref) === b)) || null;
  }
  // A merge or close of this PR: the number and, when the hub could read it, the merge commit.
  pr(kind, number, mergeCommit = null) {
    const m = plainSha(mergeCommit);
    return this.list.find(r => r.kind === kind && r.pr === number && (!r.mergeCommit || !m || r.mergeCommit === m || r.mergeCommit.startsWith(m) || m.startsWith(r.mergeCommit))) || null;
  }
  // branch -> the agent that pushed it last (what the hub saw), for lane and author colours.
  owners() { const o = {}; for (const r of this.list) if (r.kind === 'push' && r.ref && r.agent) o[branchOf(r.ref)] = r.agent; return o; }
  branches() { return new Set(this.list.filter(r => r.kind === 'push' && r.ref && !isMainRef(r.ref) && branchOf(r.ref) !== 'docs/decisions').map(r => branchOf(r.ref))); }
}

// ---------- the events and what wakes ----------
// raw: { activity: [], runs: [], closed: [], prs: [] } as gh gave them; returns events with fixed fields only:
// { key, kind, ref, pr, actor, hubMade, sha, run, wouldWake, at }.
export function classify(raw, { hubMade, workerBranches = new Set(), login = null } = {}) {
  const out = [];
  const actor = x => { const l = plainLogin(x?.login || x); return l ? (login && l.toLowerCase() === login.toLowerCase() ? 'you' : l) : 'unknown'; };
  for (const a of raw.activity || []) {
    const ref = plainBranch(branchOf(a.ref)); if (!ref) continue;
    const type = String(a.activity_type || '');
    const kind = { push: 'push', force_push: 'force_push', branch_creation: 'branch_created', branch_deletion: 'branch_deleted' }[type];
    if (!kind) continue;   // PR merges come from the closed-PR list, which names the PR
    const sha = plainSha(a.after), mine = kind === 'push' || kind === 'force_push' ? !!hubMade?.push(ref, sha) : false;
    const ev = { key: `a:${a.id}`, kind, ref, pr: null, actor: actor(a.actor), hubMade: mine, sha: short(sha), run: null, at: a.timestamp || null, wouldWake: null };
    if (kind === 'push' || kind === 'force_push') ev.recheck = () => !!hubMade?.push(ref, sha);
    if (kind === 'push' && isMainRef(ref) && !mine) ev.wouldWake = 'push_to_main_outside';
    if (kind === 'force_push' && workerBranches.has(ref) && !mine) ev.wouldWake = 'force_push_worker_branch';
    out.push(ev);
  }
  for (const r of raw.runs || []) {
    if (String(r.status).toLowerCase() !== 'completed' || String(r.conclusion).toLowerCase() !== 'failure') continue;
    out.push({ key: `r:${r.databaseId}`, kind: 'ci_failed', ref: 'main', pr: null, actor: null, hubMade: false, sha: short(r.headSha), run: Number(r.databaseId) || null, url: runUrl(r.url), check: plainName(r.name), at: null, wouldWake: 'ci_failed_main' });
  }
  for (const p of raw.prs || []) {
    if (p.ci !== 'failing' || !workerBranches.has(p.branch)) continue;
    const bad = (p.checks || []).find(c => ['FAILURE', 'TIMED_OUT', 'ERROR'].includes(String(c.conclusion || c.state).toUpperCase()));
    out.push({ key: `c:${p.number}:${p.headSha}`, kind: 'ci_failed', ref: plainBranch(p.branch), pr: p.number, actor: null, hubMade: false, sha: short(p.headSha), run: null, url: runUrl(bad?.detailsUrl), check: plainName(bad?.name), at: null, wouldWake: 'ci_failed_pr' });
  }
  for (const c of raw.closed || []) {
    const merged = !!c.mergedAt, number = Number(c.number); if (!number) continue;
    const kind = merged ? 'pr_merged' : 'pr_closed';
    const mc = plainSha(c.mergeCommit?.oid);
    const mine = !!hubMade?.pr(merged ? 'merge' : 'close', number, merged ? mc : null);
    // Matt's own merge (his GitHub login) outside the hub goes to the feed only (his call, 2026-12-03); a colleague's merge or close wakes. Agents
    // share his login, so the hub's own merges are told apart by the recorded PR number and merge commit (mine), not by the login.
    // A close names no one (gh gives no closer), so a close always counts as someone else's.
    const who = actor(merged ? c.mergedBy : null);
    out.push({ key: `p:${number}:${merged ? 'merged' : 'closed'}`, kind, ref: plainBranch(c.headRefName), pr: number, actor: who, hubMade: mine, sha: short(mc), run: null, at: c.mergedAt || c.closedAt || null, wouldWake: mine || who === 'you' ? null : 'pr_closed_outside',
      recheck: () => !!hubMade?.pr(merged ? 'merge' : 'close', number, merged ? mc : null) });
  }
  return out;
}

// The one message for a poll's wake events. Fixed fields only (see the header).
export function wakeMessage(events) {
  const lines = [];
  for (const e of events) {
    if (e.wouldWake === 'ci_failed_main' || e.wouldWake === 'ci_failed_pr') {
      const parts = [e.pr ? `PR #${e.pr}` : 'main', e.ref && e.pr ? `branch ${e.ref}` : null, e.run ? `run ${e.run}${e.url ? ` (${e.url})` : ''}` : null].filter(Boolean);
      lines.push(`- CI failed: ${parts.join(', ')}`);
    } else if (e.wouldWake === 'push_to_main_outside') lines.push(`- Push to main from outside the hub: by ${e.actor}, ${e.sha ? `now at ${e.sha}` : 'sha not read'}`);
    else if (e.wouldWake === 'force_push_worker_branch') lines.push(`- Force push to a worker's branch ${e.ref}: by ${e.actor}${e.sha ? `, now at ${e.sha}` : ''}`);
    else if (e.wouldWake === 'pr_closed_outside') lines.push(`- PR #${e.pr} ${e.kind === 'pr_merged' ? 'merged' : 'closed'} outside the hub: by ${e.actor}${e.sha ? `, ${e.sha}` : ''}`);
  }
  return lines.length ? `[From the hub · GitHub]\n${lines.join('\n')}` : '';
}

// ---------- the watch ----------
export class GitWatch {
  // run(cmd, args, cwd) -> Promise<stdout> (rejects on failure): the repo's queued runner. log: the project's EventLog.
  // isPaused(): true holds wakes. send(text, events): leave out in C1 (wakes are only written down). workerBranches(): extra branch names.
  constructor({ dir, name, run, log, isPaused = () => false, send = null, seenFile = null, hubMadeFile = null, now = () => Date.now(), intervalMs = POLL_MS, focusMs = FOCUS_MS, localMs = LOCAL_MS, onChange = null, note = null, random = Math.random, timers = { setTimeout, clearTimeout } }) {
    Object.assign(this, { dir, name, run, log, isPaused, send, now, intervalMs, focusMs, localMs, onChange, note, random, timers });
    this.errorLine = '';
    this.lookedAt = -Infinity; this.lastLocalAt = -Infinity; this.localTimer = null; this.localPolling = null; this.lastSig = null; this.notified = null;
    this.hubMade = new HubMade(hubMadeFile, { now });
    this.seenJson = seenFile ? jsonFile(seenFile, { kind: 'object', label: 'GitHub events already seen' }) : null;
    const saved = this.seenJson?.load();
    // Missing or damaged: this poll's events all count as seen, and nothing wakes (a restart can never repeat what it cannot remember).
    this.baseline = !saved || typeof saved !== 'object' || !Array.isArray(saved.seen);
    this.seen = new Set(this.baseline ? [] : saved.seen);
    this.sent = new Set(!this.baseline && Array.isArray(saved.sent) ? saved.sent : []);
    // Would-wake events held back (paused, or a send that failed), tried again each poll. Their keys are already in `seen`, so the held
    // events themselves are saved in git-seen.json (fixed fields, read back through the same plain-name checks) and survive a restart.
    this.pending = new Map();
    if (!this.baseline && Array.isArray(saved.pending)) for (const r of saved.pending) { const e = restoreWake(r); if (e && !this.sent.has(e.key)) this.pending.set(e.key, e); }
    // Matt's GitHub login, the last good one: a merge cannot be told from his own until it is known.
    this.lastLogin = !this.baseline ? plainLogin(saved.login) || null : null;
    this.state = { project: name, checkedAt: null, reachedAt: null, errors: [], gh: { available: null, signedIn: null, login: null }, main: null, worktrees: [], prs: [], runs: [], graph: [] };
    this.polling = null; this.lastPollAt = 0; this.refs = null; this.timer = null; this.ghCmd = null;
    this.running = false; this.failures = 0;   // polls in a row that reached neither git nor GitHub
    this.held1 = new Map();                    // key -> event: a push or merge not yet matched to the hub's own, held one poll (see take)
  }

  // GitHub: polled every 90 s, or every 30 s while this project's Git panel is open (the panel's reads call looked()); while neither git
  // nor GitHub can be reached it backs off (180 s, 360 s, ... at most 10 minutes) and is back to the normal rate after the first good
  // poll, and at once when the panel opens. Each poll schedules the next, so a slow one never overlaps itself.
  // Local changes: every 5 s a few cheap git reads (no network) are compared with the last ones; a difference rebuilds the state at once.
  start() { if (!this.running) { this.running = true; this.tick(); this.localLoop(); } }
  tick() {
    return this.poll().catch(() => { }).finally(() => {
      if (!this.running) return;
      this.timer = this.timers.setTimeout(() => this.tick(), this.nextDelay());
      this.timer.unref?.();
    });
  }
  // One line in the hub's log when something changes in how the watch is doing (backoff begins or ends, the set of failed git and gh calls
  // changes), so a panel that felt stuck can be explained afterwards. Nothing is written while it stays the same.
  say(text) { try { this.note?.(`git watch (${this.name}): ${text}`); } catch { } }
  focused() { return this.now() - this.lookedAt < FOCUS_WINDOW_MS; }
  nextDelay() { return this.failures ? Math.min(this.intervalMs * 2 ** this.failures, BACKOFF_MAX_MS) : this.focused() ? this.focusMs : this.intervalMs; }
  stop() { this.running = false; for (const k of ['timer', 'localTimer']) if (this[k]) { this.timers.clearTimeout(this[k]); this[k] = null; } }
  // The Git panel read the state: someone is looking. When it was not looked at before (the panel just opened), the fast rate starts
  // now: a failed-poll backoff is forgotten and the next poll comes at the fast gap after the last one (at once if it is older).
  looked() {
    const was = this.focused(); this.lookedAt = this.now();
    if (was || !this.running || this.polling) return;
    if (this.failures) this.say('the panel was opened: the backoff is cleared and GitHub is tried again now');
    this.failures = 0;
    if (this.timer) this.timers.clearTimeout(this.timer);
    this.timer = this.timers.setTimeout(() => this.tick(), Math.max(0, this.lastPollAt + this.focusMs - this.now()));
    this.timer.unref?.();
  }
  // The first look comes at a random moment within the first 5 s, so nine projects' checks do not all fall on the same second.
  localLoop(first = true) {
    if (!this.running) return;
    this.localTimer = this.timers.setTimeout(async () => { try { await this.localCheck(); } catch { } this.localLoop(false); }, first ? Math.floor(this.random() * this.localMs) : this.localMs);
    this.localTimer.unref?.();
  }
  // What the local state looks like: core (every worktree's HEAD and branch from the worktree list, and every ref's tip: two git reads, as
  // one short string) and status (each worktree's changed files: path -> { hash, count }, one read each). Status is read only while someone
  // has this project's Git panel open, so nine projects do not run a status in every worktree every 5 s; it never takes git's optional
  // locks, so it cannot get in the way of an agent's git. No network. A read that fails changes nothing.
  async localSig() {
    const trees = String(await this.run('git', ['worktree', 'list', '--porcelain'], this.dir));
    const refs = String(await this.run('git', ['for-each-ref', '--format=%(refname) %(objectname)'], this.dir));
    const hash = parts => createHash('sha1').update(parts.join('\u0000')).digest('hex');
    let status = null;
    if (this.focused()) {
      status = new Map();
      for (const w of parseWorktrees(trees).slice(0, 20)) { const out = String(await this.run('git', ['--no-optional-locks', 'status', '--porcelain'], w.path)); status.set(w.path, { hash: hash([out]), count: out.split(/\r?\n/).filter(Boolean).length }); }
    }
    return { core: hash([trees, refs]), status };
  }
  // The first reading is only remembered. A changed core (a commit, a checkout, a ref moved by a fetch) rebuilds the state from local git, at
  // most once every 15 s (the change waits for the gap, it is not lost). A change only in a worktree's changed files updates just that
  // worktree's count (no rebuild, no more git calls) and tells the page.
  async localCheck() {
    if (this.polling || this.localPolling) return false;
    const sig = await this.localSig(), was = this.lastSig;
    if (!was) { this.lastSig = { core: sig.core, status: sig.status }; return false; }
    if (sig.core !== was.core) {
      if (this.now() - this.lastLocalAt < LOCAL_GAP_MS) return false;   // too soon after the last rebuild: looked at again at the next check
      this.lastSig = { core: sig.core, status: sig.status ?? was.status };
      this.lastLocalAt = this.now();
      this.localPolling = this.doPoll(true).catch(() => { }).finally(() => { this.localPolling = null; });
      await this.localPolling;
      return true;
    }
    if (!sig.status) return false;
    const changed = [...sig.status].filter(([path, s]) => was.status?.has(path) && was.status.get(path).hash !== s.hash);
    this.lastSig = { core: sig.core, status: sig.status };
    if (!changed.length) return false;
    for (const [path, s] of changed) {
      const w = (this.state.worktrees || []).find(x => samePath(x.path, path));
      if (w) w.dirty = s.count;
      if (w?.main && this.state.main) this.state.main.dirty = s.count;
    }
    this.state.localAt = this.now();
    this.announce();
    return true;
  }
  // The page is told once when what it shows changed (a rebuild of the state, local or full): it reloads at once instead of waiting.
  announce() {
    const st = this.state, g = st.graph || [];
    const line = (st.errors || []).join('; ');
    if (line !== this.errorLine) { this.errorLine = line; this.say(line ? `failed: ${line}` : 'all calls work again'); }
    const sig = createHash('sha1').update(JSON.stringify([st.main, st.worktrees, st.prs, st.runs, st.others, st.othersMore, st.errors, g.length, g[0]?.sha, g.at(-1)?.sha, this.log.ofType('git_event').length])).digest('hex');
    if (sig === this.notified) return;
    this.notified = sig;
    try { this.onChange?.(); } catch { }
  }

  // Refresh: at most once per 15 s; a poll already running is the answer.
  refresh() {
    if (this.polling) return this.polling;
    if (this.now() - this.lastPollAt < REFRESH_GAP_MS) return Promise.resolve(this.view());
    return this.poll();
  }

  async gh(args) {
    const cands = this.ghCmd ? [this.ghCmd] : GH;
    let lastErr;
    for (const c of cands) {
      try { const out = await this.run(c, args, this.dir); this.ghCmd = c; this.state.gh.available = true; return out; }
      catch (e) { lastErr = e; if (e.code === 'ENOENT') { this.state.gh.available = false; continue; } throw e; }
    }
    throw lastErr;
  }

  poll() {
    if (this.polling) return this.polling;
    this.polling = Promise.resolve(this.localPolling).then(() => this.doPoll()).finally(() => { this.polling = null; });   // a local rebuild in progress finishes first
    return this.polling;
  }

  // local: only the local git steps (no fetch, no gh); the PRs, runs and events stay as the last full poll left them.
  async doPoll(local = false) {
    if (!local) this.lastPollAt = this.now();
    const errors = [], st = this.state;
    const good = new Set();   // the steps that worked, by label
    const tryStep = async (label, fn, dflt) => { try { const v = await fn(); good.add(label); return v; } catch (e) { errors.push(`${label}: ${first(e)}`); return dflt; } };
    // 1. fetch (the hub's own call; --no-auto-gc so a poll never starts a repack)
    const fetched = local ? !!st.fetched : await tryStep('git fetch', async () => { await this.run('git', ['fetch', '--prune', '--no-auto-gc', 'origin'], this.dir); return true; }, false);
    // 2. local state: worktrees, the main folder, branches
    const trees = parseWorktrees(await tryStep('worktrees', () => this.run('git', ['worktree', 'list', '--porcelain'], this.dir), ''));
    const worktrees = [];
    for (const w of trees.slice(0, 20)) {
      const dirty = await tryStep(`status ${w.branch || 'detached'}`, async () => (await this.run('git', ['--no-optional-locks', 'status', '--porcelain'], w.path)).split(/\r?\n/).filter(Boolean).length, null);
      const isMain = samePath(w.path, this.dir);
      // Commits that exist only in this worktree's branch: against its own branch on GitHub, else against origin/main.
      const unpushed = isMain || !w.branch ? null : await tryStep(`unpushed ${w.branch}`, async () => {
        let base = 'refs/remotes/origin/main';
        try { await this.run('git', ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${w.branch}`], this.dir); base = `refs/remotes/origin/${w.branch}`; } catch { }
        return Number((await this.run('git', ['rev-list', '--count', `${base}..refs/heads/${w.branch}`], this.dir)).trim()) || 0;
      }, null);
      worktrees.push({ path: w.path, branch: w.branch || (w.detached ? '(detached)' : '(none)'), dirty, unpushed, main: isMain, mine: /[\\/]\.claude[\\/]worktrees[\\/]/i.test(w.path) && !/[\\/]decisions$/i.test(w.path) });
    }
    const mainTree = worktrees.find(w => w.main) || null;
    const main = { branch: mainTree?.branch || '(unknown)', dirty: mainTree?.dirty ?? null, head: null, remote: null, ahead: null, behind: null, upToDate: null };
    await tryStep('main', async () => {
      main.head = (await this.run('git', ['rev-parse', 'HEAD'], this.dir)).trim();
      main.remote = (await this.run('git', ['rev-parse', 'refs/remotes/origin/main'], this.dir)).trim();
      const [a, b] = (await this.run('git', ['rev-list', '--left-right', '--count', 'HEAD...refs/remotes/origin/main'], this.dir)).trim().split(/\s+/).map(Number);
      Object.assign(main, { ahead: a, behind: b, upToDate: a === 0 && b === 0 });
    });
    // The repo's own git user: commit authors that carry this name are "You" in the panel (unset is fine, nothing to report).
    try { st.gitUser = (await this.run('git', ['config', 'user.name'], this.dir)).trim() || null; } catch { st.gitUser = st.gitUser || null; }
    // 3. GitHub: sign-in, open PRs with checks, closed PRs, runs, activity
    let reached = false, down = false, prsRaw = null, closed = [], runs = st.runs || [], activity = [];
    if (!local) {
      const login = await tryStep('gh user', async () => { const l = plainLogin((await this.gh(['api', 'user', '--jq', '.login'])).trim()); st.gh.signedIn = true; reached = true; return l; }, st.gh.login);
      st.gh.login = login || null;
      if (st.gh.login) this.lastLogin = st.gh.login;
      // Neither the fetch nor `gh` got through: nothing is reachable, so the other GitHub calls are skipped (each would only wait out its
      // timeout) and the next poll is later (see nextDelay).
      // GitHub answering "rate limit" or "sign in" counts like not being reached: back off, and skip the other calls.
      const refused = errors.find(e => /^gh user: /.test(e) && RATE_OR_AUTH.test(e));
      down = (!fetched && !reached) || !!refused;
      const wasDown = this.failures > 0;
      this.failures = down ? this.failures + 1 : 0;
      const why = refused ? `GitHub refused gh (${refused.slice(0, 120)})` : 'GitHub and the remote were not reached';
      if (down && !wasDown) this.say(`${why}; the next checks back off (${Math.round(this.nextDelay() / 1000)} s)`);
      else if (!down && wasDown) this.say('GitHub reached again; back to the normal rate');
      if (down) errors.push(`${refused ? 'GitHub refused the calls (rate limit or sign-in)' : 'GitHub and the remote were not reached'}, so the rest of this poll was skipped`);
      prsRaw = down ? null : await tryStep('open PRs', async () => JSON.parse(await this.gh(['pr', 'list', '--state', 'open', '--limit', '30', '--json', 'number,title,headRefName,headRefOid,isDraft,author,mergeable,statusCheckRollup']) || '[]'), null);
    }
    const prs = (prsRaw || st.prs.map(p => ({ ...p, headRefName: p.branch, headRefOid: p.headSha, statusCheckRollup: p.checks, author: { login: p.author } }))).map(p => ({
      number: p.number, title: String(p.title || ''), branch: p.headRefName, headSha: p.headRefOid || null, draft: !!p.isDraft, author: p.author?.login || null, mergeable: p.mergeable || null,
      checks: (p.statusCheckRollup || []).map(c => ({ name: c.name || c.context || '', status: c.status || '', conclusion: c.conclusion || '', state: c.state || '', detailsUrl: c.detailsUrl || c.targetUrl || '' })),
      ci: rollup(p.statusCheckRollup)
    }));
    if (!local) {
      closed = down ? [] : await tryStep('closed PRs', async () => JSON.parse(await this.gh(['pr', 'list', '--state', 'closed', '--limit', '10', '--json', 'number,headRefName,mergedAt,mergedBy,closedAt,mergeCommit']) || '[]'), []);
      runs = down ? [] : await tryStep('runs', async () => JSON.parse(await this.gh(['run', 'list', '--branch', 'main', '--limit', '5', '--json', 'databaseId,status,conclusion,headSha,name,url']) || '[]'), []);
      activity = down ? [] : await tryStep('activity', async () => { const a = JSON.parse(await this.gh(['api', 'repos/{owner}/{repo}/activity?per_page=30']) || '[]'); return Array.isArray(a) ? a : []; }, null);
      if (activity === null && !down) activity = await this.refsActivity(tryStep);   // fallback: compare the remote's branches with the last poll
      if (prsRaw || closed.length || runs.length) reached = true;
      // The limit can also be hit by a later call in the same poll: that is a backoff reason too.
      const late = !down && errors.find(e => /^(open PRs|closed PRs|runs|activity): /.test(e) && RATE_OR_AUTH.test(e));
      if (late) { if (!this.failures) this.say(`GitHub refused a call (${late.slice(0, 120)}); the next checks back off`); this.failures += 1; }
    }
    // 4. the graph
    let others = null, tips = null;
    const graph = await tryStep('graph', async () => {
      // The one for-each-ref also tells the other branches on origin (no more git calls, no network): name, tip, last committer, time.
      const refRows = (await this.run('git', ['for-each-ref', '--format=%(refname)%09%(objectname)%09%(committername)%09%(committerdate:unix)'], this.dir)).split(/\r?\n/).filter(Boolean).map(l => l.split('\t'));
      const known = new Set(refRows.map(r => r[0]));
      const info = {};
      others = otherBranches(refRows, new Set(['main', 'docs/decisions', ...prs.map(p => p.branch), ...worktrees.filter(w => w.mine && w.branch).map(w => w.branch), ...this.hubMade.branches()]), info);
      st.othersMore = info.more; tips = originTips(refRows);
      const want = ['refs/remotes/origin/main', 'refs/remotes/origin/docs/decisions', ...prs.map(p => `refs/remotes/origin/${p.branch}`), ...worktrees.filter(w => w.mine && w.branch && !w.branch.startsWith('(')).map(w => `refs/heads/${w.branch}`)].filter(r => known.has(r));
      this.graphRefs = [...new Set(want)];
      st.graphKey = refsKey(this.graphRefs);
      if (!want.length) return [];
      return parseLog(await this.run('git', ['log', '--date-order', '-n', String(GRAPH_PAGE), `--format=${LOG_FORMAT}`, ...this.graphRefs], this.dir));
    }, []);
    if (others) { st.others = others; await tryStep('other branches', () => this.watchOthers(others, tips, st, fetched)); }
    // 5. events
    const workerBranches = new Set([...worktrees.filter(w => w.mine && w.branch && !w.branch.startsWith('(')).map(w => w.branch), ...this.hubMade.branches()]);
    if (local) {   // only the local part is new: checkedAt and reachedAt (about GitHub) and the GitHub errors stay as the last full poll left them
      Object.assign(st, { localAt: this.now(), errors: [...(st.errors || []).filter(e => NET_ERR.test(e)), ...errors], main, worktrees, prs, graph });
      this.announce();
      return this.view();
    }
    const events = classify({ activity, runs, closed, prs }, { hubMade: this.hubMade, workerBranches, login: st.gh.login || this.lastLogin });
    Object.assign(st, { checkedAt: this.now(), errors, main, worktrees, prs, runs, graph, ...(reached || fetched ? { reachedAt: this.now() } : {}), fetched });
    // A first look counts as done only when the activity, the runs and the closed PRs were all really read: a poll made offline
    // cannot be the baseline, or a later poll would file all the old events as news.
    const complete = !down && good.has('closed PRs') && good.has('runs') && (good.has('activity') || good.has('ls-remote'));
    this.take(events, complete);
    this.announce();
    return this.view();
  }

  // Other branches (R016): when someone other than you or a hub agent pushes new commits to one, one feed line, never a wake. The first
  // poll after a start only seeds what each tip is. Fixed fields only (a plain name, a count, a short sha).
  // tips: every origin branch's tip, listed or not. The first poll seeds only from a fetch that worked (not from refs that may be stale).
  async watchOthers(others, tips, st, fetched = true) {
    const prev = this.otherTips;
    if (!prev && !fetched) return;
    this.otherTips = tips;
    if (!prev) return;
    const owners = this.hubMade.owners(), mine = a => [st.gh?.login, st.gitUser].some(n => n && String(n).toLowerCase() === String(a).toLowerCase());
    for (const o of others) {
      const before = prev.get(o.name);
      if (before === o.sha || owners[o.name]) continue;
      let authors;
      // The new commits: old tip to new, without main's own commits and without merge commits (someone merging main into their branch).
      try { authors = String(await this.run('git', ['log', '-n', '50', '--no-merges', '--format=%an', before ? `${before}..${o.sha}` : `refs/remotes/origin/main..${o.sha}`, '--not', 'refs/remotes/origin/main'], this.dir)).split(/\r?\n/).filter(Boolean); }
      catch { authors = [o.author]; }   // the old tip is gone (a force push): the tip's own author, one commit
      const theirs = authors.map(a => plainName(a) || 'someone').filter(a => !mine(a));
      const key = `o:${o.name}:${o.sha}`;
      if (!theirs.length || this.log.ofType('git_event').some(e => e.key === key)) continue;
      this.log.append('git_event', { key, kind: 'other_push', ref: o.name, pr: null, actor: theirs[0], hubMade: false, sha: short(o.sha), run: null, at: new Date(o.at || this.now()).toISOString(), count: theirs.length, woke: false, wouldWake: null });
    }
  }

  // GitHub's activity list was not available: branches that appeared, moved or vanished since the last poll, from `git ls-remote`.
  async refsActivity(tryStep) {
    const text = await tryStep('ls-remote', () => this.run('git', ['ls-remote', '--heads', 'origin'], this.dir), null);
    if (text === null) return [];
    const now = new Map(String(text).split(/\r?\n/).filter(Boolean).map(l => { const [sha, ref] = l.split(/\s+/); return [ref, sha]; }));
    const prev = this.refs; this.refs = now;
    if (!prev) return [];
    const out = [];
    for (const [ref, sha] of now) {
      if (!prev.has(ref)) out.push({ id: `f:${ref}:${sha}`, activity_type: 'branch_creation', ref, after: sha, actor: null, timestamp: new Date(this.now()).toISOString() });
      else if (prev.get(ref) !== sha) out.push({ id: `f:${ref}:${sha}`, activity_type: 'push', ref, before: prev.get(ref), after: sha, actor: null, timestamp: new Date(this.now()).toISOString() });
    }
    for (const [ref, sha] of prev) if (!now.has(ref)) out.push({ id: `f:${ref}:gone:${sha}`, activity_type: 'branch_deletion', ref, before: sha, actor: null, timestamp: new Date(this.now()).toISOString() });
    return out;
  }

  // New events: logged once each (the log is the feed after a restart), and the ones that would wake are worked out and written down.
  take(events, complete = true) {
    const logged = new Set(this.log.ofType('git_event').map(e => e.key));
    const baseline = this.baseline;
    const fresh = [];
    // Held events come first. One that GitHub reports again is replaced by its fresh reading; one that it does not (the remote-branch
    // fallback reports a change only once) is looked at again against what the hub has recorded since.
    const todo = new Map(this.held1);
    for (const e of events) todo.set(e.key, e);
    for (const e of todo.values()) if (!events.includes(e) && e.recheck?.()) { e.hubMade = true; e.wouldWake = null; }
    for (const e of todo.values()) {
      if (this.seen.has(e.key)) continue;
      // Without Matt's login a merge cannot be told from his own: it waits (not filed, not seen) until the login is known.
      if (!baseline && e.kind === 'pr_merged' && !e.hubMade && !(this.state.gh.login || this.lastLogin)) continue;
      // A push or merge that does not match one of the hub's own yet waits one more poll: the agent's tool result may be only seconds
      // behind GitHub, and the hub's own merge must never be filed as outside.
      if (!baseline && !e.hubMade && HOLD_KINDS.has(e.kind) && !this.held1.has(e.key)) { this.held1.set(e.key, e); continue; }
      this.held1.delete(e.key);
      this.seen.add(e.key);
      if (logged.has(e.key)) continue;
      const wake = !baseline && e.wouldWake ? e.wouldWake : null;
      this.log.append('git_event', { key: e.key, kind: e.kind, ref: e.ref, pr: e.pr, actor: e.actor, hubMade: e.hubMade, sha: e.sha, run: e.run, at: e.at, woke: false, wouldWake: wake, ...(baseline ? { seeded: true } : {}) });
      if (wake) { fresh.push(e); this.pending.set(e.key, e); }
    }
    // One message per poll, at most, for what is still unsent: held while paused, never twice.
    // A damaged git-seen.json cannot promise "once, ever", so it holds every wake until it is repaired.
    this.seenJson?.load();
    const due = [...this.pending.values()].filter(e => !this.sent.has(e.key));
    if (due.length && !this.isPaused() && !this.seenJson?.damaged) {
      const text = wakeMessage(due);
      if (text) {
        let sentOk = true;
        if (this.send) { try { this.send(text, due); } catch (e) { sentOk = false; this.say(`the wake message could not be sent (${first(e)}); it is tried again at the next poll`); } }   // C2: the orchestrator is woken
        else this.log.append('git_would_wake', { keys: due.map(e => e.key), text });   // no send given: only written down
        if (sentOk) for (const e of due) { this.sent.add(e.key); this.pending.delete(e.key); }
      }
    } else if (due.length) this.state.held = due.length;
    if (!due.length || !this.isPaused()) delete this.state.held;
    if (baseline && complete) { this.baseline = false; this.seen.add(SETTLED); }
    if (!baseline || complete) this.saveSeen();   // a baseline that is not finished is never saved: a restart must start it again
  }

  saveSeen() {
    if (!this.seen.size) return;   // never an empty list as a good file
    const cap = s => [...s].slice(-KEEP_KEYS);
    this.seen = new Set(cap(this.seen)); this.sent = new Set(cap(this.sent));
    const pending = [...this.pending.values()].filter(e => !this.sent.has(e.key)).slice(-KEEP_PENDING).map(e => ({ key: e.key, kind: e.kind, ref: e.ref, pr: e.pr, actor: e.actor, sha: e.sha, run: e.run, url: e.url || null, wouldWake: e.wouldWake }));
    try { this.seenJson?.update(() => ({ version: 1, seen: [...this.seen], sent: [...this.sent], pending, login: this.lastLogin || null }), { space: 0 }); } catch { }   // damaged: kept in memory, shown on the page
  }

  // An agent's push or merge, seen on its tool result (hub.onToolResult). read(...) reads the pushed sha now.
  async recordToolResult({ agent, command, ok, cwd }) {
    if (!ok) return [];   // a denied or failed call is never recorded
    const made = [];
    for (const c of parseGitCommand(command)) {
      if (c.kind === 'push') {
        const where = cwd || this.dir;
        for (const branch of c.branches || [null]) {
          let ref = branch, sha = null;
          try {
            if (!ref) ref = (await this.run('git', ['rev-parse', '--abbrev-ref', 'HEAD'], where)).trim();
            sha = plainSha((await this.run('git', ['rev-parse', `refs/heads/${ref}`], where)).trim());
          } catch { }
          if (ref && sha) { const rec = { kind: 'push', agent, ref, sha, force: !!c.force }; this.hubMade.add(rec); made.push(rec); }
        }
      } else {
        let mergeCommit = null;
        if (c.kind === 'merge') { try { mergeCommit = plainSha(JSON.parse(await this.gh(['pr', 'view', String(c.pr), '--json', 'mergeCommit']))?.mergeCommit?.oid); } catch { } }
        const rec = { kind: c.kind, agent, pr: c.pr, mergeCommit }; this.hubMade.add(rec); made.push(rec);
      }
    }
    return made;
  }

  // What GET /api/git/<project> returns: the state and the feed (newest first), rebuilt from the log.
  // The files one commit changed, with lines added and removed: { sha, files: [{ path, add, del }] } (binary files count 0). Cached.
  async commitFiles(sha) {
    const s = plainSha(sha); if (!s) throw new Error('That is not a commit.');
    const hit = this.fileCache?.get(s); if (hit) return hit;
    const out = await this.run('git', ['show', '--numstat', '--format=', '--no-color', s], this.dir);
    const files = String(out).split(/\r?\n/).filter(Boolean).slice(0, 300).map(l => { const [a, d, ...p] = l.split('\t'); return { path: p.join('\t'), add: Number(a) || 0, del: Number(d) || 0 }; }).filter(f => f.path);
    const res = { sha: s, files };
    (this.fileCache ||= new Map()).set(s, res);
    if (this.fileCache.size > 60) this.fileCache.delete(this.fileCache.keys().next().value);
    return res;
  }
  // The next page of the graph: the same refs and order as the poll's first page, skipping what the page already holds.
  // { skip, commits, more } (more: a full page came back, so there may be another).
  // key: the graphKey the page was read with; a page asked for under another set of branches (a poll changed them) is refused as stale,
  // so a skip counted against one set of branches is never read against another.
  async graphPage(skip, key = null) {
    const n = Number(skip);
    if (!Number.isInteger(n) || n < 0 || n > SKIP_MAX) throw new Error('That is not a place in the history.');
    const refs = this.graphRefs;
    if (!refs?.length) return { skip: n, commits: [], more: false, key: refs ? refsKey(refs) : '' };
    if (key && key !== refsKey(refs)) return { skip: n, commits: [], more: false, stale: true, key: refsKey(refs) };
    const commits = parseLog(await this.run('git', ['log', '--date-order', '--skip', String(n), '-n', String(GRAPH_PAGE), `--format=${LOG_FORMAT}`, ...refs], this.dir));
    if (this.graphRefs !== refs && refsKey(this.graphRefs || []) !== refsKey(refs)) return { skip: n, commits: [], more: false, stale: true, key: refsKey(this.graphRefs || []) };   // changed while git was reading
    return { skip: n, commits, more: commits.length >= GRAPH_PAGE, key: refsKey(refs) };
  }
  // Search the whole history (every branch, local and remote) for commit titles and messages, authors and file names: up to 100 commits,
  // newest first. Three git log calls through the repo queue (words, author, path), merged by sha. The text goes in as arguments, never
  // through a shell; matching is case-insensitive and literal (-F), and a file name matches as a part of a path (glob characters escaped).
  async searchCommits(q) {
    const text = String(q ?? '').trim();
    if (text.length < 2) throw new Error('Type at least two letters to search.');
    if (text.length > SEARCH_LEN) throw new Error(`Keep the search under ${SEARCH_LEN} letters.`);
    if (/[\u0000-\u001f\u007f]/.test(text)) throw new Error('That search has characters git cannot take.');
    // One search runs at a time. One typed while it runs waits, and a newer one replaces a waiting one (that one is told it was
    // replaced), so typing never piles git calls up in the queue ahead of the poll.
    if (this.searching) {
      this.waiting?.reject(new Error('A newer search replaced this one.'));
      return new Promise((resolve, reject) => { this.waiting = { text, resolve, reject }; });
    }
    return this.searchNow(text);
  }
  async searchNow(text) {
    this.searching = true;
    try { return await this.searchRun(text); }
    finally {
      this.searching = false;
      const next = this.waiting; this.waiting = null;
      if (next) this.searchNow(next.text).then(next.resolve, next.reject);
    }
  }
  async searchRun(text) {
    const base = ['log', '--branches', '--remotes', '--date-order', '-n', String(SEARCH_MAX), `--format=${LOG_FORMAT}`];
    const glob = text.replace(/[\\*?[\]]/g, m => `\\${m}`);
    const calls = [
      [...base, '-i', '-F', `--grep=${text}`],
      [...base, '-i', '-F', `--author=${text}`],
      [...base, '--', `:(glob,icase)**/*${glob}*`, `:(glob,icase)**/*${glob}*/**`]
    ];
    const seen = new Map(), errors = [];
    for (const args of calls) {
      try { for (const c of parseLog(await this.run('git', args, this.dir))) if (!seen.has(c.sha)) seen.set(c.sha, c); }
      catch (e) { errors.push(first(e)); }
    }
    if (errors.length === calls.length) throw new Error('Git could not search the history.');
    const commits = [...seen.values()].sort((a, b) => b.at - a.at).slice(0, SEARCH_MAX).map(({ sha, author, at, subject }) => ({ sha, author, at, subject }));
    return { q: text, commits, more: seen.size > SEARCH_MAX };
  }
  // A page of one other branch's commits (newest first, 100 at a time). The name must be one of the listed other branches, so nothing
  // else is ever handed to git as a ref. tip: where the branch stood when the page was read, so the page can tell it has moved.
  async branchPage(name, skip) {
    const n = Number(skip);
    if (!Number.isInteger(n) || n < 0 || n > SKIP_MAX) throw new Error('That is not a place in the history.');
    const row = (this.state.others || []).find(o => o.name === name);
    if (!row) throw new Error('That branch is not in the list any more.');
    const commits = parseLog(await this.run('git', ['log', '--date-order', '--skip', String(n), '-n', String(GRAPH_PAGE), `--format=${LOG_FORMAT}`, `refs/remotes/origin/${row.name}`], this.dir));
    return { name: row.name, skip: n, tip: row.sha, commits: commits.map(({ sha, author, at, subject }) => ({ sha, author, at, subject })), more: commits.length >= GRAPH_PAGE };
  }
  // The patch of one commit as plain text, for the sandboxed "Show diff" page (cut at 400 KB).
  async diffText(sha) {
    const s = plainSha(sha); if (!s) throw new Error('That is not a commit.');
    const out = String(await this.run('git', ['show', '--stat', '--patch', '--format=fuller', '--no-color', s], this.dir));
    return out.length > 400000 ? `${out.slice(0, 400000)}\n\n... cut here: the rest of this diff is longer than 400 KB ...` : out;
  }

  view() {
    // One push, one line: where an other-branch line covers a push (same branch, same tip), GitHub's generic push line and the
    // ls-remote fallback's "Someone pushed" for it are left out of the feed (they stay in the log).
    const all = this.log.ofType('git_event'), covered = new Set(all.filter(e => e.kind === 'other_push').map(e => `${e.ref}:${e.sha}`));
    // woke: the wake message for this event was really sent (kept in the sent set, which survives a restart); wouldWake without woke is
    // an event still held (paused, or the file damaged) or from before wakes were on.
    const feed = all.filter(e => !(e.kind === 'push' && covered.has(`${e.ref}:${e.sha}`))).slice(-FEED_SHOWN).reverse().map(({ key, kind, ref, pr, actor, hubMade, sha, run, at, wouldWake, ts, count, seeded }) => ({ key, kind, ref, pr, actor, hubMade, sha, run, at, woke: this.sent.has(key), wouldWake, ts, ...(count ? { count } : {}), ...(seeded ? { seeded: true } : {}) }));
    // Merge-readiness per open PR, from the newest worker summary that names it (handoff-facts), and who owns each branch (the agent
    // whose push the hub saw): the page colours lanes and authors with it.
    const summaries = this.log.ofType('summary');
    const prs = this.state.prs.map(p => ({ ...p, ready: prReadiness({ number: p.number, branch: p.branch }, summaries) }));
    return { ...this.state, prs, graphKey: this.state.graphKey || '', you: this.state.gh.login, gitUser: this.state.gitUser || null, owners: this.hubMade.owners(), feed, wakes: 'logged', paused: this.isPaused() };
  }
}

export const seenFileOf = dir => join(dir, '.crux', 'git-seen.json');
export const hubMadeFileOf = dir => join(dir, '.crux', 'git-hub-made.json');
