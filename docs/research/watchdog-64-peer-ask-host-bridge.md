# Peer-ask host bridge research index (local only)

Status: a local-only index of the isolated host research slice. It is not a
production change, artifact, runtime claim or upstream availability statement.
The host source worktree is:

`/home/devcxl/Projects/OpenCodePlugins/opencode-session-peers/.worktrees/watchdog-64-host-verification/.host-source-permission-w5`

Its current local commit is `745c2b8`; its history and paths are not guaranteed
upstream. The pinned integration-plugin source is exactly
`367b85d0b0a1d0c61be865571a8cb459e959e3dd`. All host test and document paths
below are relative to the host worktree root and are **not** directly runnable
from this integration repository.

The existing `.5` artifact is unchanged at
SHA-256 `6320595a80e3544ff3b05e3656ba402546e9748e535d826c8628f0eb3fb3e801`.
Production `VERIFIED_OBSERVATION_TUPLES` remains empty and #64 is incomplete.

## Host binding: default off

Host docs/tests:

- `docs/research/watchdog-64-peer-tool-binding-slice.md`
- `packages/core/test/peer-ask-tool-binding.test.ts`
- related runner/fixture:
  `packages/core/test/fixture/peer-tool-binding.ts`,
  `packages/core/test/plugin/fixture.ts`

The research implementation keeps `PeerAskToolBinding.node` disabled by default.
Only the explicit test replacement gives the same Location a private WeakMap and
journal writer; the Effect host exposes `experimental.peerAskWaitLookup` only in
that enabled graph. The Promise setup context does not receive the lookup. The
tool adapter strips a forged same-named field and binds only real snapshot
contexts; `Tool.check`, `tool.list` and direct `Info.execute` do not inject.

The read-only `SessionStep.makeCancel` getter is propagated as an internal cancel
probe; CodeMode passes parent context identity and keeps nested `cancel:
undefined`. The CodeMode A/B regression is red on the `13eb9c1` source files
(A opened) and green on current source (A rejected, B opened/closed). Pre-trigger,
same-tick, missing-probe and post-commit gated cases are covered in the host
document; the post-commit barrier is a test-only gated binder, not a real
enabled-node physical measurement.

Focused host evidence: `28 pass / 0 fail / 92 expects`; related combined run:
`52 pass / 0 fail / 234 expects` across four files. The WeakMap/lookup is not
anti-forgery or participant authentication, and there is no whole-host or
physical-atomic cancellation guarantee.

## Joint fixed-plugin slice

Host doc: `docs/research/watchdog-64-peer-ask-joint-slice.md`.

Host test/runner (paths relative to host root):

- `packages/core/test/peer-ask-joint.test.ts`
- `packages/core/test/fixture/peer-ask-joint.ts`

The runner resolves the exact plugin commit object from git (not the plugin
worktree HEAD), archives only `src`, `test/fixtures/peer-ask-waiter.ts` and
`test/fake-storage.ts` into a fresh `/tmp/opencode` tree, and starts a focused
Bun run with a minimal environment. Missing archive/pin fails the explicit
runner; the test skips without the archive and does not silently use a moving
HEAD. Archive directories are intentionally retained one-shot local evidence,
not reusable pins.

The test drives the pinned plugin's real `toolRegistrar`, `peersTool` and
`askAction` through the real host library/SQLite graph, with fake in-memory
roster/session/storage. It observes: journal pending before the ask record and
fake prompt; pending through the held reply read and ask removal; after cleanup
the host journal is open→close and `{kind:"none", count:2}`. Raw journal does not
contain question/reply/askID; real `wait_key`/owner do not appear in the tool
result or after hook. A pre-triggered real cancel refuses before delivery with
no prompt/journal row; the disabled graph keeps its ordinary `E_ASK_TIMEOUT`
behavior with no journal row.

Focused evidence: `3 pass / 0 fail / 26 expects`; without the archive: `0 pass
/ 3 skip / 0 fail`; explicit runner without a pin exits non-zero. The fixture
finalizer releases gates and scoped fibers interrupt; it does not prove the real
`peersTool` private waits map has exited after a failed assertion. Failure
cleanup limits are stated in the host joint document.

## v2 guard gap

Host doc: `docs/research/watchdog-64-peer-ask-v2-guard-gap.md`.
Host test: `packages/core/test/peer-ask-v2-guard-gap.test.ts`.

This is an offline test-only graph, not the `.5` binary (which does not contain
the peer journal). It initializes the exact participating v2 guard
(`version=2`, `coverage="participating-permission+form"`,
`productionEligible=false`), observes permission/form/global clear, opens a real
journal-level peer waiter on the same Session/SQLite, and then calls local
`SessionInbox.admitGuarded` and projector `promote`.

Actual result: admission is admitted; inbox/marker/requirement are present;
promote returns 1 and produces one user message while the peer journal remains
pending; an explicit close ends it. A real form-open control still refuses
admission with `WaitGuardConflict(pending, participating-permission+form)`.
Focused evidence: `2 pass / 0 fail / 35 expects`; adjacent form-guard control:
`21 pass / 0 fail / 149 expects`.

This is a coverage gap: v2 was defined for permission/form participating writers
and never claimed peer coverage. It is not a v2 contract violation, a production
vulnerability, a real combined ask+guard case or a runner measurement.

## Non-claims

No full host process, real runner, external model, network or credential is
used. No guard v3, old/non-participating writer, cross-process, hot-reload,
physical dispatch, production tuple or whole-host clear is proven. This index
adds no host source, migration, fixture, guard, tuple or artifact change; no
W1–W10 document is changed; no push/PR/issue is made.
