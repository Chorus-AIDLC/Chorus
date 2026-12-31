// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, expect, it, vi } from "vitest";
import { customItems, initSnapshot } from "@/__test-utils__/inventory-fixture";
import { visibleCapabilities } from "@/services/agent-capabilities.service";
import en from "../../../../../messages/en.json";
import ja from "../../../../../messages/ja.json";
import ko from "../../../../../messages/ko.json";
import zh from "../../../../../messages/zh.json";
import { CapabilityDetail } from "../capabilities";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));

type Snapshot = React.ComponentProps<typeof CapabilityDetail>["snapshot"];
const reportedAt = new Date("2026-12-22T12:00:00Z");
const snapshot: Snapshot = {
  status: "reported",
  reportedAt,
  items: [
    { type: "skill", name: "ship", source: "release" },
    { type: "tool", name: "mcp__github__search", source: "github" },
    { type: "tool", name: "mcp__github__lookup", source: "github" },
    { type: "tool", name: "mcp__builtin__lookup", source: "mcp:builtin" },
    { type: "tool", name: "mcp__my__server__lookup", source: "my" },
    { type: "tool", name: "mcp__other__list", source: "my" },
  ],
};

function mount(data: Snapshot = snapshot, locale = "en", messages: typeof en = en) {
  return {
    user: userEvent.setup(),
    ...render(
      <NextIntlClientProvider locale={locale} messages={messages} timeZone="UTC">
        <CapabilityDetail snapshot={data} />
      </NextIntlClientProvider>,
    ),
  };
}

afterEach(cleanup);

it("starts capability types and MCP servers collapsed, with counts and alphabetical tool names", async () => {
  const { user, container } = mount();
  const tools = screen.getByRole("button", { name: "Tools 5" });
  expect(tools).toHaveAttribute("aria-expanded", "false");
  expect(screen.getByRole("button", { name: "Skills 1" })).toHaveAttribute("aria-expanded", "false");
  expect(screen.queryByRole("button", { name: /workflows/i })).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /github/i })).not.toBeInTheDocument();
  expect(container.querySelector("time")).toHaveAttribute("datetime", reportedAt.toISOString());

  tools.focus();
  await user.keyboard("{Enter}");
  const github = screen.getByRole("button", { name: "github 2" });
  expect(github).toHaveAttribute("aria-expanded", "false");
  await user.click(github);
  const githubList = document.getElementById(github.getAttribute("aria-controls")!);
  expect(githubList).not.toBeNull();
  expect(within(githubList!).getAllByRole("listitem").map(item => item.textContent)).toEqual(["lookup", "search"]);
  expect(screen.getByTitle("mcp__github__search")).toHaveTextContent("search");

  await user.click(screen.getByRole("button", { name: "builtin 1" }));
  expect(screen.getByTitle("mcp__builtin__lookup")).toHaveTextContent(/^lookup$/);
  await user.click(screen.getByRole("button", { name: "my 2" }));
  expect(screen.getByTitle("mcp__my__server__lookup")).toHaveTextContent(/^server__lookup$/);
  expect(screen.getByTitle("mcp__other__list")).toHaveTextContent(/^mcp__other__list$/);
});

it("searches names and sources, opens matches, and restores expanded types and servers when cleared", async () => {
  const { user } = mount();
  const tools = screen.getByRole("button", { name: "Tools 5" });
  await user.click(tools);
  await user.click(screen.getByRole("button", { name: "my 2" }));
  const search = screen.getByRole("searchbox", { name: "Search capabilities by name or source" });

  await user.type(search, " SEARCH ");
  expect(screen.getByRole("status")).toHaveTextContent("1 of 6");
  expect(screen.getByRole("button", { name: "Tools 1 of 5" })).toHaveAttribute("aria-expanded", "true");
  expect(screen.getByRole("button", { name: "github 1 of 2" })).toHaveAttribute("aria-expanded", "true");
  expect(screen.getByTitle("mcp__github__search")).toBeVisible();
  expect(screen.queryByRole("button", { name: /skills|^my/i })).not.toBeInTheDocument();

  await user.clear(search);
  expect(screen.getByRole("button", { name: "Tools 5" })).toHaveAttribute("aria-expanded", "true");
  expect(screen.getByRole("button", { name: "github 2" })).toHaveAttribute("aria-expanded", "false");
  expect(screen.getByRole("button", { name: "my 2" })).toHaveAttribute("aria-expanded", "true");

  await user.type(search, "GITHUB");
  expect(screen.getByRole("status")).toHaveTextContent("2 of 6");
  expect(screen.getByRole("button", { name: "github 2 of 2" })).toHaveAttribute("aria-expanded", "true");
  expect(screen.getByTitle("mcp__github__lookup")).toBeVisible();
  expect(screen.getByTitle("mcp__github__search")).toBeVisible();

  await user.clear(search);
  await user.type(search, "release");
  expect(screen.getByRole("button", { name: "Skills 1 of 1" })).toHaveAttribute("aria-expanded", "true");
  expect(screen.getByText("ship")).toBeVisible();
  expect(screen.getByText("release")).toBeVisible();
  await user.clear(search);
  expect(screen.getByRole("button", { name: "Skills 1" })).toHaveAttribute("aria-expanded", "false");

  await user.type(search, "absent");
  expect(screen.getByRole("status")).toHaveTextContent("No matching capabilities");
  expect(screen.queryByRole("button")).not.toBeInTheDocument();
});

it.each([
  ["en", en, "source unknown"], ["ja", ja, "提供元不明"], ["ko", ko, "출처 알 수 없음"], ["zh", zh, "来源未知"],
] as const)("shows and finds an unknown source by its text in %s", async (locale, messages, text) => {
  const { user } = mount({ status: "reported", reportedAt, items: [
    { type: "skill", name: "review", source: "unknown" }, { type: "skill", name: "ship", source: "release" },
  ] }, locale, messages as typeof en);
  await user.type(screen.getByRole("searchbox"), text);
  expect(screen.getAllByRole("listitem").map(item => item.textContent)).toEqual([`review ${text}`]);
});

it("keeps the name of a plugin and an MCP server that are really called unknown", async () => {
  const { user } = mount({ status: "reported", reportedAt, items: [
    { type: "plugin", name: "unknown", source: "plugin:unknown" },
    { type: "tool", name: "mcp__unknown__lookup", source: "mcp:unknown" },
  ] });
  await user.click(screen.getByRole("button", { name: "Plugins 1" }));
  expect(screen.getByRole("listitem")).toHaveTextContent(/^unknown plugin:unknown$/);
  await user.click(screen.getByRole("button", { name: "Tools 1" }));
  await user.click(screen.getByRole("button", { name: "unknown 1" }));
  expect(screen.getByTitle("mcp__unknown__lookup")).toHaveTextContent(/^lookup$/);
  expect(screen.queryByText("source unknown")).toBeNull();
});

it("renders custom capabilities without built-in tools", async () => {
  const { user } = mount(visibleCapabilities(initSnapshot));
  await user.click(screen.getByRole("button", { name: "Skills 3" }));
  await user.click(screen.getByRole("button", { name: "MCP servers 1" }));
  for (const { name } of customItems) expect(screen.getByText(name)).toBeVisible();
  expect(screen.queryByRole("button", { name: /tools/i })).not.toBeInTheDocument();
});

it.each([
  [{ status: "not reported", reportedAt: null, items: null }, "Not reported"],
  [{ status: "reported", reportedAt, items: [] }, "No custom capabilities"],
  [{ status: "unavailable", reportedAt, items: null }, "Inventory unavailable"],
] satisfies [Snapshot, string][])("preserves report feedback when items cannot be shown (%j)", (data, message) => {
  const { container } = mount(data);
  const time = container.querySelector("time");
  if (data.reportedAt) expect(time).toHaveAttribute("datetime", data.reportedAt.toISOString());
  else expect(time).not.toBeInTheDocument();
  expect(screen.getByText(message)).toBeVisible();
  expect(screen.queryByRole("searchbox")).not.toBeInTheDocument();
});
