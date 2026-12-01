// Phone notifications from the hub itself (decision 19 A), sent as standard web push to the hub page that is
// installed on the phone's home screen. Each push says only what kind of card is waiting, a short title and the
// card's id. No command text and no file contents. The phone opens the hub over the tailnet to see the rest.
//
// VAPID keys and subscriptions live in ~/.crux-hub (or CRUX_HUB_DATA), never in a repo.
//
// Decision 58 A adds the desktop app as a target for the same cards and the same few words: the PC while it is in
// use, the phone as backup (see PC_IDLE_MS below). Security notices (guard.mjs) stay phone-only; restart notices go
// through the same PC-or-phone routing (decision 64, restartNotice).
//
// Decision 64 A: one notice per choice. A summary's cards go as one notice; a question asked again behind another
// card notifies (if at all) for the card that holds it; a decision notified once is never notified again, even after
// a restart (notified-decisions.json).
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { createHash } from 'node:crypto';
import { jsonFile } from './safe-json.mjs';
import { questionOpen, askedBefore } from '../public/questions.js';
import { HUB_THREAD } from '../public/all-projects.js';
import { nameText } from '../public/agent-name.js';   // orchestrators by their project and "vN" (crux v6)

const pad = n => String(n).padStart(4, '0');
export const QUESTION_GRACE_MS = 60 * 1000; // the orchestrator often answers a worker's question itself
const LOOK_FRESH_MS = 45 * 1000;             // a presence report older than this is stale
const LOOK_IDLE_MS = 2 * 60 * 1000;          // no clicks or keys for this long: you have walked away
// Decision 58 A: PC first, phone as backup. A card goes to the desktop app's notice while the PC is in use (input in
// the last 5 minutes, not locked); to the phone when the PC is idle, locked or asleep (no fresh report), and also to
// the phone when it is still waiting 3 minutes after a PC notice.
export const PC_IDLE_MS = 5 * 60 * 1000;
export const PHONE_FOLLOWUP_MS = 3 * 60 * 1000;
const DESK_FRESH_MS = 75 * 1000;              // the app reports every 30 s; older means asleep or gone

// Which card, if any, an event puts in front of you. `decisionOpen(id)` says whether a decision still waits.
export function cardsFor(ev, { decisionOpen = () => true } = {}) {
  const project = ev.project;
  // A request with the orchestrator (decision 21) buzzes your phone only once it comes to you: escalated or timed out.
  if ((ev.type === 'approval' && !ev.routedTo) || ev.type === 'approval_escalated') {
    return [{ kind: 'approval', card: `approval:${ev.approval}`, project, thread: ev.thread, title: `${nameText(ev.agent, project)} is waiting for Allow`, body: `${project} · wants to use ${ev.tool}` }]; // kept minimal on purpose: it can show on a locked phone
  }
  // A project raised to Trusted (decision 45): always told, so a raise nobody made on purpose is seen at once.
  // Decision 47: with an Undo on the notification where the phone shows actions, and in the thread everywhere.
  if (ev.type === 'project_settings' && ev.permissionMode === 'trusted' && ev.raised) {
    return [{ kind: 'level', card: `level:${ev.id}`, project, thread: 'orchestrator', title: `${project} was raised to Trusted`, body: project, always: true, actions: ['undo'] }];
  }
  // The Expedition module's one finished card (spec 4.8, decision 71): a notice that it is done, with nothing to answer. Its
  // words carry no part of the report (C001: kind, a short title and the card id only). Nothing else an expedition does notifies.
  if (ev.type === 'expedition_finished') {
    return [{ kind: 'expedition', card: `expedition:${ev.expedition}`, project, thread: 'orchestrator', title: 'Expedition finished', body: project }];
  }
  if (ev.type !== 'summary') return [];
  const out = [];
  for (const n of ev.decisions_needed || []) {
    const id = Number(n);
    if (!Number.isFinite(id) || !decisionOpen(id)) continue;
    out.push({ kind: 'decision', card: `decision:${id}`, project, thread: 'needs', title: `Decision D${pad(id)} is ready to pick`, body: project });
  }
  if (ev.questions?.length) {
    out.push({ kind: 'question', card: `question:${ev.id}`, project, thread: ev.thread, title: `${nameText(ev.from, project)} has a question`, body: project, delayMs: QUESTION_GRACE_MS, asker: ev.from, askedAt: ev.id });
  }
  return out;
}

// Decision 64: one notice per summary, however many cards it carries. Its decisions and its question become one card
// (members), titled for the lot and opening on the first decision; it goes at once when it holds a decision (a
// question alone keeps its grace). Members already notified are left out before this is called.
export function groupCard(ev, cards) {
  if (cards.length < 2) return cards[0] || null;
  const main = cards.find(c => c.kind === 'decision') || cards[0];
  return { ...main, from: ev.from, members: cards, title: groupTitle(ev.from, cards) };
}
function groupTitle(from, cards) {
  const d = cards.filter(c => c.kind === 'decision').length, q = cards.some(c => c.kind === 'question');
  return `${nameText(from, cards[0]?.project)} has ${d ? `${d} decision${d === 1 ? '' : 's'}` : ''}${d && q ? ' and ' : ''}${q ? 'a question' : ''} for you`;
}
// Who asked for a restart: an orchestrator's name already says its project ("Asked by crux v6"); anyone else keeps
// "in <project>" ("Asked by builder in crux").
function restartBy(agent, project) {
  const orch = /^orchestrator-\d+$/.test(String(agent || ''));
  return `Asked by ${nameText(agent, project)}${orch ? '' : ` in ${project}`}`;
}
// A card's key in the sent lists: its project and id ("decision:12" alone is in many projects).
const keyOf = card => `${card.project}|${card.card}`;
const DECISIONS_KEPT = 2000;
// A decision's key in the kept list (notified-decisions.json): its project and number, plus how many times it was
// picked, parked or rejected and a short hash of its title, date and challenge. A decision that comes back (unparked,
// challenged, or its number used again after a clear) is a new one and can notify again.
export function decisionKey(project, id, { events = [], decisions = [] } = {}) {
  const n = Number(id);
  const picks = events.filter(e => e.type === 'pick' && Number(e.decision) === n).length;
  const d = decisions.find(x => Number(x.id) === n);
  const sig = d ? createHash('sha256').update(`${d.title || ''}|${d.date || ''}|${d.challenge ? JSON.stringify(d.challenge) : ''}`).digest('hex').slice(0, 8) : '';
  return `${project}|decision:${n}@${picks}.${sig}`;
}

// Is someone already looking at this card in an open hub page? Pages report where they are and how long since
// the last click or key; a focused page with recent input that shows the card's thread (or Needs you) counts.
// All projects (decision 42) shows every project's waiting cards, so it counts for a card in any project.
export function isLooking(card, presences, now = Date.now()) {
  for (const p of presences) {
    const age = now - p.ts;
    if (age > LOOK_FRESH_MS || !p.visible || !p.focused) continue;
    if ((p.idleMs || 0) + age > LOOK_IDLE_MS) continue;
    if (p.thread === HUB_THREAD) return true;
    if (p.project !== card.project) continue;
    if (p.thread === 'needs' || p.thread === card.thread) return true;
  }
  return false;
}

// Is the card still waiting by the time we would send it? Questions follow the same rule as the Needs you list
// (public/questions.js): answered or dismissed by you, or answered by your picks. An asker retiring, the orchestrator
// writing in the thread, or a newer summary never settle it.
// decisions: the project's decision records, and decisionNotified(id) (decision 64: an open decision card hides a
// question that asks only what it asks, once that decision has been notified). A summary's grouped card (members)
// waits while any of its cards does.
export function stillOpen(card, state) {
  const { approvals, decisionOpen, decisionStatus, decisions = [], decisionNotified = () => false, events } = state;
  if (card.members) return card.members.some(m => stillOpen(m, state));
  if (card.kind === 'approval') return approvals.has(card.card.slice('approval:'.length));
  if (card.kind === 'decision') return decisionOpen(Number(card.card.slice('decision:'.length)));
  if (card.kind === 'question') return questionOpen(events, card.askedAt, { decisionStatus, decisions, decisionNotified });
  if (card.kind === 'level' || card.kind === 'digest' || card.kind === 'restart' || card.kind === 'expedition') return true;   // notices, not cards that get settled
  return false;
}

// close: notifications already sent for cards that have since been settled; the phone clears them from its lock
// screen when this push arrives (sw.js). A push of its own just to clear one is not sent: iPhone drops a device
// that receives pushes it does not show.
export function payloadOf(card, close = []) {
  const url = `/?project=${encodeURIComponent(card.project)}&card=${encodeURIComponent(card.card)}`;
  return { kind: card.kind, title: card.title, body: card.body, card: card.card, project: card.project, url, ...(card.actions ? { actions: card.actions } : {}), ...(close.length ? { close } : {}) };
}

// The card an event settles, if a notification may already be out for it.
export function settledCard(ev) {
  if (ev.type === 'approval_result') return `approval:${ev.approval}`;
  if (ev.type === 'pick') return `decision:${ev.decision}`;
  if (ev.type === 'question_dismissed' && ev.index == null) return `question:${ev.question}`;
  return null;
}

export class Push {
  constructor({ dir = process.env.CRUX_HUB_DATA || join(homedir(), '.crux-hub'), subject = process.env.CRUX_HUB_VAPID_SUBJECT || 'mailto:crux-hub@example.com', sender = null, timers = { setTimeout, clearTimeout }, log = s => console.log(`[notices] ${s}`) } = {}) {
    this.dir = dir;
    this.subject = subject;
    this.sender = sender; // web-push, loaded on first use so tests need not touch it
    this.timers = timers;
    this.log = log;             // one line per card: where it went, or why it was held (card ids only, no text)
    this.presences = new Map();
    this.sent = new Set();
    this.settled = new Set();   // cards notified about and then settled: cleared from the phone with the next push
    this.desktops = new Map();  // decision 58: desktop apps listening on this PC: client -> { write, idleMs, locked, ts }
    this.sentDesk = new Set();
    this.ctx = null;            // the hub's live state, from the latest handle() or resume()
    this.subsFile = join(dir, 'push-subscriptions.json');
    // push-subscriptions.json, the desk follow-ups and the VAPID keys go through the settings guard too (lib/safe-json.mjs).
    this.subsJson = jsonFile(this.subsFile, { kind: 'array', label: 'Phone notification devices' });
    const subsRead = this.subsJson.load();
    this.subsLoadedDamaged = this.subsJson.damaged;
    this.subs = Array.isArray(subsRead) ? subsRead : [];
    // PC notices whose 3-minute phone follow-up is still due: card id -> { card, due }. Kept on disk, so a hub restart
    // inside those 3 minutes does not lose the follow-up (resume() picks them up).
    this.followFile = join(dir, 'desk-followups.json');
    this.followJson = jsonFile(this.followFile, { kind: 'array', label: 'Phone follow-ups' });
    const saved = this.followJson.load() || [];
    this.follow = new Map((Array.isArray(saved) ? saved : []).filter(f => f?.card?.card && Number.isFinite(f.due)).map(f => [f.card.card, f]));
    // Decision 64: every decision notified (PC or phone, or in a digest), by project, kept across restarts, so a
    // decision a later summary names again never notifies twice.
    this.decisionsFile = join(dir, 'notified-decisions.json');
    // notified-decisions.json goes through the settings guard (lib/safe-json.mjs): a damaged one is kept with a copy and not written
    // over; until it reads again the hub still knows what it told you this run, and may repeat one notice after a restart.
    this.decisionsJson = jsonFile(this.decisionsFile, { kind: 'array', label: 'Decision notices sent' });
    const told = this.decisionsJson.load() || [];
    this.decisionsSent = new Set(Array.isArray(told) ? told.filter(k => typeof k === 'string') : []);
    // A summary's grouped notice (decision 64) is taken down only once every card in it is settled: card key -> group.
    this.memberOf = new Map();
  }

  // The kept key of a decision card in its present state (decisionKey).
  dkey(card, ctx = this.ctx) {
    let events = [], decisions = [];
    try { events = ctx?.events?.(card.project) || []; } catch { }
    try { decisions = ctx?.decisions?.(card.project) || []; } catch { }
    return decisionKey(card.project, String(card.card).slice('decision:'.length), { events, decisions });
  }
  // Has a notice already gone for this card? A decision: ever, in its present state (kept across restarts); anything
  // else: in this run.
  already(card) {
    if (card.kind === 'decision') return this.decisionsSent.has(this.dkey(card));
    const k = keyOf(card);
    return this.sent.has(k) || this.sentDesk.has(k);
  }
  // A notice went out for this card, every card it stands for (members) and the decisions a digest carries (marks), to
  // `where` (the phone's or the PC's list).
  markSent(card, where) {
    let told = false;
    for (const c of [card, ...(card.members || []), ...(card.marks || [])]) {
      if (!card.marks?.includes(c)) where.add(keyOf(c));
      if (c.kind === 'decision' && !this.decisionsSent.has(this.dkey(c))) { this.decisionsSent.add(this.dkey(c)); told = true; }
    }
    if (card.members?.length > 1) {
      const g = { key: keyOf(card), tag: card.card, left: new Set(card.members.map(keyOf)) };
      for (const k of g.left) this.memberOf.set(k, g);
    }
    while (where.size > 400) where.delete(where.values().next().value);
    if (told) this.saveDecisions();
  }
  // A card was settled (key: project|card id). A summary's grouped notice comes down only when its last card settles.
  settle(key, cardId) {
    let tag = cardId, tagKey = key;
    const g = this.memberOf.get(key);
    if (g) {
      this.memberOf.delete(key);
      g.left.delete(key);
      if (g.left.size) return;
      tag = g.tag; tagKey = g.key;
    }
    if (this.sent.has(tagKey)) { this.settled.add(tag); if (this.settled.size > 50) this.settled.delete(this.settled.values().next().value); }
    if (this.sentDesk.has(tagKey)) this.toDesktops('clear', { card: tag });   // the app takes the notice down
    this.unfollow(tag);   // a held card (never sent to the PC) has a phone check too
  }
  // The question rules' options for a project, with which decisions have been notified (decision 64).
  askOpts(project, ctx) {
    let decisions = [];
    try { decisions = ctx.decisions?.(project) || []; } catch { }
    return { decisionStatus: id => ctx.decisionStatus?.(project, id), decisions, decisionNotified: id => this.already({ kind: 'decision', project, card: `decision:${id}` }) };
  }
  saveDecisions() {
    while (this.decisionsSent.size > DECISIONS_KEPT) this.decisionsSent.delete(this.decisionsSent.values().next().value);
    // What the file holds (a list repaired by hand since start) joins this run's, so a repair is never undone by the next save.
    try { this.decisionsJson.update(cur => [...new Set([...(Array.isArray(cur) ? cur.filter(k => typeof k === 'string') : []), ...this.decisionsSent])].slice(-DECISIONS_KEPT), { space: 0, mode: 0o600 }); } catch { }   // damaged: refused, and shown on the page
  }

  async lib() {
    if (!this.sender) this.sender = (await import('web-push')).default;
    return this.sender;
  }

  // Generated on this machine the first time, then reused. The private key never leaves ~/.crux-hub.
  async keys() {
    if (this._keys) return this._keys;
    const j = jsonFile(join(this.dir, 'vapid.json'), { kind: 'object', label: 'Notification keys' });
    let k = j.load();
    if (!k?.publicKey || !k?.privateKey) {
      // A damaged key file is never replaced by new keys: every phone's subscription belongs to the old ones.
      if (j.damaged) throw new Error('vapid.json is damaged, so no notification can be sent until it is repaired by hand (or deleted, which means pairing phones for notifications again).');
      k = (await this.lib()).generateVAPIDKeys();
      j.write(k, { mode: 0o600 });
    }
    return (this._keys = k);
  }

  // A damaged push-subscriptions.json is refused (DamagedFileError). Started on an empty list because it would not read, and repaired by
  // hand since: its devices come back, with what was added in this run on top.
  save() {
    this.subsJson.update(cur => {
      if (this.subsLoadedDamaged) {
        this.subsLoadedDamaged = false;
        const theirs = Array.isArray(cur) ? cur : [];
        this.subs = [...theirs.filter(s => !this.subs.some(m => m.endpoint === s.endpoint)), ...this.subs];
      }
      return this.subs;
    }, { mode: 0o600 });
  }

  subscribe(sub, label = '') {
    if (!sub?.endpoint || !/^https:\/\//.test(sub.endpoint) || !sub.keys?.p256dh || !sub.keys?.auth) throw new Error('Not a push subscription');
    this.subsJson.assertWritable();   // a damaged list is repaired first: nothing changes in memory that the file cannot keep
    this.subs = this.subs.filter(s => s.endpoint !== sub.endpoint);
    this.subs.push({ endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth }, label: String(label).slice(0, 60), added: new Date().toISOString() });
    this.save();
    return this.subs.length;
  }

  unsubscribe(endpoint) {
    const n = this.subs.length;
    this.subsJson.assertWritable();
    this.subs = this.subs.filter(s => s.endpoint !== endpoint);
    if (this.subs.length !== n) this.save();
    return n - this.subs.length;
  }

  has(endpoint) { return this.subs.some(s => s.endpoint === endpoint); }

  // The push devices as the Devices panel lists them: a short id from the endpoint, never the endpoint itself.
  list() { return this.subs.map(s => ({ id: pushId(s.endpoint), label: s.label || 'A device', added: s.added || '' })); }
  byId(id) { return this.subs.find(s => pushId(s.endpoint) === String(id || '')) || null; }

  presence(client, info, now = Date.now()) {
    if (!client) return;
    if (info.gone) { this.presences.delete(client); return; }
    this.presences.set(client, { project: info.project, thread: info.thread, visible: !!info.visible, focused: !!info.focused, idleMs: Number(info.idleMs) || 0, ts: now });
    for (const [k, p] of this.presences) if (now - p.ts > 10 * 60 * 1000) this.presences.delete(k);
    this.onPresence?.();
  }

  // Decision 60 A: are you here at all? The PC in use (decision 58's rule), or a hub page open and showing, on any
  // device, with input in the last 5 minutes. Otherwise you are away: idle 5+ minutes, locked or asleep, the app not
  // connected, and no open page.
  present(now = Date.now()) {
    if (this.pcActive(now)) return true;
    for (const p of this.presences.values()) {
      const age = now - p.ts;
      if (age <= LOOK_FRESH_MS && p.visible && (p.idleMs || 0) + age < PC_IDLE_MS) return true;
    }
    return false;
  }

  // Decision 60 A: holdForDigest(card) (server.mjs: the Conductor's holdsCard) says whether the Conductor holds this
  // question or decision for its digest. Never a permission card or a notice.
  heldForDigest(card) { return (card.kind === 'question' || card.kind === 'decision') && !!this.holdForDigest?.(card); }

  // Decision 60 A: one notice for the Conductor's digest, in place of one per card: after 30 minutes away, or when you
  // come back (then routed as any card: the PC while in use, else the phone; none while a page shows All projects).
  // It opens the digest in All projects. info: { id (the digest event), count, projects }.
  // Decision 64: no notice when every card in it was already notified on its own (a permission card, say) and it
  // brings no replies; its decisions count as notified once its notice has gone (marks).
  digest(info, ctx = this.ctx) {
    if (ctx) this.ctx = ctx;
    const items = (info.items || []).map(c => ({ ...c, kind: String(c.card).slice(0, String(c.card).indexOf(':')) }));
    if (items.length && !info.replies && items.every(c => this.already(c))) return this.log(`digest:${info.id}: no notice, every card in it was already notified`);
    const n = info.count, m = info.projects, r = info.replies || 0;
    // Decision 62: replies from orchestrators that came while you were away join the digest and its one notice.
    const cards = `${n} card${n === 1 ? '' : 's'}`, reps = `${r} repl${r === 1 ? 'y' : 'ies'} from orchestrators`;
    const title = !r ? `${cards} need${n === 1 ? 's' : ''} you` : !n ? reps : `${cards} and ${reps}`;
    const card = { kind: 'digest', card: `digest:${info.id}`, project: '~conductor', thread: HUB_THREAD,
      title, body: `The Conductor's digest · ${m} project${m === 1 ? '' : 's'}`, marks: items.filter(c => c.kind === 'decision') };
    this.route(card, ctx);
  }

  // Decision 64, part 4: a restart through restart_hub (guard.mjs), routed like any card: the PC while it is in use,
  // else the phone; none while you look at that project's orchestrator thread; no phone follow-up. Returns the send.
  restartNotice({ project, agent }, ctx = this.ctx) {
    const card = { kind: 'restart', card: 'notice:restart', project, thread: 'orchestrator', title: 'The hub is restarting', body: restartBy(agent, project) };
    return this.route(card, ctx) || Promise.resolve(0);
  }

  // ---------- decision 58: the desktop app on this PC ----------
  // The app holds a stream open (GET /api/desktop/stream, this PC only) and reports every 30 s how long since the
  // PC last had keyboard or mouse input, and whether it is locked.
  // Attach returns the listener; detach takes it back, so a late close of an earlier stream with the same client id
  // never removes the newer, live one.
  desktopAttach(client, write) {
    if (!client) return null;
    const d = { write, idleMs: 0, locked: false, notices: true, ts: 0 };
    this.desktops.set(client, d);
    return d;
  }
  desktopDetach(client, d) { if (this.desktops.get(client) === d) this.desktops.delete(client); }
  // The app could not show a notice (Windows refused it): the phone gets the card now instead of 3 minutes later.
  desktopFailed(cardId) {
    if (!this.follow.has(cardId)) return false;
    this.log(`${cardId}: the PC could not show its notice, so the phone now`);
    this.followUp(cardId);
    return true;
  }
  // notices: whether Windows lets the app show notices (its master switch and the app's own switch in Settings).
  desktopPresence(client, { idleMs = 0, locked = false, notices = true } = {}, now = Date.now()) {
    const d = this.desktops.get(client);
    if (d) Object.assign(d, { idleMs: Math.max(0, Number(idleMs) || 0), locked: !!locked, notices: notices !== false, ts: now });
    if (d) this.onPresence?.();
    return !!d;
  }
  // The PC is in use and can show a notice: a desktop app reported recently, the PC is not locked, there was input
  // in the last 5 min, and Windows notices are on. Otherwise the phone gets the card at once.
  pcInUse(now = Date.now()) {
    for (const d of this.desktops.values()) if (d.notices && deskActive(d, now)) return true;
    return false;
  }
  // Someone is at the PC: input in the last 5 minutes and not locked, whether or not Windows notices are on
  // (decision 60's presence; notices only decide whether the PC can show one).
  pcActive(now = Date.now()) {
    for (const d of this.desktops.values()) if (deskActive(d, now)) return true;
    return false;
  }
  // Somewhere a PC notice can show at all (used when no phone is set up).
  desktopCanShow() { for (const d of this.desktops.values()) if (d.notices) return true; return false; }
  toDesktops(event, data) {
    for (const [client, d] of this.desktops) { try { d.write(event, data); } catch { this.desktops.delete(client); } }
  }

  // Called for every logged hub event. `ctx` gives the live state: approvals, decisionOpen(project, id),
  // decisionStatus(project, id) and events(project).
  // `ctx` also gives decisions(project): the project's decision records (decision 64).
  handle(ev, ctx) {
    this.ctx = ctx;
    const done = settledCard(ev);
    if (done) this.settle(`${ev.project}|${done}`, done);
    // Your answers from a card settle a question once nothing in it waits (a grouped notice may wait on it).
    if (ev.type === 'message' && ev.from === 'you' && Array.isArray(ev.answers)) {
      for (const id of new Set(ev.answers.map(a => a.question))) {
        const q = { kind: 'question', card: `question:${id}`, askedAt: id, project: ev.project };
        try { if (!this.open(q, ctx)) this.settle(keyOf(q), q.card); } catch { }
      }
    }
    if (!this.subs.length && !this.desktops.size) return;
    // Decision 64: one notice for the summary's cards together, leaving out any already notified.
    const card = groupCard(ev, cardsFor(ev, { decisionOpen: id => ctx.decisionOpen(ev.project, id) }).filter(c => !this.already(c)));
    if (!card) return;
    const go = () => this.route(card, ctx);
    card.delayMs ? this.timers.setTimeout(go, card.delayMs) : go();
  }

  // Does the card still wait for you (answered, picked, settled elsewhere)?
  open(card, ctx) {
    if (card.kind === 'digest' || card.kind === 'restart' || card.kind === 'expedition') return true;   // notices of their own; a digest's cards are checked when it is drawn
    const o = this.askOpts(card.project, ctx);
    return stillOpen(card, { approvals: ctx.approvals, decisionOpen: id => ctx.decisionOpen(card.project, id), ...o, events: ctx.events(card.project) });
  }

  // Decision 64: the card a notice really goes for, once its grace is over. A summary's grouped card keeps only the
  // cards still waiting and not yet notified (one left: that card alone). A question card whose every open question
  // was asked before in another card you have not answered, and whose notice already went (an orchestrator re-asking
  // its worker's question after writing to it), shows but needs no second notice. Null: nothing left to tell.
  live(card, ctx) {
    if (card.members) {
      const left = card.members.filter(m => !this.already(m) && this.open(m, ctx));
      if (!left.length) { this.log(`${card.card} (${card.project}): settled before it went out`); return null; }
      if (left.length === 1) return this.live(left[0], ctx);
      const main = left.find(c => c.kind === 'decision') || left[0];
      return { ...main, from: card.from, members: left, title: groupTitle(card.from, left) };
    }
    if (card.kind !== 'question') return card;
    const before = askedBefore(ctx.events(card.project), card.askedAt, this.askOpts(card.project, ctx));
    const told = before?.length && before.map(ids => ids.find(id => this.already({ kind: 'question', project: card.project, card: `question:${id}` })));
    if (told && told.every(Boolean)) { this.log(`${card.card} (${card.project}): asked before in question:${told[0]}, whose notice already went`); return null; }
    return card;
  }

  // Where one card goes, once its grace (if any) is over.
  route(card, ctx) {
    card = this.live(card, ctx);
    if (!card || this.already(card)) return;
    const id = `${card.card} (${card.project})`;
    if (!this.open(card, ctx)) return this.routed(card, id, 'skipped', 'settled before it went out', `${id}: settled before it went out`);
    // Decision 60 A: a question or decision the Conductor is holding for its digest (you are away) waits for the
    // digest's one notice. Asked per card, so a card the Conductor did not take is never held. Permission requests
    // (they may need you now) and raises to Trusted still go at once.
    if (this.heldForDigest(card)) return this.routed(card, id, 'held', 'held for the Conductor digest', `${id}: held for the Conductor's digest (you are away)`);
    const looking = isLooking(card, this.presences.values());
    // Decision 58 A: the PC while it is in use (or when no phone is set up).
    const desk = this.desktops.size > 0 && (this.pcInUse() || (!this.subs.length && this.desktopCanShow()));
    // Decision 45: a raise to Trusted reaches the phone at once, always, even while you look at it; the PC as well
    // while you are at it and not already looking. No follow-up: the phone already has it.
    if (card.always) {
      this.toPhone(card);
      if (desk && !looking) this.toDesk(card, { follow: false });
      return this.routed(card, id, 'phone', 'always told', `${id}: phone${desk && !looking ? ' and PC' : ''} (always told)`);
    }
    const follows = this.subs.length > 0 && card.kind !== 'digest' && card.kind !== 'restart' && card.kind !== 'expedition';   // digest, restart and finished-expedition notices have no phone follow-up
    if (looking) {
      // Held while you look at it, but not dropped: if it still waits 3 minutes on and you have gone, the phone gets it.
      if (follows) this.armFollow(card, true);
      return this.routed(card, id, 'held', 'you are looking at it in an open hub page', `${id}: held, you are looking at it in an open hub page`);
    }
    if (desk) {
      this.toDesk(card, { follow: follows });
      return this.routed(card, id, 'pc', follows ? 'PC in use, phone in 3 minutes if it still waits' : 'PC in use', `${id}: PC${follows ? ', phone in 3 minutes if it still waits' : ''}`);
    }
    const sent = this.toPhone(card);
    this.routed(card, id, 'phone', this.desktops.size ? 'PC idle, locked, asleep or notices off' : 'no PC app', `${id}: phone${this.desktops.size ? ' (PC idle, locked, asleep or notices off)' : ''}`);
    return sent;
  }

  // One notice decision: the console line as before, and an event (card id only, never its contents; C001).
  routed(card, id, to, reason, line) {
    this.log(line);
    try { this.onRouted?.({ project: card.project, card: card.card, to, reason }); } catch { }
  }

  toDesk(card, { follow }) {
    this.markSent(card, this.sentDesk);
    this.toDesktops('notify', payloadOf(card));
    if (follow) this.armFollow(card);
  }

  // The phone check 3 minutes on: still waiting, and you are not looking at it, then the phone gets it.
  // held: the card was only held (nothing went to the PC), so a restart must not count it as told on the PC.
  armFollow(card, held = false) {
    this.follow.set(card.card, { card, due: Date.now() + PHONE_FOLLOWUP_MS, ...(held ? { held: true } : {}) });
    this.saveFollow();
    this.setFollowTimer(card.card, PHONE_FOLLOWUP_MS);
  }
  // One timer per card: arming again, or settling, clears the earlier one.
  setFollowTimer(cardId, ms) {
    const timers = (this.followTimers ||= new Map());
    this.timers.clearTimeout(timers.get(cardId));
    timers.set(cardId, this.timers.setTimeout(() => this.followUp(cardId), ms));
  }

  // The phone backup for a PC notice: the card still waits and nobody is looking at it.
  followUp(cardId) {
    const f = this.follow.get(cardId);
    if (!f) return;
    this.unfollow(cardId);
    const id = `${cardId} (${f.card.project})`;
    if (this.sent.has(keyOf(f.card))) return;
    if (!this.ctx || !this.open(f.card, this.ctx)) return this.routed(f.card, id, 'skipped', 'settled, no phone follow-up', `${id}: settled, no phone follow-up`);
    if (this.heldForDigest(f.card)) return this.routed(f.card, id, 'held', 'held for the Conductor digest', `${id}: no phone follow-up, held for the Conductor's digest`);
    if (isLooking(f.card, this.presences.values())) {
      this.armFollow(f.card, f.held);   // still looking: check again in 3 minutes rather than drop it
      return this.routed(f.card, id, 'held', 'you are looking at it; checking again in 3 minutes', `${id}: no phone follow-up yet, you are looking at it; checking again in 3 minutes`);
    }
    this.toPhone(f.card);
    this.routed(f.card, id, 'phone', 'still waits 3 minutes on', `${id}: phone, as it still waits after the PC notice`);
  }

  unfollow(cardId) {
    const t = this.followTimers?.get(cardId);
    if (t !== undefined) { this.timers.clearTimeout(t); this.followTimers.delete(cardId); }
    if (this.follow.delete(cardId)) this.saveFollow();
  }
  saveFollow() {
    try { this.followJson.update(() => [...this.follow.values()], { space: 0, mode: 0o600 }); } catch { }   // damaged: refused, and shown on the page
  }

  // At hub start: follow-ups still due from before a restart run at their time (at once if it has passed).
  resume(ctx, now = Date.now()) {
    this.ctx = ctx;
    for (const [cardId, f] of this.follow) {
      if (!f.held) this.sentDesk.add(keyOf(f.card));   // a held-only card never went to the PC
      this.setFollowTimer(cardId, Math.max(0, f.due - now));
    }
  }

  toPhone(card) {
    // A decision's repeat check is its kept key (already(), in route): one that came back may go again.
    if (!this.subs.length || (card.kind !== 'decision' && this.sent.has(keyOf(card)))) return Promise.resolve(0);
    this.markSent(card, this.sent);
    const close = [...this.settled];
    this.settled.clear();
    return this.send(payloadOf(card, close)).catch(e => { console.warn(`Push failed: ${e.message}`); return 0; });
  }

  async send(payload) {
    if (!this.subs.length) return 0;   // nothing to reach: no keys made, no library loaded
    const lib = await this.lib();
    const k = await this.keys();
    const opts = { TTL: 6 * 3600, urgency: 'high', vapidDetails: { subject: this.subject, publicKey: k.publicKey, privateKey: k.privateKey } };
    let gone = false, ok = 0;
    await Promise.all(this.subs.map(async s => {
      try { await lib.sendNotification(s, JSON.stringify(payload), opts); ok++; }
      catch (e) {
        if (e.statusCode === 404 || e.statusCode === 410) { s.gone = true; gone = true; } // the phone dropped it
        else console.warn(`Push to ${s.label || 'a device'} failed: ${e.statusCode || ''} ${e.body || e.message}`);
      }
    }));
    if (gone) {
      const dropped = this.subs.filter(s => s.gone);
      this.subs = this.subs.filter(s => !s.gone);
      try { this.save(); } catch (e) { console.warn(`Push devices not saved: ${e.message}`); }   // a damaged list is refused and shown on the page
      this.onDropped?.(dropped);   // decision 47: a change to the push devices is always told
    }
    return ok;
  }
}

// A desktop app that reported recently, on a PC that is not locked and had input in the last 5 minutes.
const deskActive = (d, now) => { const age = now - d.ts; return !!d.ts && age <= DESK_FRESH_MS && !d.locked && d.idleMs + age < PC_IDLE_MS; };

function safeJson(file, dflt) { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return dflt; } }
export const pushId = endpoint => createHash('sha256').update(String(endpoint)).digest('hex').slice(0, 16);
