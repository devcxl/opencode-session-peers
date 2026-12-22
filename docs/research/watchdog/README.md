# Watchdog research notes

Research, implementation evidence and host-capability notes for the watched-task
watchdog (issues #49–#58). These notes are pinned to the host builds and local
artifacts they were written against; a note is history, not a production claim.
The production gates live in `src/watch/` and default to alert-only.

The companion probes and harnesses live in `scripts/research/watchdog/`.

## Foundations (closed research tickets)

| Note | Covers |
| --- | --- |
| `signals.md` | Which signals a task-stall watchdog can observe (issue #50): plugin liveness, host turn activity and task progress are distinct |
| `observation-validation.md` | Isolated measurement of idle, wait and observation recovery on a conservative watchdog (issue #56) |
| `ledger-validation.md` | Atomic quota and manual handover of the plugin-owned SQLite watchdog ledger (issue #57) |

## Implementation slices

| Note | Covers |
| --- | --- |
| `61-protocol-plan.md` | #61 positive protocol on the repaired host candidate; exact runtime tuple and artifact evidence |
| `61-runtime-smoke-plan.md` | #61 isolated runtime smoke probe; assets and what it does not verify |
| `62-policy.md` | #62 bounded automatic correction policy: three-attempt cap, cooldown and window |
| `63-delegation.md` | #63 direct-child delegation: grant, revocation, child enrollment and view |
| `63-realhost-plan.md` | #63 real-host positive, revoke and scope runs without extra wakeups |
| `63-ui.md` | #63 controlled delegation UI seam and dialog |

## #64 responsibility recovery and host capability

| Note | Covers |
| --- | --- |
| `64-lifecycle.md` | Stop/quiescence and one-task pause/drain seam |
| `64-recovery.md` | Ordinary, child-rebind and parent-cascade recovery policy, ledger and service slices |
| `64-recovery-ui.md` | Recovery TUI lane and service contract |
| `64-host-capability.md` | Host observation journal candidate and W1–W10 opt-in probes; not a production tuple |
| `64-peer-ask-gap.md` | Offline peer-ask / runner-window gap probe |
| `64-peer-ask-port-slice.md` | Test-only plugin-side private peer-ask waiter port |
| `64-peer-ask-host-bridge.md` | Host-side peer-ask binding and joint slice index |
| `64-peer-wait-journal.md` | Unwired host-internal peer ask waiter journal |
| `64-runner-gap.md` | Runner gap after guarded delivery commit |
| `64-start-claim.md` | Test-only delivered→claimed start claim |
| `64-v3-peer-guard.md` | Test-only v3 peer guard admission/promotion research |

Some #64 notes cite host documents under `docs/research/watchdog-64-*.md` that
belong to the separate local host-source worktree, not to this repository; those
paths are not runnable from here. Production `VERIFIED_OBSERVATION_TUPLES` remains
empty and #64 is not complete.
