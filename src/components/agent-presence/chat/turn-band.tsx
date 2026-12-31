"use client";

import { SwarmMark } from "@/components/swarm/swarm-mark";

// Turn band — the SIGNATURE element of the chat-style daemon UI (子3).
//
// The right pane is deliberately NOT a generic two-color chat-bubble stream. It is
// a session TRANSCRIPT whose structural unit is the *turn band*: one band per wake.
// Each band's eyebrow encodes real provenance — WHY the agent woke (its trigger) —
// with a glyph + label (task_assigned→Task/ListChecks, mentioned→Mention/AtSign,
// elaboration→Elaboration/HelpCircle, human_instruction→Instruction/PenLine,
// resume→Resume/RotateCw). This is "structure is information": turns are a real
// `seq` sequence carrying genuine trigger provenance, not decorative 01/02 markers.
//
// The single bold moment: the RUNNING turn's left spine is terracotta with a
// motion-safe pulse (reduced-motion shows a static terracotta spine). Everything
// else stays quiet — non-running bands have a flat hairline spine, the eyebrow is
// small, and the messages inside are a calm top-to-bottom log (see message.tsx).
//
// Entity-bearing turns (those whose live execution resolves a deep link via the
// reused `execHref`) show a link to the related task/idea, making "this chat = one
// task execution" literal. The link is sourced from the provider's live execution
// slice matched by `turn.executionUuid`, reusing the canonical href builder rather
// than re-resolving a project-scoped URL here.

import { useTranslations } from "next-intl";
import Link from "next/link";
import {
  AtSign,
  BadgeCheck,
  ChevronDown,
  ExternalLink,
  GitMerge,
  HelpCircle,
  ListChecks,
  Lightbulb,
  Loader2,
  PenLine,
  Rocket,
  RotateCw,
  Search,
  SquareTerminal,
  Workflow,
  ClipboardList,
  Zap,
  type LucideIcon,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { execHref } from "../hooks";
import type { ExecutionView } from "../types";
import type { TurnWithMessagesView } from "@/services/daemon-session.service";
import { Message } from "./message";
import { TokenUsageBadge } from "./token-usage-badge";
import { TurnFailure } from "./turn-failure";

// A coalesced-away turn folded into an absorbing band, paired with its (optional) live
// execution so the expandable row can deep-link to the related entity. Built by the
// transcript view's seq-adjacency grouping (see `groupMergedTurns`).
export interface MergedEvent {
  turn: TurnWithMessagesView;
  linkedExecution: ExecutionView | null;
}

// Trigger → glyph + i18n label-key, the eyebrow vocabulary. A trigger outside the
// known set falls back to a neutral glyph + "Turn" so an unrecognized value never
// renders blank (no silent gap).
export const TRIGGER_META: Record<string, { icon: LucideIcon; labelKey: string }> = {
  task_assigned: { icon: ListChecks, labelKey: "triggerTask" },
  mentioned: { icon: AtSign, labelKey: "triggerMention" },
  elaboration: { icon: HelpCircle, labelKey: "triggerElaboration" },
  elaboration_verified: { icon: BadgeCheck, labelKey: "triggerElaborationVerified" },
  start_development: { icon: Rocket, labelKey: "triggerStartDevelopment" },
  yolo_requested: { icon: Zap, labelKey: "triggerYoloRequested" },
  human_instruction: { icon: PenLine, labelKey: "triggerInstruction" },
  idea_creation_requested: { icon: Lightbulb, labelKey: "triggerIdeaCreation" },
  research_requested: { icon: Search, labelKey: "triggerResearch" },
  resume: { icon: RotateCw, labelKey: "triggerResume" },
  // add-swarm-run-single-agent: one worker attempt, and the main agent's completion wake.
  swarm_worker: { icon: SwarmMark, labelKey: "triggerSwarmWorker" },
  swarm_run_completed: { icon: Workflow, labelKey: "triggerSwarmRunCompleted" },
  // simplify-swarm-goal-entry: the main agent's wake to plan + launch a user's goal request.
  swarm_requested: { icon: ClipboardList, labelKey: "triggerSwarmRequested" },
  // cli-agent-session-sync: the terminal's own run (`chorus agents run`), synced from the CLI.
  cli_session: { icon: SquareTerminal, labelKey: "triggerCliSession" },
};

// Compatibility instructions are execution context, not human-authored messages.
function displayPrompt(turn: TurnWithMessagesView): string {
  return turn.trigger === "idea_creation_requested" || turn.trigger === "research_requested"
    ? ""
    : turn.promptText ?? "";
}

export function TurnBand({
  turn,
  agentName,
  // The live execution this turn is linked to (matched by `turn.executionUuid` in
  // the provider's by-connection slice), or null when the execution has ended /
  // isn't in the live snapshot. When present AND it resolves an href, the band
  // shows a deep link to the related task/idea.
  linkedExecution,
  // The coalesced-away turns folded INTO this (absorbing) turn by wake coalescing —
  // the contiguous run of `merged` turns that immediately followed it (see the
  // transcript view's `groupMergedTurns`). When non-empty, the band gains a
  // collapsed-by-default "merged N events" disclosure listing each one's provenance.
  // Empty for an ordinary turn and for a standalone merged band.
  mergedEvents = [],
  // cli-agent-session-sync D7: true while a terminal holds the conversation (live CLI
  // lease). A `pending` human instruction then is QUEUED server-side until the terminal
  // session ends — the band says so instead of implying an imminent run.
  cliLeased = false,
}: {
  turn: TurnWithMessagesView;
  agentName: string;
  linkedExecution: ExecutionView | null;
  mergedEvents?: MergedEvent[];
  cliLeased?: boolean;
}) {
  const t = useTranslations("daemonChat");

  const meta = TRIGGER_META[turn.trigger];
  const Icon = meta?.icon ?? ListChecks;
  const triggerLabel = meta ? t(meta.labelKey) : t("triggerUnknown");

  const running = turn.status === "running";
  const pending = turn.status === "pending";
  // A terminal turn the daemon (user/crash/shutdown) or server reconcile (offline)
  // stopped — structurally quiet like `ended` (no pulse, no spinner, no timer) but
  // labeled distinctly so an abnormal termination never masquerades as a clean end.
  const interrupted = turn.status === "interrupted";
  // A coalesced-away turn: wake coalescing settled it to `merged` because its wake was
  // merged into the absorbing turn (the oldest pending turn of the batch). It is a
  // SETTLED, non-error terminal state that never ran on its own — labeled distinctly so
  // it never masquerades as a clean "Ended" and never shows the "no transcript" dead-end.
  const merged = turn.status === "merged";
  // A turn is TERMINAL once it has ended or been interrupted — no more output will come.
  // `merged` is also settled, but it is intentionally NOT folded in here: it short-circuits
  // the body ladder below on its own, so the `terminal`-gated relay/empty-instruction
  // branches never apply to it (they'd imply a turn that should have produced output).
  const terminal = turn.status === "ended" || interrupted;
  // The terminal's own running turn (cli-agent-session-sync): it runs in the user's
  // terminal, not under a daemon, so it is labelled "In terminal" rather than "Running".
  const cliTurn = turn.trigger === "cli_session";
  const runningInTerminal = running && cliTurn;
  // A human instruction sent while a terminal holds the lease: stored pending and delivered
  // only when the terminal session ends (release / lease expiry).
  const queuedForTerminal = pending && cliLeased && turn.trigger === "human_instruction";
  // A queued instruction retired because the conversation turned out not continuable.
  const notContinuable = interrupted && turn.interruptedReason === "session_not_continuable";

  // Live status label (pending → Queued, running → Running, interrupted →
  // Interrupted, merged → Merged, ended → Ended). One generic "Interrupted" label covers
  // every `interruptedReason` (user/crash/shutdown/offline) per the elaboration decision.
  const statusLabel =
    runningInTerminal
      ? t("turnStatusInTerminal")
      : turn.status === "running"
      ? t("turnStatusRunning")
      : turn.status === "pending"
        ? t("turnStatusPending")
        : interrupted
          ? t("turnStatusInterrupted")
          : merged
            ? t("turnStatusMerged")
            : t("turnStatusEnded");

  // Drop the synthetic promptText slot (uuid `synthetic:{turnUuid}`) the message-level
  // read folds in for pagination — the prompt is already rendered as its canonical
  // paragraph above, and the `synthetic:` prefix is disjoint from real message uuids.
  const visibleMessages = turn.messages.filter(
    (m) => !m.uuid.startsWith("synthetic:"),
  );

  // Deep link for an entity-bearing turn, via the reused canonical href builder.
  const href = linkedExecution ? execHref(linkedExecution) : null;
  // Idea-anchored executions get an "Open idea" affordance; the rest "Open task"
  // (proposal/document also route through execHref but read as task-shaped work).
  const linkLabel =
    linkedExecution?.entityType === "idea" ? t("openIdea") : t("openTask");

  // fix #444 — a terminal `human_instruction` turn that produced NO visible messages is
  // the "该回合没有保留对话记录" dead-end the user hit. Present it honestly as "ended
  // without a reply" (the user can simply re-ask in the reply box below). Autonomous turns
  // (no promptText) legitimately may produce only tool calls, so they keep the neutral
  // placeholder.
  const promptText = displayPrompt(turn);
  const isEmptyTerminalInstruction =
    terminal &&
    turn.trigger === "human_instruction" &&
    visibleMessages.length === 0 &&
    promptText.trim().length > 0;

  // fix #444 follow-up — the daemon reported that THIS turn's transcript upload finally
  // failed: the agent DID reply, but it never reached Chorus (a Docker-proxy 502, a
  // network blip, retry exhausted). This is a KNOWN cause, distinct from "the agent
  // produced nothing" — so when it's set on a terminal turn that shows no messages, we
  // say so honestly (with the reason) instead of the misleading "no reply received".
  // Guarded on `terminal` + empty so a turn that DID relay some text (a partial drop is
  // out of scope) still renders its messages normally.
  const relayError = turn.relayError?.trim() ?? "";
  const hasRelayError =
    terminal && visibleMessages.length === 0 && relayError.length > 0;

  return (
    <div className="flex gap-3">
      {/* Left spine — the one bold moment. Running = terracotta with a
          motion-safe pulse; reduced-motion (and every non-running turn) shows a
          flat spine. Pending uses the terracotta tint without the pulse; ended
          uses a quiet hairline. */}
      <div
        aria-hidden
        className={`relative w-[3px] shrink-0 rounded-full ${
          running || pending ? "bg-primary" : "bg-[#EFEBE4] dark:bg-[#201e1b]"
        }`}
      >
        {running && (
          <span className="absolute inset-0 rounded-full bg-primary opacity-40 motion-safe:animate-pulse" />
        )}
      </div>

      <div className="min-w-0 flex-1 pb-2">
        {/* Eyebrow: trigger glyph + label, the turn seq, the live status, and the
            optional entity deep link. */}
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
          <span className="inline-flex items-center gap-1.5">
            <Icon className="h-3.5 w-3.5 text-primary" aria-hidden />
            <span className="text-[12px] font-semibold uppercase tracking-wide text-foreground">
              {triggerLabel}
            </span>
          </span>
          <span className="font-mono text-[10px] uppercase tracking-wide text-muted-foreground">
            {t("turnLabel", { seq: turn.seq })}
          </span>
          <Badge
            variant="secondary"
            className={`gap-1 border-0 px-1.5 py-0 text-[10px] font-medium ${
              running
                ? "bg-[#FBF0E8] dark:bg-[#221e1b] text-primary"
                : pending
                  ? "bg-[#F0EDE8] dark:bg-[#1f1e1c] text-[#9A8C7E]"
                  : interrupted
                    ? // Warning-muted: distinct from both the terracotta running tint
                      // and the neutral ended gray — an abnormal stop reads at a glance.
                      "bg-[#F5EEE3] dark:bg-[#221e19] text-[#A8763E] dark:text-[#E0B070]"
                    : "bg-[#F0EDE8] dark:bg-[#1f1e1c] text-muted-foreground"
            }`}
            title={interrupted && turn.interruptedReason ? turn.interruptedReason : undefined}
          >
            {runningInTerminal ? (
              <SquareTerminal className="h-2.5 w-2.5" aria-hidden />
            ) : running ? (
              <Loader2
                className="h-2.5 w-2.5 motion-safe:animate-spin"
                aria-hidden
              />
            ) : null}
            {statusLabel}
          </Badge>
          {/* Per-turn token usage (daemon-token-usage) — compact total + breakdown tooltip.
              Renders nothing for a turn that reported no usage (no misleading zeros). */}
          <TokenUsageBadge usage={turn.usage} />
          {href && (
            <Link
              href={href}
              className="group inline-flex items-center gap-1 text-[11px] font-medium text-primary hover:text-[#B56A44]"
            >
              {linkLabel}
              <ExternalLink className="h-3 w-3" aria-hidden />
            </Link>
          )}
        </div>

        {/* Ordinary/historical prompts stay visible. Canonical operations use the
            business label above; their compatibility instructions are not user input. */}
        {promptText.trim().length > 0 && (
          <p className="mt-2 whitespace-pre-wrap break-words rounded-lg bg-[#FCFBF8] dark:bg-[#1e1d1b] px-3 py-2 text-[13px] leading-relaxed text-muted-foreground">
            {promptText}
          </p>
        )}

        {/* Queued-for-terminal hint (cli-agent-session-sync D7): this instruction waits
            for the terminal session to end; it is delivered then, not now. */}
        {queuedForTerminal && (
          <p
            data-testid="turn-queued-terminal"
            className="mt-2 inline-flex items-center gap-1.5 text-[12px] font-medium text-muted-foreground"
          >
            <SquareTerminal className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden />
            {t("turnQueuedForTerminal")}
          </p>
        )}

        {/* Messages — a quiet top-to-bottom transcript. A turn whose messages were
            trimmed by the rolling window (or that hasn't produced any yet) shows a
            calm placeholder rather than an empty gap (no silent empty).

            The message-level read folds a human_instruction's promptText in as a
            synthetic `seq = 0` message (uuid `synthetic:{turnUuid}`) so the prompt
            occupies a pagination slot — but the prompt is ALREADY rendered above as
            its canonical paragraph, so we drop that synthetic entry here to avoid
            rendering the instruction twice. Live `transcript_appended` events never
            carry it, so skipping it keeps the GET and live render paths identical. */}
        <div className="mt-3 flex min-w-0 flex-col gap-3">
          {interrupted &&
            (turn.interruptedReason === "crash" || turn.interruptedReason === "invalid_path") && (
              <TurnFailure reason={turn.interruptedReason} wakeError={turn.wakeError} />
            )}
          {notContinuable && (
            <div
              data-testid="turn-not-continuable"
              className="flex flex-col gap-2 rounded-lg border border-[#EADFCB] dark:border-[#3a3222] bg-[#FBF5EA] dark:bg-[#221d14] px-3 py-2.5"
            >
              <p className="text-[12px] leading-relaxed text-[#8A6D3B] dark:text-[#D9B473]">
                {t("turnNotContinuableNote")}
              </p>
            </div>
          )}
          {visibleMessages.length > 0 ? (
            visibleMessages.map((m) => (
              <Message key={m.uuid} message={m} agentName={agentName} />
            ))
          ) : notContinuable || queuedForTerminal ? null : runningInTerminal ? (
            <p className="text-[12px] italic text-muted-foreground">
              {t("turnCliSessionNote")}
            </p>
          ) : merged ? (
            // A coalesced-away turn never ran on its own — its wake was folded into the
            // absorbing turn. Present that settled fact honestly (NOT the "no transcript"
            // dead-end, NOT "no reply received", NOT a relay-drop error): those framings
            // imply a turn that should have produced output but didn't. Its `promptText`,
            // when present, still renders above as the merged instruction's body.
            <p className="text-[12px] italic text-muted-foreground">
              {t("turnMergedNote")}
            </p>
          ) : hasRelayError ? (
            // Honest KNOWN-relay-drop state (fix #444 follow-up): the agent replied but the
            // reply could not be uploaded. Same warning-muted band; the localized
            // explanation plus the daemon's raw reason shown DIRECTLY beneath it (no hover,
            // no retry — the already-produced reply can't be recovered, so we simply report
            // the cause so it never masquerades as "the agent said nothing").
            <div className="flex flex-col gap-1 rounded-lg border border-[#EADFCB] dark:border-[#3a3222] bg-[#FBF5EA] dark:bg-[#221d14] px-3 py-2.5">
              <p className="text-[12px] leading-relaxed text-[#8A6D3B] dark:text-[#D9B473]">
                {t("turnRelayFailed")}
              </p>
              <p className="whitespace-pre-wrap break-words font-mono text-[11px] leading-relaxed text-[#A98B54] dark:text-[#B89355]">
                {relayError}
              </p>
            </div>
          ) : isEmptyTerminalInstruction ? (
            // Honest empty-terminal instruction state (fix #444): the turn ended without a
            // reply. Warning-muted tint (matches the interrupted styling); it simply reads
            // honestly — no retry button (the user can re-ask in the reply box below).
            <div className="flex flex-col gap-2 rounded-lg border border-[#EADFCB] dark:border-[#3a3222] bg-[#FBF5EA] dark:bg-[#221d14] px-3 py-2.5">
              <p className="text-[12px] leading-relaxed text-[#8A6D3B] dark:text-[#D9B473]">
                {t("turnEndedNoReply")}
              </p>
            </div>
          ) : (
            <p className="text-[12px] italic text-muted-foreground">
              {t("turnNoMessages")}
            </p>
          )}
        </div>

        {/* Wake-coalescing: the N-1 turns whose wakes were folded INTO this turn. A
            collapsed-by-default disclosure (touch/keyboard-activatable — a real button,
            not a hover affordance) that says "merged N events" and, when expanded, lists
            each one's provenance so "this turn processed N events at once" is legible
            without a wall of empty bands. Semantic tokens throughout (light + dark). */}
        {mergedEvents.length > 0 && (
          <Collapsible className="mt-3">
            <CollapsibleTrigger className="group inline-flex items-center gap-1.5 rounded-md text-[12px] font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
              <GitMerge className="h-3.5 w-3.5" aria-hidden />
              {t("turnMergedCount", { count: mergedEvents.length })}
              <ChevronDown
                className="h-3.5 w-3.5 transition-transform group-data-[state=open]:rotate-180"
                aria-hidden
              />
            </CollapsibleTrigger>
            <CollapsibleContent className="mt-2 flex flex-col gap-2.5">
              {mergedEvents.map((ev) => (
                <MergedEventRow
                  key={ev.turn.uuid}
                  turn={ev.turn}
                  linkedExecution={ev.linkedExecution}
                />
              ))}
            </CollapsibleContent>
          </Collapsible>
        )}
      </div>
    </div>
  );
}

// One coalesced-away event inside the absorbing band's expandable "merged N events"
// section. Reuses the SAME provenance vocabulary as a top-level band — trigger glyph +
// label, the seq label, the instruction prompt text when present, and the entity deep
// link when its execution resolves — rendered compact/muted with semantic tokens so it
// reads as a nested detail, correct in both light and dark themes.
function MergedEventRow({
  turn,
  linkedExecution,
}: {
  turn: TurnWithMessagesView;
  linkedExecution: ExecutionView | null;
}) {
  const t = useTranslations("daemonChat");

  const meta = TRIGGER_META[turn.trigger];
  const Icon = meta?.icon ?? ListChecks;
  const triggerLabel = meta ? t(meta.labelKey) : t("triggerUnknown");

  const href = linkedExecution ? execHref(linkedExecution) : null;
  const linkLabel =
    linkedExecution?.entityType === "idea" ? t("openIdea") : t("openTask");

  const prompt = displayPrompt(turn).trim();

  return (
    <div className="flex min-w-0 flex-col gap-1 border-l border-border pl-3">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
        <span className="inline-flex items-center gap-1.5">
          <Icon className="h-3 w-3 text-muted-foreground" aria-hidden />
          <span className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
            {triggerLabel}
          </span>
        </span>
        <span className="font-mono text-[10px] uppercase tracking-wide text-muted-foreground">
          {t("turnLabel", { seq: turn.seq })}
        </span>
        {href && (
          <Link
            href={href}
            className="group inline-flex items-center gap-1 text-[11px] font-medium text-primary hover:text-primary/80"
          >
            {linkLabel}
            <ExternalLink className="h-3 w-3" aria-hidden />
          </Link>
        )}
      </div>
      {prompt.length > 0 && (
        <p className="whitespace-pre-wrap break-words text-[12px] leading-relaxed text-muted-foreground">
          {prompt}
        </p>
      )}
    </div>
  );
}
