// @vitest-environment jsdom
// Mobile Pending entry: the sidebar is a drawer below md and, inside project
// pages, shows project nav only — so the header button + the project-nav link
// are what keep /pending reachable on phones.

import React from "react";
import { readFileSync } from "node:fs";
import path from "node:path";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const count = vi.hoisted(() => ({ value: 0 }));
vi.mock("@/contexts/pending-count-context", () => ({
  usePendingCount: () => ({ count: count.value, generation: 0, refresh: () => {} }),
}));
vi.mock("next-intl", () => ({ useTranslations: () => (k: string) => (k === "nav.pending" ? "Pending" : k) }));
vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>{children}</a>
  ),
}));

import { PendingHeaderButton } from "../pending-header-button";

afterEach(() => cleanup());

describe("PendingHeaderButton", () => {
  it("links to /pending with an accessible label and hides the badge at zero", () => {
    count.value = 0;
    render(<PendingHeaderButton />);
    const link = screen.getByTestId("pending-header-button");
    expect(link.getAttribute("href")).toBe("/pending");
    expect(link.getAttribute("aria-label")).toBe("Pending");
    expect(screen.queryByTestId("pending-header-badge")).toBeNull();
  });

  it("shows the count, capped at 99+", () => {
    count.value = 7;
    const { rerender } = render(<PendingHeaderButton />);
    expect(screen.getByTestId("pending-header-badge").textContent).toBe("7");
    count.value = 150;
    rerender(<PendingHeaderButton />);
    expect(screen.getByTestId("pending-header-badge").textContent).toBe("99+");
  });
});

describe("dashboard layout wiring", () => {
  const src = readFileSync(path.join(process.cwd(), "src/app/(dashboard)/layout.tsx"), "utf8");

  it("mounts the Pending header button in the mobile header next to the bell", () => {
    const header = src.slice(src.indexOf("Mobile Header"), src.indexOf("Mobile Drawer"));
    expect(header).toContain("<PendingHeaderButton />");
    expect(header.indexOf("<PendingHeaderButton />")).toBeLessThan(header.indexOf("<NotificationBell />"));
  });

  it("exposes a Pending link with badge in the project-context nav", () => {
    const projectBranch = src.slice(src.indexOf("Back to Projects"), src.indexOf("Current Project Selector"));
    expect(projectBranch).toContain('href="/pending"');
    expect(projectBranch).toContain("<PendingNavBadge />");
  });
});
