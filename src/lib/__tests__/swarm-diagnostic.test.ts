// add-swarm-cross-agent-delegation §7 — the redacted exit diagnostic of a swarm attempt.
// The daemon and the server share ONE redaction (cli/swarm-diagnostic.mjs); the parity
// suite below runs every case through both entry points.
import { describe, expect, it } from "vitest";
import {
  OTHER, SWARM_DIAGNOSTIC_LIMIT, SWARM_EXIT_REASONS, SWARM_SIGNALS, buildSwarmDiagnostic, normalizeExitReason, redactDiagnostic,
} from "../swarm-diagnostic";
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

  it("strips mixed-case env names and `export` / `set` / `env` assignments (review finding 5)", () => {
    expect(redact("Db_Pass=hunter2 MyToken=abc gh_Token=zz awsRegionKey=eu-1 _hidden=v"))
      .toBe("Db_Pass=[redacted] MyToken=[redacted] gh_Token=[redacted] awsRegionKey=[redacted] _hidden=[redacted]");
    expect(redact("export db=hunter2 && set pw=p && env conn=postgres")).toBe("export db=[redacted] && set pw=[redacted] && env conn=[redacted]");
    expect(redact('Conn_String="Server=x;Password=y" next')).toBe("Conn_String=[redacted] next");
    // Plain lower-case prose assignments stay.
    expect(redact("expected a=b, got x == y")).toBe("expected a=b, got x == y");
    // Plain diagnostic keys stay readable with short numeric / simple-word values (review round 1)…
    expect(redact("exit_code=1 status_code=503 maxTurns=30 NODE_ENV=production request_id=3f2a9c1e-4b7d-4e21-9a0b-1c2d3e4f5a6b RETRIES=3 timeout=1.5"))
      .toBe("exit_code=1 status_code=503 maxTurns=30 NODE_ENV=production request_id=3f2a9c1e-4b7d-4e21-9a0b-1c2d3e4f5a6b RETRIES=3 timeout=1.5");
    // …but not with a secret-ish key, a long / random value, or a non-diagnostic key's word.
    expect(redact("DB_PIN=1234 SIGNING_KEY=12 request_id=aGVsbG8gd29ybGQgdGhpcyBpcyBhIHNlY3Jl NODE_ENV=\"a b\" EXIT_CODE=1234567 A=secretval"))
      .toBe("DB_PIN=[redacted] SIGNING_KEY=[redacted] request_id=[redacted] NODE_ENV=[redacted] EXIT_CODE=[redacted] A=[redacted]");
    // Only allow-listed keys keep a short number (review round 2, B2): a numeric password,
    // PIN or one-time code under any other key is redacted.
    for (const pair of [
      "CODE=123456", "ENV=hunter2", "LEVEL=letmein", "request_id=Passw0rdSecret1", "STATUS=letmein", "MYSQL_ROOT_PW=123456", "Db_Pw=123456", "MFA_CODE=482913", "PW=1", "OTP=123456", "AUTH_CODE=1234", "VERIFY_CODE=1234",
      "TWO_2FA=1234", "USER_PASSWD=1", "APP_NUMBER=123456", "Retry_Seed=42",
    ]) {
      expect(redact(`failed ${pair} end`)).toBe(`failed ${pair.split("=")[0]}=[redacted] end`);
    }
    expect(redact("PID=4242 HTTP_PORT=x PORT=8637 elapsed_ms=120 wait_sec=5 item_count=3 MODE=readonly LOG_LEVEL=debug LEVEL=debug trace_id=t1 trace_id=0af7651916cd43dd"))
      .toBe("PID=4242 HTTP_PORT=[redacted] PORT=8637 elapsed_ms=120 wait_sec=5 item_count=3 MODE=readonly LOG_LEVEL=[redacted] LEVEL=debug trace_id=[redacted] trace_id=0af7651916cd43dd");
  });

  it("strips multi-line secret values: quoted values over newlines, PEM blocks, base64 runs (review finding 5)", () => {
    // A quoted value spans newlines up to its closing quote; an unterminated one, the rest of its line.
    expect(redact('API_SECRET="line one\nline two\nline three" after')).toBe("API_SECRET=[redacted] after");
    expect(redact("password='a\nb' ok")).toBe("password=[redacted] ok");
    expect(redact('DB_PASS="unterminated rest\nnext line')).toBe("DB_PASS=[redacted]\nnext line");
    expect(redact("token='open ended\nnext line")).toBe("token=[redacted]\nnext line");
    // A whole PEM block, any type; a block cut off by the bound runs to the end.
    const pem = "-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA1b2c3D4e5F6g7H8i9J0kLmNoPqRsTuVwXyZ\nabc+/defGHI0123==\n-----END RSA PRIVATE KEY-----";
    expect(redact(`load key:\n${pem}\ndone`)).toBe("load key:\n[redacted]\ndone");
    expect(redact("-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAA\nshort")).toBe("[redacted]");
    // A stderr tail that cut the header off: the base64 body lines collapse into one marker,
    // the short last line included.
    expect(redact(
      "tail:\nMIIEpAIBAAKCAQEA1b2c3D4e5F6g7H8i9J0kLmNoPqRsTuVwXyZaaaa\nQWERTYuiop1234567890asdfGHJKLzxcvbnm1234567890ABCDEFGH\nAbC12==\n-----END PRIVATE KEY-----",
    )).toBe("tail:\n[redacted]\n-----END PRIVATE KEY-----");
    // Inline base64 / base64url runs.
    expect(redact("key aGVsbG8gd29ybGQgdGhpcyBpcyBhIHNlY3JldCBrZXk9PQ== end")).toBe("key [redacted] end");
    expect(redact("got Zm9vYmFyYmF6cXV4_-ABCDEFGHIJ0123456789abcd here")).toBe("got [redacted] here");
    // A run right after `=` / `:` (review round 1, B1): signed-URL params, flags, bare keys.
    const b64 = "aGVsbG8gd29ybGQgdGhpcyBpcyBhIHNlY3JldCBrZXk9PQ==";
    expect(redact(`GET https://cdn.example/a.bin?se=2026&sig=${b64}&sp=r failed`)).toBe("GET https://cdn.example/a.bin?se=2026&sig=[redacted]&sp=r failed");
    expect(redact(`signature=${b64} rejected`)).toBe("signature=[redacted] rejected");
    expect(redact(`run --key=${b64} --x`)).toBe("run --key=[redacted] --x");
    expect(redact(`x=${b64}`)).toBe("x=[redacted]");
    expect(redact(`value:${b64}`)).toBe("value:[redacted]");
    // Not secrets: commit SHAs / hex hashes, long relative paths, identifiers.
    const sha = "abcdef0123456789abcdef0123456789abcdef01";
    expect(redact(`commit ${sha} ok`)).toBe(`commit ${sha} ok`);
    expect(redact("node_modules/some-very-long-package-name/dist/esm")).toBe("node_modules/some-very-long-package-name/dist/esm");
    expect(redact("at SwarmRunModalComponentRenderer.render")).toBe("at SwarmRunModalComponentRenderer.render");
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
    })).toEqual({ exitCode: null, signal: OTHER, reason: OTHER, summary: null });
  });

  it("publishes only a server reason code, an integer exit code and a signal from the fixed enum (review finding 5)", () => {
    // A free-text reason / signal never reaches the event: unknown values become `other`.
    expect(buildSwarmDiagnostic({ reason: "crashed: see /home/bea/.ssh/id CHORUS_API_KEY=x", wakeError: { signal: "SIGSEGV" } }))
      .toEqual({ exitCode: null, signal: "SIGSEGV", reason: OTHER, summary: null });
    expect(buildSwarmDiagnostic({ reason: "crashed", wakeError: { exitCode: "1", signal: "sigterm" } }))
      .toMatchObject({ exitCode: null, signal: "SIGTERM" });
    for (const signal of ["SIGNOTREAL", "chw_SECRETSECRET", "SIG_TOKEN_abc123", "x".repeat(40)]) {
      expect(buildSwarmDiagnostic({ reason: "crashed", wakeError: { signal } }).signal).toBe(OTHER);
    }
    for (const signal of [null, undefined, "", "  ", 9]) {
      expect(buildSwarmDiagnostic({ reason: "crashed", wakeError: { signal } }).signal).toBeNull();
    }
    expect(SWARM_SIGNALS).toContain("SIGKILL");
  });

  it("maps a daemon exit reason to a known code or `other`", () => {
    for (const reason of SWARM_EXIT_REASONS) expect(normalizeExitReason(reason)).toBe(reason);
    for (const reason of ["no_capable_daemon", "executor_repo_mismatch", "executor_revoked"]) expect(normalizeExitReason(reason)).toBe(reason);
    expect(normalizeExitReason("  crashed ")).toBe("crashed");
    expect(normalizeExitReason("")).toBe("exited");
    expect(normalizeExitReason(undefined)).toBe("exited");
    for (const reason of ["killed", "Crashed", "crashed\nCHORUS_API_KEY=cho_x", "token=chw_SECRET", "/home/bea/x", "a".repeat(100)]) {
      expect(normalizeExitReason(reason)).toBe(OTHER);
    }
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
    // The daemon side maps signals to the same fixed enum.
    expect(swarmExitWakeError({ exitCode: 1, signal: "SIGNOPE" })).toEqual({ exitCode: 1, signal: "other" });
    expect(swarmExitWakeError({ wakeError: { signal: "sigint" } })).toEqual({ exitCode: null, signal: "SIGINT" });
  });
});
