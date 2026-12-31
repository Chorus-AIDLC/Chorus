// Integration-style test for code review N1-proposal-no-notification.
//
// Drives the real chain a Proposal submission takes after the status flip:
//   createActivity({ action: "submitted", targetType: "proposal" })   (activity.service, as submitProposal calls it)
//     → eventBus "activity"                                         (real event bus)
//     → notification-listener handleActivity                         (real listener, subscribed on import)
//     → resolveProposalHandlerUserUuids                              (real pending-actions handler resolution)
//     → notificationService.createBatch                              (captured)
// Only Prisma (in-memory rows), the notification service sink, the Team
// lookup, and the project-access filter (identity) are stubbed.
import { beforeEach, describe, expect, it, vi } from "vitest";

type Row = Record<string, unknown>;
const db = vi.hoisted(() => ({ rows: {} as Record<string, Row[]> }));

const mockPrisma = vi.hoisted(() => {
  const find = (model: string, where: Row = {}) =>
    (db.rows[model] ?? []).filter((r) =>
      Object.entries(where).every(([k, v]) =>
        v && typeof v === "object" && "in" in (v as Row) ? ((v as { in: unknown[] }).in).includes(r[k]) : r[k] === v));
  const model = (name: string) => ({
    findUnique: vi.fn(async ({ where }: { where: Row }) => find(name, where)[0] ?? null),
    findFirst: vi.fn(async ({ where }: { where: Row }) => find(name, where)[0] ?? null),
    findMany: vi.fn(async ({ where }: { where: Row }) => find(name, where)),
  });
  return {
    proposal: model("proposal"),
    idea: model("idea"),
    document: model("document"),
    user: model("user"),
    agent: model("agent"),
    project: model("project"),
    activity: { create: vi.fn(async () => ({ uuid: "activity-1" })) },
    $transaction: vi.fn(),
  };
});
vi.mock("@/lib/prisma", () => ({ prisma: mockPrisma }));

const mockNotifications = vi.hoisted(() => ({
  createBatch: vi.fn(async (rows: unknown[]) => rows),
  getPreferences: vi.fn(async (_c: string, _t: string, _u: string) => ({ proposalSubmitted: true })),
}));
vi.mock("@/services/notification.service", () => mockNotifications);

vi.mock("@/services/idea-team.service", () => ({ getIdeaTeamOrchestrators: vi.fn(async () => []) }));
vi.mock("@/services/project-access.service", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/services/project-access.service")>(),
  filterRecipientsByProjectAccess: vi.fn(async (_c: string, _p: string, r: unknown[]) => r),
}));

import "@/services/notification-listener";
import { createActivity } from "@/services/activity.service";
import { triggerForAction } from "@/services/notification-turn";

const C = "company-1";
const P = "project-1";
const CREATOR = "user-creator";
const ASSIGNER = "user-assigner";
const OTHER = "user-other";
const AGENT = "agent-pm";
const OTHER_AGENT = "agent-dev";

function seed(over: Partial<Record<string, Row[]>> = {}) {
  db.rows = {
    user: [CREATOR, ASSIGNER, OTHER].map((uuid) => ({ uuid, companyUuid: C, name: uuid, email: `${uuid}@x` })),
    agent: [
      { uuid: AGENT, companyUuid: C, name: "PM", ownerUuid: OTHER },
      { uuid: OTHER_AGENT, companyUuid: C, name: "Dev", ownerUuid: CREATOR },
    ],
    project: [{ uuid: P, companyUuid: C, name: "Alpha" }],
    idea: [{
      uuid: "idea-1", companyUuid: C, projectUuid: P, title: "Idea",
      createdByUuid: CREATOR, assignedByType: "user", assignedByUuid: ASSIGNER, assigneeType: "agent", assigneeUuid: OTHER_AGENT,
    }],
    proposal: [{
      uuid: "prop-1", companyUuid: C, projectUuid: P, title: "Plan", inputType: "idea", inputUuids: ["idea-1"],
      createdByType: "agent", createdByUuid: AGENT, status: "pending",
    }],
    document: [],
    ...over,
  };
}

async function submit(actorType = "agent", actorUuid = AGENT, proposalUuid = "prop-1") {
  // Exactly the activity submitProposal records after draft → pending.
  await createActivity({ companyUuid: C, projectUuid: P, targetType: "proposal", targetUuid: proposalUuid, actorType, actorUuid, action: "submitted" });
}

const recipients = () => mockNotifications.createBatch.mock.calls.flatMap(([rows]) =>
  (rows as Array<{ recipientType: string; recipientUuid: string; action: string }>));

beforeEach(() => {
  vi.clearAllMocks();
  mockNotifications.getPreferences.mockImplementation(async () => ({ proposalSubmitted: true }));
  seed();
});

describe("proposal submitted → proposal_submitted notification", () => {
  it("notifies the source Idea's requesters only — not other users, the actor, or any agent", async () => {
    await submit();
    await vi.waitFor(() => expect(mockNotifications.createBatch).toHaveBeenCalledTimes(1));
    const got = recipients();
    expect(got.map((r) => `${r.recipientType}:${r.recipientUuid}`).sort()).toEqual([`user:${ASSIGNER}`, `user:${CREATOR}`]);
    expect(got.every((r) => r.action === "proposal_submitted")).toBe(true);
    // Not the idea's assigned agent, the proposal-creating agent, or that agent's owner (a non-handler).
    expect(got.some((r) => r.recipientType === "agent")).toBe(false);
    expect(got.some((r) => r.recipientUuid === OTHER)).toBe(false);
    expect(mockNotifications.createBatch.mock.calls[0][0]).toEqual(expect.arrayContaining([
      expect.objectContaining({ entityType: "proposal", entityUuid: "prop-1", message: 'PM submitted proposal "Plan" for review' }),
    ]));
    // A user-recipient proposal_submitted is never an agent wake.
    expect(triggerForAction("proposal_submitted")).toBeNull();
  });

  it("honours the proposalSubmitted preference", async () => {
    mockNotifications.getPreferences.mockImplementation(async (_c: string, _t: string, uuid: string) =>
      ({ proposalSubmitted: uuid !== ASSIGNER }));
    await submit();
    await vi.waitFor(() => expect(mockNotifications.createBatch).toHaveBeenCalledTimes(1));
    expect(recipients().map((r) => r.recipientUuid)).toEqual([CREATOR]);
  });

  it("does not notify the submitting user about their own submission", async () => {
    await submit("user", CREATOR);
    await vi.waitFor(() => expect(mockNotifications.createBatch).toHaveBeenCalledTimes(1));
    expect(recipients().map((r) => r.recipientUuid)).toEqual([ASSIGNER]);
  });

  it("notifies nobody when the Idea was created and assigned by agents", async () => {
    seed({ idea: [{ uuid: "idea-1", companyUuid: C, projectUuid: P, title: "Idea", createdByUuid: AGENT, assignedByType: "agent", assignedByUuid: AGENT }] });
    await submit();
    await new Promise((r) => setTimeout(r, 20));
    expect(mockNotifications.createBatch).not.toHaveBeenCalled();
  });

  it("uses the input Document's user creator for document-input proposals", async () => {
    seed({
      proposal: [{ uuid: "prop-d", companyUuid: C, projectUuid: P, title: "Doc plan", inputType: "document", inputUuids: ["doc-1", "doc-agent"], createdByType: "agent", createdByUuid: AGENT }],
      document: [
        { uuid: "doc-1", companyUuid: C, title: "Spec", createdByUuid: OTHER },
        { uuid: "doc-agent", companyUuid: C, title: "Notes", createdByUuid: OTHER_AGENT },
      ],
    });
    await submit("agent", AGENT, "prop-d");
    await vi.waitFor(() => expect(mockNotifications.createBatch).toHaveBeenCalledTimes(1));
    expect(recipients().map((r) => `${r.recipientType}:${r.recipientUuid}`)).toEqual([`user:${OTHER}`]);
  });
});
