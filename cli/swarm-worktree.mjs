// cli/swarm-worktree.mjs
// add-swarm-run-single-agent §3.7 — the writable half of a swarm worker attempt:
//
//   • ensureWorktree: one git worktree per worker at
//     `<repoRoot>/.chorus/swarm-worktrees/<runShort>/<index>` on branch
//     `chorus/swarm/<runShort>/w<index>` created from the run's base SHA. Idempotent: a
//     redelivery, a new attempt or a daemon restart reuses the same path and branch;
//   • acquireLock: the single-writer authority. The lock lives OUTSIDE the worker-writable
//     tree, in the repository's git common dir
//     (`<common>/chorus-swarm-locks/<runShort>-w<index>-<hash>.lock/g<generation>.lock`,
//     { pid, attemptUuid, … }), so `git clean -fdx` / `rm` in the worktree cannot drop it.
//     A claim is a new, higher generation file created with `link` (one creator wins), and it
//     stands only while no higher generation exists — a stale claim is never deleted by path
//     to free the lock, so two daemon processes can never both hold it (see the lock section).
//     An in-process holder is authoritative even when the lock files are missing. A live
//     holder from an earlier attempt is interrupted (killProcessTree) and waited for; if it is
//     still alive after the kill timeout — or its identity cannot be confirmed — the start
//     fails with `worktree_busy`. A second start of the SAME attempt while it is still running
//     (a redelivered wake) fails immediately with `attempt_already_running`, which the Waker
//     drops without reporting an exit. Ambiguity always errs toward "alive / busy", never
//     toward "gone";
//   • prepareWorktree start checks, under the lock: the tree must be clean (a retry never
//     starts on the previous attempt's uncommitted leftovers — it fails with
//     `worktree_dirty` and the leftovers are kept for the operator; nothing is stashed or
//     reset), and the HEAD recorded as `startHead` must descend from the run's base SHA
//     (`start_head_diverged` otherwise, e.g. after a worker `git reset --hard` elsewhere);
//   • inspect / isAncestor: clean/dirty + HEAD, and the `git merge-base --is-ancestor`
//     check that a delivered SHA descends from the attempt's recorded startHead;
//   • removeIfSafe: removes a worktree only when the server marks it merged, the tree is
//     clean and nothing holds its lock — holding a non-interrupting removal claim on the lock
//     from the clean check through `git worktree remove`. The daemon never merges, rebases or
//     pushes;
//   • createSwarmWorktreeManager: the Waker's `prepareWorktree` plus the cleanup pass that
//     asks the server for each recorded worker's `worktreeState` before removing anything.
//
// Every git call goes through execFile (never a shell) and is hardened against config a
// writable worker can plant (it shares the repository's `.git/config`, `config.worktree`,
// `info/attributes` and the worktree's `.gitattributes`), so the daemon's own checks
// (status, merge-base, worktree add / remove) never run a command the worker chose:
//   - `-c core.fsmonitor=false -c core.hooksPath=<null device>`: no fsmonitor command, no hooks;
//   - `-c core.attributesFile=<null device>` and env `GIT_ATTR_NOSYSTEM=1`: no global / system
//     attributes file;
//   - env: every inherited `GIT_*` variable is dropped (a GIT_DIR / GIT_WORK_TREE /
//     GIT_CONFIG_* in the daemon's env cannot redirect a check), then `GIT_CONFIG_NOSYSTEM=1`,
//     `GIT_TERMINAL_PROMPT=0`, `GIT_OPTIONAL_LOCKS=0`;
//   - filter drivers: attributes can still name a filter from the worktree's `.gitattributes`
//     or `info/attributes`, and the content-comparing commands (status, worktree add/remove,
//     …) would run its `clean` / `smudge` / `process` command. Before each such command the
//     daemon lists `filter.*` with `git config --show-scope` (reading config runs nothing) and,
//     for every driver that a worker-writable scope (`local`, `worktree`) defines or
//     overrides, passes `-c filter.<name>.{clean,smudge,process}=<the operator's global value,
//     or empty>` and `-c filter.<name>.required=<global value, or false>`. An empty driver
//     command is "no filter" to git, so a planted driver never runs, while the operator's own
//     global drivers (e.g. git-lfs) keep working. A driver name git's `-c` cannot express
//     (contains `=`) refuses the command (read as "not clean");
//   - `status --ignore-submodules=all`: no recursion into a submodule's own config.
// This keeps the daemon's verification results trustworthy; it is not an identity boundary
// (the worker runs as the same OS user and could edit ~/.gitconfig). A missing git binary or
// a cwd outside a git repository fails the attempt with `not_a_git_repo`.

import { execFile, execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  existsSync, linkSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmdirSync,
  statSync, unlinkSync, writeFileSync,
} from "node:fs";
import { devNull, hostname } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { killProcessTree } from "./process-killer.mjs";
import { identifyPid, isPidAlive } from "./swarm-worker.mjs";

const NOOP_LOGGER = { info() {}, warn() {}, error() {} };

export const SWARM_WORKTREES_DIR = ".chorus/swarm-worktrees";
/** The pre-0.26 in-tree lock name: still git-ignored so an old file never dirties a tree. */
export const SWARM_LOCK_FILE = ".chorus-swarm.lock";
export const SWARM_LOCKS_DIR = "chorus-swarm-locks";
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

export const GIT_HARDENING_ARGS = Object.freeze([
  "-c", "core.fsmonitor=false", "-c", `core.hooksPath=${devNull}`, "-c", `core.attributesFile=${devNull}`,
]);

/** The daemon's git environment: the inherited env minus every `GIT_*`, plus the hardening vars. */
export function sanitizedGitEnv(base = process.env) {
  const env = {};
  for (const [k, v] of Object.entries(base)) {
    if (!/^GIT_/i.test(k)) env[k] = v;
  }
  return { ...env, GIT_CONFIG_NOSYSTEM: "1", GIT_ATTR_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" };
}

/** Commands that may run a filter driver (they compare or write worktree content). */
const FILTER_COMMANDS = new Set(["status", "worktree", "checkout", "switch", "restore", "reset", "diff", "diff-index", "diff-files",
  "ls-files", "update-index", "add", "stash", "commit", "merge", "rebase", "cherry-pick", "apply", "read-tree"]);
const FILTER_VARS = ["clean", "smudge", "process"];
const TRUSTED_SCOPES = new Set(["global", "command"]);

function execGit(run, args, opts) {
  return new Promise((resolvePromise, reject) => {
    run("git", args, {
      cwd: opts.cwd, encoding: "utf8", windowsHide: true, timeout: opts.timeoutMs ?? GIT_TIMEOUT_MS,
      maxBuffer: 16 * 1024 * 1024, env: sanitizedGitEnv(opts.env ?? process.env),
    }, (error, stdout, stderr) => {
      if (error && typeof error.code !== "number") {
        reject(error);
        return;
      }
      resolvePromise({ stdout: String(stdout ?? ""), stderr: String(stderr ?? ""), code: error ? error.code : 0 });
    });
  });
}

/** `filter.<name>.<var>` → [name, var], or null. */
function splitFilterKey(key) {
  const m = /^filter\.(.+)\.([^.]+)$/s.exec(key);
  return m ? [m[1], m[2].toLowerCase()] : null;
}

/**
 * The `-c` overrides that neutralise every filter driver a worker-writable config scope
 * defines (see the header). `{ args }`, or `{ refused }` when a driver cannot be overridden.
 */
export async function filterOverrideArgs(opts = {}) {
  const run = opts.execFileImpl ?? execFile;
  // `filterCwd`: list the config the filter would actually be read from (`worktree remove`
  // runs its clean check inside the target worktree, whose config.worktree the repo root
  // does not see).
  opts = { ...opts, cwd: opts.filterCwd ?? opts.cwd };
  const base = [...GIT_HARDENING_ARGS, "config", "--null"];
  let entries = [];
  let scoped = true;
  let listed = await execGit(run, [...base, "--show-scope", "--get-regexp", "^filter\\."], opts);
  if (listed.code > 1) {
    // git < 2.26 has no --show-scope: treat every driver as untrusted.
    scoped = false;
    listed = await execGit(run, [...base, "--get-regexp", "^filter\\."], opts);
    if (listed.code > 1) return { args: [] }; // unreadable config: the command itself fails on it
  }
  const tokens = listed.stdout.split("\0").filter((t) => t !== "");
  if (scoped) {
    for (let i = 0; i + 1 < tokens.length; i += 2) entries.push({ scope: tokens[i], raw: tokens[i + 1] });
  } else {
    entries = tokens.map((raw) => ({ scope: "unknown", raw }));
  }
  const trusted = new Map();
  const untrustedNames = new Set();
  for (const { scope, raw } of entries) {
    const nl = raw.indexOf("\n");
    const key = nl === -1 ? raw : raw.slice(0, nl);
    const value = nl === -1 ? "true" : raw.slice(nl + 1);
    const parts = splitFilterKey(key);
    if (!parts) continue;
    const [name, variable] = parts;
    if (TRUSTED_SCOPES.has(scope)) trusted.set(`${name}\0${variable}`, value);
    else untrustedNames.add(name);
  }
  const args = [];
  for (const name of untrustedNames) {
    if (name.includes("=") || /[\0\n]/.test(name)) return { refused: `filter driver name ${JSON.stringify(name)} cannot be neutralised` };
    for (const variable of FILTER_VARS) args.push("-c", `filter.${name}.${variable}=${trusted.get(`${name}\0${variable}`) ?? ""}`);
    args.push("-c", `filter.${name}.required=${trusted.get(`${name}\0required`) ?? "false"}`);
  }
  return { args };
}

/**
 * Run git with an argument vector. Resolves `{ stdout, code }`; rejects only when git
 * itself cannot be started (ENOENT …), so callers can read non-zero exits as answers.
 * Always hardened (see the header); content-comparing commands also get the filter overrides.
 * @param {string[]} args
 * @param {{ cwd?: string, filterCwd?: string, execFileImpl?: typeof execFile, timeoutMs?: number, env?: NodeJS.ProcessEnv }} [opts]
 */
export async function runGit(args, opts = {}) {
  const run = opts.execFileImpl ?? execFile;
  let filters = [];
  if (FILTER_COMMANDS.has(args[0])) {
    const override = await filterOverrideArgs(opts);
    if (override.refused) return { stdout: "", stderr: `refused: ${override.refused}`, code: 128 };
    filters = override.args;
  }
  return execGit(run, [...GIT_HARDENING_ARGS, ...filters, ...args], opts);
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
 * add-swarm-cross-agent-delegation §5: the repository identity a daemon connection reports
 * at connect time — the realpath of `git rev-parse --git-common-dir` for `cwd` (shared by a
 * repository and every linked worktree of it), or null when `cwd` is not inside a git
 * repository / git is unavailable. Synchronous (it runs once per served path while the SSE
 * listener is built) and hardened like every other daemon git call; never throws.
 * @param {string} cwd
 * @param {{ execFileSyncImpl?: typeof execFileSync, env?: NodeJS.ProcessEnv, timeoutMs?: number }} [opts]
 * @returns {string|null}
 */
export function resolveGitCommonDirSync(cwd, opts = {}) {
  const run = opts.execFileSyncImpl ?? execFileSync;
  try {
    const out = String(run("git", [...GIT_HARDENING_ARGS, "rev-parse", "--git-common-dir"], {
      cwd, encoding: "utf8", windowsHide: true, timeout: opts.timeoutMs ?? 5_000,
      stdio: ["ignore", "pipe", "ignore"], env: sanitizedGitEnv(opts.env ?? process.env),
    }) ?? "").trim();
    if (!out) return null;
    const absolute = isAbsolute(out) ? out : resolve(cwd, out);
    try { return realpathSync.native(absolute); } catch { return resolve(absolute); }
  } catch {
    return null;
  }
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
  const status = await runGit(["status", "--porcelain=v1", "--untracked-files=all", "--ignore-submodules=all"], { ...opts, cwd: path });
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

/** True for a verify POST result worth retrying (no answer, 408, 429, 5xx). */
function verifyRetryable(result) {
  if (result?.ok) return false;
  const status = result?.status ?? null;
  return status === null || status === 408 || status === 429 || status >= 500;
}

/**
 * After the exit report: when the server answers with `verify` (a writable delivery awaiting
 * the daemon's check), run verifyDeliveredSha in the worktree and POST the result.
 *
 * The check uses the daemon's OWN recorded `startHead` and `branch` (`local`), never only the
 * server's echo: a server-supplied value that differs from the local one fails the check
 * (`start_head_mismatch` / `branch_mismatch`), and with no local value the check fails
 * (`start_state_unknown`). The POST is retried with bounded backoff on 408 / 429 / 5xx /
 * network errors.
 *
 * Resolves `true` once the verify settled (accepted, or refused with a final 4xx), `false`
 * when it is still pending after every retry — the caller then keeps the attempt record so
 * the restart reconcile re-sends the exit (whose response names the pending `verify` again).
 * By design that is the ONLY later retry (not the cleanup pass): the in-process retries
 * already cover a transient blip, the next daemon start covers an outage, and meanwhile the
 * delivery simply stays `pending` (finalize refuses to cite it), which is fail-closed.
 * Resolves `true` when there is nothing to verify. Never throws.
 * @param {{ startHead?: string|null, branch?: string|null }|null} [local]
 */
export async function verifyAfterExit(rest, attemptUuid, verify, worktreePath, local = null,
  { logger = NOOP_LOGGER, attempts = 5, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), ...opts } = {}) {
  if (!verify?.deliveryUuid || typeof rest?.verify !== "function") return true;
  const fail = (reason) => ({ resolvedSha: null, descendsFromStartHead: false, onBranch: false, reason });
  let check;
  const startHead = local?.startHead ?? null;
  const branch = local?.branch ?? null;
  try {
    if (!worktreePath) check = fail("worktree_unknown");
    else if (!startHead || !branch) check = fail("start_state_unknown");
    else if (verify.startHead && String(verify.startHead).toLowerCase() !== String(startHead).toLowerCase()) check = fail("start_head_mismatch");
    else if (verify.branch && verify.branch !== branch) check = fail("branch_mismatch");
    else check = await verifyDeliveredSha(worktreePath, { commitSha: verify.commitSha, startHead, branch }, opts);
  } catch (error) {
    check = fail("check_failed");
    logger.warn(`[Chorus] swarm SHA check for ${attemptUuid} failed: ${error?.message ?? error}`);
  }
  if (check.reason) logger.warn(`[Chorus] swarm delivery ${verify.deliveryUuid}: commit ${verify.commitSha} not verified (${check.reason})`);
  for (let i = 0; i < attempts; i++) {
    let result;
    try {
      result = await rest.verify(attemptUuid, { deliveryUuid: verify.deliveryUuid, ...check });
    } catch {
      result = { ok: false, status: null };
    }
    if (!verifyRetryable(result)) {
      if (!result?.ok) logger.warn(`[Chorus] swarm verify for delivery ${verify.deliveryUuid} refused (${result?.status}); not retried`);
      return true;
    }
    if (i < attempts - 1) await sleep(Math.min(8_000, 1_000 * 2 ** i));
  }
  logger.warn(`[Chorus] swarm verify for delivery ${verify.deliveryUuid} could not be reported; the restart reconcile will retry`);
  return false;
}

/**
 * The final HEAD of a revoked worker's retained branch (add-swarm-cross-agent-delegation §6):
 * `refs/heads/<branch>` resolved in the worktree, whether it descends from the run's base SHA,
 * and whether it carries a commit beyond the base. Only reads refs (no filter can run).
 * @returns {Promise<{ headSha: string|null, descendsFromBase: boolean, hasCommits: boolean, reason: string|null }>}
 */
export async function inspectRetainedHead(path, { branch, baseSha }, opts = {}) {
  const fail = (reason) => ({ headSha: null, descendsFromBase: false, hasCommits: false, reason });
  if (typeof branch !== "string" || !branch.startsWith(SWARM_BRANCH_PREFIX)) return fail("not_a_swarm_branch");
  if (!path || !existsSync(path)) return fail("worktree_missing");
  let head;
  let base;
  try {
    head = await runGit(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}^{commit}`], { ...opts, cwd: path });
    base = SHA_RE.test(String(baseSha ?? ""))
      ? await runGit(["rev-parse", "--verify", "--quiet", `${baseSha}^{commit}`], { ...opts, cwd: path })
      : null;
  } catch {
    return fail("git_unavailable");
  }
  const headSha = head.code === 0 ? head.stdout.trim().toLowerCase() : null;
  if (!headSha || !/^[0-9a-f]{40}$/.test(headSha)) return fail("branch_not_found");
  const baseResolved = base && base.code === 0 ? base.stdout.trim().toLowerCase() : null;
  if (!baseResolved) return { headSha, descendsFromBase: false, hasCommits: false, reason: "base_sha_unavailable" };
  const descends = await isAncestor(path, baseResolved, headSha, opts);
  return {
    headSha,
    descendsFromBase: descends === true,
    hasCommits: headSha !== baseResolved,
    reason: descends === true ? null : "not_descendant_of_base",
  };
}

/**
 * Report a revoked worker's retained-branch HEAD (`POST …/swarm-workers/:uuid/retained-head`).
 * Called once the writer is gone: after a late exit report (the attempt had already ended on
 * the server, e.g. revoked) and on the cleanup pass. The server ignores a worker that is not a
 * retained revoked branch. Never throws; resolves the server's answer or null.
 */
export async function reportRetainedHeadOf(rest, workerUuid, path, { branch, baseSha }, { logger = NOOP_LOGGER, ...opts } = {}) {
  if (typeof rest?.reportRetainedHead !== "function" || !workerUuid) return null;
  try {
    const check = await inspectRetainedHead(path, { branch, baseSha }, opts);
    const result = await rest.reportRetainedHead(workerUuid, check);
    if (!result?.ok) logger.warn(`[Chorus] swarm retained-head report for worker ${workerUuid} failed (${result?.status ?? "network"})`);
    return result ?? null;
  } catch (error) {
    logger.warn(`[Chorus] swarm retained-head check for worker ${workerUuid} failed: ${error?.message ?? error}`);
    return null;
  }
}

/** True when the worktree lock names exactly this attempt and pid (restart reconcile ownership proof). */
export function lockNames(worktreePath, attemptUuid, pid) {
  const lock = readLock(worktreePath);
  return Boolean(lock && lock.attemptUuid === attemptUuid && lock.pid === pid);
}

// ===== Worktree lock (single writer) =====
//
// The lock is a directory of GENERATION files, `<dir>/g<000000000001>.lock`, …. The current
// claim is the highest generation; a claim is never deleted or overwritten by anyone but its
// owner. Taking the lock means:
//   1. read the highest generation N and classify its record (free / live / ambiguous / duplicate);
//   2. when free, create generation N+1 with `link` (fails if it exists — one creator wins);
//   3. re-list: the claim stands only if no generation above N+1 exists; otherwise retract it.
// Stale claims are never removed by path to "free" the lock: a dead holder's generation simply
// stays below the new one. Only generations BELOW the current highest are pruned, and the
// highest is never deleted (release marks it `released` in place), so the highest number only
// grows. A process that read a stale view and creates a number that was pruned earlier will
// always see a higher generation in step 3 and retract — no two claims can both stand.

/** In-process holders: lock dir → { attemptUuid, pid, child }. Shared by every Waker. */
const processHolders = new Map();
/** Per-path acquisition chain (two attempts of one worker can be in flight at once). */
const acquireChains = new Map();
const GEN_RE = /^g(\d{12})\.lock$/;
const TMP_STALE_MS = 60_000;

/** The git common dir of `repoRoot`, synchronously (`.git` dir, or a linked worktree's `.git` file). */
function commonGitDirSync(repoRoot) {
  const dotGit = join(repoRoot, ".git");
  let st;
  try { st = statSync(dotGit); } catch { return null; }
  if (st.isDirectory()) return dotGit;
  try {
    const m = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(dotGit, "utf8"));
    if (!m) return null;
    const gitDir = resolve(repoRoot, m[1]);
    let common = gitDir;
    try { common = resolve(gitDir, readFileSync(join(gitDir, "commondir"), "utf8").trim()); } catch { /* not linked */ }
    return common;
  } catch {
    return null;
  }
}

function canonical(p) {
  try { return realpathSync.native(p); } catch { return resolve(p); }
}

/**
 * The lock directory for a swarm worktree: in the repository's git common dir, never in the
 * worktree itself. Derived from the `<repoRoot>/.chorus/swarm-worktrees/<runShort>/<index>`
 * path (never from the worktree's own, worker-writable `.git` file). Null when the path is not
 * a swarm worktree path or the repository cannot be located.
 */
export function lockPathFor(worktreePath) {
  const abs = resolve(String(worktreePath ?? ""));
  const index = basename(abs);
  const runShort = basename(dirname(abs));
  const listDir = dirname(dirname(abs));
  if (basename(listDir) !== "swarm-worktrees" || basename(dirname(listDir)) !== ".chorus") return null;
  if (!RUN_SHORT_RE.test(runShort) || !/^[1-9][0-9]*$/.test(index)) return null;
  const repoRoot = canonical(dirname(dirname(listDir)));
  const common = commonGitDirSync(repoRoot);
  if (!common) return null;
  // Repo roots sharing one common dir (linked worktrees) get distinct locks.
  const tag = createHash("sha256").update(canonical(join(repoRoot, ".chorus", "swarm-worktrees", runShort, index))).digest("hex").slice(0, 12);
  return join(common, SWARM_LOCKS_DIR, `${runShort}-w${index}-${tag}.lock`);
}

/** The file of one lock generation (tests plant records with it). */
export function lockGenerationPath(dir, gen) {
  return join(dir, `g${String(gen).padStart(12, "0")}.lock`);
}

/** The generation numbers present in `dir`, ascending. */
export function lockGenerations(dir) {
  let names = [];
  try { names = readdirSync(dir); } catch { return []; }
  return names.map((n) => GEN_RE.exec(n)).filter(Boolean).map((m) => Number(m[1])).sort((a, b) => a - b);
}

function parseLock(raw) {
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && typeof parsed.attemptUuid === "string" ? parsed : null;
  } catch {
    return null;
  }
}

/** The highest generation and its record (`lock` null when absent, released or unreadable). */
function readCurrent(dir) {
  if (!dir) return { gen: 0, lock: null };
  const gens = lockGenerations(dir);
  const gen = gens.length ? gens[gens.length - 1] : 0;
  if (!gen) return { gen: 0, lock: null };
  let lock = null;
  try { lock = parseLock(readFileSync(lockGenerationPath(dir, gen), "utf8")); } catch { /* pruned meanwhile */ }
  return { gen, lock: lock && !lock.released ? lock : null };
}

/** The parsed current lock, or null when absent / released / unreadable (= no claim). */
export function readLock(worktreePath) {
  return readCurrent(lockPathFor(worktreePath)).lock;
}

function tmpName(dir) {
  return join(dir, `.${process.pid}.${Date.now()}.${randomBytes(4).toString("hex")}.tmp`);
}

/** Create generation `gen` atomically (fully written, then `link`ed in). False when it exists. */
function createGeneration(dir, gen, record) {
  mkdirSync(dir, { recursive: true });
  const tmp = tmpName(dir);
  writeFileSync(tmp, JSON.stringify(record), { mode: 0o600 });
  try {
    linkSync(tmp, lockGenerationPath(dir, gen));
    return true;
  } catch (error) {
    if (error?.code === "EEXIST") return false;
    throw error;
  } finally {
    try { unlinkSync(tmp); } catch { /* gone */ }
  }
}

/** Rewrite OUR OWN generation in place (atomic rename; readers never see a partial file). */
function rewriteOwnGeneration(dir, gen, record) {
  mkdirSync(dir, { recursive: true });
  const tmp = tmpName(dir);
  writeFileSync(tmp, JSON.stringify(record), { mode: 0o600 });
  renameSync(tmp, lockGenerationPath(dir, gen));
}

/** Delete generations strictly below `below` (never the highest) and old temp files. */
function pruneGenerations(dir, below) {
  for (const gen of lockGenerations(dir)) {
    if (gen >= below) break;
    try { unlinkSync(lockGenerationPath(dir, gen)); } catch { /* raced */ }
  }
  let names = [];
  try { names = readdirSync(dir); } catch { return; }
  for (const name of names) {
    if (!name.endsWith(".tmp")) continue;
    try {
      if (Date.now() - statSync(join(dir, name)).mtimeMs > TMP_STALE_MS) unlinkSync(join(dir, name));
    } catch { /* raced */ }
  }
}

/** The recorded process identity of a lock record (null for a pre-identity record). */
function lockIdentity(lock) {
  return lock && (lock.startTime || lock.bootId) ? { startTime: lock.startTime ?? null, bootId: lock.bootId ?? null } : null;
}

/** A pid that is not provably gone (alive, or alive-but-unidentifiable). */
function pidPresent(lock, { identify }) {
  return Number.isSafeInteger(lock.pid) && lock.pid > 0 && identify(lock.pid, lock.command, lockIdentity(lock)) !== "gone";
}

/**
 * Who holds the lock right now:
 *  - `free` (nothing holds it, or the holder is provably dead);
 *  - `duplicate` (this very attempt is already running — a redelivered wake): never a
 *    second writer, never killed;
 *  - `live` (a holder we may interrupt: an in-process child, or a verified worker pid);
 *  - `ambiguous` (alive but its identity cannot be confirmed — never killed, never gone).
 * The in-process holder is consulted FIRST: a lock file the worker deleted does not make a
 * running writer look free.
 */
function classifyHolder(dir, lock, { attemptUuid, holders, isAlive, identify, selfPid, isRecordedAttempt }) {
  const local = holders.get(dir);
  if (local) {
    if (attemptUuid && local.attemptUuid === attemptUuid) return { state: "duplicate", reason: "in_process" };
    if (local.child && Number.isSafeInteger(local.child.pid)) {
      return isAlive(local.child.pid) ? { state: "live", local } : { state: "free" };
    }
    // Still preparing in this process (no child yet): it owns the tree; wait for it.
    return { state: "ambiguous", reason: "starting" };
  }
  if (!lock) return { state: "free" };
  const otherDaemonAlive = Number.isSafeInteger(lock.daemonPid) && lock.daemonPid > 0 && lock.daemonPid !== selfPid && isAlive(lock.daemonPid);
  if (attemptUuid && lock.attemptUuid === attemptUuid) {
    // The same attempt in another daemon process (or one this daemon lost track of).
    if (pidPresent(lock, { identify })) return { state: "duplicate", reason: "other_process" };
    if (!Number.isSafeInteger(lock.pid) && otherDaemonAlive) return { state: "duplicate", reason: "other_daemon" };
    return { state: "free" };
  }
  if (Number.isSafeInteger(lock.pid) && lock.pid > 0) {
    // A recorded start time / boot id that differs from the live process = pid reused: gone.
    const identity = identify(lock.pid, lock.command, lockIdentity(lock));
    if (identity === "gone") return { state: "free" };
    // Killable only when BOTH the process looks like our worker AND this host's
    // swarm-attempts.json recorded that attempt with that pid — a reused pid that happens to
    // be a group-leading `claude` (an interactive session) is never ours to kill.
    if (identity === "match" && isRecordedAttempt?.(lock.attemptUuid, lock.pid) === true) return { state: "live", pid: lock.pid };
    return { state: "ambiguous", reason: identity === "match" ? "attempt_unrecorded" : "identity_unconfirmed" };
  }
  // Acquired but never spawned: owned by the daemon that wrote it.
  if (otherDaemonAlive) return { state: "ambiguous", reason: "other_daemon" };
  return { state: "free" };
}

/**
 * Take the worktree lock for `attemptUuid`. A live earlier holder is interrupted with
 * killProcessTree and waited for up to `killTimeoutMs`; a holder that is still alive, or
 * whose identity is ambiguous, fails the start with `worktree_busy`. The same attempt
 * already running fails at once with `attempt_already_running`.
 *
 * @param {string} worktreePath
 * @param {{ attemptUuid: string, command?: string|null, killTimeoutMs?: number, logger?: any,
 *   killer?: typeof killProcessTree, isAlive?: (pid:number)=>boolean,
 *   identify?: (pid:number, command?:string|null)=>"gone"|"match"|"unknown",
 *   holders?: Map<string, any>, sleep?: (ms:number)=>Promise<void>, pollMs?: number,
 *   killImpl?: (pid:number, signal:string)=>void, isRecordedAttempt?: (attemptUuid:string, pid:number)=>boolean,
 *   beforeClaim?: (gen:number)=>Promise<void>|void, noKill?: boolean }} opts
 *   noKill: never interrupt a live holder — fail with worktree_busy instead (the removal claim)
 *   killImpl: injectable process.kill for killProcessTree; isRecordedAttempt: the swarm-attempts.json proof
 *   that a foreign lock's pid is this host's recorded worker (absent → never killed, busy);
 *   beforeClaim: test seam, awaited between "the holder is free" and creating the next generation
 * @returns {Promise<{ path: string, file: string, gen: number, lock: object, tookOver: object|null, setPid: (pid:number, child?:any)=>void, release: ()=>void, isHeld: ()=>boolean }>}
 */
export function acquireLock(worktreePath, opts) {
  const key = lockPathFor(worktreePath) ?? `invalid:${worktreePath}`;
  const previous = acquireChains.get(key) ?? Promise.resolve();
  const next = previous.catch(() => {}).then(() => acquireLockNow(worktreePath, opts));
  const settled = next.catch(() => {});
  acquireChains.set(key, settled);
  settled.then(() => { if (acquireChains.get(key) === settled) acquireChains.delete(key); });
  return next;
}

async function acquireLockNow(worktreePath, opts) {
  const { attemptUuid } = opts;
  if (!attemptUuid) throw new SwarmWorktreeError("worktree_busy", "A worktree lock needs an attempt identity");
  const dir = lockPathFor(worktreePath);
  if (!dir) throw new SwarmWorktreeError("worktree_conflict", `Cannot locate the lock for ${worktreePath} (not a swarm worktree of a git repository)`);
  const logger = opts.logger ?? NOOP_LOGGER;
  const holders = opts.holders ?? processHolders;
  const isAlive = opts.isAlive ?? isPidAlive;
  const identify = opts.identify ?? ((pid, command, expected) => identifyPid(pid, command, { isAlive, expected }));
  const killer = opts.killer ?? killProcessTree;
  const killTimeoutMs = opts.killTimeoutMs ?? DEFAULT_KILL_TIMEOUT_MS;
  const sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const pollMs = opts.pollMs ?? 100;
  const selfPid = process.pid;
  const ctx = { attemptUuid, holders, isAlive, identify, selfPid, isRecordedAttempt: opts.isRecordedAttempt ?? null };
  const deadline = Date.now() + killTimeoutMs;
  const record = {
    version: 3, attemptUuid, pid: null, daemonPid: selfPid, command: opts.command ?? null,
    host: hostname(), worktree: worktreePath, acquiredAt: null,
  };

  let tookOver = null;
  let killed = false;
  let gen = 0;
  for (;;) {
    const current = readCurrent(dir);
    const holder = classifyHolder(dir, current.lock, ctx);
    if (current.lock && current.lock.attemptUuid !== attemptUuid && !tookOver) {
      tookOver = { attemptUuid: current.lock.attemptUuid, pid: current.lock.pid ?? null };
    }
    if (holder.state === "free") {
      if (opts.beforeClaim) await opts.beforeClaim(current.gen + 1);
      record.acquiredAt = new Date().toISOString();
      if (createGeneration(dir, current.gen + 1, record)) {
        const gens = lockGenerations(dir);
        if (gens[gens.length - 1] === current.gen + 1) {
          gen = current.gen + 1;
          break;
        }
        // A higher claim exists (we created a number below the current highest): retract.
        try { unlinkSync(lockGenerationPath(dir, current.gen + 1)); } catch { /* pruned */ }
      }
      // Lost the race: classify the claim that won (no sleep — it is usually a fresh one).
      if (Date.now() < deadline) continue;
    }
    if (holder.state === "duplicate") {
      throw new SwarmWorktreeError("attempt_already_running", `Attempt ${attemptUuid} is already running in ${worktreePath} (${holder.reason}) — not starting a second writer`);
    }
    if (holder.state === "live" && opts.noKill) {
      throw new SwarmWorktreeError("worktree_busy", `Worktree ${worktreePath} is held by a live attempt (not interrupted: noKill)`);
    }
    if (holder.state === "live" && !killed) {
      killed = true;
      const target = holder.local?.child ?? { pid: holder.pid };
      const heldBy = holder.local?.attemptUuid ?? current.lock?.attemptUuid;
      if (!tookOver) tookOver = { attemptUuid: heldBy, pid: target.pid ?? null };
      logger.warn(`[Chorus] swarm worktree ${worktreePath} is still held by attempt ${heldBy} (pid ${target.pid}) — interrupting it`);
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
      const why = holder.state === "live" ? "did not exit within the kill timeout"
        : holder.state === "free" ? "kept winning the claim race" : `cannot be confirmed gone (${holder.reason})`;
      throw new SwarmWorktreeError("worktree_busy", `Worktree ${worktreePath} is held by attempt ${holder.local?.attemptUuid ?? current.lock?.attemptUuid} whose process ${why}`);
    }
    await sleep(pollMs);
  }
  pruneGenerations(dir, gen);

  const entry = { attemptUuid, pid: null, child: null };
  // A previous in-process holder whose child is gone is superseded.
  holders.set(dir, entry);
  if (tookOver) logger.info(`[Chorus] swarm worktree ${worktreePath}: attempt ${attemptUuid} took over from ${tookOver.attemptUuid}`);
  let released = false;
  const isCurrent = () => {
    const gens = lockGenerations(dir);
    return gens.length === 0 || gens[gens.length - 1] <= gen;
  };
  return {
    path: worktreePath,
    file: lockGenerationPath(dir, gen),
    gen,
    lock: record,
    tookOver,
    /**
     * Record the writer's pid once the process exists, with its `{ startTime, bootId }`
     * (readProcessIdentity): the identity a later daemon must match before it kills the pid.
     */
    setPid(pid, child = null, identity = null) {
      if (released || !Number.isSafeInteger(pid)) return;
      entry.pid = pid;
      entry.child = child;
      record.pid = pid;
      record.startTime = identity?.startTime ?? null;
      record.bootId = identity?.bootId ?? null;
      // Only our own generation is ever written; once superseded it is left alone.
      if (!isCurrent()) {
        logger.warn(`[Chorus] swarm worktree lock for ${worktreePath}: attempt ${attemptUuid} was superseded — pid not recorded`);
        return;
      }
      try {
        rewriteOwnGeneration(dir, gen, record); // re-creates it if the file was deleted
      } catch (err) {
        logger.warn(`[Chorus] swarm worktree lock update for ${worktreePath} failed: ${err?.code ?? err}`);
      }
    },
    /** Release only our own claim: it is marked released in place, never deleted while highest. */
    release() {
      if (released) return;
      released = true;
      if (holders.get(dir) === entry) holders.delete(dir);
      try {
        if (isCurrent()) {
          rewriteOwnGeneration(dir, gen, { ...record, released: true, releasedAt: new Date().toISOString() });
        } else {
          try { unlinkSync(lockGenerationPath(dir, gen)); } catch { /* pruned */ }
        }
      } catch (err) {
        logger.warn(`[Chorus] swarm worktree lock release for ${worktreePath} failed: ${err?.code ?? err}`);
      }
    },
    isHeld: () => !released && holders.get(dir) === entry,
  };
}

/** True when some process (in this daemon or a verified / unverifiable other one) holds the lock. */
export function isLockHeld(worktreePath, opts = {}) {
  const dir = lockPathFor(worktreePath);
  if (!dir) return false;
  const isAlive = opts.isAlive ?? isPidAlive;
  const holder = classifyHolder(dir, readCurrent(dir).lock, {
    attemptUuid: null, holders: opts.holders ?? processHolders, isAlive,
    identify: opts.identify ?? ((pid, command, expected) => identifyPid(pid, command, { isAlive, expected })),
    selfPid: process.pid, isRecordedAttempt: opts.isRecordedAttempt ?? null,
  });
  return holder.state !== "free";
}

/**
 * Retire a lock nobody holds (a dead holder's): older generations are pruned and the stale
 * highest one is marked released in place. Its owner is dead, so it is never written again;
 * a concurrent acquirer only ever creates a HIGHER generation, which this never touches.
 * The one small released marker stays, so the generation number never goes backwards.
 */
function dropStaleLock(worktreePath, opts = {}) {
  const dir = lockPathFor(worktreePath);
  if (dir) {
    try {
      const { gen, lock } = readCurrent(dir);
      if (gen) {
        pruneGenerations(dir, gen);
        if (lock && !isLockHeld(worktreePath, opts)) {
          rewriteOwnGeneration(dir, gen, { ...lock, released: true, releasedAt: new Date().toISOString(), releasedBy: "stale" });
        }
      }
    } catch (err) {
      (opts.logger ?? NOOP_LOGGER).warn(`[Chorus] swarm worktree lock for ${worktreePath} could not be retired: ${err?.code ?? err}`);
    }
  }
  // A pre-0.26 daemon's in-tree lock file.
  try { unlinkSync(join(worktreePath, SWARM_LOCK_FILE)); } catch { /* absent */ }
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
  if (!existsSync(path)) {
    // Already gone: still retire a crashed holder's lock so nothing stale is left behind.
    if (!isLockHeld(path, opts)) dropStaleLock(path, opts);
    return { removed: false, reason: "missing" };
  }
  if (isLockHeld(path, opts)) return { removed: false, reason: "in_use" };
  // Hold a REMOVAL CLAIM on the lock from the clean check through `git worktree remove`: a
  // writer that tries to start meanwhile sees a holder (in-process: still starting; another
  // daemon process: this live daemon) and waits / fails `worktree_busy` instead of starting in
  // a tree that is being removed. The claim never interrupts anyone (noKill, no wait).
  let claim;
  try {
    claim = await acquireLock(path, {
      attemptUuid: `removal:${randomBytes(8).toString("hex")}`, command: null, logger, killTimeoutMs: 0, noKill: true,
      ...(opts.holders ? { holders: opts.holders } : {}), ...(opts.isAlive ? { isAlive: opts.isAlive } : {}),
      ...(opts.identify ? { identify: opts.identify } : {}), ...(opts.isRecordedAttempt ? { isRecordedAttempt: opts.isRecordedAttempt } : {}),
    });
  } catch (error) {
    if (error?.code === "worktree_busy") return { removed: false, reason: "in_use" };
    throw error;
  }
  try {
    const state = await inspect(path, opts);
    if (!state.clean) return { removed: false, reason: "dirty", dirty: state.dirty.slice(0, 20) };
    // A pre-0.26 daemon's in-tree lock file (ignored, but `worktree remove` would refuse it).
    try { unlinkSync(join(path, SWARM_LOCK_FILE)); } catch { /* absent */ }
    const cwd = opts.repoRoot && existsSync(opts.repoRoot) ? opts.repoRoot : path;
    // filterCwd: `worktree remove` runs its clean check inside the target worktree.
    const result = await runGit(["worktree", "remove", path], { ...opts, cwd, filterCwd: path });
    if (result.code !== 0) {
      logger.warn(`[Chorus] swarm worktree ${path} could not be removed: ${result.stderr.trim().slice(0, 200)}`);
      return { removed: false, reason: "remove_failed" };
    }
  } finally {
    claim.release();
  }
  // Drop the now-empty run directory (never anything with content).
  try { rmdirSync(dirname(path)); } catch { /* not empty / gone */ }
  return { removed: true };
}

// ===== Start checks (under the lock) =====

/**
 * The state an attempt may start from, checked after the lock is held. Returns the HEAD to
 * record as `startHead`, or throws:
 *  - `worktree_dirty`: uncommitted or untracked changes (typically an interrupted previous
 *    attempt's leftovers). The retry is refused and the tree is left exactly as it is — the
 *    daemon never stashes, resets or cleans a worker's files; the operator decides;
 *  - `start_head_diverged`: HEAD does not descend from the run's base SHA (a worker moved
 *    the branch onto unrelated history, or a reused branch belongs to another run), so
 *    "descends from startHead" would no longer mean "built on the base";
 *  - `base_sha_unavailable`: the base SHA is missing or not in this repository.
 */
export async function checkStartState(path, baseSha, opts = {}) {
  const state = await inspect(path, opts);
  if (!state.clean) {
    throw new SwarmWorktreeError("worktree_dirty",
      `Worktree ${path} has uncommitted changes from a previous attempt (${state.dirty.slice(0, 5).join(", ")}); it is kept as is`);
  }
  const head = state.head;
  if (!head || !/^[0-9a-f]{40}$/i.test(head)) throw new SwarmWorktreeError("worktree_conflict", `Cannot read the HEAD of ${path}`);
  if (!SHA_RE.test(String(baseSha ?? ""))) throw new SwarmWorktreeError("base_sha_unavailable", "The run has no valid base SHA");
  const resolved = await runGit(["rev-parse", "--verify", "--quiet", `${baseSha}^{commit}`], { ...opts, cwd: path });
  if (resolved.code !== 0) throw new SwarmWorktreeError("base_sha_unavailable", `Base commit ${baseSha} is not in this repository`);
  const descends = await isAncestor(path, resolved.stdout.trim(), head, opts);
  if (descends !== true) {
    throw new SwarmWorktreeError("start_head_diverged", `Worktree HEAD ${head} does not descend from the run's base ${baseSha}`);
  }
  return head;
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
  // A cleanup that found a worktree `in_use` (held by a local attempt) retries ONCE when this
  // manager's lock on that path is released: path -> { runUuid, rest }. The retry goes through
  // `deps.scheduleCleanup(runUuid)` (the daemon's coalesced per-run pass) when wired, else this
  // manager's own `cleanup`. Idempotent: the pass re-reads the server state.
  const retryOnRelease = new Map();
  const releasedLock = (path) => {
    const pending = retryOnRelease.get(path);
    if (!pending) return;
    retryOnRelease.delete(path);
    setImmediate(() => {
      Promise.resolve()
        .then(() => (typeof deps.scheduleCleanup === "function"
          ? deps.scheduleCleanup(pending.runUuid)
          : cleanup({ rest: pending.rest, runUuid: pending.runUuid })))
        .catch((err) => logger.warn(`[Chorus] swarm worktree cleanup retry for ${path} failed: ${err?.message ?? err}`));
    });
  };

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
      startHead = await checkStartState(wt.path, payload.baseSha, gitOpts);
      deps.store?.recordWorktree?.({
        path: wt.path, repoRoot, runUuid: payload.runUuid, workerUuid: payload.workerUuid, index,
        branch: wt.branch, agentUuid: deps.agentUuid ?? null,
      });
    } catch (error) {
      lock.release();
      if (error instanceof SwarmWorktreeError) throw error;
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
      setPid: (pid, child, identity) => lock.setPid(pid, child, identity),
      /** After exit: check the DELIVERED commit the server names (`verify`) and report it. */
      verifyDelivery: (rest, attemptUuid, verify) =>
        verifyAfterExit(rest, attemptUuid, verify, wt.path, { startHead, branch: wt.branch }, { logger, ...gitOpts, ...deps.verifyOptions }),
      /** After a LATE exit (the attempt had already ended, e.g. its executor was revoked): report the branch's final HEAD. */
      reportRetainedHead: (rest) =>
        reportRetainedHeadOf(rest, payload.workerUuid, wt.path, { branch: wt.branch, baseSha: payload.baseSha ?? null }, { logger, ...gitOpts }),
      cleanup: () => {
        lock.release();
        releasedLock(wt.path);
      },
    };
  }

  /**
   * Remove the recorded worktrees the server marks `merged` (clean + idle only); report
   * every kept one that the server should list as retained. Runs at daemon start, after a
   * `swarm_run_completed` wake and on a `swarm_cleanup` control command for one run
   * (harden-swarm-dispatch-resilience D9; `runUuid` filters the records). A removal whose
   * report failed stays recorded (`removedUnreported`): later passes ONLY re-send `removed`
   * (the path is never inspected or removed again — it may hold another worktree by then) and
   * drop the record once the server takes it (`ok: true`) or already says `removed`. A tree
   * found `in_use` by a local attempt is retried once when that attempt releases its lock.
   * Never throws; returns per-worktree outcomes.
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
        const run = result?.ok ? result.data : null;
        const worker = run?.workers?.find?.((w) => w.uuid === record.workerUuid);
        const state = worker?.worktreeState ?? null;
        if (record.removedUnreported) {
          // Already removed by an earlier pass: never touch the path again, only the report.
          if (state === "removed") {
            dropRecord(store, record);
            outcomes.push({ ...record, action: "removed" });
            continue;
          }
          const report = await rest.reportWorktree?.(record.workerUuid, { state: "removed" });
          if (report?.ok === true) {
            dropRecord(store, record);
            outcomes.push({ ...record, action: "removed" });
          } else {
            outcomes.push({ ...record, action: "removed_unreported" });
          }
          continue;
        }
        if (!result?.ok) {
          // A run the server says is gone (404) can never be marked merged: keep the tree.
          outcomes.push({ ...record, action: "kept", reason: "state_unavailable" });
          continue;
        }
        if (!worker) {
          outcomes.push({ ...record, action: "kept", reason: "unknown_worker" });
          continue;
        }
        if (state === "removed") {
          if (!existsSync(record.path)) {
            if (!isLockHeld(record.path, { isRecordedAttempt, ...lockOpts })) dropStaleLock(record.path, { logger, isRecordedAttempt, ...lockOpts });
            store?.removeWorktree?.(record.path);
          }
          outcomes.push({ ...record, action: "kept", reason: "already_removed" });
          continue;
        }
        if (state === "merged") {
          const removal = await removeIfSafe(record.path, { merged: true, repoRoot: record.repoRoot, logger, isRecordedAttempt, ...gitOpts, ...lockOpts });
          if (removal.removed || removal.reason === "missing") {
            const report = await rest.reportWorktree?.(record.workerUuid, { state: "removed" });
            if (report?.ok !== true) {
              // harden-swarm-dispatch-resilience D9: the tree is gone but the server did not take
              // the report (network error, server down, no reporter). Keep the record, marked, so
              // the next pass only re-sends `removed`; drop it only after ok: true.
              store?.recordWorktree?.({ ...record, removedUnreported: true });
              outcomes.push({ ...record, action: "removed_unreported" });
              continue;
            }
            store?.removeWorktree?.(record.path);
            outcomes.push({ ...record, action: "removed" });
            continue;
          }
          if (removal.reason === "in_use") {
            // Retry once this daemon's attempt releases the lock (a foreign holder is retried by
            // the next startup / completion / swarm_cleanup pass).
            retryOnRelease.set(record.path, { runUuid: record.runUuid, rest });
            outcomes.push({ ...record, action: "kept", reason: "in_use" });
            continue;
          }
          await rest.reportWorktree?.(record.workerUuid, { state: "retained", reason: removal.reason });
          outcomes.push({ ...record, action: "retained", reason: removal.reason });
          continue;
        }
        // Not merged: kept. A finished run that never marked it (cancelled) lists it as retained.
        const terminal = ["completed", "partially_failed", "failed", "cancelled"].includes(run.status);
        // A revoked executor's retained branch: report its final HEAD once no writer holds the
        // tree, so the owner has a daemon-verified SHA to authorise (the server dedupes per SHA).
        if (worker.revokedBranch && run.mode === "writable" && !isLockHeld(record.path, { isRecordedAttempt, ...lockOpts })) {
          await reportRetainedHeadOf(rest, record.workerUuid, record.path, { branch: record.branch, baseSha: run.baseSha ?? null },
            { logger, ...gitOpts });
        }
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

/** Drop a `removedUnreported` record — only if the path still maps to THAT record (never a newer one). */
function dropRecord(store, record) {
  if (typeof store?.removeWorktree !== "function") return;
  store.removeWorktree(record.path, { onlyIf: (entry) => entry?.removedUnreported === true && entry?.workerUuid === record.workerUuid });
}
