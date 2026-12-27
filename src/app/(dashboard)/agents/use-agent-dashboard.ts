import { useEffect, useState } from "react";
import { authFetch } from "@/lib/auth-client";
import type { ApiResponse } from "@/lib/api-response";
import type { AgentDashboardList } from "@/services/agent-dashboard.service";

const REFRESH_INTERVAL_MS = 60_000;
const REQUEST_TIMEOUT_MS = 15_000;

export function useAgentDashboard(enabled: boolean, refreshSession?: () => Promise<boolean>) {
  const [dashboard, setDashboard] = useState<AgentDashboardList | null>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "error" | "forbidden">("loading");

  useEffect(() => {
    if (!enabled) return;
    let request: AbortController | undefined;
    let timer: ReturnType<typeof setInterval> | undefined;

    async function refresh() {
      if (document.hidden || request) return;
      const controller = new AbortController();
      request = controller;
      const deadline = setTimeout(() => {
        if (request !== controller) return;
        controller.abort();
        request = undefined;
        setStatus("error");
      }, REQUEST_TIMEOUT_MS);
      controller.signal.addEventListener("abort", () => clearTimeout(deadline), { once: true });
      try {
        const options = {
          signal: controller.signal,
          cache: "no-store",
        } as const;
        let response = await authFetch("/api/agents/dashboard", options);
        if (response.status === 401 && !controller.signal.aborted && await refreshSession?.()) {
          if (controller.signal.aborted) return;
          response = await authFetch("/api/agents/dashboard", options);
        }
        if (controller.signal.aborted) return;
        if (response.status === 403) {
          setDashboard(null);
          setStatus("forbidden");
          return;
        }
        if (!response.ok) throw new Error("Agent dashboard request failed");
        const result: ApiResponse<AgentDashboardList> = await response.json();
        if (controller.signal.aborted) return;
        if (!result.success) throw new Error("Agent dashboard response failed");
        setDashboard(result.data);
        setStatus("ready");
      } catch {
        if (!controller.signal.aborted) setStatus("error");
      } finally {
        clearTimeout(deadline);
        if (request === controller) request = undefined;
      }
    }

    function stopPolling() {
      clearInterval(timer);
      request?.abort();
      request = undefined;
    }

    function syncPolling() {
      stopPolling();
      if (document.hidden) return;
      void refresh();
      timer = setInterval(refresh, REFRESH_INTERVAL_MS);
    }

    syncPolling();
    document.addEventListener("visibilitychange", syncPolling);
    return () => {
      stopPolling();
      document.removeEventListener("visibilitychange", syncPolling);
    };
  }, [enabled, refreshSession]);

  return { dashboard, status };
}
