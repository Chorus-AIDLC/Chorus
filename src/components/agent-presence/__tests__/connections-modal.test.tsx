// @vitest-environment jsdom
//
// Modal test for the chat-style daemon UI (子3) — the "View all" modal body is now
// `DaemonChat`, a two-pane conversation surface (agent-first list + per-conversation
// transcript), not the connections master-detail.
//
// These tests render a REAL AgentPresenceProvider (the production data spine: one
// /api/agent-connections poll + one /api/daemon/executions aggregate fetch + one
// /api/events SSE) wrapping a tiny "View all" trigger and the AgentConnectionsModal,
// and assert the chat-surface behaviors:
//   - the modal opens on the trigger (popover→View all→modal path) and shows the
//     chat title + the agent selector seeded with the connection's agent,
//   - the conversation list renders the agent's sessions (newest-first), and the
//     most-recent agent is default-selected so the modal never opens empty,
//   - selecting a conversation fetches /api/daemon-sessions/[uuid] and renders its
//     turn bands with the wake-trigger labels + messages,
//   - the calm empty state shows when there are no conversations,
//   - a list-load failure renders the distinct error card, never a silent empty.

import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor, act, fireEvent } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

// next-intl: resolve real en strings (a missing key surfaces as its dotted path and
// fails the assertion), with `{param}` interpolation + a tiny ICU-plural shim for
// the keys this surface uses (agentSessionCount / turnLabel etc.).
vi.mock("next-intl", async () => {
  const en = (await import("../../../../messages/en.json")).default as Record<
    string,
    unknown
  >;
  function resolve(namespace: string, key: string): string {
    const fullKey = namespace ? `${namespace}.${key}` : key;
    let node: unknown = en;
    for (const p of fullKey.split(".")) {
      if (node && typeof node === "object" && p in (node as Record<string, unknown>)) {
        node = (node as Record<string, unknown>)[p];
      } else {
        return fullKey;
      }
    }
    return typeof node === "string" ? node : fullKey;
  }
  return {
    useTranslations:
      (namespace = "") =>
      (key: string, params?: Record<string, string | number>) => {
        let s = resolve(namespace, key);
        if (params) {
          // Minimal ICU plural: `{x, plural, one {# a} other {# b}}` → pick branch
          // by the `count`-ish param, substitute `#`.
          s = s.replace(
            /\{(\w+),\s*plural,\s*(?:one\s*\{([^}]*)\}\s*)?other\s*\{([^}]*)\}\}/g,
            (_m, name: string, one: string | undefined, other: string) => {
              const n = Number(params[name] ?? 0);
              const branch = n === 1 && one !== undefined ? one : other;
              return branch.replace(/#/g, String(n));
            },
          );
          for (const [k, v] of Object.entries(params)) {
            s = s.replace(new RegExp(`\\{${k}\\}`, "g"), String(v));
          }
        }
        return s;
      },
  };
});

const mockAuthFetch = vi.fn();
vi.mock("@/lib/auth-client", () => ({
  authFetch: (...args: unknown[]) => mockAuthFetch(...args),
}));

vi.mock("@/lib/logger-client", () => ({
  clientLogger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

// sonner: the reply composer + Interrupt/Resume controls toast on success/error.
// Stub it so a send-while-running / interrupt test doesn't depend on a mounted
// <Toaster> (and so we never touch the real notification stack in jsdom).
vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

import { Button } from "@/components/ui/button";
import {
  AgentPresenceProvider,
  useAgentPresence,
} from "@/contexts/agent-presence-context";
import { AgentConnectionsModal } from "@/components/agent-presence";

// A stand-in for the sidebar popover's "View all" affordance — it only calls
// setModalOpen(true) on the shared provider, exactly as the real popover does.
function ViewAllTrigger() {
  const { setModalOpen } = useAgentPresence();
  return <Button onClick={() => setModalOpen(true)}>view-all-trigger</Button>;
}

// A stand-in for the Idea Tracker / graph running-session affordance. It must
// preserve the activity's sessionUuid even outside the first conversation page.
function OpenActiveIdeaSessionTrigger() {
  const { openChatForActiveSession } = useAgentPresence();
  return (
    <Button
      onClick={() =>
        openChatForActiveSession({
          sessionUuid: "s-idea",
          ideaUuid: "idea-1",
          agentUuid: "agent-1",
          originConnectionUuid: "1",
          activities: new Set(["turn-1"]),
          agentName: "Alpha",
          host: "host",
          cwd: "/workspace/chorus",
          connectionAvailable: true,
          canOpen: true,
        })
      }
    >
      open-active-idea-session
    </Button>
  );
}

// ===== EventSource stub =====
class NoopEventSource {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSED = 2;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: (() => void) | null = null;
  readyState = NoopEventSource.OPEN;
  constructor(public url: string) {}
  close() {
    this.readyState = NoopEventSource.CLOSED;
  }
}

// ===== Fixtures =====
type Conn = {
  uuid: string;
  agentUuid: string;
  agentName: string | null;
  clientType: string;
  clientVersion: string | null;
  host: string;
  cwd: string | null;
  startedAt: string | null;
  status: string;
  effectiveStatus: "online" | "offline";
  connectedAt: string;
  lastSeenAt: string;
  disconnectedAt: string | null;
};

function conn(overrides: Partial<Conn> & { uuid: string }): Conn {
  const now = "2026-06-16T12:00:00.000Z";
  return {
    agentUuid: `agent-${overrides.uuid}`,
    agentName: "Agent " + overrides.uuid,
    clientType: "claude_code",
    clientVersion: "0.11.0",
    host: "host-" + overrides.uuid,
    cwd: "/work/" + overrides.uuid,
    startedAt: now,
    status: "online",
    effectiveStatus: "online",
    connectedAt: now,
    lastSeenAt: now,
    disconnectedAt: null,
    ...overrides,
  };
}

type Session = {
  uuid: string;
  agentUuid: string;
  sessionId: string;
  directIdeaUuid: string | null;
  originConnectionUuid: string;
  status: string;
  title: string | null;
  lastTurnAt: string;
  originOnline: boolean;
  firstInstruction: string | null;
  ideaTitle: string | null;
};

function session(overrides: Partial<Session> & { uuid: string }): Session {
  return {
    agentUuid: "agent-1",
    sessionId: "sid-" + overrides.uuid,
    directIdeaUuid: null,
    originConnectionUuid: "1",
    status: "active",
    title: null,
    lastTurnAt: "2026-06-16T12:00:00.000Z",
    originOnline: true,
    firstInstruction: null,
    ideaTitle: null,
    ...overrides,
  };
}

// Route authFetch by URL: connection list, executions aggregate, session list, and
// the per-session transcript detail.
function respondWith(opts: {
  connections?: Conn[];
  executions?: unknown[];
  sessions?: Session[];
  sessionsOk?: boolean;
  detail?: Record<string, unknown> | null;
}) {
  const {
    connections = [],
    executions = [],
    sessions = [],
    sessionsOk = true,
    detail = null,
  } = opts;
  mockAuthFetch.mockImplementation((url: string) => {
    if (typeof url === "string") {
      if (url.startsWith("/api/daemon/executions")) {
        return Promise.resolve({
          ok: true,
          json: async () => ({ success: true, data: { executions } }),
        });
      }
      // A specific session detail: /api/daemon-sessions/<uuid>
      if (/^\/api\/daemon-sessions\/[^/?]+$/.test(url)) {
        if (!detail) {
          return Promise.resolve({ ok: false, json: async () => ({ success: false }) });
        }
        return Promise.resolve({
          ok: true,
          json: async () => ({ success: true, data: detail }),
        });
      }
      // Agent-index mode (?view=agents): derive the index from the fixture sessions
      // (group by agentUuid → sessionCount + max lastTurnAt), newest agent first — the
      // shape the paginated endpoint returns for the chat modal's Select + default agent.
      if (url.includes("view=agents")) {
        const byAgent = new Map<
          string,
          { agentUuid: string; lastTurnAt: string; sessionCount: number }
        >();
        for (const s of sessions) {
          const cur = byAgent.get(s.agentUuid);
          if (!cur) {
            byAgent.set(s.agentUuid, {
              agentUuid: s.agentUuid,
              lastTurnAt: s.lastTurnAt,
              sessionCount: 1,
            });
          } else {
            cur.sessionCount += 1;
            if (s.lastTurnAt > cur.lastTurnAt) cur.lastTurnAt = s.lastTurnAt;
          }
        }
        const agents = [...byAgent.values()].sort((a, b) =>
          a.lastTurnAt < b.lastTurnAt ? 1 : -1,
        );
        return Promise.resolve({
          ok: sessionsOk,
          json: async () => ({ success: sessionsOk, data: { agents } }),
        });
      }
      // Per-agent page mode (?agentUuid=X): filter the fixture sessions to that agent
      // and return the paginated envelope. The fixtures fit in one page (hasMore false).
      if (url.startsWith("/api/daemon-sessions")) {
        const m = url.match(/[?&]agentUuid=([^&]+)/);
        const agentUuid = m ? decodeURIComponent(m[1]) : null;
        const pageSessions = agentUuid
          ? sessions.filter((s) => s.agentUuid === agentUuid)
          : sessions;
        return Promise.resolve({
          ok: sessionsOk,
          json: async () => ({
            success: sessionsOk,
            data: { sessions: pageSessions, nextCursor: null, hasMore: false },
          }),
        });
      }
    }
    // Default: the connection list.
    return Promise.resolve({
      ok: true,
      json: async () => ({ success: true, data: { connections } }),
    });
  });
}

function mockViewport(mobile: boolean, reduceMotion = false) {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches:
        query === "(max-width: 639px)"
          ? mobile
          : query === "(prefers-reduced-motion: reduce)"
            ? reduceMotion
            : false,
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mockViewport(false);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (globalThis as any).EventSource = NoopEventSource;
  // jsdom lacks scrollIntoView (used by the transcript auto-scroll).
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (window.HTMLElement.prototype as any).scrollIntoView = vi.fn();
  // jsdom lacks ResizeObserver (Radix ScrollArea instantiates one in a layout effect).
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (globalThis as any).ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  Element.prototype.hasPointerCapture = () => false;
  Element.prototype.setPointerCapture = () => {};
  Element.prototype.releasePointerCapture = () => {};
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vi.setSystemTime(new Date("2026-06-16T12:05:00.000Z"));
});

afterEach(() => {
  vi.useRealTimers();
});

async function renderAndOpenModal() {
  const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
  const utils = render(
    <AgentPresenceProvider>
      <ViewAllTrigger />
      <AgentConnectionsModal />
    </AgentPresenceProvider>,
  );
  await waitFor(() => expect(mockAuthFetch).toHaveBeenCalled());
  await act(async () => {
    await Promise.resolve();
  });
  await user.click(screen.getByText("view-all-trigger"));
  return { user, ...utils };
}

describe("Daemon chat responsive surface", () => {
  it("uses a compact, accessible bottom sheet below sm without a close button", async () => {
    mockViewport(true);
    respondWith({
      connections: [conn({ uuid: "1", agentName: "Alpha" })],
      sessions: [session({ uuid: "s1", agentUuid: "agent-1" })],
    });

    const { user } = await renderAndOpenModal();
    const sheet = screen.getByRole("dialog");
    expect(sheet.getAttribute("data-slot")).toBe("sheet-content");
    expect(sheet.getAttribute("data-top-gap-px")).toBe("16");
    expect(sheet.className).toContain("h-[calc(100dvh-1rem)]");
    expect(sheet.className).toContain("rounded-t-2xl");
    expect(sheet.className).toContain("safe-area-inset-bottom");
    expect(sheet.getAttribute("aria-label")).toBeNull();
    expect(
      document.getElementById(sheet.getAttribute("aria-labelledby") ?? "")?.textContent,
    ).toBe("Conversations");
    expect(
      document.getElementById(sheet.getAttribute("aria-describedby") ?? "")?.textContent,
    ).toBe(
      "Read what your agents did, turn by turn. Continue or interrupt a conversation inline.",
    );

    expect(screen.queryByRole("button", { name: "Close" })).toBeNull();
    expect(
      sheet.querySelector('[data-slot="daemon-chat-sheet-handle"]')?.className,
    ).toContain("h-7");

    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    await user.click(screen.getByText("view-all-trigger"));
    const overlay = document.querySelector<HTMLElement>('[data-slot="sheet-overlay"]');
    expect(overlay).not.toBeNull();
    await user.click(overlay as HTMLElement);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("only drags from the handle, snaps back below 96px, and dismisses at the threshold", async () => {
    mockViewport(true);
    respondWith({
      connections: [conn({ uuid: "1", agentName: "Alpha" })],
      sessions: [session({ uuid: "s1", agentUuid: "agent-1" })],
    });

    await renderAndOpenModal();
    const sheet = screen.getByRole("dialog");
    const handle = sheet.querySelector<HTMLElement>(
      '[data-slot="daemon-chat-sheet-handle"]',
    );
    const body = sheet.querySelector<HTMLElement>(
      '[data-slot="daemon-chat-sheet-body"]',
    );
    expect(handle).not.toBeNull();
    expect(body).not.toBeNull();
    expect(handle?.className).toContain("h-7");
    expect(handle?.className).toContain("touch-none");

    fireEvent.pointerDown(body as HTMLElement, {
      pointerId: 1,
      isPrimary: true,
      button: 0,
      clientY: 20,
    });
    fireEvent.pointerMove(body as HTMLElement, {
      pointerId: 1,
      isPrimary: true,
      clientY: 180,
    });
    expect(sheet.style.transform).toBe("");

    fireEvent.pointerDown(handle as HTMLElement, {
      pointerId: 2,
      isPrimary: true,
      button: 0,
      clientY: 20,
    });
    fireEvent.pointerMove(handle as HTMLElement, {
      pointerId: 2,
      isPrimary: true,
      clientY: 115,
    });
    expect(sheet.style.transform).toBe("translate3d(0, 95px, 0)");
    fireEvent.pointerUp(handle as HTMLElement, {
      pointerId: 2,
      isPrimary: true,
      clientY: 115,
    });
    expect(screen.getByRole("dialog")).toBe(sheet);
    expect(sheet.style.transform).toBe("translate3d(0, 0, 0)");
    act(() => vi.advanceTimersByTime(200));
    expect(sheet.style.transform).toBe("");

    fireEvent.pointerDown(handle as HTMLElement, {
      pointerId: 3,
      isPrimary: true,
      button: 0,
      clientY: 20,
    });
    fireEvent.pointerMove(handle as HTMLElement, {
      pointerId: 3,
      isPrimary: true,
      clientY: 116,
    });
    fireEvent.pointerUp(handle as HTMLElement, {
      pointerId: 3,
      isPrimary: true,
      clientY: 116,
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("keeps the existing floating dialog at sm and wider", async () => {
    mockViewport(false);
    respondWith({
      connections: [conn({ uuid: "1", agentName: "Alpha" })],
      sessions: [session({ uuid: "s1", agentUuid: "agent-1" })],
    });

    await renderAndOpenModal();
    const dialog = screen.getByRole("dialog");
    expect(dialog.getAttribute("data-slot")).toBe("dialog-content");
    expect(dialog.className).toContain("sm:h-[92vh]");
    expect(dialog.className).toContain("sm:w-[min(96vw,1100px)]");
    expect(screen.getByRole("button", { name: "Close" })).not.toBeNull();
    expect(
      dialog.querySelector('[data-slot="daemon-chat-sheet-handle"]'),
    ).toBeNull();
  });
});

describe("Daemon chat modal — opening + conversation list", () => {
  it("opens the modal and shows the chat title", async () => {
    respondWith({
      connections: [conn({ uuid: "1", agentName: "Alpha" })],
      sessions: [session({ uuid: "s1", agentUuid: "agent-1", title: "Build the thing" })],
    });
    await renderAndOpenModal();
    await waitFor(() =>
      expect(screen.getAllByText("Conversations").length).toBeGreaterThan(0),
    );
    // The agent's conversation appears in the list.
    await waitFor(() =>
      expect(screen.getAllByText("Build the thing").length).toBeGreaterThan(0),
    );
  });

  it("default-selects the most-recent agent so the modal never opens empty", async () => {
    respondWith({
      connections: [
        conn({ uuid: "1", agentUuid: "agent-1", agentName: "Alpha" }),
        conn({ uuid: "2", agentUuid: "agent-2", agentName: "Bravo" }),
      ],
      sessions: [
        session({
          uuid: "s-old",
          agentUuid: "agent-1",
          title: "Older Alpha chat",
          originConnectionUuid: "1",
          lastTurnAt: "2026-06-16T10:00:00.000Z",
        }),
        session({
          uuid: "s-new",
          agentUuid: "agent-2",
          title: "Newer Bravo chat",
          originConnectionUuid: "2",
          lastTurnAt: "2026-06-16T11:59:00.000Z",
        }),
      ],
    });
    await renderAndOpenModal();
    // agent-2 (Bravo) has the most recent lastTurnAt → its conversation is shown.
    await waitFor(() =>
      expect(screen.getAllByText("Newer Bravo chat").length).toBeGreaterThan(0),
    );
    // Alpha's older chat is not in the (Bravo-filtered) list.
    expect(screen.queryByText("Older Alpha chat")).toBeNull();
  });

  it("no history but an online agent → defaults to the new-conversation composer (not a dead end)", async () => {
    // A connected agent with no conversations must land in a composer, not a passive
    // card: the right pane IS the new-conversation form so the user can start talking
    // immediately. The dead-end card is reserved for the no-agent-at-all case below.
    respondWith({
      connections: [conn({ uuid: "1", agentName: "Alpha" })],
      sessions: [],
    });
    await renderAndOpenModal();
    // The composer pane is shown (title + the live ad-hoc "Start session" submit),
    // and the dead-end "No conversations yet" card is NOT.
    await waitFor(() =>
      expect(
        screen.getAllByRole("button", { name: "Start session" }).length,
      ).toBeGreaterThan(0),
    );
    expect(screen.getAllByText("New conversation").length).toBeGreaterThan(0);
    expect(screen.queryByText("No conversations yet")).toBeNull();
  });

  it("calm dead-end card only when there is no agent connected AND no history", async () => {
    // No connections and no sessions → nothing to talk to, so the calm "connect a
    // daemon" card is the right call (no composer to offer).
    respondWith({
      connections: [],
      sessions: [],
    });
    await renderAndOpenModal();
    await waitFor(() =>
      expect(screen.queryByText("No conversations yet")).toBeTruthy(),
    );
    expect(screen.queryAllByRole("button", { name: "Start session" }).length).toBe(0);
    // The dead-end card now carries the shared daemon-connect CTA so this surface
    // matches the pill popover + onboarding completion screen: the npx start
    // command (verbatim from the single constant) plus a copy control.
    expect(screen.getByText("npx @chorus-aidlc/chorus daemon")).toBeTruthy();
    expect(
      screen.getAllByRole("button", { name: "Copy" }).length,
    ).toBeGreaterThan(0);
  });

  it("names an ad-hoc conversation by its first human instruction (not type+uuid)", async () => {
    respondWith({
      connections: [conn({ uuid: "1", agentUuid: "agent-1", agentName: "Alpha" })],
      sessions: [
        session({
          uuid: "s1",
          agentUuid: "agent-1",
          directIdeaUuid: null,
          firstInstruction: "Refactor the uploader to add retries",
          originConnectionUuid: "1",
        }),
      ],
    });
    await renderAndOpenModal();
    await waitFor(() =>
      expect(
        screen.getAllByText("Refactor the uploader to add retries").length,
      ).toBeGreaterThan(0),
    );
    // The old type+uuid fallback name is gone.
    expect(screen.queryByText(/Conversation s1|Conversation sid-/)).toBeNull();
  });

  it("names an idea-anchored conversation by its idea title + an Idea badge", async () => {
    respondWith({
      connections: [conn({ uuid: "1", agentUuid: "agent-1", agentName: "Alpha" })],
      sessions: [
        session({
          uuid: "s1",
          agentUuid: "agent-1",
          directIdeaUuid: "idea-123",
          ideaTitle: "Realtime presence pill",
          originConnectionUuid: "1",
        }),
      ],
    });
    await renderAndOpenModal();
    await waitFor(() =>
      expect(screen.getAllByText("Realtime presence pill").length).toBeGreaterThan(0),
    );
    // The resource badge is shown for an idea-anchored conversation.
    expect(screen.getAllByText("Idea").length).toBeGreaterThan(0);
  });

  it("distinct error card on a list-load failure (no silent empty)", async () => {
    respondWith({
      connections: [conn({ uuid: "1", agentName: "Alpha" })],
      sessions: [],
      sessionsOk: false,
    });
    await renderAndOpenModal();
    await waitFor(() =>
      expect(screen.queryByText("Couldn't load this conversation")).toBeTruthy(),
    );
  });

  it("selecting a conversation renders its turn bands with trigger labels + messages", async () => {
    respondWith({
      connections: [conn({ uuid: "1", agentUuid: "agent-1", agentName: "Alpha" })],
      sessions: [
        session({
          uuid: "s1",
          agentUuid: "agent-1",
          title: "Ship login",
          originConnectionUuid: "1",
        }),
      ],
      detail: {
        session: {
          uuid: "s1",
          agentUuid: "agent-1",
          sessionId: "sid-s1",
          directIdeaUuid: null,
          originConnectionUuid: "1",
          status: "active",
          title: "Ship login",
          lastTurnAt: "2026-06-16T12:00:00.000Z",
          createdAt: "2026-06-16T11:00:00.000Z",
          updatedAt: "2026-06-16T12:00:00.000Z",
        },
        turns: [
          {
            uuid: "t1",
            sessionUuid: "s1",
            seq: 1,
            trigger: "task_assigned",
            promptText: null,
            status: "ended",
            executionUuid: null,
            startedAt: null,
            endedAt: null,
            createdAt: "2026-06-16T11:01:00.000Z",
            messages: [
              {
                uuid: "m1",
                turnUuid: "t1",
                role: "assistant",
                text: "Working on the login flow.",
                seq: 1,
                createdAt: "2026-06-16T11:01:30.000Z",
              },
            ],
          },
        ],
      },
    });
    const { user } = await renderAndOpenModal();

    // Click the conversation row.
    await waitFor(() =>
      expect(screen.getAllByText("Ship login").length).toBeGreaterThan(0),
    );
    const row = screen.getAllByText("Ship login")[0].closest("button");
    expect(row).toBeTruthy();
    await user.click(row as HTMLElement);

    // The transcript renders the turn band's wake-trigger label + the message text.
    await waitFor(() =>
      expect(screen.getAllByText("Task").length).toBeGreaterThan(0),
    );
    await waitFor(() =>
      expect(
        screen.getAllByText("Working on the login flow.").length,
      ).toBeGreaterThan(0),
    );
  });

  it("a 'New conversation' affordance is always present, even with existing history", async () => {
    respondWith({
      connections: [conn({ uuid: "1", agentUuid: "agent-1", agentName: "Alpha" })],
      sessions: [
        session({ uuid: "s1", agentUuid: "agent-1", title: "Existing chat", originConnectionUuid: "1" }),
      ],
    });
    await renderAndOpenModal();
    await waitFor(() =>
      expect(screen.getAllByText("Existing chat").length).toBeGreaterThan(0),
    );
    // The "New conversation" button is offered in the list (chat-app convention),
    // and with nothing selected the right pane already IS the composer.
    expect(screen.getAllByText("New conversation").length).toBeGreaterThan(0);
    await waitFor(() =>
      expect(
        screen.getAllByRole("button", { name: "Start session" }).length,
      ).toBeGreaterThan(0),
    );
  });

  // ===== Open-conversation footer (post-feedback redesign) =====
  // The footer of an OPEN conversation is a PLAIN reply composer (no
  // new-conversation / agent / connection targeting — those live in the left list)
  // plus the live Interrupt/Resume control for the conversation's in-flight work.

  const detailFor = (overrides: {
    turnStatus?: string;
    executionUuid?: string | null;
  }) => ({
    session: {
      uuid: "s1",
      agentUuid: "agent-1",
      sessionId: "sid-s1",
      directIdeaUuid: null,
      originConnectionUuid: "1",
      status: "active",
      title: "Ship login",
      lastTurnAt: "2026-06-16T12:00:00.000Z",
      createdAt: "2026-06-16T11:00:00.000Z",
      updatedAt: "2026-06-16T12:00:00.000Z",
    },
    turns: [
      {
        uuid: "t1",
        sessionUuid: "s1",
        seq: 1,
        trigger: "human_instruction",
        promptText: "do the thing",
        status: overrides.turnStatus ?? "running",
        executionUuid: overrides.executionUuid ?? null,
        startedAt: "2026-06-16T11:01:00.000Z",
        endedAt: null,
        createdAt: "2026-06-16T11:01:00.000Z",
        messages: [],
      },
    ],
  });

  async function openShipLogin(opts: {
    executions?: unknown[];
    turnStatus?: string;
    executionUuid?: string | null;
  }) {
    respondWith({
      connections: [conn({ uuid: "1", agentUuid: "agent-1", agentName: "Alpha" })],
      executions: opts.executions ?? [],
      sessions: [
        session({ uuid: "s1", agentUuid: "agent-1", title: "Ship login", originConnectionUuid: "1" }),
      ],
      detail: detailFor(opts),
    });
    const { user } = await renderAndOpenModal();
    await waitFor(() =>
      expect(screen.getAllByText("Ship login").length).toBeGreaterThan(0),
    );
    await user.click(screen.getAllByText("Ship login")[0].closest("button") as HTMLElement);
    return user;
  }

  it("open conversation footer is a PLAIN reply box — no target/connection picker", async () => {
    await openShipLogin({ turnStatus: "ended" });
    // The simple reply composer renders (its localized placeholder + a bare "Send").
    await waitFor(() =>
      expect(
        screen.getAllByPlaceholderText("Reply in this conversation…").length,
      ).toBeGreaterThan(0),
    );
    expect(screen.getAllByRole("button", { name: "Send" }).length).toBeGreaterThan(0);
    // None of the new-conversation machinery leaks into the open-conversation footer.
    expect(screen.queryByRole("combobox", { name: "Conversation" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Start session" })).toBeNull();
    expect(screen.queryByText("Start a new session")).toBeNull();
  });

  // A daemon_session execution fixture for the open conversation, keyed by the
  // conversation's BUSINESS id (sessionId) — what the daemon reports + the server
  // validates against.
  const adHocExec = (over: Partial<Record<string, unknown>> = {}) => ({
    uuid: "exec-1",
    agentUuid: "agent-1",
    connectionUuid: "1",
    entityType: "daemon_session",
    entityUuid: "sid-s1", // = session("s1").sessionId
    rootIdeaUuid: null,
    status: "running",
    interruptedReason: null,
    startedAt: "2026-06-16T11:01:00.000Z",
    createdAt: "2026-06-16T11:01:00.000Z",
    updatedAt: "2026-06-16T11:01:00.000Z",
    entityTitle: "Ship login",
    projectUuid: null,
    rootIdeaTitle: null,
    ...over,
  });

  it("surfaces the Interrupt control from THIS conversation's running daemon_session execution", async () => {
    // The execution is matched to the conversation by daemon_session:<sessionId> — NOT
    // the unreliable per-turn executionUuid link (here null) — so Interrupt appears.
    await openShipLogin({ turnStatus: "running", executionUuid: null, executions: [adHocExec()] });
    await waitFor(() =>
      expect(screen.getAllByRole("button", { name: /interrupt/i }).length).toBeGreaterThan(0),
    );
  });

  it("surfaces the Resume control for a user-interrupted conversation execution", async () => {
    await openShipLogin({
      turnStatus: "ended",
      executions: [adHocExec({ status: "interrupted", interruptedReason: "user" })],
    });
    await waitFor(() =>
      expect(screen.getAllByRole("button", { name: /resume/i }).length).toBeGreaterThan(0),
    );
  });

  // ===== Consolidated action row (this task) =====
  // The standalone footer ExecutionRow card is gone — Interrupt/Resume now live in the
  // reply input's action row. The control coexists WITH the reply composer (the
  // placeholder + Send), not as a separate card above an otherwise-disabled box.

  it("hosts Interrupt in the reply action row beside Send (no standalone card), with the textarea usable while running", async () => {
    await openShipLogin({ turnStatus: "running", executionUuid: null, executions: [adHocExec()] });
    // The reply composer renders (placeholder + Send) AND Interrupt — together, in one
    // action row. The control is not a separate card above a disabled box.
    const textarea = (await screen.findAllByPlaceholderText(
      "Reply in this conversation…",
    ))[0] as HTMLTextAreaElement;
    expect(screen.getAllByRole("button", { name: /interrupt/i }).length).toBeGreaterThan(0);
    expect(screen.getAllByRole("button", { name: "Send" }).length).toBeGreaterThan(0);
    // Send-while-running: the textarea is NOT disabled merely because a turn is running
    // (only origin-offline hard-disables it). The user can type a mid-run follow-up.
    expect(textarea.disabled).toBe(false);
  });

  it("sends a follow-up while running via the existing instruction endpoint (no backend change)", async () => {
    const user = await openShipLogin({
      turnStatus: "running",
      executionUuid: null,
      executions: [adHocExec()],
    });
    const textarea = (await screen.findAllByPlaceholderText(
      "Reply in this conversation…",
    ))[0] as HTMLTextAreaElement;
    await user.type(textarea, "also update the README");
    await user.click(screen.getAllByRole("button", { name: "Send" })[0]);
    // The follow-up POSTs to the SAME session instruction endpoint, regardless of run state.
    await waitFor(() => {
      const call = mockAuthFetch.mock.calls.find(
        (c) =>
          typeof c[0] === "string" &&
          c[0] === "/api/daemon-sessions/s1/instruction" &&
          (c[1] as RequestInit | undefined)?.method === "POST",
      );
      expect(call).toBeTruthy();
      const body = JSON.parse((call![1] as RequestInit).body as string);
      expect(body).toEqual({ instructionText: "also update the README" });
    });
  });

  it("shows the 'exited with error' label + Resume for a crash-interrupted conversation (add-crash-execution-resume)", async () => {
    await openShipLogin({
      turnStatus: "ended",
      executions: [adHocExec({ status: "interrupted", interruptedReason: "crash" })],
    });
    // A crash is manually resumable: error label + the same Resume control as a
    // user interrupt sit in the composer action row; no "auto-recovers" claim.
    await waitFor(() =>
      expect(screen.getAllByText("Exited with error").length).toBeGreaterThan(0),
    );
    expect(
      screen.getAllByRole("button", { name: /resume/i }).length,
    ).toBeGreaterThan(0);
    expect(screen.queryByText("Auto-recovers")).toBeNull();
  });

  it("opening Interrupt in the action row shows its confirmation dialog before any request", async () => {
    const user = await openShipLogin({
      turnStatus: "running",
      executionUuid: null,
      executions: [adHocExec()],
    });
    await user.click((await screen.findAllByRole("button", { name: /interrupt/i }))[0]);
    // The destructive confirm AlertDialog appears; no control POST has fired yet.
    await waitFor(() =>
      expect(screen.getByText("Interrupt this execution?")).toBeTruthy(),
    );
    expect(
      mockAuthFetch.mock.calls.some(
        (c) => typeof c[0] === "string" && c[0] === "/api/daemon/control",
      ),
    ).toBe(false);
  });

  it("does NOT adopt another conversation's execution in this conversation's footer (per-session scope)", async () => {
    // An execution for a DIFFERENT ad-hoc session on the same connection must not leak
    // into the open conversation's footer (point: cards only in their own conversation).
    //
    // Since fix-phantom-running-turn C2 a `running` turn ALWAYS offers a control, so the
    // absence of a leak is no longer "no button at all" — it is that the button is the
    // STUCK-TURN variant (derived from THIS conversation's own session key) rather than the
    // other session's live-execution variant. The two are distinguished by their confirm
    // copy, which is exactly the user-visible difference that matters.
    const user = await openShipLogin({
      turnStatus: "running",
      executions: [adHocExec({ entityUuid: "sid-OTHER" })],
    });
    await waitFor(() =>
      expect(
        screen.getAllByPlaceholderText("Reply in this conversation…").length,
      ).toBeGreaterThan(0),
    );
    // The rendered control is the stuck-turn variant, identifiable by its own accessible
    // name — the other session's live-execution variant keeps "Interrupt this running
    // execution", so this query alone would fail if the foreign row had been adopted.
    expect(
      screen.queryByRole("button", { name: /Interrupt this running execution/i }),
    ).toBeNull();
    await user.click(
      (await screen.findAllByRole("button", { name: /Clear this stuck turn/i }))[0],
    );
    await waitFor(() =>
      expect(screen.getByText("Clear this stuck turn?")).toBeTruthy(),
    );
    // The other session's live execution was NOT borrowed.
    expect(screen.queryByText("Interrupt this execution?")).toBeNull();
  });
});

describe("Daemon chat modal — manual agent focus", () => {
  it("agent-only focus (openChatForAgent) still clears the selection — landing on the agent's list, not a transcript", async () => {
    respondWith({
      connections: [conn({ uuid: "1", agentUuid: "agent-1", agentName: "Alpha" })],
      sessions: [
        session({
          uuid: "s-old",
          agentUuid: "agent-1",
          title: "Older chat",
          lastTurnAt: "2026-06-16T10:00:00.000Z",
        }),
      ],
    });
    function OpenForAgentTrigger() {
      const { openChatForAgent } = useAgentPresence();
      return (
        <Button onClick={() => openChatForAgent("agent-1")}>
          open-for-agent-trigger
        </Button>
      );
    }
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    render(
      <AgentPresenceProvider>
        <OpenForAgentTrigger />
        <AgentConnectionsModal />
      </AgentPresenceProvider>,
    );
    await waitFor(() => expect(mockAuthFetch).toHaveBeenCalled());
    await act(async () => {
      await Promise.resolve();
    });
    await user.click(screen.getByText("open-for-agent-trigger"));

    // The conversation list shows, and NO transcript detail is fetched (nothing
    // selected — agent-only focus never auto-selects a session).
    await waitFor(() =>
      expect(screen.getAllByText("Older chat").length).toBeGreaterThan(0),
    );
    expect(
      mockAuthFetch.mock.calls.some(
        (c) =>
          typeof c[0] === "string" &&
          /^\/api\/daemon-sessions\/[^/?]+$/.test(c[0] as string),
      ),
    ).toBe(false);
  });
});

describe("Daemon chat modal — active Idea session focus", () => {
  it("opens the exact transcript and mobile drill-down instead of the conversation list", async () => {
    const ideaSession = session({
      uuid: "s-idea",
      agentUuid: "agent-1",
      directIdeaUuid: "idea-1",
      title: "Current idea conversation",
      originConnectionUuid: "1",
    });
    respondWith({
      connections: [
        conn({
          uuid: "1",
          agentUuid: "agent-1",
          agentName: "Alpha",
          host: "host",
          cwd: "/workspace/chorus",
        }),
      ],
      sessions: [
        ideaSession,
        session({
          uuid: "s-other",
          agentUuid: "agent-1",
          title: "Another conversation",
          originConnectionUuid: "1",
        }),
      ],
      detail: { session: ideaSession, turns: [] },
    });

    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    render(
      <AgentPresenceProvider>
        <OpenActiveIdeaSessionTrigger />
        <AgentConnectionsModal />
      </AgentPresenceProvider>,
    );
    await waitFor(() => expect(mockAuthFetch).toHaveBeenCalled());
    await user.click(screen.getByText("open-active-idea-session"));

    await waitFor(() =>
      expect(
        mockAuthFetch.mock.calls.some(
          (call) =>
            typeof call[0] === "string" &&
            (call[0] as string).startsWith("/api/daemon-sessions/s-idea"),
        ),
      ).toBe(true),
    );
    expect(
      screen.getByRole("button", { name: "Conversations" }),
    ).toBeTruthy();
    expect(
      screen.getAllByText("Current idea conversation").length,
    ).toBeGreaterThan(0);
  });

  it("loads and injects the exact transcript when the active session is outside the first page", async () => {
    mockViewport(true);
    const ideaSession = session({
      uuid: "s-idea",
      agentUuid: "agent-1",
      directIdeaUuid: "idea-1",
      title: "Older active idea conversation",
      originConnectionUuid: "1",
      lastTurnAt: "2026-06-15T10:00:00.000Z",
    });
    respondWith({
      connections: [
        conn({
          uuid: "1",
          agentUuid: "agent-1",
          agentName: "Alpha",
          host: "host",
          cwd: "/workspace/chorus",
        }),
      ],
      // Simulate the bounded first page: another newer row is present, while
      // the active target can only be resolved through its UUID detail read.
      sessions: [
        session({
          uuid: "s-newer",
          agentUuid: "agent-1",
          title: "Newer conversation",
          originConnectionUuid: "1",
        }),
      ],
      detail: { session: ideaSession, turns: [] },
    });

    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    render(
      <AgentPresenceProvider>
        <OpenActiveIdeaSessionTrigger />
        <AgentConnectionsModal />
      </AgentPresenceProvider>,
    );
    await waitFor(() => expect(mockAuthFetch).toHaveBeenCalled());
    await user.click(screen.getByText("open-active-idea-session"));

    await waitFor(() =>
      expect(
        mockAuthFetch.mock.calls.some(
          (call) =>
            typeof call[0] === "string" &&
            call[0] === "/api/daemon-sessions/s-idea",
        ),
      ).toBe(true),
    );
    expect(
      screen.getAllByText("Older active idea conversation").length,
    ).toBeGreaterThan(0);
    expect(screen.getByRole("button", { name: "Conversations" })).toBeTruthy();
    expect(
      mockAuthFetch.mock.calls.some(
        (call) =>
          typeof call[0] === "string" &&
          call[0].startsWith(
            "/api/daemon-sessions?agentUuid=agent-1&limit=12",
          ),
      ),
    ).toBe(true);
    expect(
      mockAuthFetch.mock.calls.filter(
        (call) =>
          typeof call[0] === "string" &&
          call[0] === "/api/daemon-sessions/s-idea",
      ),
    ).toHaveLength(1);
    expect(
      mockAuthFetch.mock.calls.some(
        (call) =>
          typeof call[0] === "string" &&
          call[0] === "/api/daemon-sessions",
      ),
    ).toBe(false);
  });

  it("falls back to the conversation list when an active session already in the first page cannot be loaded", async () => {
    const ideaSession = session({
      uuid: "s-idea",
      agentUuid: "agent-1",
      directIdeaUuid: "idea-1",
      title: "Unavailable active conversation",
      originConnectionUuid: "1",
    });
    respondWith({
      connections: [
        conn({
          uuid: "1",
          agentUuid: "agent-1",
          agentName: "Alpha",
          host: "host",
          cwd: "/workspace/chorus",
        }),
      ],
      sessions: [
        ideaSession,
        session({
          uuid: "s-newer",
          agentUuid: "agent-1",
          title: "Available conversation",
          originConnectionUuid: "1",
        }),
      ],
      detail: null,
    });

    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    render(
      <AgentPresenceProvider>
        <OpenActiveIdeaSessionTrigger />
        <AgentConnectionsModal />
      </AgentPresenceProvider>,
    );
    await waitFor(() => expect(mockAuthFetch).toHaveBeenCalled());
    await user.click(screen.getByText("open-active-idea-session"));

    await waitFor(() =>
      expect(
        mockAuthFetch.mock.calls.some(
          (call) =>
            typeof call[0] === "string" &&
            call[0] === "/api/daemon-sessions/s-idea",
        ),
      ).toBe(true),
    );
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: "Conversations" }),
      ).toBeNull(),
    );
    expect(
      screen.getAllByText("Available conversation").length,
    ).toBeGreaterThan(0);
  });
});

describe("Daemon chat modal — transcript pagination (load earlier)", () => {
  // A turn fixture for the detail payload.
  const turn = (over: Record<string, unknown>) => ({
    sessionUuid: "s1",
    trigger: "human_instruction",
    promptText: null,
    status: "ended",
    executionUuid: null,
    startedAt: null,
    endedAt: null,
    createdAt: "2026-06-16T11:00:00.000Z",
    messages: [],
    ...over,
  });
  const sessionDetail = {
    uuid: "s1",
    agentUuid: "agent-1",
    sessionId: "sid-s1",
    directIdeaUuid: null,
    originConnectionUuid: "1",
    status: "active",
    title: "Long chat",
    lastTurnAt: "2026-06-16T12:00:00.000Z",
    createdAt: "2026-06-16T11:00:00.000Z",
    updatedAt: "2026-06-16T12:00:00.000Z",
  };

  it("shows 'Load earlier' when hasMore, and clicking it prepends the older page", async () => {
    // Route: connections / executions / session list as usual, and the detail endpoint
    // returns the NEWEST page (hasMore:true) on the bare URL, the OLDER page on the
    // composite `?beforeTurnSeq=&beforeMsgSeq=` cursor.
    mockAuthFetch.mockImplementation((url: string) => {
      if (typeof url === "string") {
        if (url.startsWith("/api/daemon/executions")) {
          return Promise.resolve({ ok: true, json: async () => ({ success: true, data: { executions: [] } }) });
        }
        // Older page (cursor present): turns seq 1-2, no more before them. The composite
        // cursor reports the page's oldest slot as (oldestTurnSeq:1, oldestMsgSeq:0).
        if (/\/api\/daemon-sessions\/[^/?]+\?beforeTurnSeq=/.test(url)) {
          return Promise.resolve({
            ok: true,
            json: async () => ({
              success: true,
              data: {
                session: sessionDetail,
                turns: [
                  turn({ uuid: "t1", seq: 1, promptText: "FIRST message" }),
                  turn({ uuid: "t2", seq: 2, promptText: "second message" }),
                ],
                hasMore: false,
                oldestTurnSeq: 1,
                oldestMsgSeq: 0,
              },
            }),
          });
        }
        // Newest page (no cursor): turns seq 3-4, hasMore true (earlier messages exist).
        // These are promptText-only turns, so each turn's oldest slot is its synthetic
        // (turn.seq, 0); the page's oldest is (oldestTurnSeq:3, oldestMsgSeq:0).
        if (/^\/api\/daemon-sessions\/[^/?]+$/.test(url)) {
          return Promise.resolve({
            ok: true,
            json: async () => ({
              success: true,
              data: {
                session: sessionDetail,
                turns: [
                  turn({ uuid: "t3", seq: 3, promptText: "third message" }),
                  turn({ uuid: "t4", seq: 4, promptText: "LATEST message" }),
                ],
                hasMore: true,
                oldestTurnSeq: 3,
                oldestMsgSeq: 0,
              },
            }),
          });
        }
        if (url.startsWith("/api/daemon-sessions")) {
          return Promise.resolve({
            ok: true,
            json: async () => ({
              success: true,
              data: { sessions: [session({ uuid: "s1", agentUuid: "agent-1", title: "Long chat", originConnectionUuid: "1" })] },
            }),
          });
        }
      }
      return Promise.resolve({
        ok: true,
        json: async () => ({ success: true, data: { connections: [conn({ uuid: "1", agentUuid: "agent-1", agentName: "Alpha" })] } }),
      });
    });

    const { user } = await renderAndOpenModal();
    await user.click((await screen.findAllByText("Long chat"))[0].closest("button") as HTMLElement);

    // Newest page rendered first.
    await waitFor(() => expect(screen.getAllByText("LATEST message").length).toBeGreaterThan(0));
    expect(screen.queryByText("FIRST message")).toBeNull();

    // The "Load earlier" affordance is shown because hasMore was true. (Both the
    // desktop pane and the hidden mobile pane render in jsdom, so there may be >1.)
    const loadEarlier = await screen.findAllByRole("button", { name: /load earlier/i });
    await user.click(loadEarlier[0]);

    // The older page is prepended (the opening message now present), and the control
    // disappears (the older page reported hasMore:false).
    await waitFor(() => expect(screen.getAllByText("FIRST message").length).toBeGreaterThan(0));
    // The cursor fetch used the SERVER-RETURNED composite cursor (oldestTurnSeq:3,
    // oldestMsgSeq:0) from the first page — NOT a seq derived from rendered turns.
    expect(
      mockAuthFetch.mock.calls.some((c) =>
        String(c[0]).includes("/api/daemon-sessions/s1?beforeTurnSeq=3&beforeMsgSeq=0"),
      ),
    ).toBe(true);
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: /load earlier/i })).toBeNull(),
    );
  });

  it("does NOT show 'Load earlier' when the first page already has everything (hasMore false)", async () => {
    respondWith({
      connections: [conn({ uuid: "1", agentUuid: "agent-1", agentName: "Alpha" })],
      sessions: [session({ uuid: "s1", agentUuid: "agent-1", title: "Short chat", originConnectionUuid: "1" })],
      detail: {
        session: sessionDetail,
        turns: [turn({ uuid: "t1", seq: 1, promptText: "only message" })],
        hasMore: false,
        oldestTurnSeq: 1,
        oldestMsgSeq: 0,
      },
    });
    const { user } = await renderAndOpenModal();
    await user.click((await screen.findAllByText("Short chat"))[0].closest("button") as HTMLElement);
    await waitFor(() => expect(screen.getAllByText("only message").length).toBeGreaterThan(0));
    expect(screen.queryByRole("button", { name: /load earlier/i })).toBeNull();
  });

  it("renders a human_instruction prompt exactly ONCE even when the server folds it in as a synthetic seq=0 message", async () => {
    // FAITHFUL server shape: the message-level read returns a human_instruction turn
    // whose promptText is ALSO present in messages[] as the synthetic seq=0 user
    // message (uuid `synthetic:{turnUuid}`). TurnBand renders the promptText as its
    // canonical paragraph AND maps messages[] — so without de-duping the synthetic
    // entry the instruction would render twice. This asserts exactly one occurrence
    // PER rendered pane (jsdom mounts both the desktop and hidden mobile pane, so the
    // count is one-per-pane, not a single global node).
    const PROMPT = "ship the daemon pagination fix";
    respondWith({
      connections: [conn({ uuid: "1", agentUuid: "agent-1", agentName: "Alpha" })],
      sessions: [session({ uuid: "s1", agentUuid: "agent-1", title: "Synthetic chat", originConnectionUuid: "1" })],
      detail: {
        session: sessionDetail,
        turns: [
          turn({
            uuid: "t1",
            seq: 1,
            promptText: PROMPT,
            messages: [
              {
                uuid: "synthetic:t1",
                turnUuid: "t1",
                role: "user",
                text: PROMPT,
                seq: 0,
                createdAt: "2026-06-16T11:00:00.000Z",
              },
            ],
          }),
        ],
        hasMore: false,
        oldestTurnSeq: 1,
        oldestMsgSeq: 0,
      },
    });
    const { user } = await renderAndOpenModal();
    await user.click((await screen.findAllByText("Synthetic chat"))[0].closest("button") as HTMLElement);
    await waitFor(() => expect(screen.getAllByText(PROMPT).length).toBeGreaterThan(0));
    // Desktop pane + hidden mobile pane each render the band once → exactly 2 nodes,
    // i.e. ONE per pane. If the synthetic message leaked into the bubble list it would
    // be 4 (two per pane).
    expect(screen.getAllByText(PROMPT).length).toBe(2);
  });
});

describe("purpose-scoped child conversations", () => {
  const idea = session({ uuid: "s-idea", sessionId: "I", directIdeaUuid: "I", title: null, ideaTitle: "Anchor feature" });
  const task = session({ uuid: "s-task", sessionId: "task:T", directIdeaUuid: "I", title: "Task: Build anchors", ideaTitle: "Anchor feature" });
  const review = session({ uuid: "s-review", sessionId: "review:task:T", directIdeaUuid: "I", title: "Review: Build anchors", ideaTitle: "Anchor feature" });
  const exec = (sessionId: string, status = "running") => ({
    uuid: `exec-${sessionId}`, connectionUuid: "1", agentUuid: "agent-1", entityType: "task", entityUuid: "T",
    sessionId, directIdeaUuid: "I", rootIdeaUuid: "I", entityTitle: "Build anchors", status,
    interruptedReason: status === "interrupted" ? "user" : null, startedAt: "2026-06-16T11:00:00.000Z",
    createdAt: "2026-06-16T11:00:00.000Z", updatedAt: "2026-06-16T11:00:00.000Z",
  });
  const detail = (s: Session, running = false) => ({
    session: { ...s, backendSessionId: `native-${s.uuid}`, runtimeCwd: "/workspace/chorus", totalInputTokens: 0, totalOutputTokens: 0,
      totalCacheReadTokens: 0, totalCacheCreationTokens: 0, createdAt: s.lastTurnAt, updatedAt: s.lastTurnAt },
    turns: running ? [{ uuid: `turn-${s.uuid}`, sessionUuid: s.uuid, seq: 1, trigger: "mentioned", status: "running",
      promptText: "Scoped wake", messages: [], createdAt: s.lastTurnAt, startedAt: s.lastTurnAt, endedAt: null }] : [],
    hasMore: false, oldestTurnSeq: null, oldestMsgSeq: null,
  });

  it("groups Idea, task and review sessions with independent statuses and preserves ad-hoc rows", async () => {
    respondWith({ connections: [conn({ uuid: "1", agentUuid: "agent-1" })],
      sessions: [review, task, idea, session({ uuid: "adhoc", title: "Ad-hoc chat" })],
      executions: [exec("task:T"), exec("review:task:T", "interrupted")] });
    await renderAndOpenModal();
    await screen.findAllByText("Task: Build anchors");
    const group = document.querySelector('[data-idea-group="I"]')!;
    expect(group.querySelectorAll('[data-testid="child-conversations"] button')).toHaveLength(2);
    expect(group.querySelector('[data-conversation-key="idea:I"]')?.getAttribute("data-session-status")).toBe("idle");
    expect(group.querySelector('[data-conversation-key="daemon_session:task:T"]')?.getAttribute("data-session-status")).toBe("running");
    expect(group.querySelector('[data-conversation-key="daemon_session:review:task:T"]')?.getAttribute("data-session-status")).toBe("interrupted");
    expect(screen.getAllByText("Ad-hoc chat").length).toBeGreaterThan(0);
  });

  it("keeps an Idea header when only child sessions are loaded", async () => {
    respondWith({ connections: [conn({ uuid: "1", agentUuid: "agent-1" })], sessions: [task, review] });
    await renderAndOpenModal();
    await screen.findAllByText("Anchor feature");
    const group = document.querySelector('[data-idea-group="I"]')!;
    expect(group.querySelectorAll('button')).toHaveLength(2);
  });

  it.each([task, review])("interrupt and takeover use $sessionId, with no child instruction composer", async (s) => {
    respondWith({ connections: [conn({ uuid: "1", agentUuid: "agent-1" })], sessions: [idea, task, review],
      executions: [exec("task:T"), exec("review:task:T")], detail: detail(s, true) });
    const { user } = await renderAndOpenModal();
    await user.click((await screen.findAllByText(s.title!))[0].closest("button")!);
    await screen.findAllByText("Send instructions from the Idea conversation. This child conversation is for task work or review.");
    expect(screen.queryByPlaceholderText("Reply in this conversation…")).toBeNull();
    expect(screen.queryByRole("button", { name: "Send" })).toBeNull();
    const write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    await user.click(screen.getAllByRole("button", { name: "Copy session ID" })[0]);
    expect(write).toHaveBeenCalledWith(`native-${s.uuid}`);
    await user.click(screen.getAllByRole("button", { name: "Interrupt this running execution" })[0]);
    await user.click(await screen.findByRole("button", { name: "Interrupt" }));
    await waitFor(() => {
      const call = mockAuthFetch.mock.calls.find(([url]) => url === "/api/daemon/control");
      expect(JSON.parse((call![1] as RequestInit).body as string)).toMatchObject({ entityType: "task", entityUuid: "T", sessionId: s.sessionId });
    });
  }, 20_000); // ~1s alone on develop and this branch alike; exceeds the 5s default under full-suite coverage load

  it("resume preserves the review discriminator for a same-entity sibling", async () => {
    respondWith({ connections: [conn({ uuid: "1", agentUuid: "agent-1" })], sessions: [task, review],
      executions: [exec("task:T"), exec("review:task:T", "interrupted")], detail: detail(review) });
    const { user } = await renderAndOpenModal();
    await user.click((await screen.findAllByText(review.title!))[0].closest("button")!);
    await user.click((await screen.findAllByRole("button", { name: "Resume this interrupted execution" }))[0]);
    await waitFor(() => {
      const call = mockAuthFetch.mock.calls.find(([url]) => url === "/api/daemon/resume");
      expect(JSON.parse((call![1] as RequestInit).body as string)).toMatchObject({ entityType: "task", entityUuid: "T", sessionId: "review:task:T" });
    });
  });

  it("a phantom child turn sends its anchor even without an execution row", async () => {
    respondWith({ connections: [conn({ uuid: "1", agentUuid: "agent-1" })], sessions: [review], detail: detail(review, true) });
    const { user } = await renderAndOpenModal();
    await user.click((await screen.findAllByText(review.title!))[0].closest("button")!);
    await user.click((await screen.findAllByRole("button", { name: "Clear this stuck turn" }))[0]);
    await user.click(await screen.findByRole("button", { name: "Clear the turn" }));
    await waitFor(() => {
      const call = mockAuthFetch.mock.calls.find(([url]) => url === "/api/daemon/control");
      expect(JSON.parse((call![1] as RequestInit).body as string)).toMatchObject({ entityType: "task", entityUuid: "T", sessionId: "review:task:T" });
    });
  });
});
