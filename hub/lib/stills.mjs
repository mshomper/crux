// take_stills (decision 87 A): the hub drives the installed Microsoft Edge, headless, through its DevTools protocol (Node's built-in
// WebSocket, no package) and returns PNGs of a page on this PC. Only http://127.0.0.1 or http://localhost, never the live hub's ports.
// The browser has a throwaway profile and is closed (and the profile deleted) after every call. At most 8 shots and 60 s per call.
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { stopTree } from './relaunch.mjs';

export const MAX_SHOTS = 8, MAX_STEPS = 20, TOTAL_MS = 60000, WAIT_MS = 8000, LIVE_PORTS = [4747, 4748];
export const VIEWS = { desktop: { width: 1280, height: 860, mobile: false, scale: 1 }, phone: { width: 390, height: 844, mobile: true, scale: 2 } };
const sleep = ms => new Promise(r => setTimeout(r, ms));

const word = z.string().min(1).max(200);
const step = z.discriminatedUnion('do', [
  z.object({ do: z.literal('click'), selector: word.optional(), label: word.optional() }),
  z.object({ do: z.literal('type'), selector: word, text: z.string().max(200) }),
  z.object({ do: z.literal('wait'), selector: word.optional(), text: word.optional() }),
  z.object({ do: z.literal('scroll'), selector: word.optional(), to: z.enum(['top', 'bottom']).optional() })
]);
export const shotSchema = z.object({
  name: z.string().max(80).optional().describe('A short caption for the picture.'),
  width: z.enum(['desktop', 'phone']).describe('desktop is 1280 px wide; phone is 390 px wide with touch.'),
  scheme: z.enum(['dark', 'light']).optional(),
  steps: z.array(step).max(MAX_STEPS).optional().default([]).describe('Done in order after the page loads: click (a selector or the visible label or tip of a button), type (into a selector), wait (for a selector or some text), scroll (a selector into view, or the page or selector to top or bottom).')
});

// The address: a page on this PC, http only, and not the live hub (4747) or its phone port (4748). Throws a plain reason.
export function checkUrl(raw) {
  let u; try { u = new URL(String(raw)); } catch { throw new Error('That is not a web address.'); }
  if (u.protocol !== 'http:' || !['127.0.0.1', 'localhost'].includes(u.hostname) || u.username || u.password) throw new Error('Stills are taken only of pages at http://127.0.0.1 or http://localhost on this PC.');
  const port = Number(u.port || 80);
  if (LIVE_PORTS.includes(port)) throw new Error(`Port ${port} is the live hub. Take stills of a test hub or another app on a different port.`);
  return u.href;
}

// The shots: 1 to 8, each shaped as shotSchema says, each step with what it needs. Returns the cleaned list or throws a plain reason.
export function checkShots(shots) {
  if (!Array.isArray(shots) || !shots.length) throw new Error('Give at least one shot.');
  if (shots.length > MAX_SHOTS) throw new Error(`At most ${MAX_SHOTS} shots in one call; you gave ${shots.length}.`);
  return shots.map((s, i) => {
    const r = shotSchema.safeParse(s);
    if (!r.success) throw new Error(`Shot ${i + 1}: ${r.error.issues[0].path.join('.') || 'it'} ${r.error.issues[0].message}`);
    r.data.steps.forEach((st, k) => {
      const where = `Shot ${i + 1}, step ${k + 1}`;
      if (st.do === 'click' && !st.selector === !st.label) throw new Error(`${where}: click needs either a selector or a label.`);
      if (st.do === 'wait' && !st.selector === !st.text) throw new Error(`${where}: wait needs either a selector or some text.`);
    });
    return r.data;
  });
}

// ---------- what the page is asked to do (all values go in as JSON, never spliced into code) ----------
const J = JSON.stringify;
const findEl = (selector, label) => `(${J(selector || null)} ? document.querySelector(${J(selector || null)}) : [...document.querySelectorAll('button,a,[role=button],summary,label,input[type=button],input[type=submit]')].find(e => [e.textContent, e.getAttribute('aria-label'), e.getAttribute('title'), e.dataset.tip].some(s => s && s.trim().toLowerCase() === ${J(String(label || '').toLowerCase())})))`;
export const exprs = {
  click: st => `(() => { const el = ${findEl(st.selector, st.label)}; if (!el) return false; el.scrollIntoView({ block: 'center' }); el.click(); return true; })()`,
  type: st => `(() => { const el = document.querySelector(${J(st.selector)}); if (!el) return false; el.focus(); const set = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value')?.set; set ? set.call(el, ${J(st.text)}) : (el.value = ${J(st.text)}); el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`,
  wait: st => (st.selector ? `!!document.querySelector(${J(st.selector)})` : `document.body.innerText.includes(${J(st.text)})`),
  scroll: st => `(() => { const el = ${st.selector ? `document.querySelector(${J(st.selector)})` : 'document.scrollingElement'}; if (!el) return false; ${st.to ? `el.scrollTop = ${st.to === 'top' ? 0 : 'el.scrollHeight'}` : 'el.scrollIntoView({ block: "center" })'}; return true; })()`
};
const goal = st => (st.selector ? `"${st.selector}"` : st.label ? `"${st.label}"` : st.text ? `the text "${st.text}"` : 'the page');

// Shots one after the other on one page: each loads the address fresh, does its steps, and takes the picture.
// page: { view(v), goto(url), eval(expr), shot() -> Buffer }. check(): throws when the time is up.
export async function runShots(page, url, shots, check = () => { }) {
  const out = [];
  // Where the page is now: an error page means nothing answered; a link that led off this PC, or to the live hub, ends the call.
  const stay = async () => {
    const here = String(await page.eval('location.href'));
    if (here.startsWith('chrome-error:')) throw new Error('Nothing answered at that address. Is the app running?');
    if (/^(https?|file|ftp):/.test(here)) checkUrl(here);
  };
  for (const [i, s] of shots.entries()) {
    check();
    await page.view({ ...VIEWS[s.width], scheme: s.scheme || '' });
    await page.goto(url);
    await stay();
    for (const [k, st] of s.steps.entries()) {
      check();
      const where = `Shot ${i + 1}, step ${k + 1}`;
      if (st.do === 'wait') {
        const until = Date.now() + WAIT_MS;
        while (!(await page.eval(exprs.wait(st)))) { check(); if (Date.now() > until) throw new Error(`${where}: ${goal(st)} did not show up within ${WAIT_MS / 1000} s.`); await sleep(150); }
      } else if (!(await page.eval(exprs[st.do](st)))) throw new Error(`${where}: nothing on the page matches ${goal(st)}.`);
      await sleep(400);
      await stay();
    }
    out.push({ png: await page.shot(), name: s.name || `${s.width} ${i + 1}` });
  }
  return out;
}

// ---------- Edge ----------
export function findEdge(env = process.env, exists = existsSync) {
  const list = [env.CRUX_EDGE, 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe'];
  return list.find(f => f && exists(f)) || null;
}

// Starts Edge headless with its own empty profile and returns { page(), close() }. Edge picks a free debugging port and writes it to
// the profile folder; close() stops Edge and everything it started, then deletes the profile.
export async function launchEdge({ find = findEdge, spawnFn = spawn } = {}) {
  const exe = find();
  if (!exe) throw new Error('Microsoft Edge was not found on this PC, so no stills can be taken.');
  const dir = mkdtempSync(join(tmpdir(), 'crux-stills-'));
  const child = spawnFn(exe, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${dir}`, '--no-first-run', '--no-default-browser-check', '--disable-gpu', 'about:blank'], { stdio: 'ignore', windowsHide: true });
  let ws;
  const close = async () => {
    try { ws?.close(); } catch { }
    if (child.pid) await stopTree(child.pid);
    await sleep(300);
    rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
  };
  try {
    let port;
    for (let i = 0; i < 60 && !port; i++) { try { port = Number(readFileSync(join(dir, 'DevToolsActivePort'), 'utf8').split(/\r?\n/)[0]); } catch { await sleep(250); } }
    if (!port) throw new Error('Edge did not start.');
    const tab = await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' })).json();
    ws = new WebSocket(tab.webSocketDebuggerUrl);
    await new Promise((res, rej) => { ws.addEventListener('open', res); ws.addEventListener('error', () => rej(new Error('Edge would not connect.'))); });
    let id = 0; const waiting = new Map();
    ws.addEventListener('message', e => { const m = JSON.parse(e.data); const w = waiting.get(m.id); if (w) { waiting.delete(m.id); m.error ? w.rej(new Error(m.error.message)) : w.res(m.result); } });
    const send = (method, params = {}) => new Promise((res, rej) => { const n = ++id; waiting.set(n, { res, rej }); ws.send(JSON.stringify({ id: n, method, params })); setTimeout(() => { if (waiting.delete(n)) rej(new Error(`Edge did not answer ${method}.`)); }, 15000).unref?.(); });
    const page = {
      async view({ width, height, mobile, scale, scheme }) {
        await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: scale, mobile });
        await send('Emulation.setTouchEmulationEnabled', { enabled: mobile });
        await send('Emulation.setEmulatedMedia', { features: scheme ? [{ name: 'prefers-color-scheme', value: scheme }] : [] });
      },
      async goto(url) {
        await send('Page.navigate', { url });
        for (let i = 0; i < 60; i++) { await sleep(250); if (await page.eval('document.readyState') === 'complete') break; }
        await sleep(2500);   // pages with an opening animation (the hub's own) have settled by now
      },
      async eval(expression) {
        const r = await send('Runtime.evaluate', { expression, returnByValue: true });
        if (r.exceptionDetails) throw new Error('The page raised an error while doing a step.');
        return r.result?.value;
      },
      async shot() { return Buffer.from((await send('Page.captureScreenshot', { format: 'png' })).data, 'base64'); }
    };
    return { page, close };
  } catch (e) { await close(); throw e; }
}

// One call: the address and the shots are checked first (a plain reason when refused), then Edge runs them within the time limit.
// Returns [{ png: Buffer, name }]. launch: tests give a fake browser ({ page, close }).
export async function takeStills({ url, shots, launch = launchEdge, ms = TOTAL_MS }) {
  const address = checkUrl(url), list = checkShots(shots);
  const end = Date.now() + ms;
  const check = () => { if (Date.now() > end) throw new Error(`Taking the stills took longer than ${ms / 1000} s, so it was stopped.`); };
  let browser, timer, stopped = false;
  const work = (async () => {
    const b = await launch();
    if (stopped) { await b.close(); throw new Error('Stopped.'); }
    browser = b;
    return runShots(b.page, address, list, check);
  })();
  const limit = new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(`Taking the stills took longer than ${ms / 1000} s, so it was stopped.`)), ms); });
  try { return await Promise.race([work, limit]); }
  finally {
    stopped = true; clearTimeout(timer);
    await Promise.race([work.catch(() => { }), sleep(3000)]);
    await browser?.close();
  }
}
