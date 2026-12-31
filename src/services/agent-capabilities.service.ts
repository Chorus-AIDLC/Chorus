import { z } from "zod";
import { viewableAgents } from "@/lib/agent-dashboard-access";
import { prisma } from "@/lib/prisma";
import type { UserAuthContext } from "@/types/auth";
import { isBuiltIn } from "./claude-code-builtins";

// Check raw lengths before normalization. Accept paths and scoped plugin names,
// but reject assignments, URLs and recognizable tokens in identifier fields.
const identifier = z.string().min(1).max(256)
  .regex(/^[^\p{Cc}=?#]+$/u)
  .refine(value => value.trim() === value && !value.includes("://") &&
    !/\b(?:cho_[\w-]{43}|sk-[\w-]{20,}|(?:github_pat_|xox[baprs]-|glpat-)[\w-]{20,}|gh[pousr]_[\w-]{20,}|Bearer\s)/i.test(value));
const capability = z.looseObject({
  type: z.enum(["skill", "workflow", "plugin", "mcp_server", "subagent", "hook", "setting", "tool"]),
  name: identifier,
  source: identifier.describe('Use "builtin" for Claude Code, otherwise the plugin or file identifier'),
}).refine(item => item.type !== "setting" || /^[\w.-]+$/.test(item.name));

// Include unknown collector fields in the byte budget, then discard them.
export const capabilityReport = z.looseObject({
  claude_code_version: identifier.max(64).regex(/^[\w.+-]+$/),
  items: z.array(capability).max(1000),
}).refine(report => Buffer.byteLength(JSON.stringify(report)) <= 1024 * 1024);

export async function reportCapabilities(agentUuid: string, report: z.infer<typeof capabilityReport>) {
  return prisma.$transaction(async tx => {
    // Serialize with deleteAgent's FOR UPDATE. Prisma relation mode has no FK.
    const [agent] = await tx.$queryRaw<{ uuid: string }[]>`
      SELECT uuid FROM "Agent" WHERE uuid = ${agentUuid} FOR UPDATE
    `;
    if (!agent) throw new Error("Agent no longer exists");
    const reportedAt = new Date();
    const items = report.items.map(({ type, name, source }) => ({ type, name, source }));
    const data = { claudeCodeVersion: report.claude_code_version, items, reportedAt };
    await tx.agentCapabilitySnapshot.upsert({
      where: { agentUuid }, create: { agentUuid, ...data }, update: data,
    });
    return { reportedAt };
  });
}

/** Null for an unknown agent and for one the user may not see, so that callers answer both alike. */
export async function readCapabilities(auth: UserAuthContext, uuid: string) {
  const agent = await prisma.agent.findFirst({
    where: { ...viewableAgents(auth), uuid },
    select: { capabilitySnapshot: true },
  });
  if (!agent) return null;
  if (!agent.capabilitySnapshot) return { status: "not reported", reportedAt: null, items: null };
  return visibleCapabilities(agent.capabilitySnapshot);
}

export function visibleCapabilities(snapshot: { items: unknown; reportedAt: Date; claudeCodeVersion: string }) {
  const { items, reportedAt, claudeCodeVersion } = snapshot;
  const seen = new Set<string>();
  // A legacy or malformed report must not take down the company dashboard.
  const parsed = z.array(capability.strip()).safeParse(items);
  if (!parsed.success) return { status: "unavailable", reportedAt, items: null };
  const visible = parsed.data.filter(item => {
    if (isBuiltIn(claudeCodeVersion, item) || item.source === "builtin") return false;
    const key = JSON.stringify([item.type, item.name, item.source]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return { status: "reported", reportedAt, items: visible };
}
