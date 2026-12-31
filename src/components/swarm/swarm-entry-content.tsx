import { SwarmMark } from "./swarm-mark";
import { SwarmHealthDot } from "./swarm-status-badge";
import type { SwarmAction } from "./use-swarm-button";

export function SwarmEntryContent({ activeRun, label }: { activeRun?: SwarmAction["activeRun"]; label: string }) {
  return <span className="inline-flex min-w-0 items-center gap-2">
    <SwarmMark />{activeRun && <SwarmHealthDot runUuid={activeRun.uuid} health={activeRun.health} />}<span>{label}</span>
  </span>;
}
