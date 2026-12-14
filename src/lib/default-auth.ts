// src/lib/default-auth.ts
// Default User Auth helpers for simple login without OIDC

import { createHash, timingSafeEqual } from "crypto";

export function isDefaultAuthEnabled(): boolean {
  return !!(process.env.DEFAULT_USER && process.env.DEFAULT_PASSWORD);
}

export function getDefaultUserEmail(): string | null {
  return process.env.DEFAULT_USER?.trim().toLowerCase() || null;
}

export async function verifyDefaultPassword(inputPassword: string): Promise<boolean> {
  const envPassword = process.env.DEFAULT_PASSWORD;
  if (!envPassword) return false;
  // Compare fixed-length digests so the check takes the same time wherever the inputs differ
  const digest = (value: string) => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(inputPassword), digest(envPassword));
}
