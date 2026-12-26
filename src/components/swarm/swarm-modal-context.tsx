"use client";

// src/components/swarm/swarm-modal-context.tsx
// Shell-level open state for the swarm run modal and the plan-card dialog
// (add-swarm-run-single-agent §4). Mounted once in app/(dashboard)/layout.tsx; the
// modal + dialog components render next to AgentConnectionsModal and read this state.

import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from "react";
import type { SwarmTargetType } from "@/services/swarm-run.types";
import type { SwarmEligibility } from "./swarm-client";

export interface SwarmPlanTarget {
  targetType: SwarmTargetType;
  targetUuid: string;
  title?: string | null;
  eligibility?: SwarmEligibility | null;
}

export type SwarmPlanState =
  | { kind: "create"; target: SwarmPlanTarget }
  | { kind: "confirm"; runUuid: string };

interface SwarmModalValue {
  runUuid: string | null;
  workerUuid: string | null;
  plan: SwarmPlanState | null;
  openSwarmRun: (runUuid: string, options?: { workerUuid?: string }) => void;
  closeSwarmRun: () => void;
  openSwarmPlan: (target: SwarmPlanTarget) => void;
  openSwarmConfirm: (runUuid: string) => void;
  closeSwarmPlan: () => void;
}

const SwarmModalContext = createContext<SwarmModalValue | null>(null);

export function SwarmModalProvider({ children }: { children: ReactNode }) {
  const [run, setRun] = useState<{ runUuid: string; workerUuid: string | null } | null>(null);
  const [plan, setPlan] = useState<SwarmPlanState | null>(null);

  const openSwarmRun = useCallback((runUuid: string, options?: { workerUuid?: string }) => {
    setRun({ runUuid, workerUuid: options?.workerUuid ?? null });
  }, []);
  const closeSwarmRun = useCallback(() => setRun(null), []);
  const openSwarmPlan = useCallback((target: SwarmPlanTarget) => setPlan({ kind: "create", target }), []);
  const openSwarmConfirm = useCallback((runUuid: string) => setPlan({ kind: "confirm", runUuid }), []);
  const closeSwarmPlan = useCallback(() => setPlan(null), []);

  const value = useMemo<SwarmModalValue>(
    () => ({
      runUuid: run?.runUuid ?? null,
      workerUuid: run?.workerUuid ?? null,
      plan,
      openSwarmRun,
      closeSwarmRun,
      openSwarmPlan,
      openSwarmConfirm,
      closeSwarmPlan,
    }),
    [run, plan, openSwarmRun, closeSwarmRun, openSwarmPlan, openSwarmConfirm, closeSwarmPlan],
  );

  return <SwarmModalContext.Provider value={value}>{children}</SwarmModalContext.Provider>;
}

/** Null outside the dashboard shell (tests, standalone renders): callers hide their entry points. */
export function useSwarmModalOptional(): SwarmModalValue | null {
  return useContext(SwarmModalContext);
}
