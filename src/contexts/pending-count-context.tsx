"use client";

// Pending-actions count for the sidebar badge (openspec add-pending-actions-view D10).
// Mounted once in the dashboard shell under DashboardEventProvider. The count is
// re-fetched from GET /api/pending whenever a notification SSE event arrives —
// resource transitions that open or close a wait already emit notifications —
// and when the tab becomes visible again. `generation` bumps on each such event
// so the Pending page can re-fetch its list in step with the badge.

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import { authFetch } from "@/lib/auth-client";
import { useDashboardEventsOptional, type DashboardEvent } from "@/contexts/dashboard-event-context";

interface PendingCountValue {
  count: number;
  generation: number;
  refresh: () => void;
}

const PendingCountContext = createContext<PendingCountValue | null>(null);

/** True for the payloads NotificationProvider treats as notification events. */
export function isNotificationEvent(data: DashboardEvent): boolean {
  return (
    typeof data.unreadCount === "number" ||
    data.type === "new_notification" ||
    data.type === "count_update"
  );
}

export function PendingCountProvider({ children }: { children: ReactNode }) {
  const dashboardEvents = useDashboardEventsOptional();
  const subscribe = dashboardEvents?.subscribe;
  const [count, setCount] = useState(0);
  const [generation, setGeneration] = useState(0);

  const fetchCount = useCallback(async () => {
    try {
      const res = await authFetch("/api/pending");
      if (!res.ok) return;
      const data = await res.json();
      if (data?.success && typeof data.data?.counts?.total === "number") {
        setCount(data.data.counts.total);
      }
    } catch {
      // Best-effort: retried on the next notification event or visibility change.
    }
  }, []);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const bump = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        void fetchCount();
        setGeneration((g) => g + 1);
      }, 500);
    };
    const unsubscribe = subscribe?.((data) => {
      // A swarm plan entering / leaving pending_confirmation emits no notification
      // to users, so run changes also refresh the count.
      if (isNotificationEvent(data) || data.type === "swarm_run_changed") bump();
    });
    const onVisibility = () => {
      if (document.visibilityState === "visible") void fetchCount();
    };
    void fetchCount();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      unsubscribe?.();
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [subscribe, fetchCount]);

  const refresh = useCallback(() => {
    void fetchCount();
  }, [fetchCount]);

  const value = useMemo(() => ({ count, generation, refresh }), [count, generation, refresh]);
  return <PendingCountContext.Provider value={value}>{children}</PendingCountContext.Provider>;
}

export function usePendingCount(): PendingCountValue {
  return useContext(PendingCountContext) ?? { count: 0, generation: 0, refresh: () => {} };
}
