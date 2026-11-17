# Watchdog #64: Responsibility Recovery TUI Lane

## 1. Context and Objective

Issue #64 introduces controlled responsibility transfer across watcher instances for watched tasks.
Following the integration of #59–#63, this UI lane implements the terminal user interface (TUI) for recovery.
The backend authority and service contract are stabilized in `src/watch/recovery-contract.ts` (@5e03f1a) as the single source of truth.

The UI lane implements:
1. Real host RPC connection: `TuiPort.watchRecovery` typed source in `src/host/tui.ts` wired through `createTuiPort` with location-bound RPC parameters, backed by real SQLite bridge test (`test/tui-host-recovery.test.ts`).
2. An explicit recovery entry point within the `/peers-watch` panel (`r` shortcut in task pane) and slash command (`/peers-watch recovery <ordinary [taskID] | cascade <parentTaskID> | child-rebind <parentTaskID> <childTaskID>>`).
3. Strict branch routing: validates branch parameters per branch (`ordinary`, `child-rebind`, `parent-cascade`), queries versions from fresh review rather than dummy fallbacks, and strictly rejects unknown branches.
4. Robust challenge nonce security: flow run-tokens (`flowToken`), complete review-to-challenge binding verification, real-clock expiry checks before confirm (`now() >= challenge.expiresAt`), pre-consumption of local nonce before confirm RPC, and feed close epoch invalidation.
5. Complete collection review and terminal-dimension-aware pagination: paginated review for cascade children (<=64) and source grants (<=64), with non-secret review metadata preserved in the confirmation safe view.
6. Accurate user copy and eligibility: true `resultingWatchState` reflection (active vs paused), `(not available / hidden)` for `goal === null`, `stopClosedAt >= 0` valid timestamp formatting, and disabled prepare actions when missing quiescence facts or authority gates.

---

## 2. Architecture and Component Design

The implementation adheres to the existing OpenTUI modular patterns (`src/tui/`):

### 2.1 Host RPC Port: `src/host/tui.ts`
- Defines `WatchRecoveryCallRequest` and `WatchRecoverySource` as first-class exports in `src/host/tui.ts`.
- `TuiPort` includes `readonly watchRecovery?: WatchRecoverySource`.
- `createTuiPort` maps `watchRecovery` directly to `client.watchRecovery(request, call())` with timeout and location binding.
- Zero duck-typing or `as unknown as Record<...>` casts.

### 2.2 Pure View Formatting: `src/tui/watch-recovery.ts`
- Translates `RecoveryPaneState` (`loading`, `failed`, `payload`) into structured `WatchRecoveryContent`.
- **Goal Redaction Invariant**: For cascade children where `goal === null` (unauthorized or not provided), the UI renders `(not available / hidden)`, never guessing empty strings or retrieving transcripts.
- **Copy Distinction**: Explicitly differentiates between:
  - `transfer-only`: "transfer-only (watch remains paused/active; 3 cumulative attempts preserved)".
  - `resume-monitoring`: "resume-monitoring (unsupported in this build: missing observation baseline)".
- **Collection Display**: Formats cascade children and source grants with complete counts and table rows (bounded at 64 per contract).
- **Quiescence**: Correctly treats timestamp `0` as a valid epoch timestamp (`stopClosedAt >= 0`), formatting via `formatWatchTime`.

### 2.3 Feed and Snapshot Polling: `src/tui/watch-recovery-feed.ts`
- Manages snapshot polling via `watchRecovery` RPC with `operation: "view"`.
- Uses epoch stamping to discard out-of-order responses from earlier sessions or tasks.
- `close()` immediately increments `epoch += 1` to invalidate delayed in-flight responses.
- Implements in-flight coalescing to prevent overlapping requests.
- Read-only: opening or refreshing never mutates state, prompts, wakes, generates, or interrupts any session.
- Automatically pauses timer on dialog close and cleans up on disposal.

### 2.4 Controlled Flow Controller: `src/tui/watch-recovery-flow.ts`
- Holds the raw `RecoveryChallengeView` strictly within the controller closure.
- Exposes sanitized summary `PreparedRecoveryChallengeSafeView` without the raw `challenge` secret string, while retaining complete non-secret review metadata (children list, source grants list, resulting watch state).
- **Flow Token (`flowToken`)**: Incremented on `cancel()`, `clear()`, or parameter changes; delayed responses returning after a change are dropped without arming challenges.
- **Full Binding Verification**: Compares returned prepare challenge against reviewed facts (branch, mode, intent, deployment, expected versions, old owner activation/generation, new owner, target session, parent/child IDs, and collection lengths).
- **Clock Expiry Check**: Validates `now >= challenge.expiresAt` before confirmation.
- **Pre-Consumption of Nonce**: Consumes local challenge nonce **before** awaiting `source.call("confirm")` to prevent auto-retry under network errors.
- On `confirm`, echoes only:
  - `challenge`, `termsDigest`, task/parent IDs, `expectedVersion`, `expectedParentVersion`, `mode`, `intent`, `deployment`.
  - Strictly omits children lists, source grant lists, new owner activation, location, directory, peer scope, generation, host fence, or synthetic consent booleans.
- Never automatically retries a failed confirmation.

### 2.5 Interactive Dialog Component: `src/tui/watch-recovery-dialog.tsx`
- Solid/OpenTUI component rendered with `<box>`, `<text>`, and `<text_table>`.
- Multi-stage navigation:
  - `inspect`: Read-only overview of current status, owner, missing facts, paginated cascade children and source grants.
  - `configure`: Interactive parameter selection (`b` for branch, `tab`/`m` for mode, `i`/`space` for intent). Shows target IDs per branch.
  - `review`: Full canonical terms review, quiescence reminders, 3 cumulative attempts budget warning, paginated collection tables. If `missingEvidence !== null` or gates closed, prepare action is disabled and view remains read-only.
  - `confirm`: Final challenge review showing terms digest, target, resulting watch state, expiration, and collection totals before consumption.
- Reactive cancellation: task version advancement automatically resets active stages to `inspect` and clears pending challenges.
- Terminal-dimension-aware pagination for children and source grants tables via `useTerminalDimensions()` and arrow navigation (`left`/`right`).

### 2.6 Wiring and Lifecycle: `src/tui/watch-command.tsx` & `src/tui/watch-dialog.tsx`
- Integrates `r: responsibility recovery` shortcut within the main watch dialog's task pane.
- Adds `/peers-watch recovery <ordinary [taskID] | cascade <parentTaskID> | child-rebind <parentTaskID> <childTaskID>>` with strict argument validation.
- Connects `/peers-watch transfer` to ordinary recovery.
- Caller session is parent initiator; child target session difference in `child-rebind` does not trigger accidental state clearing.
- Coordinates lifecycle epochs so closing or switching panels invalidates in-flight actions.
- Disposes recovery feed and clears pending flow state on plugin unload.

---

## 3. Security and Safety Invariants

| Invariant | Implementation Mechanism |
|---|---|
| **Closure-Only Nonce** | Stored in `let pending: RecoveryChallengeView` in `watch-recovery-flow.ts`. Never returned in `PreparedRecoveryChallengeSafeView`, never passed as Solid props or signals. |
| **No Screen Leakage** | `WatchRecoveryDialog` displays only `termsDigest` and formatted expiration time. Test `watch-recovery-dialog-tui.test.tsx` explicitly asserts frame does not contain the nonce. |
| **Pre-Consumed Local Nonce** | `pending = undefined` executed before calling `source.call("confirm")`; network failure cannot be retried with the old challenge. |
| **Flow Run Token** | `flowToken` prevents delayed `prepare` responses from storing challenges after user cancellation or parameter changes. |
| **Clock Expiration** | Explicit timestamp comparison `now() >= challenge.expiresAt` enforces expiration before network confirmation. |
| **Narrow Confirmation Wire Payload** | `confirm` sends only `challenge`, `termsDigest`, target IDs, version, mode, intent, deployment. Never sends collection arrays, locations, generation, or fake consent flags. |
| **Binding Verification** | Returned challenge checked against reviewed task facts, versions, and collection counts; mismatch aborts and refreshes. |
| **Goal Redaction** | `child.goal === null` renders as `(not available / hidden)`. No guessing empty string `""` and no transcript fetching. |
| **State Reflection** | Correctly distinguishes `resultingWatchState === "paused"` from `resultingWatchState === "active"`; never claims business resume. |

---

## 4. Verification Suite

All tests executed with Bun 1.4.4 (`/tmp/opencode/bun-1.4.4/bun-linux-x64/bun`):
- `test/tui-host-recovery.test.ts`: Real `createTuiPort` mapping to `client.watchRecovery` with location-bound RPC options, and end-to-end bridge test with real SQLite ledger for view, prepare, and confirm (1 pass).
- `test/watch-recovery-view-tui.test.ts`: View formatting, missing evidence, intent copy, goal redaction, resulting watch state reflection (8 pass).
- `test/watch-recovery-feed.test.ts`: Read-only feed lifecycle, out-of-order response rejection, in-flight debounce, close epoch invalidation (6 pass).
- `test/watch-recovery-flow.test.ts`: Two-step RPC boundary, exact wire payloads, terms digest validation, flowToken delayed response drop, real-clock expiry, binding mismatch rejection, pre-consumption before network call (11 pass).
- `test/watch-recovery-dialog-tui.test.tsx`: Component testRender, keyboard navigation, stage progression, nonce screen redaction, version drift reset, small terminal pagination, disabled prepare on missing evidence (6 pass).
- `test/watch-recovery-command-tui.test.ts`: CLI slash command, dialog switching, 'r' shortcut, delegated branch parameter routing, unknown branch rejection, clean plugin disposer (7 pass).
- `test/boundaries.test.ts`: Strict isolation of `domain/` and `host/` layers without context leakage (7 pass).
- `test/*recovery*.test.ts*`: All recovery contracts, policies, observers, and TUI tests (100 pass, 0 fail, 0 skip).
- `tsc --noEmit`: Full TypeScript project compilation passes with 0 errors.
