import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { expect, it, vi } from "vitest";
import { registerPublicTools } from "../tools/public";
import { prisma } from "@/lib/prisma";

vi.mock("@/lib/prisma", () => ({ prisma: {
  $transaction: (run: (tx: unknown) => unknown) => run(prisma),
  $queryRaw: async () => [{ uuid: "self" }],
  agentCapabilitySnapshot: { upsert: vi.fn() } } }));
vi.mock("@/services/checkin.service", () => ({ buildCheckinResponse: async () => ({ ok: true }) }));

it("rejects oversized reports independently of check-in and binds writes to the caller", async () => {
  const server = new McpServer({ name: "server", version: "1" });
  registerPublicTools(server, {
    type: "agent", companyUuid: "co", actorUuid: "self", agentName: "Test", roles: [], permissions: [],
  });
  const client = new Client({ name: "client", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  await client.connect(a);
  try {
    const schema = (await client.listTools()).tools.find(t => t.name === "chorus_report_capabilities")?.inputSchema;
    expect(schema?.properties).toHaveProperty("items");
    expect(schema?.properties).toHaveProperty("claude_code_version");
    const item = { type: "skill", name: "review", source: "plugin" };
    const report = (items: typeof item[]) => client.callTool({
      name: "chorus_report_capabilities",
      arguments: { agentUuid: "other", claude_code_version: "unknown", items },
    });
    expect((await report(Array(1001).fill(item))).isError).toBe(true);
    expect(prisma.agentCapabilitySnapshot.upsert).not.toHaveBeenCalled();
    expect((await client.callTool({ name: "chorus_checkin", arguments: {} })).isError).toBeFalsy();
    expect((await report([item])).isError).toBeFalsy();
    expect(prisma.agentCapabilitySnapshot.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ where: { agentUuid: "self" } }),
    );
  } finally {
    await client.close();
    await server.close();
  }
});
