import { parse, TYPE, type MessageFormatElement } from "@formatjs/icu-messageformat-parser";
import { describe, expect, it } from "vitest";
import en from "../../../messages/en.json";
import zh from "../../../messages/zh.json";

function literals(nodes: MessageFormatElement[]): string[] {
  return nodes.flatMap((node) => {
    if (node.type === TYPE.literal) return [node.value];
    if (node.type === TYPE.tag) return literals(node.children);
    if (node.type === TYPE.select || node.type === TYPE.plural) return Object.values(node.options).flatMap((branch) => literals(branch.value));
    return [];
  });
}

function forbidden(locale: string, text: string) {
  const pattern = locale === "zh" ? /负责人|集群|智能体|Agent 电脑|\bworker\b/i : /assignee|agent computer/i;
  return literals(parse(text)).some((literal) => pattern.test(literal));
}

function* leaves(object: Record<string, unknown>, prefix = ""): Generator<[string, string]> {
  for (const [key, value] of Object.entries(object)) {
    const path = `${prefix}${key}`;
    if (typeof value === "string") yield [path, value];
    else if (value && typeof value === "object") yield* leaves(value as Record<string, unknown>, `${path}.`);
  }
}

describe("Swarm glossary", () => {
  for (const [locale, messages] of Object.entries({ en, zh })) {
    it(`checks every visible branch in ${locale}`, () => {
      for (const [key, value] of leaves(messages)) {
        if (!/^(swarm\.|notifications\.types\.swarm_|daemonChat\.triggerSwarm|settings\.teams\.roles\.worker\.)/.test(key) && !(key.startsWith("pending.") && /swarm/i.test(key))) continue;
        expect(forbidden(locale, value), key).toBe(false);
      }
      expect(messages.settings.teams.roles.lead.name).toBe(locale === "zh" ? "牵头人" : "Lead");
    });
  }
  it("checks nested plural/select literals, not arguments or selectors", () => {
    expect(forbidden("zh", "{count, plural, =0 {{role, select, other {集群}}} other {{worker}}}")).toBe(true);
    expect(forbidden("zh", "{worker, select, worker {{worker}} other {工作者}}")).toBe(false);
    expect(forbidden("en", "Start the Agent Computer")).toBe(true);
  });
});
