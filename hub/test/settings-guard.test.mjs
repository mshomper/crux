// The settings guard (plan Phase A): a data file that will not read is kept as it is, copied once per spell of damage, held at its last
// good value in memory, never written over, and shown (banner, phone notice, one line in each orchestrator thread). A repair by hand
// resumes writes by itself. Everything runs in temp folders; the real data files are never touched.
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, readdirSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeTmp } from './helpers/tmp.mjs';
import { readJson, writeJsonAtomic, jsonFile, damage, forgetJsonFiles, DamagedFileError, damageNote } from '../lib/safe-json.mjs';
import { HubSettings } from '../lib/settings.mjs';
import { Guard } from '../lib/guard.mjs';
import { Account } from '../lib/account.mjs';
import { Secrets, saveProjects, readHubConfig, saveDollarCap } from '../lib/setup.mjs';
import { ProviderKeys } from '../lib/offload.mjs';
import { Push } from '../lib/push.mjs';

beforeEach(() => forgetJsonFiles());

const copies = (dir, stem = 'settings', ext = '.json') => readdirSync(dir).filter(f => f.startsWith(`${stem}.damaged-`) && f.endsWith(ext));
const BROKEN = '{ "routePermissions": false, "lists": { oops ';
const fakeProtector = { protect: s => `sealed:${s}`, unprotect: s => String(s).replace(/^sealed:/, '') };
const KEY = 'sk-ant-api03-' + 'a1b2'.repeat(8);

// ---------- the helper itself ----------
test('readJson: missing and empty files are fine; unparseable or the wrong shape is damaged', t => {
  const dir = makeTmp('crux-sj-', t), f = join(dir, 'a.json');
  assert.deepEqual(readJson(f), { ok: true, value: undefined, damaged: false, missing: true });
  writeFileSync(f, '  \n'); assert.equal(readJson(f).ok, true); assert.equal(readJson(f).value, undefined);
  writeFileSync(f, '\uFEFF{"a":1}'); assert.deepEqual(readJson(f).value, { a: 1 }, 'a byte-order mark is not damage');
  writeFileSync(f, '{ "a": '); const bad = readJson(f); assert.deepEqual([bad.ok, bad.damaged, bad.value], [false, true, undefined]);
  writeFileSync(f, '[1]'); assert.equal(readJson(f, { kind: 'object' }).damaged, true); assert.match(readJson(f, { kind: 'object' }).error, /not a JSON object/);
  assert.equal(readJson(f, { kind: 'array' }).ok, true);
});

test('writeJsonAtomic writes through a temp file beside the target and leaves none behind', t => {
  const dir = makeTmp('crux-sj-', t), f = join(dir, 'sub', 'a.json');
  writeJsonAtomic(f, { a: 1 }, { newline: true });
  assert.equal(readFileSync(f, 'utf8'), '{\n  "a": 1\n}\n');
  assert.deepEqual(readdirSync(join(dir, 'sub')), ['a.json']);
  assert.throws(() => writeJsonAtomic(f, { a: 2 }, { onTmpWritten: () => { throw new Error('stop here'); } }), /stop here/);
  assert.deepEqual(readJson(f).value, { a: 1 }, 'a write that fails before the rename leaves the old file');
  assert.deepEqual(readdirSync(join(dir, 'sub')), ['a.json'], 'and cleans its temp file up');
});

test('an atomic write survives a killed process: the old file is whole, the new text sat in a temp file', t => {
  const dir = makeTmp('crux-sj-', t), f = join(dir, 'settings.json');
  writeFileSync(f, JSON.stringify({ trusted: ['a.example'], cap: 12 }));
  const r = spawnSync(process.execPath, [fileURLToPath(new URL('./helpers/kill-mid-write.mjs', import.meta.url)), f], { encoding: 'utf8' });
  assert.ok(r.status !== 0 && !/survived/.test(r.stdout), 'the child was killed before the rename');
  assert.deepEqual(readJson(f).value, { trusted: ['a.example'], cap: 12 }, 'the real file is exactly as it was');
  const left = readdirSync(dir).filter(n => n.endsWith('.tmp'));
  assert.equal(left.length, 1, 'only the temp file was left behind');
  assert.deepEqual(JSON.parse(readFileSync(join(dir, left[0]), 'utf8')), { changed: 'new value, never fully written' });
});

test('a damaged file is kept as it is, copied once per spell, held at its last good value, and writes are refused until it reads', t => {
  const dir = makeTmp('crux-sj-', t), f = join(dir, 'settings.json');
  writeFileSync(f, JSON.stringify({ a: 1 }));
  const heard = []; damage.subscribe(ev => heard.push(`${ev.kind}:${ev.name}`));
  const j = jsonFile(f, { kind: 'object' });
  assert.deepEqual(j.load(), { a: 1 });
  writeFileSync(f, BROKEN);   // it breaks while the hub runs
  assert.deepEqual(j.load(), { a: 1 }, 'the last good value stays in memory');
  for (let i = 0; i < 4; i++) j.load();   // read again and again: still one spell
  assert.equal(readFileSync(f, 'utf8'), BROKEN, 'the file itself is untouched');
  assert.equal(copies(dir).length, 1, 'one copy for the whole spell');
  assert.equal(readFileSync(join(dir, copies(dir)[0]), 'utf8'), BROKEN);
  assert.match(copies(dir)[0], /^settings\.damaged-\d{8}-\d{6}\.json$/);
  assert.deepEqual(heard, ['damaged:settings.json'], 'told once');
  assert.throws(() => j.write({ a: 2 }), e => e instanceof DamagedFileError && /settings\.json is damaged.*nothing was saved.*settings\.damaged-/.test(e.message));
  assert.equal(readFileSync(f, 'utf8'), BROKEN, 'a refused write leaves the file alone');
  // repaired by hand: writes resume by themselves, and the repair is told
  writeFileSync(f, JSON.stringify({ a: 1, b: 2 }));
  j.write({ a: 3 });
  assert.deepEqual(readJson(f).value, { a: 3 });
  assert.deepEqual(heard, ['damaged:settings.json', 'repaired:settings.json']);
  assert.equal(damage.list().length, 0, 'the banner list is empty again');
  // a second break is a second spell: a new copy and a new notice
  writeFileSync(f, '{ again');
  j.load();
  assert.equal(copies(dir).length, 2); assert.equal(heard.at(-1), 'damaged:settings.json');
});

test('a copy of exactly the same damaged bytes is reused after a restart, never piled up', t => {
  const dir = makeTmp('crux-sj-', t), f = join(dir, 'devices.json');
  writeFileSync(f, BROKEN);
  jsonFile(f).load();
  forgetJsonFiles();   // the hub restarts: a new process knows nothing of the first spell
  jsonFile(f).load();
  assert.equal(copies(dir, 'devices').length, 1);
});

test('a subscriber that starts late hears about a file that broke while the hub was starting', t => {
  const dir = makeTmp('crux-sj-', t), f = join(dir, 'x.json');
  writeFileSync(f, '{');
  jsonFile(f).load();
  const heard = []; damage.subscribe(ev => heard.push(ev));
  assert.equal(heard.length, 1); assert.equal(heard[0].kind, 'damaged'); assert.equal(heard[0].name, 'x.json');
  assert.match(damageNote(heard[0]), /x\.json.*will not read.*x\.damaged-/);
});

// ---------- each file ----------
test('settings.json: damaged at start keeps the file, runs on defaults, refuses every save; a repair by hand is adopted, not overwritten', t => {
  const dir = makeTmp('crux-sg-', t), f = join(dir, 'settings.json');
  writeFileSync(f, BROKEN);
  const s = new HubSettings({ dir });
  assert.equal(s.get('routePermissions'), true, 'defaults while it will not read');
  assert.throws(() => s.set({ permissionTimeoutSec: 60 }), /settings\.json is damaged/);
  assert.throws(() => s.setProject('C:/p', { permissionMode: 'auto' }), DamagedFileError);
  assert.throws(() => s.setLists({ sites: [] }), DamagedFileError);
  assert.equal(s.get('permissionTimeoutSec'), 300, 'a refused change does not reach memory either');
  assert.equal(s.project('C:/p'), null);
  assert.equal(readFileSync(f, 'utf8'), BROKEN); assert.equal(copies(dir).length, 1);
  // the repair: a person fixes the file (trusted lists and a project level inside)
  writeFileSync(f, JSON.stringify({ timeoutRaised: 64, routePermissions: false, projects: { 'c:/p': { permissionMode: 'auto' } }, lists: { sites: ['a.example'] } }));
  s.set({ idleFloorPct: 40 });
  assert.equal(s.get('routePermissions'), false, 'what the repaired file says is taken');
  assert.equal(s.project('C:/p').permissionMode, 'auto');
  const now = JSON.parse(readFileSync(f, 'utf8'));
  assert.deepEqual([now.idleFloorPct, now.routePermissions, now.projects['c:/p'].permissionMode, now.lists.sites], [40, false, 'auto', ['a.example']], 'nothing the repair brought back was lost');
});

test('settings.json: damaged while running keeps the settings in memory and refuses saves until it reads', t => {
  const dir = makeTmp('crux-sg-', t), f = join(dir, 'settings.json');
  const s = new HubSettings({ dir });
  s.set({ permissionTimeoutSec: 120 }); s.setProject('C:/p', { permissionMode: 'auto' });
  writeFileSync(f, '{ "perm');   // a crash or an editor leaves half a file
  assert.throws(() => s.set({ idleFloorPct: 10 }), DamagedFileError);
  assert.equal(s.get('permissionTimeoutSec'), 120); assert.equal(s.project('C:/p').permissionMode, 'auto');
  assert.equal(readFileSync(f, 'utf8'), '{ "perm');
  writeFileSync(f, JSON.stringify({ permissionTimeoutSec: 120, projects: { 'c:/p': { permissionMode: 'auto' } }, timeoutRaised: 64 }));
  assert.doesNotThrow(() => s.set({ idleFloorPct: 10 }));
  assert.equal(JSON.parse(readFileSync(f, 'utf8')).idleFloorPct, 10);
});

test('settings.json: a normal save is atomic and keeps every other key', t => {
  const dir = makeTmp('crux-sg-', t), f = join(dir, 'settings.json');
  writeFileSync(f, JSON.stringify({ timeoutRaised: 64, extra: { keep: true }, permissionTimeoutSec: 90 }));
  new HubSettings({ dir }).set({ idleFloorPct: 33 });
  const now = JSON.parse(readFileSync(f, 'utf8'));
  assert.deepEqual([now.extra, now.idleFloorPct, now.permissionTimeoutSec], [{ keep: true }, 33, 90]);
  assert.deepEqual(readdirSync(dir).sort(), ['settings.json', 'settings.last-good.json'], 'no temp file left, and the file as it was kept as the last good copy');
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'settings.last-good.json'), 'utf8')).extra, { keep: true });
});

test('devices.json: damaged keeps the file and every passkey in it, fails closed, and a pairing waits for the repair', t => {
  const dir = makeTmp('crux-gd-', t), f = join(dir, 'devices.json'), lines = [];
  const device = id => ({ id, tokenHash: 'h' + id, label: id, credential: { id: 'c' + id, publicKey: 'pk' } });
  writeFileSync(f, BROKEN);
  const g = new Guard({ dir, port: 4799, print: s => lines.push(s) });
  assert.equal(g.devices.length, 0, 'fails closed: no device counts as paired');
  assert.ok(lines.some(l => /devices\.json/.test(l) && /repaired by hand/.test(l)));
  g.devices.push(device('new'));
  assert.throws(() => g.save(), DamagedFileError);
  assert.equal(readFileSync(f, 'utf8'), BROKEN); assert.equal(copies(dir, 'devices').length, 1);
  // repaired by hand: the passkeys come back, and the device added since joins them
  writeFileSync(f, JSON.stringify({ version: 1, devices: [device('old1'), device('old2')], raises: { k: { purpose: 'project' } } }));
  g.save();
  const now = JSON.parse(readFileSync(f, 'utf8'));
  assert.deepEqual(now.devices.map(d => d.id).sort(), ['new', 'old1', 'old2']);
  assert.deepEqual(Object.keys(now.raises), ['k']);
});

test('account.json: a damaged choice is kept, reads as last good, and is not written over', t => {
  const dir = makeTmp('crux-ac-', t), f = join(dir, 'account.json');
  const a = new Account({ env: {}, secrets: new Secrets({ env: {}, file: join(dir, 's.json'), protector: fakeProtector }), file: f, platform: 'win32' });
  a.setMode('key'); assert.equal(a.mode, 'key');
  writeFileSync(f, '{"mode": ');
  assert.equal(a.mode, 'key', 'the last good choice holds while the file will not read');
  assert.throws(() => a.setMode('plan'), /account\.json is damaged/);
  assert.equal(readFileSync(f, 'utf8'), '{"mode": '); assert.equal(copies(dir, 'account').length, 1);
  writeFileSync(f, '{"mode":"plan"}'); a.setMode('key');
  assert.equal(readFileSync(f, 'utf8'), '{"mode":"key"}\n');
});

test('secrets.json: damaged is kept with its protected key; saving a key is refused, then works after the repair', t => {
  const dir = makeTmp('crux-sc-', t), f = join(dir, 'secrets.json');
  const s = new Secrets({ env: {}, file: f, protector: fakeProtector });
  s.save(KEY);
  const good = readFileSync(f, 'utf8');
  assert.equal(s.apiKey, KEY);
  writeFileSync(f, good.slice(0, 40));
  assert.equal(s.apiKey, KEY, 'the key already read stays usable from the last good copy');
  assert.throws(() => s.save('sk-ant-api03-' + 'z9y8'.repeat(8)), /secrets\.json is damaged/);
  assert.equal(readFileSync(f, 'utf8'), good.slice(0, 40)); assert.equal(copies(dir, 'secrets').length, 1);
  assert.ok(!readFileSync(join(dir, copies(dir, 'secrets')[0]), 'utf8').includes(KEY), 'the copy holds the protected text only');
  writeFileSync(f, good);
  s.save('sk-ant-api03-' + 'z9y8'.repeat(8));
  assert.equal(s.apiKey, 'sk-ant-api03-' + 'z9y8'.repeat(8));
});

test('provider-keys.json: a damaged file is never rewritten with only the new key, and the other keys come back after the repair', t => {
  const dir = makeTmp('crux-pk-', t), f = join(dir, 'provider-keys.json');
  const k = new ProviderKeys({ env: {}, file: f, protector: fakeProtector });
  k.save('openrouter', 'or-key-12345678');
  const good = readFileSync(f, 'utf8');
  writeFileSync(f, good.slice(0, 20));
  assert.throws(() => k.save('google', 'g-key-12345678'), /damaged, so nothing was changed.*provider-keys\.damaged-/);
  assert.throws(() => k.remove('openrouter'), /damaged, so nothing was changed/);
  assert.equal(readFileSync(f, 'utf8'), good.slice(0, 20)); assert.equal(copies(dir, 'provider-keys').length, 1);
  writeFileSync(f, good);
  k.save('google', 'g-key-12345678');
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(f, 'utf8'))).sort(), ['google', 'openrouter']);
});

test('hub.json: a damaged one is kept, never rewritten by the project list or the dollar limit, and resumes after the repair', t => {
  const dir = makeTmp('crux-hj-', t), f = join(dir, 'hub.json');
  const broken = '{ "projects": ["C:/a", "C:/b"], "defaults": { oops ';
  writeFileSync(f, broken);
  assert.deepEqual(readHubConfig(f), {});
  assert.throws(() => saveProjects(['C:/c'], f), DamagedFileError);
  assert.throws(() => saveDollarCap(10, f), /hub\.json could not be read.*dollar limit was not saved/);
  assert.equal(readFileSync(f, 'utf8'), broken); assert.equal(copies(dir, 'hub').length, 1);
  writeFileSync(f, JSON.stringify({ projects: ['C:/a', 'C:/b'], defaults: { worker: { model: 'sonnet' } } }));
  saveProjects(['C:/a', 'C:/b', 'C:/c'], f);
  assert.deepEqual(readHubConfig(f), { projects: ['C:/a', 'C:/b', 'C:/c'], defaults: { worker: { model: 'sonnet' } } });
});

test('notified-decisions.json: a damaged list is kept and not written over; what a repair brings back is not lost', t => {
  const dir = makeTmp('crux-nd-', t), f = join(dir, 'notified-decisions.json');
  mkdirSync(dir, { recursive: true });
  writeFileSync(f, '["crux:1", "crux:2"');
  const p = new Push({ dir, sender: async () => { } });
  p.decisionsSent.add('crux:9'); p.saveDecisions?.();
  assert.equal(readFileSync(f, 'utf8'), '["crux:1", "crux:2"', 'the half file is still exactly as it was');
  assert.equal(copies(dir, 'notified-decisions').length, 1);
  writeFileSync(f, '["crux:1","crux:2"]');
  p.decisionsSent.add('crux:10'); p.saveDecisions?.();
  assert.deepEqual(JSON.parse(readFileSync(f, 'utf8')).sort(), ['crux:1', 'crux:10', 'crux:2', 'crux:9']);
});

// ---------- advisor items (M066) ----------
test('each good write keeps the file as it was as <name>.last-good.json; a damaged start reads that copy read-only instead of defaults', t => {
  const dir = makeTmp('crux-lg-', t), f = join(dir, 'settings.json');
  const s = new HubSettings({ dir });
  s.setProject('C:/p', { paused: true }); s.set({ idleFloorPct: 20 });   // the second write keeps the first result as the copy
  const copy = join(dir, 'settings.last-good.json');
  assert.equal(JSON.parse(readFileSync(copy, 'utf8')).projects['c:/p'].paused, true);
  const before = readFileSync(copy, 'utf8');
  writeFileSync(f, '{ torn');   // the hub is restarted onto a damaged file
  forgetJsonFiles();
  const again = new HubSettings({ dir });
  assert.equal(again.project('C:/p').paused, true, 'the paused project stays paused, not back to defaults');
  assert.throws(() => again.set({ idleFloorPct: 5 }), DamagedFileError);
  assert.equal(readFileSync(copy, 'utf8'), before, 'the copy is read only');
  assert.equal(readFileSync(f, 'utf8'), '{ torn');
});

test('devices.json fails closed: no last-good stand-in is kept or read', t => {
  const dir = makeTmp('crux-lg-', t), f = join(dir, 'devices.json');
  const d = { id: 'a', tokenHash: 'h', label: 'a', credential: { id: 'c', publicKey: 'pk' } };
  const g = new Guard({ dir, port: 4799, print: () => { } });
  g.devices.push(d); g.save(); g.save();
  assert.ok(!readdirSync(dir).some(n => n.includes('last-good')));
  writeFileSync(f, '{ torn'); forgetJsonFiles();
  assert.equal(new Guard({ dir, port: 4799, print: () => { } }).devices.length, 0);
});

test('a damaged devices.json leaves Trusted projects alone and clears no raise; a healthy one still drops an unbacked project', async t => {
  const dir = makeTmp('crux-tr-', t), f = join(dir, 'devices.json');
  const mk = () => {
    const calls = [], proj = { name: 'p', dir: join(dir, 'p'), log: { ofType: () => [] } };
    return { calls, hub: { projects: new Map([['p', proj]]), permissionMode: () => 'trusted', setPermissionMode: (...a) => calls.push(a), notice: () => { } } };
  };
  const push = { send: async () => { } };
  const { dropUnbackedTrusted } = await import('../lib/guard.mjs');
  writeFileSync(f, '{ torn');
  const warnings = [], a = mk(), g = new Guard({ dir, port: 4799, print: () => { } });
  assert.deepEqual(dropUnbackedTrusted({ hub: a.hub, guard: g, push, warn: w => warnings.push(w) }), []);
  assert.equal(a.calls.length, 0, 'no project was lowered');
  assert.match(warnings[0], /devices\.json is damaged/);
  assert.equal(readFileSync(f, 'utf8'), '{ torn');
  writeFileSync(f, JSON.stringify({ version: 1, devices: [], raises: {} }));
  const b = mk();
  assert.deepEqual(dropUnbackedTrusted({ hub: b.hub, guard: g, push }), ['p']);
  assert.equal(b.calls.length, 1);
});

test('a temp file a killed process left is cleared when the file is first guarded, and the real file is untouched', t => {
  const dir = makeTmp('crux-st-', t), f = join(dir, 'settings.json');
  writeFileSync(f, '{"a":1}'); writeFileSync(`${f}.99999.tmp`, '{ half'); writeFileSync(join(dir, 'other.json.99999.tmp'), 'not ours');
  jsonFile(f);
  assert.deepEqual(readdirSync(dir).sort(), ['other.json.99999.tmp', 'settings.json']);
  assert.equal(readFileSync(f, 'utf8'), '{"a":1}');
});

test('push-subscriptions.json, desk-followups.json and vapid.json: damaged are kept and refused; subscriptions come back after a repair; keys are never regenerated over a damaged file', async t => {
  const dir = makeTmp('crux-ps-', t), subs = join(dir, 'push-subscriptions.json');
  const sub = n => ({ endpoint: `https://push.example/${n}`, keys: { p256dh: 'p', auth: 'a' } });
  writeFileSync(subs, '[{"endpoint": '); writeFileSync(join(dir, 'vapid.json'), '{ "publicKey": ');
  const p = new Push({ dir, sender: { generateVAPIDKeys: () => ({ publicKey: 'x', privateKey: 'y' }) } });
  assert.throws(() => p.subscribe(sub(1)), DamagedFileError);
  assert.equal(p.subs.length, 0);
  assert.equal(readFileSync(subs, 'utf8'), '[{"endpoint": ');
  await assert.rejects(() => p.keys(), /vapid\.json is damaged/);
  assert.equal(readFileSync(join(dir, 'vapid.json'), 'utf8'), '{ "publicKey": ');
  writeFileSync(subs, JSON.stringify([sub(7)]));
  p.subscribe(sub(1));
  assert.deepEqual(JSON.parse(readFileSync(subs, 'utf8')).map(s => s.endpoint).sort(), ['https://push.example/1', 'https://push.example/7']);
  const follow = join(dir, 'desk-followups.json');
  writeFileSync(follow, '[{'); forgetJsonFiles();
  const q = new Push({ dir, sender: {} });
  q.saveFollow?.();
  assert.equal(readFileSync(follow, 'utf8'), '[{');
});

// ---------- review of #155 ----------
test('an empty file where there was content is damaged (a truncation), never a fresh start; with nothing to lose it stays fine', t => {
  const dir = makeTmp('crux-em-', t), f = join(dir, 'settings.json');
  writeFileSync(f, '');
  assert.equal(jsonFile(f, { kind: 'object' }).load(), undefined, 'a brand-new empty file holds nothing to lose');
  assert.equal(damage.list().length, 0);
  // a good value in memory
  forgetJsonFiles();
  writeFileSync(f, JSON.stringify({ a: 1 }));
  const j = jsonFile(f, { kind: 'object' }); j.load();
  writeFileSync(f, '  \n');
  assert.deepEqual(j.load(), { a: 1 }); assert.equal(j.damaged, true); assert.match(j.reason, /empty/);
  assert.throws(() => j.write({ a: 2 }), DamagedFileError);
  assert.equal(readFileSync(f, 'utf8'), '  \n', 'not written over');
  // a last-good copy beside it, found at a damaged start
  forgetJsonFiles();
  writeFileSync(f, JSON.stringify({ paused: true })); jsonFile(f).write({ paused: true, b: 2 });   // the first write kept the file as it was
  writeFileSync(f, '');
  forgetJsonFiles();
  const s = new HubSettings({ dir });
  assert.equal(damage.list().length, 1);
  assert.throws(() => s.set({ idleFloorPct: 9 }), DamagedFileError);
});

test('a busy file (EBUSY, EPERM, EACCES) is read again before it is called damaged', () => {
  const busy = code => Object.assign(new Error(code), { code });
  let calls = 0;
  const flaky = (n, code) => () => { if (++calls <= n) throw busy(code); return '{"a":1}'; };
  for (const code of ['EBUSY', 'EPERM', 'EACCES']) {
    calls = 0;
    assert.deepEqual(readJson('x.json', { readFile: flaky(2, code), wait: () => { } }).value, { a: 1 }, `${code} twice, then readable`);
    assert.equal(calls, 3);
  }
  calls = 0;
  const r = readJson('x.json', { readFile: flaky(99, 'EBUSY'), wait: () => { } });
  assert.deepEqual([r.ok, r.damaged, calls], [false, true, 3], 'still busy after three tries: damaged');
  calls = 0;
  assert.equal(readJson('x.json', { readFile: () => { calls++; throw busy('ENOENT'); }, wait: () => { } }).missing, true);
  assert.equal(calls, 1, 'a missing file is not retried');
  calls = 0;
  readJson('x.json', { readFile: () => { calls++; throw busy('EISDIR'); }, wait: () => { } });
  assert.equal(calls, 1, 'other errors are not retried');
});

test('secrets.json keeps no last-good copy: a legacy clear-text key is not copied', t => {
  const dir = makeTmp('crux-sc-', t), f = join(dir, 'secrets.json');
  writeFileSync(f, JSON.stringify({ anthropicApiKey: KEY }));
  const s = new Secrets({ env: {}, file: f, protector: fakeProtector });
  s.save(KEY); s.save(KEY);
  assert.deepEqual(readdirSync(dir), ['secrets.json'], 'no copy of the clear-text version, and no temp file');
  assert.ok(!('anthropicApiKey' in JSON.parse(readFileSync(f, 'utf8'))), 'and the clear key is gone from the file itself');
});
