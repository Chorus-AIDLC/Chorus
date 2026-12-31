import { describe, it, expect } from "vitest";
import {
  WORKSPACE_AGENT_TYPES,
  buildWorkspaceSettings,
  isSupportedClaudeVersion,
  workspaceCwdProblem,
  workspaceUnsupportedReason,
} from "../workspace-settings.mjs";

describe("buildWorkspaceSettings", () => {
  const settings = buildWorkspaceSettings();

  it("requires a working sandbox and removes the unsandboxed escape hatch", () => {
    expect(settings.sandbox).toMatchObject({
      enabled: true,
      failIfUnavailable: true,
      autoAllowBashIfSandboxed: true,
      allowUnsandboxedCommands: false,
    });
  });

  it("blocks reads outside the working directory", () => {
    expect(settings.permissions).toEqual({ blockReadsOutsideWorkingDirectories: true });
  });

  it("carries no allow rules and no credentials", () => {
    expect(Object.keys(settings)).toEqual(["sandbox", "permissions"]);
    expect(settings.permissions.allow).toBeUndefined();
  });

  it("returns a fresh domain list each time", () => {
    settings.sandbox.network.allowedDomains.push("example.com");
    expect(buildWorkspaceSettings().sandbox.network.allowedDomains).not.toContain("example.com");
  });
});

describe("workspaceUnsupportedReason", () => {
  it("accepts Claude Code on macOS and Linux", () => {
    expect(workspaceUnsupportedReason("claude-code", "darwin")).toBeNull();
    expect(workspaceUnsupportedReason("claude-code", "linux")).toBeNull();
  });

  it.each(["codex", "trae", "kiro", "dsh", "pi", "agy"])("refuses the %s backend", (agentType) => {
    expect(WORKSPACE_AGENT_TYPES.has(agentType)).toBe(false);
    expect(workspaceUnsupportedReason(agentType, "linux")).toMatch(/not implemented/);
  });

  it("refuses native Windows", () => {
    expect(workspaceUnsupportedReason("claude-code", "win32")).toMatch(/WSL2/);
  });
});

describe("workspaceCwdProblem", () => {
  const identity = (p) => p;

  it.each(["/home/me", "/home", "/"])("refuses %s, which contains the home directory", (cwd) => {
    expect(workspaceCwdProblem(cwd, "/home/me", identity)).toMatch(/home directory/);
  });

  it.each(["/home/me/project", "/srv/project", "/home/other"])("accepts %s", (cwd) => {
    expect(workspaceCwdProblem(cwd, "/home/me", identity)).toBeNull();
  });

  it("resolves symlinks before comparing", () => {
    const realpath = (p) => (p === "/link" ? "/home/me" : p);
    expect(workspaceCwdProblem("/link", "/home/me", realpath)).toMatch(/home directory/);
  });

  it("falls back to the given path when it cannot be resolved", () => {
    const realpath = () => {
      throw new Error("ENOENT");
    };
    expect(workspaceCwdProblem("/home/me", "/home/me", realpath)).toMatch(/home directory/);
  });
});

describe("isSupportedClaudeVersion", () => {
  it.each(["2.1.257", "2.1.358", "2.2.0", "3.0.0"])("accepts %s", (v) => {
    expect(isSupportedClaudeVersion(v)).toBe(true);
  });

  it.each(["2.1.256", "2.0.999", "1.9.0", "", "next", undefined])("refuses %s", (v) => {
    expect(isSupportedClaudeVersion(v)).toBe(false);
  });
});
