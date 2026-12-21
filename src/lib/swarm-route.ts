// src/lib/swarm-route.ts
// Shared request plumbing of the swarm REST routes (add-swarm-run-single-agent §3.5).
// Every route is wrapped by `withErrorHandler`, so a thrown `SwarmError` / `ApiError`
// becomes `{ success: false, error }` with its status.

import type { NextRequest } from "next/server";
import { ApiError } from "./api-handler";
import { getAuthContext } from "./auth";
import { isSwarmWorkerContext, type SwarmWorkerAuthContext } from "./swarm-worker-guard";
import type { Permission } from "./authz/types";
import type { AgentAuthContext, AuthContext } from "@/types/auth";

/** Authenticated caller or 401. (A worker token outside /api/swarm-worker is already 403.) */
export async function requireAuth(request: NextRequest): Promise<AuthContext> {
  const auth = await getAuthContext(request);
  if (!auth) throw new ApiError("UNAUTHORIZED", "Authentication required", 401);
  return auth;
}

/** Agents must carry `permission`; users pass (their access is checked by the service). */
export function requireAgentBit(auth: AuthContext, permission: Permission): void {
  if (auth.type === "agent" && !(auth as AgentAuthContext).permissions.includes(permission)) {
    throw new ApiError("FORBIDDEN", `Missing permission: ${permission}`, 403);
  }
}

/** A worker route: the caller must be a valid `chw_` attempt context. */
export async function requireWorker(request: NextRequest): Promise<SwarmWorkerAuthContext> {
  const auth = await requireAuth(request);
  if (!isSwarmWorkerContext(auth)) throw new ApiError("FORBIDDEN", "A swarm worker token is required", 403);
  return auth;
}

/** JSON object body (`{}` when empty); 400 on malformed JSON or a non-object. */
export async function readObject(request: NextRequest): Promise<Record<string, unknown>> {
  const text = await request.text();
  if (!text.trim()) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ApiError("BAD_REQUEST", "Invalid JSON body", 400);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ApiError("BAD_REQUEST", "Body must be a JSON object", 400);
  }
  return parsed as Record<string, unknown>;
}

export function requireString(body: Record<string, unknown>, key: string): string {
  const value = body[key];
  if (typeof value !== "string" || !value.trim()) throw new ApiError("BAD_REQUEST", `${key} is required`, 400);
  return value.trim();
}

export function optionalString(body: Record<string, unknown>, key: string): string | null {
  const value = body[key];
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw new ApiError("BAD_REQUEST", `${key} must be a string`, 400);
  return value;
}
