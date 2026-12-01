// Phase B: icon-only header buttons with the styled tip, the Git button's count, and the one side panel shared by Board and Git.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { placeTip, HudTip, TIP_HOVER_MS, TIP_PRESS_MS, TIP_TOUCH_HIDE_MS, TIP_CLICK_GUARD_MS } from '../public/tip.js';
import { togglePanel, normalizePanel, panelHidden, PANELS } from '../public/side-panel.js';
import { mergeQuestion, mergeQuestionCount } from '../public/merge-question.js';
import { mergeQuestion as fromMergePass } from '../lib/merge-pass.mjs';

const HTML = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');

// ---------- where the tip goes ----------
test('the tip sits centred under the button and stays inside the window', () => {
  const at = (left, w = 44) => placeTip({ rect: { left, top: 10, bottom: 54, width: w }, width: 100, height: 26, vw: 800, vh: 600 });
  assert.deepEqual(at(400), { left: 372, top: 60 }, 'centred, 6 px under');
  assert.equal(at(0).left, 6, 'never past the left edge');
  assert.equal(at(790, 10).left, 800 - 100 - 6, 'never past the right edge');
  const low = placeTip({ rect: { left: 400, top: 560, bottom: 598, width: 44 }, width: 100, height: 26, vw: 800, vh: 600 });
  assert.equal(low.top, 560 - 6 - 26, 'above the button when there is no room below');
  const wide = placeTip({ rect: { left: 10, top: 10, bottom: 50, width: 44 }, width: 900, height: 26, vw: 320, vh: 600 });
  assert.equal(wide.left, 6, 'a tip wider than the window starts at the edge');
});

// ---------- the timing, with a stand-in page ----------
function stage() {
  const handlers = {}, timers = [];
  const el = { children: [], classList: new Set(), style: {}, attrs: {}, offsetWidth: 90, offsetHeight: 24, textContent: '',
    setAttribute(k, v) { this.attrs[k] = v; }, append() { } };
  el.classList = { s: new Set(), add(c) { this.s.add(c); }, remove(c) { this.s.delete(c); }, contains(c) { return this.s.has(c); } };
  const doc = { createElement: () => el, body: { append() { } }, documentElement: { clientWidth: 800 }, addEventListener: (ev, fn) => { (handlers[ev] ||= []).push(fn); } };
  const win = { innerHeight: 600, addEventListener: (ev, fn) => { (handlers[`win:${ev}`] ||= []).push(fn); } };
  const clock = { setTimeout: (f, ms) => { const t = { f, ms, live: true }; timers.push(t); return t; }, clearTimeout: t => { if (t) t.live = false; } };
  new HudTip({ doc, win, timers: clock });
  const button = (tip = 'Board', focusVisible = true) => ({ dataset: { tip }, matches: s => s === ':focus-visible' && focusVisible, getBoundingClientRect: () => ({ left: 100, top: 10, bottom: 50, width: 44 }),
    closest(sel) { return sel === '[data-tip]' ? this : null; } });
  const fire = (ev, target, extra = {}) => { const e = { target, pointerType: 'mouse', ...extra, prevented: false, preventDefault() { this.prevented = true; }, stopPropagation() { } }; for (const fn of handlers[ev] || []) fn(e); return e; };
  const run = ms => { for (const t of timers.filter(x => x.live && x.ms <= ms)) { t.live = false; t.f(); } };
  return { el, button, fire, run, timers, on: () => el.classList.contains('on') };
}

test('a mouse hover shows the tip after 250 ms, not before, and leaving hides it', () => {
  const s = stage(), b = s.button('Hand off');
  s.fire('pointerover', b);
  assert.equal(s.on(), false);
  assert.equal(s.timers.at(-1).ms, TIP_HOVER_MS);
  s.run(TIP_HOVER_MS);
  assert.equal(s.on(), true); assert.equal(s.el.textContent, 'Hand off');
  assert.deepEqual([s.el.style.left, s.el.style.top], ['77px', '56px']);
  s.fire('pointerout', b);
  assert.equal(s.on(), false);
  s.fire('pointerover', b); s.fire('pointerout', b); s.run(1000);
  assert.equal(s.on(), false, 'a hover that ended before 250 ms never shows');
});

test('keyboard focus shows the tip at once; a click focus does not; Escape hides it', () => {
  const s = stage();
  s.fire('focusin', s.button('Git', false)); assert.equal(s.on(), false);
  s.fire('focusin', s.button('Git', true)); assert.equal(s.on(), true);
  s.fire('keydown', null, { key: 'Escape' }); assert.equal(s.on(), false);
});

test('a touch long-press shows it after 450 ms, hides it after the finger lifts, and the press is not a tap', () => {
  const s = stage(), b = s.button('Phone notifications');
  s.fire('touchstart', b, { pointerType: 'touch' });
  assert.equal(s.timers.at(-1).ms, TIP_PRESS_MS);
  s.run(TIP_PRESS_MS); assert.equal(s.on(), true);
  s.fire('touchend', b, { pointerType: 'touch' });
  assert.ok(s.timers.some(t => t.live && t.ms === TIP_TOUCH_HIDE_MS), 'hidden 900 ms after the finger lifts');
  assert.equal(s.fire('click', b).prevented, true, 'the click after a long-press is swallowed');
  assert.equal(s.fire('click', b).prevented, false, 'the next click is a real one');
  const t = stage(), c = t.button();
  t.fire('touchstart', c, { pointerType: 'touch' }); t.fire('touchend', c, { pointerType: 'touch' }); t.run(1000);
  assert.equal(t.on(), false, 'a quick tap never shows it');
});

test('a long-press that no click follows does not swallow the next real tap', () => {
  // the finger lifts and no click comes (a context menu opened): after the guard time the next click goes through
  const s = stage(), b = s.button('Git');
  s.fire('touchstart', b, { pointerType: 'touch' }); s.run(TIP_PRESS_MS); s.fire('touchend', b, { pointerType: 'touch' });
  assert.equal(s.timers.at(-1).ms, TIP_CLICK_GUARD_MS);
  s.run(TIP_CLICK_GUARD_MS);
  assert.equal(s.fire('click', b).prevented, false);
  // a new touch starts clean even before the guard has run out
  const t = stage(), c = t.button('Git');
  t.fire('touchstart', c, { pointerType: 'touch' }); t.run(TIP_PRESS_MS); t.fire('touchend', c, { pointerType: 'touch' });
  t.fire('touchstart', c, { pointerType: 'touch' }); t.fire('touchend', c, { pointerType: 'touch' });
  assert.equal(t.fire('click', c).prevented, false, 'the second, quick tap is a real tap');
  // the finger moved after the press: nothing is swallowed
  const u = stage(), d = u.button('Git');
  u.fire('touchstart', d, { pointerType: 'touch' }); u.run(TIP_PRESS_MS); u.fire('touchmove', d, { pointerType: 'touch' });
  assert.equal(u.fire('click', d).prevented, false);
});

test('Pin and Close column carry the styled tip too, with no native title', () => {
  for (const cls of ['c-pin', 'c-close']) {
    const t = new RegExp(`<button[^>]*class="[^"]*\\b${cls}\\b[^"]*"[^>]*>`).exec(HTML)?.[0] || '';
    assert.ok(!/\stitle=/.test(t), cls);
  }
  assert.match(/<button[^>]*c-close[^>]*>/.exec(HTML)[0], /data-tip="Close this column"/);
  assert.match(readFileSync(new URL('../public/conversation.js', import.meta.url), 'utf8'), /b\.dataset\.tip = tip;/, 'the pin sets its tip as data-tip');
});

test('the tip text is read when it is shown, so a button whose tip changes shows the current one', () => {
  const s = stage(), b = s.button('Git');
  b.dataset.tip = 'Git (2 merge questions waiting)';
  s.fire('focusin', b);
  assert.equal(s.el.textContent, 'Git (2 merge questions waiting)');
});

// ---------- the one side panel ----------
test('the side panel holds the Board or Git, never both; a second click on the same one closes it', () => {
  assert.deepEqual(PANELS, ['board', 'git']);
  assert.equal(togglePanel(null, 'git'), 'git');
  assert.equal(togglePanel('git', 'board'), 'board', 'opening one replaces the other');
  assert.equal(togglePanel('board', 'board'), null);
  assert.equal(togglePanel('git', 'git'), null);
  assert.equal(togglePanel('board', 'nonsense'), null);
  assert.equal(normalizePanel('board'), 'board'); assert.equal(normalizePanel('x'), null); assert.equal(normalizePanel(undefined), null);
  for (const p of [null, 'board', 'git']) {
    const h = panelHidden(p);
    assert.ok(h.board || h.git, `${p}: never both open`);
    assert.equal(h.board && h.git, p === null);
  }
});

// ---------- the Git button's count ----------
test('only questions the merge pass accepts turn the Git button red', () => {
  const card = (...texts) => ({ open: texts.map((text, i) => ({ i, text })) });
  const cards = [card('Merge PR #74 now?', 'Which colour?'), card('May I merge #75?'), card('Merge #76 once CI is green?', 'Merge PRs 77 and 78?', 'Close PR #79 instead of merging it?')];
  assert.equal(mergeQuestionCount(cards), 2);
  assert.equal(mergeQuestionCount([]), 0); assert.equal(mergeQuestionCount(undefined), 0);
  assert.equal(mergeQuestionCount([card('Which colour?')]), 0);
  assert.equal(fromMergePass, mergeQuestion, 'the page and the merge pass use the same rule');
});

// ---------- the page ----------
test('the header buttons are icon-only with a tip label, no native title, and the Git button has its badge', () => {
  const tag = id => new RegExp(`<(?:button|a)[^>]*id="${id}"[^>]*>`).exec(HTML)?.[0] || '';
  const labels = { 'phone-alerts': 'Phone notifications', 'open-git': 'Git', 'open-board': 'Board', 'all-projects': 'All decisions (new tab)' };
  for (const [id, label] of Object.entries(labels)) {
    const t = tag(id);
    assert.ok(t.includes(`data-tip="${label}"`) && t.includes(`aria-label="${label}"`), id);
    assert.ok(!/\stitle=/.test(t), `${id} has no native title`);
    assert.ok(t.includes('icon-only'), id);
  }
  for (const [cls, label] of [['c-retire', 'Hand off'], ['c-retire-finished', 'Retire']]) {
    const t = new RegExp(`<button[^>]*class="[^"]*\\b${cls}(?![\\w-])[^"]*"[^>]*>`).exec(HTML)?.[0] || '';
    assert.ok(t.includes(`data-tip="${label}"`) && t.includes(`aria-label="${label}"`) && t.includes('icon-only') && !/\stitle=/.test(t), cls);
  }
  assert.match(HTML, /id="open-git"[^>]*>.*id="git-badge" hidden/, 'the badge starts hidden');
  assert.doesNotMatch(HTML, /id="open-board"[^>]*>[^<]*<svg[^>]*><use[^>]*\/><\/svg>Board/, 'no word beside the Board icon');
  const asides = [...HTML.matchAll(/<aside[^>]*id="(board|git)"[^>]*>/g)].map(m => m[0]);
  assert.equal(asides.length, 2);
  assert.ok(asides.every(a => /\shidden[\s>]/.test(a)), 'both start hidden');
});
