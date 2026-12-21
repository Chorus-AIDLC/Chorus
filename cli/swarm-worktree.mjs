// cli/swarm-worktree.mjs
// add-swarm-run-single-agent §3.7 — the writable half of a swarm worker attempt:
//
//   • ensureWorktree: one git worktree per worker at
//     `<repoRoot>/.chorus/swarm-worktrees/<runShort>/<index>` on branch
//     `chorus/swarm/<runShort>/w<index>` created from the run's base SHA. Idempotent: a
//     redelivery, a new attempt or a daemon restart reuses the same path and branch;
//   • acquireLock: `<worktree>/.chorus-swarm.lock` ({ pid, attemptUuid, … }) is the
//     single-writer authority. A live holder from an earlier attempt is interrupted
//     (killProcessTree) and waited for; if it is still alive after the kill timeout — or
//     its identity cannot be confirmed — the start fails with `worktree_busy`. Ambiguity
//     always errs toward "alive / busy", never toward "gone";
//   • inspect / isAncestor: clean/dirty + HEAD, and the `git merge-base --is-ancestor`
//     check that a delivered SHA descends from the attempt's recorded startHead;
//   • removeIfSafe: removes a worktree only when the server marks it merged, the tree is
//     clean and nothing holds its lock. The daemon never merges, rebases or pushes;
//   • createSwarmWorktreeManager: the Waker's `prepareWorktree` plus the cleanup pass that
//     asks the server for each recorded worker's `worktreeState` before removing anything.
//
// Every git call goes through execFile (never a shell). A missing git binary or a cwd
// outside a git repository fails the attempt with `not_a_git_repo`.

import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { killProcessTree } from "./process-killer.mjs";
import { identifyPid, isPidAlive } from "./swarm-worker.mjs";

const NOOP_LOGGER = { info() {}, warn() {}, error() {} };

export const SWARM_WORKTREES_DIR = ".chorus/swarm-worktrees";
export const SWARM_LOCK_FILE = ".chorus-swarm.lock";
export const DEFAULT_KILL_TIMEOUT_MS = 15_000;
const SHA_RE = /^[0-9a-f]{7,40}$/i;
const GIT_TIMEOUT_MS = 30_000;

export class SwarmWorktreeError extends Error {
  /** @param {string} code  The attempt exit reason (not_a_git_repo, worktree_busy, …). */
  constructor(code, message) {
    super(message);
    this.name = "SwarmWorktreeError";
    this.code = code;
    this.exitReason = code;
  }
}

// ===== git (execFile, no shell) =====

/**
 * Run git with an argument vector. Resolves `{ stdout, code }`; rejects only when git
 * itself cannot be started (ENOENT …), so callers can read non-zero exits as answers.
 * @param {string[]} args
 * @param {{ cwd?: string, execFileImpl?: typeof execFile, timeoutMs?: number }} [opts]
 */
export function runGit(args, opts = {}) {
  const run = opts.execFileImpl ?? execFile;
  return new Promise((resolvePromise, reject) => {
    run("git", args, {
      cwd: opts.cwd, encoding: "utf8", windowsHide: true, timeout: opts.timeoutMs ?? GIT_TIMEOUT_MS,
      maxBuffer: 16 * 1024 * 1024,
      // Never let a repo-local hook or credential prompt hang the daemon.
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" },
    }, (error, stdout, stderr) => {
      if (error && typeof error.code !== "number") {
        reject(error);
        return;
      }
      resolvePromise({ stdout: String(stdout ?? ""), stderr: String(stderr ?? ""), code: error ? error.code : 0 });
    });
  });
}

async function gitOk(args, opts) {
  const result = await runGit(args, opts);
  if (result.code !== 0) {
    const err = new Error(`git ${args[0]} failed (${result.code}): ${result.stderr.trim().slice(0, 300)}`);
    err.gitCode = result.code;
    throw err;
  }
  return result.stdout;
}

/** The top level of the repository containing `cwd`, or `not_a_git_repo`. */
export async function resolveRepoRoot(cwd, opts = {}) {
  let result;
  try {
    result = await runGit(["rev-parse", "--show-toplevel"], { ...opts, cwd });
  } catch (error) {
    throw new SwarmWorktreeError("not_a_git_repo", `git is unavailable (${error?.code ?? error})`);
  }
  const top = result.stdout.trim();
  if (result.code !== 0 || !top) throw new SwarmWorktreeError("not_a_git_repo", `${cwd} is not inside a git repository`);
  return resolve(top);
}

export const SWARM_BRANCH_PREFIX = "chorus/swarm/";
const RUN_SHORT_RE = /^[0-9A-Za-z_-]{1,40}$/;

/** Reject anything that could escape `.chorus/swarm-worktrees/` or the `chorus/swarm/` namespace. */
function assertIdentity(runShort, index) {
  if (typeof runShort !== "string" || !RUN_SHORT_RE.test(runShort) || !Number.isSafeInteger(index) || index < 1) {
    throw new SwarmWorktreeError("worktree_conflict", "Invalid swarm worktree identity");
  }
}

export function swarmBranchName(runShort, index) {
  assertIdentity(runShort, index);
  return `${SWARM_BRANCH_PREFIX}${runShort}/w${index}`;
}

export function worktreePathFor(repoRoot, runShort, index) {
  assertIdentity(runShort, index);
  return join(repoRoot, ".chorus", "swarm-worktrees", runShort, String(index));
}

/** The run's short id used in paths and branch names (the server's `run.uuid.slice(0, 8)`). */
export function runShortOf(runUuid) {
  return String(runUuid ?? "").replace(/[^0-9A-Za-z_-]/g, "").slice(0, 8);
}

function samePath(a, b) {
  const norm = (p) => {
    try { return realpathSync.native(p); } catch { return resolve(p); }
  };
  const x = norm(a);
  const y = norm(b);
  return process.platform === "win32" ? x.toLowerCase() === y.toLowerCase() : x === y;
}

async function commonGitDir(repoRoot, opts) {
  const out = (await gitOk(["rev-parse", "--git-common-dir"], { ...opts, cwd: repoRoot })).trim();
  return isAbsolute(out) ? out : resolve(repoRoot, out);
}

/**
 * Make sure the swarm worktrees directory and the lock file are git-ignored. Uses the
 * shared `info/exclude` (it applies to every worktree and never dirties a tracked file).
 * Returns the entries it added.
 */
export async function ensureIgnored(repoRoot, opts = {}) {
  const wanted = [`/${SWARM_WORKTREES_DIR}/`, SWARM_LOCK_FILE];
  const excludePath = join(await commonGitDir(repoRoot, opts), "info", "exclude");
  let current = "";
  try { current = readFileSync(excludePath, "utf8"); } catch { /* absent */ }
  const lines = new Set(current.split(/\r?\n/).map((l) => l.trim()));
  const missing = wanted.filter((entry) => !lines.has(entry) && !lines.has(entry.replace(/^\//, "")));
  if (missing.length) {
    mkdirSync(dirname(excludePath), { recursive: true });
    const prefix = current && !current.endsWith("\n") ? "\n" : "";
    writeFileSync(excludePath, `${current}${prefix}# Chorus swarm worktrees (added by the Chorus daemon)\n${missing.join("\n")}\n`);
  }
  return missing;
}

/** `git worktree list --porcelain` entries: `{ path, head, branch }`. */
export async function listWorktrees(repoRoot, opts = {}) {
  const out = await gitOk(["worktree", "list", "--porcelain"], { ...opts, cwd: repoRoot });
  const entries = [];
  let current = null;
  for (const line of out.split(/\r?\n/)) {
    if (line.startsWith("worktree ")) {
      current = { path: line.slice("worktree ".length), head: null, branch: null };
      entries.push(current);
    } else if (current && line.startsWith("HEAD ")) {
      current.head = line.slice(5);
    } else if (current && line.startsWith("branch ")) {
      current.branch = line.slice(7).replace(/^refs\/heads\//, "");
    }
  }
  return entries;
}

/**
 * Create (or reuse) the worker's worktree. Idempotent:
 *  - a registered worktree at the path on the expected branch is reused as is;
 *  - an existing branch with no worktree is checked out into the path (no reset);
 *  - otherwise `git worktree add -b <branch> <path> <baseSha>`.
 * A path registered on another branch, a non-empty unregistered directory, or a branch
 * checked out elsewhere fails with `worktree_conflict` (nothing is overwritten).
 *
 * @param {{ repoRoot: string, runShort: string, index: number, baseSha: string, branch?: string|null }} params
 * @returns {Promise<{ path: string, branch: string, repoRoot: string, created: boolean }>}
 */
export async function ensureWorktree(params, opts = {}) {
  const { repoRoot, runShort, index, baseSha } = params;
  // Always the daemon's own `chorus/swarm/<runShort>/w<index>`: a branch echoed back by the
  // server that differs (another worker's, a user branch) is refused, never checked out.
  const branch = swarmBranchName(runShort, index);
  if (params.branch && params.branch !== branch) {
    throw new SwarmWorktreeError("worktree_conflict", `Refusing branch ${params.branch}: a swarm worker only uses ${branch}`);
  }
  const path = worktreePathFor(repoRoot, runShort, index);
  const git = (args) => runGit(args, { ...opts, cwd: repoRoot });
  if ((await git(["check-ref-format", "--branch", branch])).code !== 0) {
    throw new SwarmWorktreeError("worktree_conflict", `Invalid swarm branch name ${branch}`);
  }
  await ensureIgnored(repoRoot, opts);
  // A worktree whose directory vanished is still registered; prune makes it addable again.
  await git(["worktree", "prune"]);

  const registered = (await listWorktrees(repoRoot, opts)).find((entry) => samePath(entry.path, path));
  if (registered) {
    if (registered.branch !== branch) {
      throw new SwarmWorktreeError("worktree_conflict", `${path} is checked out on ${registered.branch ?? "a detached HEAD"}, not ${branch}`);
    }
    return { path, branch, repoRoot, created: false };
  }
  if (existsSync(path)) {
    let entries = [];
    try { entries = readdirSync(path); } catch { /* not a directory */ }
    if (entries.length) throw new SwarmWorktreeError("worktree_conflict", `${path} exists and is not a git worktree`);
    try { rmdirSync(path); } catch { /* git reports it below */ }
  }
  mkdirSync(dirname(path), { recursive: true });
  const branchExists = (await git(["show-ref", "--verify", "--quiet", `refs/heads/${branch}`])).code === 0;
  let added;
  if (branchExists) {
    added = await git(["worktree", "add", path, branch]);
  } else {
    if (!SHA_RE.test(String(baseSha ?? ""))) throw new SwarmWorktreeError("base_sha_unavailable", "The run has no valid base SHA");
    if ((await git(["rev-parse", "--verify", "--quiet", `${baseSha}^{commit}`])).code !== 0) {
      throw new SwarmWorktreeError("base_sha_unavailable", `Base commit ${baseSha} is not in this repository`);
    }
    added = await git(["worktree", "add", "-b", branch, path, baseSha]);
  }
  if (added.code !== 0) {
    throw new SwarmWorktreeError("worktree_conflict", `git worktree add failed: ${added.stderr.trim().slice(0, 300)}`);
  }
  return { path, branch, repoRoot, created: true };
}

/**
 * The worktree's state: `{ exists, clean, head, branch, dirty }`. `clean` counts tracked
 * changes and untracked files (ignored files — the lock — never make a tree dirty).
 * Anything git cannot answer reads as not clean.
 */
export async function inspect(path, opts = {}) {
  if (!existsSync(path)) return { exists: false, clean: false, head: null, branch: null, dirty: [] };
  const status = await runGit(["status", "--porcelain=v1", "--untracked-files=all"], { ...opts, cwd: path });
  const head = await runGit(["rev-parse", "HEAD"], { ...opts, cwd: path });
  const branch = await runGit(["symbolic-ref", "--quiet", "--short", "HEAD"], { ...opts, cwd: path });
  const dirty = status.code === 0 ? status.stdout.split(/\r?\n/).filter(Boolean) : ["(status unavailable)"];
  return {
    exists: true,
    clean: status.code === 0 && dirty.length === 0,
    head: head.code === 0 ? head.stdout.trim() : null,
    branch: branch.code === 0 ? branch.stdout.trim() : null,
    dirty,
  };
}

/** `git merge-base --is-ancestor <ancestor> <sha>`: true / false, or null when unanswerable. */
export async function isAncestor(path, ancestor, sha, opts = {}) {
  if (!SHA_RE.test(String(ancestor ?? "")) || !SHA_RE.test(String(sha ?? ""))) return null;
  try {
    const result = await runGit(["merge-base", "--is-ancestor", ancestor, sha], { ...opts, cwd: path });
    if (result.code === 0) return true;
    if (result.code === 1) return false;
    return null;
  } catch {
    return null;
  }
}

/**
 * The daemon's check of a delivered commit (never just the HEAD at exit): `commitSha` must
 * resolve to a commit in this repository, be reachable from the worker's swarm branch and
 * descend from the attempt's startHead (`git merge-base --is-ancestor`, both directions).
 * @returns {Promise<{ resolvedSha: string|null, descendsFromStartHead: boolean, onBranch: boolean, reason: string|null }>}
 */
export async function verifyDeliveredSha(path, { commitSha, startHead, branch }, opts = {}) {
  const fail = (reason, extra = {}) => ({ resolvedSha: null, descendsFromStartHead: false, onBranch: false, reason, ...extra });
  if (!SHA_RE.test(String(commitSha ?? ""))) return fail("invalid_sha");
  if (typeof branch !== "string" || !branch.startsWith(SWARM_BRANCH_PREFIX)) return fail("not_a_swarm_branch");
  if (!existsSync(path)) return fail("worktree_missing");
  let resolved;
  try {
    resolved = await runGit(["rev-parse", "--verify", "--quiet", `${commitSha}^{commit}`], { ...opts, cwd: path });
  } catch {
    return fail("git_unavailable");
  }
  const resolvedSha = resolved.code === 0 ? resolved.stdout.trim().toLowerCase() : null;
  if (!resolvedSha || !/^[0-9a-f]{40}$/.test(resolvedSha)) return fail("sha_not_found");
  const descends = await isAncestor(path, startHead, resolvedSha, opts);
  let onBranch = false;
  try {
    onBranch = (await runGit(["merge-base", "--is-ancestor", resolvedSha, `refs/heads/${branch}`], { ...opts, cwd: path })).code === 0;
  } catch { /* unanswerable = not on branch */ }
  const reason = descends !== true ? "not_descendant_of_start_head" : !onBranch ? "not_on_worker_branch" : null;
  return { resolvedSha, descendsFromStartHead: descends === true, onBranch, reason };
}

/**
 * After the exit report: when the server answers with `verify` (a writable delivery awaiting
 * the daemon's check), run verifyDeliveredSha in the worktree and POST the result. Never throws.
 */
export async function verifyAfterExit(rest, attemptUuid, verify, worktreePath, { logger = NOOP_LOGGER, ...opts } = {}) {
  if (!verify?.deliveryUuid || typeof rest?.verify !== "function") return null;
  let check;
  try {
    check = worktreePath
      ? await verifyDeliveredSha(worktreePath, verify, opts)
      : { resolvedSha: null, descendsFromStartHead: false, onBranch: false, reason: "worktree_unknown" };
  } catch (error) {
    check = { resolvedSha: null, descendsFromStartHead: false, onBranch: false, reason: "check_failed" };
    logger.warn(`[Chorus] swarm SHA check for ${attemptUuid} failed: ${error?.message ?? error}`);
  }
  if (check.reason) logger.warn(`[Chorus] swarm delivery ${verify.deliveryUuid}: commit ${verify.commitSha} not verified (${check.reason})`);
  try {
    return await rest.verify(attemptUuid, { deliveryUuid: verify.deliveryUuid, ...check });
  } catch {
    return null;
  }
}

/** True when the worktree lock names exactly this attempt and pid (restart reconcile ownership proof). */
export function lockNames(worktreePath, attemptUuid, pid) {
  const lock = readLock(worktreePath);
  return Boolean(lock && lock.attemptUuid === attemptUuid && lock.pid === pid);
}

// ===== Worktree lock (single writer) =====

/** In-process holders: lock path → { attemptUuid, pid, child }. Shared by every Waker. */
const processHolders = new Map();
/** Per-path acquisition chain (two attempts of one worker can be in flight at once). */
const acquireChains = new Map();

export function lockPathFor(worktreePath) {
  return join(worktreePath, SWARM_LOCK_FILE);
}

/** The parsed lock, or null when absent / unreadable (unreadable = no claim). */
export function readLock(worktreePath) {
  try {
    const parsed = JSON.parse(readFileSync(lockPathFor(worktreePath), "utf8"));
    return parsed && typeof parsed === "object" && typeof parsed.attemptUuid === "string" ? parsed : null;
  } catch {
    return null;
  }
}

function writeLock(worktreePath, lock) {
  const file = lockPathFor(worktreePath);
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify(lock), { mode: 0o600 });
  renameSync(tmp, file);
}

/**
 * Who holds the lock right now: `free` (no lock, our own attempt, or a provably dead
 * holder), `live` (a holder we may interrupt: an in-process child, or a verified worker
 * pid), or `ambiguous` (alive but its identity cannot be confirmed — never killed, never
 * treated as gone).
 */
function classifyHolder(worktreePath, lock, { attemptUuid, holders, isAlive, identify, selfPid, isRecordedAttempt }) {
  if (!lock || lock.attemptUuid === attemptUuid) return { state: "free" };
  const local = holders.get(lockPathFor(worktreePath));
  if (local && local.attemptUuid === lock.attemptUuid) {
    if (local.child && Number.isSafeInteger(local.child.pid) && isAlive(local.child.pid)) return { state: "live", local };
    if (local.child) return { state: "free" };
    // Still preparing in this process (no child yet): it owns the tree; wait for it.
    return { state: "ambiguous", reason: "starting" };
  }
  if (Number.isSafeInteger(lock.pid) && lock.pid > 0) {
    const identity = identify(lock.pid, lock.command);
    if (identity === "gone") return { state: "free" };
    // Killable only when BOTH the process looks like our worker AND this host's
    // swarm-attempts.json recorded that attempt with that pid — a reused pid that happens to
    // be a group-leading `claude` (an interactive session) is never ours to kill.
    if (identity === "match" && isRecordedAttempt?.(lock.attemptUuid, lock.pid) === true) return { state: "live", pid: lock.pid };
    return { state: "ambiguous", reason: identity === "match" ? "attempt_unrecorded" : "identity_unconfirmed" };
  }
  // Acquired but never spawned: owned by the daemon that wrote it.
  if (Number.isSafeInteger(lock.daemonPid) && lock.daemonPid > 0 && lock.daemonPid !== selfPid && isAlive(lock.daemonPid)) {
    return { state: "ambiguous", reason: "other_daemon" };
  }
  return { state: "free" };
}

/**
 * Take the worktree lock for `attemptUuid`. A live earlier holder is interrupted with
 * killProcessTree and waited for up to `killTimeoutMs`; a holder that is still alive, or
 * whose identity is ambiguous, fails the start with `worktree_busy`.
 *
 * @param {string} worktreePath
 * @param {{ attemptUuid: string, command?: string|null, killTimeoutMs?: number, logger?: any,
 *   killer?: typeof killProcessTree, isAlive?: (pid:number)=>boolean,
 *   identify?: (pid:number, command?:string|null)=>"gone"|"match"|"unknown",
 *   holders?: Map<string, any>, sleep?: (ms:number)=>Promise<void>, pollMs?: number,
 *   killImpl?: (pid:number, signal:string)=>void, isRecordedAttempt?: (attemptUuid:string, pid:number)=>boolean }} opts
 *   killImpl: injectable process.kill for killProcessTree; isRecordedAttempt: the swarm-attempts.json proof
 *   that a foreign lock's pid is this host's recorded worker (absent → never killed, busy)
 * @returns {Promise<{ path: string, lock: object, tookOver: object|null, setPid: (pid:number, child?:any)=>void, release: ()=>void, isHeld: ()=>boolean }>}
 */
export function acquireLock(worktreePath, opts) {
  const file = lockPathFor(worktreePath);
  const previous = acquireChains.get(file) ?? Promise.resolve();
  const next = previous.catch(() => {}).then(() => acquireLockNow(worktreePath, opts));
  const settled = next.catch(() => {});
  acquireChains.set(file, settled);
  settled.then(() => { if (acquireChains.get(file) === settled) acquireChains.delete(file); });
  return next;
}

async function acquireLockNow(worktreePath, opts) {
  const { attemptUuid } = opts;
  if (!attemptUuid) throw new SwarmWorktreeError("worktree_busy", "A worktree lock needs an attempt identity");
  const logger = opts.logger ?? NOOP_LOGGER;
  const holders = opts.holders ?? processHolders;
  const isAlive = opts.isAlive ?? isPidAlive;
  const identify = opts.identify ?? ((pid, command) => identifyPid(pid, command, { isAlive }));
  const killer = opts.killer ?? killProcessTree;
  const killTimeoutMs = opts.killTimeoutMs ?? DEFAULT_KILL_TIMEOUT_MS;
  const sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const pollMs = opts.pollMs ?? 100;
  const selfPid = process.pid;
  const file = lockPathFor(worktreePath);
  const ctx = { attemptUuid, holders, isAlive, identify, selfPid, isRecordedAttempt: opts.isRecordedAttempt ?? null };
  const deadline = Date.now() + killTimeoutMs;

  let lock = readLock(worktreePath);
  let holder = classifyHolder(worktreePath, lock, ctx);
  const tookOver = lock && lock.attemptUuid !== attemptUuid ? { attemptUuid: lock.attemptUuid, pid: lock.pid ?? null } : null;
  let killed = false;
  while (holder.state !== "free") {
    if (holder.state === "live" && !killed) {
      killed = true;
      const target = holder.local?.child ?? { pid: holder.pid };
      logger.warn(`[Chorus] swarm worktree ${worktreePath} is still held by attempt ${lock.attemptUuid} (pid ${target.pid}) — interrupting it`);
      const pid = target.pid;
      Promise.resolve(killer(target, {
        sigintTimeoutMs: Math.max(0, Math.floor(killTimeoutMs / 2)), logger,
        ...(opts.killImpl ? { killImpl: opts.killImpl } : {}),
        hasExited: () => !isAlive(pid),
        waitForExit: async (ms) => {
          const until = Date.now() + ms;
          while (isAlive(pid) && Date.now() < until) await sleep(pollMs);
          return !isAlive(pid);
        },
      })).catch((err) => logger.warn(`[Chorus] swarm worktree lock: kill failed: ${err}`));
    }
    if (Date.now() >= deadline) {
      const why = holder.state === "live" ? "did not exit within the kill timeout" : `cannot be confirmed gone (${holder.reason})`;
      throw new SwarmWorktreeError("worktree_busy", `Worktree ${worktreePath} is held by attempt ${lock?.attemptUuid} whose process ${why}`);
    }
    await sleep(pollMs);
    lock = readLock(worktreePath);
    holder = classifyHolder(worktreePath, lock, ctx);
  }

  const entry = { attemptUuid, pid: null, child: null };
  const record = {
    version: 1, attemptUuid, pid: null, daemonPid: selfPid, command: opts.command ?? null,
    host: hostname(), acquiredAt: new Date().toISOString(),
  };
  writeLock(worktreePath, record);
  holders.set(file, entry);
  if (tookOver) logger.info(`[Chorus] swarm worktree ${worktreePath}: attempt ${attemptUuid} took over from ${tookOver.attemptUuid}`);
  let released = false;
  return {
    path: worktreePath,
    lock: record,
    tookOver,
    /** Record the writer's pid once the process exists (it is the identity a later daemon checks). */
    setPid(pid, child = null) {
      if (released || !Number.isSafeInteger(pid)) return;
      entry.pid = pid;
      entry.child = child;
      const current = readLock(worktreePath);
      if (current?.attemptUuid !== attemptUuid) return;
      record.pid = pid;
      try { writeLock(worktreePath, record); } catch (err) { logger.warn(`[Chorus] swarm worktree lock update failed: ${err?.code ?? err}`); }
    },
    /** Release only if still ours (a successor may have taken over after a kill). */
    release() {
      if (released) return;
      released = true;
      if (holders.get(file) === entry) holders.delete(file);
      if (readLock(worktreePath)?.attemptUuid === attemptUuid) {
        try { unlinkSync(file); } catch { /* already gone */ }
      }
    },
    isHeld: () => !released && readLock(worktreePath)?.attemptUuid === attemptUuid,
  };
}

/** True when some process (in this daemon or a verified / unverifiable other one) holds the lock. */
export function isLockHeld(worktreePath, opts = {}) {
  const lock = readLock(worktreePath);
  if (!lock) return false;
  const holder = classifyHolder(worktreePath, lock, {
    attemptUuid: null, holders: opts.holders ?? processHolders, isAlive: opts.isAlive ?? isPidAlive,
    identify: opts.identify ?? ((pid, command) => identifyPid(pid, command, { isAlive: opts.isAlive ?? isPidAlive })),
    selfPid: process.pid, isRecordedAttempt: opts.isRecordedAttempt ?? null,
  });
  return holder.state !== "free";
}

// ===== Removal =====

/**
 * Remove the worktree only when the server says it was merged, it is clean, and no
 * execution holds it. Never forces; never deletes the branch. Returns
 * `{ removed: true }` or `{ removed: false, reason: "unmerged"|"in_use"|"dirty"|"missing"|"remove_failed" }`.
 * @param {string} path
 * @param {{ merged: boolean, repoRoot?: string, holders?: Map<string, any>, isAlive?: Function, identify?: Function, logger?: any }} opts
 */
export async function removeIfSafe(path, opts) {
  const logger = opts?.logger ?? NOOP_LOGGER;
  if (!opts?.merged) return { removed: false, reason: "unmerged" };
  if (!existsSync(path)) return { removed: false, reason: "missing" };
  if (isLockHeld(path, opts)) return { removed: false, reason: "in_use" };
  const state = await inspect(path, opts);
  if (!state.clean) return { removed: false, reason: "dirty", dirty: state.dirty.slice(0, 20) };
  // A stale lock (dead holder) is ignored by git, but drop it so nothing is left behind.
  try { unlinkSync(lockPathFor(path)); } catch { /* absent */ }
  const cwd = opts.repoRoot && existsSync(opts.repoRoot) ? opts.repoRoot : path;
  const result = await runGit(["worktree", "remove", path], { ...opts, cwd });
  if (result.code !== 0) {
    logger.warn(`[Chorus] swarm worktree ${path} could not be removed: ${result.stderr.trim().slice(0, 200)}`);
    return { removed: false, reason: "remove_failed" };
  }
  // Drop the now-empty run directory (never anything with content).
  try { rmdirSync(dirname(path)); } catch { /* not empty / gone */ }
  return { removed: true };
}

// ===== Manager (Waker + daemon wiring) =====

/**
 * @param {{ store?: ReturnType<typeof import("./swarm-worker.mjs").createSwarmAttemptStore>|null,
 *   agentUuid?: string|null, logger?: any, killTimeoutMs?: number, lockOptions?: object, gitOptions?: object }} [deps]
 */
export function createSwarmWorktreeManager(deps = {}) {
  const logger = deps.logger ?? NOOP_LOGGER;
  const gitOpts = deps.gitOptions ?? {};
  const lockOpts = deps.lockOptions ?? {};
  // A foreign lock's pid may be killed only when this host recorded that attempt with that pid.
  const isRecordedAttempt = (attemptUuid, pid) =>
    (deps.store?.list?.(deps.agentUuid ?? null) ?? []).some((e) => e.attemptUuid === attemptUuid && e.pid === pid);

  /**
   * The Waker's `prepareWorktree({ payload, cwd, command })`: resolve the repo, ensure the
   * worker's worktree, hold its lock, then record `startHead`.
   */
  async function prepareWorktree({ payload, cwd, command = null }) {
    const repoRoot = await resolveRepoRoot(cwd, gitOpts);
    const runShort = runShortOf(payload.runUuid);
    const index = payload.workerIndex;
    const wt = await ensureWorktree({ repoRoot, runShort, index, baseSha: payload.baseSha, branch: payload.branch }, gitOpts);
    const lock = await acquireLock(wt.path, {
      attemptUuid: payload.attemptUuid, command, logger,
      killTimeoutMs: deps.killTimeoutMs ?? DEFAULT_KILL_TIMEOUT_MS, isRecordedAttempt, ...lockOpts,
    });
    let startHead = null;
    try {
      startHead = (await gitOk(["rev-parse", "HEAD"], { ...gitOpts, cwd: wt.path })).trim();
      deps.store?.recordWorktree?.({
        path: wt.path, repoRoot, runUuid: payload.runUuid, workerUuid: payload.workerUuid, index,
        branch: wt.branch, agentUuid: deps.agentUuid ?? null,
      });
    } catch (error) {
      lock.release();
      throw new SwarmWorktreeError("worktree_conflict", `Cannot read the worktree HEAD: ${error?.message ?? error}`);
    }
    return {
      cwd: wt.path,
      path: wt.path,
      branch: wt.branch,
      baseSha: payload.baseSha ?? null,
      workerUuid: payload.workerUuid,
      startHead,
      created: wt.created,
      setPid: (pid, child) => lock.setPid(pid, child),
      /** After exit: check the DELIVERED commit the server names (`verify`) and report it. */
      verifyDelivery: (rest, attemptUuid, verify) => verifyAfterExit(rest, attemptUuid, verify, wt.path, { logger, ...gitOpts }),
      cleanup: () => lock.release(),
    };
  }

  /**
   * Remove the recorded worktrees the server marks `merged` (clean + idle only); report
   * every kept one that the server should list as retained. Runs at daemon start and after
   * a `swarm_run_completed` wake. Never throws; returns per-worktree outcomes.
   *
   * @param {{ rest: { getRun: (runUuid: string) => Promise<any>, reportWorktree?: (workerUuid: string, body: object) => Promise<any> },
   *   runUuid?: string|null }} params
   */
  async function cleanup({ rest, runUuid = null }) {
    const store = deps.store;
    const outcomes = [];
    if (typeof rest?.getRun !== "function") return outcomes;
    const records = (store?.listWorktrees?.(deps.agentUuid ?? null) ?? []).filter((r) => !runUuid || r.runUuid === runUuid);
    const runs = new Map();
    for (const record of records) {
      try {
        if (!runs.has(record.runUuid)) runs.set(record.runUuid, await rest.getRun(record.runUuid));
        const result = runs.get(record.runUuid);
        if (!result?.ok) {
          // A run the server says is gone (404) can never be marked merged: keep the tree.
          outcomes.push({ ...record, action: "kept", reason: "state_unavailable" });
          continue;
        }
        const run = result.data;
        const worker = run?.workers?.find?.((w) => w.uuid === record.workerUuid);
        const state = worker?.worktreeState ?? null;
        if (!worker) {
          outcomes.push({ ...record, action: "kept", reason: "unknown_worker" });
          continue;
        }
        if (state === "removed") {
          if (!existsSync(record.path)) store?.removeWorktree?.(record.path);
          outcomes.push({ ...record, action: "kept", reason: "already_removed" });
          continue;
        }
        if (state === "merged") {
          const removal = await removeIfSafe(record.path, { merged: true, repoRoot: record.repoRoot, logger, isRecordedAttempt, ...gitOpts, ...lockOpts });
          if (removal.removed || removal.reason === "missing") {
            await rest.reportWorktree?.(record.workerUuid, { state: "removed" });
            store?.removeWorktree?.(record.path);
            outcomes.push({ ...record, action: "removed" });
            continue;
          }
          if (removal.reason === "in_use") {
            outcomes.push({ ...record, action: "kept", reason: "in_use" });
            continue;
          }
          await rest.reportWorktree?.(record.workerUuid, { state: "retained", reason: removal.reason });
          outcomes.push({ ...record, action: "retained", reason: removal.reason });
          continue;
        }
        // Not merged: kept. A finished run that never marked it (cancelled) lists it as retained.
        const terminal = ["completed", "partially_failed", "failed", "cancelled"].includes(run.status);
        if (terminal && state !== "retained") {
          await rest.reportWorktree?.(record.workerUuid, { state: "retained", reason: "unmerged" });
          outcomes.push({ ...record, action: "retained", reason: "unmerged" });
        } else {
          outcomes.push({ ...record, action: "kept", reason: state === "retained" ? "retained" : "active" });
        }
      } catch (error) {
        logger.warn(`[Chorus] swarm worktree cleanup for ${record.path} failed: ${error?.message ?? error}`);
        outcomes.push({ ...record, action: "kept", reason: "error" });
      }
    }
    const retained = outcomes.filter((o) => o.action === "retained").length;
    const removed = outcomes.filter((o) => o.action === "removed").length;
    if (removed || retained) logger.info(`[Chorus] swarm worktrees: ${removed} removed, ${retained} retained`);
    return outcomes;
  }

  return { prepareWorktree, cleanup };
}
