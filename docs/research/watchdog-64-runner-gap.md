# Runner gap after guarded delivery commit (local `.5` research)

Status: **test-only, host-local evidence**. No production source, guard, seam,
tuple or artifact was changed. The fixed `.5` candidate is untouched at SHA-256
`6320595a80e3544ff3b05e3656ba402546e9748e535d826c8628f0eb3fb3e801`.

The host evidence is from the local-only worktree
`/home/devcxl/Projects/OpenCodePlugins/opencode-session-peers/.worktrees/watchdog-64-host-verification/.host-source-permission-w5`
at host commit `f0b3167` (source snapshot `91dd9b8`). Those commits, source
files and paths exist only in this local history; this record does not claim
they are available upstream.

## Evidence

`packages/core/test/session-delivery-gap.test.ts` builds a local test graph
with real `SessionInbox`, wait-guard/projector, `Permission`, form journal,
a test coordinator over the real `SessionRunner.drain`, and the local
in-memory `TestLLM`. It does not start a host/server, call an external model or
read credentials.

- `insertSession` first explicitly calls
  `SessionWaitGuard.initialize(sessionID)`, so the guard is pre-initialized
  before any admission. A real `admitGuarded` then creates a marker +
  requirement; it does not create the guard itself. The test checks that the
  pre-existing guard row has `permission_open_count = 0`,
  `version = SessionWaitGuard.Version` and
  `coverage = SessionWaitGuard.Coverage`. When the matching
  `InboxDelivered` transaction commits, the post-commit Deferred barrier
  observes: zero inbox rows, exactly one message with the same inbox/message ID
  and `type: "user"`, zero marker rows, zero requirement rows, and an empty
  `event` table. Full event persistence is not enabled; the empty event table
  is also checked inside the post-commit barrier, not only before delivery.
- Inside that barrier the test opens a real `Permission.Service.ask` request
  (pending journal/guard), and in a separate variant forks a real
  `Permission.Service.assert` fiber and waits for its `Asked` event. After
  releasing the barrier, the first local `TestLLM` stream still occurs:
  one request, user + assistant messages, the permission wait still pending,
  and the test-forked assert fiber still unresolved.
- A third variant records only a journal-level `FormJournal` open in the same
  barrier. The first local `TestLLM` request still occurs while
  `FormWaitState` remains pending. This is journal-level evidence, not a public
  `Form.Service` waiter: creating a public form there would re-enter the
  `SessionTransition` lock held by `promote`.

This is a **negative result** for the fixed source: the tested delivery path has
no pre-model fence for these post-commit waits. It is not `.5` running as a real
host, not an external model request, and not a real model tool waiter (the
`Permission.assert` fiber is test-forked).

## Limits

- The first local stream proves only this single-process, same-database path.
  A point-in-time pre-model read would still have a TOCTOU gap before physical
  send. A DB start marker can order participating writers sharing the same
  database logically; it cannot prove no wait is open when the external request
  is actually dispatched.
- Not covered: title, manual/auto compaction, precompute, generate, retry and
  other request paths; cross-process, workerd, multi-connection, unknown/old
  writers; real host behavior and external network; production eligibility.
- The production observation whitelist (`VERIFIED_OBSERVATION_TUPLES`) remains
  empty. #64 is not complete, and no `.6`/`.5` rebuild or artifact change is
  made here.

## Local reproduction

From the host worktree `packages/core` directory, with Bun 1.4.4:

```sh
bun run script/test.ts test/session-delivery-gap.test.ts
# 3 pass / 0 fail / 43 expect() calls

bun run script/test.ts \
  test/session-delivery-gap.test.ts \
  test/session-permission-wait-guard.test.ts \
  test/session-form-permission-wait-guard.test.ts \
  test/form-journal.test.ts \
  test/session-runner-recorded.test.ts
# 61 pass / 0 fail / 415 expect() calls across 5 files
```

The focused commands use the local `TestLLM` and do not enable credentials or
full `events.persist`. The TypeScript and oxlint checks passed locally. The
`packages/core/test/session-delivery-gap.test.ts` path is under the host root;
the type check ran from the host's `packages/core` directory and oxlint ran
from the host root.
