// add-swarm-cross-agent-delegation §7 — the redacted exit diagnostic of a swarm attempt.
// The daemon and the server share ONE redaction (cli/swarm-diagnostic.mjs); the parity
// suite below runs every case through both entry points.
import { describe, expect, it } from "vitest";
import { SWARM_DIAGNOSTIC_LIMIT, buildSwarmDiagnostic, redactDiagnostic } from "../swarm-diagnostic";
import { redactSwarmDiagnostic, swarmExitWakeError } from "../../../cli/swarm-worker.mjs";

const WT = "/home/bea/wt";

describe.each([
  ["server redactDiagnostic", (text: unknown, roots: string[] = [], limit?: number) => redactDiagnostic(text, { allowedRoots: roots, limit })],
  ["daemon redactSwarmDiagnostic", (text: unknown, roots: string[] = [], limit?: number) =>
    redactSwarmDiagnostic(text, { allowedRoots: roots, ...(limit ? { limit } : {}) })],
])("%s", (_name, redact) => {
  it("strips chw_ / cho_ tokens and Authorization / Bearer / Basic values", () => {
    expect(redact("worker chw_AbC123-_xyz failed; key cho_ZZZZ9999")).toBe("worker [redacted] failed; key [redacted]");
    expect(redact("Authorization: Bearer abc.def-ghi")).toBe("Authorization: Bearer [redacted]");
    expect(redact("Authorization: Basic dXNlcjpwYXNz")).toBe("Authorization: Basic [redacted]");
    // A quoted secret-ish key loses its whole value (scheme included).
    expect(redact('{"authorization":"Token zzz"}')).toBe('{"authorization":[redacted]}');
    expect(redact("curl -H 'bearer abc123' x")).toBe("curl -H 'bearer [redacted]' x");
  });

  it("strips common provider tokens and URL userinfo", () => {
    for (const token of [
      "ghp_abcdefghijklmnop1234", "gho_ABCDEFGHIJ1234567890", "github_pat_11ABCDEFG0123456789_abc",
      "sk-ant-api03-abcdefgh_ijkl", "sk-proj-ABCDEFGHIJKLMNOPQR", "xoxb-123456789-abcdefgh",
      "AKIAABCDEFGHIJKLMNOP", "glpat-abcdefghijklmnop1234",
      "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U",
    ]) {
      expect(redact(`failed with ${token} here`)).toBe("failed with [redacted] here");
    }
    expect(redact("fetch https://user:pw@chorus.example/api/x failed")).toBe("fetch https://[redacted]@chorus.example/api/x failed");
  });

  it("strips secret-ish keys in any case and env KEY=value pairs, single letters included", () => {
    expect(redact('password=hunter2 api_key: abc --token=xyz Password="p w" client_secret=s1 DB_PASS=\'q\''))
      .toBe("password=[redacted] api_key: [redacted] --token=[redacted] Password=[redacted] client_secret=[redacted] DB_PASS=[redacted]");
    expect(redact("env CHORUS_API_KEY=secret123 HOME=/home/bea A=secretval")).toBe("env CHORUS_API_KEY=[redacted] HOME=[redacted] A=[redacted]");
    // Not secrets: lower-case non-secret assignments, comparisons, prose.
    expect(redact("expected a=b, got x == y; tokens counted")).toBe("expected a=b, got x == y; tokens counted");
  });

  it("strips absolute paths whatever precedes them (file://, ':', '|', '>', quotes)", () => {
    expect(redact("file:///home/bea/secret.txt", [WT])).toBe("[path]");
    expect(redact("Error:/home/bea/.ssh/id", [WT])).toBe("Error:[path]");
    expect(redact("cwd:/home/bea/private", [WT])).toBe("cwd:[path]");
    expect(redact("|/home/bea/x >/home/bea/y", [WT])).toBe("|[path] >[path]");
    expect(redact("at load (/home/bea/.config/c.json:3:1)", [WT])).toBe("at load ([path]:3:1)");
    expect(redact("see ~/secrets.txt and C:\\Users\\bea\\x.txt and D:/y and \\\\host\\share\\f", [WT]))
      .toBe("see [path] and [path] and [path] and [path]");
    // The reviewer's probe, end to end.
    expect(redact(
      "Error: boom\n at file:///home/bea/.npm/_npx/abc/node_modules/x/index.mjs:10:5\n at open /home/bea/wt/../../.ssh/id_rsa\n" +
      " password=hunter2 Authorization: Basic dXNlcjpwYXNz", [WT],
    )).toBe("Error: boom\n at [path]\n at open [path]\n password=[redacted] Authorization: Basic [redacted]");
  });

  it("keeps paths inside the worktree only after resolving '..'", () => {
    expect(redact(`at run (${WT}/src/index.ts:10:5) and file://${WT}/b.mjs:1:2 in ${WT}`, [WT]))
      .toBe(`at run (${WT}/src/index.ts:10:5) and file://${WT}/b.mjs:1:2 in ${WT}`);
    expect(redact(`open ${WT}/../.ssh/id_rsa failed`, [WT])).toBe("open [path] failed");
    expect(redact(`${WT}/src/../../wt-other/x`, [WT])).toBe("[path]");
    expect(redact(`${WT}/src/./../lib/a.ts`, [WT])).toBe(`${WT}/src/./../lib/a.ts`);
    // A sibling sharing the worktree's prefix is outside; so is everything without a root.
    expect(redact(`${WT}-other/file`, [WT])).toBe("[path]");
    expect(redact(`${WT}/a`, [])).toBe("[path]");
    // A root given with '..' or a trailing slash is normalised too.
    expect(redact(`${WT}/a`, ["/home/bea/x/../wt/"])).toBe(`${WT}/a`);
  });

  it("leaves relative paths, URLs and prose alone", () => {
    expect(redact("see src/a.ts, ./b and a / b; ratio 3/4 at 10:30")).toBe("see src/a.ts, ./b and a / b; ratio 3/4 at 10:30");
    expect(redact("GET http://localhost:8637/api/x failed")).toBe("GET http://localhost:8637/api/x failed");
  });

  it("checks every ':' / '='-joined component on its own (round-2 review)", () => {
    // The reviewer's probes.
    expect(redact(`NODE_PATH ${WT}/lib:/home/bea/.ssh/id_rsa`, [WT])).toBe(`NODE_PATH ${WT}/lib:[path]`);
    expect(redact(`${WT}/a=/home/bea/.ssh/id`, [WT])).toBe(`${WT}/a=[path]`);
    expect(redact(`${WT}/..`, [WT])).toBe("[path]");
    expect(redact(`cd ${WT}/src/.. && cd ${WT}/../x.`, [WT])).toBe(`cd ${WT}/src/.. && cd [path]`);
    // A PATH-style multi-component list, lower-case key, bare, and inside quotes.
    expect(redact(`path: ${WT}/bin:/usr/local/bin:${WT}/node_modules/.bin:/home/bea/.cargo/bin`, [WT]))
      .toBe(`path: ${WT}/bin:[path]:${WT}/node_modules/.bin:[path]`);
    expect(redact(`"${WT}/a:/etc/hosts:${WT}/b"`, [WT])).toBe(`"${WT}/a:[path]:${WT}/b"`);
    // :line:col stays outside the token (and the token stays inside).
    expect(redact(`at ${WT}/a.ts:10:5`, [WT])).toBe(`at ${WT}/a.ts:10:5`);
    // A file:// URL is kept only when every component is inside.
    expect(redact(`file://${WT}/lib:/home/bea/.ssh/id`, [WT])).toBe("[path]");
    expect(redact("file://fileserver/share/x", [WT])).toBe("[path]");
  });

  it("matches paths after '@', '+', '-' and other non-path characters", () => {
    expect(redact("user@/home/bea/x +/home/bea/y -/home/bea/z *#/home/bea/w", [WT]))
      .toBe("user@[path] +[path] -[path] *#[path]");
    expect(redact(`--root=/home/bea/x --cwd ${WT}/sub`, [WT])).toBe(`--root=[path] --cwd ${WT}/sub`);
    // `<word>://…` that is not a network URL is a path.
    expect(redact("Error://home/bea/.ssh/id", [WT])).toBe("Error:[path]");
    // Percent-escaped '..' is resolved before the check.
    expect(redact(`${WT}/%2e%2e/x`, [WT])).toBe("[path]");
    // A UNC path never counts as inside, even when its segments mirror the root.
    expect(redact("\\\\home\\bea\\wt\\x", [WT])).toBe("[path]");
  });

  it(`truncates to ${SWARM_DIAGNOSTIC_LIMIT} characters, after redaction`, () => {
    const out = redact(`${"x".repeat(600)} chw_TOKENTOKEN`)!;
    expect(out).toHaveLength(SWARM_DIAGNOSTIC_LIMIT);
    expect(out.endsWith("…")).toBe(true);
    // A token cut by the limit is redacted first, never exposed as a prefix.
    expect(redact(`${"y".repeat(490)} chw_ABCDEFGHIJKLMNOPQRSTUVWXYZ`)).not.toContain("chw_");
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
      allowedRoots: [WT],
    })).toEqual({ exitCode: 1, signal: "SIGKILL", reason: "crashed", summary: "auth failed\nat [path]:1" });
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
    const report = swarmExitWakeError({ wakeError: { message: "boom", details: tail, exitCode: 2, signal: null }, cwd: WT })!;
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
