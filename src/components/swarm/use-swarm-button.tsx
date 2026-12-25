"use client";

// src/components/swarm/use-swarm-button.tsx
// "Use swarm" entry point (add-swarm-run-single-agent §4). Asks the server whether a
// swarm is available on the target (GET /api/swarm-runs/eligibility); when it is not —
// e.g. `no_agent_owner` — the action stays visible but disabled with that reason.

import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { Network } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import type { SwarmTargetType } from "@/services/swarm-run.types";
import { fetchSwarmEligibility, type SwarmEligibility } from "./swarm-client";
import { useSwarmModalOptional } from "./swarm-modal-context";

export interface SwarmAction {
  /** False outside the dashboard shell — callers render nothing. */
  available: boolean;
  label: string;
  /** Set while the action cannot be used; the localized server reason. */
  disabledReason?: string;
  onSelect: () => void;
}

/** Shared state for the button and the menu-item variants. `refreshKey` re-checks eligibility. */
export function useSwarmAction(
  targetType: SwarmTargetType,
  targetUuid: string | null | undefined,
  title?: string | null,
  refreshKey?: unknown,
): SwarmAction {
  const t = useTranslations("swarm");
  const modal = useSwarmModalOptional();
  const [eligibility, setEligibility] = useState<SwarmEligibility | null>(null);
  const [failed, setFailed] = useState(false);
  // Which target the state above belongs to: a new target is "checking" until ITS answer
  // arrives (never the previous target's eligibility, which could open the wrong dialog).
  const [checkedFor, setCheckedFor] = useState<string | null>(null);
  const enabled = !!modal && !!targetUuid;
  const targetKey = targetUuid ? `${targetType}:${targetUuid}` : null;

  useEffect(() => {
    if (!enabled || !targetUuid) return;
    let cancelled = false;
    void fetchSwarmEligibility(targetType, targetUuid).then((result) => {
      if (cancelled) return;
      setCheckedFor(`${targetType}:${targetUuid}`);
      if (result.ok) {
        setEligibility(result.data);
        setFailed(false);
      } else {
        setEligibility(null);
        setFailed(true);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [enabled, targetType, targetUuid, refreshKey]);

  const current = checkedFor === targetKey;
  let disabledReason: string | undefined;
  if (current && failed) disabledReason = t("eligibility.unavailable");
  else if (!current || !eligibility) disabledReason = t("eligibility.checking");
  else if (!eligibility.eligible) disabledReason = t(`eligibility.${eligibility.reason ?? "forbidden"}`);

  return {
    available: enabled,
    label: t("useSwarm"),
    disabledReason,
    onSelect: () => {
      if (!modal || !targetUuid || disabledReason) return;
      modal.openSwarmPlan({ targetType, targetUuid, title, eligibility });
    },
  };
}

export function UseSwarmButton({
  targetType,
  targetUuid,
  title,
  refreshKey,
  className,
  size = "default",
}: {
  targetType: SwarmTargetType;
  targetUuid: string;
  title?: string | null;
  refreshKey?: unknown;
  className?: string;
  size?: "default" | "sm";
}) {
  const action = useSwarmAction(targetType, targetUuid, title, refreshKey);
  if (!action.available) return null;
  const button = (
    <Button
      type="button"
      variant="outline"
      size={size}
      className={cn(className, action.disabledReason && "cursor-not-allowed opacity-60")}
      aria-disabled={!!action.disabledReason}
      data-testid="use-swarm-button"
      onClick={action.onSelect}
    >
      <Network className="mr-2 h-4 w-4" />
      {action.label}
      {action.disabledReason && <span className="sr-only">{` — ${action.disabledReason}`}</span>}
    </Button>
  );
  // One stable tree whether or not a reason is shown, so the button is not remounted
  // when eligibility resolves.
  return (
    <TooltipProvider delayDuration={200}>
      <Tooltip>
        <TooltipTrigger asChild>{button}</TooltipTrigger>
        {action.disabledReason && <TooltipContent className="max-w-64">{action.disabledReason}</TooltipContent>}
      </Tooltip>
    </TooltipProvider>
  );
}
