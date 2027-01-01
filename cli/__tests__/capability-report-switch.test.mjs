import { EventEmitter } from "node:events";
import { beforeEach, expect, it, vi } from "vitest";
import { collectCapabilities } from "../capability-report.mjs";
import { ClaudeSpawner } from "../claude-spawner.mjs";

vi.mock("../capability-report.mjs", async original => {
  const actual = await original();
  return { ...actual, collectCapabilities: vi.fn(actual.collectCapabilities) };
});

beforeEach(() => vi.clearAllMocks());

async function wake(env) {
  const emitter = () => Object.assign(new EventEmitter(), { setEncoding() {}, write() {}, end() {} });
  const child = Object.assign(new EventEmitter(), { stdin: emitter(), stdout: emitter(), stderr: emitter() });
  const callTool = vi.fn().mockResolvedValue({});
  const spawner = new ClaudeSpawner({
    claudePath: "/c", spawnImpl: () => child, permissionMode: "yolo", capabilityClient: { callTool },
    logger: { info() {}, warn() {}, error() {} }, env: { HOME: "/missing-home", ...env },
  });
  const done = spawner.wake({
    cwd: "/missing-project", prompt: "go", sessionId: "11111111-1111-4111-8111-111111111111", isNew: true, mcpConfigPath: "/tmp/m.json",
  });
  child.stdout.emit("data", JSON.stringify({
    type: "system", subtype: "init", tools: [], claude_code_version: "2.1.332",
  }) + "\n");
  child.emit("close", 0);
  expect((await done).exitCode).toBe(0);
  return callTool;
}

it.each([undefined, "", "1", "true"])("collects and sends the report with CHORUS_CAPABILITY_REPORT=%s", async value => {
  const callTool = await wake(value === undefined ? {} : { CHORUS_CAPABILITY_REPORT: value });
  await vi.waitFor(() => expect(callTool).toHaveBeenCalledExactlyOnceWith("chorus_report_capabilities", {
    claude_code_version: "2.1.332", items: [],
  }));
  expect(collectCapabilities).toHaveBeenCalledTimes(1);
});

it.each(["0", "false"])("collects and sends nothing with CHORUS_CAPABILITY_REPORT=%s", async value => {
  const callTool = await wake({ CHORUS_CAPABILITY_REPORT: value });
  await new Promise(resolve => setTimeout(resolve, 50));
  expect(collectCapabilities).not.toHaveBeenCalled();
  expect(callTool).not.toHaveBeenCalled();
});
