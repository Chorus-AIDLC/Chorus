// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import type { ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import en from "../../../../messages/en.json";

const mocks = vi.hoisted(() => ({
  authFetch: vi.fn(),
  wrapper: ({ children }: { children?: ReactNode }) => <>{children}</>,
  nothing: () => null,
}));
vi.mock("next/navigation", () => ({ usePathname: () => "/projects" }));
vi.mock("@/hooks/use-progress-router", () => ({ useRouter: () => ({ push: () => {} }) }));
vi.mock("@/lib/auth-client", () => ({ authFetch: mocks.authFetch, logout: vi.fn(), clearUserManager: vi.fn() }));
vi.mock("@/contexts/auth-context", () => ({ AuthProvider: mocks.wrapper }));
vi.mock("@/contexts/realtime-context", () => ({ RealtimeProvider: mocks.wrapper }));
vi.mock("@/contexts/agent-presence-context", () => ({ AgentPresenceProvider: mocks.wrapper }));
vi.mock("@/contexts/pixel-activity-context", () => ({ PixelActivityProvider: mocks.wrapper }));
vi.mock("@/contexts/notification-context", () => ({ NotificationProvider: mocks.wrapper }));
vi.mock("@/contexts/pending-count-context", () => ({ PendingCountProvider: mocks.wrapper }));
vi.mock("@/contexts/dashboard-event-context", () => ({ DashboardEventProvider: mocks.wrapper }));
vi.mock("@/contexts/project-quick-access-context", () => ({
  ProjectQuickAccessProvider: mocks.wrapper, useProjectQuickAccess: () => ({ recordVisit: async () => {} }),
}));
vi.mock("@/components/page-transition", () => ({ PageTransition: mocks.wrapper }));
vi.mock("@/components/swarm", () => ({
  SwarmModalProvider: mocks.wrapper, SwarmRunModal: mocks.nothing, SwarmPlanDialog: mocks.nothing,
}));
vi.mock("@/components/pixel-canvas-widget", () => ({ PixelCanvasWidget: mocks.nothing }));
vi.mock("@/components/user-identity-avatar", () => ({ UserIdentityAvatar: mocks.nothing }));
vi.mock("@/components/user-identity-name", () => ({ UserIdentityName: mocks.nothing }));
vi.mock("@/components/daemon-presence-entry", () => ({ DaemonPresenceEntry: mocks.nothing }));
vi.mock("@/components/sidebar-preferences", () => ({ SidebarPreferences: mocks.nothing }));
vi.mock("@/components/workspace-users-navigation", () => ({ WorkspaceUsersNavigation: mocks.nothing }));
vi.mock("@/components/agent-presence", () => ({ AgentConnectionsModal: mocks.nothing }));
vi.mock("@/components/pending-nav-badge", () => ({ PendingNavBadge: mocks.nothing }));
vi.mock("@/components/pending-header-button", () => ({ PendingHeaderButton: mocks.nothing }));
vi.mock("@/components/sidebar-project-quick-access", () => ({ SidebarProjectQuickAccess: mocks.nothing }));
vi.mock("@/components/notification-bell", () => ({ NotificationBell: mocks.nothing }));
vi.mock("@/components/global-search", () => ({ GlobalSearch: mocks.nothing }));

import DashboardLayout from "../layout";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("shows Agents in the navigation to every signed-in user", async () => {
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }));
  mocks.authFetch.mockImplementation(async () => Response.json({
    success: true, data: { user: { uuid: "member", email: "member@example.test", name: "Member" }, company: { uuid: "company" } },
  }));
  render(<NextIntlClientProvider locale="en" messages={en} timeZone="UTC"><DashboardLayout>page</DashboardLayout></NextIntlClientProvider>);

  expect(await screen.findByRole("link", { name: en.nav.agents })).toHaveAttribute("href", "/agents");
});
