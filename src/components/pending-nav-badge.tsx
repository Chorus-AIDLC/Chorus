"use client";

import { Badge } from "@/components/ui/badge";
import { usePendingCount } from "@/contexts/pending-count-context";

// Count badge for the sidebar "Pending" entry — hidden at zero. Reads the
// shell-level PendingCountProvider, so re-mounting the sidebar does not refetch.
export function PendingNavBadge() {
  const { count } = usePendingCount();
  if (count <= 0) return null;
  return (
    <Badge
      data-testid="pending-nav-badge"
      className="relative ml-auto h-5 min-w-5 px-1.5 text-[10px] tabular-nums"
    >
      {count > 99 ? "99+" : count}
    </Badge>
  );
}
