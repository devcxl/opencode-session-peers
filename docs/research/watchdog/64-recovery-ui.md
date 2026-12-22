# Watchdog #64: Responsibility Recovery TUI Lane

## 1. Context and Objective

Issue #64 introduces controlled responsibility transfer across watcher instances for watched tasks.
Following the integration of #59–#63, this UI lane implements the terminal user interface (TUI) for recovery.
The backend authority and service contract are stabilized in `src/watch/recovery-contract.ts` (@5e03f1a and da6772e sync) as the single source of truth.

The UI lane implements:
1. Real host RPC connection: `TuiPort.watchRecovery` typed source in `src/host/tui.ts` wired through `createTuiPort` with location-bound RPC parameters, backed by real SQLite bridge test (`test/tui-host-recovery.test.ts`).
2. An explicit recovery entry point within the `/peers-watch` panel (`r` shortcut in task pane) and slash command (`/peers-watch recovery <ordinary [taskID] | cascade <parentTaskID> | child-rebind <parentTaskID> <childTaskID>>`).
3. Strict branch routing: validates branch parameters per branch (`ordinary`, `child-rebind`, `parent-cascade`), derives expected versions directly from fresh review, and strictly rejects unknown branches.
4. Robust challenge nonce security: flow run-tokens (`flowToken`), complete canonical review-to-challenge binding verification (`matchCascadeChildren`, `matchSourceGrants` with JSON-serialized tuples), real-clock expiry checks before confirm (`now() >= challenge.expiresAt`), pre-consumption of local nonce before confirm RPC, and feed close epoch invalidation.
5. Feed change invalidation closed loop: `watchChanged` synchronously invalidates pending flow tokens and sets loading before read completes; feed revision increments on changes causing dialog to reset to inspect.
6. Complete collection review and small terminal visibility: paginated review for cascade children (<=64) and source grants (<=64), verified with tabbed switching at 140 columns × 35 rows; non-secret review metadata preserved in the confirmation safe view. Smaller dimensions and arbitrarily long content are not covered by that result.
7. Accurate user copy and eligibility: true `resultingWatchState` reflection (active vs paused), `(not available / hidden)` for `goal === null`, `stopClosedAt === null` rendered as `no closure proof`, `stopClosedAt >= 0` valid timestamp formatting, and disabled prepare actions when missing quiescence facts or authority gates.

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
- **Goal Redaction Invariant**: For cascade children or reviews where `goal === null` (unauthorized or not provided), the UI renders `(not available / hidden)`, never guessing empty strings or retrieving transcripts.
- **Copy Distinction**: Explicitly differentiates between:
  - `transfer-only` with `mode=alert`: "transfer-only (blocked: no trusted wait-ownership proof; watch state unchanged)".
  - `transfer-only` with `mode=limited-correction`: "transfer-only (watch remains paused/active; 3 cumulative attempts preserved)".
  - `resume-monitoring`: "resume-monitoring (unsupported in this build: missing observation baseline)".
- **Collection Display**: Formats cascade children and source grants with complete counts and table rows (bounded at 64 per contract).
- **Quiescence**: Correctly distinguishes `stopClosedAt === null` ("no closure proof") from `stopClosedAt >= 0` (real epoch timestamp formatted via `formatWatchTime`).

### 2.3 Feed and Snapshot Polling: `src/tui/watch-recovery-feed.ts`
- Manages snapshot polling via `watchRecovery` RPC with `operation: "view"`.
- Subscribes to `options.onChange` (wiring to `port.watch.onChange`) to immediately refresh when `watchChanged` fires on the server.
- `refresh()` synchronously sets state to `loading`, increments `revision`, and calls `options.onInvalidate()` before the network read initiates.
- Uses epoch stamping to discard out-of-order responses from earlier sessions or tasks.
- `close()` immediately increments `epoch += 1` and unsubscribes change listeners to invalidate delayed in-flight responses.
- `onInvalidate()` callback clears any prepared challenge in the flow when feed reads fail, load, or receive missing evidence.
- Read-only: opening or refreshing never mutates state, prompts, wakes, generates, or interrupts any session.

### 2.4 Controlled Flow Controller: `src/tui/watch-recovery-flow.ts`
- Holds the raw `RecoveryChallengeView` strictly within the controller closure.
- Exposes sanitized summary `PreparedRecoveryChallengeSafeView` without the raw `challenge` secret string, while retaining complete non-secret review metadata (children list, source grants list, resulting watch state).
- **Flow Token (`flowToken`)**: Incremented on `cancel()`, `clear()`, or parameter changes; delayed responses returning after a change are dropped without arming challenges.
- **Canonical Binding Verification**: `matchCascadeChildren` and `matchSourceGrants` serialize fixed JSON tuples (preserving `null` vs `""` and numbers) and sort order-independently to compare every single attribute of all items. Any mismatch in items, versions, IDs, old owner, new owner, or target session fails closed and drops the challenge.
- **Single-Source Child Grant Match**: In `child-rebind`, verifies `challenge.sourceGrantID` and `challenge.sourceGrantVersion` against reviewed source grants.
- **Clock Expiry Check**: Validates `now >= challenge.expiresAt` before confirmation.
- **Pre-Consumption of Nonce**: Consumes local challenge nonce **before** awaiting `source.call("confirm")` to prevent auto-retry under network errors.
- On `confirm`, echoes only:
  - `challenge`, `termsDigest`, task/parent IDs, `expectedVersion`, `expectedParentVersion`, `mode`, `intent`, `deployment`.
  - Strictly omits children lists, source grant lists, new owner activation, location, directory, peer scope, generation, host fence, or synthetic consent booleans.
- Re-verifies active review binding and feed state availability before confirmation.

### 2.5 Interactive Dialog Component: `src/tui/watch-recovery-dialog.tsx`
- Solid/OpenTUI component rendered with `<box>`, `<text>`, and `<text_table>`.
- Multi-stage navigation:
  - `inspect`: Read-only overview of current status, owner, missing facts, paginated cascade children and source grants.
  - `configure`: Interactive parameter selection. Branch is locked to the targets opened with, preventing invalid branch switching without targets; displays slash command guidance. If `mode=alert` and `intent=transfer-only`, it shows the wait-ownership block notice.
  - `review`: Full canonical terms review, quiescence reminders, 3 cumulative attempts budget warning, paginated collection tables. Includes `tab` key handler to toggle between Children and Source Grants tables. Alert transfer-only shows the blocked notice. If `missingEvidence !== null` or gates closed, prepare action is disabled and view remains read-only.
  - `confirm`: Final challenge review showing terms digest, target, resulting watch state, expiration, and frozen prepared collection tables (`prep.children` and `prep.sourceGrants`) before consumption. A prepared alert transfer-only challenge shows that confirm will be refused without consuming it and that state is unchanged.
- Reactive cancellation: feed revision change, task version advancement, or parent version change automatically resets active stages to `inspect` and clears pending challenges.
- Small terminal layout: compact confirm metadata, table tabs and arrow pagination keep the prepare/confirm hints visible in the tested 140 × 35 fixture. The parent additionally checked the full canonical cascade terms and child/source item 64 **before prepare**, then the frozen source item and confirmation hint. Whitespace-only normalization accounts for terminal line wrapping; missing terms or clipped entries still fail the assertions. This does not establish visibility at every smaller terminal size.

### 2.6 Wiring and Lifecycle: `src/tui/watch-command.tsx` & `src/tui/watch-dialog.tsx`
- Integrates `r: responsibility recovery` shortcut within the main watch dialog's task pane.
- Adds `/peers-watch recovery <ordinary [taskID] | cascade <parentTaskID> | child-rebind <parentTaskID> <childTaskID>>` with strict argument validation.
- Connects `/peers-watch transfer` to ordinary recovery.
- Derives expected versions from fresh review in `panel()` (expectedVersion for main task, expectedParentVersion for child-rebind, never sending expectedParentVersion for cascade).
- Caller session is parent initiator; child target session difference in `child-rebind` does not trigger accidental state clearing.
- Coordinates lifecycle epochs so closing or switching panels invalidates in-flight actions.
- Disposes recovery feed, unhooks listeners, and clears pending flow state on plugin unload.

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
| **Canonical Tuple Binding Verification** | `matchCascadeChildren` and `matchSourceGrants` check every attribute via JSON-serialized tuples; mismatch aborts and refreshes. |
| **Synchronous Invalidation on watchChanged** | `refresh()` triggers `onInvalidate()` and sets `loading` before read completes; confirm attempts while read is in flight result in 0 confirm calls. |
| **Goal Redaction** | `goal === null` renders as `(not available / hidden)`. No guessing empty string `""` and no transcript fetching. |
| **State Reflection** | Correctly distinguishes `resultingWatchState === "paused"` from `resultingWatchState === "active"`; never claims business resume. |

---

## 4. Verification Suite

All tests executed with Bun 1.4.4 (`/tmp/opencode/bun-1.4.4/bun-linux-x64/bun`):
- `test/tui-host-recovery.test.ts`: Real `createTuiPort` mapping to `client.watchRecovery` with location-bound RPC options, and end-to-end bridge test with real SQLite ledger for view, prepare, and confirm (1 pass).
- `test/watch-recovery-view-tui.test.ts`: View formatting, missing evidence, intent copy, goal redaction, resulting watch state reflection, quiescence null vs 0 distinction, review goal null (10 pass).
- `test/watch-recovery-feed.test.ts`: Read-only feed lifecycle, out-of-order response rejection, in-flight debounce, close epoch invalidation, watchChanged refresh, synchronous onInvalidate on refresh (7 pass).
- `test/watch-recovery-flow.test.ts`: Two-step RPC boundary, exact wire payloads, canonical terms digest validation, flowToken delayed response drop, real-clock expiry, full collection element replacement rejection, source grant version change rejection, reordered collection sort match, pre-consumption before network call (17 pass).
- `test/watch-recovery-dialog-tui.test.tsx`: Component testRender, keyboard navigation, stage progression, nonce screen redaction, version drift reset, small terminal height 35 with 64-item pagination to last page, disabled prepare on missing evidence/loading, frozen prepared collection review, feedRevision reactive stage reset (10 pass).
- `test/watch-recovery-command-tui.test.ts`: CLI slash command, dialog switching, 'r' shortcut, delegated branch parameter routing, unknown branch rejection, clean plugin disposer, real render child-rebind view->review->prepare->confirm flow, watchChanged listener clearing challenge before read resolves, source-only change clearing confirm stage (10 pass).
- `test/boundaries.test.ts`: Strict isolation of `domain/` and `host/` layers without context leakage (7 pass).
- Aggregate recovery test suite: 106 pass, 0 fail, 0 skip across 13 test files.
- `tsc --noEmit`: Full TypeScript project compilation passes with 0 errors.

Later parent integration verification: post-await review changes and strict
child-source fixtures were integrated in `be67f65`; 115 targeted tests across
12 UI/backend/probe files passed, with typecheck clean. The additional small
terminal pre-prepare assertions in `e98ffae` passed the focused 64-item dialog
case (18 expectations). These are targeted checks, not full-suite or real-host
UI acceptance.

---

## 5. Non-Verified Items & Handover

- **Backend Service Wire Integration**:
  The backend service implementation in the parallel session is refining service wiring (including `parentSession(null, null)` contract null checks). The TUI lane's end-to-end flows are fully verified through typed contract fixtures and real SQLite ledger ordinary recovery bridges.
- **Live Real-Host Dual-Axis Acceptance**:
  Live OpenCode daemon socket verification with real sessions is held for the parent session during final full integration.
