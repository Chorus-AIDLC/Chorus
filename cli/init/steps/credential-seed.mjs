// cli/init/steps/credential-seed.mjs
// The `once`-scoped step that captures Chorus credentials for `chorus init` and
// seeds them into the centralized daemon config (~/.chorus/daemon.json). It loops
// the init SELECTION (ctx.selection) and captures ONE Chorus key per selected
// agent, writing each as its own `agents[]` entry tagged with the daemon agentType
// its adapter maps to (cli/init/agent-type-map.mjs — claude→claude-code, codex,
// kiro, pi, trae, agy, everything else — opencode/openclaw/dsh/hermes — →offline). This is how one `chorus init` run wires several
// agents into a single daemon at once (daemon-multi-agent).
//
// It reuses the existing, tested credential plumbing:
//   - validateAndFetchIdentity (cli/chorus-client.mjs) to validate each key
//   - appendAgentConfig (cli/login.mjs) to APPEND each validated agent to
//     `agents[]` without disturbing any other agent (migration + dedup handled
//     there), all through the MERGE-SAFE updateDaemonConfig writer that preserves
//     yoloAckAt / cwds / sigintTimeoutMs.
//
// It writes credentials ONLY into `agents[]` — the flat top-level url/apiKey
// (+ identity) agent config is DEPRECATED and is no longer written here (writing
// both duplicated the first agent: once flat, once in agents[]). Single-credential
// consumers still resolve fine: `resolveCredentials` (cli/credentials.mjs) falls
// back to `agents[0]` when the flat pair is absent, and the multi-agent resolver
// reads `agents[]` directly.
//
// dsh EXCEPTION — a SECOND credential sink: when a selected agent is DeepSeek
// Harness (`dsh`), this step ALSO seeds CHORUS_URL + CHORUS_API_KEY +
// CHORUS_AGENT_PROFILE into `$DSH_HOME/.env` (see writeDshCredentialsEnv). That
// file is dsh's ESTABLISHED
// credential channel (formerly written by the now-retired public/dsh-credentials.sh):
// dsh scrubs credential-shaped env from tool subprocesses, so the dsh doc-mirror
// wrapper (packages/chorus-dsh/bin/chorus-mcp-call.mjs) reads it via node:util
// parseEnv when the `chorus` CLI is absent from PATH. daemon.json alone does NOT
// reach that wrapper, hence the dual write. It is dsh-ONLY — no other agent gets
// a .env — and is NOT a general per-agent secret mechanism.
//
// Key handling: keys are validated then written 0600 (via updateDaemonConfig) and
// never echoed. A subsequent selected agent is NEVER given the first agent's key —
// on a non-TTY where its key can't be captured, the agent is REPORTED as still
// needing one rather than silently reusing an identity.
//
// Runs BEFORE plugin-install (order 10 < 20) so a machine is authenticated before
// its agents are wired.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { parseEnv } from "node:util";

import { STEP_SCOPES, OUTCOME_ACTIONS } from "../contracts.mjs";
import {
  prompt as defaultPrompt,
  appendAgentConfig as defaultAppendAgentConfig,
  updateAgentSettings as defaultUpdateAgentSettings,
} from "../../login.mjs";
import { resolveInstallCwds as defaultResolveInstallCwds } from "../../daemon-install-config.mjs";
import { validateAndFetchIdentity } from "../../chorus-client.mjs";
import { agentTypeForSelection, isWakeableAgentType } from "../agent-type-map.mjs";
import { writePiMcpServer, resolvePiMcpConfigPath } from "../pi-mcp-config.mjs";
import { probePiBackend } from "../pi-mcp-backend.mjs";
import { binaryOnPath as defaultBinaryOnPath } from "../detect.mjs";
import { CODEX_FAMILY } from "../../codex-family.mjs";

const STEP_ID = "credential-seed";
const { SEEDED, SKIPPED, FAILED } = OUTCOME_ACTIONS;
const out = (action, detail, extra) => ({ stepId: STEP_ID, action, detail, ...(extra ?? {}) });

/** A non-empty trimmed string, or undefined. */
function nonEmpty(value) {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/**
 * Whether an init selection id is the DeepSeek Harness (dsh). dsh needs a SECOND
 * credential sink beyond ~/.chorus/daemon.json — see {@link writeDshCredentialsEnv}.
 * We gate on the selection id, NOT the daemon agentType: dsh maps to the shared
 * "offline" agentType (agent-type-map.mjs) alongside opencode/openclaw, so the
 * agentType cannot single dsh out. The id can.
 * @param {string} id
 */
function isDshSelection(id) {
  return id === "dsh";
}

/**
 * Resolve $DSH_HOME the same way dsh (and the retired public/dsh-credentials.sh)
 * did: `env.DSH_HOME` trimmed if set, else `~/.dsh`.
 * @param {Record<string, string | undefined>} env
 */
function resolveDshHome(env) {
  return nonEmpty(env.DSH_HOME) ?? join(homedir(), ".dsh");
}

/**
 * Merge-preserving upsert of CHORUS_URL + CHORUS_API_KEY into `$DSH_HOME/.env`,
 * faithfully taking over what the RETIRED public/dsh-credentials.sh used to write.
 *
 * This is dsh's ESTABLISHED credential channel — NOT a new general per-agent
 * secret write. dsh scrubs credential-shaped variables from tool subprocesses, so
 * its doc-mirror wrapper (packages/chorus-dsh/bin/chorus-mcp-call.mjs) reads the
 * credential keys (CHORUS_URL / CHORUS_API_KEY) from `$DSH_HOME/.env` via node:util
 * `parseEnv` whenever the `chorus` CLI is absent from PATH (e.g. invoked via `npx`
 * rather than the documented `npm install -g @chorus-aidlc/chorus`
 * global-install path). Only a `dsh` selection ever reaches this writer; every
 * other agent gets no .env.
 *
 * CHORUS_AGENT_PROFILE (the agent's UUID) is written here too, but for a DIFFERENT
 * reason than the credentials: it is NOT credential-shaped, so dsh does NOT scrub
 * it — dsh loads `$DSH_HOME/.env` into the session, and the profile reaches tools
 * (including the wrapper) directly on `process.env`. Persisting it here is what lets
 * `chorus agents add` skip the manual `export CHORUS_AGENT_PROFILE=…` hint for dsh
 * (init.mjs profileExportHint), and pins WHICH agent dsh acts as when several are
 * configured (the wrapper then delegates `chorus mcp call --agent <profile>`).
 *
 * Behavior (mirrors the old shell writer):
 *   - Preserves every unrelated line verbatim.
 *   - Upserts CHORUS_URL / CHORUS_API_KEY, plus CHORUS_AGENT_PROFILE when provided
 *     (replacing an existing line in place — with or without an `export ` prefix,
 *     and collapsing any duplicates — else appending). Idempotent: a re-run with
 *     the same values reproduces the file.
 *   - Creates `$DSH_HOME` + the file if absent. Atomic write (temp + rename) at
 *     mode 0600.
 *
 * The secret is only ever written into the 0600 file — never argv, never a log.
 * (The profile is a UUID, not a secret.)
 *
 * @param {{ dshHome: string, url: string, apiKey: string, agentProfile?: string }} args
 * @param {{
 *   read?: (p: string) => string,
 *   write?: (p: string, c: string, o: object) => void,
 *   mkdir?: (p: string, o: object) => void,
 *   rename?: (from: string, to: string) => void,
 * }} [deps]
 * @returns {string} the .env path written
 */
export function writeDshCredentialsEnv({ dshHome, url, apiKey, agentProfile }, deps = {}) {
  // Managed keys: the two credential keys always; CHORUS_AGENT_PROFILE (the agent's
  // UUID) when one was resolved. Only managed keys are rewritten — any other line
  // (including a stale CHORUS_AGENT_PROFILE when none is provided this run) is kept
  // verbatim by the shared upsert, so the unrelated-line contract holds.
  const managed = { CHORUS_URL: url, CHORUS_API_KEY: apiKey };
  if (nonEmpty(agentProfile)) managed.CHORUS_AGENT_PROFILE = agentProfile.trim();
  return upsertDotenvFile({ path: join(dshHome, ".env"), managed }, deps);
}

/**
 * Merge-preserving upsert of a set of managed `KEY=value` pairs into a dotenv file — the
 * shared core of {@link writeDshCredentialsEnv} and {@link writeCodexEnvFile}. Replaces each
 * managed key IN PLACE at its first occurrence (dropping any later duplicate, tolerating an
 * `export ` prefix), preserves every unrelated line verbatim, and appends any managed key not
 * already present in stable `Object.keys(managed)` order. Atomic write: temp file (0600) in
 * the same dir, then rename over the target; the parent dir is created if absent. Idempotent:
 * a re-run with the same `managed` reproduces byte-identical content.
 *
 * Values are written verbatim (dotenv `KEY=value`, no quoting) — a secret only ever lands in
 * the 0600 file, never argv/logs; the CALLER must not echo them.
 * @param {{ path: string, managed: Record<string, string> }} args
 * @param {{
 *   read?: (p: string) => string,
 *   write?: (p: string, c: string, o: object) => void,
 *   mkdir?: (p: string, o: object) => void,
 *   rename?: (from: string, to: string) => void,
 * }} [deps]
 * @returns {string} the dotenv path written
 */
export function upsertDotenvFile({ path: envPath, managed }, deps = {}) {
  const read = deps.read ?? ((p) => readFileSync(p, "utf8"));
  const write = deps.write ?? writeFileSync;
  const mkdir = deps.mkdir ?? mkdirSync;
  const rename = deps.rename ?? renameSync;

  const managedKeys = Object.keys(managed);
  const keyLine = new RegExp(`^\\s*(?:export\\s+)?(${managedKeys.join("|")})\\s*=`);
  const seen = new Set();

  let existing = "";
  try {
    existing = read(envPath);
  } catch {
    existing = ""; // no file yet — start fresh
  }

  const lines = existing.length ? existing.split(/\r?\n/) : [];
  // Drop a single trailing empty element from a final newline so idempotent re-runs never
  // accumulate blank lines.
  if (lines.length && lines[lines.length - 1] === "") lines.pop();

  const outLines = [];
  for (const line of lines) {
    const m = line.match(keyLine);
    if (m) {
      const key = m[1];
      if (!seen.has(key)) {
        outLines.push(`${key}=${managed[key]}`); // replace in place
        seen.add(key);
      }
      continue; // drop this (and any later duplicate) managed line
    }
    outLines.push(line); // preserve unrelated line verbatim
  }
  // Append any managed key not already present (stable order).
  for (const key of managedKeys) {
    if (!seen.has(key)) outLines.push(`${key}=${managed[key]}`);
  }

  const content = outLines.join("\n") + "\n";

  mkdir(dirname(envPath), { recursive: true });
  // Atomic write: temp file (0600) in the same dir, then rename over target.
  const tmp = `${envPath}.tmp`;
  write(tmp, content, { mode: 0o600 });
  rename(tmp, envPath);
  return envPath;
}

/**
 * Whether an init selection id is Claude Code (`claude`). Claude Code gets a SECOND
 * credential sink beyond ~/.chorus/daemon.json — its user-global ~/.claude/settings.json
 * `env` block — so INTERACTIVE Claude Code authenticates with no manual export (the plugin
 * `.mcp.json` interpolates `${CHORUS_URL}`/`${CHORUS_API_KEY}` from that env at session
 * start). We gate on the selection id, NOT the mapped daemon agentType (`claude` →
 * "claude-code"). Mirrors {@link isDshSelection}.
 * @param {string} id
 */
function isClaudeSelection(id) {
  return id === "claude";
}

/**
 * Resolve the USER-GLOBAL Claude Code settings.json path. Honors `CLAUDE_CONFIG_DIR` (which
 * replaces ~/.claude wholesale per Claude Code docs), then `HOME` (so tests can inject a
 * temp home), else the OS home dir. ALWAYS the user-global file — NEVER a project-level
 * `.claude/settings.json` (git-tracked; would leak the `cho_` key) or `.claude/settings.local.json`.
 * @param {Record<string, string | undefined>} env
 */
function resolveClaudeSettingsPath(env) {
  const base = nonEmpty(env.CLAUDE_CONFIG_DIR) ?? join(nonEmpty(env.HOME) ?? homedir(), ".claude");
  return join(base, "settings.json");
}

/**
 * Read the `CHORUS_AGENT_PROFILE` currently recorded in a Claude Code settings.json `env`
 * block, for cross-run REPOINT detection. Returns undefined on a missing / unreadable /
 * malformed file or when no such key exists — callers treat undefined as "no prior
 * identity" (safe to write). Never throws.
 * @param {string} settingsPath
 * @param {{ read?: (p: string) => string }} [deps]
 * @returns {string | undefined}
 */
export function readClaudeSettingsProfile(settingsPath, deps = {}) {
  const read = deps.read ?? ((p) => readFileSync(p, "utf8"));
  try {
    const parsed = JSON.parse(read(settingsPath));
    const env = parsed && typeof parsed === "object" ? parsed.env : undefined;
    return env && typeof env === "object" && !Array.isArray(env) ? nonEmpty(env.CHORUS_AGENT_PROFILE) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Merge-preserving upsert of CHORUS_URL + CHORUS_API_KEY (+ CHORUS_AGENT_PROFILE) into the
 * `env` block of the user-global ~/.claude/settings.json. The Claude Code analogue of
 * {@link writeDshCredentialsEnv}: same invariants (idempotent, 0600, atomic temp+rename,
 * key never echoed), but the target is a JSON object rather than a dotenv file.
 *
 * settings.json `env` is injected at session start BEFORE the MCP client connects and is
 * inherited by hook + Bash/CLI subprocesses, so this one write satisfies native MCP auth
 * (`.mcp.json` `${VAR}` interpolation), the plugin hooks, AND the skill `chorus` CLI — no
 * manual export. (Verified against Claude Code docs mcp.md / env-vars.md.)
 *
 * Behavior:
 *   - Missing file → start from `{}` (create the config dir if absent).
 *   - Existing but UNPARSEABLE JSON, a non-object root, or a present-but-non-object `env`
 *     → THROW (never clobber a file we cannot safely merge; the caller treats a throw as a
 *     write failure and keeps the export hint).
 *   - Upserts ONLY the three managed keys into `parsed.env`; every other env key and every
 *     other top-level field is preserved verbatim.
 *   - Atomic write: temp file (0600) in the same dir, then rename over the target.
 *   - Idempotent: a re-run with the same values reproduces the file.
 *
 * The API key is only ever written into the 0600 file — never argv, never a log.
 * @param {{ settingsPath: string, url: string, apiKey: string, agentProfile?: string }} args
 * @param {{
 *   read?: (p: string) => string,
 *   write?: (p: string, c: string, o: object) => void,
 *   mkdir?: (p: string, o: object) => void,
 *   rename?: (from: string, to: string) => void,
 * }} [deps]
 * @returns {string} the settings.json path written
 */
export function writeClaudeSettingsEnv({ settingsPath, url, apiKey, agentProfile }, deps = {}) {
  const read = deps.read ?? ((p) => readFileSync(p, "utf8"));
  const write = deps.write ?? writeFileSync;
  const mkdir = deps.mkdir ?? mkdirSync;
  const rename = deps.rename ?? renameSync;

  let raw;
  try {
    raw = read(settingsPath);
  } catch {
    raw = undefined; // no file yet — start fresh
  }

  let parsed = {};
  if (typeof raw === "string" && raw.trim()) {
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      throw new Error(`existing ${settingsPath} is not valid JSON (${err?.message ?? err}) — refusing to overwrite`);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(`existing ${settingsPath} is not a JSON object — refusing to overwrite`);
    }
  }

  // Preserve an existing `env` object; a present-but-non-object `env` is unsafe to merge.
  let envBlock = parsed.env;
  if (envBlock === undefined || envBlock === null) {
    envBlock = {};
  } else if (typeof envBlock !== "object" || Array.isArray(envBlock)) {
    throw new Error(`existing ${settingsPath} has a non-object "env" block — refusing to overwrite`);
  }

  const merged = { ...envBlock, CHORUS_URL: url, CHORUS_API_KEY: apiKey };
  if (nonEmpty(agentProfile)) merged.CHORUS_AGENT_PROFILE = agentProfile.trim();
  parsed.env = merged;

  const content = `${JSON.stringify(parsed, null, 2)}\n`;

  mkdir(dirname(settingsPath), { recursive: true });
  // Atomic write: temp file (0600) in the same dir, then rename over target.
  const tmp = `${settingsPath}.tmp`;
  write(tmp, content, { mode: 0o600 });
  rename(tmp, settingsPath);
  return settingsPath;
}

/**
 * Whether an init selection id is Codex (`codex`). Codex gets a SECOND credential sink
 * beyond ~/.chorus/daemon.json — its own `~/.codex/.env` dotenv file — so INTERACTIVE
 * Codex's plugin lifecycle hooks (SessionStart check-in / PostToolUse) AND its shell-tool
 * `chorus` calls resolve identity with no manual export. Codex loads `~/.codex/.env` into
 * its own process env at arg0 startup (filtering only `CODEX_*` keys), and that env is
 * snapshotted into every hook subprocess and inherited by the shell tool — so a single
 * dotenv write covers both surfaces (unlike `[shell_environment_policy].set`, which reaches
 * the shell tool but NOT the hooks). Native MCP is already export-free via the literal
 * Bearer `codex plugin add` bakes into config.toml (left untouched here). We gate on the
 * selection id, NOT the mapped daemon agentType (`codex` → "codex"). Mirrors
 * {@link isDshSelection} / {@link isClaudeSelection}.
 * @param {string} id
 */
function isCodexSelection(id) {
  return id === "codex";
}

/**
 * The Codex-family profile for an init selection id, or null. `codex` → CODEX_FAMILY.codex,
 * `trae` → CODEX_FAMILY.trae. TRAE CLI (a Codex fork) gets the same `.env` sink at
 * `$TRAE_HOME|~/.trae/.env` — VERIFIED traecli 0.209.1 with an isolated TRAE_HOME: the file is
 * loaded into the traecli process env at startup (resolving `bearer_token_env_var` for native
 * MCP), reaches child processes (app-server `command/exec`), and OVERRIDES a conflicting shell
 * export — exactly the Codex semantics.
 * @param {string} id
 */
function codexFamilySelection(id) {
  return isCodexSelection(id) ? CODEX_FAMILY.codex : id === "trae" ? CODEX_FAMILY.trae : null;
}

/**
 * Resolve the Codex `~/.codex/.env` dotenv path. Honors `CODEX_HOME` (Codex's own override,
 * same as cli/codex-spawner.mjs + install-methods.mjs), then `HOME` (so tests can inject a
 * temp home), else the OS home dir — matching how the Codex install/spawn code already
 * resolves `~/.codex`. This is the file Codex's arg0 loader reads into its process env; the
 * literal `[mcp_servers.chorus]` Bearer lives separately in `config.toml` and is untouched.
 * Pass a CODEX_FAMILY profile to resolve another fork's dotenv (TRAE: `$TRAE_HOME|~/.trae/.env`).
 * @param {Record<string, string | undefined>} env
 * @param {typeof CODEX_FAMILY.codex} [profile] defaults to Codex
 */
export function resolveCodexEnvPath(env, profile = CODEX_FAMILY.codex) {
  const base = nonEmpty(env[profile.homeEnv]) ?? join(nonEmpty(env.HOME) ?? homedir(), profile.homeDir);
  return join(base, ".env");
}

/**
 * Merge-preserving upsert of CHORUS_URL + CHORUS_API_KEY + CHORUS_AGENT_PROFILE into the
 * Codex `~/.codex/.env` dotenv file. The Codex analogue of {@link writeClaudeSettingsEnv} /
 * {@link writeDshCredentialsEnv}, and — like dsh — a thin wrapper over the shared
 * {@link upsertDotenvFile} (same invariants: idempotent, 0600, atomic temp+rename,
 * merge-preserving, key never echoed).
 *
 * Codex loads `~/.codex/.env` into its OWN process env at arg0 startup (dotenvy, filtering
 * only `CODEX_*` keys). That process env is snapshotted into every plugin hook subprocess
 * (SessionStart check-in / PostToolUse) AND inherited by the exec/shell tool — so this single
 * dotenv write makes interactive Codex export-free on BOTH surfaces. Contrast the prior
 * `config.toml [shell_environment_policy].set`, which reached the shell tool but NOT the
 * hooks. All three vars are REQUIRED (unlike dsh's optional profile), because the Codex hooks
 * never make a bare auto-single MCP call and the profile pins WHICH agent to act as.
 *
 * The literal `[mcp_servers.chorus]` Bearer (native MCP auth) lives separately in
 * `config.toml` and is never touched here.
 *
 * The API key is only ever written into the 0600 file — never argv, never a log.
 * @param {{ envPath: string, url: string, apiKey: string, agentProfile: string }} args
 * @param {{
 *   read?: (p: string) => string,
 *   write?: (p: string, c: string, o: object) => void,
 *   mkdir?: (p: string, o: object) => void,
 *   rename?: (from: string, to: string) => void,
 * }} [deps]
 * @returns {string} the `~/.codex/.env` path written
 */
export function writeCodexEnvFile({ envPath, url, apiKey, agentProfile }, deps = {}) {
  const u = nonEmpty(url);
  const k = nonEmpty(apiKey);
  const prof = nonEmpty(agentProfile);
  if (!u || !k || !prof) {
    throw new Error("writeCodexEnvFile requires url, apiKey, and agentProfile");
  }
  return upsertDotenvFile(
    { path: envPath, managed: { CHORUS_URL: u, CHORUS_API_KEY: k, CHORUS_AGENT_PROFILE: prof } },
    deps,
  );
}

/**
 * Whether an init selection id is Hermes (`hermes`). Hermes gets its own credential sink —
 * `$HERMES_HOME/.env` — because the Chorus Hermes plugin reads CHORUS_URL / CHORUS_API_KEY
 * only from the process env, and Hermes' `load_hermes_dotenv()` loads that file into
 * `os.environ` at CLI and gateway startup (overriding stale shell exports). A gateway run as
 * a systemd/launchd service never inherits the operator's shell, so this file is the only
 * export-free channel. Mirrors {@link isCodexSelection}.
 * @param {string} id
 */
function isHermesSelection(id) {
  return id === "hermes";
}

/**
 * Resolve the Hermes dotenv path: `$HERMES_HOME/.env`, else `~/.hermes/.env` (Hermes'
 * `get_hermes_home()`; same resolution as resolveHermesConfigPath). `HOME` is honored so
 * tests can inject a temp home.
 * @param {Record<string, string | undefined>} env
 */
export function resolveHermesEnvPath(env) {
  const base = nonEmpty(env.HERMES_HOME) ?? join(nonEmpty(env.HOME) ?? homedir(), ".hermes");
  return join(base, ".env");
}

/**
 * Merge-preserving upsert of CHORUS_URL + CHORUS_API_KEY + CHORUS_AGENT_PROFILE into the
 * Hermes `.env`. Same invariants as {@link writeCodexEnvFile} (shared {@link upsertDotenvFile}:
 * idempotent, 0600, atomic temp+rename, other keys — e.g. model provider keys — preserved,
 * key never echoed). The native `mcp_servers.chorus` entry keeps its `Bearer ${CHORUS_API_KEY}`
 * placeholder, which Hermes expands from this env.
 * @param {{ envPath: string, url: string, apiKey: string, agentProfile: string }} args
 * @param {Parameters<typeof upsertDotenvFile>[1]} [deps]
 * @returns {string} the `.env` path written
 */
export function writeHermesEnvFile({ envPath, url, apiKey, agentProfile }, deps = {}) {
  const u = nonEmpty(url);
  const k = nonEmpty(apiKey);
  const prof = nonEmpty(agentProfile);
  if (!u || !k || !prof) {
    throw new Error("writeHermesEnvFile requires url, apiKey, and agentProfile");
  }
  return upsertDotenvFile(
    { path: envPath, managed: { CHORUS_URL: u, CHORUS_API_KEY: k, CHORUS_AGENT_PROFILE: prof } },
    deps,
  );
}

/**
 * Read the `CHORUS_AGENT_PROFILE` currently recorded in a Codex `~/.codex/.env`, for cross-run
 * REPOINT detection (the Codex analogue of {@link readClaudeSettingsProfile}). Parses the
 * dotenv with `node:util` `parseEnv` (matching how the dsh tests read the same channel).
 * Returns undefined on a missing / unreadable / malformed file or when no such key exists —
 * callers treat undefined as "no prior identity" (safe to write). Never throws.
 * @param {string} envPath
 * @param {{ read?: (p: string) => string }} [deps]
 * @returns {string | undefined}
 */
export function readCodexEnvProfile(envPath, deps = {}) {
  const read = deps.read ?? ((p) => readFileSync(p, "utf8"));
  try {
    const parsed = parseEnv(read(envPath));
    return parsed && typeof parsed === "object" ? nonEmpty(parsed.CHORUS_AGENT_PROFILE) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether an init selection id is Pi (`pi`). Native MCP or the legacy adapter reads
 * the selected global config with an mcpServers.chorus entry whose Authorization references
 * the API key by ENV VAR (`Bearer ${CHORUS_API_KEY}`), NO literal key on disk. Unlike dsh /
 * Claude Code / Codex, pi has NO settings env-file to persist the key + profile into, so this
 * write does NOT suppress the CHORUS_AGENT_PROFILE export hint: interactive pi still needs
 * CHORUS_API_KEY (+ CHORUS_AGENT_PROFILE) exported in its shell. We gate on the selection id,
 * not other hosts. Mirrors {@link isDshSelection} / {@link isClaudeSelection} / {@link isCodexSelection}.
 * @param {string} id
 */
function isPiSelection(id) {
  return id === "pi";
}

/**
 * @param {import("../contracts.mjs").StepContext & {
 *   validateCredentials?: Function, appendAgent?: Function, writeLogin?: Function,
 *   promptFn?: Function,
 * }} ctx
 * @returns {Promise<import("../contracts.mjs").StepOutcome | import("../contracts.mjs").StepOutcome[]>}
 */
export async function seedCredentials(ctx) {
  const env = ctx.env ?? process.env;
  const io = ctx.io ?? {};
  const isTTY = !!io.isTTY;
  const flags = ctx.flags ?? {};
  const validate = ctx.validateCredentials ?? validateAndFetchIdentity;
  const append = ctx.appendAgent ?? defaultAppendAgentConfig;
  const updateSettings = ctx.updateAgentSettings ?? defaultUpdateAgentSettings;
  const resolveCwds = ctx.resolveInstallCwds ?? defaultResolveInstallCwds;
  const ask = ctx.promptFn ?? defaultPrompt;
  const writeDshEnv = ctx.writeDshEnv ?? writeDshCredentialsEnv;
  const writeClaudeSettings = ctx.writeClaudeSettings ?? writeClaudeSettingsEnv;
  const readSettingsProfile = ctx.readClaudeSettingsProfile ?? readClaudeSettingsProfile;
  const writeCodexEnv = ctx.writeCodexEnv ?? writeCodexEnvFile;
  const readCodexProfile = ctx.readCodexEnvProfile ?? readCodexEnvProfile;
  const writeHermesEnv = ctx.writeHermesEnv ?? writeHermesEnvFile;
  // Same dotenv format as ~/.codex/.env, so the Codex reader parses it.
  const readHermesProfile = ctx.readHermesEnvProfile ?? readCodexEnvProfile;
  const writePiMcp = ctx.writePiMcp ?? writePiMcpServer;

  let selection = Array.isArray(ctx.selection) ? ctx.selection.filter((id) => nonEmpty(id)) : [];
  if (selection.length === 0) {
    return out(SKIPPED, "no agents selected — no credentials to seed");
  }

  // Hermes selected but not installed: its plugin-install step will report "not detected"
  // and write nothing, so don't park a key for it in ~/.chorus/daemon.json either. Filtered
  // BEFORE the loop so the first remaining agent still gets the --api-key/CHORUS_API_KEY prefill.
  const skippedOutcomes = [];
  if (selection.includes("hermes") && !(ctx.binaryOnPath ?? defaultBinaryOnPath)(["hermes"], { env })) {
    selection = selection.filter((id) => id !== "hermes");
    skippedOutcomes.push(out(SKIPPED, "hermes: hermes CLI not detected on PATH — no credentials seeded"));
    if (selection.length === 0) return skippedOutcomes;
  }

  // The Chorus server URL is shared across all selected agents (one Chorus
  // instance). Resolve it once from flags/env, prompting a single time on a TTY.
  let url = nonEmpty(flags.url) ?? nonEmpty(env.CHORUS_URL);
  if (!url && isTTY && typeof ask === "function") {
    url = nonEmpty(await ask("Chorus URL: "));
  }

  // Resolve the served working-directory SET once and stamp it PER-AGENT into each
  // agents[] entry below. The daemon reads cwds per agent (cfg.cwds is authoritative);
  // the flat top-level `cwds` is a deprecated single-agent leftover — writeConfig is a
  // no-op here so we take only the resolved value, never a top-level write (daemon-setup
  // no longer writes it either). Failure degrades to no cwds (daemon defaults to cwd).
  let cwds = [];
  let cwdsRequested = false;
  try {
    const resolved = await resolveCwds(flags, {
      isTTY,
      skip: !isTTY || flags.yes === true,
      writeConfig: () => {},
      readJson: ctx.readJson,
      loginPath: ctx.loginPath,
      prompt: ask,
      log: typeof io.log === "function" ? io.log : () => {},
    });
    cwds = Array.isArray(resolved?.cwds) ? resolved.cwds : [];
    cwdsRequested = resolved?.source === "flag" || resolved?.source === "interactive";
  } catch {
    cwds = [];
  }

  /** @type {import("../contracts.mjs").StepOutcome[]} */
  const outcomes = [...skippedOutcomes];

  for (let i = 0; i < selection.length; i += 1) {
    const id = selection[i];
    const agentType = agentTypeForSelection(id);

    // Key capture: the FIRST agent pre-fills from --api-key / CHORUS_API_KEY; every
    // agent prompts on a TTY. A later agent is NEVER handed an earlier agent's key.
    let apiKey = i === 0 ? nonEmpty(flags.apiKey) ?? nonEmpty(env.CHORUS_API_KEY) : undefined;
    if (!apiKey && isTTY && typeof ask === "function") {
      apiKey = nonEmpty(await ask(`Chorus API key for ${id} (cho_...): `, { mask: true }));
    }

    if (!url || !apiKey) {
      // Cannot capture this agent's own key (non-TTY, nothing pre-filled). Report it
      // — never silently reuse another identity's key across agents.
      const missing = !url ? "URL + API key" : "API key";
      outcomes.push(
        out(
          FAILED,
          `${id}: missing Chorus ${missing} — pass --url/--api-key (first agent) or run interactively; ` +
            `this agent still needs its own key`,
        ),
      );
      continue;
    }

    let identity;
    try {
      identity = await validate({ url, apiKey });
    } catch (err) {
      outcomes.push(out(FAILED, `${id}: credential validation failed: ${err?.message ?? String(err)}`));
      continue;
    }

    // daemon-wake opt-in (only for a daemon-wakeable backend; offline agents can never
    // be woken, so they get NO daemonWake field). DEFAULT off: an added agent is parked
    // (its key serves `chorus mcp`) but not woken until the operator opts in — via
    // `--daemon-wake <ids>` / `--daemon-wake-all`, or a per-agent prompt on a TTY.
    let daemonWake;
    // Whether the operator actually ASKED for this value, as opposed to it being
    // the non-TTY default. The distinction matters only on a re-run against an
    // already-configured agent: applying a defaulted `false` there would quietly
    // switch waking back OFF for an agent the operator had opted in.
    let daemonWakeRequested = false;
    if (isWakeableAgentType(agentType)) {
      const flaggedAll = flags.daemonWakeAll === true;
      const flaggedThis = Array.isArray(flags.daemonWake) && flags.daemonWake.includes(id);
      if (flaggedAll || flaggedThis) {
        daemonWake = true;
        daemonWakeRequested = true;
      } else if (isTTY && typeof ask === "function") {
        const ans = String(
          (await ask(`Enable daemon waking for ${identity.name} (${agentType})? [y/N]: `)) ?? "",
        ).trim();
        daemonWake = /^y(es)?$/i.test(ans);
        daemonWakeRequested = true; // an interactive answer is an explicit choice
      } else {
        daemonWake = false; // non-TTY default: not woken
      }
    }

    // Append as its own agents[] entry, tagged with the mapped daemon agentType
    // (offline when the backend isn't daemon-wakeable), its OWN cwds, and the resolved
    // daemonWake (explicit boolean for wakeable backends; omitted for offline).
    // Merge-safe; dedups on key; only touches the newly-added entry.
    const res = append({
      url,
      apiKey,
      agentType,
      agentUuid: identity.uuid,
      agentName: identity.name,
      ...(cwds.length ? { cwds } : {}),
      ...(daemonWake !== undefined ? { daemonWake } : {}),
    });

    // dsh-only: ALSO restore the retired dsh-credentials.sh channel by seeding
    // $DSH_HOME/.env, so the doc-mirror wrapper resolves creds when `chorus` is
    // off PATH (the npx init path). Runs regardless of the daemon.json dedup
    // result (an idempotent re-run still repairs a missing/stale .env). Only the
    // path is ever surfaced — never the key.
    let dshNote = "";
    // When the profile is persisted in $DSH_HOME/.env, dsh loads it into the session
    // env for free — so init.mjs SKIPS the manual `export CHORUS_AGENT_PROFILE=…`
    // hint for this agent (every non-dsh agent still gets the hint). Only set on a
    // successful .env write; if it failed, the hint is still shown as a fallback.
    let profileInEnv = false;
    if (isDshSelection(id)) {
      try {
        const envPath = writeDshEnv({ dshHome: resolveDshHome(env), url, apiKey, agentProfile: identity.uuid });
        dshNote = `; seeded CHORUS_URL/CHORUS_API_KEY/CHORUS_AGENT_PROFILE into ${envPath} (0600)`;
        profileInEnv = true;
      } catch (err) {
        dshNote = `; WARNING: could not seed $DSH_HOME/.env: ${err?.message ?? String(err)}`;
      }
    }

    // claude-only: ALSO write the user-global ~/.claude/settings.json `env` block so
    // INTERACTIVE Claude Code authenticates with no manual export. On a SUCCESSFUL write we
    // set settingsEnvWritten so init.mjs suppresses the manual export hint (like dsh's
    // profileInEnv). Runs regardless of the daemon.json dedup result (an idempotent re-run
    // repairs a missing/stale settings.json). The key is only written into the 0600 file.
    let claudeNote = "";
    let settingsEnvWritten = false;
    if (isClaudeSelection(id)) {
      const settingsPath = resolveClaudeSettingsPath(env);
      const newProfile = identity.uuid;
      // Cross-run REPOINT detection: the user-global env block holds ONE identity, and a
      // single run configures `claude` at most once (resolveSelection dedups ids). So a
      // DIFFERENT existing profile is a PRIOR run's identity — never overwrite it silently
      // (prompt on a TTY; WARN on non-TTY). Absent/equal → write (equal is idempotent).
      const existingProfile = readSettingsProfile(settingsPath);
      const isRepoint = existingProfile !== undefined && existingProfile !== newProfile;
      let doWrite = true;
      let declined = false;
      let repointWarn = "";
      if (isRepoint) {
        if (isTTY && typeof ask === "function") {
          const ans = String(
            (await ask(
              `Interactive Claude Code is currently configured as ${existingProfile}; ` +
                `repoint it to ${identity.name} (${newProfile})? [y/N]: `,
            )) ?? "",
          ).trim();
          if (!/^y(es)?$/i.test(ans)) {
            doWrite = false;
            declined = true;
          }
        } else {
          repointWarn = ` (WARNING: repointed interactive Claude Code from ${existingProfile} to ${newProfile})`;
        }
      }
      if (doWrite) {
        try {
          const p = writeClaudeSettings({ settingsPath, url, apiKey, agentProfile: newProfile });
          settingsEnvWritten = true;
          claudeNote = `; wrote CHORUS_URL/CHORUS_API_KEY/CHORUS_AGENT_PROFILE into ${p} (0600)${repointWarn}`;
        } catch (err) {
          // B1: profileExportHint prints only CHORUS_AGENT_PROFILE and CANNOT fix native MCP
          // (it interpolates ${CHORUS_URL}/${CHORUS_API_KEY}), and printing the key would
          // break never-echo. So emit an actionable, non-secret WARNING; the export hint is
          // still shown (settingsEnvWritten stays false) as a partial fallback.
          claudeNote =
            `; WARNING: could not write ${settingsPath} (${err?.message ?? String(err)}). ` +
            "Interactive Claude Code MCP will not connect until CHORUS_URL, CHORUS_API_KEY and " +
            `CHORUS_AGENT_PROFILE are in its env block — add them to ${settingsPath} (or export them). ` +
            "Your cho_ key is not shown here.";
        }
      } else if (declined) {
        // Declined repoint: the EXISTING settings.json identity remains, and since
        // settings.json env OVERRIDES the shell, a shell export would be ignored — so
        // direct the operator to the FILE, do not suggest exporting.
        claudeNote =
          `; left interactive Claude Code as ${existingProfile} — edit ${settingsPath} to change it ` +
          "(a shell export would be overridden by settings.json env).";
      }
      // Ambient-shell conflict heads-up: settings.json env OVERRIDES the shell, so if the
      // shell already exports a DIFFERENT identity, note it. Non-secret: compare the profile
      // UUID (primary) and the key IN MEMORY (never printed).
      const shellProfile = nonEmpty(env.CHORUS_AGENT_PROFILE);
      const shellKey = nonEmpty(env.CHORUS_API_KEY);
      if ((shellProfile && shellProfile !== newProfile) || (shellKey && shellKey !== apiKey)) {
        claudeNote +=
          "; note: your shell exports a different CHORUS_* identity — settings.json env " +
          "overrides it for interactive Claude Code";
      }
    }

    // codex-only: ALSO write ~/.codex/.env (dotenv) so INTERACTIVE Codex's plugin lifecycle
    // hooks (SessionStart check-in / PostToolUse) AND its shell-tool `chorus` calls resolve
    // identity with NO manual export — Codex loads ~/.codex/.env into its process env at arg0
    // startup, which the hooks snapshot and the shell tool inherits. UNGATED — every codex agent
    // (single- and multi-agent alike), because the Codex hooks never auto-single. Native MCP
    // stays export-free via the literal [mcp_servers.chorus] Bearer this write never touches. On
    // a SUCCESSFUL write set codexEnvWritten so init.mjs suppresses the export hint (like dsh's
    // profileInEnv / Claude Code's settingsEnvWritten). The key is only written into the 0600 file.
    let codexNote = "";
    let codexEnvWritten = false;
    const family = codexFamilySelection(id);
    if (family) {
      // Same sink for every Codex-family CLI (codex → ~/.codex/.env, trae → ~/.trae/.env).
      const label = family.displayName;
      const homeHint = `~/${family.homeDir}/.env`;
      const envPath = resolveCodexEnvPath(env, family);
      const newProfile = identity.uuid;
      // Cross-run REPOINT detection (mirrors Claude Code): ~/.codex/.env carries ONE identity and
      // a single run configures `codex` at most once, so a DIFFERENT existing profile is a PRIOR
      // run's identity — never overwrite it silently (prompt on a TTY; WARN on non-TTY).
      // Absent/equal → write (equal is idempotent). Because Codex's dotenv loader OVERRIDES the
      // shell, a declined repoint directs the operator to EDIT the file, not export. Compare by
      // the profile UUID, never the key.
      const existingProfile = readCodexProfile(envPath);
      const isRepoint = existingProfile !== undefined && existingProfile !== newProfile;
      let doWrite = true;
      let declined = false;
      let repointWarn = "";
      if (isRepoint) {
        if (isTTY && typeof ask === "function") {
          const ans = String(
            (await ask(
              `Interactive ${label} is currently configured as ${existingProfile}; ` +
                `repoint it to ${identity.name} (${newProfile})? [y/N]: `,
            )) ?? "",
          ).trim();
          if (!/^y(es)?$/i.test(ans)) {
            doWrite = false;
            declined = true;
          }
        } else {
          repointWarn = ` (WARNING: repointed interactive ${label} from ${existingProfile} to ${newProfile})`;
        }
      }
      if (doWrite) {
        try {
          const p = writeCodexEnv({ envPath, url, apiKey, agentProfile: newProfile });
          codexEnvWritten = true;
          // Export-free: ~/.codex/.env reaches BOTH the plugin hooks (SessionStart check-in /
          // PostToolUse, via Codex's process-env snapshot) AND the shell tool — no residual, no
          // "start codex from an exporting shell", no wrapper. Key never echoed.
          codexNote =
            `; wrote CHORUS_URL/CHORUS_API_KEY/CHORUS_AGENT_PROFILE into ${p} (0600)${repointWarn} — ` +
            `new ${label} processes load this environment for plugin hooks and shell-tool \`chorus\` calls; ` +
            "running App Server sessions may still use the old environment. Your cho_ key is not shown here.";
        } catch (err) {
          // Write failed (locked/unwritable). Emit an actionable, non-secret WARNING; the export
          // hint is still shown (codexEnvWritten stays false). No launcher wrapper.
          codexNote =
            `; WARNING: could not write ${envPath} (${err?.message ?? String(err)}). ` +
            `Interactive ${label} will not reach Chorus until CHORUS_URL, CHORUS_API_KEY and ` +
            `CHORUS_AGENT_PROFILE are in ${homeHint} — add them there (or export them). ` +
            "Your cho_ key is not shown here.";
        }
      } else if (declined) {
        // Declined repoint: the EXISTING ~/.codex/.env identity remains, and since Codex's dotenv
        // loader OVERRIDES the shell, a shell export would be ignored — direct the operator to the
        // FILE, do not suggest exporting.
        codexNote =
          `; left interactive ${label} as ${existingProfile} — edit ${envPath} to change it ` +
          `(a shell export would be overridden by ${label}'s ${homeHint} loader).`;
      }
    }

    // hermes-only: write $HERMES_HOME/.env so the Hermes CLI AND gateway (often a systemd/launchd
    // service that never sees the operator's shell) load CHORUS_URL/CHORUS_API_KEY into os.environ,
    // which is the only place the Chorus Hermes plugin reads them. Same repoint rules as Codex:
    // the file holds ONE identity and Hermes' loader overrides the shell, so a DIFFERENT prior
    // profile prompts on a TTY / warns on non-TTY. A successful write sets hermesEnvWritten
    // (export hint suppressed). The key is only written into the 0600 file.
    let hermesNote = "";
    let hermesEnvWritten = false;
    if (isHermesSelection(id)) {
      const envPath = resolveHermesEnvPath(env);
      const newProfile = identity.uuid;
      const existingProfile = readHermesProfile(envPath);
      const isRepoint = existingProfile !== undefined && existingProfile !== newProfile;
      let doWrite = true;
      let declined = false;
      let repointWarn = "";
      if (isRepoint) {
        if (isTTY && typeof ask === "function") {
          const ans = String(
            (await ask(
              `Hermes is currently configured as ${existingProfile}; ` +
                `repoint it to ${identity.name} (${newProfile})? [y/N]: `,
            )) ?? "",
          ).trim();
          if (!/^y(es)?$/i.test(ans)) {
            doWrite = false;
            declined = true;
          }
        } else {
          repointWarn = ` (WARNING: repointed Hermes from ${existingProfile} to ${newProfile})`;
        }
      }
      if (doWrite) {
        try {
          const p = writeHermesEnv({ envPath, url, apiKey, agentProfile: newProfile });
          hermesEnvWritten = true;
          hermesNote =
            `; wrote CHORUS_URL/CHORUS_API_KEY/CHORUS_AGENT_PROFILE into ${p} (0600)${repointWarn} — ` +
            "Hermes loads it at CLI and gateway startup; restart a running gateway (hermes gateway restart) " +
            "to pick it up. Your cho_ key is not shown here.";
        } catch (err) {
          hermesNote =
            `; WARNING: could not write ${envPath} (${err?.message ?? String(err)}). ` +
            "The Hermes gateway will not reach Chorus until CHORUS_URL and CHORUS_API_KEY are in " +
            `${envPath} — add them there. Your cho_ key is not shown here.`;
        }
      } else if (declined) {
        hermesNote =
          `; left Hermes as ${existingProfile} — edit ${envPath} to change it ` +
          "(a shell export would be overridden by Hermes' .env loader).";
      }
    }

    // pi-only: write the selected native or legacy backend's global MCP configuration. The
    // Authorization header references the key by env var (`Bearer ${CHORUS_API_KEY}`), so NO
    // literal cho_ key is written — the pi analogue of Codex's keyless [mcp_servers.chorus]
    // bearer_token_env_var and CC's plugin .mcp.json ${VAR} interpolation. The URL is not a
    // secret, so it is a resolved literal. UNGATED by daemon.json dedup (an idempotent re-run
    // still repairs a missing/stale mcp.json). Unlike dsh/claude/codex this write does NOT
    // suppress the CHORUS_AGENT_PROFILE export hint: pi has NO settings env-file to persist the
    // key + profile into, so interactive pi still needs CHORUS_API_KEY (+ CHORUS_AGENT_PROFILE)
    // in its shell — the daemon spawner injects them for the wake path. `piMcpWritten` is
    // reported for observability only; it is intentionally NOT in the hint-suppression set.
    let piNote = "";
    let piMcpWritten = false;
    if (isPiSelection(id)) {
      const backend = probePiBackend({ run: ctx.run, env, cwd: ctx.cwd });
      const configPath = resolvePiMcpConfigPath(env, backend);
      try {
        const p = writePiMcp({ configPath, url, backend });
        piMcpWritten = true;
        piNote =
          `; wrote mcpServers.chorus (Authorization: Bearer \${CHORUS_API_KEY}) into ${p} (0600) — ` +
          (backend.supported !== true ? `${backend.reason} MCP setup is incomplete. ` : backend.mode === "native"
            ? "native MCP uses its default codemode; no adapter is required. "
            : "legacy pi-mcp-adapter 5.0.0 uses mcp-adapter.json (takes precedence over migrated mcp.json). Fresh Chorus configuration enables directTools:true; existing user choices are preserved. Direct tool exposure is required for workflow/reviewer tool names. ") +
          "Package/configuration setup does not verify live MCP connectivity. No literal key is written. " +
          "Interactive pi still needs CHORUS_API_KEY (+ CHORUS_AGENT_PROFILE) exported in its " +
          "shell; the daemon injects them for the wake path. Your cho_ key is not shown here.";
      } catch {
        piNote =
          `; WARNING: could not write ${configPath} safely; inspect existing configuration without overwriting it. ` +
          "pi will not reach Chorus MCP until an mcpServers.chorus entry with an env-referenced " +
          `Authorization (Bearer \${CHORUS_API_KEY}) exists — add it to ${configPath}. ` +
          "Your cho_ key is not shown here.";
      }
    }

    // Combined side-file note + hint-suppression flags (dsh, claude, codex, hermes, and pi are mutually
    // exclusive selection ids, so at most one note is set per iteration). piMcpWritten is carried
    // for observability but is NOT a hint-suppression flag (see the pi branch above).
    const sideNote = `${dshNote}${claudeNote}${codexNote}${hermesNote}${piNote}`;
    const hintFlags = {
      ...(profileInEnv ? { profileInEnv: true } : {}),
      ...(settingsEnvWritten ? { settingsEnvWritten: true } : {}),
      // codexEnvAgentId names WHICH Codex-family selection wrote its .env (codex | trae), so the
      // per-agent restart step never mistakes one fork's write for the other's.
      ...(codexEnvWritten ? { codexEnvWritten: true, codexEnvAgentId: id } : {}),
      ...(hermesEnvWritten ? { hermesEnvWritten: true } : {}),
      ...(piMcpWritten ? { piMcpWritten: true } : {}),
    };

    if (!res.ok) {
      // The key already backs an agent, so `append` wrote nothing — including the
      // daemonWake / cwds computed for THIS run. Apply those to the existing entry
      // instead: without this, `--daemon-wake <id>` could never switch waking on
      // for an agent that was already configured, and still reported success.
      const requested = {
        ...(daemonWakeRequested ? { daemonWake } : {}),
        ...(cwdsRequested && cwds.length ? { cwds } : {}),
      };
      // Identity is carried either way so the orchestrator can still print the
      // CHORUS_AGENT_PROFILE export hint on an idempotent re-run.
      const meta = { agentUuid: identity.uuid, agentName: identity.name, ...hintFlags };
      const settingNames = Object.keys(requested);
      if (settingNames.length === 0) {
        outcomes.push(
          out(SKIPPED, `${id}: ${identity.name} (${identity.uuid}) already configured (same key) — left unchanged${sideNote}`, meta),
        );
        continue;
      }
      const upd = updateSettings({ apiKey, ...requested });
      if (!upd.ok) {
        // Settings were requested and could not be applied: report it as a failure
        // so a scripted run sees a nonzero exit instead of "Done".
        outcomes.push(
          out(FAILED, `${id}: ${identity.name} (${identity.uuid}) is configured, but ${settingNames.join(" / ")} could not be applied `
            + `(${upd.reason}) — edit ~/.chorus/daemon.json, or remove the agent with \`chorus agents remove ${identity.name}\` and add it again${sideNote}`, meta),
        );
        continue;
      }
      // changed:false is a genuine no-op — report it as SKIPPED, not as work done.
      outcomes.push(
        upd.changed
          ? out(SEEDED, `${id}: ${identity.name} (${identity.uuid}) already configured (same key) — updated ${upd.applied.join(" / ")} on agents[${upd.index}]${sideNote}`, meta)
          : out(SKIPPED, `${id}: ${identity.name} (${identity.uuid}) already configured (same key) — ${settingNames.join(" / ")} already at the requested value${sideNote}`, meta),
      );
      continue;
    }
    outcomes.push(
      out(
        SEEDED,
        `${id}: seeded ${identity.name} (${identity.uuid}) as ${agentType} → agents[${res.index}] in ~/.chorus/daemon.json${sideNote}`,
        // Structured identity for the completion profile-export hint (init.mjs).
        { agentUuid: identity.uuid, agentName: identity.name, ...hintFlags },
      ),
    );
  }

  return outcomes;
}

/** @type {import("../contracts.mjs").InitStep} */
export const credentialSeedStep = {
  id: STEP_ID,
  order: 10, // before plugin-install (order 20)
  scope: STEP_SCOPES.ONCE,
  run: seedCredentials,
};
