// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, describe, expect, it } from "vitest";
import type { DashboardSession } from "@/services/agent-dashboard.service";
import en from "../../../../../messages/en.json";
import { SessionList } from "../session-list";

afterEach(cleanup);

const session = (sessionUuid: string, stale: boolean, checkins: DashboardSession["checkins"]): DashboardSession => ({
  sessionUuid, stale, checkins, instance: null, lastActiveAt: "2026-12-03T12:00:00.000Z",
});

function mount(sessions: DashboardSession[]) {
  render(<NextIntlClientProvider locale="en" messages={en}><SessionList sessions={sessions} /></NextIntlClientProvider>);
}

describe("SessionList", () => {
  it("groups check-ins by session, links tasks and ideas, and hides private titles", () => {
    mount([
      session("first", true, [
        { taskUuid: "task", taskTitle: "Build report", ideaUuid: "idea", ideaTitle: "Reporting", ideaProjectUuid: "idea-project", projectUuid: "project" },
        { taskUuid: "near", taskTitle: "Fix chart", ideaUuid: "near-idea", ideaTitle: "Charts", projectUuid: "project" },
        { taskUuid: "private", taskTitle: null, ideaUuid: null, ideaTitle: null, projectUuid: "private-project" },
      ]),
      session("second", false, []),
    ]);
    const first = screen.getByText("Session 1").closest("li")!;
    const second = screen.getByText("Session 2").closest("li")!;
    expect(within(first).getByRole("link", { name: "Build report" })).toHaveAttribute("href", "/projects/project/tasks/task");
    expect(within(first).getByRole("link", { name: "Reporting" })).toHaveAttribute("href", "/projects/idea-project/dashboard?panel=idea");
    expect(within(first).getByRole("link", { name: "Charts" })).toHaveAttribute("href", "/projects/project/dashboard?panel=near-idea");
    expect(within(first).getByText("Private task")).toBeVisible();
    expect(within(first).getAllByRole("link")).toHaveLength(4);
    expect(within(first).getByText("Stale")).toBeVisible();
    expect(within(second).queryByText("Stale")).toBeNull();
    expect(second).toHaveTextContent("No check-ins");
  });

  it("says so when no session is active", () => {
    mount([]);
    expect(screen.getByText("No active sessions")).toBeVisible();
    expect(screen.queryByRole("list")).toBeNull();
  });
});
