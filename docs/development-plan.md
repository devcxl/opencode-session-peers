# Development plan

Status: implemented. Tickets #2–#9 are merged and CI-verified (see the issue tracker). This document
is the design of record; where a measurement contradicted it, the measurement won and the ADR carries
an amendment — reconcile the two before trusting a paragraph here.

## What we are building

An opencode v2 plugin that lets sessions on the same machine message each other: list peers, send,
ask and block for a reply, hand over context — porting the behaviour of
[`nicobailon/pi-intercom`](https://github.com/nicobailon/pi-intercom) v0.17.0 onto opencode's plugin
API.

In scope: `list`, `list-cwd`, `send`, `ask`, `reply`, `pending`, `status`, `cancel`, `handover`;
attachments (`file` / `snippet` / `context`); scope partitioning; the subagent supervisor channel.

Out of scope, deliberately: cross-machine relay, any human-facing UI of our own (the TUI half is
a read-only roster view inside the host's own dialog), broadcast, message revocation
(`supersedes` / `retryOf`), the extension bus / outbox, structured interviews, `herdr` / tmux /
project-pane integration, and a standalone CLI. The original ships a CLI, but the host already provides
that surface — `opencode session list`, `opencode run --session <id> "<text>"`, `opencode api` — using
its own credentials; a CLI of our own would have to reach into either `service.json` or the host's
internal store, which ADR-0001 and ADR-0004 reject.

## Module boundaries and dependency direction

```
index.ts                 package entry — re-exports src/index.ts
src/index.ts             plugin definition — { id, setup } checked with satisfies Plugin.Plugin; wiring only
src/config.ts            plugin options: parse, validate, defaults; invalid config fails closed
src/domain/              pure rules; imports nothing outside itself
  types.ts               Message, PeerRecord, AskRecord, DeliveryOutcome
  addressing.ts          session id -> exact -> title -> id prefix; ambiguity fails closed
  policy.ts              inbound policy, admission rules (mutual ask, single pending ask, reply authority)
  errors.ts              codes and human-readable texts
  format.ts              roster rows, message bodies, reply hints
src/host/                the only place `ctx.*` appears
  session.ts             prompt / context / get / wait / rename adapters
  events.ts              event subscription and the live session index
  storage.ts             namespaced, versioned reads/writes over `ctx.storage`
  tools.ts               tool registration through `ctx.tool.transform`
  tui.ts                 the TUI context's port: palette, roster RPC, commands, dialogs
src/peers/roster.ts      publish own sessions, read others, expire stale entries, scope filter
src/ask/handshake.ts     pending asks, reply routing, timeouts, late-reply degradation
src/actions/*.ts         one module per action; each returns result text plus details
src/host/handover.ts     model-written handover adapter through `ctx.session.generate`
src/domain/handover.ts   handover prompt, body validation and message formatting
src/skill.ts             model-facing usage text
src/rpc.ts               the versioned roster contract the TUI half (and other plugins) read
tui.tsx                  TUI package entry — re-exports src/tui/index.tsx
src/tui/                 the TUI half; same boundary rules, its own host port
  index.tsx              wiring: `/peers` opens the roster dialog; `/peers-scope` moves the session
  feed.ts                one snapshot, then change events, with a slow refresh as the floor
  view.ts                pure: what the dialog shows, cell by cell
  dialog.tsx             draws the view's blocks; the table is the host's table renderable
```

The TUI half is a second entrypoint (`./tui`), loaded beside the server plugin by one version. It
renders nothing on its own: `/peers` (or `Session peers` in the palette) opens the host's dialog and
the roster is drawn in it as a table. `test/boundaries.test.ts` enforces the same import rules for
the `.tsx` half as for the server half.

Scripts and humans reach this plugin through the host's own CLI (`opencode session list`,
`opencode run --session <id> "<text>"`, `opencode api`) rather than a CLI of our own; see the scope note
above.

Dependency rule: `actions -> (peers, ask, host) -> domain`, and `index -> config + the rest`.
`domain` never imports `host`. A unit test asserts that rule by scanning imports, so the boundary
cannot rot silently. [`package-dependency-graph.md`](./package-dependency-graph.md) is the generated
layer table and dependency graph for every logical package; `bun run graph:check` rejects upward or
same-layer cross-package imports, cycles, and a stale document.

## Key mechanisms

1. **Delivery.** `ctx.session.prompt({ sessionID, text, delivery })`. The inbound policy maps onto the
   host's native modes: idle recipient -> `queue` (starts a turn), busy recipient -> `steer` (injected
   at the next safe boundary, no interruption). Defaults follow `pi-intercom`: trigger always, steer
   when busy. Because delivery is one call made by the sender, the recipient's trigger **travels with
   its roster record** and is enforced by the sender (ADR-0005). A send is not queued.
2. **Roster.** Each plugin instance publishes the sessions it serves to `ctx.storage` with a heartbeat,
   reads the whole registry, and filters by scope. Rows are formatted like the original's
   (`name (session id) — cwd (model · status)`), with the whole id rather than a prefix, so a row can be
   pasted into anything else. Module-level state
   cannot be used: the plugin is instantiated once per location, with a fresh module instance.
3. **Ask / reply routing.** An ask publishes `ask/<askId>` (asker, target, question, expiry) and then
   prompts the target. The target's agent answers with `peers({action:"reply"})`; the instance serving
   the target writes `reply/<askId>`; the asker polls storage while an ask is outstanding and resolves
   its blocked tool call. Same-instance asks short-circuit in memory. Timeout is not cancellation: on
   timeout the tool returns the original's wording, and a late reply degrades into a normal inbound
   message. Admission rules from the original are kept: one pending ask per session, mutual asks
   refused, and inside a turn triggered by an inbound ask a non-reply message to a third session is
   refused.
4. **Parked detection.** Before asking a session that is the caller's own parent, read the parent's
   transcript: if it holds a `subagent` call whose status is `running`, the parent cannot drain its inbox
   and the ask is refused with guidance. Measured on 2.0.29, the host does **not** attribute a running
   subagent call to the child it spawned, so the rule deliberately over-covers rather than deadlock —
   see ADR-0002 and its amendment.
5. **Handover.** `ctx.session.generate` with the original's fixed sections, plus a header carrying
   sender, cwd and git branch.
6. **Configuration.** `trigger`, `busyDelivery`, `replyHint`, `scope`, `askTimeoutMs` and
   `rosterTtlMs` — all plugin options, defaults taken from the original. `confirmSend` is dropped: it
   needs a human surface, and this plugin deliberately has none.

### TUI roster feed and dialog constraints

- **Feed ordering.** The feed installs the RPC event subscription before its first read, so the
  snapshot is at least as new as the start of the subscription. Events replay nothing: an event
  after the snapshot marks the state stale, and a read in flight when an event arrives is followed
  by exactly one more read. A failed read is its own state — never silence or an old roster shown
  as current. A slow refresh (60 s) is the floor under events, not the primary mechanism. The
  snapshot is of the open session's scope; a preview asks for another scope until the next read
  returns to the session.
- **Dialog layout.** The host owns the dialog chrome; the plugin draws the title, context lines,
  two tables (the session's own row above the peers' page) and the notes. Measured in the former
  sidebar panel's slot: an element whose *content* changes is redrawn, while inserting or removing
  elements was not reliably redrawn on its own. The dialog therefore keeps a fixed element tree and
  changes only what its blocks say. Both tables measure their column widths against the same cells
  so the two sections line up.

## Milestones

Each milestone ends at a gate that must be observed, not assumed.

| # | Deliverable | Gate |
| --- | --- | --- |
| M1 | `domain/` + `config.ts` with unit tests, CI workflow, lockfile | `bun test` green locally and in CI; import-boundary test green |
| M2 | `host/` + roster; dev loading via this repo's `.opencode/opencode.json` | two sessions in two directories see each other in an isolated instance |
| M3 | `send` + inbound policy | a message sent from directory A arrives in directory B's session and lands mid-turn when busy |
| M4 | `ask` / `reply` + routing + timeout | cross-instance ask returns the reply; timeout wording matches; a late reply degrades to an ordinary message |
| M5 | `handover`, attachments, scope | handover sections present; scoped sessions cannot see across the boundary |
| M6 | supervisor channel + skill text | foreground-spawned child fails fast; `background: true` child gets a real reply |
| M7 | publish readiness | README / SECURITY / CHANGELOG written; `npm pack` contents reviewed; typecheck and tests green |

## Verification

- **Unit** — `bun test` over `domain/` (addressing, policy, formatting, error texts).
- **Integration** — a harness in `scripts/` that boots an *isolated* opencode instance (own
  `XDG_*` dirs and port), creates two sessions in two directories, drives them, and asserts on tool
  results. This is also the acceptance test for M2-M6.
- **Isolation** — never touch the developer's live service, its database, or `service.json`; the
  harness owns its own state and cleans up.

## Questions settled by measurement

The questions this plan originally left open are settled by the research notes under `docs/research/`
and the implementation:

- `ctx.storage` across processes and its API shape, cross-location delivery and the reply hop —
  `ask-reply-handshake.md`, `cross-process-prompt.md`, `opencode-2.2.5-stage-one.md`.
- Where `steer` lands relative to a running turn — `opencode-v2-plugin-api.md` §6.3 and
  `subagent-background-mode.md`.
- Parked detection from the transcript — `parked-parent-signal.md` and ADR-0002's amendment.
- Reclamation of stale roster entries — `src/peers/reclaim.ts` and `test/reclaim.test.ts`.
- A `send` to a peer that has gone away does not wait — ADR-0005.

## Risks

- **Host-internal coupling.** `ctx.storage` is a documented plugin API but its backing encoding is
  internal; keep it behind `host/storage.ts` so a host upgrade touches one file.
- **Per-location instances.** Verified: each location gets its own module instance. Any machine-wide
  state must live in storage, never in a module singleton.
- **Global tool visibility.** Tools register per loaded location, so `peers` is visible to every session
  of that location; scope configuration is the only gate. This is a consequence of the host API, not a
  choice, and is recorded in ADR-0003.
- **Parked detection** rests on message-record shapes that a host upgrade may change; it degrades to a
  conservative fail-fast rather than to a stall.
