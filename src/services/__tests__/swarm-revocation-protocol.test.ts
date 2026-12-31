import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { createControlHandler } from "../../../cli/control-handler.mjs";
import { executionKey } from "../../../cli/session-anchor.mjs";
import { claudeReadonlyArgs, createSwarmRestClient, executionCapabilityFor } from "../../../cli/swarm-worker.mjs";

describe("swarm execution posture", () => {
  it("distinguishes Claude's two shell-less postures from the Codex sandbox and credential-only access", () => {
    expect(claudeReadonlyArgs("harness_sandbox")).toContain("--restricted");
    const fallback = claudeReadonlyArgs("tool_denylist");
    expect(fallback[fallback.indexOf("--tools") + 1].split(",")).not.toContain("Bash");
    expect(fallback.slice(fallback.indexOf("--disallowedTools"), fallback.indexOf("--allowedTools"))).toContain("Bash");
    expect(executionCapabilityFor("claude-code", "harness_sandbox")).toBe("none");
    expect(executionCapabilityFor("claude-code", "tool_denylist")).toBe("none");
    expect(readFileSync("cli/codex-spawner.mjs", "utf8")).toContain('type: "readOnly", networkAccess: false');
    expect(executionCapabilityFor("codex", "harness_sandbox")).toBe("restricted");
    expect(executionCapabilityFor("claude-code", "credential_only")).toBe("unrestricted");
  });

  it("preserves both optional attempt ACK fields on the wire", async () => {
    const fetchImpl = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => Response.json({ success: true }));
    const rest = createSwarmRestClient({ url: "http://chorus.test", apiKey: "fake", getConnectionUuid: () => "daemon", fetchImpl });
    await rest.ack("attempt", { executionCapability: "none", startHead: "abc" });
    expect(JSON.parse(String(fetchImpl.mock.calls[0][1]?.body))).toEqual({ connectionUuid: "daemon", executionCapability: "none", startHead: "abc" });
  });
});

it("ACKs only attempt-specific stop requests on this connection, after cancellation", async () => {
  const ackStop = vi.fn();
  const waker = { executions: new Map(), markInterrupting: vi.fn(), markSwarmCancelPending: vi.fn(), swarm: { rest: { ackStop } } };
  const killer = vi.fn(async () => ({ killed: true }));
  const control = createControlHandler({ waker, getConnectionUuid: () => "daemon", killer });
  const stop = { type: "control", command: "interrupt", targetConnectionUuid: "daemon", entityType: "swarm_worker", entityUuid: "worker", sessionId: "swarm:worker:1", stopRequestUuid: "stop" };
  control({ ...stop, targetConnectionUuid: "other" });
  control({ ...stop, command: "swarm_cleanup", entityType: "swarm_run" });
  control({ ...stop, command: "future_command" });
  expect(waker.markSwarmCancelPending).not.toHaveBeenCalled();
  control({ ...stop, stopRequestUuid: undefined });
  expect(ackStop).not.toHaveBeenCalled();
  control(stop);
  expect(ackStop).toHaveBeenCalledExactlyOnceWith("stop", "not_running");
  const child = { exitCode: null as number | null };
  waker.executions.set(executionKey(stop.entityType, stop.entityUuid, stop.sessionId), { child });
  control(stop);
  await Promise.resolve();
  expect(ackStop).not.toHaveBeenCalledWith("stop", "interrupted");
  child.exitCode = 0;
  control(stop);
  await vi.waitFor(() => expect(ackStop).toHaveBeenCalledWith("stop", "interrupted"));
  expect(killer).toHaveBeenCalledTimes(2);
});
