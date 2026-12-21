// src/services/notification.service.ts
// Notification Service Layer — creation, querying, marking as read, preference management
// All operations scoped by companyUuid for multi-tenancy

import { prisma } from "@/lib/prisma";
import { eventBus } from "@/lib/event-bus";
import { computeEffectivePermissions } from "@/lib/authz/permissions";
import { RESOURCES } from "@/lib/authz/types";
import type { Prisma } from "@/generated/prisma/client";
import type { AgentAuthContext, AuthContext } from "@/types/auth";
import { createTurnAndResolveTarget } from "@/services/notification-turn";
import { createWakeContext } from "@/services/daemon-wake-context";
import {
  resolveDirectIdeaUuid,
  type TurnView,
} from "@/services/daemon-session.service";
import {
  resolveResourceOrchestrator,
  resolveWakerSessionAnchor,
  type OrchestratorAttribution,
  type WakerSessionAnchor,
} from "@/services/orchestrator.service";
import {
  accessibleProjectUuids,
  filterRecipientsByProjectAccess,
  ProjectAccessDeniedError,
} from "@/services/project-access.service";

// ===== Type Definitions =====

export interface NotificationCreateParams {
  // Optional caller-chosen notification uuid. Used by idempotent producers (the swarm
  // completion outbox) so a re-driven delivery collides on the unique uuid instead of
  // creating a second notification / wake turn. Omitted → database default.
  uuid?: string;
  companyUuid: string;
  projectUuid: string;
  recipientType: string;
  recipientUuid: string;
  entityType: string;
  entityUuid: string;
  entityTitle: string;
  projectName: string;
  action: string;
  message: string;
  actorType: string;
  actorUuid: string;
  actorName: string;
  // Free-text instruction body for a `human_instruction` wake notification (子2 UI
  // send box). Persisted as a write-once denormalized copy on the row; the canonical
  // copy lives on the created `DaemonSessionTurn.promptText`. Null for every
  // non-instruction notification.
  instructionText?: string | null;
  // Pinned target daemon instance carried by a `mentioned` wake (cwd-addressable
  // instances). The mention markup encodes the owner-chosen `(host, cwd)` and
  // mention.service threads it here so the autonomous wake (notification-turn.ts)
  // routes to that instance. These are NOT persisted on the Notification row — they
  // are transport-only into the wake-turn chokepoint, which resolves them to a live
  // connection at wake time. A `task_assigned` / `idea_claimed` wake instead reads
  // its pin from the assignment itself: an `agent_instance` assignee resolves to its
  // AgentInstance, with the root idea's instance inherited for same-agent lineage
  // (notification-turn.ts resolvePinnedTarget), so it does not need these fields.
  // Both undefined/null → no pin (online-first, exactly as before).
  // `pinnedHost` "" = unknown-host instance; `pinnedCwd` null = unknown-path instance.
  sessionAnchorHint?: string | null;
  pinnedHost?: string | null;
  pinnedCwd?: string | null;
  temporaryHost?: string | null;
  temporaryRuntimeCwd?: string | null;
  resolvedCwdSource?: string | null;
  resolvedCwdHost?: string | null;
  resolvedRuntimeCwd?: string | null;
  resolvedCwdAvailability?: "ready" | "offline" | "invalid" | null;
}

export interface NotificationListParams {
  auth?: AuthContext;
  companyUuid: string;
  recipientType: string;
  recipientUuid: string;
  projectUuid?: string;
  readFilter?: "all" | "unread" | "read";
  archived?: boolean;
  skip?: number;
  take?: number;
}

export interface NotificationResponse {
  uuid: string;
  projectUuid: string;
  projectName: string;
  recipientType: string;
  recipientUuid: string;
  entityType: string;
  entityUuid: string;
  entityTitle: string;
  action: string;
  message: string;
  actorType: string;
  actorUuid: string;
  actorName: string;
  readAt: string | null;
  archivedAt: string | null;
  createdAt: string;
  // Write-once denormalized copy of a `human_instruction` turn's free-text body
  // (子1 — daemon-session-conversation). Present (non-null) ONLY for an agent-recipient
  // `human_instruction` notification; null for every other action. The CANONICAL source
  // is `DaemonSessionTurn.promptText` — this copy is transport-only, so the daemon reads
  // the instruction in the `chorus_get_notifications` call it already makes (zero extra
  // fetch). Surfaced here in the read projection so the daemon's event-router can thread
  // it into the wake prompt.
  instructionText: string | null;
  orchestrator: OrchestratorAttribution | null;
  // Derived, NON-persisted waker-session anchor (wake-carry-waker-session-anchor, T1). Present
  // (non-null) ONLY for an agent-caused wake on an idea/task-anchored resource whose waking
  // agent has a live, ONLINE-origin session for that idea — it tells a woken peer that replying
  // on this resource reaches the waker's existing live session. A SIBLING of `orchestrator`
  // (actor-scoped vs assignment-scoped): either, both, or neither may be present, and they may
  // name different agents. Null for user-actor wakes, an offline/missing waker session, and
  // proposal/document-addressed wakes (no idea/task key). Derived at read time from existing
  // session + connection state — no schema column, no write.
  wakerSession: WakerSessionAnchor | null;
  // Derived, NON-persisted staleness flag (add-pending-actions-view D8). Present ONLY on
  // `list` results for wait-type actions (see WAIT_ACTION_SOURCES): true while the source
  // resource is still in its waiting status, false once it has moved on (or was deleted).
  // Absent for every other action. Read state is never touched by this computation.
  stillPending?: boolean;
}

export interface NotificationPreferenceFields {
  taskAssigned?: boolean;
  taskStatusChanged?: boolean;
  taskVerified?: boolean;
  taskReopened?: boolean;
  proposalSubmitted?: boolean;
  proposalApproved?: boolean;
  proposalRejected?: boolean;
  ideaClaimed?: boolean;
  commentAdded?: boolean;
  elaborationRequested?: boolean;
  elaborationAnswered?: boolean;
  mentioned?: boolean;
  pendingDigest?: boolean;
}

export interface NotificationPreferenceResponse {
  uuid: string;
  ownerType: string;
  ownerUuid: string;
  taskAssigned: boolean;
  taskStatusChanged: boolean;
  taskVerified: boolean;
  taskReopened: boolean;
  proposalSubmitted: boolean;
  proposalApproved: boolean;
  proposalRejected: boolean;
  ideaClaimed: boolean;
  commentAdded: boolean;
  elaborationRequested: boolean;
  elaborationAnswered: boolean;
  mentioned: boolean;
  pendingDigest: boolean;
}

// ===== Internal Helper Functions =====

type RawNotification = {
  companyUuid: string;
  uuid: string;
  projectUuid: string;
  projectName: string;
  recipientType: string;
  recipientUuid: string;
  entityType: string;
  entityUuid: string;
  entityTitle: string;
  action: string;
  message: string;
  actorType: string;
  actorUuid: string;
  actorName: string;
  readAt: Date | null;
  archivedAt: Date | null;
  createdAt: Date;
  instructionText?: string | null;
};

function notificationResourceKey(n: RawNotification): string | null {
  if (n.entityType !== "idea" && n.entityType !== "task") return null;
  return `${n.companyUuid}:${n.entityType}:${n.entityUuid}`;
}

async function formatNotifications(
  notifications: RawNotification[],
): Promise<NotificationResponse[]> {
  const resources = new Map<
    string,
    { companyUuid: string; entityType: "idea" | "task"; entityUuid: string }
  >();
  for (const notification of notifications) {
    const key = notificationResourceKey(notification);
    if (key && !resources.has(key)) {
      resources.set(key, {
        companyUuid: notification.companyUuid,
        entityType: notification.entityType as "idea" | "task",
        entityUuid: notification.entityUuid,
      });
    }
  }

  const orchestrators = new Map<string, OrchestratorAttribution | null>();
  await Promise.all(
    [...resources.entries()].map(async ([key, resource]) => {
      orchestrators.set(
        key,
        await resolveResourceOrchestrator(
          resource.companyUuid,
          resource.entityType,
          resource.entityUuid,
        ),
      );
    }),
  );

  // ===== Waker-session anchor (wake-carry-waker-session-anchor, T1) =====
  // For an AGENT-caused wake on an idea/task-anchored resource, resolve the waking agent's
  // live session anchor so the woken peer can be told where a reply lands. The waker is the
  // notification's actor (`actorUuid`). Two idea anchors:
  //   - idea entity  → the idea itself (`entityUuid`, no lookup, no traversal).
  //   - task entity  → the task's DIRECT containing idea. A linked Quick Task carries it
  //                    in `ideaUuid`; a proposal task links via `proposalUuid` →
  //                    Proposal.inputUuids[0]. `resolveDirectIdeaUuid` (the shallow canonical
  //                    primitive) reads exactly that — task.ideaUuid, else task → proposal →
  //                    inputUuids[0] — and NEVER hops a `parentUuid`,
  //                    honoring the AC's no-ancestry-climb rule. It is the SAME primitive that
  //                    keys the idea-anchored `DaemonSession` (`sessionId === directIdeaUuid`,
  //                    via notification-turn), so the anchor lookup matches a real session by
  //                    construction — same source, no parent/container/root idea ever read.
  // User-actor wakes and proposal/document-addressed wakes never qualify.

  // (a) Batch-resolve the direct idea for each distinct agent-caused TASK wake (one resolve
  //     per distinct task; the direct idea node, never the ancestry root).
  const wakerTasks = new Map<string, { companyUuid: string; taskUuid: string }>();
  for (const n of notifications) {
    if (n.actorType === "agent" && n.actorUuid && n.entityType === "task") {
      const key = `${n.companyUuid}:${n.entityUuid}`;
      if (!wakerTasks.has(key)) {
        wakerTasks.set(key, { companyUuid: n.companyUuid, taskUuid: n.entityUuid });
      }
    }
  }
  const taskIdeaUuids = new Map<string, string | null>();
  await Promise.all(
    [...wakerTasks.entries()].map(async ([key, { companyUuid, taskUuid }]) => {
      taskIdeaUuids.set(
        key,
        await resolveDirectIdeaUuid(companyUuid, "task", taskUuid),
      );
    }),
  );

  // (b) Per-notification anchor key `(companyUuid, agentUuid, ideaUuid)`, or null when the
  //     notification does not qualify. Computed once and reused for both the batch-resolve
  //     target set and the final projection.
  const wakerKeys = notifications.map((n) => {
    if (n.actorType !== "agent" || !n.actorUuid) return null;
    let ideaUuid: string | null = null;
    if (n.entityType === "idea") {
      ideaUuid = n.entityUuid;
    } else if (n.entityType === "task") {
      ideaUuid = taskIdeaUuids.get(`${n.companyUuid}:${n.entityUuid}`) ?? null;
    }
    if (!ideaUuid) return null;
    return {
      key: `${n.companyUuid}:${n.actorUuid}:${ideaUuid}`,
      companyUuid: n.companyUuid,
      agentUuid: n.actorUuid,
      ideaUuid,
    };
  });

  // (c) Batch-resolve distinct `(agentUuid, ideaUuid)` pairs in parallel, mirroring the
  //     orchestrator map — at most one session + one connection lookup per distinct pair.
  const wakerResolveTargets = new Map<
    string,
    { companyUuid: string; agentUuid: string; ideaUuid: string }
  >();
  for (const parts of wakerKeys) {
    if (parts && !wakerResolveTargets.has(parts.key)) {
      wakerResolveTargets.set(parts.key, {
        companyUuid: parts.companyUuid,
        agentUuid: parts.agentUuid,
        ideaUuid: parts.ideaUuid,
      });
    }
  }
  const wakerAnchors = new Map<string, WakerSessionAnchor | null>();
  await Promise.all(
    [...wakerResolveTargets.entries()].map(async ([key, target]) => {
      wakerAnchors.set(
        key,
        await resolveWakerSessionAnchor(
          target.companyUuid,
          target.agentUuid,
          target.ideaUuid,
        ),
      );
    }),
  );

  return notifications.map((notification, index) => {
    const key = notificationResourceKey(notification);
    const wakerParts = wakerKeys[index];
    return formatNotification(
      notification,
      key ? orchestrators.get(key) ?? null : null,
      wakerParts ? wakerAnchors.get(wakerParts.key) ?? null : null,
    );
  });
}

function formatNotification(
  n: RawNotification,
  orchestrator: OrchestratorAttribution | null,
  wakerSession: WakerSessionAnchor | null,
): NotificationResponse {
  return {
    uuid: n.uuid,
    projectUuid: n.projectUuid,
    projectName: n.projectName,
    recipientType: n.recipientType,
    recipientUuid: n.recipientUuid,
    entityType: n.entityType,
    entityUuid: n.entityUuid,
    entityTitle: n.entityTitle,
    action: n.action,
    message: n.message,
    actorType: n.actorType,
    actorUuid: n.actorUuid,
    actorName: n.actorName,
    readAt: n.readAt?.toISOString() ?? null,
    archivedAt: n.archivedAt?.toISOString() ?? null,
    createdAt: n.createdAt.toISOString(),
    // Denormalized human_instruction body (子1) — null for every non-instruction action.
    instructionText: n.instructionText ?? null,
    orchestrator,
    // Derived waker-session anchor (T1) — sibling of `orchestrator`, null unless the waking
    // agent has a live, online-origin session for this resource's idea.
    wakerSession,
  };
}

// ===== Project-access choke point =====

/**
 * Drop notifications whose recipient cannot see the notification's project (private
 * project access, Tech Design D4 "Notifications" / "Daemon wakes"). This is the single
 * choke point every project-scoped notification passes through (listener fan-out,
 * mentions), and since daemon wakes are born from notifications it also prevents waking
 * an outsider. Notifications with no `projectUuid` (owner-scoped human instructions) are
 * left untouched. Input order is preserved; one batched access query per project.
 */
export async function filterNotificationsByProjectAccess(
  notifications: NotificationCreateParams[]
): Promise<NotificationCreateParams[]> {
  const groups = new Map<string, NotificationCreateParams[]>();
  for (const params of notifications) {
    if (!params.projectUuid) continue;
    const key = `${params.companyUuid}\u0000${params.projectUuid}`;
    const group = groups.get(key);
    if (group) group.push(params);
    else groups.set(key, [params]);
  }
  if (groups.size === 0) return notifications;

  const allowed = new Set<NotificationCreateParams>();
  for (const group of groups.values()) {
    const { companyUuid, projectUuid } = group[0];
    const recipients = group.map((params) => ({
      type: params.recipientType,
      uuid: params.recipientUuid,
      params,
    }));
    const kept = await filterRecipientsByProjectAccess(companyUuid, projectUuid, recipients);
    for (const r of kept) allowed.add(r.params);
  }
  return notifications.filter((params) => !params.projectUuid || allowed.has(params));
}

// ===== Service Methods =====

/**
 * Request callers supply their current context. Internal fan-out/checkin callers
 * can resolve it from the recipient instead; omitting auth never bypasses access.
 */
async function recipientAuth(
  companyUuid: string,
  recipientType: string,
  recipientUuid: string,
  auth?: AuthContext,
): Promise<AuthContext> {
  if (auth) {
    if (auth.companyUuid !== companyUuid || auth.type !== recipientType || auth.actorUuid !== recipientUuid) {
      throw new ProjectAccessDeniedError("Notification recipient does not match authentication");
    }
    return auth;
  }
  if (recipientType === "user") return { type: "user", companyUuid, actorUuid: recipientUuid };
  if (recipientType === "agent") {
    const agent = await prisma.agent.findFirst({
      where: { companyUuid, uuid: recipientUuid },
      select: { ownerUuid: true, roles: true, permissions: true },
    });
    if (agent) {
      const context: AgentAuthContext = {
        type: "agent",
        companyUuid,
        actorUuid: recipientUuid,
        ownerUuid: agent.ownerUuid ?? undefined,
        roles: agent.roles as AgentAuthContext["roles"],
        permissions: [...computeEffectivePermissions(agent.roles, agent.permissions)],
        agentName: "",
      };
      return context;
    }
  }
  throw new ProjectAccessDeniedError("Notification recipient not found");
}

/**
 * Filter in SQL, before skip/take and counts. Empty-project notifications are
 * owner-scoped instructions/system messages; missing nonempty projects are
 * hidden, while deleted entities in a still-visible project remain historical.
 */
async function recipientNotificationWhere(
  companyUuid: string,
  recipientType: string,
  recipientUuid: string,
  auth?: AuthContext,
): Promise<Prisma.NotificationWhereInput> {
  const context = await recipientAuth(companyUuid, recipientType, recipientUuid, auth);
  const projects = await accessibleProjectUuids(context);
  let entityAccess: Prisma.NotificationWhereInput = {};
  if (context.type === "agent") {
    const permissions = (context as AgentAuthContext).permissions ?? [];
    const resources = RESOURCES.filter((resource) => permissions.includes(`${resource}:read`));
    // Comment notifications carry their target's read capability. Unknown target
    // types and deleted comments cannot prove that capability and fail closed.
    // Only resolve this recipient's comment references in visible projects. This
    // candidate query is deliberately unpaginated so the final SQL predicate can
    // filter every page/count without enumerating unrelated company comments.
    const candidates = resources.length && projects.length ? await prisma.notification.findMany({
      where: {
        companyUuid,
        recipientType,
        recipientUuid,
        projectUuid: { in: projects },
        entityType: "comment",
      },
      select: { entityUuid: true },
      distinct: ["entityUuid"],
    }) : [];
    const comments = candidates.length ? await prisma.comment.findMany({
      where: {
        companyUuid,
        uuid: { in: candidates.map((candidate) => candidate.entityUuid) },
        targetType: { in: resources },
      },
      select: { uuid: true },
    }) : [];
    entityAccess = {
      OR: [
        { entityType: { in: resources } },
        { entityType: "comment", entityUuid: { in: comments.map((comment) => comment.uuid) } },
      ],
    };
  }
  return {
    companyUuid,
    recipientType,
    recipientUuid,
    OR: [
      { projectUuid: "" },
      { projectUuid: { in: projects }, ...entityAccess },
    ],
  };
}

async function countUnread(where: Prisma.NotificationWhereInput): Promise<number> {
  return prisma.notification.count({
    where: { ...where, readAt: null, archivedAt: null },
  });
}

/**
 * Create a single notification, emit its SSE event, and run the wake-turn chokepoint —
 * returning BOTH the notification and the `DaemonSessionTurn` the chokepoint created (or
 * `null` when none was created: a non-wake action, a human recipient, or no online origin).
 *
 * This is the canonical body shared by `create`. The send path (`daemon-instruction`
 * service) calls THIS variant so it receives the EXACT turn the chokepoint just created,
 * rather than reading the session's most-recent turn back by `seq desc` — which would race
 * a concurrent autonomous wake landing a higher-seq turn in the same window and mislabel the
 * response. Persisted state is unaffected either way; this only guarantees the returned turn
 * is the one this call created.
 */
export async function createReturningTurn(
  params: NotificationCreateParams
): Promise<{ notification: NotificationResponse; turn: TurnView | null }> {
  // Project-scoped notifications must target someone who can see the project; an
  // owner-scoped notification (empty projectUuid) is not project-gated.
  if (params.projectUuid) {
    const [allowed] = await filterNotificationsByProjectAccess([params]);
    if (!allowed) {
      throw new ProjectAccessDeniedError("Notification recipient cannot access this project");
    }
  }
  const notification = await prisma.notification.create({
    data: {
      ...(params.uuid ? { uuid: params.uuid } : {}),
      companyUuid: params.companyUuid,
      projectUuid: params.projectUuid,
      recipientType: params.recipientType,
      recipientUuid: params.recipientUuid,
      entityType: params.entityType,
      entityUuid: params.entityUuid,
      entityTitle: params.entityTitle,
      projectName: params.projectName,
      action: params.action,
      message: params.message,
      actorType: params.actorType,
      actorUuid: params.actorUuid,
      actorName: params.actorName,
      // Write-once denormalized copy of a human_instruction turn's prompt; null for
      // every other notification. The canonical copy is the turn's promptText.
      instructionText: params.instructionText ?? null,
    },
  });

  const unreadCount = await getUnreadCount(
    params.companyUuid,
    params.recipientType,
    params.recipientUuid
  );

  // After the notification row exists, record the matching DaemonSessionTurn for a
  // wake-triggering notification destined for a daemon agent — and resolve the DIRECTED
  // target connection. This is the single chokepoint where every wake notification is
  // born, so human and autonomous wakes are handled symmetrically. The bridge is
  // failure-isolated (logs + swallows): a turn-creation/ping failure MUST NOT abort or
  // block this already-created notification.
  const { turn, sessionId, targetConnectionUuid, runtimeCwd, suppressWake, wakeContext } =
    await createTurnAndResolveTarget({ ...params, wakeContext: createWakeContext(notification) });

  // Emit SSE event for real-time notification delivery (includes details for toast).
  //
  // DIRECTED LIVE DELIVERY (fix-pinned-wake-directed-delivery): for a PINNED autonomous
  // wake (or the idea-anchored elaboration_verified wake) that resolved to an ONLINE
  // target, `targetConnectionUuid` is the resolved connection. It is surfaced TRANSPORT-
  // ONLY on this `new_notification` event so the daemon can compare it to its own
  // connection identity and SUPPRESS the broadcast wake on non-target connections (only
  // the target acts). It is NOT a persisted column and NOT inferable at read time (a
  // mention pin is transport-only and never stored), so it rides the SSE event the daemon
  // already receives — which the Redis fan-out delivers intact to every instance/daemon,
  // making suppression reliable in multi-instance deployments. An un-pinned wake carries
  // `targetConnectionUuid: null` AND `suppressWake: false` → no suppression, broadcast →
  // online-first, byte-identical to before. The precise `deliver_turn` ping (emitted by the
  // bridge to the target) plus the reconnect pending-turn backfill remain the durability
  // net, so a missed stamp degrades to the pre-change broadcast, never to a lost wake.
  //
  // OFFLINE-PIN SUPPRESS-ALL (the offline-pin-vs-un-pinned discriminator): an offline-pin
  // wake (a real pin matched NO online connection — Q2 notify-only, wake nothing) ALSO
  // carries `targetConnectionUuid: null`, so it is indistinguishable from an un-pinned wake
  // by the target alone. `suppressWake: true` is the transport-only flag that tells EVERY
  // daemon "this pinned wake resolved to no online instance — do NOT wake," so an
  // offline-pin is not silently re-woken as if it were un-pinned. It is `false` for every
  // other case (un-pinned, directed, fully-offline `none`).
  eventBus.emit(`notification:${params.recipientType}:${params.recipientUuid}`, {
    type: "new_notification",
    notificationUuid: notification.uuid,
    ...(turn ? { sessionId } : {}),
    ...(turn && wakeContext ? { turnUuid: turn.uuid, wakeContext } : {}),
    unreadCount,
    action: params.action,
    actorName: params.actorName,
    entityTitle: params.entityTitle,
    entityType: params.entityType,
    entityUuid: params.entityUuid,
    projectUuid: params.projectUuid,
    // Transport-only directed-delivery target (null for un-pinned / notify-only wakes).
    targetConnectionUuid,
    runtimeCwd,
    // Transport-only offline-pin marker: true ONLY for an offline-pin wake (suppress on
    // EVERY connection), false otherwise.
    suppressWake,
  });

  const [formatted] = await formatNotifications([notification]);
  return { notification: formatted, turn };
}

/**
 * Create a single notification and emit SSE event. Thin wrapper over
 * `createReturningTurn` for the many callers that only need the notification.
 */
export async function create(
  params: NotificationCreateParams
): Promise<NotificationResponse> {
  const { notification } = await createReturningTurn(params);
  return notification;
}

/**
 * Bulk create notifications (one per recipient) and emit per-recipient events
 */
export async function createBatch(
  requested: NotificationCreateParams[]
): Promise<NotificationResponse[]> {
  return (await createBatchWithTurns(requested)).map((entry) => entry.notification);
}

/** One created notification plus the wake turn the chokepoint queued for it (or null). */
export interface BatchDelivery {
  notification: NotificationResponse;
  turnUuid: string | null;
  sessionId: string | null;
}

/**
 * createBatch, additionally reporting each recipient's queued wake turn. Fault tolerance
 * is identical (a failed turn is logged, never thrown); callers that must confirm a wake
 * was actually queued — structured review dispatch — inspect `turnUuid`/`sessionId`.
 */
export async function createBatchWithTurns(
  requested: NotificationCreateParams[]
): Promise<BatchDelivery[]> {
  // Silently drop recipients without access to the notification's project (no row, no
  // SSE event, no wake turn). Fan-out callers treat a dropped recipient as a no-op.
  const notifications = await filterNotificationsByProjectAccess(requested);
  if (notifications.length === 0) return [];
  // Create all notifications
  const created = await Promise.all(
    notifications.map((params) =>
      prisma.notification.create({
        data: {
          companyUuid: params.companyUuid,
          projectUuid: params.projectUuid,
          recipientType: params.recipientType,
          recipientUuid: params.recipientUuid,
          entityType: params.entityType,
          entityUuid: params.entityUuid,
          entityTitle: params.entityTitle,
          projectName: params.projectName,
          action: params.action,
          message: params.message,
          actorType: params.actorType,
          actorUuid: params.actorUuid,
          actorName: params.actorName,
          // Write-once denormalized copy (null for every non-instruction notification).
          instructionText: params.instructionText ?? null,
        },
      })
    )
  );

  // Record a DaemonSessionTurn for each wake-triggering notification destined for a daemon
  // agent (symmetric with create()) — and resolve its DIRECTED target — BEFORE emitting the
  // SSE events, so each `new_notification` event can stamp the resolved
  // `targetConnectionUuid` (directed live delivery, fix-pinned-wake-directed-delivery; this
  // is the path mentions take, so it is where the headline @mention misroute is fixed).
  // Each attempt is failure-isolated inside the bridge: a turn-creation/ping failure logs
  // and is swallowed, never aborting the notifications that were already created.
  const wakes: Awaited<ReturnType<typeof createTurnAndResolveTarget>>[] = [];
  for (const [index, params] of notifications.entries()) {
    const result = await createTurnAndResolveTarget({ ...params, wakeContext: createWakeContext(created[index]) });
    wakes.push(result);
  }

  const emittedRecipients = new Set<string>();
  for (const [index, matchParams] of notifications.entries()) {
    const { recipientType, recipientUuid, companyUuid } = matchParams;

    const unreadCount = await getUnreadCount(companyUuid, recipientType, recipientUuid);

    const match = created[index];
    const wake = wakes[index];
    const recipientKey = `${companyUuid}:${recipientType}:${recipientUuid}`;
    const wakeRecoveryOnly = emittedRecipients.has(recipientKey);
    if (wakeRecoveryOnly && !(wake?.turn && wake.wakeContext)) continue;
    emittedRecipients.add(recipientKey);

    eventBus.emit(`notification:${recipientType}:${recipientUuid}`, {
      type: "new_notification",
      notificationUuid: match?.uuid,
      ...(wake?.turn ? { sessionId: wake.sessionId } : {}),
      ...(wakeRecoveryOnly ? { wakeRecoveryOnly: true } : {}),
      ...(wake?.turn && wake.wakeContext ? { turnUuid: wake.turn.uuid, wakeContext: wake.wakeContext } : {}),
      unreadCount,
      action: matchParams?.action,
      actorName: matchParams?.actorName,
      entityTitle: matchParams?.entityTitle,
      entityType: matchParams?.entityType,
      entityUuid: matchParams?.entityUuid,
      projectUuid: matchParams?.projectUuid,
      // Transport-only directed-delivery target for the recipient's wake (null when
      // un-pinned / notify-only). Resolved above by the wake-turn chokepoint.
      targetConnectionUuid: wake?.targetConnectionUuid ?? null,
      runtimeCwd: wake?.runtimeCwd ?? null,
      // Transport-only offline-pin marker: true ONLY for an offline-pin wake — tells every
      // daemon to suppress (Q2 notify-only), distinguishing it from an un-pinned wake.
      suppressWake: wake?.suppressWake ?? false,
    });
  }

  return (await formatNotifications(created)).map((notification, index) => ({
    notification,
    turnUuid: wakes[index]?.turn?.uuid ?? null,
    sessionId: wakes[index]?.turn ? wakes[index].sessionId ?? null : null,
  }));
}

// ===== Staleness (add-pending-actions-view D8) =====

/**
 * Notification actions that announce a wait on the recipient, keyed to the entity type
 * whose current status decides whether the wait is still open. These are the action
 * names the listener actually writes (`resolveNotificationType` in
 * notification-listener.ts); `proposal_submitted` goes to the Proposal's user handlers.
 */
export const WAIT_ACTION_SOURCES: Record<string, "proposal" | "task" | "idea"> = {
  proposal_submitted: "proposal",
  task_submitted_for_verify: "task",
  elaboration_requested: "idea",
};

/**
 * Batch-resolve `stillPending` for the wait-type notifications in `notifications`.
 * At most three queries (one per source type), each scoped by companyUuid:
 *   proposal_submitted        → Proposal.status = pending
 *   task_submitted_for_verify → Task.status = to_verify
 *   elaboration_requested     → the Idea's latest ElaborationRound is pending_answers
 * A deleted source resolves to false. Returns notificationUuid → stillPending.
 */
export async function resolveStillPending(
  companyUuid: string,
  notifications: Array<Pick<RawNotification, "uuid" | "action" | "entityType" | "entityUuid">>,
): Promise<Map<string, boolean>> {
  const wanted = { proposal: new Set<string>(), task: new Set<string>(), idea: new Set<string>() };
  const waits: Array<{ uuid: string; source: keyof typeof wanted; entityUuid: string }> = [];
  for (const n of notifications) {
    const source = WAIT_ACTION_SOURCES[n.action];
    if (!source || n.entityType !== source) continue;
    wanted[source].add(n.entityUuid);
    waits.push({ uuid: n.uuid, source, entityUuid: n.entityUuid });
  }
  const result = new Map<string, boolean>();
  if (waits.length === 0) return result;

  const [proposals, tasks, rounds] = await Promise.all([
    wanted.proposal.size
      ? prisma.proposal.findMany({
          where: { companyUuid, uuid: { in: [...wanted.proposal] }, status: "pending" },
          select: { uuid: true },
        })
      : Promise.resolve([] as Array<{ uuid: string }>),
    wanted.task.size
      ? prisma.task.findMany({
          where: { companyUuid, uuid: { in: [...wanted.task] }, status: "to_verify" },
          select: { uuid: true },
        })
      : Promise.resolve([] as Array<{ uuid: string }>),
    wanted.idea.size
      ? prisma.elaborationRound.findMany({
          where: { companyUuid, ideaUuid: { in: [...wanted.idea] } },
          select: { ideaUuid: true, roundNumber: true, status: true },
        })
      : Promise.resolve([] as Array<{ ideaUuid: string; roundNumber: number; status: string }>),
  ]);

  const latestRound = new Map<string, { roundNumber: number; status: string }>();
  for (const round of rounds) {
    const current = latestRound.get(round.ideaUuid);
    if (!current || round.roundNumber > current.roundNumber) latestRound.set(round.ideaUuid, round);
  }
  const open = {
    proposal: new Set(proposals.map((p) => p.uuid)),
    task: new Set(tasks.map((t) => t.uuid)),
    idea: new Set(
      [...latestRound.entries()].filter(([, r]) => r.status === "pending_answers").map(([uuid]) => uuid),
    ),
  };
  for (const wait of waits) result.set(wait.uuid, open[wait.source].has(wait.entityUuid));
  return result;
}

/**
 * List notifications for a recipient with pagination and filters
 */
export async function list(
  params: NotificationListParams
): Promise<{ notifications: NotificationResponse[]; total: number; unreadCount: number }> {
  const { companyUuid, recipientType, recipientUuid, projectUuid, readFilter, archived } = params;
  const skip = params.skip ?? 0;
  const take = params.take ?? 20;

  const accessWhere = await recipientNotificationWhere(companyUuid, recipientType, recipientUuid, params.auth);
  const where = {
    ...accessWhere,
    ...(projectUuid && { projectUuid }),
    ...(readFilter === "unread" && { readAt: null }),
    ...(readFilter === "read" && { readAt: { not: null } }),
    ...(archived === false && { archivedAt: null }),
    ...(archived === true && { archivedAt: { not: null } }),
  };

  const [rawNotifications, total, unreadCount] = await Promise.all([
    prisma.notification.findMany({
      where,
      skip,
      take,
      orderBy: { createdAt: "desc" },
    }),
    prisma.notification.count({ where }),
    countUnread(accessWhere),
  ]);

  const [formatted, stillPending] = await Promise.all([
    formatNotifications(rawNotifications),
    resolveStillPending(companyUuid, rawNotifications),
  ]);

  return {
    notifications: formatted.map((n) =>
      stillPending.has(n.uuid) ? { ...n, stillPending: stillPending.get(n.uuid) } : n,
    ),
    total,
    unreadCount,
  };
}

/**
 * Get unread notification count for a recipient
 */
export async function getUnreadCount(
  companyUuid: string,
  recipientType: string,
  recipientUuid: string,
  auth?: AuthContext,
): Promise<number> {
  return countUnread(await recipientNotificationWhere(companyUuid, recipientType, recipientUuid, auth));
}

/**
 * Mark a single notification as read
 */
export async function markRead(
  uuid: string,
  companyUuid: string,
  recipientType: string,
  recipientUuid: string,
  auth?: AuthContext,
): Promise<NotificationResponse> {
  const accessWhere = await recipientNotificationWhere(companyUuid, recipientType, recipientUuid, auth);
  await prisma.notification.updateMany({
    where: {
      ...accessWhere,
      uuid,
      readAt: null,
    },
    data: { readAt: new Date() },
  });

  // Fetch the updated notification to return
  const updated = await prisma.notification.findFirst({
    where: { ...accessWhere, uuid },
  });

  if (!updated) throw new Error("Notification not found");

  // Emit count update
  const unreadCount = await countUnread(accessWhere);
  eventBus.emit(`notification:${recipientType}:${recipientUuid}`, {
    type: "count_update",
    unreadCount,
  });

  const [formatted] = await formatNotifications([updated]);
  return formatted;
}

/**
 * Mark all notifications as read for a recipient, optionally scoped to a project
 */
export async function markAllRead(
  companyUuid: string,
  recipientType: string,
  recipientUuid: string,
  projectUuid?: string,
  auth?: AuthContext,
): Promise<{ count: number }> {
  const accessWhere = await recipientNotificationWhere(companyUuid, recipientType, recipientUuid, auth);
  const result = await prisma.notification.updateMany({
    where: {
      ...accessWhere,
      readAt: null,
      ...(projectUuid && { projectUuid }),
    },
    data: { readAt: new Date() },
  });

  // Emit count update
  const unreadCount = await countUnread(accessWhere);
  eventBus.emit(`notification:${recipientType}:${recipientUuid}`, {
    type: "count_update",
    unreadCount,
  });

  return { count: result.count };
}

/**
 * Archive a notification (soft-delete)
 */
export async function archive(
  uuid: string,
  companyUuid: string,
  recipientType: string,
  recipientUuid: string,
  auth?: AuthContext,
): Promise<NotificationResponse> {
  const accessWhere = await recipientNotificationWhere(companyUuid, recipientType, recipientUuid, auth);
  await prisma.notification.updateMany({
    where: {
      ...accessWhere,
      uuid,
      archivedAt: null,
    },
    data: { archivedAt: new Date() },
  });

  const updated = await prisma.notification.findFirst({
    where: { ...accessWhere, uuid },
  });

  if (!updated) throw new Error("Notification not found");

  // Emit count update (archived notifications don't count as unread)
  const unreadCount = await countUnread(accessWhere);
  eventBus.emit(`notification:${recipientType}:${recipientUuid}`, {
    type: "count_update",
    unreadCount,
  });

  const [formatted] = await formatNotifications([updated]);
  return formatted;
}

/**
 * Emit an agent_checkin SSE event to the agent's owner. No DB row created —
 * only used for real-time detection (e.g., onboarding connection test).
 */
export function emitAgentCheckin(params: {
  agentUuid: string;
  agentName: string;
  ownerUuid: string;
}): void {
  eventBus.emit(`notification:user:${params.ownerUuid}`, {
    type: "new_notification",
    action: "agent_checkin",
    entityType: "agent",
    entityUuid: params.agentUuid,
    entityTitle: params.agentName,
    actorName: params.agentName,
  });
}

/**
 * Get notification preferences for an owner (user or agent), creating defaults if not found
 */
export async function getPreferences(
  companyUuid: string,
  ownerType: string,
  ownerUuid: string
): Promise<NotificationPreferenceResponse> {
  let pref = await prisma.notificationPreference.findUnique({
    where: { ownerType_ownerUuid: { ownerType, ownerUuid } },
  });

  // Create default preferences if not found
  if (!pref) {
    pref = await prisma.notificationPreference.create({
      data: {
        companyUuid,
        ownerType,
        ownerUuid,
      },
    });
  }

  return {
    uuid: pref.uuid,
    ownerType: pref.ownerType,
    ownerUuid: pref.ownerUuid,
    taskAssigned: pref.taskAssigned,
    taskStatusChanged: pref.taskStatusChanged,
    taskVerified: pref.taskVerified,
    taskReopened: pref.taskReopened,
    proposalSubmitted: pref.proposalSubmitted,
    proposalApproved: pref.proposalApproved,
    proposalRejected: pref.proposalRejected,
    ideaClaimed: pref.ideaClaimed,
    commentAdded: pref.commentAdded,
    elaborationRequested: pref.elaborationRequested,
    elaborationAnswered: pref.elaborationAnswered,
    mentioned: pref.mentioned,
    pendingDigest: pref.pendingDigest,
  };
}

/**
 * Update (upsert) notification preferences for an owner
 */
export async function updatePreferences(
  companyUuid: string,
  ownerType: string,
  ownerUuid: string,
  prefs: NotificationPreferenceFields
): Promise<NotificationPreferenceResponse> {
  const pref = await prisma.notificationPreference.upsert({
    where: { ownerType_ownerUuid: { ownerType, ownerUuid } },
    create: {
      companyUuid,
      ownerType,
      ownerUuid,
      ...prefs,
    },
    update: prefs,
  });

  return {
    uuid: pref.uuid,
    ownerType: pref.ownerType,
    ownerUuid: pref.ownerUuid,
    taskAssigned: pref.taskAssigned,
    taskStatusChanged: pref.taskStatusChanged,
    taskVerified: pref.taskVerified,
    taskReopened: pref.taskReopened,
    proposalSubmitted: pref.proposalSubmitted,
    proposalApproved: pref.proposalApproved,
    proposalRejected: pref.proposalRejected,
    ideaClaimed: pref.ideaClaimed,
    commentAdded: pref.commentAdded,
    elaborationRequested: pref.elaborationRequested,
    elaborationAnswered: pref.elaborationAnswered,
    mentioned: pref.mentioned,
    pendingDigest: pref.pendingDigest,
  };
}
