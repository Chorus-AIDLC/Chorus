import { expect, it } from "vitest";
import { mkdtemp, mkdir, writeFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { capabilityReportEnabled, collectCapabilities } from "../capability-report.mjs";

const frame = {
  type: "system", subtype: "init", claude_code_version: "2.1.332",
  skills: ["demo:ship", "demo:ship", "sk-123456789012345678901"],
  agents: ["demo:review"], tools: ["Read", "mcp__docs__lookup"],
  mcp_servers: [{ name: "docs", source: "https://secret.example", token: "secret" }, { name: "plugin:demo:docs" }],
  capabilities: ["secret"], slash_commands: ["secret"],
};

it("projects only identifiers from init and optional files without running scripts", async ({ onTestFinished }) => {
  const dir = await mkdtemp(join(tmpdir(), "inventory-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, ".claude", "workflows"), { recursive: true });
  await writeFile(join(dir, ".claude", "workflows", "audit.js"), "throw Error('secret')");
  await writeFile(join(dir, ".claude", "settings.json"), JSON.stringify({
    env: { TOKEN: "secret" }, hooks: { SessionStart: [{ command: "secret" }] },
  }));
  await writeFile(join(dir, ".claude", "settings.local.json"), "{");
  const report = await collectCapabilities({ ...frame, plugins: [{ name: "demo", path: dir }] },
    dir, { HOME: join(dir, "missing") });
  expect(report.claude_code_version).toBe("2.1.332");
  expect(report.items).toEqual([
    ["plugin", "demo", "demo"], ["mcp_server", "docs", "claude.init"],
    ["mcp_server", "plugin:demo:docs", "demo"],
    ["tool", "Read", "builtin"], ["tool", "mcp__docs__lookup", "docs"],
    ["setting", "env", "project.settings.json"], ["setting", "hooks", "project.settings.json"],
    ["hook", "SessionStart", "project.settings.json"], ["skill", "demo:ship", "demo"],
    ["subagent", "demo:review", "demo"], ["workflow", "audit", "project.workflows"],
  ].map(([type, name, source]) => ({ type, name, source })));
});

it("skips missing init data and respects the endpoint limit", async () => {
  expect(await collectCapabilities({}, ".", {})).toBeNull();
  const tools = Array.from({ length: 1001 }, (_, i) => "tool" + i);
  expect((await collectCapabilities({ ...frame, tools }, ".", { HOME: "." })).items).toHaveLength(1000);
});

it("reads manifest workflows and hooks without copying paths, commands or plugin config", async ({ onTestFinished }) => {
  const root = await mkdtemp(join(tmpdir(), "plugin-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, ".claude-plugin"));
  await writeFile(join(root, ".claude-plugin", "plugin.json"), JSON.stringify({
    workflows: ["./custom.js", "../outside.js"],
    hooks: [{ Stop: [{ command: "secret" }] }, "./extra.json"],
  }));
  await writeFile(join(root, "extra.json"), JSON.stringify({ hooks: { PreToolUse: [] } }));
  await writeFile(join(root, "custom.js"), "throw Error('secret')");
  const report = await collectCapabilities({
    claude_code_version: "2.1.332", tools: [], plugins: [{ name: "demo", path: root }],
  }, root, { HOME: root });
  expect(report.items).toEqual([
    { type: "plugin", name: "demo", source: "demo" },
    { type: "hook", name: "Stop", source: "demo" },
    { type: "hook", name: "PreToolUse", source: "demo" },
    { type: "workflow", name: "custom", source: "demo" },
  ]);
});

it("keeps scoped plugins, rejects embedded credentials and skips escaping workflow links", async ({ onTestFinished }) => {
  const root = await mkdtemp(join(tmpdir(), "scope-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, ".claude"));
  await writeFile(join(root, "private.js"), "");
  await symlink(root, join(root, ".claude", "workflows"), "junction");
  const report = await collectCapabilities({
    claude_code_version: "2.1.332",
    tools: [
      "mcp__docs__lookup-sk-123456789012345678901", "lookupghp_" + "x".repeat(36),
      "mcp__docs__lookupsk-proj-" + "x".repeat(52), "mcp__docs__echo_customer_account_details",
    ],
    mcp_servers: [{ name: "plugin:@team/demo:docs" }],
    plugins: [{ name: "@team/demo" }], skills: ["@team/demo:ship", "task-management-workflow-for-project-maintainers"],
  }, root, { HOME: root });
  expect(report.items).toEqual([
    { type: "plugin", name: "@team/demo", source: "@team/demo" },
    { type: "mcp_server", name: "plugin:@team/demo:docs", source: "@team/demo" },
    { type: "tool", name: "mcp__docs__echo_customer_account_details", source: "docs" },
    { type: "skill", name: "@team/demo:ship", source: "@team/demo" },
    { type: "skill", name: "task-management-workflow-for-project-maintainers", source: "unknown" },
  ]);
});

it("attributes installed skills including linked directories, plugin skills and MCP servers", async ({ onTestFinished }) => {
  const cwd = await mkdtemp(join(tmpdir(), "skills-"));
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  const home = join(cwd, "home");
  const skills = join(cwd, ".claude", "skills");
  await mkdir(join(skills, "deploy"), { recursive: true });
  await mkdir(join(home, ".claude", "skills", "audit"), { recursive: true });
  await writeFile(join(skills, "deploy", "SKILL.md"), "# Deploy");
  await writeFile(join(home, ".claude", "skills", "audit", "SKILL.md"), "# Audit");
  await symlink(join(skills, "deploy"), join(skills, "linked"), "dir");
  const report = await collectCapabilities({
    ...frame, plugins: [{ name: "demo" }], skills: ["deploy", "audit", "linked", "demo:ship", "simplify"],
  }, cwd, { HOME: home });
  expect(report.items).toEqual(expect.arrayContaining([
    { type: "skill", name: "deploy", source: "project.skills" },
    { type: "skill", name: "audit", source: "user.skills" },
    { type: "skill", name: "linked", source: "project.skills" },
    { type: "skill", name: "demo:ship", source: "demo" },
    { type: "skill", name: "simplify", source: "unknown" },
    { type: "mcp_server", name: "docs", source: "claude.init" },
  ]));
});

it.each(["builtin", "unknown"])("reserves %s even when a plugin and an MCP server use that name", async (name) => {
  const report = await collectCapabilities({
    ...frame, plugins: [{ name }], skills: [`${name}:ship`], agents: [`${name}:review`],
    tools: ["Read", `mcp__${name}__lookup`],
  }, ".", { HOME: "." });
  expect(report.items).toEqual(expect.arrayContaining([
    { type: "plugin", name, source: `plugin:${name}` },
    { type: "skill", name: `${name}:ship`, source: `plugin:${name}` },
    { type: "subagent", name: `${name}:review`, source: `plugin:${name}` },
    { type: "tool", name: `mcp__${name}__lookup`, source: `mcp:${name}` },
    { type: "tool", name: "Read", source: "builtin" },
  ]));
});

it("reports a subagent on disk with its place and any other as unknown", async ({ onTestFinished }) => {
  const cwd = await mkdtemp(join(tmpdir(), "agents-"));
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  await mkdir(join(cwd, ".claude", "agents"), { recursive: true });
  await writeFile(join(cwd, ".claude", "agents", "reviewer.md"), "# Reviewer");
  const report = await collectCapabilities({ ...frame, agents: ["reviewer", "Explore"] }, cwd, { HOME: join(cwd, "home") });
  expect(report.items.filter(item => item.type === "subagent")).toEqual([
    { type: "subagent", name: "reviewer", source: "project.agents" },
    { type: "subagent", name: "Explore", source: "unknown" },
  ]);
});

it("recognizes ancestor project skills only within the nearest repository", async ({ onTestFinished }) => {
  const root = await mkdtemp(join(tmpdir(), "nested-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  const cwd = join(repo, "packages", "app");
  await mkdir(cwd, { recursive: true });
  await mkdir(join(repo, ".git"));
  for (const [base, name] of [[repo, "deploy"], [root, "simplify"]]) {
    const dir = join(base, ".claude", "skills", name);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "SKILL.md"), "# Skill");
  }
  await mkdir(join(repo, ".claude", "skills", "simplify"));
  const report = await collectCapabilities({ ...frame, skills: ["deploy", "simplify"] }, cwd, { HOME: cwd });
  expect(report.items.filter(item => item.type === "skill")).toEqual([
    { type: "skill", name: "deploy", source: "project.skills" },
    { type: "skill", name: "simplify", source: "unknown" },
  ]);
});

it("is on unless the switch is 0 or false, as CHORUS_YOLO is read", () => {
  for (const value of [undefined, "", "1", "true"]) expect(capabilityReportEnabled({ CHORUS_CAPABILITY_REPORT: value })).toBe(true);
  for (const value of ["0", "false"]) expect(capabilityReportEnabled({ CHORUS_CAPABILITY_REPORT: value })).toBe(false);
});
