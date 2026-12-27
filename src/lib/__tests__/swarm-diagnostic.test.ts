// add-swarm-cross-agent-delegation §7 — the redacted exit diagnostic of a swarm attempt.
import { describe, expect, it } from "vitest";
import { SWARM_DIAGNOSTIC_LIMIT, buildSwarmDiagnostic, redactDiagnostic } from "../swarm-diagnostic";
import { redactSwarmDiagnostic, swarmExitWakeError } from "../../../cli/swarm-worker.mjs";

const WORKTREE = "/home/bea/repo-wt";

describe.each([
  ["server redactDiagnostic", (text: unknown, roots: string[] = [], limit?: number) => redactDiagnostic(text, { allowedRoots: roots, limit })],
  ["daemon redactSwarmDiagnostic", (text: unknown, roots: string[] = [], limit?: number) =>
    redactSwarmDiagnostic(text, { allowedRoots: roots, ...(limit ? { limit } : {}) }) as string | null],
])("%s", (_name, redact) => {
  it("strips chw_ / cho_ tokens and Bearer values", () => {
    const out = redact("worker chw_AbC123-_xyz failed; key cho_ZZZZ9999 and Authorization: Bearer abc.def-ghi");
    expect(out).toBe("worker [redacted] failed; key [redacted] and Authorization: Bearer [redacted]");
  });

  it("strips KEY=value environment pairs, keeping the key name", () => {
    expect(redact('env CHORUS_API_KEY=secret123 HOME="/home/bea" export DB_PASS=\'p w\' ok'))
      .toBe("env CHORUS_API_KEY=[redacted] HOME=[redacted] export DB_PASS=[redacted] ok");
    // Not an env pair: lower-case assignments and comparisons stay.
    expect(redact("expected a=b, got x == y")).toBe("expected a=b, got x == y");
  });

  it("strips absolute paths outside the worktree, keeps paths inside it and URLs", () => {
    const out = redact(
      `at load (/home/bea/.config/chorus/creds.json:3:1)\nat run (${WORKTREE}/src/index.ts:10:5)\n` +
      `see ~/secrets.txt and C:\\Users\\bea\\x.txt; fetch https://chorus.example/api/x failed; ${WORKTREE}`,
      [WORKTREE],
    );
    expect(out).toBe(
      `at load ([path])\nat run (${WORKTREE}/src/index.ts:10:5)\n` +
      `see [path] and [path]; fetch https://chorus.example/api/x failed; ${WORKTREE}`,
    );
    // A sibling directory sharing the worktree's prefix is outside it.
    expect(redact(`${WORKTREE}-other/file`, [WORKTREE])).toBe("[path]");
    // No allowed root: every absolute path goes; a lone slash is not a path.
    expect(redact("cp /etc/passwd a / b")).toBe("cp [path] a / b");
  });

  it(`truncates to ${SWARM_DIAGNOSTIC_LIMIT} characters, after redaction`, () => {
    const out = redact(`${"x".repeat(600)} chw_TOKENTOKEN`)!;
    expect(out).toHaveLength(SWARM_DIAGNOSTIC_LIMIT);
    expect(out.endsWith("…")).toBe(true);
    // A token cut by the limit is redacted first, never exposed as a prefix.
    const edge = redact(`${"y".repeat(490)} chw_ABCDEFGHIJKLMNOPQRSTUVWXYZ`)!;
    expect(edge).not.toContain("chw_");
    expect(redact("short", [], 3)).toBe("sh…");
  });

  it("removes control sequences and returns null for empty / non-string input", () => {
    expect(redact("\u001b[31mred\u001b[0m\u0007 text")).toBe("red text");
    expect(redact("   ")).toBeNull();
    expect(redact(undefined)).toBeNull();
    expect(redact(42)).toBeNull();
  });
});

describe("buildSwarmDiagnostic", () => {
  it("builds { exitCode, signal, reason, summary } from the daemon's report", () => {
    expect(buildSwarmDiagnostic({
      reason: "crashed",
      wakeError: { exitCode: 1, signal: "SIGKILL", message: "auth failed", details: "auth failed\nat /home/bea/x.js:1" },
      allowedRoots: [WORKTREE],
    })).toEqual({ exitCode: 1, signal: "SIGKILL", reason: "crashed", summary: "auth failed\nat [path]" });
    // The stderr tail that repeats the message is not doubled.
    expect(buildSwarmDiagnostic({ reason: "crashed", wakeError: { message: "same", details: "same" } }).summary).toBe("same");
  });

  it("a server-side end has a reason-only diagnostic; malformed fields are dropped", () => {
    expect(buildSwarmDiagnostic({ reason: "deadline_exceeded" })).toEqual({ exitCode: null, signal: null, reason: "deadline_exceeded", summary: null });
    expect(buildSwarmDiagnostic({
      reason: "x".repeat(200),
      wakeError: { exitCode: 1.5, signal: "SIG TERM; rm -rf", message: 7, details: ["no"] },
    })).toEqual({ exitCode: null, signal: null, reason: "x".repeat(100), summary: null });
  });
});

describe("daemon swarmExitWakeError", () => {
  it("bounds and redacts the message and keeps the END of the stderr tail", () => {
    const tail = `${"a".repeat(800)}\nError: chw_SECRETSECRET at /home/u/z.js`;
    const report = swarmExitWakeError({ wakeError: { message: "boom", details: tail, exitCode: 2, signal: null }, cwd: WORKTREE })!;
    expect(report).toMatchObject({ exitCode: 2, signal: null, message: "boom" });
    expect(report.details).toHaveLength(SWARM_DIAGNOSTIC_LIMIT);
    expect(report.details!.startsWith("…")).toBe(true);
    expect(report.details!.endsWith("Error: [redacted] at [path]")).toBe(true);
  });

  it("falls back to the process exit code / signal; null when there is nothing to report", () => {
    expect(swarmExitWakeError({ exitCode: 137, signal: "SIGKILL" })).toEqual({ exitCode: 137, signal: "SIGKILL" });
    expect(swarmExitWakeError({})).toBeNull();
  });
});
