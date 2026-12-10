# Connect the Antigravity CLI (`agy`) to Chorus

This guide connects [Google Antigravity CLI](https://antigravity.google/) (`agy`) to a running Chorus instance. After setup, an interactive `agy` session gets the Chorus workflow skills, read-only reviewer subagents, and session-lifecycle hooks. The Chorus daemon can also wake `agy` headlessly for Chorus work, like the other wakeable backends.

> Tested with **agy 1.5.25** (Linux x64). agy changes often. Other versions are unverified.

## Prerequisites

- A Chorus instance that is running and reachable, for example `http://localhost:8637` or a deployed URL.
- A Chorus **API key** that starts with `cho_`. Create one in the web UI under **Settings → Agents → Create API Key**.
- Node.js and the `chorus` CLI: `npm install -g @chorus-aidlc/chorus`.

## Step 1: Install agy

```bash
curl -fsSL https://antigravity.google/cli/install.sh | bash
agy --version
```

The installer puts `agy` in `~/.local/bin`, so make sure that directory is on your `PATH`. To use a binary somewhere else, set `CHORUS_AGY_PATH=/path/to/agy`. Both `chorus agents add` and the daemon honour it.

## Step 2: Configure a model

agy must be able to call a model before Chorus can use it. Check with `agy models` and `agy -p "Reply with exactly: pong"`. With Google sign-in, agy's default models work as they are.

To run **Claude models through a [bedrock-access-gateway](https://github.com/ChenNima/bedrock-access-gateway)**, edit `~/.gemini/config/config.json` (keep it `chmod 600`, because it holds the gateway key). This configuration is verified working:

```json
{
  "gateway": {"enabled": true, "url": "https://<your gateway host>/api", "apiKey": "<gateway API key>", "wireProtocol": "genai"},
  "models": {"defaultModelId": "global.anthropic.claude-opus-5-5",
    "list": [{"modelId": "global.anthropic.claude-opus-5-5", "displayName": "Claude Opus 5.5", "supportsThinking": true, "supportsThoughtCirculation": true, "supportsImages": true}]}
}
```

Notes:

- `url` is the gateway **root, without `/v1`**. agy appends `/v1beta` itself.
- `https` is required unless the gateway runs on `localhost`.
- Model ids must contain `claude`, `gpt` or `gemini`.
- Prefer `"wireProtocol": "genai"`.
- With the gateway enabled, no Google sign-in is needed.
- See the gateway's `docs/Usage.md`, section "Using the Antigravity CLI (agy)", for gateway-side setup.

Chorus **never writes** `config.json`. Your model and gateway configuration belong to you.

## Step 3: Run chorus agents add

```bash
export CHORUS_URL="http://localhost:8637"
export CHORUS_API_KEY="cho_your_api_key"
chorus agents add --agents agy
```

`chorus agents add` is idempotent and safe to re-run. It will:

1. Verify that `agy` is installed. If it isn't, nothing is run or written.
2. Validate your key and seed an `agentType: "agy"` agent into `~/.chorus/daemon.json`.
3. Download the plugin assets from your Chorus instance (`${CHORUS_URL}/agy-plugin/…`, listed in `manifest.txt`). If any download fails, the install aborts before anything is written.
4. Install the plugin with `agy plugin install <staged dir>`, which places it in `~/.gemini/config/plugins/chorus/`, and confirm it is enabled with `agy plugin list --json`. A reinstall or update first runs `agy plugin uninstall chorus`. If the reinstall fails, the previous copy is restored.
5. Register Chorus as a **global** HTTP MCP server:
   `agy mcp add --type http -H "Authorization: Bearer <cho_key>" chorus <CHORUS_URL>/api/mcp`.
   agy does not expand environment variables in MCP configs, so the key is stored literally in `~/.gemini/config/mcp_config.json`. agy creates that file with mode 0644, and the installer `chmod 600`s it. Other MCP servers in the file are preserved. If the server is already registered with the same URL and key, it is left as is. The installer only uses a key that was minted for the target Chorus URL. It never pairs another instance's key with this URL.

For non-interactive use (CI or sandboxes), pass `--url https://chorus.example.com --api-key cho_xxx --yes`.

### What the plugin installs

The plugin source is `public/agy-plugin/`. It contains:

- **Skills:** `chorus`, `chorus-cli`, `chorus-docs`, `chorus-idea`, `chorus-brainstorm`, `chorus-research`, `chorus-proposal`, `chorus-develop`, `chorus-quick-dev`, `chorus-review`, `chorus-yolo`, `chorus-orchestrate`, `chorus-openspec-aware`, `chorus-spec-lite`.
- **Reviewer subagents (read-only):** `chorus-proposal-reviewer`, `chorus-task-reviewer`, `chorus-code-reviewer`.
- **Rules:** `rules/AGENTS.md`, the Chorus platform context.
- **Hooks** (`hooks.json`):
  - `SessionStart` runs check-in and injects context. The full check-in is injected for the main conversation. A subagent (whose `conversationId` differs from `rootConversationId`) gets sub-agent session context instead.
  - `PreToolUse` (matcher `*`) enforces the restricted `chorus` permission posture. It is a no-op in yolo.
  - `PostToolUse` handles `call_mcp_tool`, `mcp_chorus_chorus_*` and `invoke_subagent`. It sends reviewer reminders after workflow MCP calls and opens sub-agent sessions.
  - `PreInvocation` delivers queued reminders.
  - `Stop` handles heartbeat and checkout, and closes a sub-agent session on its `fullyIdle: true` stop.
- **No `mcp_config.json`.** The Chorus MCP server comes from the global `agy mcp add` registration in Step 3.

Hook state lives in `$PLUGIN_DATA` (`~/.gemini/antigravity-cli/plugin_data/chorus`) and is keyed by conversation id.

### Verify

Open `agy` in a repository and ask it to "check in to chorus". It calls `chorus_checkin` through the `chorus` MCP server and reports your agent identity.

### Interactive session sync (`chorus agents run agy`)

`chorus agents run agy` registers the run as a Chorus session, uploads its transcript when agy exits, and lets the daemon continue the conversation afterwards. **This needs the plugin from Step 3.**

Why: agy generates its own conversation id, and its conversation store (`~/.gemini/antigravity-cli/brain/`) records no working directory. An agy session running at the same time in another terminal looks exactly like yours, so Chorus never guesses which one is yours. Instead, `chorus agents run` creates a private, empty per-launch file (`~/.chorus/run/agy-launch-<random>.ids`, mode 0600) and passes its path to agy as `CHORUS_AGY_LAUNCH_FILE`. The plugin's `SessionStart` hook appends the **root** conversation id to that file (never a subagent's, and only if the file already exists). It does this before contacting Chorus, so it works even when Chorus is down. Only a conversation listed in that file is uploaded and recorded in `~/.chorus/agy-sessions.json`. If `/new` starts several conversations in one launch, all of them are uploaded in the order they were started, and the last one is the one Chorus continues: it is also the session ID that **Copy session ID** shows in Chorus after the run exits. If the file no longer lists a valid conversation when the run exits, nothing is uploaded and Chorus forgets any conversation it recorded earlier in the run. The file is read before any transcript is read, so with no file or no valid id nothing is read or uploaded. The file is deleted when the run ends.

Without the plugin (or with it disabled), nothing is uploaded and the session is released as not continuable (`ownership_unconfirmed` in `~/.chorus/logs/cli-session-sync.log`). Run `chorus agents add --agents agy` to fix it.

## Step 4 (optional): Let the daemon wake agy

```bash
chorus daemon --agent agy        # or "agentType": "agy" on an agents[] entry
```

Each wake runs one headless turn:

```bash
agy --input-format stream-json --output-format stream-json [--conversation <id>] [--dangerously-skip-permissions]
```

The command runs in the wake's cwd.

- **Prompt on stdin, never argv.** The daemon writes one line, `{"event":"user","message":{"content":"<prompt>"}}`, then closes stdin. It never uses `-p`, because `-p` takes its value as the prompt.
- **Resume.** The `conversation_id` from the stream is stored in `~/.chorus/agy-sessions.json`, under an agent-scoped key. The next wake for the same anchor resumes it with `--conversation <id>`. The daemon never uses `-c`/`--continue`, which would pick the most recent conversation in the cwd. If a recorded id no longer exists in agy, a fresh conversation starts.
- **Permissions:**
  - **yolo** (the daemon default) passes `--dangerously-skip-permissions`, and the woken agy can run anything.
  - **`chorus`** (`--chorus-only`, or `"permissionMode": "chorus"`) passes no skip flag. It exports `CHORUS_PERMISSION_MODE=chorus`, and the plugin's `PreToolUse` hook returns `auto_approve` for Chorus MCP calls (`call_mcp_tool` with `ServerName: "chorus"`), `read_file`, and `send_message` only from a subagent to its own root conversation. It returns `deny` for everything else. Anything that still needs approval is auto-denied headless and logged from `result.denied_actions`.
- **Errors and usage.** A non-`SUCCESS` result, a missing result, a non-zero exit, or an auth-required error becomes a structured wake error with source `agy`. Per-turn token usage is reported with source `agy`. The daemon connection shows as **Antigravity CLI** in the UI.
- **Per-agent args.** You can pass per-agent `args` such as `--model`. See [DAEMON.md](DAEMON.md#per-agent-cli-arguments-and-environment).

## Limitations

- **No `SessionEnd` event.** agy has no session-end hook. Sessions close on `Stop` (or a subagent's `fullyIdle` stop), and otherwise through server-side inactivity.
- **Reminders are delayed by one model call.** Post-tool reminders are queued and delivered by `PreInvocation` on the next model call, not inline with the tool result.
- **One global MCP identity per machine.** The `chorus` MCP server is registered globally in `~/.gemini/config/mcp_config.json`, so every agy session on the machine (interactive or daemon-woken) uses that one key. Running several agy daemon agents with different keys on one machine is not supported. The hooks receive the per-agent `CHORUS_API_KEY` from the daemon, but MCP calls still use the global key.
- **The key is stored on disk.** agy can't reference an environment variable in MCP configs, so the key is stored in a 0600 file, the same posture as Codex and Hermes. While `agy mcp add` runs, the key is also briefly visible in its command line (the process list) to other local users. Run `chorus agents add` on a single-user machine, or rotate the key if that matters to you.
- **One Chorus MCP identity per machine.** The global `chorus` MCP entry holds one key, so a second `chorus agents add --agents agy` re-points MCP at the newest agy agent. Register only one agy agent per OS user.
- **Tested version.** agy 1.5.25. Newer agy releases may change flags or hook payloads.

## Troubleshooting

- **`agy (Google Antigravity CLI) not found on PATH`**: install agy (Step 1), or set `CHORUS_AGY_PATH`.
- **`chorus plugin installed but disabled`**: `chorus agents add --agents agy` now runs `agy plugin enable chorus` itself and reports `re-enabled plugin chorus`. If that fails, run `agy plugin enable chorus` by hand and check with `agy plugin list --json`.
- **`replacing the Chorus MCP key previously registered for another agent`**: the global `chorus` MCP server held a different key, which has now been replaced. agy supports one Chorus identity per OS user (see Limitations).
- **`chorus agents run agy` uploads nothing / `ownership_unconfirmed`**: the plugin is missing or disabled, so this launch's conversation could not be confirmed. Re-run `chorus agents add --agents agy`.
- **`MCP NOT configured: no agy agent key`**: re-run with `--url` / `--api-key`, or run `chorus agents add --agents agy` interactively.
- **The model call fails or returns 404**: check the gateway `url`. It must be the root without `/v1`, and it must use https unless it is on localhost. Also check that the model id contains `claude`, `gpt` or `gemini`.
- **Tools are denied in daemon wakes**: the agent runs in the `chorus` posture. Switch it to yolo if it should write code.

## Next

- Daemon details: [DAEMON.md](DAEMON.md)
- Other runtimes: [CONNECT_KIRO.md](CONNECT_KIRO.md), [CONNECT_CODEX.md](CONNECT_CODEX.md), [CONNECT_CLAUDE_CODE.md](CONNECT_CLAUDE_CODE.md), [CONNECT_OTHER_AGENTS.md](CONNECT_OTHER_AGENTS.md)
