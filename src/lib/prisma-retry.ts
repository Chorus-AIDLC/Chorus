// src/lib/prisma-retry.ts
// Bounded retry for Prisma write conflicts. Prisma reports a PostgreSQL serialization
// failure (40001) or deadlock (40P01) as P2034 ("Transaction failed due to a write conflict
// or a deadlock. Please retry your transaction"). The failing transaction has rolled back,
// so re-running the whole unit of work is safe as long as that work is idempotent across a
// rollback — the same contract `serialTransaction` in agent-team.service relies on.

export function isWriteConflict(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && (error as { code: unknown }).code === "P2034";
}

export interface WriteConflictRetryOptions {
  /** Total tries, including the first (default 4 — the first try plus 3 retries). */
  attempts?: number;
  /** Delay before retry n is baseDelayMs × 2^(n-1), plus up to baseDelayMs of jitter. */
  baseDelayMs?: number;
  /** Injected for tests. */
  sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Run `work`, retrying only P2034 with exponential backoff; the last conflict is rethrown. */
export async function retryOnWriteConflict<T>(work: () => Promise<T>, options: WriteConflictRetryOptions = {}): Promise<T> {
  const attempts = Math.max(1, options.attempts ?? 4);
  const baseDelayMs = options.baseDelayMs ?? 25;
  const sleep = options.sleep ?? defaultSleep;
  for (let attempt = 1; ; attempt++) {
    try {
      return await work();
    } catch (error) {
      if (attempt >= attempts || !isWriteConflict(error)) throw error;
      await sleep(baseDelayMs * 2 ** (attempt - 1) + Math.floor(Math.random() * baseDelayMs));
    }
  }
}
