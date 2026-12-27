"use client";

import { Suspense } from "react";
import { useAuth } from "@/contexts/auth-context";
import { AgentsDashboard } from "./agents-dashboard";

export default function AgentsPage() {
  return <Suspense><Dashboard /></Suspense>;
}

function Dashboard() {
  const { user, loading, canViewAgentDashboard, refreshSession } = useAuth();

  return (
    <AgentsDashboard
      key={`${user?.uuid ?? ""}:${canViewAgentDashboard === false}`}
      canViewAgents={!loading && canViewAgentDashboard !== false}
      checkingAccess={loading}
      refreshSession={refreshSession}
    />
  );
}
