// cli/init/agy-install.mjs
// Google Antigravity CLI (`agy`) — Chorus plugin install + MCP auto-config for
// `chorus agents add` / `chorus init` (descriptor.install) and
// `chorus upgrade-plugins`.
//
// VERIFIED live against agy 1.5.25 (openspec change add-agy-plugin-daemon-backend,
// design.md "T1 findings" P4/P5):
//   - `agy plugin install <local dir>` copies the tree to
//     ~/.gemini/config/plugins/<name>/ and reports it enabled; a reinstall needs
//     `agy plugin uninstall <name>` first (exit 0 even when not installed).
//   - `agy plugin list --json` → [{ name, enabled, version, source, path, skills, hooks }].
//   - agy does NOT expand env vars in MCP configs, so the plugin ships no
//     mcp_config.json. Chorus is registered as a GLOBAL http server:
//       agy mcp add --type http -H "Authorization: Bearer <cho_key>" chorus <CHORUS_URL>/api/mcp
//     ("Add or update" — re-running with the same name updates it, other servers
//     are preserved). agy creates ~/.gemini/config/mcp_config.json 0644; we chmod
//     it 0600 because it now holds the literal key (same posture as Codex/Hermes).
//   - `agy mcp list` prints NAME/TYPE/STATUS/COMMAND-URL (never headers).
//
// Assets are DOWNLOADED from the connected Chorus instance
// (`${CHORUS_URL}/agy-plugin/<relpath>`, list in public/agy-plugin/manifest.txt),
// ALL fetched into memory before anything is written; a single failed fetch
// aborts with no agy command run and nothing written to agy's plugin dir.
//
// Never written: ~/.gemini/config/config.json (the user's model/gateway config).
// The key is never logged: every surfaced error text is redacted.

import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import { runCommand } from "./run-command.mjs";
import { normalizeAssetBase } from "./file-template.mjs";
import { OUTCOME_ACTIONS } from "./contracts.mjs";
import { resolveAgyPath } from "../agy-spawner.mjs";

const STEP_ID = "plugin-install";
const AGENT_ID = "agy";
const { INSTALLED, REPAIRED, SKIPPED, FAILED } = OUTCOME_ACTIONS;

/** Official installer the failure message points at (never auto-run). */
export const AGY_INSTALL_SCRIPT_URL = "https://antigravity.google/cli/install.sh";
/** Plugin name (public/agy-plugin/plugin.json) and global MCP server name. */
export const AGY_PLUGIN_NAME = "chorus";
export const AGY_MCP_SERVER_NAME = "chorus";

const out = (action, detail, extra) => ({ stepId: STEP_ID, agentId: AGENT_ID, action, detail, ...(extra ?? {}) });

function nonEmpty(value) {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** ~/.gemini/config (agy has no config-dir override; HOME is honoured for tests/upgrade). */
export function agyConfigDir(env = process.env) {
  return join(nonEmpty(env.HOME) ?? nonEmpty(env.USERPROFILE) ?? homedir(), ".gemini", "config");
}

export function agyMcpConfigPath(env = process.env) {
  return join(agyConfigDir(env), "mcp_config.json");
}

/** Replace any cho_ key (and the specific key, if known) in text bound for logs. */
export function redactKey(text, apiKey) {
  let s = String(text ?? "");
  if (nonEmpty(apiKey)) s = s.split(apiKey.trim()).join("cho_***");
  return s.replace(/cho_[A-Za-z0-9_-]+/g, "cho_***").replace(/(Bearer\s+)\S+/gi, "$1***");
}

function errText(r, apiKey) {
  const t = [r?.stderr, r?.error, r?.stdout].map((s) => String(s ?? "").trim()).find(Boolean) ?? "unknown error";
  const line = redactKey(t.split("\n").slice(0, 3).join(" "), apiKey);
  return line.length > 200 ? `${line.slice(0, 197)}…` : line;
}

/**
 * Parse public/agy-plugin/manifest.txt: one `file <relpath>` per line; blank and
 * `#` lines ignored; unknown kinds ignored. Every path must be a safe relative
 * POSIX path (no absolute, no `..`, no backslash) — otherwise it throws.
 * @param {string} text
 * @returns {string[]}
 */
export function parseAgyManifest(text) {
  const files = [];
  for (const raw of String(text ?? "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const [kind, rel, ...rest] = line.split(/\s+/);
    if (kind !== "file" || !rel) continue;
    const norm = posix.normalize(rel);
    if (rest.length || rel.includes("\\") || posix.isAbsolute(rel) || norm !== rel || norm.split("/").includes("..")) {
      throw new Error(`unsafe agy-plugin manifest entry: ${rel}`);
    }
    files.push(rel);
  }
  return files;
}

/** Read mcp_config.json's chorus server WITHOUT surfacing secrets. */
function readMcpChorus(env, readFile) {
  try {
    const data = JSON.parse(readFile(agyMcpConfigPath(env)));
    const s = data?.mcpServers?.[AGY_MCP_SERVER_NAME];
    return s && typeof s === "object" ? s : null;
  } catch {
    return null;
  }
}

/**
 * Whether the configured `chorus` MCP server already points at `<url>/api/mcp`
 * with `Authorization: Bearer <apiKey>`. Compared in memory only; nothing is returned
 * but a boolean.
 */
export function agyMcpServerMatches({ env = process.env, url, apiKey, readFile = (p) => readFileSync(p, "utf8") } = {}) {
  const s = readMcpChorus(env, readFile);
  if (!s || s.disabled === true) return false;
  const want = `${normalizeAssetBase(url)}/api/mcp`;
  const got = String(s.serverUrl ?? s.url ?? "").replace(/\/+$/, "");
  const auth = s.headers && typeof s.headers === "object" ? s.headers.Authorization : undefined;
  return got === want && auth === `Bearer ${String(apiKey ?? "").trim()}`;
}

/**
 * Whether a `chorus` MCP server is already registered with a bearer key DIFFERENT from
 * `apiKey` (another agent's identity, or an older key). Compared in memory only; only a
 * boolean leaves this function — never the key.
 */
export function agyMcpServerKeyDiffers({ env = process.env, apiKey, readFile = (p) => readFileSync(p, "utf8") } = {}) {
  const s = readMcpChorus(env, readFile);
  const auth = s?.headers && typeof s.headers === "object" ? s.headers.Authorization : undefined;
  if (typeof auth !== "string" || !/^Bearer\s+\S/i.test(auth.trim())) return false;
  return auth.trim() !== `Bearer ${String(apiKey ?? "").trim()}`;
}

export const AGY_MCP_KEY_REPLACED_WARNING =
  "warning: replacing the Chorus MCP key previously registered for another agent; agy supports one Chorus identity per OS user";

/**
 * Install state: agy binary, the installed chorus plugin (`agy plugin list --json`)
 * and whether a `chorus` MCP server is configured (server names/URL only).
 * @returns {{ marketplaceRegistered: false, binaryPresent: boolean, agyPath?: string,
 *   pluginInstalled: boolean, pluginEnabled: boolean, version?: string,
 *   mcpServerPresent: boolean, mcpUrl?: string }}
 */
export function readAgyInstallState({
  env = process.env,
  platform = process.platform,
  run = runCommand,
  resolveAgy = resolveAgyPath,
  readFile = (p) => readFileSync(p, "utf8"),
} = {}) {
  const s = readMcpChorus(env, readFile);
  const mcp = { mcpServerPresent: !!s, ...(s && nonEmpty(s.serverUrl ?? s.url) ? { mcpUrl: (s.serverUrl ?? s.url).trim() } : {}) };
  const agyPath = resolveAgy({ env, platform });
  if (!agyPath) return { marketplaceRegistered: false, binaryPresent: false, pluginInstalled: false, pluginEnabled: false, ...mcp };
  const plugin = listChorusPlugin({ agyPath, run, env });
  return {
    marketplaceRegistered: false, // agy installs from a local dir — no marketplace
    binaryPresent: true,
    agyPath,
    pluginInstalled: !!plugin,
    pluginEnabled: plugin?.enabled === true,
    ...(nonEmpty(plugin?.version) ? { version: plugin.version } : {}),
    ...mcp,
  };
}

/** The chorus entry from `agy plugin list --json`, or null. */
function listChorusPlugin({ agyPath, run, env }) {
  const r = run(agyPath, ["plugin", "list", "--json"], { env, timeoutMs: 60_000 });
  if (!r?.ok) return null;
  try {
    const list = JSON.parse(String(r.stdout ?? "").trim() || "[]");
    return Array.isArray(list) ? list.find((p) => p && p.name === AGY_PLUGIN_NAME) ?? null : null;
  } catch {
    return null;
  }
}

/**
 * `agy plugin enable chorus`, then re-check with `agy plugin list --json`.
 * @returns {{ ok: true, listed: object } | { ok: false, why: string }}
 */
function enableChorusPlugin({ agyPath, run, env }) {
  const r = run(agyPath, ["plugin", "enable", AGY_PLUGIN_NAME], { env, timeoutMs: 60_000 });
  const listed = listChorusPlugin({ agyPath, run, env });
  if (listed?.enabled === true) return { ok: true, listed };
  return { ok: false, why: !r?.ok ? `\`agy plugin enable ${AGY_PLUGIN_NAME}\` failed: ${errText(r)}` : `still disabled after \`agy plugin enable ${AGY_PLUGIN_NAME}\`` };
}

const ENABLE_HINT = `run \`agy plugin enable ${AGY_PLUGIN_NAME}\` (then \`agy plugin list --json\` to confirm)`;

/**
 * Fetch every manifest asset from `${assetBase}/agy-plugin/` into memory, then write
 * them into a fresh staging dir (scripts/*.sh 0755, everything else 0644). Throws —
 * before creating anything on disk — if the manifest or any asset fails to download.
 * @returns {Promise<{ dir: string, root: string, files: string[] }>}  `dir` = plugin tree,
 *   `root` = the temp dir to remove afterwards.
 */
export async function stageAgyPlugin({ assetBase, fetchImpl, tmpRoot = tmpdir(), platform = process.platform } = {}) {
  const base = `${normalizeAssetBase(assetBase)}/agy-plugin`;
  const doFetch = fetchImpl ?? globalThis.fetch;
  if (typeof doFetch !== "function") throw new Error("no fetch implementation available (need Node 18+ global fetch)");
  const get = async (rel) => {
    const url = `${base}/${rel}`;
    let res;
    try {
      res = await doFetch(url);
    } catch (err) {
      throw new Error(`could not download ${url}: ${err?.message ?? String(err)}`);
    }
    if (!res || !res.ok) throw new Error(`could not download ${url}: HTTP ${res?.status ?? "?"}`);
    return Buffer.from(await res.arrayBuffer());
  };
  const files = parseAgyManifest((await get("manifest.txt")).toString("utf8"));
  if (!files.length) throw new Error(`manifest at ${base}/manifest.txt lists no assets — is the instance serving the agy plugin?`);
  if (!files.includes("plugin.json")) throw new Error(`manifest at ${base}/manifest.txt does not list plugin.json`);
  const blobs = new Map();
  for (const rel of files) blobs.set(rel, await get(rel)); // ALL fetched before any write

  const root = mkdtempSync(join(tmpRoot, "chorus-agy-plugin-"));
  try {
    const dir = join(root, AGY_PLUGIN_NAME);
    for (const [rel, buf] of blobs) {
      const dest = join(dir, ...rel.split("/"));
      mkdirSync(dirname(dest), { recursive: true });
      const mode = /^scripts\/[^/]+\.sh$/.test(rel) ? 0o755 : 0o644;
      writeFileSync(dest, buf, { mode });
      if (platform !== "win32") chmodSync(dest, mode); // umask-proof
    }
    return { dir, root, files };
  } catch (err) {
    rmSync(root, { recursive: true, force: true });
    throw err;
  }
}

/**
 * Register / update the global `chorus` http MCP server and restrict
 * mcp_config.json to 0600. Returns { ok, detail } — detail is key-free.
 */
export function configureAgyMcp({ agyPath, url, apiKey, run = runCommand, env = process.env, platform = process.platform, chmod = chmodSync } = {}) {
  const key = nonEmpty(apiKey);
  if (!key) return { ok: false, detail: "no cho_ API key for the agy agent — MCP server not configured" };
  const mcpUrl = `${normalizeAssetBase(url)}/api/mcp`;
  const r = run(agyPath, ["mcp", "add", "--type", "http", "-H", `Authorization: Bearer ${key}`, AGY_MCP_SERVER_NAME, mcpUrl], { env, timeoutMs: 60_000 });
  if (!r?.ok) return { ok: false, detail: `agy mcp add ${AGY_MCP_SERVER_NAME} failed: ${errText(r, key)}` };
  const restrict = restrictAgyMcpConfig({ env, platform, chmod });
  if (!restrict.ok) return restrict;
  return { ok: true, detail: `registered MCP server ${AGY_MCP_SERVER_NAME} (http ${mcpUrl}; key stored in ${agyMcpConfigPath(env)} 0600)` };
}

function restrictAgyMcpConfig({ env, platform = process.platform, chmod = chmodSync }) {
  if (platform === "win32") return { ok: true };
  const path = agyMcpConfigPath(env);
  try {
    chmod(path, 0o600);
    return { ok: true };
  } catch (err) {
    return { ok: false, detail: `could not restrict ${path} to 0600: ${redactKey(err?.message ?? String(err))}` };
  }
}

/**
 * Resolve { url, apiKey } for the agy MCP server: explicit ctx.agyCredentials
 * (upgrade-plugins passes the daemon.json row) → the most recent agents[] entry with
 * agentType "agy" in ~/.chorus/daemon.json (credential-seed, order 10, wrote it
 * before this step), preferring one whose url matches the run's URL. Never uses
 * the generic --api-key flag: in a multi-agent run it belongs to the FIRST agent.
 */
export function resolveAgyCredentials(ctx = {}, chorusUrl) {
  const explicit = ctx.agyCredentials;
  if (explicit && nonEmpty(explicit.apiKey) && nonEmpty(explicit.url)) return { url: explicit.url.trim(), apiKey: explicit.apiKey.trim() };
  const env = ctx.env ?? process.env;
  const path = nonEmpty(ctx.loginPath) ?? nonEmpty(env.CHORUS_DAEMON_CONFIG_PATH)
    ?? join(nonEmpty(env.HOME) ?? homedir(), ".chorus", "daemon.json");
  let cfg;
  try {
    cfg = typeof ctx.readJson === "function" ? ctx.readJson(path) : JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
  const rows = (Array.isArray(cfg?.agents) ? cfg.agents : []).filter(
    (a) => a && a.agentType === "agy" && nonEmpty(a.apiKey) && nonEmpty(a.url ?? cfg.url),
  );
  if (!rows.length) return null;
  const norm = (u) => { try { return normalizeAssetBase(u); } catch { return u; } };
  const want = chorusUrl ? norm(chorusUrl) : undefined;
  // With a target URL, only a key minted for that instance may be used: never pair
  // instance A's key with instance B's MCP URL.
  const row = want
    ? [...rows].reverse().find((a) => norm(a.url ?? cfg.url) === want)
    : rows[rows.length - 1];
  if (!row) return null;
  return { url: (row.url ?? cfg.url).trim(), apiKey: row.apiKey.trim() };
}

/**
 * descriptor.install for `agy`. ctx: { env, run, fetch, flags: { url, updateInstalled,
 * pluginOnly }, agyCredentials?, assetBase?, resolveAgy?, platform?, io? }.
 * - agy missing → FAILED with the official install URL (nothing run, nothing written).
 * - plugin installed + enabled and not updating → SKIPPED plugin; MCP still ensured.
 * - plugin installed but DISABLED → `agy plugin enable chorus` + re-check: enabled →
 *   REPAIRED (then MCP ensured); still disabled / enable failed → FAILED with the command.
 * - otherwise stage all assets (abort on any fetch failure), uninstall, install, verify.
 * - MCP: `agy mcp add` only when the server is missing or its url/key differ; replacing a
 *   DIFFERENT registered key adds a (key-free) one-identity-per-OS-user warning.
 */
export async function installAgy(ctx = {}) {
  const env = ctx.env ?? process.env;
  const platform = ctx.platform ?? process.platform;
  const run = ctx.run ?? runCommand;
  const agyPath = (ctx.resolveAgy ?? resolveAgyPath)({ env, platform });
  if (!agyPath) {
    return out(FAILED,
      "agy (Google Antigravity CLI) not found on PATH (or CHORUS_AGY_PATH) — install it first " +
      `(see ${AGY_INSTALL_SCRIPT_URL}), then re-run \`chorus agents add --agents agy\``);
  }

  const chorusUrl = nonEmpty(ctx.flags?.url) ?? nonEmpty(env.CHORUS_URL) ?? nonEmpty(ctx.agyCredentials?.url);
  // Upgrade (pluginOnly) only ever uses the credentials it passes explicitly; it never
  // re-derives a key from daemon.json, so an ambiguous multi-agy setup keeps its MCP config.
  const creds = ctx.flags?.pluginOnly
    ? (nonEmpty(ctx.agyCredentials?.apiKey) && nonEmpty(ctx.agyCredentials?.url) ? { url: ctx.agyCredentials.url.trim(), apiKey: ctx.agyCredentials.apiKey.trim() } : null)
    : resolveAgyCredentials(ctx, chorusUrl);
  const mcpBase = chorusUrl ?? creds?.url;

  let state;
  try {
    // Read directly (not via ctx.adapter) so the probe goes through the injected runner.
    state = readAgyInstallState({ env, platform, run, resolveAgy: () => agyPath, readFile: ctx.readFile });
  } catch {
    state = {};
  }

  // Ensure the global MCP server; returns { ok, note }.
  const ensureMcp = () => {
    if (!creds) {
      if (ctx.flags?.pluginOnly) return { ok: true, note: "; kept the existing MCP configuration" };
      return { ok: false, note: "; MCP NOT configured: no agy agent key in ~/.chorus/daemon.json (pass --url/--api-key or run interactively)" };
    }
    const url = mcpBase ?? creds.url;
    if (agyMcpServerMatches({ env, url, apiKey: creds.apiKey, readFile: ctx.readFile })) {
      const r = restrictAgyMcpConfig({ env, platform, chmod: ctx.chmod });
      return r.ok ? { ok: true, note: `; MCP server ${AGY_MCP_SERVER_NAME} already configured (kept)` } : { ok: false, note: `; ${r.detail}` };
    }
    const replacing = agyMcpServerKeyDiffers({ env, apiKey: creds.apiKey, readFile: ctx.readFile });
    const r = configureAgyMcp({ agyPath, url, apiKey: creds.apiKey, run, env, platform, chmod: ctx.chmod });
    return { ok: r.ok, note: `; ${r.detail}${replacing && r.ok ? `; ${AGY_MCP_KEY_REPLACED_WARNING}` : ""}` };
  };

  if (state?.pluginInstalled && !ctx.flags?.updateInstalled) {
    if (state.pluginEnabled !== true) {
      // Installed but disabled: hooks/skills are inactive, so this is NOT "already installed".
      const en = enableChorusPlugin({ agyPath, run, env });
      if (!en.ok) return out(FAILED, `plugin ${AGY_PLUGIN_NAME} is installed but disabled; ${en.why} — ${ENABLE_HINT}`);
      const m = ensureMcp();
      return out(m.ok ? REPAIRED : FAILED, `re-enabled plugin ${AGY_PLUGIN_NAME}${en.listed.version ? ` ${en.listed.version}` : ""} (was installed but disabled)${m.note}`);
    }
    const m = ensureMcp();
    return out(m.ok ? SKIPPED : FAILED, `plugin ${AGY_PLUGIN_NAME} already installed (${agyConfigDir(env)}/plugins/${AGY_PLUGIN_NAME})${m.note}`);
  }

  const assetBase = nonEmpty(ctx.assetBase) ?? mcpBase;
  if (!assetBase) {
    return out(FAILED, "no Chorus URL — pass --url or set CHORUS_URL so the agy plugin can be downloaded from the connected instance");
  }

  let staged;
  try {
    staged = await stageAgyPlugin({ assetBase, fetchImpl: ctx.fetch, tmpRoot: ctx.tmpRoot, platform });
  } catch (err) {
    return out(FAILED, `${redactKey(err?.message ?? String(err))} — nothing was installed`);
  }
  // Keep a copy of the currently installed plugin so a failed reinstall can be rolled
  // back instead of leaving the user with no Chorus plugin at all.
  let backupDir = null;
  const installedDir = join(agyConfigDir(env), "plugins", AGY_PLUGIN_NAME);
  if (state?.pluginInstalled && existsSync(installedDir)) {
    try {
      backupDir = join(staged.root, "previous-plugin");
      cpSync(installedDir, backupDir, { recursive: true });
    } catch {
      backupDir = null;
    }
  }
  try {
    // Reinstall requires uninstall first; exit status ignored ("not installed" is fine).
    run(agyPath, ["plugin", "uninstall", AGY_PLUGIN_NAME], { env, timeoutMs: 60_000 });
    const ri = run(agyPath, ["plugin", "install", staged.dir], { env, timeoutMs: 120_000 });
    if (!ri?.ok) {
      let restored = "";
      if (backupDir) {
        const rb = run(agyPath, ["plugin", "install", backupDir], { env, timeoutMs: 120_000 });
        restored = rb?.ok ? " (previous plugin restored)" : " (could not restore the previous plugin)";
      }
      return out(FAILED, `agy plugin install failed: ${errText(ri)}${restored}`);
    }
    let listed = listChorusPlugin({ agyPath, run, env });
    if (!listed) return out(FAILED, "agy plugin install reported success but `agy plugin list --json` has no chorus entry");
    if (listed.enabled !== true) {
      const en = enableChorusPlugin({ agyPath, run, env });
      if (!en.ok) return out(FAILED, `plugin ${AGY_PLUGIN_NAME} installed but disabled; ${en.why} — ${ENABLE_HINT}`);
      listed = en.listed;
    }
    const m = ensureMcp();
    const action = !m.ok ? FAILED : state?.pluginInstalled ? REPAIRED : INSTALLED;
    return out(action,
      `${state?.pluginInstalled ? "reinstalled" : "installed"} plugin ${AGY_PLUGIN_NAME}${listed.version ? ` ${listed.version}` : ""} ` +
      `(${staged.files.length} files from ${normalizeAssetBase(assetBase)}/agy-plugin, enabled)${m.note}`);
  } finally {
    rmSync(staged.root, { recursive: true, force: true });
  }
}

