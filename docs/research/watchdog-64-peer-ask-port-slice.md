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
identity or proof that a journal/runner existing; a missing property leaves the
ordinary ask path exactly as before. Non-participating writers are not covered.

## Ask action ordering

In `src/actions/ask.ts`, after the existing `canStartAsk` check and before
`storage.asks.write` / `deliverTo`:

- If the private port exists, `open()` is awaited while no ask record and no
  prompt exists.
- `open()` rejection returns a static, opaque `E_NOT_CONNECTED` refusal; no
  error, session, key, owner or ask content is exposed. The plugin does not infer
  that the host database is un-written; a conservative open may remain.
- If the call signal aborts while `open()` is pending, after `open()` resolves
  the action rechecks the signal, skips record/delivery, attempts close once, and
  returns the same static refusal.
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

`test/peer-ask-waiter-port.test.ts`: **11 pass / 0 fail / 49 expects**.

- held `open`: zero ask writes, zero prompts and zero close until release; then
  the ordinary ask writes/delivers and timeout closes once.
- `open` rejection: static `E_NOT_CONNECTED`, zero writes/prompts/close, no
  secret error text.
- abort during held open: zero writes/prompts, one close attempt.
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

`test/ask.test.ts`, `test/ask-wait.test.ts`, `test/ask-concurrency.test.ts`,
`test/entry.test.ts`, `test/delivery-outcome.test.ts` plus the new file:
**45 pass / 0 fail / 159 expects** across 6 files.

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
- No cross-role reply/cancel journal closing was added; those paths are untouched.
- Non-participating/old writers remain uncovered. No production whitelist or
  capability is added and #64 is not complete.
