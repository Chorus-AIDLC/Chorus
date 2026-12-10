# Technical Design: Chorus × Antigravity CLI (agy)

## Overview

agy gets a first-class Chorus port, built the same way as the Kiro port:

- **Assets:** the plugin assets are served from the connected Chorus instance (`/public/agy-plugin/`), and
  the `chorus` CLI (npm `@chorus-aidlc/chorus`) installs them.
- **Daemon:** the daemon wakes agy headlessly.
- **MCP:** agy-native. agy connects to Chorus MCP itself, so the same tools its hooks react to go
  through the agy tool loop.

Evidence: agy hooks, plugins and build-plugins docs; headless, CLI reference and MCP docs
(antigravity.google/docs/{hooks,plugins,build-plugins,cli/headless,cli/reference,mcp}); and
bedrock-access-gateway `docs/Usage.md` "Using the Antigravity CLI (agy)".

## Packaging evaluation (T1 records the result here)

The elaboration decision says: evaluate the existing plugin first, then decide on npm vs git distribution.

| Option | How | Pros | Cons / risk |
|---|---|---|---|
| A. Reuse `public/chorus-plugin` via `agy plugin import claude` | agy migrates the Claude Code plugin | No new assets | Claude hook events and payloads (`SubagentStart`, `hook_event_name`, plain-text stdout) don't match agy (`injectSteps` JSON, `conversationId`, `invoke_subagent`). The scripts read `CLAUDE_*` env. Expect partial results at best. **T1 must try it and record what survives.** |
| B. `.antigravity-plugin/plugin.json` inside `public/chorus-plugin` | Multi-provider directory | One tree | Component dirs (`skills/`, `hooks.json`) must sit at the plugin root, so they'd collide with the Claude layout and skill names. The hook contract still differs. |
| C. Dedicated `public/agy-plugin/`, installed by the `chorus` CLI (npm) | Like Kiro: the CLI fetches assets from the instance and writes them into agy's plugin dir | Matches the "CLI auto-install + auto-config" decision. The version always matches the server. No extra registry. | One more asset tree to keep at parity (parity tests already exist). |
| D. Standalone npm package (e.g. `packages/chorus-agy`, like `chorus-pi` / `chorus-hermes`) | Publish the plugin tree as its own npm package. The `chorus` CLI (or `npx`) stages it from `node_modules` and runs `agy plugin install <dir>` | Versioned independently, works offline after install, has a precedent in other ports | Another package to publish and version-bump. The plugin version can drift from the server's skill docs. agy can't install from npm itself, so a CLI step is still needed. |
| E. Git repo as the plugin source (`agy plugin install https://github.com/...`) | agy-native install | agy manages updates | The plugin isn't at the repo root. The URL key can't be auto-configured. Needs a published repo or subpath support (unverified). |

**Decision (Felix Chan, 2026-12-05, idea comment): option C.** The work proceeds in yolo/full-auto mode.
On the key-on-disk question, which was left open: the agent decided on env-variable expansion in the MCP `headers`
if agy supports it, falling back to a 0600 file (the same posture as the Codex/Hermes ports). T1 still records the
evidence for A, B, D and E below for the audit trail, but the asset location is fixed at `public/agy-plugin/`.

~~Working hypothesis: C.~~ The original planning text follows: This is not a commitment; T1 decides. T1 MUST assess every option A–E
against the evidence (what `agy plugin import claude` actually yields, whether D's publish and version
burden is acceptable, and whether E accepts a subdirectory URL). It then records the chosen option and
why the others were rejected. If T1 picks something other than C, T1 updates the asset location in this
design and the `agy-plugin-templates` spec, and T2 follows that choice. Any option may be combined
with E as an optional extra distribution path.

**Install script:** no standalone `install-agy.sh`. The elaboration Q3 answer asked for CLI
auto-install/config like the other ports, and `public/install-kiro.sh` is already a stub that
deprecates in favor of `chorus agents add`. The Q5 "install-agy.sh" wording is satisfied by the CLI
path.

Install target: the CLI either places the plugin dir at `~/.gemini/config/plugins/chorus/` or runs
`agy plugin install <staged-local-dir>` so agy's registry marks it enabled. T1 decides which one
(see the probe list) and checks it with `agy plugin list --json` and `agy plugin validate --strict`.

## Architecture

```
chorus agents add --agents agy
   └─ installAgy(): fetch /agy-plugin/manifest.txt + assets ─► stage ─► agy plugin install <staged dir>
                    agy mcp add --type http -H "Authorization: Bearer <cho_>" chorus <url>/api/mcp; chmod 600
                    seed cho_ key in ~/.chorus/daemon.json
chorus daemon ── wake(idea) ─► AgySpawner
   agy --input-format stream-json --output-format stream-json [--conversation <id>] <permission flags>
   stdin: {"event":"user","message":{"content":"<prompt>"}}  (then close)
   env: CHORUS_DAEMON_HEADLESS=1 CHORUS_URL CHORUS_API_KEY CHORUS_AGENT_PROFILE
   parse NDJSON: init.conversation_id → anchor map; step_update → transcript/activity; result → usage/status
agy session ── hooks.json (cwd = plugin root) ─► scripts/*.sh ─► chorus-api.sh ─► Chorus REST/MCP
```

## Module contracts

### Hook I/O (agy contract)
- Input: JSON on stdin. Common fields: `conversationId`, `workspacePaths`, `transcriptPath`, `cwd`,
  `modelName`, `lastUserInput`, `hookEventName`. `PreToolUse`/`PostToolUse` add `toolCall.{id,name,args}`.
  `Stop` adds `terminationReason` and `fullyIdle`.
- Output: JSON on stdout. Context goes out as `{"injectSteps":[{"systemMessage":{"systemMessage":"<text>"}}]}`,
  and a no-op is `{}`. PreToolUse returns `{"decision":"allow"}` by default. Under `CHORUS_PERMISSION_MODE=chorus`
  it returns `auto_approve` for Chorus MCP, `read_file` and `send_message` only from a subagent to its own root conversation (`conversationId != rootConversationId`, `Recipient == rootConversationId`; fails closed without jq), and `deny` otherwise (T1 P7). A hook must never fail
  the turn: always exit 0 with valid JSON, and log diagnostics to stderr.
- Common fields also include `rootConversationId`, the main/sub discriminator (T1 P6).
- Chorus tool detection: lazy MCP calls arrive as `call_mcp_tool` with `args.ServerName:"chorus"` (the global
  server name the installer registers; there is no plugin namespacing because the plugin ships no MCP) and
  `args.ToolName`. Eager calls arrive as `mcp_chorus_<toolName>`, i.e. `mcp_chorus_chorus_*` since every Chorus tool is
  named `chorus_*`. The matcher is `call_mcp_tool|mcp_chorus_chorus_.*`, which excludes servers named `chorus_x`.
- Restricted posture without jq fails closed: `call_mcp_tool` is auto-approved only if the payload contains exactly one
  `"ServerName"` key and it is `chorus`, so decoys in `lastUserInput`, `Arguments` or results are denied (T2 review B1).
- Main-agent heartbeat: as in the Claude/Kiro plugins, the main agent has no separate Chorus session (its checkin is
  its identity), so `main_session_uuid` stays unset and the Stop heartbeat is a parity no-op. Only subagent sessions
  are created and closed.
  `args.Arguments` was captured as a JSON object (fixtures); the first probe print rendered it Python-style.
  Scripts pattern-match UUIDs so that either form works (T1 P5).
- State: `STATE_DIR=${CHORUS_STATE_DIR:-$PLUGIN_DATA}`, where agy sets the writable
  `~/.gemini/antigravity-cli/plugin_data/chorus`, keyed by `conversationId`.
  It never writes into the read-only plugin root.
- Scripts must be Bash 3.2 compatible, jq-optional like the Kiro/Claude scripts, and reuse the
  `resolve-spec-mode.sh` byte-identical copy.

### Hook mapping (parity)
| Claude Code plugin | agy plugin |
|---|---|
| SessionStart → checkin + spec mode context | `SessionStart` → `injectSteps.systemMessage`. Full checkin only when `conversationId == rootConversationId`; subagent SessionStart gets sub-agent context instead. |
| PostToolUse submit_proposal / submit_for_verify / verify_task reminders | `PostToolUse` matcher `call_mcp_tool\|mcp_chorus_chorus_.*`, filtered on `ServerName:"chorus"` + `ToolName` |
| PreToolUse Agent / SubagentStart / SubagentStop (sub-agent sessions) | Open: `PostToolUse` on `invoke_subagent` (the sub `conversationId` is in `result`) or the subagent's own SessionStart (`conversationId != rootConversationId`). Close: the subagent's `Stop` with `fullyIdle:true`. PostToolUse does **not** close it, because `invoke_subagent` returns immediately and the subagent runs async (T1 P6). |
| UserPromptSubmit reminders | `PreInvocation` with `invocationNum == 0`, injected only when changed (the docs warn that repeated injections accumulate) |
| SessionEnd / TeammateIdle | `Stop` with `fullyIdle == true` → heartbeat/checkout. There is no SessionEnd, so idle sessions age out through the server's 1h inactivity rule. |

### MCP wiring (agy-native)
~~The plugin's `mcp_config.json` declares server `chorus`…~~ **Superseded by T1 P5:** the plugin ships no
`mcp_config.json`, and the installer registers a global server via `agy mcp add`. The original candidates are kept for the record: Credential strategy, in order of preference
(T1 verifies each):
(Superseded by T1 P5: agy does not expand env; the installer uses `agy mcp add` + a 0600 file.)
1. env expansion in headers (`${env:CHORUS_API_KEY}` or `${CHORUS_API_KEY}`), which keeps the key off disk
   like Kiro does;
2. a plugin `variables` entry (`CHORUS_API_KEY`) supplied non-interactively;
3. the installer writes a global `~/.gemini/config/mcp_config.json` entry via `agy mcp add --type http -H`
   (the key on disk with mode 0600, same posture as the Codex/Hermes ports).

### Daemon backend
- Binary resolution: `agy` on PATH, override `CHORUS_AGY_PATH`, the Windows `.cmd` shim pattern from
  kiro-spawner, and a visible error when it's missing.
- Prompt: `--input-format stream-json --output-format stream-json` with no `-p`. Write one
  `{"event":"user","message":{"content":…}}` line to stdin, then close it (T1 P2). Prompts never go on the argv.
- Anchoring: the `init.conversation_id` from stream-json goes into `~/.chorus/agy-sessions.json`
  (anchor → conversation id). Resume uses `--conversation <id>`, never `-c` (most recent, which would
  cross-contaminate). Ownership checks follow kiro-session-ownership.
- Permission mode: `yolo` → `--dangerously-skip-permissions`. `chorus` → no skip flag, plus the env var
  `CHORUS_PERMISSION_MODE=chorus`, so the plugin's PreToolUse hook auto-approves Chorus MCP and `read_file` and
  denies everything else (T1 P7). Anything not approved is auto-denied headless and listed in `result.denied_actions`.
  The default is yolo.
- Transcript/usage: built from `step_update` / `result` events. Fall back to `transcriptPath` JSONL
  (`~/.gemini/antigravity-cli/brain/<conversationId>/.system_generated/logs/transcript_full.jsonl`, the path
  observed in real hook payloads. The docs say `transcript.jsonl`, and both files exist on disk (T1 verified); prefer `transcript_full.jsonl`. Read `transcriptPath` from a hook or that dir
  rather than hardcoding).
- Wake errors: non-SUCCESS `result.status`, auth-required stderr, and gateway errors map onto the existing
  wake-error taxonomy with source `agy`.
- `chorus agents run agy`: a session-sync adapter (`cli/cli-session-sync/agy.mjs`) using the self-id
  contract (agy generates the id).

### Model configuration (environment, not plugin)
Model settings belong to the user. `docs/CONNECT_AGY.md` documents the
`~/.gemini/config/config.json` `gateway` + `models` block for bedrock-access-gateway with
`global.anthropic.claude-opus-5-5` (`supportsThinking`, `supportsThoughtCirculation`, `supportsImages`;
`wireProtocol: genai`; https unless localhost). The installer does not touch the model config.

## T1 verification probes (record outcomes in this section before T2–T4 start)
1. Install and version: `agy --version`. Does headless work with the gateway and no Google sign-in?
2. Gateway config with Opus 5.5: `agy models`, `agy -p "hi" --output-format json`.
3. `agy plugin import claude` on the installed Claude Code Chorus plugin: what loads, and what breaks.
4. Plugin install mechanics: local dir install vs dropping into `~/.gemini/config/plugins/`; GitHub URL
   with a subpath; `validate --strict`.
5. MCP: env/variable expansion in `headers`; tool naming (`call_mcp_tool` `ServerName`); lazy vs eager.
6. Hooks: capture real stdin payloads for SessionStart, PostToolUse(call_mcp_tool), and
   Pre/PostToolUse(invoke_subagent), Stop; confirm that `injectSteps` reaches the model.
7. Headless: prompt via stdin; `--conversation` resume; the permission flags available on Linux.

## T1 findings (agy 1.5.25, Linux x64, 2026-12-05) — authoritative for T2–T6

Environment: `agy` 1.5.25, installed from `https://antigravity.google/cli/install.sh`'s release manifest
(`cli_linux_x64.tar.gz`, sha512 checked) into `~/.local/bin/agy`. `~/.gemini/config/config.json` (0600) holds
`gateway {enabled, url: <bedrock-access-gateway>/api, apiKey, wireProtocol: "genai"}` and `models.defaultModelId:
global.anthropic.claude-opus-5-5`, plus a model list (Opus 5.5 and Sonnet 5.5, each with supportsThinking /
supportsThoughtCirculation / supportsImages). No Google sign-in is needed when the gateway is enabled.

### P1 — Gateway + Opus 5.5 ✅
- `agy models` →
  `global.anthropic.claude-opus-5-5	Claude Opus 5.5` / `global.anthropic.claude-sonnet-5-5	Claude Sonnet 5.5`
- `agy -p "Reply with exactly: pong" --output-format json` →
  `{"conversation_id":"13ce09cb-…","status":"SUCCESS","response":"pong\n","duration_seconds":1.79,"num_turns":1,"usage":{…}}`
- Hook payloads report `"modelName":"global.anthropic.claude-opus-5-5"`.

### P2 — headless prompt input + resume ✅ (contract change vs. draft)
- `-p` takes **its value as the prompt**. `-p -` is a literal "-", a bare `-p` swallows the next flag, and `-p=`
  is rejected as an empty prompt. To keep the prompt off argv, T4 MUST use
  `agy --input-format stream-json --output-format stream-json [flags]` (no `-p`) and write one line to stdin:
  `{"event":"user","message":{"content":"<prompt>"}}`, then close stdin. `--input-format stream-json` requires
  `--output-format stream-json`. A message without `event` fails with `stream input message is missing the "event" field`.
- Resume: `--conversation <id>` works with `-p` and with stream-json stdin (same `conversation_id`, `num_turns`
  incremented, prior context recalled). Never use `-c`.
- Stream events: `{"event":"init","conversation_id":…,"init":{cwd,tools,permission_mode}}`, then
  `{"event":"step_update","step_update":{conversation_id,step_index,state:ACTIVE|DONE,step_type
  (user_input|agent_response|system_message|checkpoint|…),text_delta?,usage?}}`, then
  `{"event":"result","result":{conversation_id,status,response,error?,duration_seconds,num_turns,usage,denied_actions?,finished_reason?}}`.
  Error example: `status:"ERROR","finished_reason":"error","error":"…"`.

### P3 — `agy plugin import <claude plugin dir>` (option A) ❌ insufficient
Importing `~/.claude/plugins/cache/chorus-plugins/chorus/0.21.0`:
- installed 14 skills, 3 agents, 1 MCP server, and hooks for SessionStart and PreToolUse(`invoke_subagent`
  mapped from Agent);
- **skipped** PostToolUse `.*chorus_pm_submit_proposal` / `.*chorus_submit_for_verify` / `.*chorus_admin_verify_task`
  ("no tool matches it", because agy MCP calls are `call_mcp_tool`), EnterPlanMode/ExitPlanMode, SessionEnd,
  SubagentStart/Stop, TaskCompleted, TeammateIdle and UserPromptSubmit;
- left `serverUrl: "${CHORUS_URL}/api/mcp"` and `Bearer ${CHORUS_API_KEY}` unexpanded. agy does not expand env in
  MCP configs (see P5), so MCP would not connect. The imported scripts still speak the Claude contract (plain text
  stdout, `CLAUDE_*` env).

The imported plugin was uninstalled after the probe. Conclusion: skills/agents could be borrowed mechanically, but
hooks and MCP need agy-specific work.

### P4 — plugin install mechanics ✅
- `agy plugin validate [--strict] <dir>` works. Missing `logo` is only info; strict fails on warnings.
- `agy plugin install <local dir>` copies to `~/.gemini/config/plugins/<name>/` and reports it **enabled**
  (`agy plugin list --json` → `{name, enabled:true, version, source:"antigravity", path, skills, hooks}`).
  Reinstalling requires `agy plugin uninstall <name>` first.
- `agy plugin install https://github.com/Chorus-AIDLC/Chorus/tree/main/public/chorus-plugin` starts
  `Cloning plugin from https://github.com/Chorus-AIDLC/Chorus.git...`, i.e. it clones the **whole repo**. It did not
  finish within 90 s. Option E is impractical from the monorepo.

### P5 — MCP wiring ✅ (credential strategy resolved)
- `agy plugin validate` on a plugin `mcp_config.json` with `Bearer ${CHORUS_API_KEY}` / `${env:CHORUS_API_KEY}`:
  `"${CHORUS_API_KEY} isn't declared in "variables", so it's passed as is"` and
  `"${env:…} is passed as is: MCP configs don't expand environment variables"`.
  Declared `variables` require the interactive `/plugin` setup dialog, and install leaves the plugin disabled, which
  is unusable for headless or auto-config.
- **Decision:** the plugin ships **no** `mcp_config.json`. The installer registers Chorus as a global HTTP MCP
  server: `agy mcp add --type http -H "Authorization: Bearer <cho_key>" chorus <CHORUS_URL>/api/mcp`, which writes
  `~/.gemini/config/mcp_config.json`. The installer then `chmod 600`s that file (agy creates it as 0644). The key is
  stored on disk at 0600, the same posture as Codex/Hermes. An env-reference option does not exist.
- Tool calls arrive as lazy `call_mcp_tool` with `args.ServerName:"chorus"`, `args.ToolName:"chorus_get_idea"`,
  `args.Arguments:"{'ideaUuid': '…'}"`. Correction (T2): the captured fixtures show `Arguments` as a JSON object; the earlier Python-style rendering
  came from the probe's own `str()` printout. Scripts still pattern-match UUIDs, so they handle both forms. Original note: scripts
  must not `jq` it. Extract UUIDs with a regex instead. The `PostToolUse` payload adds `result` (the tool text) and `error`.

### P6 — hooks ✅ (captured payloads)
- Plugin hooks run with **cwd = plugin root** and env `PLUGIN_ROOT`, `PLUGIN_DATA`
  (`~/.gemini/antigravity-cli/plugin_data/<plugin>`, writable — use it for state), `ANTIGRAVITY_CONVERSATION_ID`, and
  the parent environment (e.g. `CHORUS_URL`, `CHORUS_API_KEY`, `CHORUS_DAEMON_HEADLESS` from the daemon).
- Common fields include an undocumented **`rootConversationId`**, which is equal to `conversationId` for the main
  agent and set to the parent for subagents. This is the main/sub discriminator.
- SessionStart output `{"injectSteps":[{"systemMessage":{"systemMessage":"PROBE-MARKER…zanzibar"}}]}`
  **reached the model** (it quoted "zanzibar" and attributed it to a SessionStart hook).
- SessionStart **also fires for each subagent** (`conversationId` = sub id, `rootConversationId` = root). T2 must
  inject the full checkin only when `conversationId == rootConversationId`, and inject sub-agent context otherwise.
- `invoke_subagent` PreToolUse args: `{Prompt, Role, TypeName}` (single spec here; the docs allow `Subagents[]`).
  PostToolUse `result` starts with `Created the following subagent:\n{"conversationId": "<sub>", "logAbsoluteUri": …}`.
  The call returns immediately while the subagent runs async, so **the sub-agent session closes on the subagent's own
  `Stop` with `fullyIdle:true`**, not on PostToolUse. Subagents reply via `send_message {Recipient: <root>, Message}`.
- `Stop`: `{executionNum, terminationReason:"NO_TOOL_CALL", fullyIdle, continuationActive, error}`. The root got
  `fullyIdle:false` while its subagent was still running, then `true` at the end.
- `PreInvocation`/`PostInvocation` fire on every model call (`invocationNum` resets per execution).

### P7 — permissions ✅
- Headless without `--dangerously-skip-permissions`: tools needing approval are **auto-denied** (not blocked).
  `result.denied_actions:[{"action":"command","display_name":"Bash"}]` / `{"action":"mcp",…}` and stderr advice.
- `--dangerously-skip-permissions` (yolo) runs everything, including Chorus MCP and subagents.
- **Restricted `chorus` posture, decided:** no skip flag; the daemon sets `CHORUS_PERMISSION_MODE=chorus`, and the
  plugin's PreToolUse hook (matcher `*`) returns `{"decision":"auto_approve"}` for `call_mcp_tool` with
  `ServerName:"chorus"` and for `read_file`, and `{"decision":"deny","reason":…}` for everything else. Verified live:
  read_file ✅, Chorus `chorus_get_idea` ✅, `run_command` denied by the hook and no file written ✅. An alternative is
  allow rules in `settings.json`, but that would mutate the user's global settings.

### Packaging decision
| Option | Outcome |
|---|---|
| A import claude | Rejected: P3 dropped all post-tool reminders, sub-agent and session-end hooks, and left MCP unexpanded. |
| B multi-provider manifest | Rejected: same hook-contract mismatch as A, and agy needs component dirs at the plugin root, which collides with the Claude layout. |
| **C dedicated `public/agy-plugin/` + CLI install** | **Chosen (Felix, idea comment).** Matches P4 (`agy plugin install <staged dir>`) and P5 (installer-written MCP). |
| D standalone npm package | Rejected: adds a publish/version surface. The CLI step is still needed because agy can't install from npm. No benefit over C. |
| E git source | Rejected: P4 showed a full monorepo clone (>90 s), and auto-config of URL and key is impossible. |

### Contract deltas from the draft (binding for T2–T4)
1. The plugin has no `mcp_config.json`. MCP comes from `agy mcp add` by the installer (P5).
2. The daemon feeds the prompt with stream-json stdin and no `-p` (P2).
3. Sub-agent sessions open on `invoke_subagent` PostToolUse (the sub id is in `result`) or on the subagent's own
   SessionStart (`conversationId != rootConversationId`), and close on the subagent's `Stop` `fullyIdle:true` (P6).
4. State lives in `$PLUGIN_DATA`, keyed by `conversationId`.
5. `chorus` permission posture uses the plugin's PreToolUse decisions (P7).
6. Parse `call_mcp_tool` `Arguments` with a regex, not JSON (P5).

## Risks & mitigations
- **Gateway/agy version drift.** agy is updated frequently (1.5.x). Pin the tested version in the docs, and
  make the scripts tolerant of unknown fields.
- **Repeated context injection.** Inject only on SessionStart and on change.
- **No SessionEnd event.** Rely on Stop plus server inactivity, and document it.
- **Key on disk** if env expansion isn't supported: use 0600 files and document the posture.
- **Hallucinated flags.** Every agy flag, config key and payload field must be checked against the docs
  or a live probe (T1). Do not rely on memory.
