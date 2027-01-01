"use client";

import { useEffect, useRef, type ComponentProps } from "react";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import { swarmTone } from "./swarm-status";

const breathed = new Set<string>();
const markerLimit = 200;
const storageKey = "chorus-swarm-breathed";

function RunningRing({ runUuid }: { runUuid: string }) {
  const ring = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches || breathed.has(runUuid)) return;
    let stored: string[] = [];
    try {
      const parsed: unknown = JSON.parse(sessionStorage.getItem(storageKey) ?? "[]");
      if (Array.isArray(parsed)) stored = parsed.filter((item): item is string => typeof item === "string");
    } catch { /* Storage may be disabled. */ }
    if (stored.includes(runUuid)) return;
    breathed.add(runUuid);
    try { sessionStorage.setItem(storageKey, JSON.stringify([...stored, runUuid].slice(-markerLimit))); } catch { /* Use the tab-local marker. */ }
    ring.current?.classList.add("swarm-breathe");
  }, [runUuid]);
  return <span ref={ring} className="absolute inset-0 rounded-full bg-inherit opacity-0" />;
}

export function SwarmHealthDot({ health, runUuid }: { health: string; runUuid?: string }) {
  return <span aria-hidden="true" data-testid="swarm-health-dot" data-health={health} className={cn("relative inline-block size-2 shrink-0 rounded-full", swarmTone(health).dot)}>
    {health === "running" && runUuid && <RunningRing key={runUuid} runUuid={runUuid} />}
  </span>;
}

export function SwarmStatusBadge({ health, label, size = "sm", retrying, className, ...props }: Omit<ComponentProps<typeof Badge>, "children"> & {
  health: string; label: string; size?: "sm" | "default"; retrying?: boolean;
}) {
  const tone = swarmTone(retrying && health === "attention" ? "retrying" : health);
  const Icon = tone.icon;
  return <Badge {...props} className={cn("gap-1", size === "sm" && "text-[11px]", tone.pill, className)}>
    <Icon aria-hidden="true" className="size-3" />{label}
  </Badge>;
}
