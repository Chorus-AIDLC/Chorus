import { readFile, readdir, lstat, realpath, stat } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import { homedir } from "node:os";
import { getAgentEnv } from "./agent-cli-config.mjs";

const list = value => Array.isArray(value) ? value : [];
const keys = value => value && typeof value === "object" && !Array.isArray(value) ? Object.keys(value) : [];
const safe = name => typeof name === "string" && name.length <= 256
  && /^(?:(?:plugin:)?@[\w.-]+\/)?[\w@.:-]+$/.test(name)
  && !/cho_[\w-]{43}|sk-(?:proj-|ant-|svcacct-|admin-)[\w-]{20,}|(?:(?:^|[^a-zA-Z0-9])sk-|github_pat_|xox[baprs]-|glpat-|gh[pousr]_|eyJ)[\w-]{20,}|AKIA[A-Z0-9]{16}/i.test(name);

async function containedPath(root, path) {
  if (typeof path !== "string" || !path || path.includes("\0")) return null;
  const target = resolve(root, path);
  if (!target.startsWith(resolve(root) + sep)) return null;
  try {
    const [base, actual] = await Promise.all([realpath(root), realpath(target)]);
    return actual.startsWith(base + sep) ? target : null;
  } catch { return null; }
}

async function json(root, path) {
  const file = await containedPath(root, path);
  if (!file) return null;
  try {
    const stat = await lstat(file);
    if (stat.isFile() && stat.size <= 1024 * 1024) return JSON.parse(await readFile(file, "utf8"));
  } catch { /* Optional, inaccessible or invalid source. */ }
  return null;
}

/** On unless CHORUS_CAPABILITY_REPORT is 0 or false. */
export const capabilityReportEnabled = env =>
  env.CHORUS_CAPABILITY_REPORT !== "0" && env.CHORUS_CAPABILITY_REPORT !== "false";

// Project only identifiers. Never serialize the init frame, hook bodies, or setting values.
export async function collectCapabilities(init, cwd, env) {
  const version = init?.claude_code_version;
  if (!safe(version) || !/^\d+\.\d+\.\d+[\w.+-]{0,48}$/.test(version) || version.length > 64 ||
      !Array.isArray(init.tools)) return null;
  const items = new Map();
  function add(type, name, source) {
    if (items.size >= 1000 || !safe(name) || !safe(source)) return;
    if (type === "setting" && !/^[\w.-]+$/.test(name)) return;
    items.set(JSON.stringify([type, name, source]), { type, name, source });
  }

  // "builtin" and "unknown" are reserved, so a provider with such a name gets a prefix.
  const providerSource = (kind, name) => name === "builtin" || name === "unknown" ? `${kind}:${name}` : name;
  const plugins = list(init.plugins).filter(p => safe(p?.name))
    .map(p => ({ ...p, source: providerSource("plugin", p.name) }));
  for (const p of plugins) add("plugin", p.name, p.source);
  for (const server of list(init.mcp_servers)) {
    if (!safe(server?.name)) continue;
    const plugin = plugins.find(p => server.name.startsWith(`plugin:${p.name}:`));
    const scope = ["user", "local", "project", "managed"].includes(server.source) ? server.source : "claude.init";
    add("mcp_server", server.name, plugin?.source ?? scope);
  }
  for (const tool of init.tools) {
    if (!safe(tool)) continue;
    const server = tool.startsWith("mcp__") ? tool.split("__")[1] : null;
    add("tool", tool, server === null ? "builtin" : providerSource("mcp", server));
  }

  const config = resolve(cwd, getAgentEnv(env, "CLAUDE_CONFIG_DIR") ||
    join(getAgentEnv(env, "HOME") || getAgentEnv(env, "USERPROFILE") || homedir(), ".claude"));
  const project = join(cwd, ".claude");
  const roots = [[config, "user"]];
  if (await containedPath(cwd, ".claude")) roots.push([project, "project"]);
  for (const [root, scope] of roots) {
    for (const file of scope === "user" ? ["settings.json"] : ["settings.json", "settings.local.json"]) {
      const settings = await json(root, file);
      for (const key of keys(settings)) add("setting", key, scope + "." + file);
      for (const event of keys(settings?.hooks)) add("hook", event, scope + "." + file);
    }
  }

  async function entries(dir) {
    try { return await readdir(dir, { withFileTypes: true }); } catch { return []; }
  }
  // Claude also loads skills above cwd, through the nearest repository root.
  // Do not collect settings or workflows from those directories.
  const skillRoots = [...roots];
  const ancestors = [];
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    if (await lstat(join(dir, ".git")).catch(() => null)) {
      for (const parent of ancestors) {
        const root = await containedPath(parent, ".claude");
        if (root) skillRoots.push([root, "project"]);
      }
      break;
    }
    if (dirname(dir) === dir) break;
    ancestors.push(dirname(dir));
  }
  for (const [type, names, dir] of [["skill", init.skills, "skills"], ["subagent", init.agents, "agents"]]) {
    const local = new Map();
    const loaded = new Set(list(names));
    for (const [root, scope] of type === "skill" ? skillRoots : roots) {
      const directory = await containedPath(root, dir);
      if (!directory) continue;
      for (const entry of await entries(directory)) {
        // Check metadata only, including linked installs. Empty folders can share a built-in name.
        if (type === "skill" && loaded.has(entry.name) && (entry.isDirectory() || entry.isSymbolicLink())) {
          const manifest = await stat(join(directory, entry.name, "SKILL.md")).catch(() => null);
          if (manifest?.isFile()) local.set(entry.name, scope + ".skills");
        }
        if (type === "subagent" && entry.isFile() && entry.name.endsWith(".md"))
          local.set(entry.name.slice(0, -3), scope + ".agents");
      }
    }
    for (const name of loaded) {
      if (!safe(name)) continue;
      const plugin = plugins.find(p => name.startsWith(p.name + ":"));
      // Not found on disk: shipped with Claude Code, or in a place this collector does not read.
      add(type, name, plugin?.source ?? local.get(name) ?? "unknown");
    }
  }

  // Saved workflows are scripts, not the SDK's slash_commands or protocol capabilities.
  for (const p of plugins) {
    if (typeof p.path !== "string" || !p.path) continue;
    roots.push([p.path, p.source, true]);
  }
  for (const [root, scope, plugin] of roots) {
    const manifest = plugin ? await json(root, ".claude-plugin/plugin.json") : null;
    if (plugin) {
      const declared = manifest?.hooks;
      const hooks = Array.isArray(declared) ? declared : [declared];
      for (const entry of ["hooks/hooks.json", ...hooks]) {
        const events = typeof entry === "string" && entry.endsWith(".json")
          ? (await json(root, entry))?.hooks : entry;
        for (const event of keys(events)) add("hook", event, scope);
      }
    }
    const paths = manifest?.workflows ?? "workflows";
    for (const path of typeof paths === "string" ? [paths] : list(paths)) {
      const target = await containedPath(root, path);
      if (!target) continue;
      const source = plugin ? scope : scope + ".workflows";
      if (target.endsWith(".js")) {
        if ((await lstat(target).catch(() => null))?.isFile()) add("workflow", basename(target, ".js"), source);
      } else {
        for (const entry of await entries(target)) {
          if (entry.isFile() && entry.name.endsWith(".js")) add("workflow", entry.name.slice(0, -3), source);
        }
      }
    }
  }
  return { claude_code_version: version, items: [...items.values()] };
}
