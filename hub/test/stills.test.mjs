// take_stills (decision 87 A): address refusal, shot checks and caps, the steps, cleanup, and the tool itself. Edge is faked: no browser runs here.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, existsSync, rmSync, readdirSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { makeTmp } from './helpers/tmp.mjs';
import { Agent } from '../lib/agent.mjs';
import { Hub } from '../lib/hub.mjs';
import { Memory } from '../lib/memory.mjs';
import { cruxTools, cruxToolNames } from '../lib/tools.mjs';
import { checkUrl, checkShots, runShots, takeStills, findEdge, launchEdge, guardRequest, retryContext, sweepStills, exprs, MAX_SHOTS, TOTAL_MS, VIEWS } from '../lib/stills.mjs';

Agent.prototype.start = function () { this.inbox = { items: [], push(x) { this.items.push(x); } }; this.q = { stub: true }; };
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const sleep = ms => new Promise(r => setTimeout(r, ms));

// A fake page that records what it was asked, and a fake browser around it that counts closes.
function fakePage({ here = 'http://localhost:4802/', found = true, onGoto } = {}) {
  const calls = [];
  const page = {
    calls,
    async view(v) { calls.push(['view', v]); },
    async goto(u) { calls.push(['goto', u]); await onGoto?.(); },
    async eval(expr) { calls.push(['eval', expr]); return expr === 'location.href' ? here : found; },
    async shot() { calls.push(['shot']); return PNG; }
  };
  return page;
}
const fakeBrowser = (page = fakePage()) => { const b = { page, closed: 0, async close() { b.closed++; } }; return b; };
const desktop = (steps = []) => ({ width: 'desktop', steps });

test('addresses: only http://127.0.0.1 or http://localhost, never port 4747 or 4748', () => {
  for (const ok of ['http://127.0.0.1:4802/', 'http://localhost:3000/a?b=1', 'http://localhost/', 'http://127.0.0.1:4749']) assert.ok(checkUrl(ok).startsWith('http://'), ok);
  for (const port of [4747, 4748]) for (const host of ['127.0.0.1', 'localhost']) assert.throws(() => checkUrl(`http://${host}:${port}/`), /live hub/, `${host}:${port}`);
  for (const bad of ['https://localhost:3000/', 'http://example.com/', 'http://localhost.evil.com:3000/', 'http://127.0.0.1@evil.com/', 'http://user:pw@localhost:3000/', 'http://[::1]:3000/', 'http://192.168.1.5:3000/', 'file:///C:/x.html', 'ftp://localhost/', 'javascript:alert(1)'])
    assert.throws(() => checkUrl(bad), /only of pages at http:\/\/127\.0\.0\.1 or http:\/\/localhost/, bad);
  assert.throws(() => checkUrl('not a url'), /not a web address/); assert.throws(() => checkUrl(undefined), /not a web address/);
});

test('shots: 1 to 8, a width, steps that make sense; plain reasons otherwise', () => {
  assert.deepEqual(checkShots([{ width: 'phone' }])[0], { width: 'phone', steps: [] });
  assert.equal(checkShots(Array.from({ length: MAX_SHOTS }, () => ({ width: 'desktop' }))).length, 8);
  assert.throws(() => checkShots([]), /at least one/); assert.throws(() => checkShots('x'), /at least one/);
  assert.throws(() => checkShots(Array.from({ length: 9 }, () => ({ width: 'desktop' }))), /At most 8 shots/);
  assert.throws(() => checkShots([{ width: 'tablet' }]), /Shot 1: width/);
  assert.throws(() => checkShots([{ width: 'desktop', scheme: 'sepia' }]), /Shot 1: scheme/);
  assert.throws(() => checkShots([{ width: 'desktop' }, { width: 'desktop', steps: Array.from({ length: 21 }, () => ({ do: 'scroll' })) }]), /Shot 2: steps/);
  assert.throws(() => checkShots([{ width: 'desktop', steps: [{ do: 'click' }] }]), /Shot 1, step 1: click needs either a selector or a label/);
  assert.throws(() => checkShots([{ width: 'desktop', steps: [{ do: 'click', selector: 'a', label: 'b' }] }]), /click needs either/);
  assert.throws(() => checkShots([{ width: 'desktop', steps: [{ do: 'wait' }] }]), /wait needs either a selector or some text/);
  assert.throws(() => checkShots([{ width: 'desktop', steps: [{ do: 'type', selector: 'input' }] }]), /Shot 1: steps/);
  assert.throws(() => checkShots([{ width: 'desktop', steps: [{ do: 'drag' }] }]), /Shot 1: steps/);
  assert.throws(() => checkShots([{ width: 'desktop', steps: [{ do: 'click', selector: 'x'.repeat(201) }] }]), /Shot 1: steps/);
});

test('a shot loads the address fresh at its width and scheme, does its steps in order, and returns the picture', async () => {
  const page = fakePage();
  const out = await runShots(page, 'http://localhost:4802/', checkShots([
    { name: 'Filtered', width: 'desktop', scheme: 'light', steps: [{ do: 'click', label: 'Git' }, { do: 'wait', selector: '#git .row' }, { do: 'type', selector: 'input', text: 'gain' }, { do: 'scroll', to: 'bottom' }] },
    { width: 'phone' }]));
  assert.deepEqual(out.map(o => [o.name, o.png === PNG]), [['Filtered', true], ['phone 2', true]]);
  const kinds = page.calls.map(c => c[0] === 'eval' && c[1] === 'location.href' ? 'at' : c[0]);
  assert.deepEqual(kinds, ['view', 'goto', 'at', 'eval', 'at', 'eval', 'at', 'eval', 'at', 'eval', 'at', 'shot', 'view', 'goto', 'at', 'shot']);
  assert.deepEqual(page.calls[0][1], { ...VIEWS.desktop, scheme: 'light' }); assert.deepEqual(page.calls.find((c, i) => c[0] === 'view' && i > 0)[1], { ...VIEWS.phone, scheme: '' });
  assert.equal(VIEWS.phone.width, 390); assert.equal(VIEWS.phone.mobile, true);
});

test('what a step asks the page: values go in as JSON text, never as code', () => {
  const evil = 'a"]; alert(1); //';
  const click = exprs.click({ do: 'click', selector: evil }), wait = exprs.wait({ do: 'wait', text: evil }), type = exprs.type({ do: 'type', selector: 'input', text: evil });
  for (const e of [click, wait, type]) { assert.ok(e.includes(JSON.stringify(evil)), 'quoted as one string'); assert.doesNotThrow(() => new Function(`return ${e}`)); }
  assert.match(exprs.click({ do: 'click', label: 'Git' }), /"git"/);
  assert.match(exprs.scroll({ do: 'scroll', to: 'top' }), /scrollTop = 0/); assert.match(exprs.scroll({ do: 'scroll', selector: '#x' }), /scrollIntoView/);
});

test('a step that finds nothing, a wait that never ends, or a page that wanders off ends the call with a plain reason', async () => {
  await assert.rejects(() => runShots(fakePage({ found: false }), 'http://localhost:4802/', checkShots([{ width: 'desktop', steps: [{ do: 'click', label: 'Nope' }] }])), /Shot 1, step 1: nothing on the page matches "Nope"/);
  let n = 0;
  await assert.rejects(() => runShots(fakePage({ found: false }), 'http://localhost:4802/', checkShots([{ width: 'desktop', steps: [{ do: 'wait', text: 'Ready' }] }]), () => { if (++n > 3) throw new Error('time is up'); }), /time is up/);
  await assert.rejects(() => runShots(fakePage({ here: 'https://example.com/' }), 'http://localhost:4802/', checkShots([{ width: 'desktop' }])), /only of pages at http/);
  await assert.rejects(() => runShots(fakePage({ here: 'http://localhost:4747/' }), 'http://localhost:4802/', checkShots([{ width: 'desktop' }])), /live hub/);
  await assert.rejects(() => runShots(fakePage({ here: 'chrome-error://chromewebdata/' }), 'http://localhost:4802/', checkShots([{ width: 'desktop' }])), /Nothing answered/);
});

test('the browser is closed after every call: on success, on a refused step and on the time limit; nothing is launched for a refused address or too many shots', async () => {
  const ok = fakeBrowser();
  const out = await takeStills({ url: 'http://localhost:4802/', shots: [desktop()], launch: async () => ok });
  assert.deepEqual([out.shots.length, out.note], [1, null]); assert.equal(ok.closed, 1);
  const bad = fakeBrowser(fakePage({ found: false }));
  await assert.rejects(() => takeStills({ url: 'http://localhost:4802/', shots: [desktop([{ do: 'click', selector: '#x' }])], launch: async () => bad }), /nothing on the page matches/);
  assert.equal(bad.closed, 1);
  let launched = 0;
  const launch = async () => { launched++; return fakeBrowser(); };
  await assert.rejects(() => takeStills({ url: 'http://localhost:4747/', shots: [desktop()], launch }), /live hub/);
  await assert.rejects(() => takeStills({ url: 'http://localhost:4802/', shots: Array.from({ length: 9 }, () => desktop()), launch }), /At most 8/);
  assert.equal(launched, 0);
  // the 60 s limit (here 80 ms): a page that never loads, with nothing taken yet, is an error
  const slow = fakeBrowser(fakePage({ onGoto: () => sleep(2000) }));
  const t0 = Date.now();
  await assert.rejects(() => takeStills({ url: 'http://localhost:4802/', shots: [desktop()], launch: async () => slow, ms: 80 }), /took longer than 0\.08 s/);
  assert.ok(Date.now() - t0 < 4500); assert.equal(slow.closed, 1);
  // the limit after some pictures: those come back, with the reason
  let loads = 0;
  const half = fakeBrowser(fakePage({ onGoto: () => (++loads === 2 ? sleep(2000) : undefined) }));
  const part = await takeStills({ url: 'http://localhost:4802/', shots: [desktop(), desktop(), desktop()], launch: async () => half, ms: 700 });
  assert.equal(part.shots.length, 1); assert.match(part.note, /took longer than 0\.7 s/); assert.equal(half.closed, 1);
  // a browser that only finishes starting after the limit is closed too, not left running
  const late = fakeBrowser();
  await assert.rejects(() => takeStills({ url: 'http://localhost:4802/', shots: [desktop()], launch: async () => { await sleep(200); return late; }, ms: 50 }), /took longer/);
  await sleep(300); assert.equal(late.closed, 1);
  assert.equal(TOTAL_MS, 60000);
});

test('Edge: found by path (or CRUX_EDGE); a PC without it gets a plain reason and nothing is started', async () => {
  assert.equal(findEdge({}, f => /Program Files \(x86\)/.test(f)), 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe');
  assert.equal(findEdge({ CRUX_EDGE: 'D:/edge.exe' }, f => f === 'D:/edge.exe'), 'D:/edge.exe');
  assert.equal(findEdge({}, () => false), null);
  const folder = makeTmp('crux-edge-folder-');
  assert.notEqual(findEdge({ CRUX_EDGE: folder }), folder, 'a folder is not Edge');
  assert.notEqual(findEdge({ CRUX_EDGE: join(folder, 'missing.exe') }), join(folder, 'missing.exe'));
  let spawned = 0;
  await assert.rejects(() => launchEdge({ find: () => null, spawnFn: () => { spawned++; } }), /Microsoft Edge was not found/);
  assert.equal(spawned, 0);
});

test('an Edge that cannot start rejects with a plain reason instead of an unhandled error; its folder is removed, or left and logged', async () => {
  const seen = [];
  const failing = (code = 'ENOENT') => (exe, args, opts) => { const ee = new EventEmitter(); seen.push({ exe, args, opts }); setImmediate(() => ee.emit('error', Object.assign(new Error(`spawn ${exe} ${code}`), { code }))); return ee; };
  await assert.rejects(() => launchEdge({ find: () => 'C:/edge.exe', spawnFn: failing() }), /^Error: Microsoft Edge could not be started \(ENOENT\)\.$/);
  const args = seen[0].args;
  assert.ok(args.includes('--headless=new') && args.includes('--remote-debugging-port=0'));
  for (const flag of ['--disable-background-networking', '--disable-component-update', '--disable-sync', '--no-pings']) assert.ok(args.includes(flag), flag);
  const profile = args.find(a => a.startsWith('--user-data-dir=')).slice('--user-data-dir='.length);
  assert.equal(seen[0].opts.stdio, 'ignore'); assert.ok(!existsSync(profile), 'the profile folder is gone after a failed start');
  // Edge that closes by itself
  await assert.rejects(() => launchEdge({ find: () => 'C:/edge.exe', spawnFn: () => { const ee = new EventEmitter(); setImmediate(() => ee.emit('exit', 1)); return ee; } }), /closed by itself/);
  // a folder that cannot be deleted does not change the answer: the reason is the start failure, and the folder is logged
  const logged = [], keep = console.error; console.error = (...a) => logged.push(a.join(' '));
  try { await assert.rejects(() => launchEdge({ find: () => 'C:/edge.exe', spawnFn: failing('EACCES'), remove: () => { throw Object.assign(new Error('busy'), { code: 'EBUSY' }); } }), /could not be started \(EACCES\)/); }
  finally { console.error = keep; }
  assert.equal(logged.length, 1); assert.match(logged[0], /could not delete .*crux-stills-.*EBUSY.*next hub start/);
  const left = logged[0].match(/could not delete (.*?) \(/)[1]; assert.ok(existsSync(left)); rmSync(left, { recursive: true, force: true });
});

test('Edge is never asked for a page that is not allowed: the live hub, this hub and the internet fail before a byte is sent', async () => {
  const sent = [];
  const send = async (method, params) => { sent.push([method, params]); };
  const ask = (url, blocked) => guardRequest(send, { requestId: `r${sent.length}`, request: { url } }, blocked);
  await ask('http://localhost:4802/app');
  await ask('http://127.0.0.1:3000/');
  await ask('about:blank');
  await ask('http://localhost:4747/');
  await ask('http://127.0.0.1:4748/x');
  await ask('http://localhost:4802/', [4802]);
  await ask('https://example.com/');
  await ask('http://example.com/');
  await ask('http://localhost.evil.com:3000/');
  await ask('file:///C:/Users/x/secret.txt');
  await ask(undefined);
  assert.deepEqual(sent.map(s => s[0]), ['Fetch.continueRequest', 'Fetch.continueRequest', 'Fetch.continueRequest', ...Array(8).fill('Fetch.failRequest')]);
  assert.ok(sent.slice(3).every(s => s[1].errorReason === 'BlockedByClient')); assert.equal(sent[0][1].requestId, 'r0');
  assert.throws(() => checkUrl('http://localhost:4802/', [4802]), /hub that is taking these stills/);
  assert.ok(checkUrl('http://localhost:4803/', [4802]));
  await assert.rejects(() => runShots(fakePage({ here: 'http://localhost:4802/' }), 'http://localhost:4803/', checkShots([{ width: 'desktop' }]), undefined, [], [4802]), /taking these stills/, 'the backstop knows the hub\'s own port too');
});

test('a step that fails because the page lost its execution context is tried once more; other errors are not', async () => {
  let n = 0;
  assert.equal(await retryContext(async () => { if (++n === 1) throw new Error('Cannot find default execution context'); return 'ok'; }), 'ok'); assert.equal(n, 2);
  n = 0; await assert.rejects(() => retryContext(async () => { n++; throw new Error('Execution context was destroyed'); }), /Execution context/); assert.equal(n, 2, 'only once more');
  n = 0; await assert.rejects(() => retryContext(async () => { n++; throw new Error('The page raised an error while doing a step.'); }), /raised an error/); assert.equal(n, 1);
});

test('stale profile folders from an earlier run are swept at hub start: only crux-stills-* ones, only old ones', () => {
  const tmp = makeTmp('crux-sweep-');
  for (const n of ['crux-stills-old', 'crux-stills-new', 'other-old']) mkdirSync(join(tmp, n));
  const old = new Date(Date.now() - 2 * 3600e3);
  for (const n of ['crux-stills-old', 'other-old']) utimesSync(join(tmp, n), old, old);
  assert.equal(sweepStills({ tmp }), 1);
  assert.deepEqual(readdirSync(tmp).sort(), ['crux-stills-new', 'other-old']);
  assert.equal(sweepStills({ tmp: join(tmp, 'nope') }), 0);
});

// ---------- the hub and the tool ----------
function setup() {
  const root = makeTmp('crux-hub-stills-');
  const dir = join(root, 'proj');
  mkdirSync(join(dir, '.crux'), { recursive: true });
  const hub = new Hub({ projects: [dir], memory: new Memory(join(root, 'crux')), agentHome: join(root, 'home') });
  const p = hub.project('proj');
  return { hub, p, agent: hub.ensureOrchestrator(p) };
}

test('the stills are posted like post_visual pictures, their ids come back ending in .png, and each call is logged', async () => {
  const { hub, p, agent } = setup();
  const seen = [];
  hub.ownPorts = [4802]; hub.stillsRunner = async a => { seen.push(a); return { shots: [{ png: PNG, name: 'Git panel, desktop' }, { png: Buffer.concat([PNG, Buffer.from([0])]), name: 'Phone' }], note: 'Stopped by the limit.' }; };
  const { ids, note } = await hub.takeStills(p, agent, { url: 'http://localhost:4803/', shots: [desktop(), { width: 'phone' }] });
  assert.equal(note, 'Stopped by the limit.'); assert.deepEqual(seen[0].blocked, [4802], 'the hub\'s own ports are passed on');
  assert.equal(p.log.ofType('stills_call').at(-1).note, 'Stopped by the limit.');
  assert.equal(ids.length, 2); assert.ok(ids.every(i => /^[0-9a-f]{32}\.png$/.test(i) && p.attachments.has(i)));
  const vis = p.log.ofType('visual');
  assert.deepEqual(vis.map(v => [v.visual, v.kind, v.caption, v.from]), [[ids[0], 'image', 'Git panel, desktop', agent.name], [ids[1], 'image', 'Phone', agent.name]]);
  const call = p.log.ofType('stills_call').at(-1);
  assert.deepEqual([call.ok, call.url, call.shots, call.ids, call.from], [true, 'http://localhost:4803/', 2, ids, agent.name]); assert.equal(typeof call.ms, 'number');
  hub.stillsRunner = async () => { throw new Error('Port 4747 is the live hub.'); };
  await assert.rejects(() => hub.takeStills(p, agent, { url: 'http://localhost:4747/', shots: [desktop()] }), /live hub/);
  const refused = p.log.ofType('stills_call').at(-1);
  assert.deepEqual([refused.ok, refused.error, refused.ids], [false, 'Port 4747 is the live hub.', []]);
});

test('take_stills is in every agent\'s tool list, and the tool answers a refusal in plain words', async () => {
  const { hub, p, agent } = setup();
  const worker = hub.startWorker(p, 'w1', 'task');
  for (const a of [agent, worker]) assert.ok(cruxToolNames(a).includes('mcp__crux__take_stills'), a.role);
  const tool = cruxTools(hub, p, worker).instance._registeredTools.take_stills;
  assert.ok(tool);
  const text = r => r.content[0].text;
  assert.match(text(await tool.handler({ url: 'http://localhost:4748/', shots: [desktop()] }, {})), /^No stills taken: Port 4748 is the live hub/);
  assert.match(text(await tool.handler({ url: 'https://example.com/', shots: [desktop()] }, {})), /^No stills taken: Stills are taken only of pages at http/);
  hub.stillsRunner = async () => ({ shots: [{ png: PNG, name: 'x' }], note: null });
  const r = text(await tool.handler({ url: 'http://localhost:4802/', shots: [desktop()] }, {}));
  assert.match(r, /^Posted 1 still: [0-9a-f]{32}\.png\. List them under visuals in post_summary\.$/);
  hub.stillsRunner = async () => ({ shots: [{ png: PNG, name: 'x' }], note: 'Taking the stills took longer than 60 s, so it was stopped.' });
  assert.match(text(await tool.handler({ url: 'http://localhost:4802/', shots: [desktop()] }, {})), /\.png\. Stopped early: Taking the stills took longer than 60 s/);
  assert.equal(tool.inputSchema.safeParse({ url: 'http://localhost:4802/', shots: Array.from({ length: 9 }, () => desktop()) }).success, false, 'the tool takes at most 8 shots');
});
