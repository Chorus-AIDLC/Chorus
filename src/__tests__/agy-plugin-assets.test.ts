import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { AGY_CONTINUED_MARKER, AGY_SKILLS_DIR, joinAgySkill } from "./helpers/agy-skill";

// Integrity of the Antigravity CLI (agy) plugin asset tree in public/agy-plugin/:
// the manifest the installer consumes must list exactly the shipped files, the
// plugin must not ship an MCP config (agy does not expand env vars; the installer
// registers the global `chorus` server), hooks must point at real scripts, and
// every skill body must fit agy's 24,000-byte preload limit.
const root = path.resolve(__dirname, "../..");
const plugin = path.join(root, "public/agy-plugin");
const read = (rel: string) => readFileSync(path.join(plugin, rel), "utf8");

function walk(dir: string, prefix = ""): string[] {
  return readdirSync(dir).flatMap((name) => {
    const rel = prefix ? `${prefix}/${name}` : name;
    return statSync(path.join(dir, name)).isDirectory() ? walk(path.join(dir, name), rel) : [rel];
  });
}

const manifest = read("manifest.txt")
  .split("\n")
  .map((line) => line.trim())
  .filter((line) => line && !line.startsWith("#"));

describe("agy plugin asset tree", () => {
  it("manifest uses only `file <path>` entries and lists exactly the shipped files", () => {
    for (const line of manifest) expect(line).toMatch(/^file [^\s]+$/);
    const listed = manifest.map((line) => line.slice(5)).sort();
    const shipped = walk(plugin)
      .filter((rel) => rel !== "manifest.txt" && !rel.startsWith("scripts/tests/") && rel !== "scripts/test-syntax.sh")
      .sort();
    expect(listed).toEqual(shipped);
  });

  it("ships no mcp_config.json and a strict-valid manifest", () => {
    expect(existsSync(path.join(plugin, "mcp_config.json"))).toBe(false);
    const manifestJson = JSON.parse(read("plugin.json"));
    expect(manifestJson.name).toBe("chorus");
    expect(manifestJson.$schema).toBe("https://antigravity.google/schemas/v1/plugin.json");
    expect(existsSync(path.join(plugin, manifestJson.logo))).toBe(true);
    expect(manifestJson.version).toBe(JSON.parse(readFileSync(path.join(root, "public/chorus-plugin/.claude-plugin/plugin.json"), "utf8")).version);
  });

  it("hooks.json wires every event to an existing executable script under scripts/", () => {
    const hooks = JSON.parse(read("hooks.json")).chorus;
    expect(Object.keys(hooks).sort()).toEqual(["PostToolUse", "PreInvocation", "PreToolUse", "SessionStart", "Stop"]);
    type Handler = { command: string };
    type Entry = { hooks?: Handler[]; command?: string };
    const handlers: Handler[] = (Object.values(hooks) as Entry[][]).flatMap((entries) =>
      entries.flatMap((entry): Handler[] => entry.hooks ?? [{ command: entry.command ?? "" }]),
    );
    for (const { command } of handlers) {
      expect(command).toMatch(/^\.\/scripts\/[a-z-]+\.sh$/);
      const file = path.join(plugin, command);
      expect(existsSync(file), command).toBe(true);
      expect(statSync(file).mode & 0o111, `${command} must be executable`).not.toBe(0);
    }
    expect(hooks.PostToolUse[0].matcher).toContain("call_mcp_tool|mcp_chorus_chorus_.*");
    expect(hooks.PreToolUse[0].matcher).toBe("*");
  });

  it("keeps every skill body within agy's 24,000-byte preload limit and splits losslessly", () => {
    for (const name of readdirSync(path.join(root, AGY_SKILLS_DIR))) {
      const rel = `${AGY_SKILLS_DIR}/${name}/SKILL.md`;
      const text = readFileSync(path.join(root, rel), "utf8");
      expect(text.match(/^name: (\S+)$/m)?.[1], rel).toBe(name);
      const body = text.replace(/^---\n[\s\S]*?\n---\n/, "");
      expect(Buffer.byteLength(body), rel).toBeLessThanOrEqual(24000);
      const continued = path.join(root, AGY_SKILLS_DIR, name, "CONTINUED.md");
      expect(existsSync(continued), `${rel}: pointer and CONTINUED.md must come together`).toBe(text.includes(AGY_CONTINUED_MARKER));
      if (existsSync(continued)) {
        expect(joinAgySkill(root, rel, text).length).toBeGreaterThan(text.length);
        expect(readFileSync(continued, "utf8").split("\n")[0]).toMatch(/^<!-- agy-continued-from: /);
      }
    }
  });

  it("ships the three read-only reviewer agents without file-edit tools", () => {
    for (const kind of ["code", "task", "proposal"]) {
      const text = read(`agents/chorus-${kind}-reviewer.md`);
      const front = text.split("\n---\n")[0];
      expect(front).toContain(`name: chorus-${kind}-reviewer`);
      expect(front).toContain("subagent: true");
      expect(front).not.toMatch(/- (write_file|edit_file)\b/);
      expect(front).toContain("- call_mcp_tool");
    }
  });
});
