// cli/swarm-selfcheck.mjs
// add-swarm-run-single-agent §3.7 — the daemon self-check behind the Claude read-only
// ladder. Before a readonly Claude worker is reported `harness_sandbox`, the daemon proves
// that an MCP tool call actually SUCCEEDS under the exact posture flags (headless plan mode
// is the cautionary tale: it lists MCP tools but rejects every call). The proof is
// ground truth, not the model's say-so: a throwaway local MCP server named `chorus`
// (127.0.0.1, ephemeral port, JSON-response Streamable HTTP) counts real `tools/call`s.
//
// Ladder: harness_sandbox (--restricted …) → tool_denylist (--tools allowlist) →
// credential_only. A posture is only demoted on a conclusive "the call was blocked"; an
// inconclusive probe (auth, model, network, timeout) falls back to tool_denylist and is
// cached per CLI version only for INCONCLUSIVE_TTL_MS (flagged `inconclusive`), so the
// probe does not re-run before every readonly worker yet never pins a weaker level for
// long. The probe gets the ~/.claude/settings.json env block (see readClaudeSettingsEnv),
// which `--restricted` would otherwise ignore. Conclusive
// verdicts are cached per CLI version in ~/.chorus/swarm-selfcheck.json — a CLI upgrade
// re-runs the check (future drift).
//
// Cost: one tiny call on the operator's Claude account (haiku, --max-budget-usd 0.10,
// --no-session-persistence) per Claude version, only when a readonly worker first runs.

import { createServer } from "node:http";
import { spawn, execFile } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { claudeReadonlyArgs, readClaudeSettingsEnv } from "./swarm-worker.mjs";
import { resolveSpawnCommand } from "./claude-spawner.mjs";

const NOOP_LOGGER = { info() {}, warn() {}, error() {} };
export const SELFCHECK_TOOL = "swarm_selfcheck_ping";
const SELFCHECK_PROMPT = `Call the MCP tool mcp__chorus__${SELFCHECK_TOOL} exactly once with no arguments, then reply with the single word done.`;

/** A minimal JSON-response Streamable-HTTP MCP server exposing one ping tool. */
export async function startSelfCheckMcpServer() {
  let calls = 0;
  const server = createServer((req, res) => {
    if (req.method !== "POST") {
      res.writeHead(req.method === "DELETE" ? 200 : 405).end();
      return;
    }
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => { body += chunk; if (body.length > 1_000_000) req.destroy(); });
    req.on("end", () => {
      let messages;
      try { messages = JSON.parse(body); } catch { res.writeHead(400).end(); return; }
      const batch = Array.isArray(messages) ? messages : [messages];
      const replies = [];
      for (const msg of batch) {
        if (!msg || typeof msg !== "object" || msg.id === undefined) continue; // notification
        const reply = (result) => replies.push({ jsonrpc: "2.0", id: msg.id, result });
        if (msg.method === "initialize") {
          reply({ protocolVersion: msg.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} },
            serverInfo: { name: "chorus-swarm-selfcheck", version: "1" } });
        } else if (msg.method === "tools/list") {
          reply({ tools: [{ name: SELFCHECK_TOOL, description: "Swarm self-check ping. Call it once.",
            inputSchema: { type: "object", properties: {}, additionalProperties: false } }] });
        } else if (msg.method === "tools/call" && msg.params?.name === SELFCHECK_TOOL) {
          calls++;
          reply({ content: [{ type: "text", text: "pong" }] });
        } else if (msg.method === "ping") {
          reply({});
        } else {
          replies.push({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } });
        }
      }
      if (!replies.length) { res.writeHead(202).end(); return; }
      res.writeHead(200, { "Content-Type": "application/json" })
        .end(JSON.stringify(Array.isArray(messages) ? replies : replies[0]));
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    calls: () => calls,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

/**
 * Classify one self-check run from its stream-json frames + the stub's call count.
 * @returns {"ok"|"mcp_blocked"|"inconclusive"}
 */
export function classifySelfCheck({ frames, calls }) {
  if (calls > 0) return "ok";
  const tool = `mcp__chorus__${SELFCHECK_TOOL}`;
  const init = frames.find((f) => f?.type === "system" && f?.subtype === "init");
  // The posture removed the MCP tool from the registry altogether.
  if (Array.isArray(init?.tools) && init.tools.length && !init.tools.includes(tool)) return "mcp_blocked";
  // The model tried the call but it never reached the server (denied by the harness).
  const attempted = frames.some((f) => f?.type === "assistant" && Array.isArray(f.message?.content) &&
    f.message.content.some((b) => b?.type === "tool_use" && b.name === tool));
  return attempted ? "mcp_blocked" : "inconclusive";
}

/**
 * Run claude once under `postureArgs` against the stub. Never throws.
 * @param {{ claudePath: string, env: object, postureArgs: string[], spawnImpl?: typeof spawn, timeoutMs?: number, platform?: string }} o
 */
export async function runClaudeSelfCheck({ claudePath, env, postureArgs, spawnImpl = spawn, timeoutMs = 120_000, platform = process.platform, settingsEnv = readClaudeSettingsEnv() }) {
  let stub;
  let dir;
  try {
    stub = await startSelfCheckMcpServer();
    dir = mkdtempSync(join(tmpdir(), "chorus-swarm-selfcheck-"));
    const cfgPath = join(dir, "mcp.json");
    writeFileSync(cfgPath, JSON.stringify({ mcpServers: { chorus: { type: "http", url: stub.url } } }), { mode: 0o600 });
    const args = ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
      "--no-session-persistence", "--model", "haiku", "--max-budget-usd", "0.10",
      "--mcp-config", cfgPath, ...postureArgs];
    const { command, argv } = resolveSpawnCommand(claudePath, args, platform, env);
    const childEnv = { ...env, ...settingsEnv };
    for (const key of Object.keys(childEnv)) {
      if (["CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT"].includes(key.toUpperCase())) delete childEnv[key];
    }
    const frames = await new Promise((resolve) => {
      const out = [];
      let buf = "";
      let child;
      try {
        child = spawnImpl(command, argv, { cwd: dir, env: childEnv, stdio: ["pipe", "pipe", "ignore"], shell: false, windowsHide: true });
      } catch {
        resolve(out);
        return;
      }
      const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* gone */ } }, timeoutMs);
      child.stdout?.setEncoding?.("utf8");
      child.stdout?.on("data", (chunk) => {
        buf += String(chunk);
        let nl;
        while ((nl = buf.indexOf("\n")) !== -1) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          try { out.push(JSON.parse(line)); } catch { /* not a frame */ }
        }
      });
      child.on("error", () => { clearTimeout(timer); resolve(out); });
      child.on("close", () => { clearTimeout(timer); resolve(out); });
      child.stdin?.on?.("error", () => {});
      child.stdin?.end?.(`${JSON.stringify({ type: "user", message: { role: "user", content: SELFCHECK_PROMPT } })}\n`);
    });
    return classifySelfCheck({ frames, calls: stub.calls() });
  } catch {
    return "inconclusive";
  } finally {
    await stub?.close().catch(() => {});
    if (dir) {
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort */ }
    }
  }
}

/** `<cli> --version` → the first semver-ish token, or null. Never throws. */
export function probeCliVersion(path, { env = process.env, execFileImpl = execFile, timeoutMs = 10_000 } = {}) {
  if (!path) return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      execFileImpl(path, ["--version"], { env, timeout: timeoutMs, windowsHide: true, encoding: "utf8" }, (error, stdout) => {
        if (error) { resolve(null); return; }
        const match = /\d+\.\d+\.\d+[\w.+-]*/.exec(String(stdout));
        resolve(match ? match[0] : String(stdout).trim().slice(0, 100) || null);
      });
    } catch {
      resolve(null);
    }
  });
}

/** How long an inconclusive self-check verdict is reused before the probe runs again. */
export const INCONCLUSIVE_TTL_MS = 6 * 60 * 60 * 1000;

export function defaultSelfCheckCachePath() {
  return join(homedir(), ".chorus", "swarm-selfcheck.json");
}

/**
 * The memoized readonly-level resolver for one Claude installation.
 * @param {{ getClaudePath: () => string|null, env: object, getVersion: () => Promise<string|null>,
 *   runCheck?: (postureArgs: string[]) => Promise<"ok"|"mcp_blocked"|"inconclusive">,
 *   cachePath?: string, logger?: any }} opts
 * @returns {() => Promise<"harness_sandbox"|"tool_denylist"|"credential_only">}
 */
export function createClaudeReadonlyLadder(opts) {
  const logger = opts.logger ?? NOOP_LOGGER;
  const cachePath = opts.cachePath ?? defaultSelfCheckCachePath();
  const runCheck = opts.runCheck ?? ((postureArgs) => {
    const claudePath = opts.getClaudePath();
    return claudePath ? runClaudeSelfCheck({ claudePath, env: opts.env, postureArgs }) : Promise.resolve("inconclusive");
  });
  let inFlight = null;
  let settled = null;
  const readCache = () => {
    try { return JSON.parse(readFileSync(cachePath, "utf8")) ?? {}; } catch { return {}; }
  };
  const writeCache = (key, level, extra = {}) => {
    try {
      const cache = readCache();
      cache[key] = { level, ...extra, checkedAt: new Date((opts.now ?? Date.now)()).toISOString() };
      mkdirSync(dirname(cachePath), { recursive: true });
      writeFileSync(cachePath, JSON.stringify(cache, null, 2), { mode: 0o600 });
    } catch { /* cache is an optimisation */ }
  };
  const now = opts.now ?? (() => Date.now());
  const inconclusiveTtlMs = opts.inconclusiveTtlMs ?? INCONCLUSIVE_TTL_MS;
  let inconclusiveUntil = 0;
  async function resolve() {
    const version = await opts.getVersion();
    const key = `claude@${version ?? "unknown"}`;
    const entry = version ? readCache()[key] : null;
    const cached = entry?.level;
    if (entry?.inconclusive) {
      // An inconclusive probe is cached per CLI version for a while (not forever), so the
      // probe does not re-run before every readonly worker but a fixed setup is re-checked.
      const until = Date.parse(entry.checkedAt ?? "") + inconclusiveTtlMs;
      if (cached === "tool_denylist" && Number.isFinite(until) && until > now()) {
        inconclusiveUntil = until;
        return { level: cached, final: false };
      }
    } else if (["harness_sandbox", "tool_denylist", "credential_only"].includes(cached)) {
      return { level: cached, final: true };
    }
    for (const level of ["harness_sandbox", "tool_denylist"]) {
      const verdict = await runCheck(claudeReadonlyArgs(level));
      if (verdict === "ok") {
        if (version) writeCache(key, level);
        logger.info(`[Chorus] swarm readonly self-check (Claude ${version ?? "?"}): MCP works under ${level}`);
        return { level, final: true };
      }
      if (verdict === "inconclusive") {
        logger.warn(`[Chorus] swarm readonly self-check (Claude ${version ?? "?"}) was inconclusive at ${level}; using tool_denylist for now`);
        if (version) writeCache(key, "tool_denylist", { inconclusive: true });
        inconclusiveUntil = now() + inconclusiveTtlMs;
        return { level: "tool_denylist", final: false };
      }
      logger.warn(`[Chorus] swarm readonly self-check (Claude ${version ?? "?"}): MCP calls are blocked under ${level}`);
    }
    if (version) writeCache(key, "credential_only");
    return { level: "credential_only", final: true };
  }
  let provisional = null;
  return async function resolveReadonlyLevel() {
    if (settled) return settled;
    if (provisional && inconclusiveUntil > now()) return provisional;
    provisional = null;
    inFlight ??= resolve().finally(() => { inFlight = null; });
    const { level, final } = await inFlight;
    if (final) settled = level;
    else provisional = level;
    return level;
  };
}
