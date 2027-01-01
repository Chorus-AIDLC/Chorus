// src/services/lineage.service.ts
// Server-side "entity → root idea" resolution. Single source of truth for
// attributing any entity (task / document / proposal / idea) up the Chorus
// lineage to the topmost idea of its forest. This replaces the daemon's
// client-side multi-hop walk (cli/lineage.mjs): the daemon resolves each
// notification by calling the standalone REST endpoint
// GET /api/entities/{type}/{uuid}/root-idea, which delegates here.
//
// The result also carries `directIdeaUuid` — the FIRST idea node on the lineage
// (the entity's directly-attached idea, vs. `rootIdeaUuid` = the topmost). The CLI
// daemon anchors its Claude `--session-id` on the direct idea.
//
// Data model (prisma/schema.prisma):
//   • Task.proposalUuid      String?  (nullable; quick tasks have none)
//   • Task.ideaUuid          String?  (direct Idea link — Quick Tasks only; mutually
//                                       exclusive with proposalUuid)
//   • Document.proposalUuid  String?  (nullable; standalone docs have none)
//   • Proposal.inputType     String   ("idea" | "document")
//   • Proposal.inputUuids    Json     (string[]; for inputType="idea" these are idea uuids)
//   • Idea.parentUuid        String?  (single-parent forest edge)
//
// Every read goes through the raw `*ByUuid(companyUuid, uuid)` getters, which
// are `findFirst({ where: { uuid, companyUuid } })` — so the walk never crosses
// the company boundary. A missing entity (or one in another company) resolves to
// null/not_found, never a thrown error: "no idea ancestor" is a legitimate,
// successful outcome the daemon handles by falling back to a per-entity session.

import { getTaskByUuid } from "@/services/task.service";
import { getProposalByUuid } from "@/services/proposal.service";
import { getDocumentByUuid } from "@/services/document.service";
import { getIdeaByUuid } from "@/services/idea.service";

/** Entity kinds the resolver accepts as a starting point. */
export type LineageEntityType = "task" | "document" | "proposal" | "idea";

/** Why the resolution produced (or failed to produce) a root idea. */
export type ResolvedVia =
  | "root_idea" // entity is/resolved to an idea, walked to its root
  | "via_proposal" // task → proposal(inputType=idea) → idea → root
  | "via_task_idea" // quick task → task.ideaUuid (direct link) → idea → root
  | "via_document_proposal" // document → proposal(inputType=idea) → idea → root
  | "no_proposal" // task with neither proposalUuid nor ideaUuid (unlinked quick task)
  | "proposal_input_not_idea" // proposal's inputType !== "idea" (or no input ideas)
  | "standalone_document" // document with no proposalUuid
  | "not_found"; // entity uuid not found in this company

/** One hop on the resolved lineage path, ordered child (input entity) → root. */
export interface LineageNode {
  type: LineageEntityType;
  uuid: string;
  title: string | null;
}

export interface ResolveRootIdeaResult {
  /** Root idea uuid, or null when there is no idea ancestor (a success, not an error). */
  rootIdeaUuid: string | null;
  /**
   * Direct idea uuid — the FIRST idea node on `lineage` (child→root), i.e. the idea the
   * input entity attaches to directly: a linked Quick Task's `ideaUuid`, a
   * task/document's proposal input idea (`inputUuids[0]`), or, for an idea input, that idea itself (NOT its root). Null in the
   * same "no idea ancestor" cases as `rootIdeaUuid`. When `lineage` has exactly one idea
   * node, `directIdeaUuid === rootIdeaUuid`. Derived from the lineage already computed — no
   * extra query/traversal. The CLI daemon uses this as its Claude `--session-id` anchor.
   */
  directIdeaUuid: string | null;
  /** The resolved path, ordered from the input entity to the root idea. */
  lineage: LineageNode[];
  /** Explains the outcome so callers can log a clear attribution trail. */
  resolvedVia: ResolvedVia;
  /** True when a multi-idea proposal forced an inputUuids[0] choice. */
  ambiguous?: boolean;
  /** When ambiguous: the root idea uuid of each input idea (candidates[0] === rootIdeaUuid). */
  candidates?: string[];
}

/** Cycle / runaway guard for the parentUuid walk. Matches the client (cli/lineage.mjs). */
export const MAX_PARENT_HOPS = 50;

/**
 * Resolve an entity to the root idea of its lineage, server-side, in one call.
 *
 * @param companyUuid Tenant scope — every getter is scoped to this; no cross-company reads.
 * @param entityType  "task" | "document" | "proposal" | "idea".
 * @param entityUuid  The entity's uuid.
 */
export async function resolveRootIdea(
  companyUuid: string,
  entityType: LineageEntityType,
  entityUuid: string
): Promise<ResolveRootIdeaResult> {
  const result = await resolveRootIdeaInner(companyUuid, entityType, entityUuid);
  // Derive directIdeaUuid once, at the boundary, from the lineage the inner resolver
  // already built — the FIRST idea node (child→root). No extra query/traversal, and it
  // stays correct for every return path (including future ones) without per-branch edits.
  // When there is no idea node it is null, matching rootIdeaUuid's null cases; when there
  // is exactly one idea node it equals rootIdeaUuid.
  const directIdeaUuid = result.lineage.find((n) => n.type === "idea")?.uuid ?? null;
  return { ...result, directIdeaUuid };
}

/**
 * Resolve an entity's DIRECT idea anchor — the first idea node of its lineage — WITHOUT
 * walking parent/container idea ancestry. This is the canonical direct-idea primitive:
 * it keys the `DaemonSession` (`--session-id`, via notification-turn) AND derives the
 * waker-session anchor (via notification.service), so both stay same-source by
 * construction.
 *
 * Per spec `agent-orchestrator-handoff` (and task T1's acceptance criteria) this
 * resolution MUST read ONLY the resource's own idea anchor and MUST NOT climb
 * parent/container idea ancestry. It therefore reads at most one idea (the direct one,
 * for an existence check) and never a `parentUuid`:
 *   - `idea`      → itself (existence-checked)
 *   - `task`      → `task.ideaUuid` (direct link, existence-checked) when set; else
 *                   `task.proposalUuid` → the proposal's `inputUuids[0]` idea
 *   - `document`  → `doc.proposalUuid`  → the proposal's `inputUuids[0]` idea
 *   - `proposal`  → its own `inputUuids[0]` idea
 *
 * Returns null on any broken link (unlinked quick task / standalone document with no proposal,
 * a non-idea proposal input, an empty input list, a missing/cross-company entity) — the
 * same "no idea ancestor" successful-null outcome as `resolveRootIdea().directIdeaUuid`,
 * to which this is VALUE-identical while reading strictly fewer rows (no ancestry).
 * companyUuid-scoped via the same raw getters; a query failure propagates.
 */
export async function resolveDirectIdeaUuid(
  companyUuid: string,
  entityType: LineageEntityType,
  entityUuid: string
): Promise<string | null> {
  switch (entityType) {
    case "idea": {
      const idea = await getIdeaByUuid(companyUuid, entityUuid);
      return idea ? idea.uuid : null;
    }
    case "task": {
      const task = await getTaskByUuid(companyUuid, entityUuid);
      if (task?.ideaUuid) {
        const idea = await getIdeaByUuid(companyUuid, task.ideaUuid);
        return idea ? idea.uuid : null;
      }
      if (!task?.proposalUuid) return null;
      return directIdeaOfProposal(companyUuid, task.proposalUuid);
    }
    case "document": {
      const doc = await getDocumentByUuid(companyUuid, entityUuid);
      if (!doc?.proposalUuid) return null;
      return directIdeaOfProposal(companyUuid, doc.proposalUuid);
    }
    case "proposal":
      return directIdeaOfProposal(companyUuid, entityUuid);
    default:
      // Unreachable for typed callers; defensive for runtime (e.g. MCP input).
      return null;
  }
}

/**
 * The direct input idea of a proposal: `inputUuids[0]` when the proposal is idea-derived
 * and that idea exists in this company. Never reads the idea's ancestry (no `parentUuid`
 * hop) — mirrors `resolveFromProposal`'s FIRST idea node without the `walkToRoot` climb.
 */
async function directIdeaOfProposal(
  companyUuid: string,
  proposalUuid: string
): Promise<string | null> {
  const proposal = await getProposalByUuid(companyUuid, proposalUuid);
  const ideaUuid = proposal ? directIdeaUuidOfProposal(proposal) : null;
  if (!ideaUuid) return null;
  const idea = await getIdeaByUuid(companyUuid, ideaUuid);
  return idea ? idea.uuid : null;
}

/** A proposal's direct idea is its first input UUID when inputType is "idea". */
export function directIdeaUuidOfProposal(proposal: { inputType: string; inputUuids: unknown }): string | null {
  if (proposal.inputType !== "idea") return null;
  return normalizeUuidArray(proposal.inputUuids)[0] ?? null;
}

/**
 * Inner resolver: produces every field of ResolveRootIdeaResult EXCEPT directIdeaUuid,
 * which the public wrapper derives from `lineage`. Returns the field typed as optional so
 * the branches need not set it; the wrapper always fills it in.
 */
async function resolveRootIdeaInner(
  companyUuid: string,
  entityType: LineageEntityType,
  entityUuid: string
): Promise<Omit<ResolveRootIdeaResult, "directIdeaUuid">> {
  switch (entityType) {
    case "idea":
      return resolveFromIdea(companyUuid, entityUuid);
    case "proposal":
      return resolveFromProposal(companyUuid, entityUuid, "proposal");
    case "task":
      return resolveFromTask(companyUuid, entityUuid);
    case "document":
      return resolveFromDocument(companyUuid, entityUuid);
    default:
      // Unreachable for typed callers; defensive for runtime (e.g. MCP input).
      return { rootIdeaUuid: null, lineage: [], resolvedVia: "not_found" };
  }
}

/** Walk the entity's own idea chain to the root. */
async function resolveFromIdea(
  companyUuid: string,
  ideaUuid: string
): Promise<Omit<ResolveRootIdeaResult, "directIdeaUuid">> {
  const lineage: LineageNode[] = [];
  const root = await walkToRoot(companyUuid, ideaUuid, lineage);
  if (root === null) {
    return { rootIdeaUuid: null, lineage: [], resolvedVia: "not_found" };
  }
  return { rootIdeaUuid: root, lineage, resolvedVia: "root_idea" };
}

async function resolveFromTask(
  companyUuid: string,
  taskUuid: string
): Promise<Omit<ResolveRootIdeaResult, "directIdeaUuid">> {
  const task = await getTaskByUuid(companyUuid, taskUuid);
  if (!task) {
    return { rootIdeaUuid: null, lineage: [], resolvedVia: "not_found" };
  }
  const head: LineageNode = { type: "task", uuid: task.uuid, title: task.title };
  if (task.ideaUuid) {
    // Directly linked Quick Task: task → idea → root (no proposal hop).
    const lineage: LineageNode[] = [head];
    const root = await walkToRoot(companyUuid, task.ideaUuid, lineage);
    if (root === null) {
      return { rootIdeaUuid: null, lineage, resolvedVia: "not_found" };
    }
    return { rootIdeaUuid: root, lineage, resolvedVia: "via_task_idea" };
  }
  if (!task.proposalUuid) {
    return { rootIdeaUuid: null, lineage: [head], resolvedVia: "no_proposal" };
  }
  return resolveFromProposal(companyUuid, task.proposalUuid, "via_proposal", head);
}

async function resolveFromDocument(
  companyUuid: string,
  documentUuid: string
): Promise<Omit<ResolveRootIdeaResult, "directIdeaUuid">> {
  const doc = await getDocumentByUuid(companyUuid, documentUuid);
  if (!doc) {
    return { rootIdeaUuid: null, lineage: [], resolvedVia: "not_found" };
  }
  const head: LineageNode = { type: "document", uuid: doc.uuid, title: doc.title };
  if (!doc.proposalUuid) {
    return { rootIdeaUuid: null, lineage: [head], resolvedVia: "standalone_document" };
  }
  return resolveFromProposal(companyUuid, doc.proposalUuid, "via_document_proposal", head);
}

/**
 * Resolve a proposal to its root idea. `successVia` distinguishes the entry path
 * (a bare proposal lookup vs. one reached through a task/document). `head` is an
 * optional already-resolved child node to prepend to the lineage.
 */
async function resolveFromProposal(
  companyUuid: string,
  proposalUuid: string,
  successVia: "proposal" | "via_proposal" | "via_document_proposal",
  head?: LineageNode
): Promise<Omit<ResolveRootIdeaResult, "directIdeaUuid">> {
  const lineage: LineageNode[] = head ? [head] : [];
  const proposal = await getProposalByUuid(companyUuid, proposalUuid);
  if (!proposal) {
    return { rootIdeaUuid: null, lineage, resolvedVia: "not_found" };
  }
  lineage.push({ type: "proposal", uuid: proposal.uuid, title: proposal.title });

  if (proposal.inputType !== "idea") {
    return { rootIdeaUuid: null, lineage, resolvedVia: "proposal_input_not_idea" };
  }
  const inputUuids = normalizeUuidArray(proposal.inputUuids);
  if (inputUuids.length === 0) {
    return { rootIdeaUuid: null, lineage, resolvedVia: "proposal_input_not_idea" };
  }

  // Primary line = inputUuids[0]; append the idea chain to the lineage.
  const primaryRoot = await walkToRoot(companyUuid, inputUuids[0], lineage);
  if (primaryRoot === null) {
    return { rootIdeaUuid: null, lineage, resolvedVia: "not_found" };
  }

  const resolvedVia: ResolvedVia =
    successVia === "via_document_proposal"
      ? "via_document_proposal"
      : successVia === "via_proposal"
        ? "via_proposal"
        : "root_idea";

  if (inputUuids.length === 1) {
    return { rootIdeaUuid: primaryRoot, lineage, resolvedVia };
  }

  // Multi-idea proposal: stay single-valued (primaryRoot) but surface the
  // ambiguity. candidates = the root of each input idea, walked independently.
  // A candidate idea that is missing in this company is skipped (not fatal).
  const candidates: string[] = [primaryRoot];
  for (const ideaUuid of inputUuids.slice(1)) {
    const root = await walkToRoot(companyUuid, ideaUuid);
    if (root !== null) candidates.push(root);
  }
  return { rootIdeaUuid: primaryRoot, lineage, resolvedVia, ambiguous: true, candidates };
}

/**
 * Walk the parentUuid chain to the top of the lineage forest, starting at
 * `startIdeaUuid`. Bounded by MAX_PARENT_HOPS with a visited-set cycle guard.
 * Each visited idea (including the start) is appended to `lineage` in child→root
 * order when the array is supplied. Returns the topmost reachable idea uuid, or
 * null when the start idea does not exist in this company.
 */
async function walkToRoot(
  companyUuid: string,
  startIdeaUuid: string,
  lineage?: LineageNode[]
): Promise<string | null> {
  let idea = await getIdeaByUuid(companyUuid, startIdeaUuid);
  if (!idea) return null; // start idea not in this company
  lineage?.push({ type: "idea", uuid: idea.uuid, title: idea.title });
  const visited = new Set<string>([idea.uuid]);
  // Each iteration takes one parent hop; the returned uuid is always the last
  // node appended to `lineage`, even when the hop bound is hit.
  for (let hop = 0; hop < MAX_PARENT_HOPS; hop++) {
    const parent = idea.parentUuid;
    if (!parent) return idea.uuid; // reached a root
    if (visited.has(parent)) return idea.uuid; // cycle — stop at the current node
    visited.add(parent);
    const parentIdea = await getIdeaByUuid(companyUuid, parent);
    if (!parentIdea) return idea.uuid; // parent not in this company — stop here
    lineage?.push({ type: "idea", uuid: parentIdea.uuid, title: parentIdea.title });
    idea = parentIdea;
  }
  return idea.uuid; // hop bound hit — return deepest reached (== last lineage node)
}

/** Coerce a Prisma Json value into a string[] (proposal.inputUuids). */
function normalizeUuidArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((v): v is string => typeof v === "string");
}
