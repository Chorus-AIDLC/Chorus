# Chorus (AI-DLC) — always-on rule

This workspace is connected to **Chorus**, an AI-agent + human collaboration platform that runs the
AI-DLC lifecycle: `Idea -> Proposal -> Document + Task -> Execute -> Verify -> Done`. Its philosophy
is the **Reversed Conversation**: AI proposes, humans verify.

- **Use the Chorus skills.** For long-horizon work, follow AI-DLC through the stage skills rather than
  coding ad hoc: `/chorus` (overview, shared tools, permissions), `/chorus-idea`, `/chorus-proposal`,
  `/chorus-develop`, `/chorus-review`, `/chorus-yolo`, `/chorus-quick-dev`, `/chorus-orchestrate`,
  `/chorus-research`, `/chorus-brainstorm`, `/chorus-openspec-aware`, `/chorus-spec-lite`,
  `/chorus-docs`, `/chorus-cli`. Use `chorus_search` to find the idea/proposal/task the user means.
- **Chorus tools.** They live on the global MCP server `chorus`: call them with `call_mcp_tool`
  (`ServerName: "chorus"`, `ToolName: "chorus_<tool>"`). The skills write bare names such as
  `chorus_get_task`.
- **Hooks do the bookkeeping.** The `SessionStart` hook checks you in and injects your Chorus identity
  and the resolved `## Spec Mode`. After `chorus_pm_submit_proposal`, `chorus_submit_for_verify` and
  `chorus_admin_verify_task`, a reminder to spawn the matching read-only reviewer
  (`chorus-proposal-reviewer` / `chorus-task-reviewer` / `chorus-code-reviewer`, via `invoke_subagent`)
  arrives before your next model call. Worker subagents get their own Chorus session injected at their
  `SessionStart`. Never call `chorus_create_session` or `chorus_close_session` yourself.
- **Reviewers are asynchronous.** `invoke_subagent` returns immediately; wait for the subagent's
  completion message, then read THIS round's `VERDICT:` comment with `chorus_get_comments`. The
  completion message is not the verdict, and absence is never a PASS.
- **Stay in your permission set.** Chorus enforces permissions server-side from the API key's preset.
  Surface a missing permission to the human instead of looping.
- **Keep the human in the verify seat.** Outside `/chorus-yolo`, get explicit human confirmation before
  irreversible gates. Never merge or push without explicit human approval.
- **Headless rule.** When `CHORUS_DAEMON_HEADLESS=1` (a Chorus daemon wake — no human at the terminal),
  never call `ask_question` or wait on terminal input. Persist the question or decision through Chorus
  instead (an elaboration round and/or a `chorus_add_comment` that @mentions the responsible human),
  then end the turn without polling.
