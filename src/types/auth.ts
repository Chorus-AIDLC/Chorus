// src/types/auth.ts
// Authentication related type definitions (ARCHITECTURE.md §6)
// UUID-Based Architecture: All IDs are UUIDs

import type { Permission } from "@/lib/authz/types";

export const AGENT_DASHBOARD_ACCESS_HEADER = "X-Chorus-Agent-Dashboard";

export type ActorType = "user" | "agent" | "super_admin";
export type AgentRole = "pm" | "developer" | "admin" | "pm_agent" | "developer_agent" | "admin_agent";

// Authentication context for the current request (UUID-based)
export interface AuthContext {
  type: ActorType;
  companyUuid: string;  // Company UUID
  actorUuid: string;    // User UUID or Agent UUID
  roles?: AgentRole[];  // Agent role list
  ownerUuid?: string;   // Agent's Owner User UUID
}

// User authentication context
export interface UserAuthContext extends AuthContext {
  type: "user";
  email?: string;
  name?: string;
  authType?: "local" | "oidc";
  workspaceAdmin?: boolean;
  localAuthEnabled?: boolean;
}

// Agent authentication context
export interface AgentAuthContext extends AuthContext {
  type: "agent";
  roles: AgentRole[];
  // Effective permissions = expandRoles(roles) ∪ custom permissions.
  // Plain string array (not Set) so the context survives JSON serialization across hook / RSC boundaries.
  permissions: Permission[];
  ownerUuid?: string;
  agentName: string;
  projectUuids?: string[]; // Default projects from X-Chorus-Project/X-Chorus-Project-Group headers (optional)
  // Set only for a request authenticated with a per-attempt swarm worker token (`chw_`).
  // Every field is resolved server-side from the credential row, never from the client.
  // While set, the deny-by-default worker guard (src/lib/swarm-worker-guard.ts) applies.
  swarmWorker?: SwarmWorkerDescriptor;
}

// Swarm worker attempt bound to a `chw_` credential (add-swarm-run-single-agent §3.3)
export interface SwarmWorkerDescriptor {
  runUuid: string;
  workerUuid: string;
  attempt: number;
  workerIndex: number;
  credentialUuid: string;
  rootIdeaUuid: string;
  projectUuid: string;
}

// Super Admin authentication context
export interface SuperAdminAuthContext {
  type: "super_admin";
  email: string;
}

// API Key validation result (UUID-based)
export interface ApiKeyValidationResult {
  valid: boolean;
  agent?: {
    uuid: string;
    companyUuid: string;
    name: string;
    roles: string[];
    permissions: string[];
    ownerUuid: string | null;
  };
  apiKey?: {
    uuid: string;
  };
  error?: string;
}
