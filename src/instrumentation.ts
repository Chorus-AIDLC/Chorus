export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    // Startup security check (GitHub issue #559): logs only, never throws,
    // never sets a fallback secret. Must run before any service is loaded.
    const { warnOnInsecureNextAuthSecret } = await import("./lib/secret-check");
    warnOnInsecureNextAuthSecret();
    await import("./services/notification-listener");
    // Daily pending digest (add-pending-actions-view D9): hourly in-process tick,
    // advisory-locked so one instance produces digests.
    const { startPendingDigestScheduler } = await import("./services/pending-digest.service");
    startPendingDigestScheduler();
    // Swarm sweeper (add-swarm-run-single-agent §3.2): 15 s in-process tick,
    // advisory-locked so one instance sweeps per tick; drives attempt timeouts,
    // retries, dispatch and the completion outbox with no client open.
    const { startSwarmSweeper } = await import("./services/swarm-dispatch.service");
    startSwarmSweeper();
  }
}
