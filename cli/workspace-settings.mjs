// The `workspace` permission posture: a woken agent may write code, run tests and
// commit, confined to the served directory. Published CLI helper, zero deps.
//
// What enforces it, per tool family:
//   • Bash              — Claude Code's OS sandbox (writes, reads, network).
//   • Read/Write/Edit/… — NOT covered by the sandbox. `--permission-mode acceptEdits`
//                         only auto-approves edits inside the working directory, and
//                         `blockReadsOutsideWorkingDirectories` refuses outside reads.
//                         Never add these tools to `--allowedTools`: an unscoped
//                         allow rule lets them write anywhere on the machine.
//
// This is a guard against agent mistakes, not a security boundary. The operator's
// own Claude Code settings and the repository's `.claude/settings*.json` still load,
// and their array settings (allow rules, excluded commands, extra readable or
// writable paths) and hooks can widen it.
//
// The settings carry no credentials: the operator's settings load as usual, so the
// wake authenticates the same way an interactive session does.
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, relative, resolve, sep } from "node:path";

/** Backends that implement the posture. Every other backend refuses `--workspace`. */
export const WORKSPACE_AGENT_TYPES = new Set(["claude-code"]);

/** First Claude Code release with `blockReadsOutsideWorkingDirectories`. */
export const MIN_WORKSPACE_CLAUDE_VERSION = "2.1.257";

/** Hosts sandboxed commands may reach: package registries and GitHub. */
export const WORKSPACE_ALLOWED_DOMAINS = [
  "registry.npmjs.org",
  "registry.yarnpkg.com",
  "github.com",
  "api.github.com",
  "codeload.github.com",
  "objects.githubusercontent.com",
  "raw.githubusercontent.com",
  "pypi.org",
  "files.pythonhosted.org",
  "proxy.golang.org",
  "crates.io",
  "static.crates.io",
];

/** The settings object passed inline through `--settings`. */
export function buildWorkspaceSettings() {
  return {
    sandbox: {
      enabled: true,
      // Without this, a host that cannot start the sandbox runs commands unsandboxed.
      failIfUnavailable: true,
      // Headless: nobody is there to answer a prompt.
      autoAllowBashIfSandboxed: true,
      // Removes the `dangerouslyDisableSandbox` escape hatch.
      allowUnsandboxedCommands: false,
      network: { allowedDomains: [...WORKSPACE_ALLOWED_DOMAINS] },
    },
    permissions: { blockReadsOutsideWorkingDirectories: true },
  };
}

/**
 * Why this backend/platform cannot run the posture, or null when it can.
 * @param {string} agentType @param {NodeJS.Platform} [platform]
 */
export function workspaceUnsupportedReason(agentType, platform = process.platform) {
  if (!WORKSPACE_AGENT_TYPES.has(agentType)) {
    return `--workspace is not implemented for the ${agentType} backend yet (supported: `
      + `${[...WORKSPACE_AGENT_TYPES].join(", ")}). Use --chorus-only or --yolo.`;
  }
  if (platform === "win32") {
    return "--workspace needs Claude Code's OS sandbox, which native Windows does not have. "
      + "Run the daemon under WSL2, or use --chorus-only or --yolo.";
  }
  return null;
}

/**
 * A served directory that is, or contains, the home directory confines nothing.
 * @returns {string|null} the reason to refuse the wake, or null.
 */
export function workspaceCwdProblem(cwd, home = homedir(), realpath = realpathSync) {
  const real = (p) => {
    try {
      return realpath(p);
    } catch {
      return resolve(p);
    }
  };
  const fromCwd = relative(real(cwd), real(home));
  const containsHome = fromCwd !== ".." && !fromCwd.startsWith(`..${sep}`) && !isAbsolute(fromCwd);
  return containsHome
    ? `--workspace refuses to serve ${cwd}: it contains your home directory, so nothing would be confined. `
      + "Point --cwd at a project directory."
    : null;
}

/** True when `version` (e.g. "2.1.358") is at least MIN_WORKSPACE_CLAUDE_VERSION. */
export function isSupportedClaudeVersion(version) {
  const parse = (v) => /^(\d+)\.(\d+)\.(\d+)/.exec(typeof v === "string" ? v : "")?.slice(1).map(Number);
  const got = parse(version);
  if (!got) return false;
  const min = parse(MIN_WORKSPACE_CLAUDE_VERSION);
  const i = got.findIndex((n, idx) => n !== min[idx]);
  return i === -1 || got[i] > min[i];
}
