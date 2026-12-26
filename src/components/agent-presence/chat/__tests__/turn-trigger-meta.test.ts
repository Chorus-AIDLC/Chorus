// Every wake trigger the server can write (TURN_TRIGGERS) has a turn-band eyebrow with a
// translated label, and the swarm notification actions users receive are labelled.
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { TRIGGER_META } from "../turn-band";
import en from "../../../../../messages/en.json";
import zh from "../../../../../messages/zh.json";
import ja from "../../../../../messages/ja.json";
import ko from "../../../../../messages/ko.json";

const LOCALES = { en, zh, ja, ko } as Record<string, Record<string, Record<string, unknown>>>;

// Read TURN_TRIGGERS from source: importing the service would pull in Prisma.
function turnTriggers(): string[] {
  const src = fs.readFileSync(path.resolve(__dirname, "../../../../services/daemon-session.service.ts"), "utf8");
  const block = /export const TURN_TRIGGERS = \[([\s\S]*?)\] as const;/.exec(src)?.[1] ?? "";
  return [...block.matchAll(/^\s*"([a-z_]+)",/gm)].map((m) => m[1]);
}

function sectionWith(messages: Record<string, Record<string, unknown>>, key: string): Record<string, unknown> {
  return Object.values(messages).find((v) => v && typeof v === "object" && key in v) as Record<string, unknown>;
}

describe("turn-band trigger labels", () => {
  it("covers every TURN_TRIGGERS value, including swarm_requested", () => {
    const triggers = turnTriggers();
    expect(triggers).toContain("swarm_requested");
    expect(triggers).toContain("swarm_run_completed");
    expect(triggers.filter((t) => !(t in TRIGGER_META))).toEqual([]);
  });

  it("every label key is translated in all four locales", () => {
    for (const [locale, messages] of Object.entries(LOCALES)) {
      const section = sectionWith(messages, "triggerUnknown");
      for (const { labelKey } of Object.values(TRIGGER_META)) {
        expect(typeof section[labelKey], `${locale}.${labelKey}`).toBe("string");
      }
    }
  });
});

describe("swarm notification action labels", () => {
  it.each(["swarm_run_completed", "swarm_request_cancelled", "swarm_run_auto_finalized"])("%s is labelled in all four locales", (action) => {
    for (const [locale, messages] of Object.entries(LOCALES)) {
      const types = messages.notifications.types as Record<string, string>;
      expect(typeof types[action], `${locale}.notifications.types.${action}`).toBe("string");
    }
  });
});
