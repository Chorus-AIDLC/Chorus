// The C1 plan-limit snapshot contract the CLI sends as `rateLimits`.
import { z } from "zod";

const isoDateTime = z.string().datetime({ offset: true });
const SOURCE_BY_KIND = { daemon: "claude_code", seat: "claude_code", codex: "codex" };

export const planLimitSnapshotSchema = z
  .object({
    credentialKind: z.enum(["daemon", "seat", "codex"]),
    source: z.enum(["claude_code", "codex"]),
    observedAt: isoDateTime,
    windows: z
      .array(
        z
          .object({
            window: z.enum(["five_hour", "seven_day"]),
            usedPercent: z.number().finite().min(0).max(100),
            resetsAt: isoDateTime.nullish(),
            status: z.string().min(1).max(60).nullish(),
          })
          .strict()
      )
      .min(1)
      .max(2),
  })
  .strict()
  .refine((s) => SOURCE_BY_KIND[s.credentialKind] === s.source, { path: ["source"] })
  .refine((s) => new Set(s.windows.map((w) => w.window)).size === s.windows.length, { path: ["windows"] });
