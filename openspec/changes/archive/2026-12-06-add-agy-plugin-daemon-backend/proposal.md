# Proposal: Chorus plugin + daemon backend for Antigravity CLI (agy)

## Why

Google Antigravity CLI (`agy`) can now run on Amazon Bedrock models through
bedrock-access-gateway, which added a Gemini API surface (`/api/v1beta`) in commit
`7e7619f` (2026-12-03). That puts `agy` on the same `global.anthropic.claude-opus-5-5` model
Chorus agents already use. Chorus supports Claude Code, Codex/TRAE, OpenClaw, Kiro, Pi, dsh and
Hermes. agy users can't join the AI-DLC loop today: no Chorus MCP wiring, no lifecycle hooks, and the
daemon can't wake them.

## What Changes

- **New agy-native plugin asset set** (default location `public/agy-plugin/`, subject to T1's packaging decision), in agy's documented plugin layout:
  `plugin.json`, `hooks.json`, `mcp_config.json`, `skills/`, `agents/`, `rules/` and `scripts/`.
  It contains:
  - the Chorus MCP server, via agy's own MCP support;
  - the AI-DLC skills, copied from the shared skill docs;
  - hooks at Claude Code plugin parity:
    - SessionStart: checkin context injection;
    - PostToolUse: submit/verify reminders;
    - `invoke_subagent` Pre/PostToolUse: sub-agent session tracking;
    - Stop: session upkeep.
- **CLI auto-install and auto-config.** `chorus agents add --agents agy` (and `chorus init` /
  upgrade-plugins) installs the plugin, writes the Chorus MCP URL and per-agent `cho_` credential,
  and registers agy like the other ports. No separate manual installer.
- **New daemon backend `agy`.** It wakes headless `agy -p` with `--output-format stream-json`,
  anchors each idea to agy's `conversation_id`, resumes with `--conversation <id>`, maps the permission
  mode, classifies wake errors, and syncs interactive `chorus agents run agy` sessions.
- **Server/UI recognition.** Adds the `agy` client type, wake-error source, presence label, an install guide
  tab, and i18n strings.
- **Docs.** Adds `docs/CONNECT_AGY.md` (including the bedrock-access-gateway setup for agy) and updates
  daemon/other-agent docs and the `chorus-cli`/`docs` skill docs on both surfaces.
- **Packaging evaluation first.** Before building, T1 evaluates the five options in `design.md` (A–E)
  and records the choice there:
  - A: reuse the existing Claude Code plugin through `agy plugin import claude`;
  - B: a multi-provider `.antigravity-plugin/` manifest;
  - C: a dedicated asset tree installed by the CLI (working hypothesis);
  - D: a standalone npm package;
  - E: a git repository as the `agy plugin install <url>` source.

  The asset location below assumes C and follows whatever T1 decides.
- **No separate install script.** Installation goes through `chorus agents add`, as for the other ports.

## Capabilities

- `agy-plugin-templates`: the agy plugin assets, covering hooks, MCP and skills.
- `agy-plugin-installer`: CLI install and config of the plugin plus credentials.
- `daemon-agy-backend`: headless wake, session anchoring/resume, permissions, transcript, and session sync.

## Impact

- New: `public/agy-plugin/**`, `cli/agy-*.mjs`, `cli/cli-session-sync/agy.mjs`, `docs/CONNECT_AGY.md`,
  plus tests.
- Modified: CLI registries (`cli/init/adapters.mjs`, `install-methods.mjs`, `agent-type-map.mjs`,
  `upgrade-plugins.mjs`, `daemon-agent.mjs`, `client-args.mjs`, `agent-launcher.mjs`,
  `agent-cli-config.mjs`, `agent-cli-probe.mjs`, `agent-backend-prompt.mjs`, `spawner-select.mjs`,
  `wake-error.mjs`), `src/services/daemon-connection.service.ts`, `src/lib/daemon-wake-error.ts`,
  presence hook, install guide, `messages/*.json`, docs.
- No Prisma schema change: `clientType` is a free string checked against a TypeScript list.
- Out of scope: version release, plugin-maintenance/release checklists, the landing docs site, and CI
  jobs that exercise a real agy.
