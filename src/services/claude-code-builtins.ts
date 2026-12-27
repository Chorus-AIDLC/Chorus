// Collectors use "builtin" for Claude Code itself. A plugin may reuse a built-in name.
// Keep exact releases so changes never silently remove items from unknown versions.
const builtins = new Map<string, Record<string, readonly string[]>>([
  ["2.1.332", {
    tool: [
      "Agent", "AskUserQuestion", "Bash", "Edit", "EnterPlanMode", "EnterWorktree",
      "ExitPlanMode", "ExitWorktree", "Glob", "Grep", "ListMcpResourcesTool",
      "NotebookEdit", "Read", "ReadMcpResourceTool", "Skill", "TaskCreate",
      "TaskGet", "TaskList", "TaskOutput", "TaskStop", "TaskUpdate", "TodoWrite",
      "ToolSearch", "WebFetch", "WebSearch", "Write",
    ],
    subagent: ["Explore", "Plan", "general-purpose", "statusline-setup", "claude-code-guide"],
    skill: ["simplify", "batch", "debug", "loop", "claude-api", "init", "review", "security-review"],
  }],
]);

export function isBuiltIn(version: string, item: { type: string; name: string; source: string }) {
  return item.source === "builtin" && builtins.get(version)?.[item.type]?.includes(item.name);
}
