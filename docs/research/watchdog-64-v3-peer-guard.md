# V3 peer guard research index (local only)

Status: local research index. The worktree, commits and test pins below are local
only and make no upstream or production availability claim. All host document
and test paths are relative to the isolated host worktree
`/home/devcxl/Projects/OpenCodePlugins/opencode-session-peers/.worktrees/watchdog-64-host-verification/.host-source-permission-w5/.worktrees/watchdog-guard-v3`
at local commit `943e3fe8cc2aa20535b920f9263785f4cb3fc91b`; they are **not**
paths in this integration repository and are not runnable from here. The
fixed integration-plugin source used by the joint slice is pinned at
`367b85d0b0a1d0c61be865571a8cb459e959e3dd`.

## References

Host research documents:

- `docs/research/watchdog-64-guard-v3-seam.md`
- `docs/research/watchdog-64-wait-guard-v3-prototype.md`
- `docs/research/watchdog-64-peer-ask-v3-joint.md`
- `docs/research/watchdog-64-v3-peer-runner-gap.md`

Host test/fixture files named below are also relative to that host worktree.

## What is covered

- V3 is a test-only layer with an explicit `SessionWaitGuard.node` replacement.
  The default host v2 value/logic and `productionEligible: false` remain;
  permission/form/peer journals are judged only as participating writers in
  one database. Fresh creation is limited to the Created event plus its commit
  transaction; an existing Session, visible event sequence, or visible
  guard/marker leftovers block it. An ID whose history was completely erased,
  or a non-participating writer, cannot be distinguished.
- V3 three-journal admission/promotion evidence is
  `packages/core/test/session-wait-guard-v3.test.ts`: 17 pass / 289 expects;
  adjacent regression 88 pass / 514 expects. It covers bad guard values,
  disabled FormJournal, old marker/version and single-record loss, unknown
  priority, and projector failure rollback. Two-record loss is unresolved.
  Final tests assert `bus.persistent === false` and an empty `EventTable`; the
  flag proves the graph did not enable full event persistence, while an empty
  table alone is not evidence of a historical write rollback.
- Fixed-plugin + host-library joint evidence is
  `packages/core/test/peer-ask-v3-guard-joint.test.ts`: 2 pass / 61 expects.
  Fake roster/session/storage/prompt only; while the real plugin ask waits,
  v3 admission/promotion stay pending, and explicit retry succeeds only after
  cleanup. The journal close happens in `askAction`'s finally before the tool
  returns; `none` does not prove persisted tool results or runner idle.
  `PluginHost.experimental.permissionWaitGuard` remains fixed at v2 and is not
  used as a v3 capability.
- V3 post-delivery runner negative probe is
  `packages/core/test/session-v3-peer-runner-gap.test.ts`: 1 pass / 26 expects.
  Inside the post-commit gate `TestLLM` requests are 0; a journal-level peer
  waiter is then opened and still pending; after release the first request is
  observed while the journal remains pending. This runs real
  `SessionRunner.drain` source in an in-memory `TestLLM` graph only: no real
  host process or external model, and it is not an actual plugin ask, physical
  dispatch, or production vulnerability proof. The existing v3 coverage is
  admission/delivery only and is not violated.

## Transparency and non-claims

An earlier revision of the v3 guard focused test (not the runner-gap test)
temporarily enabled `persist: true` in the isolated in-memory test database.
The replacement was removed; final tests assert `bus.persistent === false` and
an empty `EventTable`. It did not affect
the `.5` artifact or real event history.

The `.5` artifact remains unchanged at
`6320595a80e3544ff3b05e3656ba402546e9748e535d826c8628f0eb3fb3e801`; no `.6`
was built. The production observation tuple allowlist remains empty; the
separate correction app tuple allowlist is unchanged. #64 remains incomplete.

No new authorization entry, allowlist, config or env force was added.

Not proven: old/no-journal writers, cross-process or restart behavior, hot
reload, double-record loss, physical network dispatch, or the runner
post-promote/pre-model TOCTOU window.

## Later local test-only start-claim experiment

The v3 research above still pins host local commit `943e3fe8...`. A later,
separate local host commit `4054345f8187dcdf383feb2fff773514eec82c05` adds a
test-only start-claim experiment; it does not exist at the older pin and has no
upstream guarantee. All paths are relative to the same host worktree above:

- `docs/research/watchdog-64-v3-start-claim.md`
- `packages/core/test/fixture/session-start-claim-v3.ts`
- `packages/core/test/session-start-claim-v3.test.ts`

It uses hand-seeded research start/requirement rows and one `BEGIN IMMEDIATE`
transaction to check the real v3 guard plus the participating permission/form/
global/peer journals. It is not an `InboxDelivered` transaction credential and is
not wired to a real runner.

Observed scope: real permission/form/peer opens made before the claim are
`pending`; unsupported journals, global-form pending and guard-count mismatch are
`unknown` before pending; one normal claim succeeds exactly once and a repeat is
`unknown`; an injected post-update failure rolls back; interruption stays an
interruption; a peer open after the committed claim still succeeds and stays
pending. `FormJournal.Writer.enabled` is a caller-passed boolean obtained from
the real enabled service in tests, not authentication.

Counts: focused **16 pass / 0 fail / 100 expects**; combined targeted regression
**49 pass / 2 skips / 0 fail / 465 expects**. The two skips are the fixed-plugin
joint plugin-skill cases, which were not rerun as passing here; the earlier
`943e3fe` joint run separately recorded `2 pass / 0 fail / 61 expects`.

This does not prove a complete runner, real network, cross-process behavior, v3
two-connection lock competition, crash/restart, old writers, double-record loss,
or post-claim no-wait safety: a later wait may still precede physical sending.
No source/auth/config/env/tuple entry changed; production observation allowlist
and the `.5` artifact are unchanged; #64 remains incomplete.
