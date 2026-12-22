# Test-only delivered→claimed start claim (local host research)

Status: **test-only, host-local evidence**. No production source, guard, seam,
tuple, schema/migration or artifact was changed. No host/server, external model
or credential was used. This is not a production fence and not a `.6` candidate.

The host evidence is from the local-only worktree
`/home/devcxl/Projects/OpenCodePlugins/opencode-session-peers/.worktrees/watchdog-64-host-verification/.host-source-permission-w5`
at host commit `857891d` (source snapshot `91dd9b8`; the `.5` artifact was
previously built from the same production source at `7d2456b`). Those commits,
paths and test helpers exist only in this local history; this record does not
claim they are available upstream.

Adjacent plugin evidence: `docs/research/watchdog/64-runner-gap.md`.

## What the prototype does

The prototype is entirely test-only. Its two SQLite tables are created by the
test in an isolated test database; they are not production migrations and are
not wired into runtime:

- `research_delivery_start(start_id PK, session_id, inbox_id, status, version,
  coverage, time_created, time_updated)`
- `research_delivery_requirement(start_id PK, session_id, inbox_id, version,
  coverage, time_created)`

A test manually seeds an explicit Session/inbox pair with a `delivered` start
and requirement. This is **not** a real `InboxDelivered` handoff: the normal
projector/Inbox handoff stays untouched, and the research tables are not
production data.

`claim` executes one `BEGIN IMMEDIATE` transaction on the same SQLite database.
It requires exactly one start row for the Session, a delivered status, exact
research version/coverage, a matching requirement with no same-session orphan,
and a pre-initialized participating `session_wait_guard` row with exact
version/coverage and safe count/generation. Inside the same transaction it reads
the real permission journal (`PermissionWaitState.read`), real form journal
(`FormWaitState.readFrom`) and global form state. `unsupported`, global pending
and guard count mismatch are unknown before pending classification. The start is
updated to `claimed` only when all checks pass; a post-update status mismatch
raises inside the transaction so the update rolls back before the outer mapping
returns unknown.

## Observed behavior

- With no wait, one explicit claim succeeds; a repeated explicit claim is
  unknown and the row remains `claimed`.
- A real wait opened first produces pending/unknown; the start stays delivered
  and is not claimed.
- A claim committed before a later real permission wait remains `claimed`; a
  later wait can still be opened. This is DB logical order only, not a physical
  dispatch guarantee.
- `pending`/unknown has no automatic scheduler, wake, retry, recovery or final
  policy. Tests that clean a wait and then call claim again are doing an explicit
  second call, not automatic recovery.
- Missing rows, both research records missing, duplicate starts, wrong status,
  wrong start/requirement identity/version/coverage, empty ids, unsafe
  timestamps, same-session orphan requirement, missing research/form/permission
  tables, and a guard-count mismatch with a pending permission map to unknown.
- The claim code maps a real reader's `unsupported` result to unknown. This is
  source semantics, not a claim that this slice injected or tested arbitrary
  corrupted real journal histories; direct evidence here is limited to missing
  tables and the guard-count mismatch.
- A real SQLite trigger forces the post-update status to a non-`claimed` value:
  the claim is unknown and the row is restored to `delivered`, verifying the
  in-transaction rollback rather than a committed bad update.
- Two **independent SQLite connections** in one test process share one isolated
  test file. A `Queue`/Deferred barrier before both claim transactions releases
  both at once; the result is exactly one `claimed` and one `unknown`, with one
  claimed row. This is an at-most-one observation, not proof of actual lock
  contention or cross-process behavior.

## Focused evidence (verified locally)

- `test/session-start-claim.test.ts`: **15 pass / 0 fail / 50 expects**.
- Adjacent small tests:
  - `session-permission-wait-guard.test.ts`: 16 pass / 131 expects
  - `form-journal.test.ts`: 20 pass / 79 expects
  - together: **51 pass / 0 fail / 260 expects** across 3 files.
- `bun check --no-script -b -p tsconfig.tests.json`: no type errors in 2,022 files.
- `oxlint` on the two new TS files: 0 warnings / 0 errors.
- `git diff --check`: clean.

These are the only results recorded here; no full suite or host run was done.

## Limits and non-claims

- No real runner and no integration with the global `InboxDelivered` projector.
  The two records are independent research primitives with manual seeding.
- No wait-open↔dispatch protocol. A DB start marker/claim cannot guarantee that
  no wait is pending when an external request is physically sent.
- No real host, server, network, external model or credentials; no cross-process,
  multi-database, workerd, crash/restart, power-loss or fsync proof.
- No non-participant/old-writer coverage, and no claim of production eligibility.
- The production observation whitelist remains empty and #64 is not complete.
- This prototype is not a production fence or a candidate `.6`.

## Local reproduction

From the host worktree `packages/core` directory (Bun 1.4.4), without model,
credentials or full event persistence:

```sh
bun run script/test.ts test/session-start-claim.test.ts
# 15 pass / 0 fail / 50 expect() calls
```

The adjacent focused run is:

```sh
bun run script/test.ts \
  test/session-start-claim.test.ts \
  test/session-permission-wait-guard.test.ts \
  test/form-journal.test.ts
# 51 pass / 0 fail / 260 expect() calls
```
