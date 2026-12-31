// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, expect, it, vi } from "vitest";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../../../../generated/prisma/client";
import en from "../../../../../messages/en.json";
import ja from "../../../../../messages/ja.json";
import ko from "../../../../../messages/ko.json";
import zh from "../../../../../messages/zh.json";
import AgentPage from "../[uuid]/page";
import { SessionLimits } from "../[uuid]/session-limits";
import { sessionLimits } from "../[uuid]/actions";

vi.mock("@/hooks/use-progress-router", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
const state = vi.hoisted(() => ({ db: null as unknown, auth: {} }));
vi.mock("@/lib/prisma", () => ({ get prisma() { return state.db; } }));
vi.mock("@/lib/auth-server", () => ({ getServerAuthContext: () => state.auth }));
vi.mock("@/lib/auth", () => ({ isUser: () => true }));

afterEach(cleanup);
const messages = { en, ja, ko, zh };
const effective = {
  unit: "percent", source: "builtin", fiveHourSlowPercent: 70, fiveHourStopPercent: 90,
  weeklySlowPercent: 70, weeklyStopPercent: 90,
} as const;

function mount(editable: boolean, locale: keyof typeof messages = "en") {
  render(<NextIntlClientProvider locale={locale} messages={messages[locale]}>
    <SessionLimits uuid="test" initial={{ name: "Test", editable, effective, company: null }} />
  </NextIntlClientProvider>);
}

it("renders effective limits without mutation controls for viewers", () => {
  mount(false);
  expect(screen.getAllByRole("spinbutton")).toHaveLength(4);
  for (const input of screen.getAllByRole("spinbutton")) expect(input).toHaveAttribute("readonly");
  expect(screen.queryByRole("button")).toBeNull();
});

it.each([
  ["en", "Chorus does not pause or stop an agent"],
  ["ja", "一時停止または停止することはありません"],
  ["ko", "일시 중지하거나 중지하지 않습니다"],
  ["zh", "不会暂停或停止智能体"],
] as const)("says in %s that the limits are for display only", (locale, text) => {
  mount(true, locale);
  expect(screen.getByText(new RegExp(text))).toBeInTheDocument();
});

it.each(["", "0", "1.5", "90", "101"])("rejects slow value %s before submitting", value => {
  mount(true);
  fireEvent.change(screen.getByLabelText("Weekly slow (%)"), { target: { value } });
  fireEvent.click(screen.getByText("Save"));
  expect(screen.getByRole("status")).toHaveTextContent("Enter whole percentages");
});

const connectionString = process.env.RESEARCH_DATABASE_URL;
it.skipIf(!connectionString)("saves defaults and owner overrides through the page and restores inheritance", async () => {
  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString }) });
  state.db = db;
  const { uuid: companyUuid } = await db.company.create({ data: { name: "limits UI" } });
  const ownerUuid = crypto.randomUUID();
  const user = { type: "user", companyUuid, actorUuid: crypto.randomUUID() };
  try {
    const { uuid } = await db.agent.create({ data: { companyUuid, name: "Agent", ownerUuid } });
    async function openPage() {
      cleanup();
      render(<NextIntlClientProvider locale="en" messages={en}>
        {await AgentPage({ params: Promise.resolve({ uuid }) })}
      </NextIntlClientProvider>);
    }
    state.auth = { ...user, workspaceAdmin: true };
    await openPage();
    fireEvent.change(screen.getAllByLabelText("Weekly slow (%)")[1], { target: { value: "50" } });
    fireEvent.click(screen.getAllByText("Save")[1]);
    await screen.findByText("Using company default");
    state.auth = { ...user, actorUuid: ownerUuid };
    await openPage();
    expect(screen.getByLabelText("Weekly slow (%)")).toHaveValue(50);
    fireEvent.change(screen.getByLabelText("Weekly slow (%)"), { target: { value: "40" } });
    fireEvent.click(screen.getByText("Save"));
    await screen.findByText("Using agent override");
    fireEvent.click(screen.getByText("Clear"));
    await screen.findByText("Using company default");
    expect(screen.getByLabelText("Weekly slow (%)")).toHaveValue(50);
    state.auth = user;
    await expect(openPage()).rejects.toThrow("NEXT_HTTP_ERROR_FALLBACK;404");
    expect(await sessionLimits(uuid)).toBeNull();
    expect(await sessionLimits(uuid, { kind: "clear" })).toBeNull();
    // One entry per threshold: default set (4), override set (4), override cleared (4).
    const entries = await db.activity.findMany({ where: { companyUuid }, orderBy: { id: "asc" } });
    expect(entries.map(e => [e.targetType, e.action])).toEqual([
      ...Array(4).fill(["company", "session_limit_set"]),
      ...Array(4).fill(["agent", "session_limit_set"]),
      ...Array(4).fill(["agent", "session_limit_cleared"]),
    ]);
  } finally {
    await db.activity.deleteMany({ where: { companyUuid } });
    await db.agent.deleteMany({ where: { companyUuid } });
    await db.company.deleteMany({ where: { uuid: companyUuid } });
    await db.$disconnect();
  }
});
