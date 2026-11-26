# Peer ask / runner-window research gap

Status: offline deterministic research only. The test uses the real
`waitForReply` and the real `collectRecoveryEvidence`, but a shared in-memory
reply store and a **synthetic** stable/idle `SessionObservationAvailable`. No
host, server, model, credential, production tuple or host report is involved.
This is not evidence of a real idle host or of production exploitability, and
the production observation whitelist (`VERIFIED_OBSERVATION_TUPLES`) remains
empty.

## Observation

`waitForReply` polls `replies.read`. The test holds the waiter's own first reply
read with a Deferred, then writes one identity-valid reply into the shared
store. The collector's two later reply reads see that record, classify the ask
as replied, and return `stable` when all other evidence is a deliberately
injected idle snapshot. The waiter promise is still unresolved at that point.
Releasing the gate then lets the waiter return the same reply.

The seam is therefore: **a reply record is not proof that the waiter has
terminated**. The collector currently shows a potential trust gap when a reply
record exists but the waiting tool call has not returned. It says nothing about
whether `askAction` exited its wait, whether the tool result was persisted, or
whether the runner became idle. Those are different boundaries; this test does
not merge them into one "runner window" observation.

An existing ask record or its TTL is not a peer waiter journal. In particular,
an expired ask with no reply still reads as `ask-pending`; expiry alone is not a
reply, and the collector must not treat it as waiter completion. A reply with
the wrong identity remains `ask-unknown`.

## Evidence

- `test/watchdog-64-peer-ask-gap.test.ts` — deterministic Deferred gates, no
  sleeps; the gate is released in `finally` and the test has a bounded timeout.
  It covers the held wait plus legal reply, an expired no-reply ask, and a
  wrong-identity reply.
- Existing `test/watch-recovery-evidence.test.ts` independently covers the
  expired no-reply (`ask-pending`) and invalid reply (`ask-unknown`) cases. The
  local test keeps those assertions next to the shared harness; neither is
  presented as waiter-termination evidence.

Context: the [W10 participating permission+form probe](watchdog-64-host-capability.md#w10-private-participating-permissionform-guard-probe-5-candidate)
does not cover peer ask cessation, and the [recovery boundary](watchdog-64-recovery.md#5--w10-research-boundary-cross-reference)
still has no production verified observation adapter. This note does not widen
either result.
