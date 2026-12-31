# Chorus Daemon (`chorus daemon`)

The Chorus daemon is a local, long-lived client. It connects to a remote Chorus
server, subscribes to the agent notification stream, and wakes a local headless
coding agent on task dispatch — so an assigned agent can act on work even when no
one is at a terminal. The backend is selectable per agent and defaults to
Claude Code.

```bash
npx @chorus-aidlc/chorus daemon          # foreground
npx @chorus-aidlc/chorus daemon -d       # background (detached)
npx @chorus-aidlc/chorus daemon install  # install as a boot service (Linux) — recommended
```

See `chorus daemon --help` and `chorus login --help` for the full flag list.

---

## Launch an agent interactively (`chorus agents run`)

The daemon wakes an agent **headlessly** on dispatch. When you instead want to
start a configured agent **yourself, in your terminal**, use `chorus agents run` —
the foreground counterpart. It saves you from hand-exporting the connection
variables before every launch: a child process cannot write to your shell anyway,
so `run` injects the environment into the launched agent process directly.

```bash
chorus agents run --name work -- --model opus        # launch agent "work"; pass --model opus to it
chorus agents run                                    # launch the only configured agent
chorus agents run --name work --type codex -- resume # override the backend, then pass `resume` through
```

- **Which agent.** `--name <name|uuid>` selects from `~/.chorus/daemon.json`
  `agents[]`. With one configured agent it is optional; with several, pass
  `--name` (or set `CHORUS_AGENT_PROFILE`) or you get an error — it never guesses.
- **What gets injected** (into the launched process only — never your shell, never
  printed): `CHORUS_URL`, `CHORUS_API_KEY`, and `CHORUS_AGENT_PROFILE`. The
  harness's own credentials were already written to its config by
  `chorus agents add`, so they are not re-handled here.
- **Which binary.** The backend defaults to the agent's stored `agentType`;
  `--type <type>` overrides it. Types map to binaries: `claude-code`/`claude` →
  `claude`, `codex` → `codex`, `trae` → `traecli`, `kiro` → `kiro-cli`, `pi` → `pi`, `agy` → `agy`, `opencode` →
  `opencode`, `openclaw` → `openclaw`, `dsh` → `dsh`. Agents stored as
  `offline` have no concrete backend, so pass `--type` explicitly for them.
- **Passthrough.** Everything after the first `--` is handed to the agent
  **verbatim**. Recognized explicit options suppress equivalent persistent options
  (see below); the explicit tokens themselves are never rewritten or rejected by
  the persistent-config validator. Interactive resume/subcommands remain available.
  The agent inherits your terminal, and `chorus agents run` exits with its exit code.
- **Session sync (default on).** The run is registered as a Chorus daemon session
  before launch: its transcript (user/assistant text only) appears live in Chorus,
  and messages sent from Chorus while it runs are queued, then continued by the
  local daemon serving the same machine + directory once you exit. Claude Code is
  launched with a derived `--session-id` (the same id the daemon resumes); passing
  your own `--session-id` / `-r`/`--resume` / `-c`/`--continue` (or `--fork-session`,
  `--from-pr`, `--bg`, `-w`/`--worktree`) keeps the run visible but not continuable.
  Claude subcommands and `--version`/`--help` are not synced. `--idea <uuid>`
  anchors the session to an Idea; `--no-sync` launches exactly as before with no
  Chorus session calls. Sync never blocks the launch: at most one warning line is
  printed before launch (e.g. *no daemon running here; session can be continued
  once a daemon runs in this directory*, or *server too old*) and one after exit if
  the transcript could not be fully uploaded; details go to
  `~/.chorus/logs/cli-session-sync.log` (API key redacted). Other backends are
  registered as not-continuable until their adapters land.
- **agy session sync needs the agy Chorus plugin.** agy generates its own
  conversation id and its brain dir records no cwd, so another agy running in a
  second terminal looks exactly like this launch's conversation. `chorus agents run
  agy` therefore never guesses from the brain dir: it creates a private per-launch
  file (`~/.chorus/run/agy-launch-*.ids`, 0600) and passes its path to agy as
  `CHORUS_AGY_LAUNCH_FILE`; the plugin's root `SessionStart` hook appends the
  conversation id to it (even when Chorus is unreachable). Only conversations
  recorded there are uploaded (all of them, in order, since `/new` can add more);
  the last one is mapped for the daemon to resume and sent as `backendSessionId` in
  the release body (`POST /api/daemon-sessions/cli/:sessionUuid/release`), which
  overwrites the id the first heartbeat reported, so **Copy session ID** shows the
  conversation the daemon continues. The exit-time check is authoritative: if the
  launch file no longer confirms a conversation, nothing is uploaded, the map entry an
  earlier poll wrote is withdrawn, and the release clears the id
  (`backendSessionId: null`). Without the plugin nothing is uploaded and the run is
  released not continuable (`ownership_unconfirmed`); install it with
  `chorus agents add --agents agy`.

See `chorus agents run --help`.

### Per-agent CLI arguments and environment

Each `agents[]` entry in `~/.chorus/daemon.json` may specify **`args: string[]`**
and **`env: Record<string, string>`**. Both daemon wakes and foreground launches
use these fields. For example (replace the illustrative credentials):

```json
{
  "url": "https://chorus.example.com",
  "agents": [
    {
      "agentName": "reviewer",
      "apiKey": "cho_replace_me",
      "agentType": "claude-code",
      "args": ["--model", "sonnet", "--effort", "high"],
      "env": { "ANTHROPIC_BASE_URL": "https://provider.example.com" }
    },
    {
      "agentName": "implementer",
      "apiKey": "cho_replace_me_too",
      "agentType": "codex",
      "args": ["--model", "gpt-5.4", "-c", "model_reasoning_effort=high"],
      "env": { "CODEX_HOME": "/home/me/.codex-work" }
    },
    {
      "agentName": "pi-worker",
      "apiKey": "cho_replace_me_three",
      "agentType": "pi",
      "args": ["--model", "anthropic/claude-sonnet-4-6", "--thinking", "high"],
      "env": { "PI_CODING_AGENT_DIR": "/home/me/.pi-work" }
    }
  ]
}
```

Model IDs above are examples, not Chorus defaults; use IDs your provider supports.
Configure the Chorus integration in any custom harness home too. Codex's MCP
preflight reads the effective `CODEX_HOME`. dsh uses the effective environment for
managed-home/provider setup and its RPC initialize request: `DSH_PROVIDER` and
`DSH_MODEL` select those values, and `DSH_HOME` can select an existing SDK profile
(the inherited `CHORUS_DSH_*` administrator overrides still take precedence).
Using an existing home skips managed preparation and emits an informational notice
without printing the home value.
There are no separate `model` or `thinking` fields in daemon.json.

- Omitted fields mean `[]` and `{}`. Explicit `null`, non-string tokens/values,
  NUL characters, and non-portable env names are errors. Env names must match
  `[A-Za-z_][A-Za-z0-9_]*`. Empty string option values and env values are valid.
- **No shared defaults:** top-level `args`/`env` alongside nonempty `agents[]`
  are rejected with a migration hint, not inherited or silently ignored. Put
  them on each intended entry. One profile never mutates another or `process.env`.
- Values are literal: each array element is one argv token. Do not add shell
  quoting around tokens. Spaces, `$HOME`, `${TOKEN}`, `$(command)`, semicolons,
  and other shell syntax are not expanded. No dotenv loading, interpolation,
  or secret-manager lookup is added. Use option/value pairs, not positional
  prompts/subcommands; explicit foreground passthrough is available for those.
- Env overlays a fresh inherited environment; backend-managed identity, cwd and
  headless controls are then applied. On Windows, env overrides replace inherited
  names case-insensitively (`Path`/`PATH` cannot compete). Harness-home and
  provider/model lookups, transcript/MCP preflight, managed dsh preparation, and
  `COMSPEC` selection use that same Windows case-insensitive environment: e.g.
  `dsh_home` and `DSH_HOME` select the same existing profile and skip preparation.
  Managed dsh home/cwd writes remove differently-cased duplicates. POSIX names
  remain case-sensitive. Executable discovery
  uses the effective per-agent PATH. Foreground clears `CHORUS_DAEMON_HEADLESS`;
  Claude launches also clear nested-session markers `CLAUDECODE` and
  `CLAUDE_CODE_ENTRYPOINT`.
- Native executables and POSIX launches preserve literal configured argv. Windows
  `.cmd`/`.bat` shims run through `cmd.exe` even with `shell:false`: configured
  empty tokens or tokens containing whitespace, quotes, `%`, `!`, `^`, `&`, `|`,
  `<`, `>`, or parentheses are **rejected before spawn**, as are executable paths
  containing command metacharacters. Use a native executable for such tokens.
  Existing explicit foreground passthrough is unchanged and is
  not promised shell-safe through a Windows command shim.
- Env values can contain plaintext provider credentials. Chorus does not print
  configured values in its validation/launch diagnostics, but child programs and
  OS process inspection may expose them. Protect daemon.json with local file
  permissions (e.g. `chmod 600` on POSIX); do not commit secrets. There is no
  special encryption or vault support.
- Spawn failures report only allowlisted OS error classifications (such as
  `ENOENT`, `EACCES`, or `EPERM`) and fixed troubleshooting guidance; unknown
  error codes use a generic startup hint. Raw error messages, paths, argv, and
  syscall fields are not echoed. Managed dsh setup failures retain sanitized
  causes and provider/profile hints, redacting environment and configured argv
  values as well as credentials; matching diagnostic text may also be redacted.

**Protected persistent controls.** All `CHORUS_*` env names and the nested-Claude
context names `CLAUDECODE` / `CLAUDE_CODE_ENTRYPOINT` are reserved,
case-insensitively. Configuring them fails validation instead of silently dropping
them; inherited Claude context is still cleared when launching Claude.
Known backend session/resume, prompt, transport/output,
cwd, managed MCP, and permission flags are rejected, including long `--flag=value`
forms and known short aliases/attached forms. Examples:

| Backend | Protected controls (scope/examples) |
|---|---|
| Claude | `-p/--print`, output/input format, session/resume/continue (`-r`, `-c`), MCP config, permissions/allowed tools, settings, system prompt, worktree (`-w`), remote/background modes |
| Codex | App Server transport (`--listen`, code-mode host), JSON/output (`-o`, `--experimental-json`), sandbox (`-s`, `--yolo`), approvals (`-a`, `--not-so-yolo`), cwd (`-C`), profile (`-p`), remote/session controls; `-c`/`--config` keys rooted at `listen`, `code_mode_host*`, `mcp_servers`, `sandbox*`, `approval_policy`, `approvals_reviewer`, `cwd`, `permissions`, `developer_instructions`, `model_instructions_file`, `experimental_instructions_file`, `base_instructions` |
| Kiro | non-interactive/engine/UI mode, agent, trust (`-a`), resume (`-r`), session operations/output (`-l`, `-d`, `-f`) |
| agy | `-p/--print`, prompt/stream transport (`--input-format`, `--output-format`, `-i`), conversation/resume/continue (`-r`, `-c`), `--dangerously-skip-permissions`, sandbox/mode/settings, remote and project modes |
| Pi | `-p/--print`, mode, session/resume/continue (`-r`, `-c`), session directory, system prompt, export, model inspection (`--list-models`, with or without a search filter) |
| dsh | SDK profile, patch overlays, config dumps, session/cwd/protocol/prompt controls |
| OpenCode/OpenClaw | Known foreground session, prompt/message, agent and connection controls |

Bare `--` and the stdin prompt marker `-` are forbidden in persistent args, as
are help/version and known inspection exits that bypass the wake prompt (including
Pi `--list-models`; equals forms are also guarded). Explicit foreground inspection
remains allowed. Codex config keys may use simple dotted/quoted TOML keys;
ambiguous keys are rejected rather than bypassing protection.

The Codex **daemon** has a narrower runtime contract: only model selection and
permitted `-c` / `--config` overrides translate to App Server. Other persistent
options fail before spawning with a fixed diagnostic that omits option values.
The foreground argument planner retains the pass-through behavior described below.

**Option/value boundaries.** Known backend options have separate arity metadata
in `cli/agent-cli-config.mjs`: zero-value flags (for example Pi `--verbose`,
`--offline`, `-nt`/`-nbt`, Codex `--oss`, Claude `--brief`, Kiro
`--require-mcp-startup`, OpenCode `--print-logs`, OpenClaw `--deliver`) cannot
consume a following positional prompt. Known valued options consume their values
as data, even when those values look like flags; e.g. Pi `--api-key --session`
does not set a session. A missing required value is rejected before managed argv
can be swallowed. The registry also covers exact Pi multi-character aliases,
ordinary valued options such as extension/skill/theme paths, Codex feature/image
options, Kiro `-w/--wrap`, Claude optional `-d/--debug [filter]` and variadic
`--betas`/`--file`. It is arity metadata, not a backend value/schema validator.

Unknown ordinary options remain pass-through, **not an allowlist**. However, their
arity is unknowable: persistent `['--future', 'text']` fails closed because `text`
could be a positional prompt after an unknown boolean. Use `['--future=text']`
**only if the backend supports that spelling**, or use explicit foreground
passthrough for its full native syntax. Unknown standalone flags and inline values
are retained; no unknown separated value is silently presumed safe. Backend/plugin
flag additions may require updating the arity registry for persistent separated
values. This guards known conflicts, **not a sandbox** against someone who controls
the executable, plugins, or harness config. The third-party CLI remains responsible
for validating flags, value syntax, and CLI-version compatibility.
Offline agents remain non-wakeable, regardless of customization.

**Foreground precedence registry.** `--type` first selects the effective backend
for both validation and precedence. For the following options, an explicit
occurrence in the selected command scope suppresses every configured equivalent
and its value. Local root/parent options do not suppress child-command options;
Codex `-c`/`--config` keys apply across scopes:

| Effective type | Recognized singleton options |
|---|---|
| `claude-code` / `claude` | `--model`, `--effort` |
| `codex` | `--model` / `-m` / config key `model`; config key `model_reasoning_effort` |
| `kiro` | `--model`, `--effort` |
| `agy` | `--model`, `--effort` |
| `pi` | `--model`, `--thinking`, `--provider` |
| `opencode` | `--model` / `-m` |
| `openclaw` | `--model`, `--thinking` (agent subcommand options) |
| `dsh` | None: the SDK launcher has no model/reasoning argv singleton; use env |

The matcher recognizes separated and equals long forms, and attached short model
forms (`-mVALUE`, `-m=VALUE`) where `-m` is listed. Codex config supports
`-c key=value`, `-ckey=value`, `-c=key=value`, `--config key=value`, and
`--config=key=value`. Only the two registered Codex keys participate in precedence;
unrelated `-c` entries are retained. Unknown/repeatable options retain
configured-then-explicit order within the selected command scope, with no generic
last-wins guarantee. Both configured and explicit scans skip known option values:
`--append-system-prompt --model` on Pi is prompt data, not a model override.
Chorus analysis stops at the **first bare `--` anywhere in the explicit agent
argv**, even if Pi or a Commander-based backend would consume it as a required
option value. (The outer `chorus agents run --` delimiter is already removed.)
Persistent sentinels remain forbidden even in value position. After an unknown option without an inline
value (including an unknown short form/cluster), the scan stops inferring
precedence: its arity could make any subsequent token a value. Thus a later
explicit model may coexist with the configured model, with native CLI semantics,
rather than risk silently deleting configuration based on a value. Put known
overrides before that ambiguous option, or use a supported inline unknown value.
**All explicit tokens are forwarded unchanged**, including unknown options,
subcommands, prompts and native separated-value syntax; this parser never rejects
or rewrites the full explicit CLI surface.

**Foreground subcommand scope.** Configured args are inserted after the deepest
recognized command in these paths, before its explicit options/positionals:

| Effective type | Recognized command paths |
|---|---|
| `codex` | `exec`, `exec resume`, `resume` |
| `kiro` | `chat` |
| `openclaw` | `agent` |

Known root/parent options can precede these commands. For example, configured
`--model chosen` plus explicit `--cd /work exec prompt` becomes
`--cd /work exec --model chosen prompt`. Explicit `--model root exec prompt`
retains the root model but still inserts the configured model after `exec`;
to override the configured exec model, use `exec --model explicit prompt`.
Command discovery skips known value spans, so `--enable exec` (Codex) or
`--profile agent` (OpenClaw) does not falsely select a command. It stops at the
first bare `--`, positional prompt/unknown command, or ambiguous option. A
command name later in prompt data is never searched for.

Without a recognized command, configured args retain prefix insertion. Unknown
command grammars and other nested command paths are **not inferred**; Chorus
cannot guarantee that persistent options work in those scopes. Use native
explicit passthrough and omit incompatible persistent args for such commands.
Unknown ordinary standalone flags and inline extension values are still allowed;
this is not a blanket flag allowlist. Windows shim safety checks inspect only
the actual retained configured tokens, regardless of where they were inserted.

This registry recognizes spelling, not CLI-version compatibility. Checked against
local help: Claude Code **2.1.267**, Codex **0.153.4** (including `exec resume`),
Kiro **2.12.1**, agy **1.5.25**, Pi **0.85.1**, dsh **0.1.2-rc.1**, and OpenCode `--help`.
Pi 0.85.1's `dist/cli/args.js` accepts **separated** `--model`/`--thinking`/
`--provider` forms; use those, not equals syntax, with that version. Its
`dist/main.js` exits on `--list-models` before reading the wake prompt, even with
`-p`, so persistent model-inspection flags are protected. Codex's
`codex-rs/core/src/config/mod.rs` confirms `model_reasoning_effort`, and
`codex-rs/utils/cli/src/shared_options.rs` / `exec/src/cli.rs` confirm the hidden
`--yolo`, `--not-so-yolo`, and `--experimental-json` aliases. OpenClaw's
`src/cli/program/register.agent.ts` confirms `--model` and `--thinking` (its `-m`
is **message**, not model). Chorus never translates an unsupported CLI spelling.

```bash
# Persistent model/effort are removed; explicit values are passed unchanged:
chorus agents run --name reviewer -- --model opus --effort medium
# Explicit session controls are allowed even though persistent ones are not:
chorus agents run --name reviewer -- --resume SESSION_ID
```

**Legacy flat config and restart behavior.** With no nonempty `agents[]`, the
legacy daemon path accepts top-level `args`/`env` for its sole agent. Foreground
selection still requires `agents[]`. Adding another agent via `chorus agents add`
or `chorus login --add` automatically folds the original flat credential profile
into `agents[0]`, moving args/env and removing their top-level keys in the same
atomic write. Malformed values move too, so subsequent validation identifies the
original entry rather than losing settings. Already-shared top-level args/env
is rejected without changing the file; only an actual flat fold removes keys.
A partial flat file without its credential key cannot be folded and must be
completed or converted manually before adding a profile. Flat daemon run validates
customization before credential/network preflight (including detach).

To convert a flat profile manually, move its URL, key, identity, `args`, and `env`
into an entry and rename flat `agent` to `agentType`:

```json
{
  "agents": [{
    "agentName": "work", "agentType": "pi",
    "url": "https://chorus.example.com", "apiKey": "cho_replace_me",
    "args": ["--thinking", "high"], "env": { "PROVIDER_REGION": "us-east-1" }
  }]
}
```

The daemon snapshots customization at startup, including spawners used by newly
created runtime-cwd contexts. Editing daemon.json does not hot-reload existing
children or future wakes in that daemon: **restart the daemon** to apply changes.
Every new `chorus agents run` invocation rereads the selected profile; an already
running foreground child is unaffected. Removing the fields restores defaults.

---

## Credentials

The daemon resolves the server URL + `cho_` API key in this precedence (first
complete pair wins):

1. `--url` / `--api-key` flags
2. `CHORUS_URL` / `CHORUS_API_KEY` environment variables
3. `~/.chorus/daemon.json` (written by `chorus login`)
4. Claude Code plugin config (`~/.claude/settings.json` → `env`)

**Interactive completion (TTY only).** If no source yields credentials **and**
stdin is a terminal, `chorus daemon` no longer hard-fails — it prompts for the
URL and a masked API key, validates them against the server, saves them to
`~/.chorus/daemon.json` (mode `0600`), and continues starting up. You do not need
a separate `chorus login` run.

**Writes are field-level merges.** Both `chorus login` and the interactive
completion above **merge** into `~/.chorus/daemon.json` rather than overwriting
it — they touch only `url` / `apiKey` / `agentUuid` / `agentName` and leave every
other field (`cwds`, `yoloAckAt`, `sigintTimeoutMs`, …) intact. You can safely
re-run `chorus login` to rotate credentials without losing your served paths or
your YOLO acknowledgement.

**Non-interactive (systemd / nohup / CI).** When stdin is **not** a TTY and no
credentials resolve, the daemon prints the actionable multi-source error and
exits non-zero — it never blocks waiting on a prompt no one can answer. Provide
credentials via env or `chorus login` (on a terminal) first.

---

## Permission mode (default: YOLO)

The woken agent's permission posture determines what it may do:

| Mode | What the woken agent may do | How to select |
|------|------------------------------|----------------|
| **`yolo`** (default) | Full autonomy — Bash, file writes, any command, under the daemon's API key (`--dangerously-skip-permissions`) | default; `--yolo`; `CHORUS_YOLO=1` |
| `workspace` | Write code, run tests and commit inside the served directory (Claude Code only) | `--workspace`; `CHORUS_WORKSPACE=1` |
| `chorus-only` | Chorus MCP tools only (comment / claim / report / status) — no Bash, no file edits | `--chorus-only`; `CHORUS_CHORUS_ONLY=1` |

> ⚠ **YOLO is the default** because the daemon exists to do real code-writing
> AI-DLC work. A woken agent gets a full shell under your API key. Run the daemon
> only in a trusted / sandboxed environment.

**First-run confirmation (TTY).** The first time the daemon would start in YOLO
on a terminal, it asks for a one-time `y/N` confirmation and remembers your
answer as `yoloAckAt` in `~/.chorus/daemon.json`. Subsequent starts don't
re-prompt. Re-running `chorus login` **preserves** the acknowledgement (and your
`cwds`) — every write to `~/.chorus/daemon.json` is a field-level merge, so a
credential change no longer wipes unrelated fields.

**Unattended (non-TTY).** When YOLO starts on a non-terminal (systemd / nohup /
CI / the detached `-d` child), it runs directly and prints one prominent `⚠`
warning line — no confirmation is possible or required. To keep an unattended
daemon restricted, pass `--workspace` or `--chorus-only`.

When several are given, `--chorus-only` wins over `--workspace`, which wins over
`--yolo`. A `daemon.json` agent entry may set `permissionMode` to `yolo`,
`workspace` or `chorus`, overriding the flags.

### Workspace mode

`--workspace` is a guard against agent mistakes. **It is not a security
boundary**: do not rely on it against hostile repositories or prompts.

| Tools | What confines them |
|-------|--------------------|
| Bash | Claude Code's OS sandbox: writes and reads are limited, unsandboxed retries are off, and only package registries and GitHub are reachable |
| Read, Glob, Grep | `permissions.blockReadsOutsideWorkingDirectories` |
| Write, Edit | `--permission-mode acceptEdits`, which approves edits in the working directory only |

Requirements, checked rather than assumed:

- The **Claude Code** backend. Other backends refuse the mode.
- macOS, Linux or WSL2. Linux and WSL2 need `bubblewrap` and `socat`; if the
  sandbox cannot start, the wake fails (`sandbox.failIfUnavailable`).
- Claude Code **2.1.257** or newer; an older version's wake is killed.
- A served directory that does not contain your home directory.

Limits to know about:

- Your own Claude Code settings and the repository's `.claude/settings*.json`
  still load. Their allow rules, `excludedCommands`, readable or writable paths
  and hooks can widen what a wake may do.
- Bash can still read most files outside your home directory, and it inherits the
  daemon's environment variables, including API keys.
- Commands that need something outside the served directory fail. A global git
  hook in your home directory blocks `git commit`; a package store or cache
  outside the project blocks installs. Grant what you need in
  `~/.claude/settings.json` (`sandbox.filesystem.allowRead` / `allowWrite`,
  `sandbox.network.allowedDomains`).
- `chorus mcp` from Bash cannot read `~/.chorus`; the woken agent uses the
  Chorus MCP tools instead.

---

## Startup banner & logging

On start the daemon prints a boxed banner summarizing: server URL, agent identity
(name + uuid), permission mode (YOLO highlighted), credential **source** (never
the raw key), connection state, `claude` install status / path, the chorus
version, and the active agent type. On a non-TTY stream the banner degrades to
plain `label: value` lines.

**`claude` detection.** The banner reports whether the `claude` executable was
found (and its path), reusing the same PATH resolution the wakes use (including
the Windows `claude.cmd` shim and the `CHORUS_CLAUDE_PATH` override). A missing
`claude` does **not** block startup — the daemon still subscribes, and a wake
surfaces the missing-binary error when one arrives.

**Per-wake logs.** Each wake emits one compact line per lifecycle event:

```
[Chorus] ▶ wake: task_assigned → task:<uuid>
[Chorus] spawning new session <backend-uuid> (Chorus anchor task:<uuid>) — take over with: claude --resume <backend-uuid>
[Chorus] ✓ wake done: task:<uuid> (exit=0, 1234ms)
```

The `claude --resume <backend-uuid>` hint lets you attach to the agent's session from the
daemon's working directory. Pass `--verbose` (or `CHORUS_VERBOSE=1`) for extra
per-wake detail.

### Backend session isolation

The upgraded **CLI daemon** separates conversation purpose from Idea attribution.
The server chooses the conversation business anchor at wake creation and delivers
it as `sessionId`; it is not the Agent Session `sessionUuid` used by check-in tools.

| Purpose | Business anchor (`sessionId`) |
| --- | --- |
| Idea orchestration | Bare direct Idea UUID |
| Development of an Idea-backed task | `task:<taskUuid>` |
| Task review | `review:task:<taskUuid>` |
| Proposal review | `review:proposal:<proposalUuid>` |
| Whole-Idea code review | `review:idea:<ideaUuid>` |
| Quick task without an Idea / ad-hoc conversation | Existing entity/session UUID, unchanged |

Task assignment and reopening use the task anchor even when the developer is also
the Idea orchestrator. Ordinary task mentions to its developer use the task anchor;
ordinary mentions to the orchestrator stay in the Idea conversation. Only a
structured `chorus_request_review` call selects a review anchor: the server validates
the target, reviewer and round, posts the `Team review request — <kind>, round N`
comment, and applies the review anchor to the named reviewer's wake alone, before
task ownership routing (including when the developer is also the reviewer). Comment
text never selects a review anchor, so a hand-written, quoted or example envelope in
an ordinary comment keeps default routing. Re-review resumes the same review anchor. Idea-stage actions remain
in the Idea session; ordinary non-owner notifications retain Idea routing. When the
developer is also the Idea orchestrator, only task assignment and reopening use the
task anchor; its task comments, mentions, VERDICT replies and Team handoffs stay in
the Idea session. Human instructions, operations (for example conversational Idea
creation) and research requests always use the Idea session, so task and review child
conversations in the chat UI do not offer an instruction composer.

Live SSE notifications and reconnect backfill carry the resolved `sessionId`.
The CLI consumes a nonempty delivered anchor before attempting lineage lookup:
queue serialization, native backend identity, transcripts, turn reports, execution
tracking and targeted interrupts all use that same anchor. Sibling task anchors can
run concurrently up to the daemon's concurrency limit; wakes of one anchor remain
serialized. Execution identity includes `(connectionUuid, entityType, entityUuid,
sessionId)`, so development and review of the same task cannot overwrite each other.
Legacy execution rows retain `sessionId=""`; a scoped interrupt never falls back to
that legacy row or another purpose's execution.

Task and review sessions have no Idea-session development memory. Fetch the task,
proposal, source Ideas and comments explicitly. Review sessions are read-only.
Orchestration keeps its Idea conversation. Session separation does **not** isolate
files: when sibling sessions share a cwd, create your own git worktree before editing.
Direct/root Idea UUIDs remain attribution and grouping fields, not queue keys.
The native resume ID is separately reported as `backendSessionId`; use that value,
not a business anchor, for takeover.

**Compatibility boundary.** When `sessionId` is absent or empty (for example an old
server), the upgraded CLI falls back to its existing direct-Idea/entity resolution.
An old daemon ignores the new field and keeps its previous Idea-based queue/session
behavior; upgrading only the server does not provide purpose isolation. Existing
Idea conversations remain intact, but newly scoped task/review conversations do not
import their transcripts. Native non-CLI consumers (including OpenClaw, Hermes and
dsh integrations) are not upgraded by this change and may retain their previous
session behavior. This documents CLI-host routing, not new non-CLI support or a
reactivation of the de-listed dsh daemon backend.

**Legacy report settlement.** A client without `turnUuid` may still report a bare
Idea `sessionId` after the server creates a task/review turn. The server searches
only that agent's, company-scoped direct-Idea family. Turn reports match the wake
entity and lifecycle edge (pending for running; running for ended/interrupted),
prefer a matching scoped anchor, and fall back to the original Idea-session FIFO
only when no scoped turn matches and the report is attributable to the Idea (the
Idea entity itself or an entity-matching Idea wake). That fallback retains the
existing research/operation protocol and origin filters: an unrelated scoped
sibling must not skip a legacy research/operation turn or admit an isolated one.
FIFO applies within a single matching conversation, not across purposes. When an
Idea wake and `review:idea:I` both match entity idea/I, the scoped review wins;
legacy reports cannot distinguish those two purposes, so an Idea mention can be
attributed to review. Use exact-turn reporting to disambiguate. If both `task:T` and `review:task:T` match, the server returns the usual
non-disclosing 404 and changes neither: entity T alone cannot identify the purpose.
Reports missing the entity also fail closed when scoped conversations exist.

Legacy transcript bodies have neither entity nor purpose. A bare-Idea upload goes
to the **sole running conversation** in the same owned family; newer pending turns
do not steal its output. A late flush with no running turn is accepted only if
settled turns belong to one conversation, targeting its latest settled turn.
Multiple running/settled conversations are ambiguous and return 404 without
writing into the Idea conversation. Clients should use the `turnUuid` returned by
the running report (or upgrade to exact-turn reporting) for ambiguous uploads and
reports. Exact-turn reports, explicit scoped keys, and families with no scoped
sessions retain their existing behavior. Successfully settled scoped turns are no
longer pending and therefore are not replayed by reconnect backfill.

For daemon agents with a resolved `agentUuid`, `cli/backend-session-identity.mjs`
derives a stable UUIDv5 from the logical agent UUID and the business anchor.
Different agents sharing one cwd/config therefore do not share a conversation.
Repeated wakes of the same agent/anchor derive the same key across restarts:

| Backend | Isolated identity |
| --- | --- |
| Claude | Derived UUID for `--session-id` / `--resume` and the transcript filename |
| Codex / TRAE | Derived UUID as the key in their separate thread and usage maps; the stored native thread ID is reported for takeover |
| Kiro | Fresh headless session by default; map entries cannot establish native ownership. Independently verified native handles may resume under the agent-scoped key |
| Pi | Derived UUID passed to `--session-id` |
| agy | Derived UUID as the key in `~/.chorus/agy-sessions.json`; the agy-generated `conversation_id` captured from the woken child's stream is resumed with `--conversation <id>` |
| dsh | A fresh SDK-native session per wake; no old session is resumed |

Unbound programmatic spawner callers without an agent UUID keep their existing
key derivation; Kiro still refuses unverified native ownership. A configured
daemon resolves the logical agent identity before creating its spawner. Do not
strip `agentUuid` from daemon credentials.

Kiro's shared native-store snapshots cannot prove which process created a session,
even when exactly one new file appears. The default headless adapter therefore
never captures a store delta or resumes/reconstructs a mapped session. It logs
the limitation, relays only that process's stdout, reports a null native ID, and
starts fresh on the next wake. Bare-anchor and older agent-scoped mappings remain
available for explicit manual recovery, not automatic reuse. Programmatic
integrations may supply `verifySessionOwnershipFn` only with independent proof
of agent, anchor, cwd and native-store ownership; the daemon supplies no such
verifier by default. This fail-closed restriction also prevents an older unsafe
scoped mapping from reintroducing another agent's context after restart.

**Upgrade and legacy recovery.** Older releases used the bare anchor as a
transcript/session-map key. Those records contain no trustworthy ownership
metadata and may already contain several agents' turns. The daemon does **not**
automatically copy or resume that context under an isolated reviewer identity.
It starts a new isolated conversation and leaves the original files/map entries
untouched. When an old Claude transcript or mapped Codex/TRAE/Kiro handle is found
without an isolated counterpart, a warning identifies the retained legacy
conversation and the manual recovery path. Pi has no daemon session map to
attribute old sessions; treat its existing bare-anchor sessions the same way.

On the first reported isolated wake, a server session's legacy `backendSessionId`
equal to its bare business anchor is replaced with the new native handle so the
UI takeover/copy control does not point back to the mixed conversation. Historical
turn IDs stay unchanged; same-turn conflict guards still apply, and a retry of an
already completed old turn cannot revert the upgraded session metadata. This is
metadata migration only, never a transcript copy or context import.

Session list/detail APIs expose the newest ordinary turn's reported native ID
as the current copy/takeover handle, independently of the stored first-wake
compatibility value. This also covers Codex/TRAE legacy native thread IDs, which
are not equal to the business anchor. Research and dedicated operation threads
cannot replace this handle. Older transcript pages and delayed old-turn reports
do not move it back to an older turn; retained maps and history are unchanged.

Before upgrading, finish or interrupt active work and preserve the backend's
config/session directory and `~/.chorus/*-sessions.json` files. After upgrading,
inspect any required legacy conversation using the same cwd and backend config:
Claude can still use `claude --resume <old-anchor>`; Codex/TRAE/Kiro can use their
native resume command with the handle saved under the old key; Pi's native
session selector can open the old session. Keep this manual recovery separate
from the new daemon conversation. Summarize only the necessary verified work
into Chorus or an explicit human instruction for the intended agent; never copy
a mixed O/R/D transcript into a reviewer's isolated session. No legacy records
are deleted, rewritten, or silently assigned to whichever agent wakes first.

---

## Agent backend (`--agent`)

`--agent <type>` selects which local agent backend the daemon wakes. The
backends are `claude-code` (the default), `codex`, `trae` (TRAE CLI, see
[CONNECT_TRAE.md](CONNECT_TRAE.md)), `kiro`, `pi`, and `agy` (Google Antigravity CLI, see
[CONNECT_AGY.md](CONNECT_AGY.md)). (A `dsh`
DeepSeek Harness backend exists in the codebase but is temporarily offline — not
offered; see [CONNECT_DSH.md](CONNECT_DSH.md).) An unknown value is a hard error
(no silent fallback).

The backend is resolved in this precedence (first defined source wins):

1. `--agent <type>` flag
2. `CHORUS_AGENT` environment variable
3. `~/.chorus/daemon.json` `agent` field
4. default `claude-code`

```bash
chorus daemon --agent claude-code   # explicit (same as default)
chorus daemon --agent codex         # wake a local Codex CLI
chorus daemon --agent trae          # wake a local TRAE CLI (traecli)
chorus daemon --agent kiro          # wake a local Kiro CLI
chorus daemon --agent agy           # wake a local Antigravity CLI (agy)
```

To make a backend the persistent default without re-passing the flag or
exporting the env var on every start, set it once in `~/.chorus/daemon.json`:

```json
{ "agent": "codex" }
```

The daemon `install` command writes the chosen backend to this same file (it
prompts interactively, or takes `--agent` / `CHORUS_AGENT` non-interactively), so
an installed boot service picks it up from `daemon.json` — the unit itself carries
no `--agent`.

---

## Multiple agents in one daemon (`agents[]`)

One `chorus daemon` process can serve **several fully-independent agents at once** —
different personas, permissions, accounts, or even different backends — instead of
running a separate daemon per agent. Add an `agents` array to `~/.chorus/daemon.json`:

```json
{
  "url": "https://chorus.example.com",
  "sigintTimeoutMs": 8000,
  "agents": [
    { "apiKey": "cho_alpha", "agentType": "claude-code", "cwds": ["/home/me/projA"] },
    { "apiKey": "cho_beta",  "agentType": "kiro",        "cwds": ["/home/me/projB"], "permissionMode": "chorus" }
  ]
}
```

Each entry is one agent. Every **top-level** field is a **default**; a field set on an
agent **overrides** it for that agent only. Per-agent fields:

| Field | Meaning |
|-------|---------|
| `apiKey` | *(required)* the agent's `cho_` key — determines its identity |
| `url` | Chorus server (may differ per agent — different server/company) |
| `agentType` | `claude-code` \| `codex` \| `trae` \| `kiro` \| `pi` \| `agy` \| `dsh` \| `offline` (backends may be mixed; `offline` is never woken) |
| `cwds` | working directories this agent serves (one connection each) |
| `permissionMode` | `yolo` \| `chorus` |
| `maxConcurrency` | this agent's own wake-concurrency cap (default `4`) |
| `sigintTimeoutMs` | interrupt escalation window (ms) |
| `browseRoots` | directory-discovery allowlist |

Each agent gets its own identity (via its key), its own connections (one per its
`cwds`), its own wake queue, and its own spawner — so they run and are woken
independently, and one agent's failure never disrupts the others. On the server each
appears as its own connection/instance (keyed on agent + host + cwd). Agents may even
share the same cwd; the daemon does not serialize them, so avoid concurrent conflicting
work in one git tree (use separate branches / worktrees).

**Back-compat:** with **no** `agents[]`, the flat top-level `url` / `apiKey` / `cwds`
are treated as exactly one agent — existing single-agent installs run unchanged.

### Adding agents

- **`chorus login --add`** — validate a new key and append it as another agent
  (masked entry). The first `--add` on a flat file migrates the existing credentials
  into `agents[0]` and adds the new one as `agents[1]`; a duplicate key is refused and
  an existing agent is never overwritten.
- **`chorus daemon install --add`** — the install wizard offers to add more agents in
  one run (TTY only).
- **Hand-editing** `~/.chorus/daemon.json` is always supported.

### Per-backend key delivery (important)

How each agent's Chorus key reaches its woken subprocess differs by backend:

- **Claude Code** — automatic per-agent: the daemon writes a per-wake `--mcp-config`
  carrying that agent's URL + key. Nothing to configure.
- **Kiro** — automatic per-agent via env: the installed `mcp.json` references
  `${CHORUS_URL}` / `${env:CHORUS_API_KEY}`, which the daemon exports per wake, so each
  Kiro agent authenticates with its own key.
- **Codex** — the MCP entry is **user-managed**, while the daemon exports each
  agent's `CHORUS_URL`, `CHORUS_API_KEY`, and agent profile into its child environment.
  Configure `[mcp_servers.chorus]` in `~/.codex/config.toml` (or the agent's
  `CODEX_HOME/config.toml`) with the Chorus URL and
  `bearer_token_env_var = "CHORUS_API_KEY"`. The key is delivered through the
  environment, never the App Server command line. Distinct config/plugin sets or
  Chorus URLs can use separate per-agent `CODEX_HOME` directories.
  Note that Codex's `CODEX_HOME/.env` (written by `chorus agents add`) **overrides**
  the daemon-exported values, so two Codex agents that share one home wake with the
  identity stored in that file.
- **TRAE CLI** — same model as Codex. `chorus agents add --agents trae` writes a
  keyless `[mcp_servers.chorus]` (`bearer_token_env_var = "CHORUS_API_KEY"`) into
  `$TRAE_HOME/traecli.toml` and the credentials into `$TRAE_HOME/.env` (default
  `~/.trae`). traecli loads that `.env` at startup and it **overrides** the
  daemon-exported `CHORUS_*` values, so **give each TRAE daemon agent its own
  `TRAE_HOME`** (set it in the agent's `env`, and run `chorus agents add --agents trae`
  once with that `TRAE_HOME` exported); otherwise every agent sharing the home wakes
  as the identity stored in its `.env`.
- **agy (Antigravity CLI)** — **one global identity per machine.** agy does not
  expand env vars in MCP configs, so `chorus agents add --agents agy` registers the
  key literally in `~/.gemini/config/mcp_config.json` (0600) via `agy mcp add`. Every
  woken agy process uses that key for MCP calls; the daemon-exported
  `CHORUS_API_KEY` reaches only the plugin hooks. Run at most one agy daemon agent
  per machine (or per `HOME`).

### Claude Code daemon: stream-json transport

Each Claude Code wake still launches one `claude -p` process, which exits when
its turn ends; processes are never reused across wakes. The daemon talks to it
with the bidirectional stream-json protocol (`--input-format stream-json
--output-format stream-json`): the prompt is sent as one message, and stdin stays
open until the turn's result so the daemon can answer control requests. There is
no plain-text fallback or switch. Session resume uses the agent-scoped backend
UUID; see [Backend session isolation](#backend-session-isolation) for legacy recovery.

- **Interrupt.** An authorized interrupt from the UI is sent to Claude as a
  protocol interrupt, so the turn ends cleanly and can be resumed. If the process
  is still running when the existing `sigintTimeoutMs` window ends, the daemon
  force-stops its process tree as before. No new timeout is involved.
- **`--chorus-only` denials are visible.** Any tool outside the Chorus MCP tools
  is refused explicitly. The agent is told to use Chorus tools or ask in a Chorus
  comment. The daemon logs `[Chorus] denied tool <name> (--chorus-only permission
  mode)`, with the tool name only and never its input. YOLO mode is unchanged.
- **`AskUserQuestion` is disabled** in every daemon wake
  (`--disallowedTools AskUserQuestion`), because no one is at the terminal to
  answer. Ask through a Chorus comment or elaboration instead. Interactive Claude
  sessions are not affected.

Verified live on Linux with Claude Code **2.1.283** and **2.1.284**. The wire
protocol is documented only at the Agent SDK level ("streaming input mode"), not
as a CLI contract, so re-check after a Claude Code upgrade:
`node docs/verification/claude-stream-json-live.mjs --model haiku` (it uses real
model tokens). Evidence:
[2.1.284](verification/claude-stream-json-live-2.1.284.json),
[2.1.283](verification/claude-stream-json-live-2.1.283.json). On Windows the
interrupt and process-tree cleanup are covered by injected platform tests only,
not a live Windows run (the same limitation as the Codex backend).

### Claude Code daemon: capability report

At the start of each Claude Code wake, the daemon tells the Chorus server what the
session has available. The Capabilities tab of the agent shows the latest
report. No other backend sends one.

- **Turn it off:** start the daemon with `CHORUS_CAPABILITY_REPORT=0` (or `false`).
  Nothing is collected or sent then. This is a variable of the daemon process, for
  all its agents; it cannot be set in an agent's own `env`.
- **What is sent:** the Claude Code version, and the names and sources of skills,
  workflows, plugins, MCP servers, subagents, hook events, settings keys and tools.
  A source is, for example, the name of a plugin or `project.settings.json`.
- **What is never sent:** values of settings, hook commands, contents of files, and
  prompts.
- **Who sees it:** the owner of the agent, workspace admins, and the people listed in
  `CHORUS_AGENT_DASHBOARD_ADMINS` on the server.
- **Remove an earlier list:** turning the report off keeps the last one on the
  server. Turn it off, then replace the list with an empty one, as that agent:

  ```bash
  chorus mcp call chorus_report_capabilities '{"claude_code_version":"0","items":[]}' --agent <name|uuid>
  ```

### Pi daemon: RPC transport

Each Pi wake launches one `pi --mode rpc --session-id <backend-uuid>` process, which
exits once the run is settled; processes are never reused across wakes. The
prompt is sent as an RPC command and stdin stays open until pi reports the run is
fully settled (after any automatic retry or compaction). There is no fallback to
the old `--mode json -p` path, and sessions created by it resume unchanged.

- **Minimum version.** Pi **0.85.0** or newer. The daemon checks `pi --version`
  once per executable; with an older pi it skips the wake and logs the upgrade
  command.
- **Interrupt.** An authorized interrupt from the UI is sent as a protocol
  `abort`, so the run (including a running tool) ends cleanly and the session can
  be resumed. If the process is still running when the existing `sigintTimeoutMs`
  window ends, the daemon force-stops its process tree as before. No new timeout
  is involved.
- **Extension dialogs are cancelled.** A blocking extension dialog (select,
  confirm, input, editor) is answered with "cancelled" immediately, and the daemon
  logs `[Chorus] cancelled pi extension <method> dialog (headless daemon)`.
- **Finding the process.** Pi sets its process title to `pi`, which overwrites
  its command line on Linux, so `pgrep -f 'pi --mode rpc'` finds nothing. Use
  `pgrep -x pi -P <daemon-pid>` instead.
- **Lost history is visible.** If pi cannot restore an idea's earlier session, the
  wake continues in a new session, the daemon logs a warning, and the conversation
  shows a notice.

Verified live on Linux with Pi **0.85.1**:
`node docs/verification/pi-rpc-live.mjs [--with-chorus]` (it uses real model
tokens). Evidence: [0.85.1](verification/pi-rpc-live-0.85.1.json). macOS and
Windows are covered by injected platform tests; a live run on each is a separate
human verification task.

### Codex daemon: App Server migration

Every Codex daemon wake now launches one isolated
`codex app-server --listen stdio://` process. The minimum verified CLI baseline
is **codex-cli 0.157.1**. Earlier versions are unverified; a CLI that lacks the
required protocol fails the wake. There is no `codex exec` fallback or backend
selection toggle. Explicit foreground commands such as
`chorus agents run --type codex -- exec ...` and `... -- resume ...` retain their
existing behavior.

The daemon initializes the connection, resumes the stored Codex thread (including
threads created by the previous `exec` backend), and starts one turn with the
current cwd and permission policy. Model options become App Server config
overrides; permitted `-c` settings such as `model_reasoning_effort` remain usable.
Options such as `--oss`, image arguments, or unknown future switches are not
silently discarded: use an equivalent supported config setting or an explicit
foreground command. Daemon-owned transport and permission controls remain protected.

A definitive “no rollout found” response permits one new thread, retaining the
original Chorus wake context. A continuity notice is uploaded to the conversation
and logged once. Other resume failures stop the wake and preserve the mapping.
New thread IDs are stored before the first turn, so an interrupted first turn can
be resumed. A session-map read failure starts fresh with a warning; a write
failure keeps the current thread running and warns that future continuity may
be reduced. Existing Chorus message queues and comment/elaboration interactions
keep their behavior; running turns are never steered or preempted by new messages.

Authorized interruption first sends `turn/interrupt` when a turn ID is known.
Startup cancellation closes the transport; bounded process-tree cleanup follows
both paths. Normal completion closes the server after the matching terminal event.
On Windows, Codex cleanup requires Windows PowerShell (`Get-CimInstance`) and
`taskkill`. It snapshots process identities before close and verifies surviving
descendants afterward; an already-gone root does not itself cause a failure.
Creation-time checks avoid known PID reuse. If queries or termination cannot be
verified within the existing deadline, cleanup fails visibly. Windows coverage
is currently through injected platform tests; Linux is the live-verified platform.
Native approval/elicitation requests receive a negative response where the
protocol supports one; requests without a safe negative response fail the wake.
No terminal prompt is opened. Failed, interrupted, or missing terminal outcomes
are never reported as a successful turn just because the process exits zero.
The restricted mode remains read-only with interactive approvals disabled. The
read-only sandbox gates every MCP tool on approval, and approval policy `never`
turns that into a refusal ("MCP tool call requires approval, but approval policy
is never"). So in restricted mode the daemon pre-approves exactly one MCP
server, the Chorus one, for the woken thread only. When your Codex config
(`~/.codex/config.toml`, or the agent's `CODEX_HOME/config.toml`; for TRAE CLI,
`traecli.toml` under `TRAE_HOME` or `~/.trae`) declares `[mcp_servers.chorus]`,
`thread/start` and `thread/resume` carry this per-thread override:

```json
"config": { "mcp_servers.chorus.default_tools_approval_mode": "approve" }
```

The sandbox stays read-only, so writes and other side-effecting commands are
still blocked. Tools of other MCP servers, and shell, file-change and permission
approvals, are still refused. The override is never written to your config
file. YOLO mode does not send it. Without a declared `[mcp_servers.chorus]`
table it is omitted, because the App Server would reject it. Verified live on
codex-cli 0.162.1 and traecli 0.209.1, for new and resumed threads
([record](verification/trae-app-server-0.209.1.md#chorus-only-mcp-pre-approval-d8)).
Two limits apply:
- Every tool of the server named `chorus` is pre-approved, including write and admin tools. What the woken agent can change in Chorus is therefore bounded only by its API key's permissions, so give a restricted daemon an agent key with only the permissions it needs.
- The daemon trusts whatever `[mcp_servers.chorus]` points at. Keep that entry pointed at your Chorus MCP endpoint, as `chorus agents add` writes it.

Only the plain `[mcp_servers.chorus]` table header is detected. Inline-table or dotted-key forms are not detected, so for them the override is not sent.
Put any other MCP rules in the Codex configuration, not in daemon `args`
(which protect `mcp_servers` overrides). A successful turn exit alone does not mean its MCP
calls succeeded.
The verified YOLO-mode smoke also successfully ran Chorus check-in.

Diagnostics report fixed failure classifications without provider payloads,
prompts, credentials, or raw stderr. For startup/protocol failures check the CLI
version, login, model/config, and local session-map permissions. Defaults bound
initialization to 30 seconds, thread/turn RPC setup responses to 60 seconds,
and cleanup to 10 seconds. A running turn has no inactivity watchdog or total
duration limit: quiet commands can keep running without emitting events. Use the
UI interrupt control to stop a genuinely stuck turn. Missing Chorus MCP config
retains warning-and-run behavior; install the Chorus plugin/config in every
custom Codex home for check-in and skill context.
Explicit `CLOSED` diagnostics are informational; transport failures remain
warnings. A missing-MCP warning appears once per spawner instance.

Protocol details and verification evidence are in
[the protocol contract](verification/codex-app-server-protocol.md) and
[the integration record](verification/codex-app-server-integration.md).

### TRAE CLI daemon

`chorus daemon --agent trae` (or `"agentType": "trae"` on an `agents[]` entry)
wakes TRAE CLI through the **same** Codex App Server implementation. Each wake
launches one isolated `traecli app-server --listen stdio://` process and uses
the same thread resume, interruption, cleanup and permission-mode mapping
described above. The **minimum tested version is traecli 0.209.1**. Earlier
versions are unverified. Differences from Codex:

- Binary `traecli` (override with `CHORUS_TRAE_PATH`); home `TRAE_HOME`
  (default `~/.trae`; Chorus reads `TRAE_HOME` only, not `TRAECLI_HOME`);
  config `traecli.toml`.
- Thread IDs and usage are stored in `~/.chorus/trae-sessions.json` and
  `~/.chorus/trae-usage.json`, separate from Codex, so threads never cross.
- Wake errors and daemon connections report `trae` as their source and client type.
- Per-agent `args` follow the Codex rules (`-m`, `-c key=value`, same protected
  keys). `--permission-mode` is not used; the daemon applies posture over RPC.
- traecli runs plugin hooks only after they are trusted. If the hooks are
  untrusted, a woken TRAE process still runs but skips the SessionStart check-in.

Setup, including the per-agent `TRAE_HOME` requirement, is in
[CONNECT_TRAE.md](CONNECT_TRAE.md).

### Antigravity CLI (agy) daemon

`chorus daemon --agent agy` (or `"agentType": "agy"` on an `agents[]` entry) wakes
Google Antigravity CLI headlessly. The **tested version is agy 1.5.25**. Each wake runs
one turn:

```bash
agy --input-format stream-json --output-format stream-json [--conversation <id>] [--dangerously-skip-permissions]
```

- Binary `agy` (override with `CHORUS_AGY_PATH`), cwd = the wake cwd. The prompt is
  written to stdin as one `{"event":"user","message":{"content":…}}` line and stdin is
  closed; `-p` is never used (it takes its value as the prompt).
- The `conversation_id` from the NDJSON stream (`init` → `step_update` → `result`) is
  stored in `~/.chorus/agy-sessions.json` and resumed with `--conversation <id>` —
  never `-c`/`--continue`, which would pick the cwd's most recent conversation. An id
  agy no longer knows starts a fresh conversation.
- Permission posture: `yolo` passes `--dangerously-skip-permissions`; `chorus` passes no
  skip flag and exports `CHORUS_PERMISSION_MODE=chorus`, so the plugin's `PreToolUse`
  hook auto-approves Chorus MCP calls, `read_file` and `send_message` only from a subagent to its own root conversation, and denies the
  rest. Actions that still need approval are auto-denied headless and logged from
  `result.denied_actions`.
- Wake errors, daemon connections and per-turn token usage report `agy` as their source
  and client type (shown as **Antigravity CLI** in the UI).
- agy has no `SessionEnd` hook; sessions close on `Stop` or by server-side inactivity,
  and post-tool reminders arrive on the next model call (`PreInvocation`).

Setup (including model configuration) is in
[CONNECT_AGY.md](CONNECT_AGY.md).

---

## Background mode & lifecycle

Run the daemon detached in the background and manage it with lifecycle
subcommands. All of this is pure Node — no native dependencies, cross-platform.

```bash
chorus daemon -d          # start detached: pidfile + logfile, foreground returns
chorus daemon status      # is it running? (+ pid)
chorus daemon logs        # show ~/.chorus/daemon.log
chorus daemon restart     # stop (if running) then start a fresh detached instance
chorus daemon stop        # terminate the recorded daemon and remove the pidfile
chorus daemon stop --force  # force-clean the pidfile when a stuck/unverifiable
                            # pid blocks a normal stop (best-effort signal first)
```

- Background state lives in `~/.chorus/daemon.pid` and `~/.chorus/daemon.log`.
- `-d` refuses to start a second daemon when a live one is already recorded.
- The pidfile records the daemon's **identity** (start time + command line), so
  a pid recycled by the OS after a reboot — even one now owned by another user —
  is detected as stale and cleaned up automatically instead of blocking
  `stop`/`start`. If a stop still cannot signal the recorded pid, its error
  message points to `chorus daemon stop --force`.
- `stop` exits `0` whenever it leaves the system with no daemon and no pidfile
  (stopped, stale-cleared, or forced), so `chorus daemon stop && …` chains
  survive a self-heal.
- **First-run `-d` on a terminal** completes the credential prompts and the YOLO
  `y/N` confirmation in the **foreground** parent (which holds the TTY) and
  persists them *before* detaching — so the detached child never hits an
  interactive prompt.
- Every lifecycle subcommand reports clearly when no daemon is running (it never
  fails silently).
- **Under a supervisor (`chorus daemon install`)** these same subcommands
  delegate to the service manager instead of the pidfile: `status`/`stop`/
  `restart`/`logs` drive `systemctl`/`journalctl`. See "Auto-start on boot /
  login" below — that is the recommended way to run the daemon permanently.

---

## Auto-start on boot / login

### Recommended: `chorus daemon install` (Linux)

```bash
chorus daemon install --cwd ~/proj          # generate the systemd --user unit,
                                             # daemon-reload, enable --now
chorus daemon install --cwd ~/a --cwd ~/b    # serve several paths at boot
chorus daemon install --browse-root ~/work   # allow project directory browsing
chorus daemon uninstall                      # disable + remove the unit
```

`cwds` are registered as daemon instances at startup. `browseRoots` are a
separate allowlist for remote directory discovery and directed runtime
execution; they do not create startup connections. Repeat `--browse-root` for
multiple roots. Precedence is command line, `CHORUS_DAEMON_BROWSE_ROOTS`,
`daemon.json`, then the daemon user's home directory. File changes require
`chorus daemon restart`.

Project settings can fix one host and cwd independently for each Agent. A fixed
cwd stays authoritative for that user and project until replaced or cleared.
Without one, operation pickers can use a registered directory or browse an
allowed directory for that operation only. Temporary choices do not modify
`daemon.json`, register an instance, or persist a project preference.

`install` generates a correct `systemd --user` unit and starts it — you never
hand-write the file. It captures the `--chorus-only` flag you pass, plus absolute
`node` / `chorus.mjs` paths and your current `PATH`, and runs `systemctl --user
daemon-reload` then `enable --now`. The served working directories (`cwds`) and
the chosen agent backend (`agent`) are **persisted to `~/.chorus/daemon.json`**
rather than baked into the unit — the daemon reads them back at start, so a single
source of truth stays in one place. After install, the lifecycle subcommands
**delegate to systemd** automatically — `chorus daemon status` / `stop` /
`restart` / `logs` drive `systemctl` / `journalctl`, so a supervised daemon is
never misreported as "not running".

**Lingering (survive logout, start at boot).** A `systemd --user` service lives
inside your per-user manager, and without *lingering* systemd-logind stops that
manager — and the daemon with it — a few seconds after your last session (e.g.
SSH) closes, and does not start it at boot until you log in again. So after the
unit is enabled, `install` checks `loginctl show-user <you> -p Linger` and, when it
is `no`, runs `loginctl enable-linger <you>` for you (most distros' polkit policy
allows enabling it for yourself without `sudo`). If that is refused — or
`loginctl` / logind is unavailable — the install still succeeds, but prints a
prominent warning that the daemon will stop at logout plus the exact
`sudo loginctl enable-linger <you>` command to run. Pass `--no-linger` to skip this
step. `chorus agents add` does the same when it installs the service, and whenever
it finds the systemd service **already** installed it still checks lingering —
even if you answer N to the auto-start prompt or run non-interactively without
`--daemon-autostart` — leaving the unit untouched. So re-running
`chorus daemon install` or `chorus agents add` fixes an existing host. The
enable call is made with interactive authorization disabled and a bounded wait
(logind `SetUserLinger` with `interactive=false`, rather than `loginctl
enable-linger`, which always allows a polkit prompt), so an install never hangs
on an authentication dialog; a denial falls straight through to the warning. `chorus daemon status` shows `linger: yes`, or warns with the
fix command when lingering is off. `chorus daemon uninstall` deliberately leaves
lingering enabled, since other user services may rely on it (turn it off yourself
with `loginctl disable-linger` if you want).

On a terminal, `install` prompts interactively for the agent backend (Claude Code
/ Codex / TRAE CLI / Kiro / … — Enter accepts the Claude Code default) unless you pass `--agent`
(or export `CHORUS_AGENT`, or already have one stored), then checks the selected
CLI is on `PATH` and warns if it is missing. Pass `-y` / `--yes` — or run on a
non-TTY — to skip the prompt and take the default.

> **Why a command instead of a hand-written unit?** The generated unit runs the
> daemon in the **foreground** (`Type=simple`, no `-d`) so systemd owns the
> process directly. Hand-writing a `Type=forking` unit around `chorus daemon -d`
> looks reasonable but breaks badly: `-d` self-daemonizes (it forks a detached
> child and writes a JSON pidfile systemd can't parse), so systemd never adopts
> the child as `MainPID`, marks the service failed, and `Restart=on-failure`
> retries every few seconds — each retry's `-d` preflight then finds the previous
> orphan alive via the pidfile and refuses, an infinite restart loop that also
> pins the server-side connection rows. Let `install` write the right unit.

> Pre-authorize YOLO before enabling auto-start: run `chorus daemon` once on a
> terminal and confirm the `y/N` prompt (persists `yoloAckAt`), **or** pass
> `--chorus-only` to `install` to keep the unattended daemon restricted.
> `install` also needs credentials the unit can see — run `chorus login` first
> so they land in `~/.chorus/daemon.json` (not just your shell env).

### Manual setup (macOS, or advanced Linux customization)

`chorus daemon install` is Linux-only; on macOS it prints the plist below for you
to install by hand, and on Windows it prints the foreground command to wrap in
Task Scheduler. Use these templates directly if you need to customize the unit.

> Replace `/usr/local/bin/chorus` with your actual install path (`which chorus`).

### macOS — launchd LaunchAgent

Save as `~/Library/LaunchAgents/dev.chorus.daemon.plist`, then
`launchctl load ~/Library/LaunchAgents/dev.chorus.daemon.plist`:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>dev.chorus.daemon</string>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/local/bin/chorus</string>
    <string>daemon</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>/tmp/chorus-daemon.log</string>
  <key>StandardErrorPath</key>
  <string>/tmp/chorus-daemon.log</string>
</dict>
</plist>
```

Unload with `launchctl unload ~/Library/LaunchAgents/dev.chorus.daemon.plist`.

### Linux — systemd user service

Save as `~/.config/systemd/user/chorus-daemon.service`, then
`systemctl --user enable --now chorus-daemon`:

```ini
[Unit]
Description=Chorus daemon
After=network-online.target

[Service]
Type=simple
# PATH must include the dir holding `claude` (a unit does NOT inherit your shell PATH).
Environment=PATH=%h/.local/bin:/usr/local/bin:/usr/bin:/bin
ExecStart=/usr/local/bin/chorus daemon
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
```

A hand-written `--user` unit only keeps running after you log out (and starts
at boot) with lingering: `loginctl enable-linger "$USER"` (`chorus daemon install`
does this for you). Stop/disable with
`systemctl --user disable --now chorus-daemon`. Logs: `journalctl --user -u chorus-daemon`.

**Boot auto-start checklist (learned the hard way).** A systemd unit runs with a
minimal environment — it does **not** source `~/.zshrc` / `~/.bashrc`. Two things
bite operators who rely on their interactive shell setup:

1. **Persist credentials with `chorus login`, not shell env.** If your
   `CHORUS_URL` / `CHORUS_API_KEY` live only in `~/.zshrc`, the unit can't see
   them and the daemon crash-loops (`Restart=on-failure` will retry forever).
   Run `chorus login` once so the credentials land in `~/.chorus/daemon.json`,
   which the daemon reads directly. (Re-running `chorus login` later is safe —
   writes are field-level merges, so your `cwds` / `yoloAckAt` survive.)
2. **Put `claude` on the unit's PATH.** The unit's PATH usually omits
   `~/.local/bin`, where `claude` is commonly installed. Without it the daemon
   starts and subscribes but every wake fails to spawn `claude` — and it now
   prints a loud `⚠ claude CLI NOT FOUND` line at startup (visible in
   `journalctl --user -u chorus-daemon`). Set `Environment=PATH=...` as above
   (or `Environment=CHORUS_CLAUDE_PATH=/abs/path/to/claude`).

Alternatively, declare credentials and paths explicitly on the unit instead of
relying on the login file — e.g.
`Environment=CHORUS_URL=… CHORUS_API_KEY=cho_… CHORUS_DAEMON_CWDS=/path/a:/path/b`
and `ExecStart=/usr/local/bin/chorus daemon --chorus-only` for a restricted
unattended posture.

---

## Quick reference

| Need | Command / setting |
|------|-------------------|
| Start (foreground) | `chorus daemon` |
| Start (background) | `chorus daemon -d` |
| Install as a boot service (Linux) | `chorus daemon install [--cwd …]` |
| Remove the boot service | `chorus daemon uninstall` |
| Stop / status / logs / restart | `chorus daemon stop` / `status` / `logs` / `restart` (delegate to systemd when installed) |
| Restrict the woken agent | `--chorus-only` / `CHORUS_CHORUS_ONLY=1` |
| Force full autonomy | `--yolo` / `CHORUS_YOLO=1` (also the default) |
| Verbose per-wake logs | `--verbose` / `CHORUS_VERBOSE=1` |
| Send no capability report | `CHORUS_CAPABILITY_REPORT=0` |
| Choose agent backend | `--agent claude-code|codex|trae|kiro|pi|agy` / `CHORUS_AGENT` |
| Point at a `claude` binary | `CHORUS_CLAUDE_PATH=/path/to/claude` |
| Save credentials | `chorus login` (or interactive on first `chorus daemon`) |
| Call MCP tools directly | `chorus mcp call|whoami|list` — see [MCP_CLIENT.md](./MCP_CLIENT.md) (reuses these same credentials + `--agent`) |
| Per-subcommand help | `chorus daemon --help`, `chorus login --help`, `chorus mcp --help` |
