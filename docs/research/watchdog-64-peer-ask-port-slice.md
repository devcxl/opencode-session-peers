# Private peer-ask waiter port (local plugin research)

Status: **test-only plugin-side wiring**. No host/server, real model or credential
was used. No production tuple, watch API, script/source outside this slice,
plugin input schema or public model force was changed.

This is local research history, not a claim that these files or commits exist
upstream. The host lane is recorded separately in
`docs/research/watchdog-64-start-claim.md` at local host commit `857891d`; this
plugin-side port is not a real host handoff and is not a production fence or a
`.6` candidate.

## Interface and boundary

The host may attach an optional private property to a real Promise tool `call`:

```ts
experimentalPeerAskWait?: {
  open(): Promise<{ close(): Promise<void> }>
}
```

`src/host/tools.ts` reads this through one narrow structural shape and passes it
only as the internal `ToolCall.peerAskWait`. It is not added to
`PEERS_TOOL_INPUT`, `ActionResult` text/details, tool metadata, logs or watch
view. The installed `@opencode/plugin` type does not need to change.

A plain JavaScript object can supply this property. It is not authentication,
identity or proof that a journal/runner exists. Truly absent or explicitly
`undefined` leaves the ordinary ask path exactly as before. An explicit but
malformed capability (`null`, non-object, a non-function `open`, or a throwing
getter) becomes an internal invalid sentinel: the ask path returns a static
unavailable result with no ask write or prompt, while non-ask actions ignore it.
No error text is exposed. Non-participating writers are not covered.

## Ask action ordering

In `src/actions/ask.ts`, after the existing `canStartAsk` check and before
`storage.asks.write` / `deliverTo`:

- If the private port exists and the call is already aborted, the action returns
  `E_ASK_ABORTED_BEFORE_DELIVERY` without calling `open()`: the question was not
  sent, and the local waiter/journal state may be unknown.
- If the port exists, `open()` is awaited while no ask record and no prompt
  exists.
- `open()` rejection returns `E_ASK_WAIT_UNAVAILABLE`; the question was not sent,
  and the journal state may be unknown. No error, session, key, owner or ask
  content is exposed. The plugin does not infer that the host database is
  un-written; a conservative open may remain.
- A returned value without a safe `close` (null, non-object, throwing getter) is
  also `E_ASK_WAIT_UNAVAILABLE` with zero business writes; no close is called
  because no valid handle exists.
- If the call signal aborts while `open()` is pending, after `open()` resolves
  the action rechecks the signal, skips record/delivery, attempts close once, and
  returns `E_ASK_ABORTED_BEFORE_DELIVERY` (question not sent; journal state
  unknown). It is not `E_ASK_INTERRUPTED`, which remains the post-admission wait
  interruption code.
- In port mode only, the ask record's `createdAt`/`expiresAt` are taken after
  `open()` returns, so a held open does not consume the ask timeout. Without a
  port, the original pre-open timestamp path is unchanged.
- After the first ask write in port mode, the action rechecks the signal before
  `deliverTo`. If aborted, it runs `clearRecords` and returns the static
  `E_ASK_ABORTED_BEFORE_DELIVERY`; cleanup failure is only a static warning, and
  any leftover ask record is conservative garbage, not a cleanup claim.
- After a successful open, all write/deliver/`waitForReply`/waits cleanup/
  `clearRecords`/`endWait` paths run inside an outer `finally`; close happens only
  after the local wait and cleanup exit, not earlier.
- Close failure produces the static warning `Peer ask waiter close failed.` only.
  It never includes the exception, SQL, key, owner, session or ask id, and it
  never replaces the business result. A throwing `warn` is swallowed too.
- Close only releases this local waiter. It says nothing about tool record
  persistence, runner idle, host journal status or a real external dispatch.

The actual peer ask's existing `deliverTo` call is still the ordinary peer
message delivery. This port is not the watch action's open/read/enroll/pause/end
path.

## Focused evidence (local, fake adapters)

`test/peer-ask-waiter-port.test.ts`: **17 pass / 0 fail / 97 expects**.

- pre-aborted port: `openCalls=0`, zero ask writes/prompts/close,
  `E_ASK_ABORTED_BEFORE_DELIVERY`.
- held `open`: zero ask writes, zero prompts and zero close until release; then
  the ordinary ask writes/delivers and timeout closes once; creation time is
  reset after open (port-only fake-clock regression).
- `open` rejection: `E_ASK_WAIT_UNAVAILABLE`, zero writes/prompts/close, no
  secret.
- invalid open result (null, throwing close getter): `E_ASK_WAIT_UNAVAILABLE`,
  zero business writes/prompts, no secret.
- abort during held open: zero writes/prompts, one close attempt.
- first `asks.write` held, then abort: no prompt; cleanup gate held keeps close
  at 0; after cleanup release, `E_ASK_ABORTED_BEFORE_DELIVERY` and close once.
- explicit malformed capabilities through the real peers tool (`null`,
  non-function `open`, throwing getter): `E_ASK_WAIT_UNAVAILABLE`, zero
  writes/prompts, no secret; absent/undefined capability still follows ordinary
  ask, and a non-ask status action is unaffected.
- reply-slot read held open: close not called while the waiter read is pending;
  a reply plus read release lets the reply path finish and close once.
- reply cleanup (`asks.remove`) held: close not called before cleanup exits.
- cancel and turn abort with `endWait` held: close not called before `endWait`
  exits.
- zero-timeout ask: port closes after the timeout result.
- close rejection with a throwing `warn`: static warning only, business result
  unchanged, no secret text.
- no port: ordinary ask timeout behavior is unchanged.
- `peers` tool path: the private port is passed through `tools.ts` to the real
  ask action; neither tool input nor result/content contains the port sentinel.

Related ask/evidence/tool focused tests:

`test/skills.test.ts`, `test/ask.test.ts`, `test/ask-wait.test.ts`,
`test/ask-concurrency.test.ts`, `test/entry.test.ts`,
`test/delivery-outcome.test.ts` plus the new file:
**59 pass / 0 fail / 263 expects** across 7 files.

All ordering is via Deferred-style gates and held promises; no sleep is used to
prove an order. The timeout test uses `askTimeoutMs: 0`, so the wait returns from
its existing deadline without a sleep. An `afterEach` releases every harness
gate and aborts every local wait, so a failed assertion cannot leave a gate or
port fiber stranded.

## Non-claims / unverified

- Not a real host, not a real host port, not a real SQLite journal; fake port and
  fake storage/session adapters only. The port is not authenticated and can be
  forged by an ordinary object.
- No guard, runner, model, external network or credential behavior is proven.
  No actual `InboxDelivered` handoff, watch open/read/enroll/pause/end or host
  session auth is exercised.
- No proof that close failure leaves a host journal in any particular state; the
  plugin only reports a static warning and preserves its business result.
  `E_ASK_INTERRUPTED` still means the host accepted the question and the later
  wait was interrupted. The new `E_ASK_ABORTED_BEFORE_DELIVERY` and
  `E_ASK_WAIT_UNAVAILABLE` are pre-delivery failures with `delivered:false` and
  `retryable:false`; they do not imply journal rollback.
- No end-to-end cancellation atomicity is provided: the port is checked before
  open, after open, and after the first ask write; a later abort during delivery
  or another internal operation follows existing behavior, not a new guarantee.
- No cross-role reply/cancel journal closing was added; those paths are untouched.
- Non-participating/old writers remain uncovered. No production whitelist or
  capability is added and #64 is not complete.
