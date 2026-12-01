// One async queue of git and gh calls per repository (git panel plan, Phase C1). The git watch's polling and the decisions desk's
// network calls (push, fetch, pull request) take turns here, so two of them never run in one repo at once (a second `git fetch`
// would fight over the same lock files) and neither ever blocks the hub's event loop (no execFileSync).
//
//  - repoKey(dir): the project folder, however it was reached: a worktree under <project>/.claude/worktrees/<x> belongs to that project.
//  - queueFor(dir).run(fn): runs fn after everything queued before it; one failing call never stops the ones behind it.
//  - runCmd(cmd, args, { cwd, timeout }): execFile as a promise; rejects with an Error that carries .code, .stderr and .killed (timeout).
//  - queuedRunner(dir, { timeout }): the runner GitWatch is given: (cmd, args, cwd) -> Promise<stdout>, 15 s per command by default.
import { execFile } from 'node:child_process';
import { resolve } from 'node:path';

export const COMMAND_TIMEOUT_MS = 15000;

const slash = p => resolve(String(p)).replace(/\\/g, '/').replace(/\/+$/, '');
export function repoKey(dir) {
  const s = slash(dir);
  const i = s.toLowerCase().indexOf('/.claude/worktrees/');
  return (i >= 0 ? s.slice(0, i) : s).toLowerCase();
}

export class RepoQueue {
  constructor() { this.tail = Promise.resolve(); this.waiting = 0; }
  run(fn) {
    this.waiting++;
    const job = this.tail.then(() => fn(), () => fn());
    this.tail = job.catch(() => { }).then(() => { this.waiting--; });
    return job;
  }
}
const queues = new Map();
export const queueFor = dir => { const k = repoKey(dir); if (!queues.has(k)) queues.set(k, new RepoQueue()); return queues.get(k); };
export const forgetQueues = () => queues.clear();

export function runCmd(cmd, args, { cwd, timeout = COMMAND_TIMEOUT_MS, execFileFn = execFile } = {}) {
  return new Promise((res, rej) => execFileFn(cmd, args, { cwd, timeout, windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (e, out, err) => {
    if (!e) return res(String(out));
    const msg = new Error(String(err || e.message).trim() || 'command failed');
    Object.assign(msg, { code: e.code, stderr: String(err || ''), killed: !!e.killed });
    rej(msg);
  }));
}

export function queuedRunner(dir, { timeout = COMMAND_TIMEOUT_MS, execFileFn } = {}) {
  const q = queueFor(dir);
  return (cmd, args, cwd = dir) => q.run(() => runCmd(cmd, args, { cwd, timeout, execFileFn }));
}
