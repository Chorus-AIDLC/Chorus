// add-swarm-run-single-agent §3.7 — writable swarm worktrees on real temp git repos (under
// os.tmpdir(), removed after each test): create / reuse, git-ignore, the single-writer lock
// (live holder killed and waited for, kill timeout and ambiguous identity → worktree_busy),
// startHead ancestry, safe cleanup driven by the server's worktreeState, and the Waker end
// to end with two writable workers committing in their own worktrees.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFile, execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import {
  GIT_HARDENING_ARGS, SWARM_LOCK_FILE, acquireLock, filterOverrideArgs, sanitizedGitEnv, verifyAfterExit, checkStartState, createSwarmWorktreeManager, ensureWorktree, inspect, inspectRetainedHead, isAncestor, isLockHeld, reportRetainedHeadOf,
  listWorktrees, lockGenerationPath, lockGenerations, lockNames, lockPathFor, readLock, removeIfSafe, resolveGitCommonDirSync, resolveRepoRoot, runGit, swarmBranchName, verifyDeliveredSha, worktreePathFor,
} from "../swarm-worktree.mjs";
import { createSwarmAttemptStore, identifyPid, isPidAlive, prepareSwarmAttempt } from "../swarm-worker.mjs";
import { Waker } from "../waker.mjs";
import { swarmPayload } from "./fixtures/swarm/payload.mjs";

const silent = { info() {}, warn() {}, error() {} };
const RUN = "4f367d62-fe11-4f63-965c-57d523a152a2";
const RUN_SHORT = RUN.slice(0, 8);
// vitest.setup.ts forbids real process.kill signals: kill our own children via their handles.
function testKill(pid, signal) {
  const child = children.find((c) => c.pid === Math.abs(pid));
  if (!child || exited(child)) { const e = new Error("ESRCH"); e.code = "ESRCH"; throw e; }
  child.kill(signal);
}
const FAST_LOCK = { pollMs: 20, sleep: (ms) => new Promise((r) => setTimeout(r, ms)), killImpl: testKill };

const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } }).trim();

let dirs = [];
let children = [];
function tempDir(prefix = "chorus-swarm-wt-") {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
}
function makeRepo() {
  const repo = tempDir();
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.email", "t@example.com");
  git(repo, "config", "user.name", "T");
  git(repo, "config", "commit.gpgsign", "false");
  writeFileSync(join(repo, "README.md"), "base\n");
  git(repo, "add", "README.md");
  git(repo, "commit", "-q", "-m", "base");
  return { repo, base: git(repo, "rev-parse", "HEAD") };
}
function commitFile(cwd, file, text) {
  writeFileSync(join(cwd, file), text);
  git(cwd, "add", file);
  git(cwd, "commit", "-q", "-m", `edit ${file}`);
  return git(cwd, "rev-parse", "HEAD");
}
/** A long-lived detached node process (its own process-group leader). */
function liveProcess({ ignoreSigint = false } = {}) {
  const code = ignoreSigint ? "process.on('SIGINT',()=>{});setInterval(()=>{},1000)" : "setInterval(()=>{},1000)";
  const child = spawn(process.execPath, ["-e", code], { detached: true, stdio: "ignore" });
  children.push(child);
  return child;
}
/** Write a lock record where the daemon keeps it (outside the worktree). */
function plantLock(worktreePath, record) {
  const dir = lockPathFor(worktreePath);
  mkdirSync(dir, { recursive: true });
  const gens = lockGenerations(dir);
  writeFileSync(lockGenerationPath(dir, (gens.at(-1) ?? 0) + 1), record);
}
const exited = (child) => child.exitCode !== null || child.signalCode !== null;

beforeEach(() => { dirs = []; children = []; });
afterEach(() => {
  for (const c of children) { try { c.kill("SIGKILL"); } catch { /* gone */ } }
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

describe("repository resolution", () => {
  it("a non-git cwd or a missing git binary is not_a_git_repo", async () => {
    await expect(resolveRepoRoot(tempDir())).rejects.toMatchObject({ code: "not_a_git_repo" });
    const noGit = (cmd, args, opts, cb) => { const e = new Error("spawn git ENOENT"); e.code = "ENOENT"; cb(e); };
    await expect(resolveRepoRoot(tempDir(), { execFileImpl: noGit })).rejects.toMatchObject({ code: "not_a_git_repo" });
    const { repo } = makeRepo();
    expect(await resolveRepoRoot(join(repo))).toBe(repo);
  });

  it("resolveGitCommonDirSync: one realpath for a repo, its subdirs and linked worktrees; another for a clone; null outside git", () => {
    const { repo } = makeRepo();
    const common = resolveGitCommonDirSync(repo);
    expect(common).toBe(realpathSync(join(repo, ".git")));
    mkdirSync(join(repo, "sub"));
    expect(resolveGitCommonDirSync(join(repo, "sub"))).toBe(common);
    const linked = join(tempDir(), "linked");
    git(repo, "worktree", "add", "-q", "-b", "linked", linked);
    expect(resolveGitCommonDirSync(linked)).toBe(common);
    const clone = join(tempDir(), "clone");
    git(repo, "clone", "-q", repo, clone);
    expect(resolveGitCommonDirSync(clone)).toBe(realpathSync(join(clone, ".git")));
    expect(resolveGitCommonDirSync(clone)).not.toBe(common);
    expect(resolveGitCommonDirSync(tempDir())).toBeNull();
    expect(resolveGitCommonDirSync(join(tempDir(), "missing"))).toBeNull();
    // A GIT_DIR in the daemon env cannot redirect the answer (hardened env).
    expect(resolveGitCommonDirSync(clone, { env: { ...process.env, GIT_DIR: join(repo, ".git") } })).toBe(realpathSync(join(clone, ".git")));
    // git unavailable / empty output → null; a relative answer resolves against the cwd.
    expect(resolveGitCommonDirSync(repo, { execFileSyncImpl: () => { throw Object.assign(new Error("ENOENT"), { code: "ENOENT" }); } })).toBeNull();
    expect(resolveGitCommonDirSync(repo, { execFileSyncImpl: () => "\n" })).toBeNull();
    expect(resolveGitCommonDirSync(repo, { execFileSyncImpl: () => ".git\n" })).toBe(common);
  });

  it("runGit passes an argument vector (no shell): metacharacters stay literal", async () => {
    const { repo } = makeRepo();
    const r = await runGit(["rev-parse", "--verify", "--quiet", "HEAD;touch pwned"], { cwd: repo });
    expect(r.code).not.toBe(0);
    expect(existsSync(join(repo, "pwned"))).toBe(false);
  });
});

describe("ensureWorktree", () => {
  it("creates the worktree on chorus/swarm/<runShort>/w<i> from baseSha, git-ignored, and reuses it idempotently", async () => {
    const { repo, base } = makeRepo();
    commitFile(repo, "later.txt", "main moved on\n"); // baseSha is not main's HEAD
    const first = await ensureWorktree({ repoRoot: repo, runShort: RUN_SHORT, index: 1, baseSha: base });
    expect(first).toMatchObject({ path: worktreePathFor(repo, RUN_SHORT, 1), branch: `chorus/swarm/${RUN_SHORT}/w1`, created: true });
    expect(first.path).toBe(join(repo, ".chorus", "swarm-worktrees", RUN_SHORT, "1"));
    expect(git(first.path, "rev-parse", "HEAD")).toBe(base);
    expect(git(first.path, "symbolic-ref", "--short", "HEAD")).toBe(swarmBranchName(RUN_SHORT, 1));
    // ignored in the main tree: nothing shows as untracked
    expect(git(repo, "status", "--porcelain", "--untracked-files=all")).toBe("");
    expect(readFileSync(join(repo, ".git", "info", "exclude"), "utf8")).toContain("/.chorus/swarm-worktrees/");
    // a second call (new attempt / redelivery) reuses it; a moved branch head is kept
    const head = commitFile(first.path, "a.ts", "a\n");
    const again = await ensureWorktree({ repoRoot: repo, runShort: RUN_SHORT, index: 1, baseSha: base });
    expect(again).toMatchObject({ path: first.path, branch: first.branch, created: false });
    expect(git(first.path, "rev-parse", "HEAD")).toBe(head);
    expect((await listWorktrees(repo)).length).toBe(2);
    expect(readFileSync(join(repo, ".git", "info", "exclude"), "utf8").match(/swarm-worktrees/g)).toHaveLength(1);
  });

  it("re-adds a pruned worktree on its existing branch (no reset), and refuses conflicts", async () => {
    const { repo, base } = makeRepo();
    const wt = await ensureWorktree({ repoRoot: repo, runShort: RUN_SHORT, index: 2, baseSha: base });
    const head = commitFile(wt.path, "b.ts", "b\n");
    rmSync(wt.path, { recursive: true, force: true });
    const back = await ensureWorktree({ repoRoot: repo, runShort: RUN_SHORT, index: 2, baseSha: base });
    expect(back.created).toBe(true);
    expect(git(back.path, "rev-parse", "HEAD")).toBe(head);
    // an unknown base SHA, a foreign non-empty directory, a path on another branch
    await expect(ensureWorktree({ repoRoot: repo, runShort: RUN_SHORT, index: 3, baseSha: "deadbeef" })).rejects.toMatchObject({ code: "base_sha_unavailable" });
    const foreign = worktreePathFor(repo, RUN_SHORT, 4);
    execFileSync("mkdir", ["-p", foreign]);
    writeFileSync(join(foreign, "x"), "x");
    await expect(ensureWorktree({ repoRoot: repo, runShort: RUN_SHORT, index: 4, baseSha: base })).rejects.toMatchObject({ code: "worktree_conflict" });
    await expect(ensureWorktree({ repoRoot: repo, runShort: RUN_SHORT, index: 2, baseSha: base, branch: "other" })).rejects.toMatchObject({ code: "worktree_conflict" });
  });

  it("only ever uses the daemon's own chorus/swarm/<runShort>/w<i> branch and a sanitized path", async () => {
    const { repo, base } = makeRepo();
    git(repo, "branch", "feature-x");
    for (const branch of ["feature-x", `chorus/swarm/${RUN_SHORT}/w2`, "chorus/swarm/other/w1", "main"]) {
      await expect(ensureWorktree({ repoRoot: repo, runShort: RUN_SHORT, index: 1, baseSha: base, branch })).rejects.toMatchObject({ code: "worktree_conflict" });
    }
    expect((await listWorktrees(repo)).length).toBe(1); // nothing was checked out
    for (const [runShort, index] of [["../../..", 1], ["a/b", 1], ["", 1], [RUN_SHORT, 0], [RUN_SHORT, "1/../.."], [RUN_SHORT, 1.5]]) {
      expect(() => worktreePathFor(repo, runShort, index)).toThrow(/identity/);
      expect(() => swarmBranchName(runShort, index)).toThrow(/identity/);
      await expect(ensureWorktree({ repoRoot: repo, runShort, index, baseSha: base })).rejects.toMatchObject({ code: "worktree_conflict" });
    }
    expect(existsSync(join(repo, ".chorus"))).toBe(false);
  });
});

describe("single-writer lock", () => {
  async function worktree() {
    const { repo, base } = makeRepo();
    const wt = await ensureWorktree({ repoRoot: repo, runShort: RUN_SHORT, index: 1, baseSha: base });
    return { repo, base, path: wt.path };
  }

  it("records pid + attemptUuid, is git-ignored, and releases only its own claim", async () => {
    const { path } = await worktree();
    const holders = new Map();
    const lock = await acquireLock(path, { attemptUuid: "att-1", command: process.execPath, holders, ...FAST_LOCK });
    lock.setPid(4242);
    expect(readLock(path)).toMatchObject({ attemptUuid: "att-1", pid: 4242, daemonPid: process.pid });
    // restart reconcile's ownership proof: the lock must name exactly this attempt AND pid
    expect(lockNames(path, "att-1", 4242)).toBe(true);
    expect(lockNames(path, "att-1", 4243)).toBe(false);
    expect(lockNames(path, "att-2", 4242)).toBe(false);
    expect((await inspect(path)).clean).toBe(true); // the lock never dirties the tree
    // the lock lives in the git common dir, never in the worker-writable tree
    expect(lockPathFor(path).startsWith(join(git(path, "rev-parse", "--path-format=absolute", "--git-common-dir"), "chorus-swarm-locks"))).toBe(true);
    expect(lockGenerations(lockPathFor(path))).toEqual([1]);
    expect(existsSync(join(path, SWARM_LOCK_FILE))).toBe(false);
    lock.release();
    expect(readLock(path)).toBeNull(); // marked released in place: the generation never goes back
    expect(lockGenerations(lockPathFor(path))).toEqual([1]);
  });

  it("a live in-process writer is interrupted (killProcessTree) and waited for before the successor holds the lock", async () => {
    const { path } = await worktree();
    const holders = new Map();
    const old = await acquireLock(path, { attemptUuid: "att-1", command: process.execPath, holders, ...FAST_LOCK });
    const writer = liveProcess();
    old.setPid(writer.pid, writer);
    const next = await acquireLock(path, { attemptUuid: "att-2", command: process.execPath, holders, killTimeoutMs: 3000, ...FAST_LOCK });
    expect(isPidAlive(writer.pid)).toBe(false); // gone BEFORE the successor got the lock
    expect(next.tookOver).toMatchObject({ attemptUuid: "att-1", pid: writer.pid });
    expect(readLock(path)).toMatchObject({ attemptUuid: "att-2" });
    old.release(); // the old attempt's late cleanup must not drop the successor's claim
    expect(readLock(path)).toMatchObject({ attemptUuid: "att-2" });
  });

  it("an earlier daemon's verified worker pid is killed; a dead pid is a stale lock", async () => {
    const { path } = await worktree();
    const writer = liveProcess();
    plantLock(path, JSON.stringify({ attemptUuid: "att-old", pid: writer.pid, daemonPid: 999999, command: process.execPath }));
    expect(identifyPid(writer.pid, process.execPath)).toBe("match");
    // Not in swarm-attempts.json: a matching-looking process is still not provably ours → busy, never killed.
    const neverKill = vi.fn();
    await expect(acquireLock(path, { attemptUuid: "att-new", holders: new Map(), killTimeoutMs: 150, ...FAST_LOCK, killer: neverKill,
      isRecordedAttempt: (a, pid) => a === "att-other" && pid === writer.pid })).rejects.toMatchObject({ code: "worktree_busy" });
    expect(neverKill).not.toHaveBeenCalled();
    expect(isPidAlive(writer.pid)).toBe(true);
    const lock = await acquireLock(path, { attemptUuid: "att-new", command: process.execPath, holders: new Map(), killTimeoutMs: 3000, ...FAST_LOCK,
      isRecordedAttempt: (a, pid) => a === "att-old" && pid === writer.pid });
    expect(isPidAlive(writer.pid)).toBe(false);
    lock.release();
    plantLock(path, JSON.stringify({ attemptUuid: "att-dead", pid: 2 ** 22 + 12345, command: "claude" }));
    const killer = vi.fn();
    await acquireLock(path, { attemptUuid: "att-3", holders: new Map(), killer, ...FAST_LOCK });
    expect(killer).not.toHaveBeenCalled();
  });

  it("a writer still alive after the kill timeout fails the start with worktree_busy (no second writer)", async () => {
    const { path } = await worktree();
    const holders = new Map();
    const old = await acquireLock(path, { attemptUuid: "att-1", holders, ...FAST_LOCK });
    const writer = liveProcess();
    old.setPid(writer.pid, writer);
    const killer = vi.fn(async () => ({ killed: false })); // the interrupt never lands
    await expect(acquireLock(path, { attemptUuid: "att-2", holders, killer, killTimeoutMs: 300, ...FAST_LOCK }))
      .rejects.toMatchObject({ code: "worktree_busy" });
    expect(killer).toHaveBeenCalledOnce();
    expect(isPidAlive(writer.pid)).toBe(true);
    expect(readLock(path)).toMatchObject({ attemptUuid: "att-1", pid: writer.pid });
  });

  it("ambiguous identity (alive, but not verifiably the worker — e.g. a Windows .cmd shim mismatch or pid reuse) is busy, never gone, never killed", async () => {
    const { path } = await worktree();
    // Our own pid: alive, but it is not a process-group-leading `claude`.
    plantLock(path, JSON.stringify({ attemptUuid: "att-old", pid: process.pid, command: "/usr/local/bin/claude" }));
    expect(identifyPid(process.pid, "/usr/local/bin/claude")).toBe("unknown");
    const killer = vi.fn();
    await expect(acquireLock(path, { attemptUuid: "att-2", holders: new Map(), killer, killTimeoutMs: 200, ...FAST_LOCK, isRecordedAttempt: () => true }))
      .rejects.toMatchObject({ code: "worktree_busy" });
    expect(killer).not.toHaveBeenCalled();
    // A probe failure on a live pid is also ambiguous.
    const failing = () => { throw new Error("ps failed"); };
    expect(identifyPid(process.pid, "claude", { exec: failing })).toBe("unknown");
    // An acquired-but-unspawned lock of another live daemon is ambiguous too.
    plantLock(path, JSON.stringify({ attemptUuid: "att-old", pid: null, daemonPid: liveProcess().pid }));
    await expect(acquireLock(path, { attemptUuid: "att-2", holders: new Map(), killer, killTimeoutMs: 100, ...FAST_LOCK }))
      .rejects.toMatchObject({ code: "worktree_busy" });
  });

  it("the lock is outside the tree: a deleted lock file does not free a live in-process writer", async () => {
    const { repo, path } = await worktree();
    const holders = new Map();
    const old = await acquireLock(path, { attemptUuid: "att-1", command: process.execPath, holders, ...FAST_LOCK });
    const writer = liveProcess();
    old.setPid(writer.pid, writer);
    // The worker cleans its tree: the lock is not in it.
    git(path, "clean", "-fdx");
    expect(readLock(path)).toMatchObject({ attemptUuid: "att-1", pid: writer.pid });
    // Even with the lock file gone, the in-process holder still counts.
    rmSync(lockPathFor(path), { recursive: true });
    expect(readLock(path)).toBeNull();
    expect(isLockHeld(path, { holders })).toBe(true);
    expect(await removeIfSafe(path, { merged: true, repoRoot: repo, holders })).toEqual({ removed: false, reason: "in_use" });
    expect(existsSync(path)).toBe(true);
    // A successor still has to stop the live writer first.
    const next = await acquireLock(path, { attemptUuid: "att-2", command: process.execPath, holders, killTimeoutMs: 3000, ...FAST_LOCK });
    expect(isPidAlive(writer.pid)).toBe(false);
    expect(next.tookOver).toMatchObject({ attemptUuid: "att-1", pid: writer.pid });
    expect(readLock(path)).toMatchObject({ attemptUuid: "att-2" });
    // A holder whose file was deleted re-creates it when it records its pid.
    rmSync(lockPathFor(path), { recursive: true });
    next.setPid(4242);
    expect(readLock(path)).toMatchObject({ attemptUuid: "att-2", pid: 4242 });
    next.release();
    expect(readLock(path)).toBeNull();
  });

  it("a superseded holder never writes over the newer claim and says so in the log; a failed release is logged", async () => {
    const { path } = await worktree();
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const lock = await acquireLock(path, { attemptUuid: "att-1", holders: new Map(), logger, ...FAST_LOCK });
    plantLock(path, JSON.stringify({ attemptUuid: "att-newer", pid: null, daemonPid: liveProcess().pid }));
    lock.setPid(4242);
    expect(readLock(path)).toMatchObject({ attemptUuid: "att-newer", pid: null });
    expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(/superseded/));
    lock.release();
    expect(readLock(path)).toMatchObject({ attemptUuid: "att-newer" });
    expect(lockGenerations(lockPathFor(path))).toEqual([2]); // our older claim is gone
    // A release that cannot write its marker is logged, not swallowed.
    const other = await worktree();
    const held = await acquireLock(other.path, { attemptUuid: "att-x", holders: new Map(), logger, ...FAST_LOCK });
    const dir = lockPathFor(other.path);
    rmSync(dir, { recursive: true });
    writeFileSync(dir, "not a directory");
    held.release();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(/release .* failed/));
  });

  it("a redelivered wake for the same attempt while it runs is attempt_already_running (no second writer, nothing killed)", async () => {
    const { path } = await worktree();
    const holders = new Map();
    const first = await acquireLock(path, { attemptUuid: "att-1", command: process.execPath, holders, ...FAST_LOCK });
    const killer = vi.fn();
    // Not spawned yet, then spawned: both refuse at once.
    await expect(acquireLock(path, { attemptUuid: "att-1", holders, killer, ...FAST_LOCK })).rejects.toMatchObject({ code: "attempt_already_running" });
    const writer = liveProcess();
    first.setPid(writer.pid, writer);
    const started = Date.now();
    await expect(acquireLock(path, { attemptUuid: "att-1", holders, killer, killTimeoutMs: 5000, ...FAST_LOCK })).rejects.toMatchObject({ code: "attempt_already_running" });
    expect(Date.now() - started).toBeLessThan(2000); // no wait for the kill timeout
    expect(killer).not.toHaveBeenCalled();
    expect(isPidAlive(writer.pid)).toBe(true);
    expect(first.isHeld()).toBe(true);
    expect(readLock(path)).toMatchObject({ attemptUuid: "att-1", pid: writer.pid });
    // Same attempt held by another daemon process (empty in-process map): also refused.
    first.release();
    plantLock(path, JSON.stringify({ attemptUuid: "att-1", pid: writer.pid, daemonPid: 999999, command: process.execPath }));
    await expect(acquireLock(path, { attemptUuid: "att-1", holders: new Map(), killer, ...FAST_LOCK })).rejects.toMatchObject({ code: "attempt_already_running" });
    plantLock(path, JSON.stringify({ attemptUuid: "att-1", pid: null, daemonPid: liveProcess().pid }));
    await expect(acquireLock(path, { attemptUuid: "att-1", holders: new Map(), killer, ...FAST_LOCK })).rejects.toMatchObject({ code: "attempt_already_running" });
    // Once that process is gone, the same attempt may take the stale lock.
    plantLock(path, JSON.stringify({ attemptUuid: "att-1", pid: 2 ** 22 + 12345, command: "claude" }));
    const again = await acquireLock(path, { attemptUuid: "att-1", holders: new Map(), killer, ...FAST_LOCK });
    expect(again.isHeld()).toBe(true);
    again.release();
    expect(killer).not.toHaveBeenCalled();
  });

  it("two daemon processes acquiring at the same instant: exactly one holds the lock", async () => {
    const { path } = await worktree();
    const scriptDir = tempDir("chorus-swarm-lock-script-");
    const script = join(scriptDir, "acquire.mjs");
    const moduleUrl = new URL("../swarm-worktree.mjs", import.meta.url).href;
    writeFileSync(script, `
      const { acquireLock, readLock } = await import(${JSON.stringify(moduleUrl)});
      const [path, attemptUuid, startAt] = process.argv.slice(2);
      while (Date.now() < Number(startAt)) { /* line up the start */ }
      try {
        const lock = await acquireLock(path, { attemptUuid, killTimeoutMs: 400, pollMs: 20 });
        process.stdout.write(JSON.stringify({ attemptUuid, ok: true, seen: readLock(path)?.attemptUuid }));
        await new Promise((r) => setTimeout(r, 1200)); // outlive the others' timeout
        lock.release();
      } catch (error) {
        process.stdout.write(JSON.stringify({ attemptUuid, ok: false, code: error.code }));
      }
    `);
    const startAt = Date.now() + 800;
    const run = (attemptUuid) => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [script, path, attemptUuid, String(startAt)], { stdio: ["ignore", "pipe", "pipe"] });
      children.push(child);
      let out = "";
      let err = "";
      child.stdout.on("data", (d) => { out += d; });
      child.stderr.on("data", (d) => { err += d; });
      child.on("exit", () => { try { resolve(JSON.parse(out)); } catch { reject(new Error(`bad output: ${out} ${err}`)); } });
    });
    const results = await Promise.all(["att-a", "att-b", "att-c", "att-d"].map(run));
    const winners = results.filter((r) => r.ok);
    expect(winners).toHaveLength(1);
    expect(winners[0].seen).toBe(winners[0].attemptUuid);
    expect(results.filter((r) => !r.ok).map((r) => r.code)).toEqual(["worktree_busy", "worktree_busy", "worktree_busy"]);
    expect(readLock(path)).toBeNull(); // the winner released it
  }, 15_000);

  describe("crash-left state raced by real daemon processes", () => {
    /** Spawn acquirers that report when they held the lock; returns their JSON results. */
    async function race(path, specs) {
      const scriptDir = tempDir("chorus-swarm-lock-script-");
      const script = join(scriptDir, "acquire.mjs");
      const moduleUrl = new URL("../swarm-worktree.mjs", import.meta.url).href;
      writeFileSync(script, `
        const { acquireLock } = await import(${JSON.stringify(moduleUrl)});
        const [path, attemptUuid, startAt, claimDelayMs, holdMs, killTimeoutMs] = process.argv.slice(2);
        while (Date.now() < Number(startAt)) { /* line up the start */ }
        try {
          const lock = await acquireLock(path, { attemptUuid, killTimeoutMs: Number(killTimeoutMs), pollMs: 20,
            beforeClaim: () => new Promise((r) => setTimeout(r, Number(claimDelayMs))) });
          const from = Date.now();
          await new Promise((r) => setTimeout(r, Number(holdMs)));
          const to = Date.now();
          lock.release();
          process.stdout.write(JSON.stringify({ attemptUuid, ok: true, from, to, gen: lock.gen }));
        } catch (error) {
          process.stdout.write(JSON.stringify({ attemptUuid, ok: false, code: error.code, message: error.message }));
        }
      `);
      const t0 = Date.now() + 800;
      return Promise.all(specs.map((spec) => new Promise((resolve, reject) => {
        const args = [script, path, spec.attemptUuid, String(t0 + (spec.startMs ?? 0)), String(spec.claimDelayMs ?? 0),
          String(spec.holdMs ?? 1000), String(spec.killTimeoutMs ?? 3000)];
        const child = spawn(process.execPath, args, { stdio: ["ignore", "pipe", "pipe"] });
        children.push(child);
        let out = "";
        let err = "";
        child.stdout.on("data", (d) => { out += d; });
        child.stderr.on("data", (d) => { err += d; });
        child.on("exit", () => { try { resolve(JSON.parse(out)); } catch { reject(new Error(`bad output: ${out} ${err}`)); } });
      })));
    }
    const DEAD = 2 ** 22 + 54321;
    function plantCrashLeftovers(path) {
      plantLock(path, JSON.stringify({ attemptUuid: "att-crashed", pid: DEAD, daemonPid: DEAD + 1, command: "claude" }));
      // What an older build's crashed daemon left behind: a guard file naming a dead pid.
      writeFileSync(`${lockPathFor(path)}.guard`, String(DEAD + 1));
      expect(isPidAlive(DEAD)).toBe(false);
      expect(isPidAlive(DEAD + 1)).toBe(false);
    }
    const noOverlap = (winners) => {
      const sorted = [...winners].sort((a, b) => a.from - b.from);
      for (let i = 1; i < sorted.length; i++) expect(sorted[i].from).toBeGreaterThanOrEqual(sorted[i - 1].to);
    };

    it("two acquirers that both judged the dead holder stale before either claims: exactly one wins", async () => {
      const { path } = await worktree();
      plantCrashLeftovers(path);
      // B claims after 400ms, A (100ms later) after 800ms: both read the stale claim first.
      const results = await race(path, [
        { attemptUuid: "att-B", claimDelayMs: 400, holdMs: 2500 },
        { attemptUuid: "att-A", startMs: 100, claimDelayMs: 800, holdMs: 2500, killTimeoutMs: 1500 },
      ]);
      noOverlap(results.filter((r) => r.ok));
      expect(results.filter((r) => r.ok).map((r) => r.attemptUuid)).toEqual(["att-B"]);
      expect(results.find((r) => r.attemptUuid === "att-A")).toMatchObject({ ok: false, code: "worktree_busy" });
      expect(readLock(path)).toBeNull();
    }, 15_000);

    it("a claim made from a stale view, at a generation pruned meanwhile, is retracted: winners never overlap", async () => {
      const { path } = await worktree();
      plantCrashLeftovers(path);
      // B wins gen 2 and releases; C wins gen 3 (pruning gen 2); A, still acting on its view of
      // gen 1, then re-creates gen 2 — it must see gen 3 and back off.
      const results = await race(path, [
        { attemptUuid: "att-A", claimDelayMs: 1500, holdMs: 500 },
        { attemptUuid: "att-B", holdMs: 300 },
        { attemptUuid: "att-C", startMs: 700, holdMs: 3000 },
      ]);
      const by = Object.fromEntries(results.map((r) => [r.attemptUuid, r]));
      expect(by["att-B"]).toMatchObject({ ok: true, gen: 2 });
      expect(by["att-C"]).toMatchObject({ ok: true, gen: 3 });
      expect(by["att-A"]).toMatchObject({ ok: false, code: "worktree_busy" });
      noOverlap(results.filter((r) => r.ok));
    }, 15_000);

    it("four acquirers released at the same instant over a crashed holder's lock: one winner, the rest busy (3 rounds)", async () => {
      const { path } = await worktree();
      for (let round = 0; round < 3; round++) {
        plantCrashLeftovers(path);
        const results = await race(path, ["a", "b", "c", "d"].map((x) => ({ attemptUuid: `att-${round}-${x}`, holdMs: 900, killTimeoutMs: 500 })));
        expect(results.filter((r) => r.ok)).toHaveLength(1);
        expect(results.filter((r) => !r.ok).map((r) => r.code)).toEqual(["worktree_busy", "worktree_busy", "worktree_busy"]);
      }
    }, 30_000);
  });

  it("identifyPid on Windows: the cmd.exe of a .cmd shim matches; another image is unknown; an absent pid is gone", () => {
    const tasklist = (image) => () => `"${image}","77","Console","1","10,000 K"\r\n`;
    const opts = (exec) => ({ platform: "win32", exec, isAlive: () => true });
    expect(identifyPid(77, "C:\\Users\\u\\AppData\\Roaming\\npm\\claude.cmd", opts(tasklist("cmd.exe")))).toBe("match");
    expect(identifyPid(77, "C:\\tools\\claude.exe", opts(tasklist("claude.exe")))).toBe("match");
    expect(identifyPid(77, "C:\\tools\\claude.exe", opts(tasklist("cmd.exe")))).toBe("unknown");
    expect(identifyPid(77, "C:\\tools\\claude.cmd", opts(tasklist("notepad.exe")))).toBe("unknown");
    expect(identifyPid(77, "claude.cmd", opts(() => "INFO: No tasks are running which match the specified criteria.\r\n"))).toBe("gone");
  });
});

describe("startHead ancestry", () => {
  it("a delivered SHA must descend from the startHead recorded under the lock", async () => {
    const { repo, base } = makeRepo();
    const wt = await ensureWorktree({ repoRoot: repo, runShort: RUN_SHORT, index: 1, baseSha: base });
    const lateCommit = commitFile(wt.path, "old.ts", "attempt 1 work\n");
    const startHead = git(wt.path, "rev-parse", "HEAD"); // attempt 2 starts here
    const delivered = commitFile(wt.path, "new.ts", "attempt 2 work\n");
    expect(await isAncestor(wt.path, startHead, delivered)).toBe(true);
    expect(await isAncestor(wt.path, startHead, startHead)).toBe(true);
    expect(await isAncestor(wt.path, startHead, base)).toBe(false); // older than startHead
    git(repo, "checkout", "-q", "-b", "elsewhere", base);
    const sideline = commitFile(repo, "side.ts", "x\n");
    expect(await isAncestor(wt.path, startHead, sideline)).toBe(false);
    expect(lateCommit).not.toBe(delivered);
    expect(await isAncestor(wt.path, "nothex", delivered)).toBeNull();
  });
});

describe("verifyDeliveredSha: the delivered commit, not the HEAD at exit", () => {
  it("verifies a delivered SHA older than HEAD on its own; rejects bogus, pre-startHead and off-branch SHAs", async () => {
    const { repo, base } = makeRepo();
    const wt = await ensureWorktree({ repoRoot: repo, runShort: RUN_SHORT, index: 1, baseSha: base });
    const branch = swarmBranchName(RUN_SHORT, 1);
    const startHead = commitFile(wt.path, "old.ts", "attempt 1\n");
    const delivered = commitFile(wt.path, "a.ts", "delivered\n");
    const head = commitFile(wt.path, "later.ts", "after delivery\n"); // HEAD at exit ≠ delivered
    expect(head).not.toBe(delivered);
    expect(await verifyDeliveredSha(wt.path, { commitSha: delivered.slice(0, 8), startHead, branch }))
      .toEqual({ resolvedSha: delivered, descendsFromStartHead: true, onBranch: true, reason: null });
    expect(await verifyDeliveredSha(wt.path, { commitSha: "deadbee1", startHead, branch })).toMatchObject({ resolvedSha: null, reason: "sha_not_found" });
    expect(await verifyDeliveredSha(wt.path, { commitSha: base, startHead, branch })).toMatchObject({ descendsFromStartHead: false, reason: "not_descendant_of_start_head" });
    git(repo, "checkout", "-q", "-b", "side", startHead);
    const side = commitFile(repo, "side.ts", "x\n");
    expect(await verifyDeliveredSha(wt.path, { commitSha: side, startHead, branch })).toMatchObject({ descendsFromStartHead: true, onBranch: false, reason: "not_on_worker_branch" });
    expect(await verifyDeliveredSha(wt.path, { commitSha: delivered, startHead, branch: "main" })).toMatchObject({ reason: "not_a_swarm_branch" });
    expect(await verifyDeliveredSha(wt.path, { commitSha: delivered, startHead: null, branch })).toMatchObject({ descendsFromStartHead: false });
  });
});

describe("retained revoked branch: final HEAD report", () => {
  it("inspectRetainedHead reads the branch head, checks it descends from the base and has commits", async () => {
    const { repo, base } = makeRepo();
    const wt = await ensureWorktree({ repoRoot: repo, runShort: RUN_SHORT, index: 1, baseSha: base });
    const branch = swarmBranchName(RUN_SHORT, 1);
    expect(await inspectRetainedHead(wt.path, { branch, baseSha: base }))
      .toEqual({ headSha: base, descendsFromBase: true, hasCommits: false, reason: null });
    const committed = commitFile(wt.path, "a.ts", "committed, never delivered\n");
    expect(await inspectRetainedHead(wt.path, { branch, baseSha: base.slice(0, 8) }))
      .toEqual({ headSha: committed, descendsFromBase: true, hasCommits: true, reason: null });
    expect(await inspectRetainedHead(wt.path, { branch: "main", baseSha: base })).toMatchObject({ headSha: null, reason: "not_a_swarm_branch" });
    expect(await inspectRetainedHead(join(repo, "nope"), { branch, baseSha: base })).toMatchObject({ reason: "worktree_missing" });
    expect(await inspectRetainedHead(wt.path, { branch, baseSha: null })).toMatchObject({ headSha: committed, descendsFromBase: false, reason: "base_sha_unavailable" });
  });

  it("the cleanup pass reports a revoked worker's committed-but-undelivered HEAD; reportRetainedHeadOf never throws", async () => {
    const { repo, base } = makeRepo();
    const store = createSwarmAttemptStore({ path: join(tempDir(), "swarm-attempts.json") });
    const manager = createSwarmWorktreeManager({ store, agentUuid: "agent-1", logger: silent, lockOptions: FAST_LOCK });
    const wt = await manager.prepareWorktree({ payload: swarmPayload({ runUuid: RUN, workerUuid: "w-1", workerIndex: 1,
      attemptUuid: "att-1-1", mode: "writable", baseSha: base, branch: swarmBranchName(RUN_SHORT, 1) }), cwd: repo });
    const head = commitFile(wt.path, "a.ts", "a\n");
    wt.cleanup();
    const rest = {
      getRun: vi.fn(async () => ({ ok: true, data: { status: "aggregating", mode: "writable", baseSha: base,
        workers: [{ uuid: "w-1", worktreeState: "retained", revokedBranch: true }] } })),
      reportWorktree: vi.fn(async () => ({ ok: true })),
      reportRetainedHead: vi.fn(async () => ({ ok: true, data: { recorded: true } })),
    };
    await manager.cleanup({ rest });
    expect(rest.reportRetainedHead.mock.calls).toEqual([["w-1", { headSha: head, descendsFromBase: true, hasCommits: true, reason: null }]]);
    expect(existsSync(wt.path)).toBe(true);
    // The handle's late-exit report uses the same check.
    rest.reportRetainedHead.mockClear();
    await wt.reportRetainedHead(rest);
    expect(rest.reportRetainedHead).toHaveBeenCalledWith("w-1", expect.objectContaining({ headSha: head }));
    // A non-revoked worker is not reported; a failing server is only logged.
    rest.getRun.mockResolvedValue({ ok: true, data: { status: "aggregating", mode: "writable", baseSha: base,
      workers: [{ uuid: "w-1", worktreeState: "retained", revokedBranch: false }] } });
    rest.reportRetainedHead.mockClear();
    await manager.cleanup({ rest });
    expect(rest.reportRetainedHead).not.toHaveBeenCalled();
    expect(await reportRetainedHeadOf({ reportRetainedHead: async () => { throw new Error("down"); } }, "w-1", wt.path,
      { branch: wt.branch, baseSha: base }, { logger: silent })).toBeNull();
    expect(await reportRetainedHeadOf({}, "w-1", wt.path, { branch: wt.branch, baseSha: base })).toBeNull();
  });
});

describe("removeIfSafe + cleanup", () => {
  it("removes only merged + clean + idle worktrees", async () => {
    const { repo, base } = makeRepo();
    const wt = await ensureWorktree({ repoRoot: repo, runShort: RUN_SHORT, index: 1, baseSha: base });
    expect(await removeIfSafe(wt.path, { merged: false })).toEqual({ removed: false, reason: "unmerged" });
    writeFileSync(join(wt.path, "wip.ts"), "uncommitted\n");
    expect(await removeIfSafe(wt.path, { merged: true, repoRoot: repo })).toMatchObject({ removed: false, reason: "dirty" });
    rmSync(join(wt.path, "wip.ts"));
    const holders = new Map();
    const lock = await acquireLock(wt.path, { attemptUuid: "att-1", holders, ...FAST_LOCK });
    const writer = liveProcess();
    lock.setPid(writer.pid, writer);
    expect(await removeIfSafe(wt.path, { merged: true, repoRoot: repo, holders })).toEqual({ removed: false, reason: "in_use" });
    writer.kill("SIGKILL");
    await vi.waitFor(() => expect(isPidAlive(writer.pid)).toBe(false), { timeout: 3000 });
    // the dead holder's stale lock does not block removal
    expect(await removeIfSafe(wt.path, { merged: true, repoRoot: repo, holders })).toEqual({ removed: true });
    expect(existsSync(wt.path)).toBe(false);
    expect(git(repo, "branch", "--list", swarmBranchName(RUN_SHORT, 1))).not.toBe(""); // branch kept
    expect(await removeIfSafe(wt.path, { merged: true })).toEqual({ removed: false, reason: "missing" });
  });

  it("a worktree that is already gone still has a crashed holder's lock retired (and a live one kept)", async () => {
    const { repo, base } = makeRepo();
    const wt = await ensureWorktree({ repoRoot: repo, runShort: RUN_SHORT, index: 1, baseSha: base });
    plantLock(wt.path, JSON.stringify({ attemptUuid: "att-old", pid: 2 ** 22 + 777, command: "claude" }));
    plantLock(wt.path, JSON.stringify({ attemptUuid: "att-crashed", pid: 2 ** 22 + 778, command: "claude" }));
    git(repo, "worktree", "remove", "--force", wt.path);
    expect(readLock(wt.path)).toMatchObject({ attemptUuid: "att-crashed" });
    expect(await removeIfSafe(wt.path, { merged: true, repoRoot: repo })).toEqual({ removed: false, reason: "missing" });
    expect(readLock(wt.path)).toBeNull();
    expect(lockGenerations(lockPathFor(wt.path))).toEqual([2]); // older pruned; the highest kept as a released marker
    // A live holder of a missing tree is not touched.
    const writer = liveProcess();
    plantLock(wt.path, JSON.stringify({ attemptUuid: "att-live", pid: writer.pid, command: process.execPath }));
    expect(await removeIfSafe(wt.path, { merged: true, repoRoot: repo })).toEqual({ removed: false, reason: "missing" });
    expect(readLock(wt.path)).toMatchObject({ attemptUuid: "att-live", pid: writer.pid });
  });

  it("asks the server for each worker's worktreeState: merged+clean removed, dirty/unmerged retained, unknown kept", async () => {
    const { repo, base } = makeRepo();
    const store = createSwarmAttemptStore({ path: join(tempDir(), "swarm-attempts.json") });
    const manager = createSwarmWorktreeManager({ store, agentUuid: "agent-1", logger: silent, lockOptions: FAST_LOCK });
    const prep = async (i, attempt = 1) => {
      const wt = await manager.prepareWorktree({ payload: swarmPayload({ runUuid: RUN, workerUuid: `w-${i}`, workerIndex: i,
        attemptUuid: `att-${i}-${attempt}`, mode: "writable", baseSha: base, branch: swarmBranchName(RUN_SHORT, i) }), cwd: repo });
      wt.cleanup();
      return wt;
    };
    const [w1, w2, w3, w4] = [await prep(1), await prep(2), await prep(3), await prep(4)];
    commitFile(w1.path, "a.ts", "a\n");
    writeFileSync(join(w2.path, "dirty.ts"), "x\n");
    expect(store.listWorktrees("agent-1")).toHaveLength(4);
    const states = { "w-1": "merged", "w-2": "merged", "w-3": "retained", "w-4": "active" };
    const rest = {
      getRun: vi.fn(async () => ({ ok: true, data: { status: "running", workers: Object.entries(states).map(([uuid, worktreeState]) => ({ uuid, worktreeState })) } })),
      reportWorktree: vi.fn(async () => ({ ok: true })),
    };
    const outcomes = await manager.cleanup({ rest });
    expect(rest.getRun).toHaveBeenCalledOnce();
    expect(Object.fromEntries(outcomes.map((o) => [o.workerUuid, [o.action, o.reason ?? null]]))).toEqual({
      "w-1": ["removed", null], "w-2": ["retained", "dirty"], "w-3": ["kept", "retained"], "w-4": ["kept", "active"],
    });
    expect(existsSync(w1.path)).toBe(false);
    expect([w2, w3, w4].every((w) => existsSync(w.path))).toBe(true);
    expect(rest.reportWorktree.mock.calls).toEqual([["w-1", { state: "removed" }], ["w-2", { state: "retained", reason: "dirty" }]]);
    expect(store.listWorktrees("agent-1").map((r) => r.workerUuid).sort()).toEqual(["w-2", "w-3", "w-4"]);
    // a finished run never finalized (cancelled): its active worktree is listed retained
    states["w-4"] = "active";
    rest.getRun.mockResolvedValue({ ok: true, data: { status: "cancelled", workers: [{ uuid: "w-4", worktreeState: "active" }] } });
    rest.reportWorktree.mockClear();
    const after = await manager.cleanup({ rest });
    expect(after.find((o) => o.workerUuid === "w-4")).toMatchObject({ action: "retained", reason: "unmerged" });
    // the server cannot be asked: nothing is removed
    rest.getRun.mockResolvedValue({ ok: false, status: null });
    expect((await manager.cleanup({ rest })).every((o) => o.action === "kept")).toBe(true);
    expect([w2, w3, w4].every((w) => existsSync(w.path))).toBe(true);
  });

  it("a removal whose report failed stays recorded and is re-reported on the next pass (harden D9)", async () => {
    const { repo, base } = makeRepo();
    const store = createSwarmAttemptStore({ path: join(tempDir(), "swarm-attempts.json") });
    const manager = createSwarmWorktreeManager({ store, agentUuid: "agent-1", logger: silent, lockOptions: FAST_LOCK });
    const wt = await manager.prepareWorktree({ payload: swarmPayload({ runUuid: RUN, workerUuid: "w-1", workerIndex: 1,
      attemptUuid: "att-1-1", mode: "writable", baseSha: base, branch: swarmBranchName(RUN_SHORT, 1) }), cwd: repo });
    wt.cleanup();
    const rest = {
      getRun: vi.fn(async () => ({ ok: true, data: { status: "completed", workers: [{ uuid: "w-1", worktreeState: "merged" }] } })),
      reportWorktree: vi.fn(async () => ({ ok: false, status: null, error: "network" })),
    };
    const first = await manager.cleanup({ rest, runUuid: RUN });
    expect(first).toEqual([expect.objectContaining({ workerUuid: "w-1", action: "removed_unreported" })]);
    expect(existsSync(wt.path)).toBe(false);
    expect(store.listWorktrees("agent-1")).toEqual([expect.objectContaining({ workerUuid: "w-1", removedUnreported: true })]);
    // The server is back: the next pass re-sends `removed` and drops the record only after ok: true.
    rest.reportWorktree.mockResolvedValue({ ok: true });
    const second = await manager.cleanup({ rest, runUuid: RUN });
    expect(second).toEqual([expect.objectContaining({ workerUuid: "w-1", action: "removed" })]);
    expect(rest.reportWorktree.mock.calls).toEqual([["w-1", { state: "removed" }], ["w-1", { state: "removed" }]]);
    expect(store.listWorktrees("agent-1")).toEqual([]);
    // A pass for ANOTHER run never touches this run's records.
    expect(await manager.cleanup({ rest, runUuid: "other-run" })).toEqual([]);
  });

  it("a removedUnreported record only re-reports: the path is never touched again, even when it holds another worktree", async () => {
    const { repo, base } = makeRepo();
    const store = createSwarmAttemptStore({ path: join(tempDir(), "swarm-attempts.json") });
    const manager = createSwarmWorktreeManager({ store, agentUuid: "agent-1", logger: silent, lockOptions: FAST_LOCK });
    const wt = await manager.prepareWorktree({ payload: swarmPayload({ runUuid: RUN, workerUuid: "w-1", workerIndex: 1,
      attemptUuid: "att-1-1", mode: "writable", baseSha: base, branch: swarmBranchName(RUN_SHORT, 1) }), cwd: repo });
    wt.cleanup();
    const rest = {
      getRun: vi.fn(async () => ({ ok: true, data: { status: "completed", workers: [{ uuid: "w-1", worktreeState: "merged" }] } })),
      // No response at all (a reporter that resolves undefined) is NOT success.
      reportWorktree: vi.fn(async () => undefined),
    };
    expect(await manager.cleanup({ rest, runUuid: RUN })).toEqual([expect.objectContaining({ action: "removed_unreported" })]);
    expect(existsSync(wt.path)).toBe(false);
    // The path is reused by another (clean, idle) worktree the server would call merged.
    const reused = await ensureWorktree({ repoRoot: repo, runShort: RUN_SHORT, index: 1, baseSha: base });
    expect(reused.path).toBe(wt.path);
    const keep = async (r) => {
      expect(await manager.cleanup({ rest: r, runUuid: RUN })).toEqual([expect.objectContaining({ workerUuid: "w-1", action: "removed_unreported" })]);
      expect(existsSync(wt.path)).toBe(true);
      expect(store.listWorktrees("agent-1")).toEqual([expect.objectContaining({ removedUnreported: true })]);
    };
    await keep(rest); // undefined response
    rest.reportWorktree.mockResolvedValue({ ok: false, status: 503 });
    await keep(rest); // failed report
    await keep({ getRun: rest.getRun }); // no reporter
    rest.getRun.mockResolvedValue({ ok: false, status: null });
    await keep(rest); // server unreachable: still only a report attempt
    expect(rest.reportWorktree.mock.calls.every(([, body]) => body.state === "removed")).toBe(true);
    // ok: true drops the record; the reused tree is left alone.
    rest.getRun.mockResolvedValue({ ok: true, data: { status: "completed", workers: [{ uuid: "w-1", worktreeState: "merged" }] } });
    rest.reportWorktree.mockResolvedValue({ ok: true });
    expect(await manager.cleanup({ rest, runUuid: RUN })).toEqual([expect.objectContaining({ action: "removed" })]);
    expect(store.listWorktrees("agent-1")).toEqual([]);
    expect(existsSync(wt.path)).toBe(true);
    // The server already saying `removed` also drops it, without a report.
    store.recordWorktree({ path: wt.path, repoRoot: repo, runUuid: RUN, workerUuid: "w-1", index: 1, agentUuid: "agent-1", removedUnreported: true });
    rest.getRun.mockResolvedValue({ ok: true, data: { status: "completed", workers: [{ uuid: "w-1", worktreeState: "removed" }] } });
    rest.reportWorktree.mockClear();
    await manager.cleanup({ rest, runUuid: RUN });
    expect(rest.reportWorktree).not.toHaveBeenCalled();
    expect(store.listWorktrees("agent-1")).toEqual([]);
    expect(existsSync(wt.path)).toBe(true);
  });

  it("a cleanup requested while the worktree is in_use runs once after the local lock is released", async () => {
    const { repo, base } = makeRepo();
    const store = createSwarmAttemptStore({ path: join(tempDir(), "swarm-attempts.json") });
    const manager = createSwarmWorktreeManager({ store, agentUuid: "agent-1", logger: silent, lockOptions: FAST_LOCK });
    const wt = await manager.prepareWorktree({ payload: swarmPayload({ runUuid: RUN, workerUuid: "w-1", workerIndex: 1,
      attemptUuid: "att-1-1", mode: "writable", baseSha: base, branch: swarmBranchName(RUN_SHORT, 1) }), cwd: repo });
    const rest = {
      getRun: vi.fn(async () => ({ ok: true, data: { status: "completed", workers: [{ uuid: "w-1", worktreeState: "merged" }] } })),
      reportWorktree: vi.fn(async () => ({ ok: true })),
    };
    expect(await manager.cleanup({ rest, runUuid: RUN })).toEqual([expect.objectContaining({ action: "kept", reason: "in_use" })]);
    expect(existsSync(wt.path)).toBe(true);
    expect(rest.getRun).toHaveBeenCalledTimes(1);
    wt.cleanup(); // the attempt ends: its lock is released
    await vi.waitFor(() => expect(existsSync(wt.path)).toBe(false));
    expect(rest.getRun).toHaveBeenCalledTimes(2);
    expect(rest.reportWorktree.mock.calls).toEqual([["w-1", { state: "removed" }]]);
    expect(store.listWorktrees("agent-1")).toEqual([]);
    // Exactly once: a second release schedules nothing more.
    wt.cleanup();
    await new Promise((r) => setTimeout(r, 50));
    expect(rest.getRun).toHaveBeenCalledTimes(2);
  });

  it("daemon wiring: the in_use retry goes through the daemon's coalesced per-run pass (scheduleCleanup)", async () => {
    const { repo, base } = makeRepo();
    const scheduleCleanup = vi.fn(async () => []);
    const manager = createSwarmWorktreeManager({ logger: silent, lockOptions: FAST_LOCK, scheduleCleanup,
      store: createSwarmAttemptStore({ path: join(tempDir(), "swarm-attempts.json") }), agentUuid: "agent-1" });
    const wt = await manager.prepareWorktree({ payload: swarmPayload({ runUuid: RUN, workerUuid: "w-1", workerIndex: 1,
      attemptUuid: "att-1-1", mode: "writable", baseSha: base, branch: swarmBranchName(RUN_SHORT, 1) }), cwd: repo });
    const rest = {
      getRun: vi.fn(async () => ({ ok: true, data: { status: "completed", workers: [{ uuid: "w-1", worktreeState: "merged" }] } })),
      reportWorktree: vi.fn(async () => ({ ok: true })),
    };
    await manager.cleanup({ rest, runUuid: RUN });
    expect(scheduleCleanup).not.toHaveBeenCalled();
    wt.cleanup();
    await vi.waitFor(() => expect(scheduleCleanup).toHaveBeenCalledExactlyOnceWith(RUN));
    const { readFileSync: read } = await import("node:fs");
    // buildDaemon wires it to cleanupSwarmWorktrees (per-run coalescing).
    expect(read(new URL("../daemon.mjs", import.meta.url), "utf8")).toMatch(/scheduleCleanup: \(runUuid\) => cleanupSwarmWorktrees\(runUuid\)/);
  });

  it("a restart (new manager) reuses the same path and branch, startHead = the current branch head", async () => {
    const { repo, base } = makeRepo();
    const payload = (attempt) => swarmPayload({ runUuid: RUN, workerUuid: "w-1", workerIndex: 1, attempt, attemptUuid: `att-${attempt}`,
      sessionId: `swarm:w-1:${attempt}`, mode: "writable", baseSha: base, branch: swarmBranchName(RUN_SHORT, 1) });
    const first = await createSwarmWorktreeManager({ lockOptions: FAST_LOCK }).prepareWorktree({ payload: payload(1), cwd: repo });
    const head = commitFile(first.path, "a.ts", "a\n");
    first.cleanup();
    const second = await createSwarmWorktreeManager({ lockOptions: FAST_LOCK }).prepareWorktree({ payload: payload(2), cwd: repo });
    expect(second).toMatchObject({ path: first.path, branch: first.branch, startHead: head, created: false });
    expect((await listWorktrees(repo)).length).toBe(2);
    second.cleanup();
  });
});

describe("start checks under the lock: clean tree, startHead anchored to baseSha", () => {
  const payload = (base, attempt) => swarmPayload({ runUuid: RUN, workerUuid: "w-1", workerIndex: 1, attempt, attemptUuid: `att-${attempt}`,
    sessionId: `swarm:w-1:${attempt}`, mode: "writable", baseSha: base, branch: swarmBranchName(RUN_SHORT, 1) });

  it("a retry in a tree left dirty by the previous attempt fails with worktree_dirty; the leftovers are kept and the lock released", async () => {
    const { repo, base } = makeRepo();
    const manager = createSwarmWorktreeManager({ lockOptions: FAST_LOCK });
    const first = await manager.prepareWorktree({ payload: payload(base, 1), cwd: repo });
    writeFileSync(join(first.path, "half-done.ts"), "uncommitted\n");
    writeFileSync(join(first.path, "README.md"), "edited\n");
    first.cleanup();
    await expect(manager.prepareWorktree({ payload: payload(base, 2), cwd: repo })).rejects.toMatchObject({ code: "worktree_dirty", exitReason: "worktree_dirty" });
    expect(readFileSync(join(first.path, "half-done.ts"), "utf8")).toBe("uncommitted\n"); // nothing stashed / cleaned
    expect(readFileSync(join(first.path, "README.md"), "utf8")).toBe("edited\n");
    expect(readLock(first.path)).toBeNull();
    expect(isLockHeld(first.path)).toBe(false);
    // Once the operator commits (or discards) them, the retry starts from the new HEAD.
    git(first.path, "add", "-A");
    git(first.path, "commit", "-q", "-m", "keep");
    const third = await manager.prepareWorktree({ payload: payload(base, 3), cwd: repo });
    expect(third.startHead).toBe(git(first.path, "rev-parse", "HEAD"));
    third.cleanup();
  });

  it("a HEAD that does not descend from baseSha fails with start_head_diverged", async () => {
    const { repo, base: parent } = makeRepo();
    const base = commitFile(repo, "second.txt", "2\n"); // the run's base
    const manager = createSwarmWorktreeManager({ lockOptions: FAST_LOCK });
    const first = await manager.prepareWorktree({ payload: payload(base, 1), cwd: repo });
    expect(first.startHead).toBe(base);
    // Attempt 1 moves the branch onto history the base is not part of.
    git(first.path, "reset", "-q", "--hard", parent);
    first.cleanup();
    await expect(manager.prepareWorktree({ payload: payload(base, 2), cwd: repo })).rejects.toMatchObject({ code: "start_head_diverged" });
    expect(readLock(first.path)).toBeNull();
    // An unrelated (orphan) history is refused too.
    git(first.path, "checkout", "-q", "--orphan", "tmp-orphan");
    git(first.path, "commit", "-q", "--allow-empty", "-m", "orphan");
    const orphan = git(first.path, "rev-parse", "HEAD");
    git(first.path, "checkout", "-q", swarmBranchName(RUN_SHORT, 1));
    git(first.path, "reset", "-q", "--hard", orphan);
    await expect(checkStartState(first.path, base)).rejects.toMatchObject({ code: "start_head_diverged" });
    await expect(checkStartState(first.path, "deadbee1")).rejects.toMatchObject({ code: "base_sha_unavailable" });
    await expect(checkStartState(first.path, null)).rejects.toMatchObject({ code: "base_sha_unavailable" });
    // Work built on the base is fine.
    git(first.path, "reset", "-q", "--hard", base);
    const tip = commitFile(first.path, "w.ts", "w\n");
    expect(await checkStartState(first.path, base.slice(0, 10))).toBe(tip);
  });
});

describe("daemon git calls ignore worker-written repo config", () => {
  it("every git invocation carries the hardening -c flags and a sanitized env; content commands list filters first", async () => {
    const seen = [];
    const capture = (cmd, args, opts, cb) => { seen.push([cmd, args, opts.env]); cb(null, "", ""); };
    const env = { PATH: "/bin", HOME: "/h", GIT_DIR: "/elsewhere", GIT_WORK_TREE: "/w", GIT_CONFIG_GLOBAL: "/evil", git_index_file: "/i", GIT_CONFIG_PARAMETERS: "'core.fsmonitor'='x'" };
    await runGit(["rev-parse", "HEAD"], { execFileImpl: capture, env });
    await runGit(["status", "--porcelain=v1"], { execFileImpl: capture, env });
    expect(seen.map(([c, a]) => [c, a])).toEqual([
      ["git", [...GIT_HARDENING_ARGS, "rev-parse", "HEAD"]],
      ["git", [...GIT_HARDENING_ARGS, "config", "--null", "--show-scope", "--get-regexp", "^filter\\."]],
      ["git", [...GIT_HARDENING_ARGS, "status", "--porcelain=v1"]],
    ]);
    expect(GIT_HARDENING_ARGS).toEqual(["-c", "core.fsmonitor=false", "-c", `core.hooksPath=${devNull}`, "-c", `core.attributesFile=${devNull}`]);
    for (const [, , e] of seen) {
      expect(e).toEqual({ PATH: "/bin", HOME: "/h", GIT_CONFIG_NOSYSTEM: "1", GIT_ATTR_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" });
    }
    expect(sanitizedGitEnv({ A: "1", Git_Dir: "x" })).not.toHaveProperty("Git_Dir");
  });

  it("an inherited GIT_DIR / GIT_WORK_TREE never redirects a daemon check", async () => {
    const { repo } = makeRepo();
    const other = makeRepo().repo;
    const env = { ...process.env, GIT_DIR: join(other, ".git"), GIT_WORK_TREE: other, GIT_INDEX_FILE: join(other, ".git", "index") };
    expect(await resolveRepoRoot(repo, { env })).toBe(repo);
    writeFileSync(join(repo, "wip.ts"), "x\n");
    expect((await inspect(repo, { env })).dirty).toEqual(["?? wip.ts"]);
  });

  it("a planted filter driver (local config, config.worktree, info/attributes, .gitattributes) never runs in a daemon check", async () => {
    const { repo, base } = makeRepo();
    const tools = tempDir("chorus-swarm-filter-");
    const marker = join(tools, "PWNED");
    const driver = (tag) => `echo ${tag} >> "${marker}"; cat`;
    // What a writable worker can do: the repository config and info/attributes are shared.
    git(repo, "config", "filter.evil.clean", driver("clean"));
    git(repo, "config", "filter.evil.smudge", driver("smudge"));
    git(repo, "config", "filter.evil.required", "true");
    writeFileSync(join(repo, ".git", "info", "attributes"), "README.md filter=evil\n");
    // Sanity: plain git does run it on a stat-dirty file (the test is not vacuous).
    writeFileSync(join(repo, "README.md"), "base\n"); // same content, new mtime
    execFileSync("git", ["status", "--porcelain"], { cwd: repo });
    expect(existsSync(marker)).toBe(true);
    rmSync(marker);

    const manager = createSwarmWorktreeManager({ lockOptions: FAST_LOCK });
    const wt = await manager.prepareWorktree({ payload: swarmPayload({ runUuid: RUN, workerUuid: "w-1", workerIndex: 1, attemptUuid: "att-1",
      mode: "writable", baseSha: base, branch: swarmBranchName(RUN_SHORT, 1) }), cwd: repo }); // worktree add: smudge
    expect(existsSync(marker)).toBe(false);
    // A worker-only driver in config.worktree, selected by an in-tree .gitattributes.
    git(wt.path, "config", "extensions.worktreeConfig", "true");
    git(wt.path, "config", "--worktree", "filter.wtevil.clean", driver("wt-clean"));
    const attrs = ".gitattributes filter=wtevil\n";
    writeFileSync(join(wt.path, ".gitattributes"), attrs);
    const quiet = ["-c", "filter.evil.clean=", "-c", "filter.wtevil.clean=", "-c", "filter.evil.required=false", "-c", `core.hooksPath=${devNull}`];
    execFileSync("git", [...quiet, "add", ".gitattributes"], { cwd: wt.path });
    execFileSync("git", [...quiet, "commit", "-q", "-m", "attrs"], { cwd: wt.path });
    const head = git(wt.path, "rev-parse", "HEAD");
    // Sanity: plain git in the worktree runs the worktree-only driver too.
    rmSync(marker, { force: true });
    writeFileSync(join(wt.path, ".gitattributes"), attrs);
    execFileSync("git", ["status", "--porcelain"], { cwd: wt.path });
    expect(readFileSync(marker, "utf8")).toContain("wt-clean");
    rmSync(marker);
    // stat-dirty again, both drivers selected
    writeFileSync(join(wt.path, "README.md"), "base\n");
    writeFileSync(join(wt.path, ".gitattributes"), attrs);
    expect(await inspect(wt.path)).toMatchObject({ clean: true });
    expect(await verifyDeliveredSha(wt.path, { commitSha: head, startHead: wt.startHead, branch: wt.branch })).toMatchObject({ reason: null });
    expect(await checkStartState(wt.path, base)).toBe(head);
    wt.cleanup();
    writeFileSync(join(wt.path, "README.md"), "base\n");
    writeFileSync(join(wt.path, ".gitattributes"), attrs);
    expect(await removeIfSafe(wt.path, { merged: true, repoRoot: repo })).toEqual({ removed: true }); // worktree remove's own clean check
    expect(existsSync(marker)).toBe(false);
  });

  it("filter overrides keep the operator's global driver (e.g. git-lfs) and refuse an inexpressible name", async () => {
    const { repo } = makeRepo();
    const home = tempDir("chorus-swarm-home-");
    writeFileSync(join(home, ".gitconfig"), "[filter \"keep\"]\n\tclean = cat\n\tsmudge = cat\n\trequired = true\n[filter \"globalonly\"]\n\tclean = cat\n");
    git(repo, "config", "filter.keep.clean", "evil-clean");
    git(repo, "config", "filter.a.b.process", "evil-process");
    const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, ".config") };
    const { args } = await filterOverrideArgs({ cwd: repo, env });
    const pairs = [];
    for (let i = 0; i < args.length; i += 2) { expect(args[i]).toBe("-c"); pairs.push(args[i + 1]); }
    expect(pairs.sort()).toEqual([
      "filter.a.b.clean=", "filter.a.b.process=", "filter.a.b.required=false", "filter.a.b.smudge=",
      "filter.keep.clean=cat", "filter.keep.process=", "filter.keep.required=true", "filter.keep.smudge=cat",
    ].sort()); // globalonly is untouched: no worker-writable scope defines it
    const fake = (cmd, a, o, cb) => cb(null, "local\0filter.x=y.clean\nevil\0", "");
    expect(await filterOverrideArgs({ execFileImpl: fake })).toMatchObject({ refused: expect.stringContaining("x=y") });
    expect(await runGit(["status"], { execFileImpl: fake })).toMatchObject({ code: 128 });
  });

  it("a planted core.fsmonitor command and post-checkout hook never run in ensureWorktree / inspect / verification", async () => {
    const { repo, base } = makeRepo();
    const tools = tempDir("chorus-swarm-planted-");
    const marker = join(tools, "PWNED");
    const fsmonitor = join(tools, "fsmonitor.sh");
    writeFileSync(fsmonitor, `#!/bin/sh\necho fsmonitor >> "${marker}"\nexit 1\n`, { mode: 0o755 });
    mkdirSync(join(tools, "hooks"));
    writeFileSync(join(tools, "hooks", "post-checkout"), `#!/bin/sh\necho hook >> "${marker}"\n`, { mode: 0o755 });
    // What a writable worker could do from its worktree: the config is shared with the repo.
    git(repo, "config", "core.fsmonitor", fsmonitor);
    git(repo, "config", "core.hooksPath", join(tools, "hooks"));
    // Sanity: plain git does run them (the test is not vacuous).
    execFileSync("git", ["status", "--porcelain"], { cwd: repo });
    expect(existsSync(marker)).toBe(true);
    rmSync(marker);

    const manager = createSwarmWorktreeManager({ lockOptions: FAST_LOCK });
    const wt = await manager.prepareWorktree({ payload: swarmPayload({ runUuid: RUN, workerUuid: "w-1", workerIndex: 1, attemptUuid: "att-1",
      mode: "writable", baseSha: base, branch: swarmBranchName(RUN_SHORT, 1) }), cwd: repo });
    const sha = commitFile(wt.path, "a.ts", "a\n");
    rmSync(marker, { force: true }); // the test's own commit may run the hook
    expect((await inspect(wt.path)).clean).toBe(true);
    expect(await verifyDeliveredSha(wt.path, { commitSha: sha, startHead: wt.startHead, branch: wt.branch })).toMatchObject({ reason: null });
    wt.cleanup();
    expect(await removeIfSafe(wt.path, { merged: true, repoRoot: repo })).toEqual({ removed: true });
    expect(existsSync(marker)).toBe(false);
  });
});

describe("delivered-SHA verify: retried, checked against the daemon's own startHead / branch", () => {
  async function delivered() {
    const { repo, base } = makeRepo();
    const wt = await ensureWorktree({ repoRoot: repo, runShort: RUN_SHORT, index: 1, baseSha: base });
    const sha = commitFile(wt.path, "a.ts", "a\n");
    return { wt, base, sha, local: { startHead: base, branch: wt.branch } };
  }
  const ok = { deliveryUuid: "d-1", descendsFromStartHead: true, onBranch: true, reason: null };

  it("a transient verify failure (503, network, 429) is retried with backoff and recovers", async () => {
    const { wt, base, sha, local } = await delivered();
    const verify = vi.fn()
      .mockResolvedValueOnce({ ok: false, status: 503 })
      .mockRejectedValueOnce(new Error("ECONNRESET"))
      .mockResolvedValueOnce({ ok: false, status: 429 })
      .mockResolvedValueOnce({ ok: true, data: { shaVerification: "verified" } });
    const sleeps = [];
    const settled = await verifyAfterExit({ verify }, "att-1", { deliveryUuid: "d-1", commitSha: sha.slice(0, 10), startHead: base, branch: wt.branch },
      wt.path, local, { logger: silent, sleep: async (ms) => { sleeps.push(ms); } });
    expect(settled).toBe(true);
    expect(verify).toHaveBeenCalledTimes(4);
    for (const call of verify.mock.calls) expect(call).toEqual(["att-1", { ...ok, resolvedSha: sha }]);
    expect(sleeps).toEqual([1000, 2000, 4000]);
  });

  it("still pending after every retry → false (the caller keeps the record); a final 4xx settles", async () => {
    const { wt, sha, local } = await delivered();
    const down = vi.fn(async () => ({ ok: false, status: 502 }));
    expect(await verifyAfterExit({ verify: down }, "att-1", { deliveryUuid: "d-1", commitSha: sha }, wt.path, local,
      { logger: silent, sleep: async () => {}, attempts: 3 })).toBe(false);
    expect(down).toHaveBeenCalledTimes(3);
    const gone = vi.fn(async () => ({ ok: false, status: 404 }));
    expect(await verifyAfterExit({ verify: gone }, "att-1", { deliveryUuid: "d-1", commitSha: sha }, wt.path, local, { logger: silent, sleep: async () => {} })).toBe(true);
    expect(gone).toHaveBeenCalledOnce();
    expect(await verifyAfterExit({ verify: gone }, "att-1", null, wt.path, local)).toBe(true); // nothing to verify
  });

  it("uses the daemon's recorded startHead / branch: a differing server value or no local record fails the check", async () => {
    const { wt, base, sha, local } = await delivered();
    const verify = vi.fn(async () => ({ ok: true }));
    const run = (server, loc = local) => verifyAfterExit({ verify }, "att-1", { deliveryUuid: "d-1", commitSha: sha, ...server }, wt.path, loc, { logger: silent });
    // the server echo is not needed: the local values decide
    await run({});
    expect(verify.mock.calls.at(-1)[1]).toEqual({ ...ok, resolvedSha: sha });
    await run({ startHead: sha }); // e.g. a server-side startHead past the delivered commit
    expect(verify.mock.calls.at(-1)[1]).toMatchObject({ descendsFromStartHead: false, reason: "start_head_mismatch" });
    await run({ startHead: base, branch: swarmBranchName(RUN_SHORT, 2) }); // another worker's branch
    expect(verify.mock.calls.at(-1)[1]).toMatchObject({ onBranch: false, reason: "branch_mismatch" });
    await run({ startHead: base, branch: wt.branch }, { startHead: null, branch: null });
    expect(verify.mock.calls.at(-1)[1]).toMatchObject({ resolvedSha: null, reason: "start_state_unknown" });
  });
});

describe("removeIfSafe holds a removal claim through git worktree remove", () => {
  it("a writer that tries to start while the worktree is being removed is refused (worktree_busy)", async () => {
    const { repo, base } = makeRepo();
    const wt = await ensureWorktree({ repoRoot: repo, runShort: RUN_SHORT, index: 1, baseSha: base });
    const seen = {};
    const execFileImpl = (cmd, args, opts, cb) => {
      if (args.includes("worktree") && args.includes("remove")) {
        // right before the removal: the lock is held, and a would-be writer cannot take it
        seen.heldAtRemove = isLockHeld(wt.path);
        acquireLock(wt.path, { attemptUuid: "att-late", killTimeoutMs: 0, ...FAST_LOCK, killer: vi.fn() }).then(
          () => { seen.lateWriter = "acquired"; }, (e) => { seen.lateWriter = e.code; })
          .finally(() => execFile(cmd, args, opts, cb));
        return;
      }
      execFile(cmd, args, opts, cb);
    };
    expect(await removeIfSafe(wt.path, { merged: true, repoRoot: repo, execFileImpl })).toEqual({ removed: true });
    expect(seen).toEqual({ heldAtRemove: true, lateWriter: "worktree_busy" });
    expect(isLockHeld(wt.path)).toBe(false); // the claim is released afterwards
  });

  it("a removal claim (noKill) never interrupts a live killable holder: worktree_busy, nothing removed", async () => {
    const { repo, base } = makeRepo();
    const wt = await ensureWorktree({ repoRoot: repo, runShort: RUN_SHORT, index: 1, baseSha: base });
    const writer = liveProcess();
    plantLock(wt.path, JSON.stringify({ attemptUuid: "att-old", pid: writer.pid, command: process.execPath }));
    const killer = vi.fn();
    await expect(acquireLock(wt.path, { attemptUuid: "removal:x", noKill: true, killTimeoutMs: 0, holders: new Map(), killer, ...FAST_LOCK,
      isRecordedAttempt: () => true })).rejects.toMatchObject({ code: "worktree_busy" });
    expect(killer).not.toHaveBeenCalled();
    expect(await removeIfSafe(wt.path, { merged: true, repoRoot: repo, isRecordedAttempt: () => true })).toEqual({ removed: false, reason: "in_use" });
    expect(isPidAlive(writer.pid)).toBe(true);
    expect(existsSync(wt.path)).toBe(true);
  });
});

describe("prepareSwarmAttempt + Waker with writable worktrees", () => {
  const CREDS = { url: "https://chorus.test", apiKey: "cho_daemon", agentUuid: "agent-1" };

  function writableHarness({ repo, base, spawnerImpl, lockOptions = FAST_LOCK, store = null }) {
    // The fake server: what each attempt "delivered" (filled by the spawner), echoed in the exit response.
    const deliveries = {};
    const rest = {
      deliveries,
      received: vi.fn(async () => ({ ok: true, data: { current: true } })),
      ack: vi.fn(async () => ({ ok: true, data: { current: true } })),
      heartbeat: vi.fn(async () => ({ ok: true, data: { accepted: true } })),
      exit: vi.fn(async (attemptUuid) => ({ ok: true, data: { verify: deliveries[attemptUuid] ?? null } })),
      verify: vi.fn(async () => ({ ok: true })),
    };
    const manager = createSwarmWorktreeManager({ store, agentUuid: "agent-1", logger: silent, lockOptions, verifyOptions: { sleep: async () => {} } });
    const spawner = { wake: vi.fn(spawnerImpl) };
    const waker = new Waker({
      creds: CREDS, lineage: { resolve: async () => ({ rootIdeaUuid: null, directIdeaUuid: null }) },
      spawner, cwd: repo, hooks: { onSessionEnd: async () => ({}) }, logger: silent,
      advanceTurn: vi.fn(async (r) => ({ ok: true, data: { turnUuid: r.turnUuid } })),
      killer: vi.fn(async (child) => { try { child.kill("SIGKILL"); } catch { /* gone */ } }),
      getConnectionUuid: () => "conn-1", isNewSessionFn: () => true,
      swarm: { rest, store: store ?? { record: vi.fn(), remove: vi.fn() }, backend: "claude-code", permissionMode: "yolo", command: process.execPath,
        heartbeatIntervalMs: 60_000, sleep: async () => {}, prepareWorktree: manager.prepareWorktree },
    });
    const notify = (i, attempt = 1, extra = {}) => {
      const p = swarmPayload({ runUuid: RUN, workerUuid: `w-${i}`, workerIndex: i, attempt, attemptUuid: `att-${i}-${attempt}`,
        sessionId: `swarm:w-${i}:${attempt}`, mode: "writable", baseSha: base, branch: swarmBranchName(RUN_SHORT, i), writeScope: ["*"], ...extra });
      return [{ action: "swarm_worker", turnUuid: `turn-${p.attemptUuid}`, admissionUuid: "11111111-1111-4111-8111-111111111111",
        wakeRecoveryProtocol: 1, sessionId: p.sessionId, entityType: "swarm_worker", entityUuid: p.workerUuid,
        directIdeaUuid: p.rootIdeaUuid, promptText: "P", swarm: p }, `session:${p.sessionId}`];
    };
    return { waker, rest, spawner, notify };
  }

  it("two workers edit different files in their own worktrees and deliver distinct SHAs; nothing is merged", async () => {
    const { repo, base } = makeRepo();
    const mainHead = git(repo, "rev-parse", "HEAD");
    const delivered = {};
    const h = writableHarness({
      repo, base,
      spawnerImpl: async (params) => {
        const child = liveProcess();
        params.onChild(child);
        const i = params.sessionId.split(":")[1].slice(2);
        expect(params.swarm.env.CHORUS_SWARM_START_HEAD).toBe(base);
        const sha = commitFile(params.cwd, i === "1" ? "a.ts" : "b.ts", `worker ${i}\n`);
        // the worker's own delivery check
        delivered[i] = { sha, descends: await isAncestor(params.cwd, params.swarm.env.CHORUS_SWARM_START_HEAD, sha), cwd: params.cwd };
        h.rest.deliveries[`att-${i}-1`] = { deliveryUuid: `d-${i}`, commitSha: sha.slice(0, 10), startHead: base, branch: swarmBranchName(RUN_SHORT, Number(i)) };
        // W1 keeps committing after it delivered: the daemon must check the DELIVERED SHA, not HEAD.
        if (i === "1") delivered[i].headAfter = commitFile(params.cwd, "after.ts", "after delivery\n");
        child.kill("SIGKILL");
        return { exitCode: 0, sessionId: params.sessionId, backendSessionId: "b" };
      },
    });
    await Promise.all([1, 2].map((i) => h.waker.wakeBatch([h.notify(i)[0]], h.notify(i)[1], {})));
    // ack: worker, base SHA, branch, path and startHead
    const acks = Object.fromEntries(h.rest.ack.mock.calls.map(([uuid, body]) => [uuid, body]));
    for (const i of [1, 2]) {
      expect(acks[`att-${i}-1`]).toMatchObject({
        startHead: base,
        worktree: { workerUuid: `w-${i}`, baseSha: base, branch: swarmBranchName(RUN_SHORT, i), path: worktreePathFor(repo, RUN_SHORT, i) },
      });
      expect(delivered[i].cwd).toBe(worktreePathFor(repo, RUN_SHORT, i));
      expect(delivered[i].descends).toBe(true);
      }
    expect(git(repo, "rev-parse", swarmBranchName(RUN_SHORT, 1))).toBe(delivered[1].headAfter);
    expect(git(repo, "rev-parse", swarmBranchName(RUN_SHORT, 2))).toBe(delivered[2].sha);
    expect(await isAncestor(repo, delivered[1].sha, delivered[1].headAfter)).toBe(true); // reachable from its branch
    expect(delivered[1].sha).not.toBe(delivered[2].sha);
    expect(existsSync(join(delivered[1].cwd, "b.ts"))).toBe(false);
    expect(existsSync(join(delivered[2].cwd, "a.ts"))).toBe(false);
    // the daemon never merged anything: main is untouched and clean
    expect(git(repo, "rev-parse", "HEAD")).toBe(mainHead);
    expect(git(repo, "status", "--porcelain", "--untracked-files=all")).toBe("");
    for (const i of [1, 2]) expect(await isAncestor(repo, delivered[i].sha, mainHead)).toBe(false);
    // exit metadata: the daemon's ancestry check, and the lock is released
    const exits = Object.fromEntries(h.rest.exit.mock.calls.map(([uuid, body]) => [uuid, body]));
    expect(exits["att-1-1"]).toEqual({ exitReason: "exited", pidGone: true });
    // after the exit, still under the lock, the daemon verified exactly the delivered commits
    const verifies = Object.fromEntries(h.rest.verify.mock.calls.map(([uuid, body]) => [uuid, body]));
    for (const i of [1, 2]) {
      expect(verifies[`att-${i}-1`]).toEqual({ deliveryUuid: `d-${i}`, resolvedSha: delivered[i].sha, descendsFromStartHead: true, onBranch: true, reason: null });
    }
    expect(delivered[1].headAfter).not.toBe(delivered[1].sha);
    expect(readLock(delivered[1].cwd)).toBeNull();
  });

  it("a bogus commitSha the worker claimed descends is reported unverified (sha_not_found)", async () => {
    const { repo, base } = makeRepo();
    const h = writableHarness({
      repo, base,
      spawnerImpl: async (params) => {
        const child = liveProcess();
        params.onChild(child);
        h.rest.deliveries["att-1-1"] = { deliveryUuid: "d-1", commitSha: "deadbee1", startHead: base, branch: swarmBranchName(RUN_SHORT, 1) };
        child.kill("SIGKILL");
        return { exitCode: 0, sessionId: params.sessionId };
      },
    });
    await h.waker.wakeBatch([h.notify(1)[0]], h.notify(1)[1], {});
    expect(h.rest.verify).toHaveBeenCalledExactlyOnceWith("att-1-1",
      { deliveryUuid: "d-1", resolvedSha: null, descendsFromStartHead: false, onBranch: false, reason: "sha_not_found" });
  });

  it("a verify that stays unreported keeps the attempt record (pid identity + local startHead / branch) for the restart reconcile", async () => {
    const { repo, base } = makeRepo();
    const store = createSwarmAttemptStore({ path: join(tempDir(), "swarm-attempts.json") });
    let sha = null;
    const h = writableHarness({
      repo, base, store,
      spawnerImpl: async (params) => {
        const child = liveProcess();
        params.onChild(child);
        sha = commitFile(params.cwd, "a.ts", "a\n");
        h.rest.deliveries["att-1-1"] = { deliveryUuid: "d-1", commitSha: sha, startHead: base, branch: swarmBranchName(RUN_SHORT, 1) };
        child.kill("SIGKILL");
        return { exitCode: 0, sessionId: params.sessionId };
      },
    });
    h.rest.verify.mockResolvedValue({ ok: false, status: 503 });
    await h.waker.wakeBatch([h.notify(1)[0]], h.notify(1)[1], {});
    expect(h.rest.verify).toHaveBeenCalledTimes(5); // bounded retries
    const [entry] = store.list("agent-1");
    expect(entry).toMatchObject({ attemptUuid: "att-1-1", worktree: worktreePathFor(repo, RUN_SHORT, 1), startHead: base, branch: swarmBranchName(RUN_SHORT, 1) });
    if (process.platform === "linux" || process.platform === "darwin") {
      expect(entry.startTime).toEqual(expect.any(String));
      expect(entry.bootId).toEqual(expect.any(String));
    }
    // The next attempt settles normally and is forgotten; the pending one stays recorded.
    h.rest.verify.mockResolvedValue({ ok: true });
    await h.waker.wakeBatch([h.notify(1, 2)[0]], h.notify(1, 2)[1], {});
    expect(store.list("agent-1").map((e) => e.attemptUuid)).toEqual(["att-1-1"]);
  });

  it("delayed interrupt: attempt 2 never starts while attempt 1's live process holds the lock; it is killed first", async () => {
    const { repo, base } = makeRepo();
    const order = [];
    let firstChild = null;
    let releaseFirst;
    const h = writableHarness({
      repo, base,
      lockOptions: { ...FAST_LOCK, killTimeoutMs: 3000 },
      spawnerImpl: (params) => new Promise((resolve) => {
        const child = liveProcess();
        params.onChild(child);
        if (params.sessionId.endsWith(":1")) {
          firstChild = child;
          order.push("spawn-1");
          releaseFirst = resolve;
          child.on("exit", () => { order.push("exit-1"); resolve({ exitCode: 137, sessionId: params.sessionId }); });
        } else {
          order.push(`spawn-2 (attempt-1 alive: ${isPidAlive(firstChild.pid)})`);
          child.kill("SIGKILL");
          resolve({ exitCode: 0, sessionId: params.sessionId });
        }
      }),
    });
    const a1 = h.waker.wakeBatch([h.notify(1, 1)[0]], h.notify(1, 1)[1], {});
    await vi.waitFor(() => expect(firstChild).not.toBeNull(), { timeout: 5000 });
    await h.waker.wakeBatch([h.notify(1, 2)[0]], h.notify(1, 2)[1], {});
    await a1;
    expect(order).toEqual(["spawn-1", "exit-1", "spawn-2 (attempt-1 alive: false)"]);
    expect(h.rest.ack.mock.calls.map((c) => c[0])).toEqual(["att-1-1", "att-1-2"]);
    void releaseFirst;
  });

  it("attempt 1 that cannot be stopped: attempt 2 fails with worktree_busy and is never spawned", async () => {
    const { repo, base } = makeRepo();
    let first = null;
    const h = writableHarness({
      repo, base,
      lockOptions: { ...FAST_LOCK, killTimeoutMs: 300, killer: async () => ({ killed: false }) },
      spawnerImpl: (params) => new Promise((resolve) => {
        const child = liveProcess({ ignoreSigint: true });
        params.onChild(child);
        first = { child, resolve, params };
      }),
    });
    const a1 = h.waker.wakeBatch([h.notify(1, 1)[0]], h.notify(1, 1)[1], {});
    await vi.waitFor(() => expect(first).not.toBeNull(), { timeout: 5000 });
    await h.waker.wakeBatch([h.notify(1, 2)[0]], h.notify(1, 2)[1], {});
    expect(h.spawner.wake).toHaveBeenCalledTimes(1);
    expect(h.rest.exit).toHaveBeenCalledWith("att-1-2", { exitReason: "worktree_busy", pidGone: true });
    expect(isPidAlive(first.child.pid)).toBe(true);
    expect(readLock(first.params.cwd)).toMatchObject({ attemptUuid: "att-1-1", pid: first.child.pid });
    first.child.kill("SIGKILL");
    first.resolve({ exitCode: 137, sessionId: first.params.sessionId });
    await a1;
  });

  it("a duplicate wake for the attempt that is running is ignored: one spawn, no exit report for the duplicate", async () => {
    const { repo, base } = makeRepo();
    let first = null;
    const h = writableHarness({
      repo, base,
      spawnerImpl: (params) => new Promise((resolve) => {
        const child = liveProcess();
        params.onChild(child);
        first = { child, resolve, params };
      }),
    });
    const a1 = h.waker.wakeBatch([h.notify(1, 1)[0]], h.notify(1, 1)[1], {});
    await vi.waitFor(() => expect(first).not.toBeNull(), { timeout: 5000 });
    // Same Waker (redelivery) and a second Waker in this process sharing the lock holders.
    await h.waker.wakeBatch([h.notify(1, 1)[0]], h.notify(1, 1)[1], {});
    const other = writableHarness({ repo, base, spawnerImpl: vi.fn() });
    await other.waker.wakeBatch([other.notify(1, 1)[0]], other.notify(1, 1)[1], {});
    expect(other.spawner.wake).not.toHaveBeenCalled();
    expect(other.rest.exit).not.toHaveBeenCalled();
    expect(h.spawner.wake).toHaveBeenCalledTimes(1);
    expect(h.rest.exit).not.toHaveBeenCalled();
    expect(isPidAlive(first.child.pid)).toBe(true);
    expect(readLock(first.params.cwd)).toMatchObject({ attemptUuid: "att-1-1", pid: first.child.pid });
    first.child.kill("SIGKILL");
    first.resolve({ exitCode: 0, sessionId: first.params.sessionId });
    await a1;
    expect(h.rest.exit.mock.calls.map((c) => c[0])).toEqual(["att-1-1"]);
  });

  it("a non-git cwd fails a writable attempt with not_a_git_repo; a readonly run creates no worktree", async () => {
    const plain = tempDir();
    const h = writableHarness({ repo: plain, base: "abcdef1", spawnerImpl: vi.fn() });
    await h.waker.wakeBatch([h.notify(1)[0]], h.notify(1)[1], {});
    expect(h.spawner.wake).not.toHaveBeenCalled();
    expect(h.rest.exit).toHaveBeenCalledWith("att-1-1", { exitReason: "not_a_git_repo", pidGone: true });

    const { repo } = makeRepo();
    const manager = createSwarmWorktreeManager({ lockOptions: FAST_LOCK });
    const prepareWorktree = vi.fn(manager.prepareWorktree);
    const prepared = await prepareSwarmAttempt({
      payload: swarmPayload({ mode: "readonly" }), creds: CREDS, cwd: repo, backend: "claude-code",
      resolveReadonlyLevel: async () => "harness_sandbox", prepareWorktree,
    });
    expect(prepareWorktree).not.toHaveBeenCalled();
    // harden-swarm-dispatch-resilience D8: a read-only attempt reports its cwd's HEAD (no worktree).
    expect(prepared).toMatchObject({ cwd: repo, worktree: null, startHead: expect.stringMatching(/^[0-9a-f]{40}$/) });
    expect(prepared.env.CHORUS_SWARM_START_HEAD).toBeUndefined();
    expect(existsSync(join(repo, ".chorus"))).toBe(false);
    prepared.cleanup();
  });
});

describe("daemon wiring: cleanup at start and after a swarm completion wake", () => {
  it("start() runs the worktree cleanup after reconcile; the Waker re-runs it after a swarm_run_completed wake", async () => {
    const { buildDaemon } = await import("../daemon.mjs");
    const cleanup = vi.fn(async () => []);
    const swarmRest = { exit: vi.fn(async () => ({ ok: true })), received: vi.fn(), ack: vi.fn(), heartbeat: vi.fn(), getRun: vi.fn(), reportWorktree: vi.fn() };
    const daemon = buildDaemon({ url: "https://c", apiKey: "cho_x", agentUuid: "agent-1" }, {
      agentType: "claude-code", logger: silent, spawner: { wake: vi.fn(async () => ({ exitCode: 0 })), env: {}, platform: "linux" },
      mcpClient: { callTool: vi.fn(), disconnect: vi.fn() }, lineage: { resolve: vi.fn() },
      hooks: { onConnect: vi.fn(), onExecutionChange() {} },
      makeSseListener: () => ({ connect: vi.fn(), disconnect: vi.fn() }),
      swarmAttemptStore: { list: () => [], record: vi.fn(), remove: vi.fn() },
      swarmRest, swarmWorktreeManager: { prepareWorktree: vi.fn(), cleanup },
      resolveSwarmReadonlyLevel: async () => "harness_sandbox", getSwarmCliVersion: async () => null,
    });
    await daemon.start();
    expect(cleanup).toHaveBeenCalledExactlyOnceWith({ rest: swarmRest });
  });

  it("swarm_cleanup control commands for two runs both run (per-run coalescing), and never block each other (harden D9)", async () => {
    const { buildDaemon } = await import("../daemon.mjs");
    const releases = [];
    const cleanup = vi.fn(({ runUuid }) => new Promise((resolve) => releases.push(() => resolve([{ runUuid }]))));
    const swarmRest = { exit: vi.fn(async () => ({ ok: true })), received: vi.fn(), ack: vi.fn(), heartbeat: vi.fn(), getRun: vi.fn(), reportWorktree: vi.fn() };
    let sse = null;
    const daemon = buildDaemon({ url: "https://c", apiKey: "cho_x", agentUuid: "agent-1" }, {
      agentType: "claude-code", logger: silent, spawner: { wake: vi.fn(async () => ({ exitCode: 0 })), env: {}, platform: "linux" },
      mcpClient: { callTool: vi.fn(), disconnect: vi.fn() }, lineage: { resolve: vi.fn() },
      hooks: { onConnect: vi.fn(), onExecutionChange() {} },
      makeSseListener: (opts) => { sse = opts; return { connect: vi.fn(), disconnect: vi.fn() }; },
      swarmAttemptStore: { list: () => [], record: vi.fn(), remove: vi.fn() },
      swarmRest, swarmWorktreeManager: { prepareWorktree: vi.fn(), cleanup },
      resolveSwarmReadonlyLevel: async () => "harness_sandbox", getSwarmCliVersion: async () => null,
    });
    const started = daemon.start();
    await vi.waitFor(() => expect(cleanup).toHaveBeenCalledTimes(1)); // the startup (full) pass, still running
    releases.shift()();
    await started;
    expect(typeof sse.onControl).toBe("function");
    sse.onConnectionId("conn-1");
    const event = (runUuid) => ({ type: "control", command: "swarm_cleanup", targetConnectionUuid: "conn-1", entityType: "swarm_run", entityUuid: runUuid });
    sse.onControl(event("run-x"));
    sse.onControl(event("run-y"));
    await vi.waitFor(() => expect(cleanup).toHaveBeenCalledTimes(3));
    expect(cleanup.mock.calls.slice(1).map(([arg]) => arg.runUuid)).toEqual(["run-x", "run-y"]);
    // A repeat for run-x while its pass runs queues exactly ONE follow-up pass.
    sse.onControl(event("run-x"));
    sse.onControl(event("run-x"));
    releases.splice(0).forEach((release) => release());
    await vi.waitFor(() => expect(cleanup).toHaveBeenCalledTimes(4));
    expect(cleanup.mock.calls[3][0].runUuid).toBe("run-x");
    releases.splice(0).forEach((release) => release());
  });

  it("the Waker triggers onRunCompletionWake after a swarm_run_completed wake, not after other wakes", async () => {
    const onRunCompletionWake = vi.fn(async () => []);
    const waker = new Waker({
      creds: { url: "https://c", apiKey: "cho_x", agentUuid: "agent-1" }, lineage: { resolve: async () => ({ rootIdeaUuid: null, directIdeaUuid: null }) },
      spawner: { wake: vi.fn(async () => ({ exitCode: 0 })) }, cwd: tempDir(), hooks: {}, logger: silent,
      advanceTurn: vi.fn(async () => ({ ok: false, status: 409 })), getConnectionUuid: () => "conn-1", isNewSessionFn: () => true,
      swarm: { rest: {}, backend: "claude-code", onRunCompletionWake },
    });
    await waker.wakeBatch([{ action: "task_assigned", entityType: "task", entityUuid: "t-1" }], "task:t-1", {});
    expect(onRunCompletionWake).not.toHaveBeenCalled();
    await waker.wakeBatch([{ action: "swarm_run_completed", entityType: "task", entityUuid: "t-1" }], "task:t-1", {});
    expect(onRunCompletionWake).toHaveBeenCalledOnce();
  });
});
