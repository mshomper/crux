// Reading and writing the hub's small JSON files without ever losing what is in them (settings guard, plan Phase A).
//
// The trouble this ends: a file that will not parse used to be read as "nothing there", and the next save wrote that
// nothing over it (trusted sites, approved packages, spend caps, passkeys, all gone, silently). A write that stops in the
// middle (a crash, a power cut) is the likeliest way a file breaks in the first place.
//
//  - readJson(file) -> { ok, value, damaged }: a missing or empty file is fine (ok, no value); a file that is there but will not
//    parse, or is not the shape asked for, is damaged.
//  - writeJsonAtomic(file, value): the new text goes to a file beside it, then replaces the old one in one step.
//  - jsonFile(file): the guard. On the first damaged read of a spell it keeps the file exactly as it is, saves one copy beside it
//    (settings.damaged-YYYYMMDD-HHMMSS.json), holds the last good value in memory, and refuses every write until the file reads
//    again. A repair by hand needs nothing else: each write reads first, so writes resume by themselves.
//  - `damage`: the shared list of files in that state, for the page's banner, the phone notice and the line in each
//    orchestrator thread (server.mjs subscribes). A listener hears about a file once per spell, and again when it is repaired.
import { readFileSync, mkdirSync, copyFileSync, readdirSync, unlinkSync, openSync, writeSync, fsyncSync, closeSync, constants } from 'node:fs';
import { dirname, basename, extname, join, resolve } from 'node:path';
import { renameRetry } from './archive.mjs';

const noBom = t => t.replace(/^﻿/, '');
const KINDS = { object: v => !!v && typeof v === 'object' && !Array.isArray(v), array: v => Array.isArray(v) };
const KIND_WORDS = { object: 'a JSON object', array: 'a JSON list' };

// { ok, value, damaged, missing?, empty?, error? }. kind: 'object' | 'array' | undefined (any JSON).
// A read that fails because the file is busy (a virus scanner, an indexer, an editor holds it for a moment) is tried again a few times
// before the file is called damaged, so a lock never raises a banner and a phone notice. readFile and wait are for tests.
const BUSY = new Set(['EBUSY', 'EPERM', 'EACCES']);
const sleepMs = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
export function readJson(file, { kind, readFile = readFileSync, tries = 3, wait = sleepMs } = {}) {
  let text;
  for (let i = 1; ; i++) {
    try { text = readFile(file, 'utf8'); break; }
    catch (e) {
      if (e?.code === 'ENOENT') return { ok: true, value: undefined, damaged: false, missing: true };
      if (i < tries && BUSY.has(e?.code)) { wait(30 * i); continue; }
      return { ok: false, value: undefined, damaged: true, error: `it cannot be read (${e?.code || e?.message})` };
    }
  }
  text = noBom(text);
  if (!text.trim()) return { ok: true, value: undefined, damaged: false, empty: true };   // nothing in it to lose
  let value;
  try { value = JSON.parse(text); }
  catch (e) { return { ok: false, value: undefined, damaged: true, error: e.message }; }
  if (kind && !KINDS[kind](value)) return { ok: false, value: undefined, damaged: true, error: `it is not ${KIND_WORDS[kind]}` };
  return { ok: true, value, damaged: false };
}

// The new text goes to a file beside the target and is flushed to disk, then replaces it (the same steps as archive.mjs writeAtomic,
// including its retry when Windows says the file is busy): a program that dies in between leaves the old file whole.
// onTmpWritten is for tests only (a hook to die at exactly that point).
export function writeJsonAtomic(file, value, { space = 2, mode, newline = false, onTmpWritten } = {}) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    const fd = openSync(tmp, 'w', mode);
    try { writeSync(fd, JSON.stringify(value, null, space) + (newline ? '\n' : '')); fsyncSync(fd); } finally { closeSync(fd); }
    onTmpWritten?.(tmp);
    renameRetry(tmp, file);
  } catch (e) {
    try { unlinkSync(tmp); } catch { }
    throw e;
  }
}

export class DamagedFileError extends Error {
  constructor(message, info = {}) { super(message); this.name = 'DamagedFileError'; Object.assign(this, info); }
}

const stamp = d => `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}-${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}${String(d.getSeconds()).padStart(2, '0')}`;

// ---------- the shared list of damaged files ----------
class Damage {
  constructor() { this.files = new Map(); this.listeners = new Set(); }
  // What the page's banner shows: [{ file, name, copy, reason, since }]
  list() { return [...this.files.values()].map(({ file, name, copy, reason, since }) => ({ file, name, copy, reason, since })); }
  // fn({ kind: 'damaged' | 'repaired', ...entry }). Files already damaged are told to a new listener at once, so a file that broke
  // while the hub was still starting is not missed.
  subscribe(fn) {
    this.listeners.add(fn);
    for (const e of this.list()) { try { fn({ kind: 'damaged', ...e }); } catch { } }
    return () => this.listeners.delete(fn);
  }
  enter(entry) { this.files.set(entry.file, entry); this.tell({ kind: 'damaged', ...pub(entry) }); }
  leave(file) { const e = this.files.get(file); if (!e) return; this.files.delete(file); this.tell({ kind: 'repaired', ...pub(e) }); }
  tell(ev) { for (const fn of [...this.listeners]) { try { fn(ev); } catch (e) { console.warn(`Damaged-file listener failed: ${e.message}`); } } }
}
const pub = ({ file, name, copy, reason, since }) => ({ file, name, copy, reason, since });
export const damage = new Damage();

// ---------- one guarded file ----------
const guarded = new Map();
// The guard for a file: the same one for every caller of the same path, so a spell of damage is one spell however many parts of the hub read it.
export function jsonFile(file, opts) {
  const key = resolve(file);
  let g = guarded.get(key);
  if (!g) guarded.set(key, g = new JsonFile(key, opts));
  return g;
}
export function forgetJsonFiles() { guarded.clear(); damage.files.clear(); }

// The copy kept beside a file at each good write: settings.json -> settings.last-good.json (the file as it was before that write).
export const lastGoodName = file => { const ext = extname(file); return join(dirname(file), `${basename(file, ext)}.last-good${ext}`); };

export class JsonFile {
  // lastGoodCopy: false for a file that must fail closed (devices.json): its copy is neither kept nor read.
  constructor(file, { kind, label, lastGoodCopy = true } = {}) {
    Object.assign(this, { file, kind, label: label || basename(file), lastGoodCopy });
    this.name = basename(file);
    this.lastGood = undefined;   // the last value that read fine (or was written), kept in memory while the file is damaged
    this.fromCopy = false;       // lastGood came from the .last-good copy at a damaged start (read-only: never written back)
    this.entry = null;           // set for the length of a spell of damage
    this.clearStaleTmp();
  }
  // A temp file a killed process left (this file's own name, another process id): never the real file, so it can go.
  clearStaleTmp() {
    try {
      const dir = dirname(this.file), mine = `${this.name}.${process.pid}.tmp`;
      for (const f of readdirSync(dir)) if (f.startsWith(`${this.name}.`) && f.endsWith('.tmp') && f !== mine && /^\d+$/.test(f.slice(this.name.length + 1, -4))) { try { unlinkSync(join(dir, f)); } catch { } }
    } catch { }
  }
  get damaged() { return !!this.entry; }
  get copy() { return this.entry?.copy || null; }
  get reason() { return this.entry?.reason || ''; }

  // Read it again. Returns the value, or the last good one while the file is damaged (undefined when there never was one).
  load() {
    let r = readJson(this.file, { kind: this.kind });
    // An empty file where there was content (a good value in memory, or a last-good copy beside it) is a truncation, not a fresh start:
    // damaged, so defaults never take its place and a save never writes over it. With nothing to lose it stays fine.
    if (r.ok && r.empty && (this.lastGood !== undefined || (this.lastGoodCopy && readJson(lastGoodName(this.file), { kind: this.kind }).value !== undefined))) {
      r = { ok: false, value: undefined, damaged: true, error: 'it is empty' };
    }
    if (r.ok) {
      this.lastGood = r.value; this.fromCopy = false;
      if (this.entry) { this.entry = null; damage.leave(this.file); }
      return r.value;
    }
    if (!this.entry) {
      this.enterDamage(r.error);
      // Damaged at the very start, with no good value in memory: the copy kept at the last good write stands in, read only, so the hub
      // does not fall back to its defaults (a paused project would be running again).
      if (this.lastGood === undefined && this.lastGoodCopy) {
        const c = readJson(lastGoodName(this.file), { kind: this.kind });
        if (c.ok && c.value !== undefined) { this.lastGood = c.value; this.fromCopy = true; }
      }
    } else this.entry.reason = r.error;
    return this.lastGood;
  }

  // Replace the value through fn(current) -> new value (current is {} -equivalent: undefined when the file is missing). Reads first;
  // a file that is still damaged is refused, never written over. Returns the value written.
  update(fn, { space = 2, mode, newline = false } = {}) {
    const cur = this.load();
    if (this.entry) throw this.refusal();
    const next = fn(cur);
    this.keepLastGood(cur);
    writeJsonAtomic(this.file, next, { space, mode, newline });
    this.lastGood = next; this.fromCopy = false;
    return next;
  }
  // The file as it is now (it just read fine) is kept as <name>.last-good.json before it is replaced.
  keepLastGood(cur) {
    if (!this.lastGoodCopy || cur === undefined) return;
    try { const to = lastGoodName(this.file), tmp = `${to}.${process.pid}.tmp`; copyFileSync(this.file, tmp); renameRetry(tmp, to); }
    catch (e) { console.warn(`Could not keep ${basename(lastGoodName(this.file))}: ${e.message}`); }
  }
  // The same, for a caller that has the whole value already.
  write(value, opts) { return this.update(() => value, opts); }
  // Throws if the file is damaged now (re-reads). A caller about to change memory first calls this, so memory and file never disagree.
  assertWritable() { this.load(); if (this.entry) throw this.refusal(); }

  refusal() {
    const e = this.entry;
    return new DamagedFileError(
      `${this.name} is damaged (${e.reason}), so nothing was saved. ${e.copy ? `A copy was kept as ${e.copy}. ` : ''}Repair ${this.name} by hand, or delete it to start fresh; saving works again as soon as it reads.`,
      { file: this.file, fileName: this.name, copy: e.copy, reason: e.reason });
  }

  enterDamage(reason) {
    const copy = this.keepCopy();
    this.entry = { file: this.file, name: this.name, copy: copy ? basename(copy) : null, reason: String(reason || 'it will not read'), since: new Date().toISOString() };
    damage.enter(this.entry);
  }
  // One copy beside the file per spell. A copy of exactly these bytes that is already there (an earlier run of the hub) is reused.
  keepCopy() {
    try {
      const dir = dirname(this.file), ext = extname(this.file), stem = basename(this.file, ext);
      const bytes = readFileSync(this.file);
      const prefix = `${stem}.damaged-`;
      for (const f of readdirSync(dir)) {
        if (f.startsWith(prefix) && f.endsWith(ext)) { try { if (readFileSync(join(dir, f)).equals(bytes)) return join(dir, f); } catch { } }
      }
      const base = `${stem}.damaged-${stamp(new Date())}`;
      for (let n = 0; n < 50; n++) {
        const to = join(dir, `${base}${n ? `-${n + 1}` : ''}${ext}`);
        try { copyFileSync(this.file, to, constants.COPYFILE_EXCL); return to; }
        catch (e) { if (e?.code !== 'EEXIST') throw e; }
      }
    } catch (e) { console.warn(`Could not keep a copy of the damaged ${this.name}: ${e.message}`); }
    return null;
  }
}

// What the hub tells a person: one sentence for the thread line and the phone notice.
export function damageNote({ name, copy }) {
  return `${name} in the hub's data folder will not read, so the hub changes nothing in it until it does. ${copy ? `A copy was kept as ${copy}. ` : ''}Repair ${name} by hand (or delete it to start fresh) and saving resumes by itself.`;
}
