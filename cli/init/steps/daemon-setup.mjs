// cli/init/steps/daemon-setup.mjs
// The `once`-scoped daemon-setup step for `chorus init` (idea a7c2a3e8). It is the
// reserved sibling slot in the step registry (see registry.mjs / contracts.mjs):
// after credentials are seeded (order 10) and each agent's plugin is installed
// (order 20), this step (order 30) configures the local Chorus daemon and, opt-in,
// installs it as a boot-autostart service.
//
// Owner decisions (elaboration Round 1):
//   - full_preflight    : reuse `daemon install`'s cwds + backend preflight so the
//                         installed service is usable out of the box.
//   - connection_only   : the credential model is Chorus URL + API key only — this
//                         step collects NO provider secrets (AWS_/ANTHROPIC_/…).
//   - default_off        : the interactive prompt defaults to No (opt-in).
//   - explicit_flag      : a non-interactive run (non-TTY OR --yes) installs the
//                         boot service ONLY when --daemon-autostart is passed.
//   - linux_and_mac      : auto-start is real on Linux (systemd) and macOS (launchd);
//                         unsupported platforms write daemon.json + print manual steps.
//   - boot_and_now       : accepting installs AND enables the service (start now +
//                         at every boot) via the shared installService.
//   - report_skip_repair : a re-run where the service is already installed reports
//                         "already configured" and does not rewrite.
//   - ensure_linger      : on Linux the systemd --user service only survives logout
//                         (and starts at boot) with lingering on — installService
//                         ensures it on a fresh install, and any re-run that finds
//                         the systemd unit already installed ensures it too — even
//                         when auto-start is declined / not requested (idempotent,
//                         unit untouched) — so a re-run repairs an existing Linger=no
//                         host. --no-linger opts out.
//
// All collaborators are injected (matching credential-seed.mjs) so the step
// unit-tests with fakes; production uses the real daemon-service / install-config
// modules, and an integration test can drive REAL installService against a fake io.

import { readFileSync } from "node:fs";
import { STEP_SCOPES, OUTCOME_ACTIONS } from "../contracts.mjs";
import { loginFilePath } from "../../credentials.mjs";
import {
  autostartCapability as defaultAutostartCapability,
  detectSupervisor as defaultDetectSupervisor,
  ensureLinger as defaultEnsureLinger,
  installService as defaultInstallService,
  lingerMessages,
  resolveServicePaths as defaultResolveServicePaths,
} from "../../daemon-service.mjs";
import {
  resolveInstallCredentials as defaultResolveInstallCredentials,
  resolveInstallCwds as defaultResolveInstallCwds,
  resolveInstallAgent as defaultResolveInstallAgent,
} from "../../daemon-install-config.mjs";
import { isWakeableAgentType } from "../agent-type-map.mjs";

const STEP_ID = "daemon-setup";
const { INSTALLED, SKIPPED, FAILED } = OUTCOME_ACTIONS;
const out = (action, detail) => ({ stepId: STEP_ID, action, detail });


/**
 * The daemon-setup step body.
 * @param {import("../contracts.mjs").StepContext & {
 *   autostartCapability?: Function, detectSupervisor?: Function,
 *   installService?: Function, ensureLinger?: Function,
 *   resolveServicePaths?: Function, serviceIo?: object,
 *   resolveInstallCredentials?: Function, resolveInstallCwds?: Function,
 *   resolveInstallAgent?: Function,
 *   writeConfig?: Function, readJson?: Function, loginPath?: string,
 *   resolve?: Function, validate?: Function, processCwd?: string,
 * }} ctx
 * @returns {Promise<import("../contracts.mjs").StepOutcome>}
 */
export async function setupDaemon(ctx) {
  const env = ctx.env ?? process.env;
  const io = ctx.io ?? {};
  const isTTY = !!io.isTTY;
  const flags = ctx.flags ?? {};
  const log = typeof io.log === "function" ? io.log : () => {};

  // Injectable collaborators (real defaults in production).
  const capabilityOf = ctx.autostartCapability ?? defaultAutostartCapability;
  const detect = ctx.detectSupervisor ?? defaultDetectSupervisor;
  const install = ctx.installService ?? defaultInstallService;
  const ensureLinger = ctx.ensureLinger ?? defaultEnsureLinger;
  const servicePaths = ctx.resolveServicePaths ?? defaultResolveServicePaths;
  const serviceIo = ctx.serviceIo; // undefined ⇒ daemon-service uses its real defaultIO
  const resolveCreds = ctx.resolveInstallCredentials ?? defaultResolveInstallCredentials;
  const resolveCwds = ctx.resolveInstallCwds ?? defaultResolveInstallCwds;
  const resolveAgent = ctx.resolveInstallAgent ?? defaultResolveInstallAgent;

  // "Non-interactive" for the auto-start decision = non-TTY OR --yes (a --yes run in
  // a TTY must never block on the prompt), matching `daemon install --yes`.
  const nonInteractive = !isTTY || flags.yes === true;
  const skip = nonInteractive; // suppress the resolvers' prompts in non-interactive mode

  // Shared opts threaded into the reused preflight resolvers. undefined deps fall
  // through to the resolvers' real defaults (updateDaemonConfig / readJsonSafe / …).
  const preflightOpts = {
    isTTY,
    skip,
    writeConfig: ctx.writeConfig,
    readJson: ctx.readJson,
    loginPath: ctx.loginPath,
    prompt: io.ask,
    log,
  };

  // Reuse the init step-1 selection (idea broaden-init-plugin-install): map each
  // selected adapter id to its daemon agentType and record whether ANY is a
  // daemon-wakeable backend. Each selected agent's own agents[] entry (with its
  // agentType) was already written by the credential-seed step; here we only need
  // the daemon-level default backend + the wakeability gate below. With NO
  // selection (e.g. this step reused outside `chorus init`), the original
  // prompt-driven behavior is preserved.
  const selection = Array.isArray(ctx.selection)
    ? ctx.selection.filter((id) => typeof id === "string" && id.trim())
    : [];
  const hasSelection = selection.length > 0;

  // Will the daemon actually wake anything? credential-seed (order 10) just wrote each
  // selected agent's `daemonWake` into daemon.json `agents[]` (a TTY opt-in lives there,
  // NOT in flags), so read that file rather than re-derive from the selection/flags. An
  // agent will be woken iff its backend is wakeable AND daemonWake is not false. offline
  // OR daemonWake:false ⇒ not woken.
  const readJson =
    ctx.readJson ??
    ((p) => {
      try {
        return JSON.parse(readFileSync(p, "utf8"));
      } catch {
        return null;
      }
    });
  const cfgFile = readJson(ctx.loginPath ?? loginFilePath());
  const configuredAgents =
    cfgFile && Array.isArray(cfgFile.agents) ? cfgFile.agents.filter((a) => a && typeof a === "object") : [];
  const willWake = configuredAgents.some(
    (a) => isWakeableAgentType(a.agentType) && a.daemonWake !== false,
  );

  // 1. Preflight. With an init SELECTION, credential-seed (order 10) already wrote
  //    each selected agent into daemon.json `agents[]` with its OWN cwds + agentType
  //    — the authoritative per-agent config. The flat top-level `cwds`/`agent` are a
  //    DEPRECATED single-agent leftover (persisting them here leaked a duplicate agent
  //    config OUTSIDE the array), so we do NOT write them for a selection. Without a
  //    selection (this step reused outside `chorus init`) we keep the original
  //    single-agent preflight: persist top-level cwds + the resolved/prompted backend.
  //    Connection-only either way: no provider secrets.
  try {
    if (!hasSelection) {
      await resolveCwds(flags, preflightOpts);
      await resolveAgent(flags, env, { ...preflightOpts, errLog: log });
    }
  } catch (err) {
    return out(FAILED, `daemon preflight failed: ${err?.message ?? String(err)}`);
  }

  // 1b. Capability gate: if NO configured agent will be woken (every one is offline, or
  //     a wakeable backend the operator left opted-out with daemonWake:false), the daemon
  //     has nothing to wake. Their agents[] entries are already persisted (credential-seed)
  //     for the `chorus mcp` proxy; skip the auto-start prompt AND the service install.
  if (hasSelection && !willWake) {
    // Say WHY, not just what. Reporting only the end state sent operators looking
    // for a typo in --daemon-wake when the real cause was that the flag applied to
    // nobody, or that waking was never asked for.
    log("[chorus agents add] no agent is enabled for daemon waking — the daemon would wake no local backend.");
    log("[chorus agents add] enable it with --daemon-wake <agent> (or --daemon-wake-all); "
      + "check the current state with `chorus agents` (wake:off marks an opted-out agent).");
    log("[chorus agents add] agents' keys are configured in ~/.chorus/daemon.json for `chorus mcp`.");
    return out(SKIPPED, "no agent enabled for daemon waking — agents[] persisted; boot service not installed");
  }

  // Linger outcome → log lines (warnings included; this step has a single log sink).
  const logLinger = (outcome) => {
    for (const m of lingerMessages(outcome)) log(`[chorus agents add] ${m.text}`);
  };

  const manual = () => {
    log("[chorus agents add] daemon config written to ~/.chorus/daemon.json.");
    log("[chorus agents add] start the daemon yourself: `chorus daemon` (foreground) or `chorus daemon -d` (background).");
  };

  // Repair lingering on an ALREADY-installed systemd unit (decision: ensure_linger).
  // Runs on every path that leaves the unit alone — including a declined / not
  // requested auto-start — because the unit is already there and only lingering
  // is missing. Never installs or rewrites anything. Returns a SKIPPED-detail note.
  const repairInstalledLinger = (sup = detect(serviceIo)) => {
    if (flags.noLinger === true || sup.kind !== "systemd" || !sup.installed) return "";
    const linger = ensureLinger(serviceIo);
    logLinger(linger);
    return linger.result === "enabled" ? "; enabled lingering"
      : linger.result === "already" ? ""
      : "; lingering NOT enabled — see warning";
  };

  // 2. Capability gate (decision: linux_and_mac). Only offer auto-start where a real
  //    boot service exists; unsupported platforms write the config + print manual steps.
  const capability = capabilityOf(serviceIo);
  if (capability === "unsupported") {
    const platformLabel = serviceIo?.platform ?? process.platform;
    manual();
    return out(SKIPPED, `daemon.json written; auto-start unsupported on ${platformLabel} — start with 'chorus daemon'`);
  }

  // 3. Decide whether to install (decision: default_off / explicit_flag).
  if (nonInteractive) {
    if (flags.daemonAutostart !== true) {
      manual();
      const note = repairInstalledLinger();
      return out(SKIPPED, `daemon.json written; pass --daemon-autostart to install the boot service${note}`);
    }
  } else {
    const answer = typeof io.ask === "function"
      ? String((await io.ask("Install & enable the Chorus daemon to auto-start on boot? [y/N]: ")) ?? "").trim()
      : "";
    if (!/^y(es)?$/i.test(answer)) {
      manual();
      const note = repairInstalledLinger();
      return out(SKIPPED, `declined auto-start; daemon.json written — start with 'chorus daemon'${note}`);
    }
  }

  // 4. Idempotency short-circuit (decision: report_skip_repair) — BEFORE the
  //    credential gate, so an already-installed healthy re-run neither re-validates
  //    (which could fail on a transient server outage) nor rewrites the unit. A
  //    missing/absent service falls through to install (which repairs the drift).
  const sup = detect(serviceIo);
  if ((sup.kind === "systemd" || sup.kind === "launchd") && sup.installed) {
    // The unit is left alone, but an existing install may predate the linger
    // guarantee — ensure it now so a re-run fixes "daemon dies at SSH logout".
    const note = repairInstalledLinger(sup);
    return out(SKIPPED, `daemon already configured for auto-start (${sup.kind}) — left unchanged${note}`);
  }

  // 5. Credential validate-or-abort gate — reached only when actually installing.
  //    Reuse the SAME guarantee as `daemon install`: resolve → server-validate the
  //    key → (for the legacy single-agent path) persist url+key+identity; abort
  //    (install nothing) on failure. With an init SELECTION the per-agent creds are
  //    already in agents[] (credential-seed) and resolveCredentials falls back to
  //    agents[0], so we VALIDATE ONLY (no-op writeConfig) — persisting the flat
  //    top-level url/apiKey/identity here would re-introduce the deprecated
  //    outside-the-array agent config. This does NOT lean on credential-seed, whose
  //    SKIPPED path performs no server validation and whose FAILED outcome does not
  //    stop runInit.
  let cred;
  try {
    cred = await resolveCreds(flags, env, {
      isTTY,
      skip,
      resolve: ctx.resolve,
      validate: ctx.validate,
      writeConfig: hasSelection ? () => {} : ctx.writeConfig,
      prompt: io.ask,
      log,
      errLog: log,
    });
  } catch (err) {
    return out(FAILED, `credential preflight failed: ${err?.message ?? String(err)}`);
  }
  if (!cred || !cred.ok) {
    return out(FAILED, "credentials could not be resolved/validated — no boot service installed");
  }

  // 6. Install & enable the boot service (decision: boot_and_now).
  const cwdList = Array.isArray(flags.cwd) ? flags.cwd : typeof flags.cwd === "string" ? [flags.cwd] : [];
  const spec = {
    ...servicePaths(env),
    // cwds/agent live in daemon.json (persisted above); the unit carries neither.
    cwds: cwdList,
    chorusOnly: flags.chorusOnly === true,
    workspace: flags.workspace === true,
    workingDir: ctx.processCwd ?? process.cwd(),
    noLinger: flags.noLinger === true,
  };
  const r = install(spec, serviceIo);
  if (r && r.installed) {
    log("[chorus agents add] daemon installed & enabled — it will auto-start on boot.");
    for (const s of r.steps ?? []) log(`[chorus agents add]   ${s}`);
    logLinger(r.linger);
    return out(INSTALLED, `boot service installed (${r.platform}); manage with 'chorus daemon status|stop|restart|logs'`);
  }
  return out(FAILED, `service install failed: ${r?.error ?? "unknown error"}`);
}

/** @type {import("../contracts.mjs").InitStep} */
export const daemonSetupStep = {
  id: STEP_ID,
  order: 30, // after credential-seed (10) and plugin-install (20)
  scope: STEP_SCOPES.ONCE,
  run: setupDaemon,
};
