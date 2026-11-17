# #64 host capability: minimal session observation journal

Status: host-source candidate only. No production plugin whitelist, live service,
or default persistence change is included.

## Decision

The host provides an exact observation baseline for existing Sessions without
turning on `Bus` event persistence. `EventTable` is not copied, and no prompt,
goal, tool argument/result, form answer, retry error body, credential, nonce, or
complete inbox payload is added to the journal.

The journal is an additive SQLite table pair:

- `session_observation_journal`
  - `session_id`, per-Session `ordinal`, durable aggregate `seq`, `event_id`
  - `op` (`enqueue`, `deliver`, `cancel`, `delivery`, `moved`, `deleted`)
  - `inbox_id`, `inbox_type`, `delivery`
  - `time_created`
  - primary key `(session_id, ordinal)`; unique `event_id` and `(session_id, seq)`
- `session_observation_journal_head`
  - `session_id`, `ordinal`, `seq`, schema `version`, `time_created`
  - one row per Session; updated in the same durable transaction as the journal row

There is no foreign key from either table to `session_v2`. Deleting a Session
must not cascade away the `deleted` barrier or prior journal rows needed by an
already-open reader.

## Write path

`SessionProjector` writes the journal row and head inside the same Bus durable
DB transaction as the inbox projection:

- `session.inbox.enqueued` → `enqueue`
- `session.inbox.delivered` → `deliver`
- `session.inbox.cancelled` → `cancel`
- `session.inbox.delivery.changed` → `delivery`
- `session.moved` → `moved`
- `session.deleted` → `deleted`

The projector also registers a versioned writer capability. Exact coverage is
reported only when that writer is active and its version matches the journal
head version. A table that merely exists, or a Bus watch that exists without the
writer, is not sufficient.

## Read path and cursor

The snapshot reads the Session, current inbox rows, `EventSequenceTable` latest
sequence, journal head, and journal maximum ordinal in one DB transaction.

- `inbox.cursor` is the **next aggregate event sequence** (`EventSequenceTable
  latest + 1`), not `journal max + 1`. This preserves the real frontier when a
  migrated database has old inbox/non-inbox history and an empty journal.
- `inbox.ordinal` is the next per-Session journal ordinal expected by a reader.
- The first journal page includes `seq >= cursor`; later pages use `seq >
  lastDelivered`.
- The reader reads its page rows and head in one read-only DB transaction, so an
  empty page cannot race a normal commit between two separate reads.
- The head/ordinal pair provides continuity evidence without treating sparse
  non-inbox sequence gaps as loss. A missing middle/tail row, head/ordinal
  mismatch, unknown op, malformed metadata, reader failure, or buffer overflow
  fails closed with an observation error; it is not reported as exact.
- `SessionProjector` registers the writer capability only after all projectors
  are installed. A corrupt/unknown-version head or an unexpected journal insert
  conflict is a defect that rolls back the real inbox projection in the same
  durable transaction; only an exact retry of the same event metadata is
  idempotent.
- A new baseline is exact only after its snapshot frontier. History before the
  additive migration is not backfilled and is not claimed as exact.

`Bus.watch` is a narrow reuse of the existing durable commit wake. The journal
reader acquires the watch before its first historical read, then reads the
minimal journal table and follows wakes. It does not read `EventTable`, so it
works with the stock `events.persist=false` configuration. Live inbox delivery
is not a second exact source: in exact mode live events are used only for
`moved`/`deleted` barriers, and the journal is the ordered inbox source.

## Retention

This ticket deliberately has **no GC**. Journal rows are small metadata and are
retained for the host database lifetime; this is an explicit disk-growth
tradeoff to avoid introducing a compaction engine before the reader/retention
contract is proven. A future bounded-retention change must add a durable
`pruned_before`/gap fence; deleting rows without that fence is a fail-closed
observation error, not a normal sparse sequence gap.

## Plugin contract

`ctx.session.observe` keeps contract version 1. Its exact-mode stream adds an
observation-only payload union member:

```ts
{
  type: "session.observation.journal",
  sessionID, seq, eventID,
  op: "enqueue" | "deliver" | "cancel" | "delivery" | "moved" | "deleted",
  inboxID: string | null,
  inboxType: "user" | "synthetic" | "compaction" | "move" | null,
  delivery: "queue" | "steer" | null
}
```

This is not a fabricated `session.inbox.enqueued` payload. Backend typed
adapters must recognize `Event.Payload | JournalEvent`; snapshot `coverage.inbox`
is `"exact"` only under the writer/version/head checks above, otherwise `"live"`.

## Known limits

- No exactly-once or power-loss claim; the journal shares the Bus durable
  transaction boundary but does not add cluster fencing.
- `no GC` means metadata growth proportional to inbox lifecycle events.
- Whole transition/read critical sections are uninterruptible; host shutdown can
  be delayed by a listener, so bounded host-stop time is not claimed.
- Existing Session history is preserved by the additive migration; it is not
  retroactively journaled.
