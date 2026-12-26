"use client";

// src/components/swarm/use-swarm-refresh.ts
// Heartbeats emit no SSE event, so a swarm view that only re-reads on `swarm_run_changed`
// goes stale while workers are healthy. While anything shown is unfinished, these hooks
// re-read on a short cadence and when the window regains focus / becomes visible.
//
// Liveness is judged at the moment the data was FETCHED (`fetchedAt`), never at "now": a
// heartbeat is stale only if it was already older than the grace when the server answered.
// A page left open therefore never turns a healthy worker into "Needs attention" on its own.

import { createContext, useContext, useEffect, useRef } from "react";

/** Re-read cadence while a listed run is unfinished. */
export const SWARM_POLL_MS = 25_000;

export function useLiveRefresh(active: boolean, refresh: () => void, intervalMs: number = SWARM_POLL_MS): void {
  const ref = useRef(refresh);
  ref.current = refresh;
  useEffect(() => {
    if (!active || typeof window === "undefined") return;
    const visible = () => typeof document === "undefined" || document.visibilityState !== "hidden";
    const id = setInterval(() => {
      if (visible()) ref.current();
    }, intervalMs);
    const onFocus = () => ref.current();
    const onVisibility = () => {
      if (visible()) ref.current();
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      clearInterval(id);
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [active, intervalMs]);
}

/** When the run detail on screen was fetched (ms). Health derivations use this, not the clock. */
export const LiveAtContext = createContext<number | null>(null);

export function useLiveAt(fallback: number): number {
  return useContext(LiveAtContext) ?? fallback;
}
