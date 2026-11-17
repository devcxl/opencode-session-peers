# Watchdog #64: Responsibility Recovery TUI Lane

## 1. Context and Objective

Issue #64 introduces controlled responsibility transfer across watcher instances for watched tasks.
Following the integration of #59–#63, this UI lane implements the terminal user interface (TUI) for recovery.
The backend authority and service contract are stabilized in `src/watch/recovery-contract.ts` (@5e03f1a) as the single source of truth.

The UI lane implements:
1. An explicit recovery entry point within the `/peers-watch` panel and slash command.
2. A read-only inspection view displaying actual status, owner identity, capabilities, controls, and `missingEvidence`.
3. An explicit configuration stage for branch (`ordinary`, `child-rebind`, `parent-cascade`), mode (`alert`, `limited-correction`), and intent (`transfer-only`, `resume-monitoring`).
4. An explicit review stage displaying canonical terms (`WATCH_RECOVERY_TERMS`, `WATCH_DELEGATED_RECOVERY_TERMS`, `WATCH_PARENT_CASCADE_TERMS`), collection counts, and full cascade children tables.
5. A two-step challenge-response flow (`prepare` -> `confirm`) where the challenge nonce is held strictly within controller closure and never leaked to UI signals, props, rendered frames, logs, or public diagnostics.

---

## 2. Architecture and Component Design

The implementation adheres to the existing OpenTUI modular patterns (`src/tui/`):

### 2.1 Pure View Formatting: `src/tui/watch-recovery.ts`
- Translates `RecoveryPaneState` (`loading`, `failed`, `payload`) into structured `WatchRecoveryContent`.
- **Goal Redaction Invariant**: For cascade children where `goal === null` (unauthorized or not provided), the UI renders `(unauthorized / hidden)`, never guessing empty strings or retrieving transcripts.
- **Copy Distinction**: Explicitly differentiates between:
  - `transfer-only`: "移交监护责任但保持暂停 (transfer-only: keeps watch paused, preserves attempt quota and episode window)".
  - `resume-monitoring`: "恢复监护（当前缺基线不支持） (resume-monitoring: unsupported in this build due to missing observation baseline)".
- **Collection Display**: Formats cascade children and source grants with complete counts (bounded at 64 per contract).

### 2.2 Feed and Snapshot Polling: `src/tui/watch-recovery-feed.ts`
- Manages snapshot polling via `watchRecovery` RPC with `operation: "view"`.
- Uses epoch stamping to discard out-of-order responses from earlier sessions or tasks.
- Implements in-flight coalescing to prevent overlapping requests.
- Read-only: opening or refreshing never mutates state, prompts, wakes, generates, or interrupts any session.
- Automatically pauses timer on dialog close and cleans up on disposal.

### 2.3 Controlled Flow Controller: `src/tui/watch-recovery-flow.ts`
- Holds the raw `RecoveryChallengeView` strictly within the controller closure.
- Exposes only sanitized summary `PreparedRecoveryChallengeSafeView` without the raw `challenge` secret string.
- Validates branch parameters before RPC:
  - `ordinary`: requires `taskID`; rejects `parentTaskID`, `childTaskID`.
  - `child-rebind`: requires `parentTaskID`, `childTaskID`, `expectedParentVersion`; rejects `taskID`.
  - `parent-cascade`: requires `parentTaskID`; rejects `childTaskID`, `taskID`.
- Enforces canonical terms verification on `prepare` response.
- On `confirm`, echoes only:
  - `challenge`, `termsDigest`, task/parent IDs, `expectedVersion`, `expectedParentVersion`, `mode`, `intent`, `deployment`.
  - Strictly omits children lists, source grant lists, new owner activation, location, directory, peer scope, generation, host fence, or synthetic consent booleans.
- Fail-closed: invalidates challenge immediately on panel close, version drift, epoch advance, or parameter change.
- Never automatically retries a failed confirmation.

### 2.4 Interactive Dialog Component: `src/tui/watch-recovery-dialog.tsx`
- Solid/OpenTUI component rendered with `<box>`, `<text>`, and `<text_table>`.
- Multi-stage navigation:
  - `inspect`: Read-only overview of current status, owner, missing facts, and children.
  - `configure`: Interactive parameter selection (`b` for branch, `tab`/`m` for mode, `i`/`space` for intent). Disables or flags unsupported combinations (e.g. `resume-monitoring` or `limited-correction` without runtime verification).
  - `review`: Full canonical terms review, quiescence reminders, 3 cumulative attempts budget warning.
  - `confirm`: Final challenge review showing terms digest, target, and expiration before consumption.
- Reactive cancellation: task version advancement automatically resets active stages to `inspect` and clears pending challenges.

### 2.5 Wiring and Lifecycle: `src/tui/watch-command.tsx` & `src/tui/watch-dialog.tsx`
- Integrates `r: responsibility recovery` shortcut within the main watch dialog's task pane.
- Adds `/peers-watch recovery [branch] [taskID]` and connects `/peers-watch transfer`.
- Coordinates lifecycle epochs so closing or switching panels invalidates in-flight actions.
- Disposes recovery feed and clears pending flow state on plugin unload.

---

## 3. Security and Safety Invariants

| Invariant | Implementation Mechanism |
|---|---|
| **Closure-Only Nonce** | Stored in `let pending: RecoveryChallengeView` in `watch-recovery-flow.ts`. Never returned in `PreparedRecoveryChallengeSafeView`, never passed as Solid props or signals. |
| **No Screen Leakage** | `WatchRecoveryDialog` displays only `termsDigest` and formatted expiration time. Test `watch-recovery-dialog-tui.test.tsx` explicitly asserts frame does not contain the nonce. |
| **Narrow Confirmation Wire Payload** | `confirm` sends only `challenge`, `termsDigest`, target IDs, version, mode, intent, deployment. Never sends collection arrays, locations, generation, or fake consent flags. |
| **Stale Invalidation** | Version drift or epoch change clears `pending` challenge immediately; late responses are dropped. |
| **No Auto-Retry on Confirm** | A failed confirmation consumes/clears `pending` and toasts the error; no automatic write retry is ever performed. |
| **Goal Redaction** | `child.goal === null` renders as `(unauthorized / hidden)`. No guessing empty string `""` and no transcript fetching. |
| **Pause Preservation** | `transfer-only` preserves paused watch state; does not resume or reset the 3 cumulative attempts budget. |

---

## 4. Verification Suite

All tests pass under Bun test runtime:
- `test/watch-recovery-view-tui.test.ts`: View formatting, missing evidence, intent copy, goal redaction.
- `test/watch-recovery-feed.test.ts`: Read-only feed lifecycle, out-of-order response rejection, in-flight debounce, clean close.
- `test/watch-recovery-flow.test.ts`: Two-step RPC boundary, exact wire payloads, terms digest validation, fail-closed drift invalidation, zero auto-retry.
- `test/watch-recovery-dialog-tui.test.tsx`: Component testRender, keyboard navigation, stage progression, nonce screen redaction, version drift reset.
- `test/watch-recovery-command-tui.test.ts`: CLI slash command, dialog switching, 'r' shortcut, clean plugin disposer.
- `test/boundaries.test.ts`: Verifies strict isolation of `domain/` and `host/` layers without context leakage.
- `tsc --noEmit`: Full TypeScript project compilation passes with 0 errors.
