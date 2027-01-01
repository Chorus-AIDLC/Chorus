# Swarm visual identity, terminology and flow UX

Source Idea: `e8398f41-7625-42a8-8d5b-7af262104ade` (section 2, UI/UX). Elaboration resolved in two rounds; decisions are cited inline as `q<N>`. This is proposal 3 of 3. The siblings are `harden-swarm-dispatch-resilience` and `harden-swarm-revocation-identity`.

## Why

Swarm surfaces grew over three changes, and there is no shared visual language between them.

- **Entry point looks generic.** On the Idea Tracker, the swarm entry is a menu item inside Actions (`idea-actions-menu.tsx:193`). It uses the generic lucide `Network` icon and the `default` tone. The same icon is also used by the project Graph.
- **Brand colour is mixed with status.** The run card, run modal, plan dialog, pending list and executor chips reuse status colours for unrelated meanings:
  - green is used both for "confirm" and for "completed";
  - purple is used for "pending plan", "recommended" and "aggregating";
  - the light amber foreground `#B26A00` on `#FFF3E0` reaches only 3.86:1 contrast.
- **zh terminology is ambiguous:**
  - 「负责人」 means assignee, Team lead and the swarm main agent;
  - in en, "Worker" is both the swarm shard and a Team role;
  - zh mixes 智能体 / Agent, 集群 / Swarm and 智能体电脑 / Agent 电脑 / 守护进程.
- **Merge authorisation is under-explained.** The UI never says that the main agent merges ordinary writable branches automatically. Only branches whose executor was revoked need the owner's explicit permission.
- **The four-step flow fails silently.** Examples:
  - eligibility and executor fetch errors are ignored;
  - disabled reasons are shown only in tooltips;
  - "Cancel plan" has no confirmation;
  - load errors offer no retry;
  - the requested state does not show that the main agent is offline.

## What Changes

- **Swarm brand identity**
  - Add a celadon "three-cell" `SwarmMark` (q8). Light `#0E6466` on `#E4F5F3`; dark `#83DED6` on `#143537`. The colours are exposed as `--swarm-*` tokens in `globals.css`.
  - The mark replaces `Network` wherever it identifies Swarm. The project Graph and the Team section keep their own icons.
- **Entry point stays in the Tracker Actions menu** (q7, round 2).
  - The Swarm menu item gets the mark, a health dot and progress text, e.g. "Swarm · Running 2/4".
  - The Actions trigger itself is not recoloured.
  - Acceptance: once Actions is open, the Swarm item can be recognised at a glance in both themes.
  - The standalone `UseSwarmButton` (Task, Proposal) uses the same entry content.
- **Motion** (q9): when a run enters `running`, the dot breathes twice and then stays still. Motion is fully static under `prefers-reduced-motion: reduce`. Attention, retrying and terminal states never animate.
- **One status map.** Every surface draws its health tone and icon from one table. Brand colour never stands for a health state. The light amber foreground becomes `#8A5300`.
- **Terminology** (q10–q12):
  - zh lead becomes 牵头人; assignee stays 负责人;
  - the swarm main agent is always 主 Agent;
  - a worker is 工作者;
  - the Team `worker` role is shown as "Swarm executor" / 「Swarm 执行」, and its internal enum is unchanged;
  - the daemon is called 守护进程 / daemon everywhere user-facing (q12 chose this over "agent computer");
  - 集群 becomes Swarm, and 智能体 becomes Agent;
  - an i18n test guards these terms.
- **Merge authorisation copy** for revoked-executor branches and for the writable mode hint.
- **Flow guidance**:
  - disabled reasons shown inline;
  - errors with retry;
  - an empty candidate-pool state;
  - a confirmation dialog for "Cancel plan";
  - a hint when the main agent is offline;
  - an attention count;
  - next steps for retained branches;
  - an auto-finalize summary;
  - "error" kept separate from "no permission" in the revoked-merge confirmation;
  - an eligibility Retry reachable from the entry itself, by keyboard and touch (the dialog-level retry alone is unreachable after a failed first check);
  - an auto-finalized notice keyed on the `finalized` event's `auto` flag that never claims "nothing was merged" (merging happens on the main agent's machine);
  - decline copy that shows either the localised default or the agent's custom reason, matching the single stored value;
  - a neutral (not green) budget-enforcement chip.
- **Executor presence dot** (Idea §1.6 "executor column lacks online state", option G3). Online means "an effectively online, swarm-capable connection" on both server and client. The server snapshot is overridden live only by a successful, determinable presence result for the viewer's own agents; unknown never renders as offline.
- **`docs/design.pen`**: light and dark key screens, plus a state-variants page.

## Capabilities

### New Capabilities
- `swarm-visual-identity`: the brand mark, tokens, shared status map, entry content and motion rules.
- `swarm-terminology`: the canonical en/zh glossary for swarm and Team terms, and its guard test.

### Modified Capabilities
- `swarm-run-ui`: guidance, error and empty states in the four-step flow; merge copy.
- `swarm-delegation-ui`: executor presence dot; empty pool state; Worker role display name.
- `idea-tracker-actions-menu`: the Swarm item carries brand identity and live health.

## Impact

- **Frontend:** `src/components/swarm/**`, `src/app/(dashboard)/projects/[uuid]/dashboard/panels/idea-actions-menu.tsx`, `src/app/(dashboard)/pending/pending-list.tsx`, `src/components/agent-team/idea-team-section.tsx`, `src/app/globals.css`, `messages/en.json`, `messages/zh.json`.
- **Server:** an additive `executorOnline` field on the worker DTO returned by `getRunDetail`, and an additive `swarmCapable` field on the agent-connections DTO. No schema change.
- **Overlap with sibling proposals:**
  - `harden-swarm-dispatch-resilience` owns the worker `waitReason` semantics, health derivation and label keys; a run-list aggregate so list surfaces don't flag `retrying` + `queued` as attention; the complete ordered re-confirm change list with semantic keys; and the candidate-pool cap in `agent-pool-select.tsx`. This change consumes the aggregate in the drawer and menu item, and renders the change list once in `plan-summary.tsx`.
  - `harden-swarm-revocation-identity` owns the attempt-level execution-capability values and their copy keys (under `swarm.*`, following the glossary defined here). This change owns their layout and colour; capability is never shown as a permanent executor property.
  - Code rebases onto whichever lands first. **This change's E2E task is the final acceptance owner**: it runs after both siblings merge, runs the terminology guard over all `swarm.*` keys including theirs, and asserts list/menu/modal agreement and the combined rendering on the same screens.
- **Docs:** `docs/design.pen`.
