# #64 host capability: minimal session observation journal

Status: host-source candidate only. No production plugin whitelist, live service,
or default persistence change is included. A read-only probe harness is
prepared; the parent ran isolated core three times. All three runs failed in the
harness, not in the host, and are recorded below. Full core still needs a clean
rerun.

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

## Candidate artifact (parent build evidence)

The parent built this source at `cf75a9a` and ran the root canonical check
(`lint` 510 warnings / 0 errors, `typecheck` 35/35, 12 files, 458 pass / 0 fail
/ 2010 expects). The probe is pinned to that one artifact:

- path:
  `.host-source/packages/cli/dist-watchdog-lifecycle-cf75a9a/cli-linux-x64/bin/opencode`
  (absolute under the `watchdog-64-host-verification` worktree)
- version: `opencode v2.3.0-watchdog-lifecycle.1`
- channel: `watchdog-lifecycle` (database filename `opencode-watchdog-lifecycle.db`)
- SHA-256: `2cf91390578f758cb767e29a55dbfea5506d79c9d1f8053a7c94bec8bae8b203`

The custom `dist-watchdog-lifecycle-cf75a9a` outdir was deliberate; the default
`dist/` and the older `location.1` artifact/source are untouched. **A successful
build is not tuple support**: no production whitelist, resume or limited wire is
implied.

## Read-only observation probe

`scripts/research/watchdog-64/run-probe.ts` is a guarded plan asset that loads a
controlled project plugin through the real `ctx.session.observe` of that artifact.
It admits no user prompt and prepares no model request. The move check uses the
host's internal `move` control item; the runner delivers it and publishes
`session.moved` before any model select/resolve. The optional `journal` run
admits one real user input with `resume:false` and does not wake execution.

Run only after the parent reads this checkpoint and authorizes a serve:

```sh
TMPDIR=/tmp WATCH64_PROBE_CONFIRM=1 bun scripts/research/watchdog-64/run-probe.ts
# optional inbox rows (still no model request):
TMPDIR=/tmp WATCH64_PROBE_CONFIRM=1 WATCH64_PROBE_SCENARIOS=all \
  bun scripts/research/watchdog-64/run-probe.ts
```

`WATCH64_PROBE_CONFIRM=1` is the only switch that can start a service.
`WATCH64_OPENCODE_BIN` may override the path only with an absolute path whose
SHA-256 still matches; `WATCH64_KEEP_SCRATCH=1` keeps the scratch tree.

The probe checks the artifact path, SHA-256 and `--version` before boot. The
`--version` child receives a minimal environment (`PATH`, `LANG`, `LC_ALL`,
`TZ`) with no `OPENCODE_*` or provider credentials, so a host config branch is
not selected before isolation. It then starts a plain `opencode serve` with a
fresh scratch root under
`$TMPDIR/opencode/watchdog-64-observation-*`, fresh HOME/TMPDIR and all four XDG
directories, a random loopback port and a random throwaway password. The child
environment is an allowlist (`PATH`, `HOME`, `TMPDIR`, `LANG`, `LC_ALL`, `TZ`
plus the probe log path): no `OPENCODE_*`, provider credentials, watch-state
override or user config. It never reads `auth.json`, never discovers or restarts
the live service, and hashes the live `service.json` before and after.

Expected resources:

- scratch root: `$TMPDIR/opencode/watchdog-64-observation-XXXX/`
- database: `<scratch>/session-peers-harness-observation/data/opencode/opencode-watchdog-lifecycle.db`
- probe log: `<scratch>/session-peers-harness-observation/probe.jsonl`
- server log: `<scratch>/session-peers-harness-observation/server.log`

Every started server is stopped in `finally` (SIGTERM, then SIGKILL, then a port
check). On success the scratch tree is removed unless `WATCH64_KEEP_SCRATCH=1`;
on failure it is retained for diagnosis and its path is printed. The harness DB
sentinel is read-only (`query_only`) and is used only to verify journal columns,
rows, head and post-delete survival; the in-host probe plugin never opens the
database.

### Covered by `core` (no user prompt)

- contract 1, boot and incarnation, read-only location, idle execution, empty
  forms, null retry, empty inbox;
- `snapshot.inbox.cursor` equals `event_sequence latest + 1` and
  `snapshot.inbox.ordinal` equals the journal head + 1;
- `coverage.inbox = exact` under the stock `events.persist=false` configuration;
- journal tables have exactly the metadata column allowlist (any payload column
  fails the probe);
- real `session.execution.started` / `succeeded` transition events from the
  control-only move path: the runner delivers the `move` item and publishes
  `session.moved` before model select/resolve; no user prompt is admitted;
- the move journal rows `enqueue` (type `move`, delivery `steer`), `deliver`
  (type `move`) and the `moved` barrier; these are control metadata, not user
  work or a steer correction;
- `session-missing` and `cross-location` fail closed, while the same Session is
  available at its owning location;
- `session.moved` and `session.deleted` barriers plus their journal rows; deleting
  a Session leaves its journal history intact and a new observe reports
  `session-missing`;
- close before iteration, idempotent close, abort after start, and
  iterator `return()` after the first real event;
- location eviction disposes the plugin and a reload reports a new incarnation;
  a process restart reports a new boot and a cold existing idle Session still
  baselines exactly;
- the live service registry digest is unchanged.

### Covered by `journal` (opt-in, `resume:false`)

- one real user admission; enqueue, delivery-change (steer -> queue) and cancel
  journal rows are ordered and metadata-exact;
- the observed journal event, persisted row and head agree; inbox is empty after
  cancel; a later snapshot reports the advanced ordinal and cursor;
- no prompt/input sentinel appears in observed events, journal rows or the probe
  log.

### Not covered

- form pending/clear: this probe has no public host entry that creates a form
  without a tool turn;
- the `deliver` journal operation, model-work transitions, execution
  `starting`/`running`/`suspended`, and retry: require a real turn, a provider
  failure or the deterministic stub;
- permission asks: no public probe entry;
- the full session-peers plugin closed loop, #61/#63 integration and UI;
- production whitelist, tuple support, the live/default service and a stable
  release channel;
- power-loss/exactly-once, GC/retention and multi-process concurrency;
- an internal transition-subscriber count: the plugin context exposes none, so
  close/abort/return leak-freedom is behavioural plus location-disposal
  evidence, not a counter;
- aborting while host initialization is blocked: only the public adapter's
  pre-aborted and post-start abort paths are observed.

### How the report states coverage

`coverage.planned` is the intended claim list. `coverage.verified` is computed
from the run: a claim appears only when its scenario group finished, no check
with one of its prefixes failed, and every required check is present and green.
A journal-only run or a mid-scenario abort therefore cannot present the core
claims as verified.

The report does not claim a model-call counter. `manifest.promptAdmission`
records only user-prompt admission (`none` or `resume:false-only-observed`);
the core move control item is not a user prompt. `modelRequestMeasured` /
`externalModelEndpointMeasured` stay `false`. The absence of a model prompt is
by construction, not a measured provider request count.

### Probe run history (harness bugs, not host conclusions)

Three isolated core runs by the parent were stopped cleanly (SIGTERM, port
closed; live service digest unchanged at `fe79ebf3151c4a3fdb132d6b3193fca2`).
All three failures were in this probe harness, so none is evidence for or
against the host journal contract:

1. The read-only sentinel used SQL `PRAGMA busy_timeout = 2_000`, which SQLite
   rejects. The parent fixed it to `2000` in integration (`5973bf4`), with a
   real SQLite open/read-only-bytes regression test. This outer worktree
   cherry-picked that change as `abcf7a1`.
2. The first real `ctx.session.observe` read failed with
   `read.events[0]: event: event.event must be an object`. The plugin already
   flattened the raw host event through `projectEvent`; `projectRead` then
   re-ran the raw-host reader and demanded `{ event: ... }` a second time. This
   was a double-projection bug at the plugin-to-harness metadata seam. The fix
   adds a strict `projectEventMetadata` reader (allowlisted keys, cursor/seq/
   enum checks, no payload) and `projectRead` consumes that. The composition
   test now runs the real plugin setup: raw host event -> drain -> registered
   `read` -> external `projectRead`, and fails with that exact error when the
   old reader is restored.

3. The third run reached the baseline, missing and metadata checks plus
   `move.started` revision 1 / `move.succeeded` revision 2 / control wake. The
   harness then removed the disposable `projectC` directory after starting the
   observation; the location watcher closed sourceC (probe log:
   `observe-close`, `cleanup observations=1 closed=1 failed=0`,
   `observe-error All fibers interrupted`), so the later read correctly
   returned 400. This was a scenario lifecycle race, not a host read failure.
   The fix keeps `projectC` loaded and uses the normal move-control inbox path.
   The server was stopped by SIGTERM with its port closed and the live digest
   stayed `fe79ebf3151c4a3fdb132d6b3193fca2`; none of that is host protocol
   evidence.

Those runs did prove only the real `ctx.session.observe` path and the untouched
live registry, not the full core or journal protocol. The report's
`coverage.verified` reflects exactly that; it is not a host support claim.

### Checkpoint status and residual risk

This checkpoint contains the harness, the controlled plugin and pure tests. The
parent must rerun isolated core; this worktree did not start a serve. Independent
advisor review was not available (quota 429), so no independent-review pass is
claimed. The known untested facts remain the core move/delete/eviction/restart
checks, the opt-in journal rows, and every item in “Not covered”.

Residual risks to check on the first authorized rerun: `debug.location.evict`
must exist in this artifact and must actually dispose the location; plugin
cleanup must run on SIGTERM for the stop checks; and the move check deliberately
consumes a host `move` control item. That item is not a user prompt, model
request or steer correction, but the journal will show its enqueue/deliver/moved
metadata.

Targeted checks:

```sh
bun test test/watchdog-64-observation-probe.test.ts
bunx tsc --noEmit
```

## Known limits

- No exactly-once or power-loss claim; the journal shares the Bus durable
  transaction boundary but does not add cluster fencing.
- `no GC` means metadata growth proportional to inbox lifecycle events.
- Whole transition/read critical sections are uninterruptible; host shutdown can
  be delayed by a listener, so bounded host-stop time is not claimed.
- Existing Session history is preserved by the additive migration; it is not
  retroactively journaled.
