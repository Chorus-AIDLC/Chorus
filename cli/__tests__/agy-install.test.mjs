// cli/__tests__/agy-install.test.mjs
// Antigravity CLI (agy) installer: plugin staging + `agy plugin install`, the global
// `chorus` http MCP server via `agy mcp add` (+ chmod 600), fetch-all-then-write,
// missing-binary guidance, upgrade-plugins MCP preservation, and key redaction.
// agy is faked (ctx.run); assets are served from the repo's public/agy-plugin/.
import { afterEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  installAgy,
  parseAgyManifest,
  readAgyInstallState,
  agyMcpConfigPath,
  agyMcpServerMatches,
  agyMcpServerKeyDiffers,
  AGY_MCP_KEY_REPLACED_WARNING,
  redactKey,
  resolveAgyCredentials,
  AGY_INSTALL_SCRIPT_URL,
} from "../init/agy-install.mjs";
import { upgradePlugins, planPluginTargets } from "../upgrade-plugins.mjs";
import { AGENT_DESCRIPTORS } from "../init/adapters.mjs";

const PUBLIC = fileURLToPath(new URL("../../public/", import.meta.url));
const MANIFEST = fs.readFileSync(join(PUBLIC, "agy-plugin", "manifest.txt"), "utf8");
const URL_ = "https://chorus.example";
const KEY = "cho_testKEY_abc123";
const AGY = "/fake/bin/agy";

const roots = [];
afterEach(() => { for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true }); });

function tmpHome() {
  const home = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "chorus-agy-test-")));
  roots.push(home);
  return home;
}

function writeDaemon(home, agents) {
  fs.mkdirSync(join(home, ".chorus"), { recursive: true });
  fs.writeFileSync(join(home, ".chorus", "daemon.json"), JSON.stringify({ agents }));
}

/** Fetch serving the checkout's public/ dir; `fail` = relpaths that 404. */
function repoFetch({ fail = [] } = {}) {
  const calls = [];
  const f = async (url) => {
    calls.push(url);
    const rel = String(url).replace(`${URL_}/`, "");
    const path = join(PUBLIC, rel);
    if (fail.some((x) => rel.endsWith(x)) || !fs.existsSync(path)) return { ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0) };
    const buf = fs.readFileSync(path);
    return { ok: true, status: 200, arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) };
  };
  f.calls = calls;
  return f;
}

/** Stateful fake agy: plugin list reflects installs; mcp add writes mcp_config.json 0644. */
function fakeAgy(home, { installed = false, enabled = true, mcpAddResult, enableResult, enableWorks = true, installEnabled = true } = {}) {
  const calls = [];
  const seen = {};
  let plugin = installed ? { name: "chorus", enabled, version: "0.0.1" } : null;
  const run = (cmd, args) => {
    calls.push([cmd, ...args]);
    const sub = args.slice(0, 2).join(" ");
    if (sub === "plugin list") return { ok: true, stdout: JSON.stringify(plugin ? [plugin] : []) };
    if (sub === "plugin uninstall") { plugin = null; return { ok: true, stdout: 'Uninstalled plugin "chorus"' }; }
    if (sub === "plugin install") {
      const dir = args[2];
      seen.files = parseAgyManifest(MANIFEST).filter((rel) => fs.existsSync(join(dir, rel)));
      seen.scriptModes = fs.readdirSync(join(dir, "scripts")).map((n) => fs.statSync(join(dir, "scripts", n)).mode & 0o777);
      seen.hasManifest = fs.existsSync(join(dir, "manifest.txt"));
      seen.dir = dir;
      plugin = { name: "chorus", enabled: installEnabled, version: JSON.parse(fs.readFileSync(join(dir, "plugin.json"), "utf8")).version };
      return { ok: true, stdout: "installed" };
    }
    if (sub === "plugin enable") {
      if (enableResult) return enableResult;
      if (!plugin || args[2] !== "chorus") return { ok: false, stderr: `plugin ${args[2]} not installed` };
      if (enableWorks) plugin = { ...plugin, enabled: true };
      return { ok: true, stdout: `Enabled plugin "${args[2]}"` };
    }
    if (sub === "mcp add") {
      if (mcpAddResult) return mcpAddResult;
      const i = args.indexOf("-H");
      const path = agyMcpConfigPath({ HOME: home });
      fs.mkdirSync(join(path, ".."), { recursive: true });
      let data = { mcpServers: {} };
      try { data = JSON.parse(fs.readFileSync(path, "utf8")); } catch { /* fresh */ }
      data.mcpServers[args.at(-2)] = { serverUrl: args.at(-1), headers: { Authorization: args[i + 1].replace(/^Authorization:\s*/, "") } };
      fs.writeFileSync(path, JSON.stringify(data), { mode: 0o644 });
      fs.chmodSync(path, 0o644);
      return { ok: true, stdout: "added" };
    }
    return { ok: false, stderr: `unexpected ${args.join(" ")}` };
  };
  run.calls = calls;
  run.seen = seen;
  return run;
}

function writeMcp(home, servers, mode = 0o600) {
  const path = agyMcpConfigPath({ HOME: home });
  fs.mkdirSync(join(path, ".."), { recursive: true });
  fs.writeFileSync(path, JSON.stringify({ mcpServers: servers }));
  fs.chmodSync(path, mode);
  return path;
}

const mutating = (run) => run.calls.filter((c) => !(c[1] === "plugin" && c[2] === "list"));

describe("agy descriptor", () => {
  it("is registered with binary agy and config dir ~/.gemini", () => {
    const d = AGENT_DESCRIPTORS.find((x) => x.id === "agy");
    expect(d).toMatchObject({ binaries: ["agy"], configDirs: ["~/.gemini"], install: installAgy, readState: readAgyInstallState });
  });
});

describe("parseAgyManifest", () => {
  it("parses every `file` entry of the shipped manifest (plugin.json + scripts included)", () => {
    const files = parseAgyManifest(MANIFEST);
    expect(files).toContain("plugin.json");
    expect(files).toContain("scripts/hook-lib.sh");
    expect(files).not.toContain("manifest.txt");
    for (const rel of files) expect(fs.existsSync(join(PUBLIC, "agy-plugin", rel))).toBe(true);
  });
  it.each(["../evil", "/abs/path", "a/../../b", "a\\b", "./x"])("rejects unsafe path %s", (rel) => {
    expect(() => parseAgyManifest(`file ${rel}\n`)).toThrow(/unsafe/);
  });
  it("ignores comments, blanks and unknown kinds", () => {
    expect(parseAgyManifest("# c\n\nskill x\nfile a/b.md\n")).toEqual(["a/b.md"]);
  });
});

describe("installAgy — fresh install", () => {
  it("stages all assets, reinstalls the plugin, registers the http MCP server and chmods 600", async () => {
    const home = tmpHome();
    writeDaemon(home, [{ agentType: "claude-code", url: URL_, apiKey: "cho_other" }, { agentType: "agy", url: URL_, apiKey: KEY, agentName: "a" }]);
    const run = fakeAgy(home);
    const fetch = repoFetch();
    const res = await installAgy({ env: { HOME: home, CHORUS_URL: URL_ }, run, fetch, resolveAgy: () => AGY, platform: "linux", flags: {} });

    expect(res).toMatchObject({ stepId: "plugin-install", agentId: "agy", action: "installed" });
    expect(mutating(run)).toEqual([
      [AGY, "plugin", "uninstall", "chorus"],
      [AGY, "plugin", "install", run.seen.dir],
      [AGY, "mcp", "add", "--type", "http", "-H", `Authorization: Bearer ${KEY}`, "chorus", `${URL_}/api/mcp`],
    ]);
    // staged dir held every manifest file, scripts were 0755, manifest.txt was not shipped
    expect(run.seen.files).toEqual(parseAgyManifest(MANIFEST));
    expect(run.seen.scriptModes.every((m) => m === 0o755)).toBe(true);
    expect(run.seen.hasManifest).toBe(false);
    expect(fs.existsSync(run.seen.dir)).toBe(false); // staging cleaned up
    const mcp = agyMcpConfigPath({ HOME: home });
    expect(fs.statSync(mcp).mode & 0o777).toBe(0o600);
    expect(agyMcpServerMatches({ env: { HOME: home }, url: URL_, apiKey: KEY })).toBe(true);
    expect(JSON.stringify(res)).not.toContain(KEY);
    expect(fetch.calls[0]).toBe(`${URL_}/agy-plugin/manifest.txt`);
  });

  it("strips a trailing /api/mcp from the URL and preserves other MCP servers", async () => {
    const home = tmpHome();
    writeDaemon(home, [{ agentType: "agy", url: URL_, apiKey: KEY }]);
    writeMcp(home, { github: { serverUrl: "https://gh.example/mcp" } }, 0o644);
    const run = fakeAgy(home);
    const res = await installAgy({ env: { HOME: home }, run, fetch: repoFetch(), resolveAgy: () => AGY, platform: "linux", flags: { url: `${URL_}/api/mcp/` } });
    expect(res.action).toBe("installed");
    const data = JSON.parse(fs.readFileSync(agyMcpConfigPath({ HOME: home }), "utf8"));
    expect(Object.keys(data.mcpServers).sort()).toEqual(["chorus", "github"]);
    expect(data.mcpServers.chorus.serverUrl).toBe(`${URL_}/api/mcp`);
  });

  it("fails (no MCP write) when no agy agent key is in daemon.json — never borrows --api-key", async () => {
    const home = tmpHome();
    writeDaemon(home, [{ agentType: "claude-code", url: URL_, apiKey: "cho_first" }]);
    const run = fakeAgy(home);
    const res = await installAgy({ env: { HOME: home }, run, fetch: repoFetch(), resolveAgy: () => AGY, platform: "linux", flags: { url: URL_, apiKey: "cho_first" } });
    expect(res.action).toBe("failed");
    expect(res.detail).toMatch(/MCP NOT configured/);
    expect(run.calls.some((c) => c[1] === "mcp")).toBe(false);
  });
});

describe("installAgy — failures", () => {
  it("a failed asset fetch runs no mutating agy command and leaves the plugin dir untouched", async () => {
    const home = tmpHome();
    writeDaemon(home, [{ agentType: "agy", url: URL_, apiKey: KEY }]);
    const pluginDir = join(home, ".gemini", "config", "plugins", "chorus");
    fs.mkdirSync(pluginDir, { recursive: true });
    fs.writeFileSync(join(pluginDir, "plugin.json"), "{\"old\":true}");
    const run = fakeAgy(home);
    const res = await installAgy({ env: { HOME: home }, run, fetch: repoFetch({ fail: ["scripts/on-stop.sh"] }), resolveAgy: () => AGY, platform: "linux", flags: { url: URL_ } });
    expect(res.action).toBe("failed");
    expect(res.detail).toMatch(/could not download .*scripts\/on-stop\.sh: HTTP 404 — nothing was installed/);
    expect(mutating(run)).toEqual([]);
    expect(fs.readFileSync(join(pluginDir, "plugin.json"), "utf8")).toBe("{\"old\":true}");
    expect(fs.existsSync(agyMcpConfigPath({ HOME: home }))).toBe(false);
  });

  it("an unreachable instance (fetch throws) fails before any write", async () => {
    const home = tmpHome();
    const run = fakeAgy(home);
    const res = await installAgy({ env: { HOME: home }, run, fetch: async () => { throw new Error("ECONNREFUSED"); }, resolveAgy: () => AGY, platform: "linux", flags: { url: URL_ } });
    expect(res.action).toBe("failed");
    expect(res.detail).toMatch(/ECONNREFUSED/);
    expect(mutating(run)).toEqual([]);
  });

  it("agy missing → clear error pointing to the official installer, nothing run", async () => {
    const run = fakeAgy(tmpHome());
    const res = await installAgy({ env: { HOME: "/nonexistent", PATH: "" }, run, fetch: repoFetch(), resolveAgy: () => null, flags: { url: URL_ } });
    expect(res.action).toBe("failed");
    expect(res.detail).toContain(AGY_INSTALL_SCRIPT_URL);
    expect(res.detail).toMatch(/not found on PATH \(or CHORUS_AGY_PATH\)/);
    expect(run.calls).toEqual([]);
  });

  it("redacts the key if `agy mcp add` echoes it", async () => {
    const home = tmpHome();
    writeDaemon(home, [{ agentType: "agy", url: URL_, apiKey: KEY }]);
    const run = fakeAgy(home, { mcpAddResult: { ok: false, stderr: `Error: bad header Authorization: Bearer ${KEY}` } });
    const res = await installAgy({ env: { HOME: home }, run, fetch: repoFetch(), resolveAgy: () => AGY, platform: "linux", flags: { url: URL_ } });
    expect(res.action).toBe("failed");
    expect(res.detail).toContain("agy mcp add chorus failed");
    expect(res.detail).not.toContain(KEY);
    expect(redactKey(`x ${KEY} y cho_zzz`)).toBe("x cho_*** y cho_***");
  });
});

describe("installAgy — already installed", () => {
  it("skips the plugin but registers a missing MCP server", async () => {
    const home = tmpHome();
    writeDaemon(home, [{ agentType: "agy", url: URL_, apiKey: KEY }]);
    const run = fakeAgy(home, { installed: true });
    const res = await installAgy({ env: { HOME: home }, run, fetch: repoFetch(), resolveAgy: () => AGY, platform: "linux", flags: { url: URL_ } });
    expect(res.action).toBe("skipped");
    expect(mutating(run).map((c) => c.slice(1, 3))).toEqual([["mcp", "add"]]);
  });

  it("leaves a matching MCP server alone (only re-restricts it to 0600)", async () => {
    const home = tmpHome();
    writeDaemon(home, [{ agentType: "agy", url: URL_, apiKey: KEY }]);
    const path = writeMcp(home, { chorus: { serverUrl: `${URL_}/api/mcp`, headers: { Authorization: `Bearer ${KEY}` } } }, 0o644);
    const run = fakeAgy(home, { installed: true });
    const res = await installAgy({ env: { HOME: home }, run, fetch: repoFetch(), resolveAgy: () => AGY, platform: "linux", flags: { url: URL_ } });
    expect(res.action).toBe("skipped");
    expect(mutating(run)).toEqual([]);
    expect(fs.statSync(path).mode & 0o777).toBe(0o600);
  });

  it("installed but DISABLED + matching MCP → re-enables (repaired), never skipped", async () => {
    const home = tmpHome();
    writeDaemon(home, [{ agentType: "agy", url: URL_, apiKey: KEY }]);
    writeMcp(home, { chorus: { serverUrl: `${URL_}/api/mcp`, headers: { Authorization: `Bearer ${KEY}` } } });
    const run = fakeAgy(home, { installed: true, enabled: false });
    expect(readAgyInstallState({ env: { HOME: home }, run, resolveAgy: () => AGY })).toMatchObject({ pluginInstalled: true, pluginEnabled: false });
    const res = await installAgy({ env: { HOME: home }, run, fetch: repoFetch(), resolveAgy: () => AGY, platform: "linux", flags: { url: URL_ } });
    expect(res.action).toBe("repaired");
    expect(res.detail).toMatch(/^re-enabled plugin chorus/);
    expect(res.detail).toMatch(/already configured \(kept\)/); // continued to ensureMcp
    expect(mutating(run)).toEqual([[AGY, "plugin", "enable", "chorus"]]);
    const i = run.calls.findIndex((c) => c[2] === "enable");
    expect(run.calls[i + 1]).toEqual([AGY, "plugin", "list", "--json"]); // re-checked
  });

  it("installed but DISABLED and enable leaves it disabled → failed with the recovery command", async () => {
    const home = tmpHome();
    writeDaemon(home, [{ agentType: "agy", url: URL_, apiKey: KEY }]);
    writeMcp(home, { chorus: { serverUrl: `${URL_}/api/mcp`, headers: { Authorization: `Bearer ${KEY}` } } });
    const run = fakeAgy(home, { installed: true, enabled: false, enableWorks: false });
    const res = await installAgy({ env: { HOME: home }, run, fetch: repoFetch(), resolveAgy: () => AGY, platform: "linux", flags: { url: URL_ } });
    expect(res.action).toBe("failed");
    expect(res.detail).toMatch(/still disabled/);
    expect(res.detail).toContain("agy plugin enable chorus");
    expect(run.calls.some((c) => c[1] === "mcp")).toBe(false);
  });

  it("installed but DISABLED and `agy plugin enable` errors → failed (key-free) with the recovery command", async () => {
    const home = tmpHome();
    writeDaemon(home, [{ agentType: "agy", url: URL_, apiKey: KEY }]);
    const run = fakeAgy(home, { installed: true, enabled: false, enableResult: { ok: false, stderr: `nope ${KEY}` } });
    const res = await installAgy({ env: { HOME: home }, run, fetch: repoFetch(), resolveAgy: () => AGY, platform: "linux", flags: { url: URL_ } });
    expect(res.action).toBe("failed");
    expect(res.detail).toMatch(/`agy plugin enable chorus` failed/);
    expect(res.detail).toContain("run `agy plugin enable chorus`");
    expect(JSON.stringify(res)).not.toContain(KEY);
  });

  it("warns (key-free) when replacing a DIFFERENT registered Chorus MCP key; no warning for a fresh server", async () => {
    const home = tmpHome();
    writeDaemon(home, [{ agentType: "agy", url: URL_, apiKey: KEY }]);
    writeMcp(home, { chorus: { serverUrl: `${URL_}/api/mcp`, headers: { Authorization: "Bearer cho_other_agent_key" } } });
    const run = fakeAgy(home, { installed: true });
    const res = await installAgy({ env: { HOME: home }, run, fetch: repoFetch(), resolveAgy: () => AGY, platform: "linux", flags: { url: URL_ } });
    expect(res.action).toBe("skipped");
    expect(res.detail).toContain(AGY_MCP_KEY_REPLACED_WARNING);
    expect(res.detail).not.toMatch(/cho_[A-Za-z0-9]/);
    expect(agyMcpServerKeyDiffers({ env: { HOME: home }, apiKey: KEY })).toBe(false); // now ours

    const home2 = tmpHome();
    writeDaemon(home2, [{ agentType: "agy", url: URL_, apiKey: KEY }]);
    const res2 = await installAgy({ env: { HOME: home2 }, run: fakeAgy(home2, { installed: true }), fetch: repoFetch(), resolveAgy: () => AGY, platform: "linux", flags: { url: URL_ } });
    expect(res2.detail).not.toContain(AGY_MCP_KEY_REPLACED_WARNING);
  });

  it("`agy plugin enable chorus` returns ok but `agy plugin list --json` still reports enabled:false → FAILED with the recovery command", async () => {
    const home = tmpHome();
    writeDaemon(home, [{ agentType: "agy", url: URL_, apiKey: KEY }]);
    writeMcp(home, { chorus: { serverUrl: `${URL_}/api/mcp`, headers: { Authorization: `Bearer ${KEY}` } } });
    const inner = fakeAgy(home, { installed: true, enabled: false, enableResult: { ok: true, stdout: 'Enabled plugin "chorus"' } });
    const outputs = [];
    const run = (cmd, args, opts) => {
      const r = inner(cmd, args, opts);
      outputs.push([args.join(" "), r]);
      return r;
    };
    const res = await installAgy({ env: { HOME: home }, run, fetch: repoFetch(), resolveAgy: () => AGY, platform: "linux", flags: { url: URL_ } });
    const enableIdx = outputs.findIndex(([a]) => a === "plugin enable chorus");
    expect(outputs[enableIdx][1].ok).toBe(true); // enable itself reported success
    expect(outputs[enableIdx + 1][0]).toBe("plugin list --json"); // re-checked
    expect(JSON.parse(outputs[enableIdx + 1][1].stdout)).toEqual([expect.objectContaining({ name: "chorus", enabled: false })]);
    expect(res.action).toBe("failed");
    expect(res.detail).toMatch(/still disabled after `agy plugin enable chorus`/);
    expect(res.detail).toContain("run `agy plugin enable chorus`");
    expect(inner.calls.some((c) => c[1] === "mcp")).toBe(false);
  });

  it("replace-key warning detail and all console/stdio output contain no substring of the old or new key", async () => {
    const OLD = "cho_OLDq7Zk9mPw2vRtXy";
    const NEW = "cho_NEWb4Jh8sLd3nQfUc";
    const home = tmpHome();
    writeDaemon(home, [{ agentType: "agy", url: URL_, apiKey: NEW }]);
    writeMcp(home, { chorus: { serverUrl: `${URL_}/api/mcp`, headers: { Authorization: `Bearer ${OLD}` } } });
    const logged = [];
    const capture = (target, name) => {
      const orig = target[name];
      target[name] = (...a) => { logged.push(a.map(String).join(" ")); return name === "write" ? true : undefined; };
      return () => { target[name] = orig; };
    };
    const restores = [capture(console, "log"), capture(console, "info"), capture(console, "warn"), capture(console, "error"),
      capture(process.stdout, "write"), capture(process.stderr, "write")];
    let res;
    try {
      res = await installAgy({ env: { HOME: home }, run: fakeAgy(home, { installed: true }), fetch: repoFetch(), resolveAgy: () => AGY, platform: "linux", flags: { url: URL_ } });
    } finally {
      for (const r of restores) r();
    }
    expect(res.detail).toContain(AGY_MCP_KEY_REPLACED_WARNING);
    const haystacks = [res.detail, JSON.stringify(res), ...logged];
    // Every substring of length >= 5 of either key (the shared `cho_` prefix alone is not a key).
    for (const key of [OLD, NEW]) {
      for (let len = 5; len <= key.length; len++) {
        for (let i = 0; i + len <= key.length; i++) {
          const sub = key.slice(i, i + len);
          for (const h of haystacks) expect(h.includes(sub), `leaked ${len}-char fragment`).toBe(false);
        }
      }
    }
    expect(res.detail).not.toMatch(/cho_[A-Za-z0-9]/);
  });

  it("readAgyInstallState reports plugin + MCP presence without secrets", () => {
    const home = tmpHome();
    writeMcp(home, { chorus: { serverUrl: `${URL_}/api/mcp`, headers: { Authorization: `Bearer ${KEY}` } } });
    const state = readAgyInstallState({ env: { HOME: home }, run: fakeAgy(home, { installed: true }), resolveAgy: () => AGY });
    expect(state).toMatchObject({ binaryPresent: true, pluginInstalled: true, pluginEnabled: true, mcpServerPresent: true, mcpUrl: `${URL_}/api/mcp` });
    expect(JSON.stringify(state)).not.toContain(KEY);
    expect(readAgyInstallState({ env: { HOME: home }, resolveAgy: () => null })).toMatchObject({ binaryPresent: false, pluginInstalled: false });
  });

  it("resolveAgyCredentials prefers the agy row matching the run URL", () => {
    const home = tmpHome();
    writeDaemon(home, [{ agentType: "agy", url: URL_, apiKey: "cho_a" }, { agentType: "agy", url: "https://other.example", apiKey: "cho_b" }]);
    expect(resolveAgyCredentials({ env: { HOME: home } }, `${URL_}/api/mcp`)).toEqual({ url: URL_, apiKey: "cho_a" });
    expect(resolveAgyCredentials({ env: { HOME: home } })).toEqual({ url: "https://other.example", apiKey: "cho_b" });
  });

  it("resolveAgyCredentials never pairs another instance's key with the run URL", () => {
    const home = tmpHome();
    writeDaemon(home, [{ agentType: "agy", url: "https://instance-a.example", apiKey: "cho_a" }]);
    expect(resolveAgyCredentials({ env: { HOME: home } }, "https://instance-b.example")).toBeNull();
  });

  it("rolls back to the previous plugin when the reinstall fails", async () => {
    const home = tmpHome();
    writeDaemon(home, [{ agentType: "agy", url: URL_, apiKey: KEY }]);
    const prev = join(home, ".gemini", "config", "plugins", "chorus");
    fs.mkdirSync(prev, { recursive: true });
    fs.writeFileSync(join(prev, "plugin.json"), JSON.stringify({ name: "chorus", version: "0.0.1" }));
    fs.mkdirSync(join(prev, "scripts"), { recursive: true });
    const base = fakeAgy(home, { installed: true });
    let installs = 0;
    const run = (cmd, args) => {
      if (args[0] === "plugin" && args[1] === "install" && installs++ === 0) {
        base.calls.push([cmd, ...args]);
        return { ok: false, stderr: "boom" };
      }
      return base(cmd, args);
    };
    run.calls = base.calls;
    const result = await installAgy({ env: { HOME: home }, run, fetch: repoFetch(), resolveAgy: () => AGY, flags: { url: URL_, updateInstalled: true } });
    expect(result.action).toBe("failed");
    expect(result.detail).toContain("previous plugin restored");
    const installArgs = base.calls.filter((c) => c[1] === "plugin" && c[2] === "install").map((c) => c[3]);
    expect(installArgs).toHaveLength(2);
    expect(installArgs[1]).toMatch(/previous-plugin$/);
  });
});

describe("upgrade-plugins — agy", () => {
  function upgradeCtx(home, run) {
    return { env: { HOME: home, PATH: "" }, configPath: join(home, ".chorus", "daemon.json"), run, fetch: repoFetch(), resolveBinary: () => AGY, platform: "linux", installers: { agy: (ctx) => installAgy({ ...ctx, resolveAgy: () => AGY }) } };
  }

  it("refreshes the plugin assets and preserves an unchanged MCP configuration", async () => {
    const home = tmpHome();
    writeDaemon(home, [{ agentType: "agy", url: URL_, apiKey: KEY }]);
    const path = writeMcp(home, { chorus: { serverUrl: `${URL_}/api/mcp`, headers: { Authorization: `Bearer ${KEY}` } }, other: { serverUrl: "x" } });
    const before = fs.readFileSync(path, "utf8");
    const run = fakeAgy(home, { installed: true });
    const [result] = await upgradePlugins(upgradeCtx(home, run));
    expect(result).toMatchObject({ target: "agy (agents[0])", complete: true });
    expect(mutating(run).map((c) => c.slice(1, 3))).toEqual([["plugin", "uninstall"], ["plugin", "install"]]);
    expect(fs.readFileSync(path, "utf8")).toBe(before);
    expect(JSON.stringify(result)).not.toContain(KEY);
  });

  it("re-registers the MCP server when the key changed", async () => {
    const home = tmpHome();
    writeDaemon(home, [{ agentType: "agy", url: URL_, apiKey: KEY }]);
    writeMcp(home, { chorus: { serverUrl: `${URL_}/api/mcp`, headers: { Authorization: "Bearer cho_stale" } } });
    const run = fakeAgy(home, { installed: true });
    const [result] = await upgradePlugins(upgradeCtx(home, run));
    expect(result.complete).toBe(true);
    expect(mutating(run).map((c) => c.slice(1, 3))).toEqual([["plugin", "uninstall"], ["plugin", "install"], ["mcp", "add"]]);
    expect(agyMcpServerMatches({ env: { HOME: home }, url: URL_, apiKey: KEY })).toBe(true);
    expect(JSON.stringify(result)).not.toContain(KEY);
  });

  it("keeps the MCP configuration when several agy agents disagree on the key", async () => {
    const home = tmpHome();
    writeDaemon(home, [{ agentType: "agy", url: URL_, apiKey: "cho_a" }, { agentType: "agy", url: URL_, apiKey: "cho_b" }]);
    writeMcp(home, { chorus: { serverUrl: `${URL_}/api/mcp`, headers: { Authorization: "Bearer cho_a" } } });
    const run = fakeAgy(home, { installed: true });
    const [result] = await upgradePlugins(upgradeCtx(home, run));
    expect(result).toMatchObject({ target: "agy (agents[0], agents[1])", complete: true });
    expect(run.calls.some((c) => c[1] === "mcp")).toBe(false);
  });

  it("re-enables a plugin that comes back disabled after the reinstall", async () => {
    const home = tmpHome();
    writeDaemon(home, [{ agentType: "agy", url: URL_, apiKey: KEY }]);
    writeMcp(home, { chorus: { serverUrl: `${URL_}/api/mcp`, headers: { Authorization: `Bearer ${KEY}` } } });
    const run = fakeAgy(home, { installed: true, enabled: false, installEnabled: false });
    const [result] = await upgradePlugins(upgradeCtx(home, run));
    expect(result.complete).toBe(true);
    expect(mutating(run).map((c) => c.slice(1, 3))).toEqual([["plugin", "uninstall"], ["plugin", "install"], ["plugin", "enable"]]);
  });

  it("fails when the reinstalled plugin cannot be enabled", async () => {
    const home = tmpHome();
    writeDaemon(home, [{ agentType: "agy", url: URL_, apiKey: KEY }]);
    writeMcp(home, { chorus: { serverUrl: `${URL_}/api/mcp`, headers: { Authorization: `Bearer ${KEY}` } } });
    const run = fakeAgy(home, { installed: true, enabled: false, installEnabled: false, enableWorks: false });
    const [result] = await upgradePlugins(upgradeCtx(home, run));
    expect(result.complete).toBe(false);
    expect(JSON.stringify(result)).toContain("agy plugin enable chorus");
  });

  it("plans agy under $HOME/.gemini/config with the row credentials", () => {
    const { targets } = planPluginTargets({ agents: [{ agentType: "agy", url: `${URL_}/`, apiKey: KEY }] }, { env: { HOME: "/h" }, platform: "linux", fs: { realpathSync: (p) => p } });
    expect(targets[0]).toMatchObject({ type: "agy", destination: "/h/.gemini/config", source: URL_, credentials: { url: URL_, apiKey: KEY } });
  });
});
