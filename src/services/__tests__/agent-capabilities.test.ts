import { customItems, initSnapshot } from "@/__test-utils__/inventory-fixture";
import { describe, expect, it, vi } from "vitest";
import { prisma } from "@/lib/prisma";
import { capabilityReport, reportCapabilities, readCapabilities } from "../agent-capabilities.service";

vi.mock("@/lib/prisma", () => ({ prisma: {
  $transaction: (run: (tx: unknown) => unknown) => run(prisma),
  $queryRaw: async () => [{ uuid: "self" }],
  agentCapabilitySnapshot: { upsert: vi.fn() }, agent: { findFirst: vi.fn() },
} }));

const tool = { type: "tool", name: "Read", source: "builtin" } as const;
const viewer = { type: "user", companyUuid: "c", actorUuid: "viewer" } as const;
const custom = { ...tool, source: "my-plugin" };
const report = { claude_code_version: "2.1.332", items: [tool, custom, custom] };

describe("agent inventory", () => {
  it("replaces the complete snapshot, including an empty report, without storing extra fields", async () => {
    const upsert = vi.mocked(prisma.agentCapabilitySnapshot.upsert);
    for (const items of [[{ ...custom, value: "private" }], []]) {
      await reportCapabilities("a", capabilityReport.parse({ ...report, items }));
      const data = { claudeCodeVersion: "2.1.332", items: items.length ? [custom] : [], reportedAt: expect.any(Date) };
      expect(upsert).toHaveBeenLastCalledWith({ where: { agentUuid: "a" }, create: { agentUuid: "a", ...data }, update: data });
    }
  });

  it("rejects excessive counts and long fields before persistence", () => {
    expect(capabilityReport.safeParse({ ...report, items: Array(1001).fill(tool) }).success).toBe(false);
    expect(capabilityReport.safeParse({ ...report, items: [{ ...tool, name: "a".repeat(300) }] }).success).toBe(false);
  });

  it("allows ordinary task-prefixed identifiers", () => {
    const items = ["task-acceptance-criteria-review", "github_pat_enabled", "glpat-helper"].map(name => ({ ...tool, name }));
    expect(capabilityReport.safeParse({ ...report, items }).success).toBe(true);
  });

  it("rejects oversized raw fields, credential-like identifiers and setting values", () => {
    for (const item of [
      { ...tool, name: " ".repeat(100000) + "x" },
      { ...tool, source: "https://user:password@example.org" },
      { ...tool, type: "setting", name: "KEY=value" },
      { ...tool, type: "setting", name: "key: value" },
      { ...tool, name: "cho_" + "a".repeat(43) },
      { ...tool, source: "github_pat_" + "a".repeat(82) },
      { ...tool, name: "xoxb-" + "1".repeat(25) },
      { ...tool, source: "glpat-" + "a".repeat(20) },
      { ...tool, extra: "x".repeat(1024 * 1024) },
    ]) expect(capabilityReport.safeParse({ ...report, items: [item] }).success).toBe(false);
    expect(capabilityReport.safeParse({ ...report, claude_code_version: " ".repeat(100000) + "x" }).success).toBe(false);
  });

  it("distinguishes missing agents from missing reports and scopes reads", async () => {
    const find = vi.mocked(prisma.agent.findFirst);
    find.mockResolvedValueOnce(null).mockResolvedValueOnce({ capabilitySnapshot: null } as never);
    expect(await readCapabilities(viewer, "a")).toBeNull();
    expect(await readCapabilities(viewer, "a")).toEqual({ status: "not reported", reportedAt: null, items: null });
    expect(find).toHaveBeenCalledWith(expect.objectContaining({ where: { companyUuid: "c", ownerUuid: "viewer", uuid: "a" } }));
  });

  it("returns only custom items from the init snapshot", async () => {
    vi.mocked(prisma.agent.findFirst).mockResolvedValueOnce({ capabilitySnapshot: initSnapshot } as never);
    expect((await readCapabilities(viewer, "a"))?.items).toEqual(customItems);
  });

  it("hides only the source builtin, whatever the version, and deduplicates triples", async () => {
    const reportedAt = new Date();
    // A name that ships with Claude Code stays visible when its source is not builtin.
    const unlocated = { type: "skill", name: "review", source: "unknown" } as const;
    for (const claudeCodeVersion of ["2.1.332", "unknown"]) {
      vi.mocked(prisma.agent.findFirst).mockResolvedValueOnce({
        capabilitySnapshot: { claudeCodeVersion, items: [...report.items, unlocated, unlocated], reportedAt },
      } as never);
      expect(await readCapabilities(viewer, "a")).toEqual({ status: "reported", reportedAt, items: [custom, unlocated] });
    }
  });
});
