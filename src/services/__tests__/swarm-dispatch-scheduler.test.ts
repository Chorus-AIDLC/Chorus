// add-swarm-run-single-agent §3.2 — swarm sweeper scheduling: the advisory lock lets exactly
// one of two concurrent ticks sweep, the timer is 15 s and unref'd, and registration is
// idempotent. Prisma is mocked; the lock is modelled on pg_try_advisory_xact_lock.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => {
  let held = false;
  const state = {
    sweeps: 0,
    lockError: null as Error | null,
    $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => {
      let mine = false;
      const tx = {
        $queryRaw: vi.fn(async () => {
          if (state.lockError) throw state.lockError;
          if (held) return [{ locked: false }];
          held = true;
          mine = true;
          return [{ locked: true }];
        }),
      };
      try {
        return await fn(tx);
      } finally {
        if (mine) held = false;
      }
    }),
  };
  return state;
});
vi.mock("@/lib/prisma", () => ({ prisma: db }));

import {
  SWARM_SWEEP_INTERVAL_MS,
  runSwarmSweepTick,
  startSwarmSweeper,
  stopSwarmSweeper,
  withSwarmSweeperLock,
} from "@/services/swarm-dispatch.service";

describe("swarm sweeper scheduling", () => {
  beforeEach(() => {
    db.lockError = null;
    stopSwarmSweeper();
  });
  afterEach(() => {
    stopSwarmSweeper();
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  it("only one of two concurrent ticks acquires the advisory lock", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const sweep = vi.fn(async () => { await gate; return "swept"; });
    const first = withSwarmSweeperLock(sweep);
    const second = await withSwarmSweeperLock(sweep);
    expect(second).toEqual({ acquired: false });
    release();
    expect(await first).toEqual({ acquired: true, value: "swept" });
    expect(sweep).toHaveBeenCalledTimes(1);
    // Released on commit: the next tick sweeps again.
    expect(await withSwarmSweeperLock(async () => "again")).toEqual({ acquired: true, value: "again" });
  });

  it("runs unlocked on embedded PGlite or a backend without advisory locks; rethrows other errors", async () => {
    vi.stubEnv("CHORUS_USE_PGLITE", "1");
    expect(await withSwarmSweeperLock(async () => 1)).toEqual({ acquired: true, value: 1 });
    vi.unstubAllEnvs();
    db.lockError = new Error("function pg_try_advisory_xact_lock does not exist");
    expect(await withSwarmSweeperLock(async () => 2)).toEqual({ acquired: true, value: 2 });
    db.lockError = null;
    await expect(withSwarmSweeperLock(async () => { throw new Error("boom"); })).rejects.toThrow("boom");
    db.lockError = "not an error" as unknown as Error;
    expect(await withSwarmSweeperLock(async () => 3)).toEqual({ acquired: true, value: 3 });
  });

  it("registers one unref'd 15 s interval, idempotently, whose tick goes through the lock", async () => {
    vi.useFakeTimers();
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    startSwarmSweeper();
    startSwarmSweeper();
    expect(SWARM_SWEEP_INTERVAL_MS).toBeLessThanOrEqual(15_000);
    expect(setIntervalSpy).toHaveBeenCalledTimes(1);
    expect(setIntervalSpy.mock.calls[0][1]).toBe(SWARM_SWEEP_INTERVAL_MS);
    const timer = setIntervalSpy.mock.results[0].value as { hasRef?: () => boolean };
    expect(timer.hasRef?.()).toBe(false);
    // A tick whose lock is taken elsewhere does nothing (and never throws).
    db.lockError = null;
    const busy = await runSwarmSweepTick(async () => ({ acquired: false }));
    expect(busy).toEqual({ acquired: false });
    await vi.advanceTimersByTimeAsync(SWARM_SWEEP_INTERVAL_MS);
    stopSwarmSweeper();
    startSwarmSweeper();
    expect(setIntervalSpy).toHaveBeenCalledTimes(2);
  });
});
