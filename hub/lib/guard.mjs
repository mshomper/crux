// The write guard (decision 47 B): only a paired device may act as you.
//
// - Pairing: a device registers a passkey once (Windows Hello on the PC, Face ID in the iPhone home-screen app) and
//   gets a random device token in an HttpOnly, SameSite=Strict cookie (Secure over https) named for this hub's port.
//   The hub keeps only a SHA-256 of each token, plus each passkey's public key and id, in <data>/devices.json.
// - Bootstrapping: a one-time pairing code shown only in the hub's own interactive window (a TTY), never written to a
//   file (log included), the page or the API. A hub with no window shows none: with no device paired it asks you to
//   start it in a window (and its own restarts open one). Once a device is paired, new devices get a code from a
//   paired device after Windows Hello or Face ID; the window's code is then only the lost-passkey path, and asking
//   for a fresh one without a cookie does nothing. Codes work once, expire, and five wrong tries within ten minutes
//   cancel every code for a minute.
// - On the PC the live hub is http://crux.localhost:4747 (plain localhost page loads move there): its cookie and
//   passkey belong to that name only, so other programs' servers on localhost:<port> never receive the cookie.
// - Every POST but the three pairing steps needs the cookie (server.mjs). The few big changes also need a step-up: a
//   passkey assertion with user verification, made on a hub-issued challenge less than 60 seconds old, bound to that
//   one change (purpose and scope are hashed into the challenge), used once.
// - A raise to Trusted keeps its signed step-up as the record; at start, a Trusted project whose record does not check
//   out against a paired passkey drops to Auto (dropUnbackedTrusted).
//
// What it does not stop (decision 47's residual risk): a same-user process that edits ~/.crux-hub or the hub's code,
// or lifts the browser's cookie. It stops slips and prompt injections, and makes a real attempt several deliberate
// steps, each of which pushes an alert to the phone.
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { jsonFile } from './safe-json.mjs';
import { homedir } from 'node:os';
import { hostName, hostPort, isLocalHost } from './access.mjs';
import { b64u, unb64u, sha256, verifyRegistration, verifyAssertion, challengeOf, parseAuthData, signatureOk } from './webauthn.mjs';
import { projectKey } from './settings.mjs';
import { recentApprovedMerge } from './merge-pass.mjs';

export const STEP_UP_MS = 60 * 1000;            // a step-up challenge is good for this long, and once
export const PAIR_MS = 3 * 60 * 1000;           // from Next to the passkey being made
export const CONSOLE_CODE_MS = 30 * 60 * 1000;  // the code printed in the hub's window
export const DEVICE_CODE_MS = 10 * 60 * 1000;   // a code issued by a paired device
const MAX_WRONG = 5, WRONG_WINDOW_MS = 10 * 60 * 1000, LOCK_MS = 60 * 1000, PRINT_GAP_MS = 15 * 1000;
const COOKIE_MAX_AGE = 400 * 24 * 3600;          // the longest browsers keep a cookie
const SEEN_SAVE_MS = 10 * 60 * 1000;
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';   // no 0/O, 1/I/L

// The only POSTs a device without the cookie may make: the steps of pairing it.
export const OPEN_POSTS = new Set(['/api/pair/code', '/api/pair/options', '/api/pair/finish']);
export const PURPOSES = new Set(['project', 'hub', 'push', 'pair', 'unpair', 'lists', 'account', 'outside-key']);
export const NOT_PAIRED = 'This device is not paired with the hub, so it cannot make changes. Pair it first: "Pair this device" on the hub page.';

export class GuardError extends Error {
  constructor(message, status = 403) { super(message); this.status = status; }
}

const hashToken = t => sha256(String(t)).toString('hex');
const iso = ms => new Date(ms).toISOString();
const sameHex = (a, b) => typeof a === 'string' && typeof b === 'string' && a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
export const cleanLabel = s => String(s || '').replace(/[\u0000-\u001f\u007f<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 40) || 'A device';
const cleanTransports = t => Array.isArray(t) ? t.filter(x => /^[a-z-]{2,20}$/.test(String(x))).slice(0, 6) : [];
const okDevice = d => d && typeof d.id === 'string' && typeof d.tokenHash === 'string' && d.credential && typeof d.credential.id === 'string' && typeof d.credential.publicKey === 'string';
// The challenge for a step-up: the hub's random bytes and the change it is for, hashed together. The signed
// clientDataJSON then names that change, which is what lets a stored raise be checked again at start.
export const bindChallenge = (random, purpose, scope) => sha256(random, Buffer.from(`\n${purpose}\n${scope}`));
export const scopeHas = (scope, part) => String(scope || '').split(';').includes(part);
// A project in a scope: a short hash of its folder key, so a scope stays well under the cut whatever the path.
export const projectTag = key => `project=${sha256(String(key)).toString('hex').slice(0, 24)}`;
export const projectScope = dir => projectTag(projectKey(dir));
// One cut for a scope, used both where a change says what it needs and where the challenge is made, so they match.
export const cutScope = s => String(s ?? '').slice(0, 400);
// The PC's own name for a hub: crux.localhost for the live hub on 4747, plain localhost for test hubs (which are
// opened at 127.0.0.1 and pair at localhost:<port>, a name the live hub's cookie never goes to).
export const pcNameFor = port => (Number(port) === 4747 ? 'crux.localhost' : 'localhost');
// A page load of the live hub at plain localhost moves to its own name. Returns the new address, or null.
export function pcRedirect({ method, path, url, host, port }) {
  if (method !== 'GET' || pcNameFor(port) === 'localhost' || hostName(host) !== 'localhost' || !['/', '/index.html'].includes(path)) return null;
  return `http://${pcNameFor(port)}:${Number(port)}${url}`;
}

// Where a request was made: the passkey's address (rpId), the page's origin and whether it came over https.
// Passkeys bind to a name, so 127.0.0.1 and [::1] cannot pair (webauthn: false).
// tailscale serve passes the phone's own Host through; should it ever arrive as this machine with the tailnet name in
// X-Forwarded-Host, that name is used. Either header can be written by any local program, so neither is trusted for
// anything but naming the address: a wrong name only makes the passkey check fail.
export function addressOf(headers = {}, port = 4747) {
  const fwd = hostName(String(headers['x-forwarded-host'] || '').split(',')[0]);
  const useFwd = isLocalHost(hostName(headers.host)) && /\.ts\.net$/.test(fwd);
  const hostHeader = useFwd ? String(headers['x-forwarded-host']).split(',')[0] : headers.host;
  const host = hostName(hostHeader);
  const raw = String(hostHeader || '').trim().toLowerCase().replace(/\.(?=:\d+$|$)/, '');
  let origin;
  if (isLocalHost(host)) origin = `http://${raw}`;   // checkRequest made sure it carries this hub's own port
  else if (/\.ts\.net$/.test(host)) origin = `https://${raw.replace(/:443$/, '')}`;   // tailscale serve: https only
  else {   // an extra name (CRUX_HUB_HOSTS): the scheme the page was opened with
    let scheme = 'http';
    try { const o = new URL(headers.origin); if (hostName(o.host) === host) scheme = o.protocol.slice(0, -1); } catch { }
    origin = `${scheme}://${raw.replace(scheme === 'https' ? /:443$/ : /:80$/, '')}`;
  }
  const ip = !host || host.startsWith('[') || /^\d+(\.\d+){3}$/.test(host);
  return { rpId: host, origin, secure: origin.startsWith('https:'), webauthn: !ip, port: Number(port) };
}

// ---------- this PC (Matt, 2026-11-12) ----------
// "My main PC is where I operate from, I shouldn't have to log in from here." A request made on the hub's own PC counts
// as a paired device: no cookie, no step-up. Pairing and Face ID stay for remote devices (the phone over Tailscale).
// This amends decision 47: a program on the PC can again make changes as the PC; the guard protects the remote path.
//
// Assume an attacker knows this code. Trust never rests on a header alone; all of these must hold:
// 1. The TCP peer is loopback (the hub listens on 127.0.0.1 only, so this always holds; checked anyway).
// 2. It reached the PC port, not the phone port (remotePort, 4748 for the live hub): `tailscale serve --bg 4748` sends
//    the phone there, and the hub never trusts that port. The socket's own local port cannot be faked by a client.
// 3. No proxy header. tailscale serve (ipn/ipnlocal/serve.go) always sets X-Forwarded-Host, and adds X-Forwarded-For,
//    X-Forwarded-Proto and, for tailnet users, Tailscale-User-*; it also passes the client's Host through unchanged,
//    so a Host of crux.localhost can arrive from the tailnet. Any X-Forwarded-*, Forwarded, X-Real-IP or Tailscale-*
//    header therefore means "remote, must be paired". This covers a serve still pointed at the PC port.
// 4. Host is exactly crux.localhost:<port> or localhost:<port>.
// 5. An Origin, when sent (every browser write sends one), is exactly http://crux.localhost:<port> or
//    http://localhost:<port>: a page on another site, or on another localhost port, is not the PC. Local tools that
//    send no Origin are fine: they run on the PC anyway.
const PC_HOSTS = new Set(['crux.localhost', 'localhost']);
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const proxied = headers => Object.keys(headers).some(h => /^(x-forwarded-|tailscale-)/i.test(h) || /^(forwarded|x-real-ip|via)$/i.test(h));
export function fromThisPC(req, { pcPort, remotePort = null } = {}) {
  const s = req?.socket || {}, headers = req?.headers || {};
  if (!LOOPBACK.has(String(s.remoteAddress || ''))) return false;
  if (remotePort != null && Number(s.localPort) === Number(remotePort)) return false;
  if (pcPort != null && Number(s.localPort) !== Number(pcPort)) return false;
  if (proxied(headers)) return false;
  const host = hostName(headers.host);
  if (!PC_HOSTS.has(host) || hostPort(headers.host) !== Number(pcPort)) return false;
  if (headers.origin !== undefined && ![`http://crux.localhost:${pcPort}`, `http://localhost:${pcPort}`].includes(String(headers.origin))) return false;
  return true;
}
export const THIS_PC = Object.freeze({ id: 'pc', label: 'This PC', rpId: '', local: true });
const GUARD_OFF = Object.freeze({ id: 'off', label: 'This hub (guard off)', rpId: '', local: true, off: true });
// The off switch: a file named guard-off in the hub folder, or CRUX_HUB_GUARD=off. Read at start.
export const guardOff = ({ env = process.env, hubDir } = {}) => String(env.CRUX_HUB_GUARD || '').toLowerCase() === 'off' || (!!hubDir && existsSync(join(hubDir, 'guard-off')));

export class Guard {
  // file: null keeps devices in memory only (tests). now: the clock (tests move it). print: where codes go (stdout).
  // interactive: the hub runs in a window you can see (stdout is a TTY); only then is a pairing code ever printed.
  // off: the whole guard is off (guardOff): every request counts as paired, as before decision 47.
  constructor({ dir = process.env.CRUX_HUB_DATA || join(homedir(), '.crux-hub'), port = 4747, now = () => Date.now(), print = s => console.log(s), file, interactive = false, off = false } = {}) {
    Object.assign(this, { dir, port: Number(port), now, print, interactive: !!interactive, off: !!off });
    this.pcName = pcNameFor(port);
    this.pcUrl = `http://${this.pcName}:${this.port}`;
    this.file = file === undefined ? join(dir, 'devices.json') : file;
    this.challenges = new Map();   // challenge (base64url) -> what it is for
    this.codes = new Map();        // code -> { source: 'console' | 'device', expires, by }
    this.wrong = []; this.lockedUntil = 0; this.lastPrint = 0; this.seenSaved = 0;
    this.load();
  }
  get cookieName() { return `crux_device_${this.port}`; }

  // ---------- storage ----------
  // The settings guard (plan Phase A): a devices.json that will not parse is kept as it is with one copy beside it, never written
  // over, and counts as no device paired (fails closed) until it reads again. Pairing then asks for a repair first, so a new
  // passkey never replaces the list a repair would have brought back.
  load() {
    this.json = this.file ? jsonFile(this.file, { kind: 'object', label: 'Paired devices', lastGoodCopy: false }) : null;   // fails closed: no stand-in copy
    const d = this.json?.load() || {};
    if (this.json?.damaged) this.print(`Could not read ${this.file} (${this.json.reason}). No device counts as paired until it is repaired by hand; a copy was kept${this.json.copy ? ` as ${this.json.copy}` : ''}.`);
    this.loadedDamaged = !!this.json?.damaged;
    this.devices = Array.isArray(d.devices) ? d.devices.filter(okDevice) : [];
    this.raises = d.raises && typeof d.raises === 'object' && !Array.isArray(d.raises) ? d.raises : {};
  }
  save() {
    if (!this.file) return;
    this.json.update(cur => {
      // Started on an empty list because the file would not read, and repaired by hand since: what the repaired file holds comes back,
      // with whatever was added in this run on top.
      if (this.loadedDamaged) {
        this.loadedDamaged = false;
        const mine = this.devices, theirs = Array.isArray(cur?.devices) ? cur.devices.filter(okDevice) : [];
        this.devices = [...theirs, ...mine.filter(d => !theirs.some(t => t.id === d.id))];
        this.raises = { ...(cur?.raises && typeof cur.raises === 'object' && !Array.isArray(cur.raises) ? cur.raises : {}), ...this.raises };
      }
      return { version: 1, devices: this.devices.filter(d => !d.test), raises: this.raises };
    }, { space: 1, mode: 0o600 });
  }
  // devices.json will not read right now (looked at again each time). While it does not, no raise on record can be checked.
  get damaged() { this.json?.load(); return !!this.json?.damaged; }
  // Remote devices paired with a cookie (the PC's own passkey and the test device are not among them).
  paired() { return this.devices.filter(d => !d.test && !d.local); }
  // This PC's own passkey for big changes (set up from the page the first time, no code).
  pcHasPasskey() { return this.devices.some(d => d.local && d.credential); }

  // ---------- the device cookie ----------
  tokenOf(headers = {}) {
    for (const part of String(headers.cookie || '').split(';')) {
      const i = part.indexOf('=');
      if (i > 0 && part.slice(0, i).trim() === this.cookieName) return part.slice(i + 1).trim();
    }
    return '';
  }
  // The device a request comes from: the guard switched off, this PC itself (local: fromThisPC, decided by the server
  // from the socket and headers), or a paired device by its cookie.
  deviceFor(headers = {}, { local = false } = {}) {
    if (this.off) return GUARD_OFF;
    if (local) return THIS_PC;
    const t = this.tokenOf(headers);
    if (!t || t.length > 200) return null;
    const h = hashToken(t);
    const d = this.devices.find(x => sameHex(x.tokenHash, h));
    if (!d) return null;
    const now = this.now();
    d.lastSeen = iso(now);
    if (now - this.seenSaved > SEEN_SAVE_MS) { this.seenSaved = now; try { this.save(); } catch { } }
    return d;
  }
  cookie(token, secure, maxAge = COOKIE_MAX_AGE) {
    return `${this.cookieName}=${token}; Path=/; Max-Age=${maxAge}; HttpOnly; SameSite=Strict${secure ? '; Secure' : ''}`;
  }
  clearCookie(secure) { return this.cookie('', secure, 0); }

  // A browser that sent an Origin must have sent this address's own (the signed clientDataJSON is checked too).
  sameOrigin(headers, a) {
    if (headers.origin !== undefined && headers.origin !== a.origin) throw new GuardError(`This page (${headers.origin}) is not the hub at ${a.origin}.`);
  }
  needName(a) {
    if (!a.webauthn) throw new GuardError(`Passkeys need a name, not a number: open ${this.pcUrl} to pair or confirm on this PC.`, 400);
    if (a.rpId === 'localhost' && this.pcName !== 'localhost') throw new GuardError(`On this PC the hub pairs at ${this.pcUrl}, so its cookie is never sent to other programs on localhost. Open that address.`, 400);
  }

  // ---------- pairing codes ----------
  newCode() {
    let s = '';
    while (s.length < 8) for (const x of randomBytes(12)) if (x < 248 && s.length < 8) s += ALPHABET[x % 31];   // 31 x 8 = 248: no bias
    return `${s.slice(0, 4)}-${s.slice(4)}`;
  }
  // The console code: shown in the hub's own window only, one at a time. Never returned to a caller, and never
  // printed at all when the hub has no window (its output then goes to a log file, which any program can read).
  printCode(why = 'at start') {
    if (!this.interactive) return false;
    for (const [c, v] of this.codes) if (v.source === 'console') this.codes.delete(c);
    const code = this.newCode();
    this.codes.set(code, { source: 'console', expires: this.now() + CONSOLE_CODE_MS });
    this.lastPrint = this.now();
    const line = '-'.repeat(66);
    this.print(`${line}\n  Pairing code (${why}): ${code}\n  Type it under "Pair this device" on the hub page. It works once, for 30 minutes.\n  Never send it to anyone, and never paste it to an agent.\n${line}`);
    return true;
  }
  // "Print a new code" on the pair panel: only for the first device, only into a window, at most every 15 seconds.
  // Once a device is paired it does nothing: new devices get their code from a paired device.
  askForCode() {
    if (!this.interactive) return { printed: false, why: 'nowindow' };
    if (this.paired().length) return { printed: false, why: 'paired' };
    const wait = this.lastPrint + PRINT_GAP_MS - this.now();
    if (wait > 0) return { printed: false, waitSec: Math.ceil(wait / 1000) };
    this.printCode('asked for from the hub page');
    return { printed: true };
  }
  // A code from a paired device (after its step-up), shown on that device to type on the new one.
  issueCode(device) {
    for (const [c, v] of this.codes) if (v.source === 'device' && v.deviceId === device.id) this.codes.delete(c);
    const code = this.newCode();
    this.codes.set(code, { source: 'device', expires: this.now() + DEVICE_CODE_MS, by: device.label, deviceId: device.id });
    return { code, minutes: DEVICE_CODE_MS / 60000 };
  }
  checkCode(text) {
    const now = this.now();
    if (now < this.lockedUntil) throw new GuardError('Too many wrong codes. Wait a minute, then ask for a new code.', 429);
    const s = String(text || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    const code = s.length === 8 ? `${s.slice(0, 4)}-${s.slice(4)}` : '';
    const v = code && this.codes.get(code);
    if (v && v.expires >= now && (v.source !== 'console' || this.interactive)) return { code, ...v };
    if (v) this.codes.delete(code);
    this.wrong = this.wrong.filter(t => now - t < WRONG_WINDOW_MS);
    this.wrong.push(now);
    if (this.wrong.length >= MAX_WRONG) {
      this.wrong = []; this.lockedUntil = now + LOCK_MS; this.codes.clear();
      this.print('Pairing: five wrong codes, so every pairing code was cancelled. Ask for a new one from the hub page in a minute.');
    }
    throw new GuardError('That code is wrong or has expired. Each code works once; ask for a new one if you need to.');
  }

  putChallenge(challenge, rec) {
    const now = this.now();
    for (const [k, r] of this.challenges) if (r.expires < now) this.challenges.delete(k);
    while (this.challenges.size >= 200) this.challenges.delete(this.challenges.keys().next().value);
    this.challenges.set(challenge, rec);
  }
  takeChallenge(clientDataJSON, kind) {
    const ch = challengeOf(clientDataJSON);
    const rec = ch && this.challenges.get(ch);
    if (!rec || rec.kind !== kind) return null;
    this.challenges.delete(ch);   // tried once, whatever the outcome
    return { ch, rec };
  }

  // ---------- pairing ----------
  // Step 1: a code, a name for the device; returns the options for navigator.credentials.create. The code is checked
  // here and spent in step 2, so a passkey prompt you cancel does not burn it.
  pairOptions({ headers = {}, code, label, startOver = false }) {
    const a = addressOf(headers, this.port);
    this.sameOrigin(headers, a); this.needName(a);
    const c = this.checkCode(code);
    if (startOver && c.source !== 'console') throw new GuardError('Starting over needs the code from the hub\'s own window.');
    for (const [k, r] of this.challenges) if (r.code === c.code) this.challenges.delete(k);
    const challenge = b64u(randomBytes(32));
    const name = cleanLabel(label);
    this.putChallenge(challenge, { kind: 'create', code: c.code, source: c.source, by: c.by, startOver: !!startOver, rpId: a.rpId, origin: a.origin, label: name, expires: this.now() + PAIR_MS });
    return {
      publicKey: {
        challenge, rp: { id: a.rpId, name: 'Crux Hub' },
        user: { id: b64u(randomBytes(16)), name: `Crux Hub · ${name}`, displayName: name },
        pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
        authenticatorSelection: { authenticatorAttachment: 'platform', residentKey: 'preferred', requireResidentKey: false, userVerification: 'required' },
        timeout: 120000, attestation: 'none'
      }
    };
  }
  // Step 2: the new passkey. Returns { device, cookie, removed, via, startOver }.
  pairFinish({ headers = {}, credential }) {
    const a = addressOf(headers, this.port);
    this.sameOrigin(headers, a); this.needName(a);
    const t = this.takeChallenge(credential?.clientDataJSON, 'create');
    if (!t) throw new GuardError('This pairing has run out. Start again with Next.');
    const { ch, rec } = t, now = this.now();
    if (rec.expires < now) throw new GuardError('This pairing took more than 3 minutes. Start again with Next.');
    if (rec.rpId !== a.rpId || rec.origin !== a.origin) throw new GuardError('This pairing was started on another address.');
    const v = this.codes.get(rec.code);
    if (!v || v.expires < now) throw new GuardError('The pairing code has expired. Ask for a new one.');
    let cred;
    try { cred = verifyRegistration(credential, { challenge: ch, origin: a.origin, rpId: a.rpId }); }
    catch (e) { throw new GuardError(`The passkey was not accepted: ${e.message}.`, 400); }
    if (this.devices.some(d => d.credential?.id === cred.id)) throw new GuardError('That passkey is already paired.', 400);
    this.json?.assertWritable();   // a damaged devices.json is repaired first, before a code is spent or the list changes
    this.codes.delete(rec.code);   // a code works once
    const removed = rec.startOver ? this.devices.splice(0).filter(d => !d.test) : [];
    const token = b64u(randomBytes(32));
    const via = rec.source === 'console' ? 'the code from the hub\'s window' : `a code from ${rec.by || 'a paired device'}`;
    const device = { id: `d${randomBytes(5).toString('hex')}`, label: rec.label, rpId: a.rpId, origin: a.origin, tokenHash: hashToken(token), credential: { ...cred, transports: cleanTransports(credential.transports) }, created: iso(now), lastSeen: iso(now), via };
    this.devices.push(device);
    this.save();
    return { device, cookie: this.cookie(token, a.secure), removed, via, startOver: rec.startOver };
  }

  // ---------- step-up ----------
  // Options for navigator.credentials.get, for one change (purpose and scope come from stepUpNeed via the 403).
  challenge({ headers = {}, device, purpose, scope = '' }) {
    if (!PURPOSES.has(purpose)) throw new GuardError('Unknown kind of confirmation.', 400);
    scope = cutScope(scope);
    const a = addressOf(headers, this.port);
    this.sameOrigin(headers, a); this.needName(a);
    const random = randomBytes(32);
    const challenge = b64u(bindChallenge(random, purpose, scope));
    this.putChallenge(challenge, { kind: 'get', random: b64u(random), purpose, scope, deviceId: device.id, rpId: a.rpId, origin: a.origin, expires: this.now() + STEP_UP_MS });
    const allow = this.devices.filter(d => d.rpId === a.rpId && d.credential).map(d => ({ type: 'public-key', id: d.credential.id, ...(d.credential.transports?.length ? { transports: d.credential.transports } : {}) }));
    return { publicKey: { challenge, rpId: a.rpId, allowCredentials: allow, userVerification: 'required', timeout: STEP_UP_MS } };
  }
  // This PC's first big change: options to set up its passkey, bound to that change like a step-up challenge.
  pcEnrollOptions({ headers = {}, device, purpose, scope = '' }) {
    if (!device?.local || device.off) throw new GuardError('Only this PC sets up its passkey here.', 403);
    if (!PURPOSES.has(purpose)) throw new GuardError('Unknown kind of confirmation.', 400);
    const a = addressOf(headers, this.port);
    this.sameOrigin(headers, a); this.needName(a);
    const challenge = b64u(randomBytes(32));
    this.putChallenge(challenge, { kind: 'create-pc', purpose, scope: cutScope(scope), deviceId: device.id, rpId: a.rpId, origin: a.origin, expires: this.now() + PAIR_MS });
    return {
      publicKey: {
        challenge, rp: { id: a.rpId, name: 'Crux Hub' }, user: { id: b64u(randomBytes(16)), name: 'Crux Hub · This PC', displayName: 'This PC' },
        pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
        authenticatorSelection: { authenticatorAttachment: 'platform', residentKey: 'preferred', requireResidentKey: false, userVerification: 'required' },
        timeout: 120000, attestation: 'none'
      }
    };
  }
  // need: { purpose, scope }. Returns { ok: true, holder, proof } or { ok: false, error }. On this PC with no passkey
  // yet, also { enroll: credential } (setting one up, which counts as the confirmation) or { fallback: true } (the
  // browser offers no Windows Hello: allowed, and the server pushes an alert).
  verifyStepUp({ headers = {}, device, stepUp, need }) {
    const fail = error => ({ ok: false, error });
    if (!stepUp || typeof stepUp !== 'object') return fail('This change needs Windows Hello or Face ID first.');
    const a = addressOf(headers, this.port);
    if (stepUp.fallback === true || stepUp.enroll) {
      if (!device?.local) return fail('Only this PC can do that.');
      if (this.pcHasPasskey()) return fail('This PC has its passkey: confirm with Windows Hello.');
      if (stepUp.fallback === true) return { ok: true, fallback: true };
      const t = this.takeChallenge(stepUp.enroll.clientDataJSON, 'create-pc');
      if (!t) return fail('That set-up was already used, or the hub never asked for it. Try again.');
      const { ch, rec } = t;
      if (rec.expires < this.now()) return fail('That set-up took too long. Try again.');
      if (rec.purpose !== need.purpose || rec.scope !== need.scope) return fail('That set-up was for a different change.');
      if (rec.rpId !== a.rpId || rec.origin !== a.origin) return fail('That set-up was made on another address.');
      let cred;
      try { cred = verifyRegistration(stepUp.enroll, { challenge: ch, origin: a.origin, rpId: a.rpId }); }
      catch (e) { return fail(`The passkey was not accepted: ${e.message}.`); }
      if (this.devices.some(d => d.credential?.id === cred.id)) return fail('That passkey is already known.');
      this.json?.assertWritable();
      const now = iso(this.now());
      const holder = { id: `d${randomBytes(5).toString('hex')}`, label: 'This PC (Windows Hello)', rpId: a.rpId, origin: a.origin, tokenHash: '', local: true, credential: { ...cred, transports: cleanTransports(stepUp.enroll.transports) }, created: now, lastSeen: now, via: 'set up on this PC' };
      this.devices.push(holder);
      this.save();
      return { ok: true, enrolled: true, holder };
    }
    const t = this.takeChallenge(stepUp.clientDataJSON, 'get');
    if (!t) return fail('That confirmation was already used, or the hub never asked for it. Confirm again.');
    const { ch, rec } = t;
    if (rec.expires < this.now()) return fail('That confirmation is more than a minute old. Confirm again.');
    if (!device || rec.deviceId !== device.id) return fail('That confirmation was asked for on another device.');
    if (rec.purpose !== need.purpose || rec.scope !== need.scope) return fail('That confirmation was for a different change.');
    if (rec.rpId !== a.rpId || rec.origin !== a.origin) return fail('That confirmation was made on another address.');
    const holder = this.devices.find(d => d.rpId === a.rpId && d.credential?.id === String(stepUp.id || ''));
    if (!holder) return fail('That passkey is not paired with this hub.');
    let count;
    try { count = verifyAssertion(stepUp, holder.credential, { challenge: ch, origin: a.origin, rpId: a.rpId }); }
    catch (e) { return fail(`The confirmation did not check out: ${e.message}.`); }
    holder.credential.signCount = Math.max(Number(holder.credential.signCount) || 0, count);   // never back to 0
    holder.lastStepUp = iso(this.now());
    this.save();
    const proof = { at: iso(this.now()), deviceId: holder.id, credentialId: holder.credential.id, rpId: a.rpId, origin: a.origin, random: rec.random, purpose: rec.purpose, scope: rec.scope, clientDataJSON: stepUp.clientDataJSON, authenticatorData: stepUp.authenticatorData, signature: stepUp.signature };
    return { ok: true, holder, proof };
  }

  // ---------- Trusted raises ----------
  recordRaise(key, proof) { this.raises[key] = proof; this.save(); }
  clearRaise(key) { if (this.raises[key]) { delete this.raises[key]; this.save(); } }
  // Checked from scratch: the stored step-up names this project and Trusted, carries user verification, and is signed
  // by a passkey that is still paired.
  raiseBacked(key) {
    const r = this.raises[key];
    if (!r || typeof r !== 'object') return false;
    try {
      if (r.purpose !== 'project' || !scopeHas(r.scope, projectTag(key)) || !scopeHas(r.scope, 'trusted')) return false;
      if (r.local === true) return true;   // raised from this PC, which needs no passkey (Matt, 2026-11-12)
      const holder = this.devices.find(d => d.id === r.deviceId && d.rpId === r.rpId && d.credential?.id === r.credentialId);
      if (!holder) return false;
      const cdBytes = unb64u(r.clientDataJSON), adBytes = unb64u(r.authenticatorData);
      const cd = JSON.parse(cdBytes.toString('utf8'));
      if (cd.type !== 'webauthn.get' || String(cd.challenge).replace(/=+$/, '') !== b64u(bindChallenge(unb64u(r.random), r.purpose, r.scope)) || cd.origin !== r.origin) return false;
      const ad = parseAuthData(adBytes);
      if (!sha256(r.rpId).equals(ad.rpIdHash) || !ad.uv) return false;
      return signatureOk(holder.credential, adBytes, cdBytes, unb64u(r.signature));
    } catch { return false; }
  }

  // ---------- the device list ----------
  status(headers = {}, opts = {}) {
    const a = addressOf(headers, this.port), me = this.deviceFor(headers, opts);
    return { paired: !!me, device: me ? { id: me.id, label: me.label, test: !!me.test, local: !!me.local } : null, address: a.rpId, webauthn: a.webauthn && !(a.rpId === 'localhost' && this.pcName !== 'localhost'),
      passkeyHere: this.devices.some(d => d.rpId === a.rpId && d.credential), devices: this.paired().length, port: this.port, pcUrl: this.pcUrl, codeWhere: this.interactive ? 'window' : 'none' };
  }
  list(headers = {}, opts = {}) {
    const me = this.deviceFor(headers, opts);
    const pc = me?.local ? [{ id: me.id, label: me.label, address: 'this PC', created: '', lastSeen: iso(this.now()), via: 'this PC needs no pairing', you: true, local: true }] : [];
    return [...pc, ...this.devices.map(d => ({ id: d.id, label: d.label, address: d.rpId || '', created: d.created, lastSeen: d.lastSeen, via: d.via || '', you: d === me, test: !!d.test }))];
  }
  remove(id) {
    const i = this.devices.findIndex(d => d.id === String(id || ''));
    if (i < 0) throw new GuardError('That device is not paired.', 404);
    const [d] = this.devices.splice(i, 1);
    this.save();
    return d;
  }

  // A test hub only (server.mjs refuses it anywhere else): one fake device, kept in memory. Its token goes out as a
  // cookie with the page, so screenshots and tests can make changes.
  testPair() {
    const token = b64u(randomBytes(32));
    this.devices.push({ id: 'dtest', label: 'Test device', rpId: '', origin: '', tokenHash: hashToken(token), credential: null, created: iso(this.now()), lastSeen: iso(this.now()), via: 'the test-hub flag', test: true });
    this.testToken = token;
    return token;
  }
}

// ---------- which changes need a step-up ----------
// Returns null, or { purpose, scope, why } for the confirmation panel. Only the server's view counts: the page learns
// what is needed from the 403 and asks for exactly that.
export function stepUpNeed(route, body = {}, hub) {
  const need = needFor(route, body, hub);
  return need && { ...need, scope: cutScope(need.scope) };   // cut as challenge() cuts it, so a long path still matches
}
function expeditionNeed(body = {}, hub) {
  let pre = body.preApprovals;
  if (!pre && body.draft) {   // the thread card's Launch sends only the draft's id: its pre-approvals are in the draft
    try { pre = hub.project(String(body.project || '')).log.events.find(e => e.type === 'expedition_draft' && e.id === String(body.draft))?.preApprovals; } catch { pre = null; }
  }
  const n = (Array.isArray(pre?.sites) ? pre.sites.length : 0) + (Array.isArray(pre?.packages) ? pre.packages.length : 0);
  return n ? { purpose: 'lists', scope: `lists;expedition;${String(body.project || '').slice(0, 40)}`, why: 'Launch an expedition that may use these sites and packages without asking' } : null;
}
function needFor(route, body, hub) {
  switch (route) {
    case 'POST /api/settings': return settingsNeed(body, hub);
    // Plan v3 A10: adding a trusted site or approved package (or letting a site's downloads in) lets agents act without a
    // card, so it needs a fresh step-up made for exactly that entry. Removing one needs only the cookie.
    case 'POST /api/lists/add': return listsNeed(body);
    case 'POST /api/lists/access': return body.access === 'downloads' ? { purpose: 'lists', scope: `lists;downloads;${String(body.id || '').slice(0, 40)}`, why: 'Let agents download files from a trusted site' } : null;
    // Phase 5: a launch that pre-approves sites or packages lets agents act without a card (scoped to that one expedition), so
    // like Matt's own list adds it needs a fresh step-up for exactly this launch. A launch without them needs the cookie only.
    case 'POST /api/expedition': return expeditionNeed(body, hub);
    case 'POST /api/push/subscribe': return { purpose: 'push', scope: 'push', why: 'Add this device to the hub\'s notifications' };
    // Decision 78 A: switching the account, or pasting a key, from a remote device asks for Face ID, like raising to Trusted.
    case 'POST /api/account': return { purpose: 'account', scope: `account;${body.mode === 'key' ? (body.apiKey ? 'key;new' : 'key') : 'plan'}`, why: body.mode === 'key' ? (body.apiKey ? 'Use a new API key for the agents' : 'Switch the agents to the saved API key') : 'Switch the agents to the plan sign-in' };
    // Decision 81 A: saving, replacing or removing an outside provider's key from a remote device asks for Face ID, like the
    // Anthropic key above. The key itself is never part of the scope or the reason.
    case 'POST /api/outside/key': return { purpose: 'outside-key', scope: `outside-key;${String(body.provider || '').slice(0, 20)};${body.remove === true ? 'remove' : 'save'}`, why: body.remove === true ? 'Remove an outside provider\'s key' : 'Save an outside provider\'s key' };
    case 'POST /api/pair/issue': return { purpose: 'pair', scope: 'pair', why: 'Pair another device' };
    case 'POST /api/devices/remove': return { purpose: 'unpair', scope: `device=${String(body.id || '').slice(0, 40)}`, why: 'Unpair a device and its passkey' };
    default: return null;
  }
}

function listsNeed(body = {}) {
  const site = body.kind === 'site', what = String(site ? body.host : body.name || '').trim().slice(0, 80);
  const scope = body.scope === 'project' ? 'project' : 'all';
  return { purpose: 'lists', scope: `lists;${site ? 'site' : String(body.eco || '').slice(0, 20)};${what};${site ? `${body.access || 'pages'};${String(body.pin || '').slice(0, 80)};` : body.eco === 'huggingface' ? `${String(body.revision || '').slice(0, 40)};` : ''}${scope}`,
    why: site ? `Add ${what} to your trusted sites${body.access === 'downloads' ? ' for downloads' : ''}` : `Add ${what} to your approved packages` };
}

// Settings: raising a project to Trusted, turning its connectors on, turning orchestrator answers on, and any other
// hub-wide change (the wait, the handoff numbers and floors, and any added later). Lowering a level, connectors off,
// orchestrator answers off and a project's own handoff numbers need only the cookie.
export function settingsNeed(body = {}, hub) {
  const parts = [], why = [];
  let p = null;
  if (body.project) { try { p = hub.project(body.project); } catch { return null; } }   // the route refuses it
  if (p) {
    if (body.permissionMode === 'trusted' && hub.permissionMode(p) !== 'trusted') { parts.push('trusted'); why.push(`raise ${p.name} to Trusted`); }
    if (body.connectors === true && !hub.connectorsOn(p)) { parts.push('connectors'); why.push(`turn connectors on for ${p.name}`); }
    // Decision 66: the permission check answering for the orchestrator. Shadow (log only) and off need only the cookie.
    if (body.permissionCheck === 'on' && hub.checkMode(p) !== 'on') { parts.push('check'); why.push(`let the permission check answer requests for ${p.name}`); }
    // Decision 80: turning outside models on (text and picture prompts leave this computer). Off needs only the cookie.
    const rank = { off: 0, local: 1, any: 2 };
    if (body.outsideModels in rank && rank[body.outsideModels] > rank[hub.outsideMode(p)]) { parts.push('outside'); why.push(`let ${p.name} use outside models`); }
  }
  const cur = hub.settings.all();
  if (body.routePermissions === true && cur.routePermissions === false) { parts.push('routing'); why.push('let the orchestrator answer requests'); }
  if (!p) {
    const other = Object.entries(body).filter(([k, v]) => !['project', 'stepUp', 'routePermissions'].includes(k) && v != null && v !== '' && (typeof v === 'object' ? JSON.stringify(v) !== JSON.stringify(cur[k]) : String(v) !== String(cur[k])));   // outsideProvider is an object
    if (other.length) { parts.push('hub'); why.push('change settings for the whole hub'); }
  }
  if (!parts.length) return null;
  const text = why.join(' and ');
  return p ? { purpose: 'project', scope: [projectScope(p.dir), ...parts].join(';'), why: text[0].toUpperCase() + text.slice(1) }
    : { purpose: 'hub', scope: parts.join(';'), why: text[0].toUpperCase() + text.slice(1) };
}

// ---------- alerts, the start check and the orchestrator's restart ----------
// Any change to the paired devices, their passkeys or the push devices: a note in every project's orchestrator
// thread and a push to every phone (sent before a removal, so the device leaving hears it too).
export function makeAlert({ hub, push, warn = s => console.warn(s) }) {
  return async ({ title, note }) => {
    for (const p of hub.projects.values()) hub.notice(p, 'orchestrator', note);
    const card = `devices:${Date.now().toString(36)}`;
    try { await push.send({ kind: 'security', title, body: 'Crux Hub', card, project: '', url: `/?card=${encodeURIComponent(card)}` }); }
    catch (e) { warn(`Push failed: ${e.message}`); }
  };
}

// The alert for a pairing (pairFinish's result). The title says how the device was paired, not just the name it
// chose for itself, since a name can be anything.
export function pairAlert(r) {
  const d = r.device;
  const how = r.via.startsWith('a code from ') ? `with a code from ${r.via.slice('a code from '.length)}` : 'with the code in the hub\'s window';
  return r.startOver
    ? { title: `Every device was unpaired, ${how}`, note: `Every paired device was unpaired (${r.removed.map(x => x.label).join(', ') || 'none'}) with the code from the hub's window, and ${d.label} (${d.rpId}) paired in their place. If this was not you, stop the hub and check who can reach this PC.` }
    : { title: `Device paired ${how}: ${d.label}`, note: `${d.label} (${d.rpId}) was paired with the hub, using ${r.via}. If this was not you, unpair it under Devices in the hub menu.` };
}

// At start: a project at Trusted with no raise the guard can check drops to Auto, with a note and a push.
export function dropUnbackedTrusted({ hub, guard, push, warn = s => console.warn(s) }) {
  const dropped = [];
  // A damaged devices.json holds no passkey the check could find, so every Trusted project would look unbacked: nothing is lowered,
  // and no raise is cleared, until the file is repaired (the banner says so). The next start checks again.
  if (guard.damaged) { warn(`devices.json is damaged, so Trusted projects were left as they are; repair it, then restart to check them.`); return dropped; }
  for (const p of hub.projects.values()) {
    const key = projectKey(p.dir);
    if (hub.permissionMode(p) !== 'trusted' || guard.raiseBacked(key)) continue;
    hub.setPermissionMode(p, 'auto', 'the hub at start');
    guard.clearRaise(key);
    hub.notice(p, 'orchestrator', `${p.name} was at Trusted with no raise from a paired device on record, so it starts at Auto. Since hub 0.16 a raise to Trusted needs Windows Hello or Face ID; raise it again from its settings card if you want it.`);
    const ev = p.log.ofType('project_settings').at(-1);
    push.send({ kind: 'level', title: `${p.name} dropped to Auto`, body: p.name, card: `level:${ev?.id || p.name}`, project: p.name, url: `/?project=${encodeURIComponent(p.name)}&card=${encodeURIComponent(`level:${ev?.id || p.name}`)}` })
      .catch(e => warn(`Push failed: ${e.message}`));
    dropped.push(p.name);
  }
  return dropped;
}

// restart_hub (orchestrator only): through the hub process itself, no HTTP. A note in the thread, a one-line notice,
// then the same restart as the hub menu's. Not within a minute of the hub starting, and at most 3 in 15 minutes (the
// times travel to the restarted hub in CRUX_HUB_RESTARTS), so a confused loop stays slow and stops.
// Decision 64: no notice within 10 minutes of a merge you approved in that orchestrator's project (lib/merge-pass.mjs); any other restart notice goes
// the PC-or-phone way (decision 58), not straight to the phone.
export const RESTARTS_MAX = 3, RESTARTS_WINDOW_MS = 15 * 60 * 1000;
export function makeRestartHub({ hub, push, restart, bootAt = Date.now(), now = () => Date.now(), minUpMs = 60 * 1000, delayMs = 1500, env = process.env, warn = s => console.warn(s) }) {
  let going = false;
  return async (project, agent, reason) => {
    reason = String(reason || '').replace(/\s+/g, ' ').trim().slice(0, 200);
    if (agent?.role !== 'orchestrator') return 'Only the orchestrator can restart the hub.';
    if (!reason) return 'Give a one-line reason (for example "merged #53"), then call restart_hub again.';
    if (going) return 'The hub is already restarting.';
    const up = now() - bootAt;
    if (up < minUpMs) return `The hub started ${Math.max(1, Math.round(up / 1000))} seconds ago. Wait a minute before restarting it again.`;
    const recent = String(env.CRUX_HUB_RESTARTS || '').split(',').map(Number).filter(t => Number.isFinite(t) && now() - t < RESTARTS_WINDOW_MS);
    if (recent.length >= RESTARTS_MAX) return `The hub was restarted ${recent.length} times in the last 15 minutes with restart_hub. Ask {{who}} to restart it from the hub menu if it is really needed.`;
    env.CRUX_HUB_RESTARTS = [...recent, now()].join(',');
    going = true;
    hub.notice(project, 'orchestrator', `${agent.name} restarted the hub: ${reason}`);
    // Only a merge in this orchestrator's own project counts (its own merge, then its restart).
    const merged = recentApprovedMerge(project.log?.events || [], now());
    if (merged) push.log?.(`notice:restart (${project.name}): no notice, a merge you approved in ${project.name} went through in the last 10 minutes`);
    else try {
      await Promise.race([push.restartNotice({ project: project.name, agent: agent.name }),
        new Promise(r => { const t = setTimeout(r, 3000); t.unref?.(); })]);
    } catch (e) { warn(`Push failed: ${e.message}`); }
    setTimeout(restart, delayMs);
    return 'Restarting now. Your turn stops here; you are asked to carry on once the new hub is up.';
  };
}
