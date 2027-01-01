export const customItems = [
  { type: "skill", name: "deploy", source: "project.skills" },
  { type: "skill", name: "audit", source: "user.skills" },
  { type: "skill", name: "demo:ship", source: "demo" },
  { type: "mcp_server", name: "docs", source: "claude.init" },
] as const;

export const initSnapshot = {
  claudeCodeVersion: "2.1.332",
  reportedAt: new Date(),
  items: [
    ...["Read", "CronCreate", "CronDelete", "CronList", "Bash"].map(name => ({ type: "tool", name, source: "builtin" })),
    ...customItems,
  ],
};
