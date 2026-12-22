# Peer ask waiter journal research (host-local, unwired)

Status: host-local, test-only research from the isolated `.5` source lane. The
host commit is `3bceefb`, based on the same-source `.5` baseline `91dd9b8`.
Those commits and source paths exist only in the local host worktree; this note
does not claim they are available upstream.

The slice adds an **unwired** host-internal journal:

- `packages/core/src/peer-ask/sql.ts` — additive tables
  `session_peer_ask_journal` and `session_peer_ask_journal_head`, plus one index;
- `packages/core/src/peer-ask/model.ts` — shared constants and the single
  full-history validator/reader;
- `packages/core/src/peer-ask/journal.ts` — writer factory and private append;
- `packages/core/src/peer-ask/wait-state.ts` — transactional/standalone read;
- additive migration `20261126083259_peer_ask_journal` with generated registry,
  schema and snapshot entries.

Host source changed, but no `.6` or any binary was built. The existing `.5`
artifact hash is unchanged:
`6320595a80e3544ff3b05e3656ba402546e9748e535d826c8628f0eb3fb3e801`.
No plugin source, guard v2, runner, TUI, model, seam, production tuple or
artifact was changed.

## Journal shape and semantics

Rows record only a caller-provided Session ID, contiguous ordinal, `open`/`close`,
a 32-hex random wait key, a random writer incarnation and `time_created`. There
is no ask ID, target Session, question, reply, attachment, token, credential or
other caller payload, and no Session foreign key. The Session ID itself is
caller-provided and may encode arbitrary data; caller identity and legitimate
Session ownership are not validated.

`open` writes the row and head in one `BEGIN IMMEDIATE` transaction. Before any
write, the same transaction runs the shared full-history reader: head
version/ordinal/valid time equal to the last row time, contiguous ordinals,
every open/close pair, and no cross-Session wait-key reuse. A failed validation
writes neither row nor head. `close` requires one matching owned open; duplicate
close, wrong owner, wrong Session, orphan close and key reuse are rejected.

`PeerAskWaitState.readFrom(tx, sessionID)` uses the same validator without a
nested transaction; standalone `read` supplies one snapshot. Missing/invalid
Session input, missing tables, bad head/ordinal/time, duplicate histories,
cross-Session key reuse and malformed rows return `unsupported`. Effect
interruption remains interruption. `none` means only "no open row in this
participating journal"; it is not a whole-host clear, not evidence about
old/no-journal writers, a cross-process waiter or a real peer ask.

The low-level append is module-private. A `createWriter(db)` factory fixes one
random incarnation per writer activation; each open gets a fresh wait key, and
different writers have different owners. A `Waiter` holder can call `close` at
any time. Owner/key and the type brand are metadata, not authentication or a
secret; lifecycle timing and trusted caller/Session binding require future host
wiring.

## Local evidence

- `packages/core/test/peer-ask-journal.test.ts`: **15 pass / 0 fail / 111 expects**
  on real SQLite. It covers open → pending → close → none, multiple waiters,
  two independent connections (ordinals 1/2 and head 2), different-writer and
  forged wrong-Session close rejection, duplicate close, invalid input, corrupted
  head time/history with unchanged rows after failed append, cross-Session key
  reuse making both readers unsupported and blocking append, orphan/duplicate
  open/close, bad head version, missing/empty tables, head-only/missing-head,
  bad key/owner, `readFrom` uncommitted visibility and rollback, forced
  open-head-insert and close-head-update trigger rollback, crash-left pending,
  interruption and BEGIN failure.
- The two-connection test establishes independent connections, concurrent calls
  and final ordinals/head; it does **not** force real SQLite lock contention in
  Bun's single-threaded runner.
- Typecheck and oxlint passed for the slice. `migration.ts --check` passed after
  the last source change (65 migrations). No full test suite was run.
- The adjacent form evidence (20/79 and 21/149) is prior, not-rerun evidence for
  this addendum; no fresh combined total is claimed.

Local reproduction (test-only; no host, model, credential or full
`events.persist`):

```sh
cd /home/devcxl/Projects/OpenCodePlugins/opencode-session-peers/.worktrees/watchdog-64-host-verification/.host-source-permission-w5/packages/core
TMPDIR=/tmp/opencode bun run script/test.ts test/peer-ask-journal.test.ts
```

## Non-claims and open edges

- No real plugin `askAction`, tool/session identity, host seam or guard-v3
  integration exists. `.5` guard v2 does not read this journal; whether it would
  admit while the journal is pending is still untested.
- No old or non-participating writer, cross-process behavior, runner handoff,
  physical request dispatch or external network behavior is covered.
- The reader materializes every historical wait key into one SQLite `IN (...)`
  argument list. Long histories, trimming and host/workerd parameter limits are
  not tested; availability/scalability at the limit is unverified.
- Production `VERIFIED_OBSERVATION_TUPLES` remains empty and #64 remains
  incomplete. No production eligibility, whole-host clear, correction safety or
  global waiter absence is claimed.
