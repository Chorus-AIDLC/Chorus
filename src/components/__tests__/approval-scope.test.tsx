// @vitest-environment jsdom
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import en from "../../../messages/en.json";
import zh from "../../../messages/zh.json";
import { ApprovalScope, AcceptanceScope } from "../approval-scope";

afterEach(cleanup);

const now = Date.parse("2026-11-28T12:00:00.000Z");

describe.each(Object.entries({ en, zh }))("%s scope components", (locale, messages) => {
  const wrap = (node: React.ReactNode) => {
    const onError = vi.fn();
    render(<NextIntlClientProvider locale={locale} messages={messages} onError={onError}>{node}</NextIntlClientProvider>);
    return onError;
  };

  it("renders draft titles, types, priorities and counts", () => {
    const onError = wrap(
      <ApprovalScope
        now={now}
        scope={{
          documents: [{ title: "Spec doc", type: "tech_design" }, { title: "Custom", type: "whitepaper" }],
          tasks: [{ title: "Impl", priority: "high", acCount: 3 }, { title: "Other", priority: null, acCount: 0 }],
          updatedAt: "2026-11-28T10:00:00.000Z",
        }}
      />,
    );
    expect(screen.getByText("Spec doc")).toBeTruthy();
    expect(screen.getByText(messages.pending.docType.tech_design)).toBeTruthy();
    expect(screen.getByText("whitepaper")).toBeTruthy();
    expect(screen.getByText(messages.pending.priority.high)).toBeTruthy();
    expect(onError).not.toHaveBeenCalled();
  });

  it("renders empty draft lists", () => {
    const onError = wrap(<ApprovalScope now={now} scope={{ documents: [], tasks: [], updatedAt: "2026-11-28T12:00:00.000Z" }} />);
    expect(screen.getByText(messages.pending.scope.noDocuments)).toBeTruthy();
    expect(screen.getByText(messages.pending.scope.noTasks)).toBeTruthy();
    expect(onError).not.toHaveBeenCalled();
  });

  it("renders acceptance status for blocked and passing tasks", () => {
    const onError = wrap(
      <>
        <AcceptanceScope scope={{ total: 3, passed: 1, requiredUnmet: 2 }} />
        <AcceptanceScope scope={{ total: 2, passed: 2, requiredUnmet: 0 }} />
      </>,
    );
    expect(screen.getByText(messages.pending.scope.requiredMet)).toBeTruthy();
    expect(screen.getAllByTestId("acceptance-scope")).toHaveLength(2);
    expect(onError).not.toHaveBeenCalled();
  });
});
