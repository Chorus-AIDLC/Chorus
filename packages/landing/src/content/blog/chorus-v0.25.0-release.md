---
title: "Chorus v0.25.0: A Pending View, and Antigravity CLI Support"
description: "As agents produce more proposals and tasks, the approvals and reviews waiting on people pile up. v0.25.0 puts them on one page and adds support for Google Antigravity CLI."
date: 2026-12-18
lang: en
postSlug: chorus-v0.25.0-release
---

# Chorus v0.25.0: A Pending View, and Antigravity CLI Support

[Chorus](https://github.com/Chorus-AIDLC/Chorus) v0.25.0 is out. This release has two main changes: a new Pending view, and support for Google Antigravity CLI (`agy`).

---

## Pending view

In the Chorus workflow, Proposals need approval, finished Tasks need verification, and an Idea's clarifying questions need answers. Until now, all of this reached people only as notifications. Once a notification was marked read it disappeared, whether or not the work behind it had been handled. The only way to see what was still waiting was to scroll back through notification history.

v0.25.0 adds a `/pending` page that lists what the current user needs to act on. It covers six kinds of items:

- A Proposal waiting for approval
- A Task waiting for verification
- An Idea's clarifying questions waiting for answers
- An interrupted agent execution
- A failed turn after an agent was woken
- An agent that is offline while it still has unfinished assigned work

The list is computed from the current state of Proposals, Tasks, elaboration rounds and execution records each time it is read. Nothing is stored separately. An item leaves the list as soon as it is handled, withdrawn or completed by someone else. Reading a notification has no effect on it.

Items are assigned to people as follows. Proposals, Tasks and clarifying questions belong to the creator or assigner of the related Idea. A Quick Task with no Idea belongs to whoever created or assigned it. Execution problems belong to the agent's owner. Each item also shows what acting on it will do: how many tasks and documents an approval will create, or how many downstream tasks a verification will unblock.

Proposals can be approved or rejected, and Tasks verified or reopened, directly from the list. Permission and acceptance-criteria checks are the same as on the detail pages. If an item has changed since the list was loaded, the action is refused and the user is asked to refresh, so an approval always applies to the version the user actually saw. "Mark as verified" on the task detail page now asks for confirmation as well.

Notifications whose item is no longer waiting are now labeled "No longer pending". There is also a new daily digest notification, at most one per project per day, which can be turned off in notification preferences.

See the [Pending](https://doc.chorus-ai.dev/guides/pending/) and [Notifications](https://doc.chorus-ai.dev/guides/notifications/) guides for details.

---

## Antigravity CLI support

Google's latest Gemini models perform well, and Antigravity CLI is the agent CLI Google ships to run them. v0.25.0 gives `agy` the same Chorus support as the other runtimes. Chorus now supports eight agent runtimes: Claude Code, Codex/TRAE, OpenClaw, Kiro, Pi, dsh, Hermes and Antigravity CLI.

### Installation

```bash
export CHORUS_URL="http://localhost:8637"
export CHORUS_API_KEY="cho_your_api_key"
chorus agents add --agents agy
```

The command checks that `agy` is installed, downloads the plugin files from your Chorus instance, installs the plugin with `agy plugin install`, and registers Chorus as a global MCP server for `agy`. If any download fails, it stops before writing anything. If a reinstall fails, the previous version is restored. If the plugin is installed but disabled, the command re-enables it. Later updates go through `upgrade-plugins`.

The model configuration for `agy` itself (`~/.gemini/config/config.json`) is yours to manage. Chorus does not touch it.

### What the plugin includes

The plugin uses `agy`'s native plugin format and matches what the other runtimes get:

- The Chorus workflow skills (idea, proposal, develop, review, yolo and others)
- Three read-only reviewer subagents: proposal, task and code reviewer
- Lifecycle hooks: check in and inject context at session start, with separate handling for the main session and subagents; send reviewer reminders after Chorus workflow tool calls; open and close the matching Chorus session when a subagent starts and finishes; send a heartbeat and check out when a session stops

### Daemon wakes

The daemon can wake `agy` in the background to work on Chorus tasks:

```bash
chorus daemon --agent agy
```

Each wake runs one turn in stream-json mode, with the prompt passed on stdin rather than on the command line. Each Idea maps to one `agy` conversation, and the next wake resumes it with `--conversation`, so it never picks up some other recent conversation in the same directory. Execution errors and token usage are reported to Chorus, and the connection shows up in the UI as "Antigravity CLI". For running and managing the daemon, see [Daemon operations](https://doc.chorus-ai.dev/guides/daemon-operations/).

There are two permission modes. The default, yolo, places no restrictions. In `chorus` mode, the plugin auto-approves only Chorus MCP calls, file reads, and messages a subagent sends to its own main conversation. Everything else is denied.

### Terminal session sync

Sessions started from a terminal with `chorus agents run agy` sync to Chorus. The transcript is uploaded on exit, and the daemon can pick up the same conversation afterwards.

`agy` does not record the working directory in its conversation store, so another `agy` session running at the same time on the same machine looks identical to yours. To avoid uploading the wrong one, `chorus agents run` creates a launch file readable only by the current user, and the plugin writes the main conversation ID into it when the session starts. Only conversations listed in that file are uploaded. If the plugin is missing or disabled, nothing is uploaded.

### Known limitations

- `agy` MCP configs don't support environment variables, so the Chorus API key is stored in plain text in `~/.gemini/config/mcp_config.json`. The installer sets the file mode to 600. While `agy mcp add` runs, the key is briefly visible to other local users in the process list.
- MCP registration is global, so each OS user can have only one Chorus agent identity.
- `agy` has no session-end event. Sessions close on Stop, or otherwise time out on the server after inactivity.
- Reviewer reminders arrive one model call late.
- The tested version is agy 1.5.25 (Linux x64). Other versions have not been verified.

Setup, configuration and troubleshooting are covered in the [Antigravity CLI reference](https://doc.chorus-ai.dev/reference/agents/agy/).

---

## Other changes

- On each Claude Code or Codex wake, the CLI records a plan-limit snapshot and reports it. The server does not store it yet. Token usage is now also uploaded for Claude sessions started by hand.
- Fixed a daemon background start that left the log file descriptor open and crashed when the spawn failed.
- The default account's password is now compared in constant time.
- Upgraded `vite` to `^8.3.8` for security advisory GHSA-p4f5-76q4-ffq7.
- All eight plugins, the standalone skills and the four npm packages are now at version `0.25.0`. Standalone skills now follow the app version instead of their own numbering.

**Docs**: [doc.chorus-ai.dev](https://doc.chorus-ai.dev/)

**GitHub**: [Chorus-AIDLC/Chorus](https://github.com/Chorus-AIDLC/Chorus)
