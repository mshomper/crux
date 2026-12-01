// The styled hover label for icon-only buttons (plan Phase B). One element for the whole page; any element with data-tip gets it.
//   - mouse: after 250 ms of hovering; keyboard: at once on focus; touch: on a 450 ms long-press (the press then does not click).
//   - under the button, kept inside the window; motion under 300 ms, none under Reduce Motion (tip.css).
// The label text is read when it is shown, so a button whose tip changes (the bell) always shows its current one.
export const TIP_HOVER_MS = 250, TIP_PRESS_MS = 450, TIP_TOUCH_HIDE_MS = 900, TIP_CLICK_GUARD_MS = 400, TIP_GAP = 6, TIP_EDGE = 6;

// Where the tip goes: centred under the button, clamped inside the window; above the button when there is no room below.
// rect: the button's box; width, height: the tip's; vw, vh: the window's.
export function placeTip({ rect, width, height, vw, vh }) {
  const room = vw - width - TIP_EDGE;
  const left = Math.max(TIP_EDGE, Math.min(room, rect.left + rect.width / 2 - width / 2));
  let top = rect.bottom + TIP_GAP;
  if (top + height > vh - TIP_EDGE) top = Math.max(TIP_EDGE, rect.top - TIP_GAP - height);
  return { left, top };
}

export class HudTip {
  // doc: the document. timers: { setTimeout, clearTimeout } (tests pass their own).
  constructor({ doc = document, win = window, timers = { setTimeout: (f, ms) => win.setTimeout(f, ms), clearTimeout: t => win.clearTimeout(t) } } = {}) {
    Object.assign(this, { doc, win, timers });
    this.el = doc.createElement('div');
    this.el.className = 'hud-tip'; this.el.setAttribute('role', 'tooltip'); this.el.setAttribute('aria-hidden', 'true');
    doc.body.append(this.el);
    this.timer = null; this.target = null; this.pressed = false;
    const on = (ev, fn, opts) => doc.addEventListener(ev, fn, opts);
    const tipOf = e => e.target?.closest?.('[data-tip]') || null;
    on('pointerover', e => { if (e.pointerType !== 'mouse') return; const t = tipOf(e); if (t) this.later(t, TIP_HOVER_MS); });
    on('pointerout', e => { if (e.pointerType === 'mouse' && tipOf(e)) this.hide(); });
    // Keyboard: shown at once, but not when the focus came from a click.
    on('focusin', e => { const t = tipOf(e); if (t && t.matches?.(':focus-visible')) this.show(t); });
    on('focusout', () => this.hide());
    on('pointerdown', e => { if (e.pointerType === 'mouse') this.hide(); });
    // A new touch always starts clean: a long-press that was never followed by a click (a context menu, a finger that moved) must not
    // swallow the next real tap.
    on('touchstart', e => { this.dropPress(); const t = tipOf(e); if (t) this.later(t, TIP_PRESS_MS, true); }, { passive: true });
    for (const ev of ['touchmove', 'touchcancel']) on(ev, () => { this.hide(); this.dropPress(); }, { passive: true });
    on('touchend', () => {
      if (this.el.classList.contains('on')) this.timer = timers.setTimeout(() => this.hide(), TIP_TOUCH_HIDE_MS); else this.clear();
      // The click that follows a long-press comes right after the finger lifts; if none has by then, none is coming.
      if (this.pressed) { this.guard = timers.setTimeout(() => { this.guard = null; this.pressed = false; }, TIP_CLICK_GUARD_MS); }
    }, { passive: true });
    // A long-press that showed the tip is not also a tap on the button.
    on('click', e => { if (this.pressed && tipOf(e)) { e.preventDefault(); e.stopPropagation(); } this.dropPress(); }, true);
    on('keydown', e => { if (e.key === 'Escape') this.hide(); });
    on('scroll', () => this.hide(), true);
    win.addEventListener('blur', () => this.hide());
  }
  clear() { if (this.timer) { this.timers.clearTimeout(this.timer); this.timer = null; } }
  dropPress() { this.pressed = false; if (this.guard) { this.timers.clearTimeout(this.guard); this.guard = null; } }
  later(target, ms, press = false) { this.clear(); this.timer = this.timers.setTimeout(() => { this.timer = null; this.show(target); this.pressed = press; }, ms); }
  show(target) {
    this.clear();
    const text = target.dataset?.tip;
    if (!text) return;
    this.target = target;
    this.el.textContent = text;
    this.el.classList.add('on');   // shown first so it has a size to place
    const r = target.getBoundingClientRect();
    const { left, top } = placeTip({ rect: r, width: this.el.offsetWidth, height: this.el.offsetHeight, vw: this.doc.documentElement.clientWidth || this.win.innerWidth, vh: this.win.innerHeight });
    this.el.style.left = `${left}px`; this.el.style.top = `${top}px`;
  }
  hide() { this.clear(); this.target = null; this.el.classList.remove('on'); }
}
