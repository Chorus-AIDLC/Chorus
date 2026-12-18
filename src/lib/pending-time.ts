// src/lib/pending-time.ts
// Bucket an elapsed duration into an i18n key + params under `pending.time.*`
// (used for "waiting 3h" and "last updated 5 min ago").

export type ElapsedBucket =
  | { key: "justNow"; params: Record<string, never> }
  | { key: "minutes"; params: { count: number } }
  | { key: "hours"; params: { count: number } }
  | { key: "days"; params: { count: number } };

export function elapsedBucket(sinceIso: string, now: number = Date.now()): ElapsedBucket {
  const ms = Math.max(0, now - new Date(sinceIso).getTime());
  const minutes = Math.floor(ms / 60_000);
  if (!Number.isFinite(minutes) || minutes < 1) return { key: "justNow", params: {} };
  if (minutes < 60) return { key: "minutes", params: { count: minutes } };
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return { key: "hours", params: { count: hours } };
  return { key: "days", params: { count: Math.floor(hours / 24) } };
}
