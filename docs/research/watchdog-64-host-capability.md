# #64 host capability: minimal session observation journal

Status: host-source candidate only. No **new** production plugin tuple or
whitelist is added: the existing correction tuple
`2.3.0-watchdog-location.1/linux/x64` remains, and the recovery observation
whitelist remains empty. No live service, production adapter, or default
persistence change is included. The read-only host observation probe now passes
isolated `core` and `journal` runs against the frozen candidate artifact (see
“Final probe evidence”). This is probe evidence for the covered scenarios only,
not a full #64 recovery claim or tuple support. The W7 candidate is the lifecycle
artifact; the existing production location tuple was not tested by it. A separate
W8 experiment against the `.3` permission-observation candidate passed for
recorded open/close metadata only; it is not a production tuple and does not fix
W6/W7 (see “W8 recorded-permission metadata experiment”).

## Decision

In the exercised probe scenarios, the host provides exact **inbox/frontier
coverage** for existing Sessions (the specific W1–W4 readings) without turning on
`Bus` event persistence. That does not establish independent permission/ask
continuity or a complete, safe recovery baseline: W5's post-resume rebaseline is
blocked, and W6/W7 are counterexamples. The source contract still lists the
untested cases below. `EventTable` is not copied, and no prompt,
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
- A new inbox baseline is exact only after its snapshot frontier. History before
  the additive migration is not backfilled and is not claimed as exact.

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

The parent built this source at `cf75a9a3b7c2e0437f1dc4b4a1153dce5735170f` and
ran the root canonical check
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

The core and journal evidence runs are independent; neither is an `all` run. The
typed S1 run is a third, separate command:

```sh
# core (fourth run)
TMPDIR=/tmp/opencode WATCH64_PROBE_CONFIRM=1 WATCH64_PROBE_SCENARIOS=core WATCH64_KEEP_SCRATCH=1 \
  bun scripts/research/watchdog-64/run-probe.ts

# journal-only (fifth run; reuses core evidence conceptually, not in one process)
TMPDIR=/tmp/opencode WATCH64_PROBE_CONFIRM=1 WATCH64_PROBE_SCENARIOS=journal WATCH64_KEEP_SCRATCH=1 \
  bun scripts/research/watchdog-64/run-probe.ts

# typed S1 port (separate passing run)
TMPDIR=/tmp/opencode WATCH64_PROBE_CONFIRM=1 WATCH64_PROBE_SCENARIOS=typed WATCH64_KEEP_SCRATCH=1 \
  bun scripts/research/watchdog-64/run-probe.ts
```

`WATCH64_PROBE_SCENARIOS=all` remains available for development, but it is not
the evidence shape: core, journal and typed are separate runs.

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

- form pending/clear and permission pending/reply: the frozen source **does**
  expose public no-model HTTP entries (see “Public no-model host entries”); the
  core/journal/typed runs did not exercise their pending/clear matrix. That is
  W2, not a claim that no entry exists;
- delivery of a real user/compaction input for a turn: the control-only move
  `deliver` row is covered by core, but a user-input `deliver` is not;
- model-work transitions, execution `starting`/`running`/`suspended`, and retry:
  require a real turn, a provider failure or the deterministic stub;
- permission request matrix (create/list/reply): public HTTP entries exist, but
  W2 owns the pending/clear run; session-peers peer asks/replies need actual
  action composition, not the host public API;
- aborting while host initialization is blocked: only the public adapter's
  pre-aborted and post-start abort paths are observed;
- typed late abort, close timeout and quarantine on the candidate: pure S1
  tests only; the typed scenario makes no event-stream/subscriber count claim;
- an internal transition-subscriber count: the plugin context exposes none, so
  close/abort/return leak-freedom is behavioural plus location-disposal
  evidence, not a counter;
- full session-peers ordinary/cascade -> source -> rebind and no-extra-queue
  recovery; #61/#63 integration and UI;
- real multi-process concurrency, power-loss/exactly-once, GC/retention;
- production adapter wiring, whitelist, tuple support, the live/default service
  and a stable release channel.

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

### Probe run history (three harness bugs, then clean runs)

Three earlier isolated core runs by the parent were stopped cleanly (SIGTERM,
port closed; live service digest unchanged at
`fe79ebf3151c4a3fdb132d6b3193fca2`). All three failures were in this probe
harness, so none is evidence for or against the host journal contract:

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

The first three runs did not prove the full protocol. The fourth core and fifth
journal runs below do so for the covered scenarios only.

### Final probe evidence

Artifact for both runs: the frozen path above, `opencode
v2.3.0-watchdog-lifecycle.1`, SHA-256
`2cf91390578f758cb767e29a55dbfea5506d79c9d1f8053a7c94bec8bae8b203`, source
`cf75a9a3b7c2e0437f1dc4b4a1153dce5735170f`. Both runs used the fresh-scratch
isolation and the minimal environment described above.

**Core (fourth run)** — `WATCH64_PROBE_SCENARIOS=core`:

- report: `/tmp/opencode/watch64-core-report.hWYR19.json`
- scratch: `/tmp/opencode/opencode/watchdog-64-observation-hCLasV`
- `ok=true`, exit 0, **166 checks / 0 failed**, **13 verified claims**
- servers: phase-1 PID 3493727 / port 43759; phase-2 PID 3493807 / port 37365;
  both `stopped after SIGTERM`, port closed
- live service digest before/after: `fe79ebf3151c4a3fdb132d6b3193fca2`
- verified: idle baseline; contract 1/boot+incarnation/read-only location;
  cursor/ordinal and exact inbox; metadata-only journal; session-missing;
  cross-location; control-only move transitions and journal rows; delete
  barrier/history survival; close/abort/return; eviction incarnation; restart
  boot plus cold baseline; live registry untouched
- the control-only move journal contains `enqueue` (`inboxType=move`,
  `delivery=steer`), `deliver` (`inboxType=move`) and the `moved` barrier; no
  user prompt was admitted. `manifest.promptAdmission="none"`,
  `controlOnlyMoveObserved=true`.

**Journal-only (fifth run)** — `WATCH64_PROBE_SCENARIOS=journal`:

- report: `/tmp/opencode/watch64-journal-report.gIHWeu.json`
- scratch: `/tmp/opencode/opencode/watchdog-64-observation-xEVi5U`
- `ok=true`, exit 0, **50 checks / 0 failed**, **3 verified claims**
- server: PID 3494824 / port 40959, `stopped after SIGTERM`, port closed
- same live service digest before/after
- one fresh session admitted a `resume:false` sentinel input; enqueue ->
  delivery change (steer -> queue) -> cancel produced ordered metadata; persisted
  rows/head agreed; inbox was empty and execution stayed idle; no prompt/input
  sentinel appeared in events, journal rows or the probe log
- `manifest.promptAdmission="resume:false-only-observed"`;
  `controlOnlyMoveObserved=false` because this run has no move control item.

These are two independent runs, not one `all` run. Reports and retained scratch
trees are parent-owned; retention and cleanup are the parent's responsibility.
`modelRequestMeasured` and `externalModelEndpointMeasured` remain `false`; no
provider-call counter is claimed.

### Typed S1 probe (candidate run passed)

`WATCH64_PROBE_SCENARIOS=typed` is a separate scenario that validates the real
S1 port rather than the research decoder. The probe plugin imports the
committed `src/host/observation.ts`, creates `sessionObservation(ctx.session)`
per setup, and exposes one private RPC:

- `typedRead` input `{ sessionID }`;
- success `{ ok: true, evidence, diagnostics }`, where `evidence` is the
  production `SessionObservationEvidence` union and `diagnostics` is the
  production pending/active/opens/closes/quarantined record;
- failure `{ ok: false, reason: "port-missing" | "port-read-failed" }`; no raw
  error body or host context crosses the RPC.

The scenario creates isolated scratch sessions only. It performs two fresh reads
of a cold existing idle session in project-c, then checks missing and
cross-location at project-a and the owning location at project-b. It expects
contract 1, the snapshot's real `location.directory`, idle execution, empty
forms/retry/inbox, exact coverage, and diagnostics `opens=2`, `closes=2`,
`pending=0`, `active=0`, `quarantined=null` for the two-read session. It admits
no user prompt, starts no journal admission, consumes no event stream and does
not call prompt/generate/interrupt/steer. It does not repeat the core
eviction/restart scenarios. Core/journal remain separate runs.

Pure composition tests cover real plugin setup -> `typedRead` -> production
`sessionObservation` -> fake `ctx.session.observe`. The parent also ran the
same S1 module on the frozen candidate:

- report: `/tmp/opencode/watch64-typed-report.EOFJrH.json`;
- scratch: `/tmp/opencode/opencode/watchdog-64-observation-buJ8Bi`;
- `ok=true`, exit 0, **50 checks / 0 failed**, **5 verified claims**;
- PID 3572437 / port 35279 stopped after SIGTERM, port closed;
- live registry digest remained `fe79ebf3151c4a3fdb132d6b3193fca2`;
- the pinned version/hash matched, two reads opened/closed two handles with
  zero pending/active handles, and missing/cross-location/owning-location
  results matched the contract. No user prompt was admitted.

Late abort, close timeout and quarantine remain pure S1 tests; this run does
not claim a subscriber count or blocked-init evidence. Model/provider request
counters remain unmeasured. These are separate core, journal and typed runs,
not a combined full recovery protocol.

### Checkpoint status and residual risk

The probe harness is complete for the covered core/journal/typed scenarios.
The S1 host port exists, but production recovery does not consume it. No
whitelist or tuple support was added, and no full #64 recovery or full
session-peers protocol acceptance is claimed. Independent acceptance review
has not been completed; earlier advisory attempts hit quota 429.

The previously listed eviction/cleanup checks passed in core. Remaining work is
the “Not covered” list: forms, user-input `deliver`/model transitions/retry,
permissions, blocked-init abort, leak counter, ordinary/cascade -> source ->
rebind, no-extra-queue recovery, real multi-process, power-loss and production
wiring.

Targeted checks:

```sh
bun test test/watchdog-64-observation-probe.test.ts test/watchdog-64-journal-sentinel.test.ts
bunx tsc --noEmit
```

## Host typed observation adapter (S1)

`src/host/observation.ts` adds one optional `Host.sessionObservation` port. It is
present only when the running host exposes `session.observe`; the installed
plugin 2.0.16 types do not declare that method, so the host boundary uses a
local narrow interface and runtime detection. The package is not upgraded.

`read(sessionID, { signal })` opens a fresh observation handle for every call,
strictly decodes only metadata from its snapshot, and closes the handle before
returning. It does not cache a handle or snapshot, does not consume the event
stream, and never calls prompt, generate, interrupt, steer or a tool. The
snapshot's real `location.directory` is preserved; the adapter has no scope
location to inject or compare against.

The evidence is a typed union:

- `available`: contract 1, boot/incarnation/observedAt, real location and
  session id, execution (state, claimed, busy/idle times, outcome), pending
  forms (id/session/status), retry (attempt/at/errorType), inbox
  (cursor/ordinal/items), cursor revision/inbox and coverage;
- `unavailable`: contract 1 fence plus `session-missing`, `cross-location` or
  `unsupported`;
- `unknown`: an explicit reason such as `aborted`, `open-failed`, `timeout`,
  `invalid-shape`, `session-mismatch`, `empty-fence`, `coverage-unknown`,
  `close-failed`, `close-timeout`, `busy` or `quarantined`.

It does not return raw payloads, error bodies, context, nonces or credentials.
`coverage.inbox = "live"` is returned as reported, not rewritten to exact. The
adapter exports no `trusted`/`gap` boolean; the watch evidence layer must decide
from these raw typed facts.

Open and close are bounded by a caller signal and timers. A pre-aborted signal
does not open. An abort during a blocked open returns `aborted` and closes the
late handle when it arrives. An open timeout keeps the real pending operation,
closes the late handle on completion, and quarantines the port. A close failure
or close timeout also quarantines. Exceeding the active-handle margin (default
one) quarantines instead of accumulating subscriptions. Subsequent reads return
`quarantined`; `diagnostics()` exposes only counts, active/pending handles and a
typed quarantine reason for tests, never the host context or original error.

This is S1 adapter/lifetime/decoder evidence only. It does not add production
recovery wiring, a whitelist or tuple support. Returning a snapshot's forms or
retry metadata is not proof by itself; the W2 probe below exercises real
permission/form pending and clear through the actual collector. Retry and
execution `starting`/`running`/`suspended` recovery remain unknown.

## Public no-model host entries

The frozen candidate source has public HTTP entries that create and clear real
permission and form facts without a model turn. W2 uses exactly these routes;
no host database write or plugin-storage mutation creates a wait:

- session permission: `PATCH /api/session/:id` accepts `permissions`
  (`packages/protocol/src/groups/session.ts:306-325`, handler
  `packages/server/src/handlers/session.ts:254-257`); `POST
  /api/session/:id/permission` creates/evaluates one
  (`packages/protocol/src/groups/permission.ts:88-112`, handler
  `packages/server/src/handlers/permission.ts:40-58`); list/get/reply are
  `:114-139`/`:142-160` and handler `:60-85`. An ask rule makes the request
  pending; reply `reject`/`once` clears it. There is no pending-delete route.
- session form: `POST /api/session/:id/form` creates a form
  (`packages/protocol/src/groups/session.ts:740-754`, handler
  `packages/server/src/handlers/session.ts:650-669`); list/get/reply/cancel are
  `:725-738`/`:756-769`/`:771-786`/`:787-801` and handler `:643-700`.
- session child: `POST /api/session` accepts `parentID`
  (`packages/protocol/src/groups/session.ts:165-190`, handler
  `packages/server/src/handlers/session.ts:110-120`); the child inherits the
  parent's location and the public session info includes `parentID`. A missing
  parent is refused; no prompt or model turn is involved.
- session-peers ask/reply are plugin storage/actions, not host API
  (`src/host/storage.ts:45-50`, `src/actions/ask.ts:44`,
  `src/actions/reply.ts:41`); the model-facing tool path is not a public
  no-model host entry.
- retry and execution `starting`/`running`/`suspended` still have no public
  no-model producer: retry is runner-only (`runner/llm.ts:311-341`,
  `runner/retry.ts:70`), and the session routes only prompt/synthetic/interrupt/
  wait (`packages/protocol/src/groups/session.ts:342-361,403-421,679-695,462-471`).
  They remain blocked for a no-model matrix.

## W1 private watch-host probe

`scripts/research/watchdog-64/run-watch-probe.ts` is a separate, opt-in W1
runner. It loads a private research plugin that imports the committed
`createHost`, `createWatchApplication`, `createWatchObserver`,
`createCorrectionExecutor`, `createTaskStopCoordinator`, `createScopeFactReader`,
the candidate evidence factory and `watchRecoveryRpc`. This is **actual host +
actual modules composition** through a private entry and wiring only; it is not
the production `src/index.ts`, not a production RPC and not a whitelist/tuple
change.

The candidate evidence factory receives the source literal
`cli/2.3.0-watchdog-lifecycle.1/linux/x64`, not an echo of the runtime. The
source-level gate matches the exact four-part **appName/version/platform/arch**
identity with no brand alias or normalization; the older three-part tuple
`2.3.0-watchdog-lifecycle.1/linux/x64` is rejected. The runner independently
checks the artifact path, SHA-256 and version; production
`VERIFIED_OBSERVATION_TUPLES` stays empty and the frozen artifact's appName is
not disguised as `opencode`.

Run only after parent authorization:

```sh
TMPDIR=/tmp/opencode WATCH64_PROBE_CONFIRM=1 \
  bun scripts/research/watchdog-64/run-watch-probe.ts
```

The private RPC is `session-peers.watchdog-64.watch-probe.v1` (not
`SESSION_PEERS_RPC`) with minimal methods: `hello`, `enroll`,
`pauseAndAwait`, `recovery` (view/prepare/confirm through the actual
`watchRecoveryRpc`), `show` and `diagnostics`. Inputs are strict; safe
responses omit goals, business text and raw errors. A nonce exists only in the
prepare response returned to harness memory; view/confirm return null and the
JSON report/probe/server logs do not contain it.

The scenario creates isolated scratch sessions A and B; A is the ordinary alert
task target/initiator and B is a bystander. It enrolls A but never begins a
business/report turn: the task is `not-started`, execution is idle and no
correction delivery was sent. It pauses through the actual `watch.control`,
awaits the actual `TaskStopReport` and requires `quiesced=true`, then
prepares/confirms a same-activation `resume-monitoring` recovery with the fresh
candidate collector.
It captures the actual new generation (exactly old + 1), exact version (paused +
1), unchanged task/target/ownership/attempts, review old/new owner equal to the
private activation, the actual old-generation finalizer refusal,
`observer.observationFor` before/after confirm (must be null or `unknown`, never
an untrusted ready claim), a delegates-to-actual correction-delivery count
(expected 0), and the real S1 inbox cursor/ordinal before/after. Confirm's own
collector reads are pinned to two snapshots, two permission rounds and two ask
rounds; with empty asks the reply count is genuinely zero, not claimed as a
non-empty ask matrix. The actual recovery collector runs these two rounds per
evidence call.

This is an ordinary **control-only** path, not evidence that a real running
session can be paused/quiesced: W1 never starts or drains a model turn.

### Failed candidate run and diagnostic capture

The first real candidate W1 run (artifact SHA-256
`2cf91390578f758cb767e29a55dbfea5506d79c9d1f8053a7c94bec8bae8b203`, report
`/tmp/opencode/watch64-W1-report.yH8DSn.json`) is a **failed run, not a pass**.
It enrolled the ordinary task, reached `pause.quiesced=true` with
`drained=true`, and then `recovery.prepare` returned `ok=false`. The runner
checked `challenge` before saving the refusal and threw
`prepare.challenge is not a non-empty string`, so the actual gate reason was
masked. No production source, artifact or tuple changed; the live service digest
stayed `fe79ebf3151c4a3fdb132d6b3193fca2`.

The checkpoint now captures a safe refusal before any challenge access: payload
`failure{code,reason}`, `missingEvidence`, the collector's typed
`evidenceMissing`, the allowlisted evidence summary, the runtime
`appName/appVersion/platform/arch`, and the per-call
snapshot/permission/ask/reply read counts. `prepare.ok=false` ends with the
actual code (and typed missing reason when present) instead of a null-nonce
error. Probe logs record only `failure.code` and the typed missing reason; raw
RPC input/output, nonce, terms, goal, business text and raw host errors stay
out.

A delegates-to-actual `source.observation.read` wrapper also records at most two
current snapshot metadata summaries per recovery call (kind/reason,
requested/snapshot session, real directory, contract, boot, incarnation,
revision, inbox cursor/ordinal, observedAt, execution facts, coverage,
`formsCount`, `retryPresent`, `inboxCount`). It returns the real evidence
unchanged, keeps no baseline and changes no S1/S2 decoder or gate. The runner
reports the summaries only when the evidence reason can discriminate
`snapshot-mismatch`; otherwise the single safe evidence summary and read counts
are enough.

### Confirmed runtime identity (H1)

The second real candidate W1 run is also a **failed run, not a pass**; its
diagnostic report is `/tmp/opencode/watch64-W1-diagnostic-report.K44oVt.json`.
It shows the actual runtime `appName='cli'`, version
`2.3.0-watchdog-lifecycle.1`, platform `linux`, arch `x64`; view and prepare
report `portAvailable=false`, zero snapshot/permission/ask/reply reads, and
prepare `E_WATCH_UNSUPPORTED`, while the pause itself remained a real
`quiesced=true` / `drained=true`. The isolated server (pid 3819758 / port 42311)
was SIGTERM-stopped with the port closed, the live service digest stayed
`fe79ebf3151c4a3fdb132d6b3193fca2`, and the scratch
`/tmp/opencode/opencode/watchdog-64-watch-vV5n6R` was retained.

**H1 is confirmed**: the candidate host reports appName `cli`, while the earlier
candidate gate assumed the `opencode` brand. The parent fixed its owned source
gate in `efa6355` (`src/watch/recovery-evidence-port.ts`) to require the exact
four-part appName/version/platform/arch identity, with no hardcoded brand, no
alias/normalization and no runtime echo. This corrects the gate assumption; it
does not weaken the gate, and the production whitelist remains empty. The W1
literal is now statically `cli/2.3.0-watchdog-lifecycle.1/linux/x64`.

### Passing W1 control-only candidate run

The parent reran the corrected identity against the same frozen artifact:

- report: `/tmp/opencode/watch64-W1-cli-report.9heCUl.json`;
- scratch: `/tmp/opencode/opencode/watchdog-64-watch-VeMVzj` (retained);
- `ok=true`, exit 0, **77 checks / 0 failed / 6 verified claims**;
- actual runtime: `cli/2.3.0-watchdog-lifecycle.1/linux/x64`;
- PID 3828317 / port 34439 stopped after SIGTERM, port closed;
- live registry digest remained `fe79ebf3151c4a3fdb132d6b3193fca2`.

The actual module composition reached a stored, drained, closed quiescence
proof, then ordinary same-activation prepare/confirm advanced generation 1→2
and version exactly +1 with unchanged identity/target/attempts. Each view,
prepare and confirm used two fresh snapshots plus two permission and two ask
reads. In this idle/empty-wait case A/B fences were stable and scope/read ports
worked; the old finalizer refused with “the task binding changed before proof”.
Observer facts were null/unknown at confirm, the delivery wrapper counted zero,
inbox cursor/ordinal stayed unchanged and no nonce appeared in probe/server logs.

This resolves H2/H3 only for the **not-started, idle, zero-attempt, empty-wait**
W1 path. It does not verify running-session stop, pending/clear waits, non-empty
asks, retries or subscriber counts. The two earlier failed reports remain
failed evidence and are not relabelled. Production observation whitelist is
still empty; this private composition is not production-entry acceptance.

The pure composition test requires the runtime SQLite gate (Bun 1.4.4 / SQLite
>= 3.51.3); under older Bun it skips rather than lowering the gate. W1 does not
cover real running-session pause/quiescence, permission/form pending-clear
(separate W2 probe), real ask/reply actions, revoke-pending, scope/boot negative
variants, retry, execution states, blocked-init abort, subscriber count or
production recovery.

## W2 real wait pending/clear probe

`scripts/research/watchdog-64/run-wait-probe.ts` is a separate opt-in W2 runner.
It reuses the W1 private plugin and actual modules, the candidate evidence
factory and `watchRecoveryRpc`, and creates waits only through the frozen public
HTTP routes above. It never writes the host database, mutates plugin storage,
prompts, generates, interrupts, steers or calls a model.

Each case gets a fresh scratch session and an ordinary alert task with a real
same-activation pause and a real `quiesced`/`drained` TaskStopReport:

1. **permission pending before prepare**: PATCH the session with an ask rule for
   `watchdog64.wait-probe`, POST the permission request, then verify list/get
   contain it. View and prepare report `permission-pending`, no challenge, and
   the task keeps the same version/generation/attempts and stays paused. Reply
   `reject`, verify the list clears, then a new view/prepare/confirm succeeds.
2. **form pending before prepare**: POST a synthetic one-string-field form. View
   and prepare report `forms-pending`; reply clears it and a new prepare/confirm
   succeeds. A second fresh task uses DELETE cancel and succeeds the same way.
3. **permission pending before confirm**: prepare keeps the challenge only in
   the runner's memory. Creating the pending permission makes confirm fail with
   `permission-pending`; the read-only inspection shows the challenge is still
   unconsumed and the task binding is unchanged. Reply `once`, verify the list
   clears, re-prepare (new nonce) and confirm; the inspection then shows the
   challenge consumed and generation +1.
4. **form pending before confirm**: the same flow with a real public form.
   Confirm fails with `forms-pending`, the prepared challenge stays unconsumed,
   the task stays paused with the same binding/budget, and after reply clears
   the form a new prepare/confirm consumes only the new challenge and advances
   generation +1.

The prepare-stage cases also inspect the actual ledger after the failed
prepare: no challenge exists (`pendingReview=false`), not merely a null field in
the RPC response. A failed pending prepare must have `facts.ok=false`; the typed
reason alone is not treated as the failure proof.

The new private `inspect` RPC opens a short-lived own read-only SQLite
connection to the watch ledger with a 500 ms busy timeout. It selects only
`expires_at` and `new_owner_activation` for an unconsumed recovery challenge,
returns `pendingReview`, whether that owner is this instance, and the safe task
binding/attempt count, then closes the connection in `finally`. It never returns
the nonce, terms, goal or raw rows and never reads the host session database.
When the inspection is unavailable, `pendingReview` is **null**, never a
synthesized `false`; the runner fails the relevant check instead of treating an
unknown as a cleared challenge.

Every recovery call records the two actual S1 snapshot summaries (kind/reason,
session, real directory, contract, boot, incarnation, revision, inbox
cursor/ordinal, observedAt, execution, coverage, `formsCount`, `retryPresent`,
`inboxCount`). The runner records the actual revision/ordinal values around each
pending and clear and does not claim which permission/form events advance them.
Each actual recovery call is pinned to two snapshots, two permission rounds and
two ask rounds; a call with fewer reads is not counted as a completed matrix.
`deliverySends` stays 0 and every call must have two **available** snapshots
with an empty inbox item list; an unknown or missing snapshot fails the check
instead of vacuously passing as empty. A legitimate journal ordinal advance is
recorded as observed evidence, not as a queued model message. Recovery retries
are bounded to one real stale retry; `staleRetries` is a fact, and an
attempt-0 success adds no failed retry check.

Every prepare nonce is kept only in a harness-memory set. After the scenarios,
the probe log, server log and the serialized report are checked for each nonce
literal; the checks carry only a boolean. If the report serialization ever
contained a nonce it is replaced with `[REDACTED]` before stdout and the run is
marked failed. Terms, goal, bodies and credentials are not logged. A non-JSON
host response raises a generic `invalid JSON` error without echoing a body
excerpt.

Run only after parent authorization:

```sh
TMPDIR=/tmp/opencode WATCH64_PROBE_CONFIRM=1 \
  bun scripts/research/watchdog-64/run-wait-probe.ts
```

The parent integrated the W2 runner and fixes, then verified 98 targeted tests
(646 expectations), typecheck and diff checks before the real candidate run.
The payload/path and offline composition tests use the fake host transport;
the following separate run uses the actual frozen host's public HTTP routes.

### Passing W2 pending/clear candidate run

- report: `/tmp/opencode/watch64-W2-report.GRSilb.json`;
- scratch: `/tmp/opencode/opencode/watchdog-64-wait-vpRuEy` (retained);
- source checkpoint: `4a5d3de`, including schema 14 and child-resume modules;
- runtime: `cli/2.3.0-watchdog-lifecycle.1/linux/x64`;
- `ok=true`, exit 0, **178 checks / 0 failed / 6 verified claims**;
- all five planned scenarios executed and completed, with zero stale retries;
- PID 3875086 / port 45393 stopped after SIGTERM, port closed;
- live registry digest remained `fe79ebf3151c4a3fdb132d6b3193fca2`.

Permission pending blocked prepare, and form pending blocked prepare on both
reply-clear and cancel-clear paths. Read-only ledger inspection found no
challenge after each refused prepare. Separate permission-before-confirm and
form-before-confirm cases refused without consuming the prepared challenge or
changing the paused binding/budget. Clearing the public wait and performing a
new prepare/confirm consumed the new review and advanced generation 1→2 and
version 2→3. All five tasks remained not-started with zero attempts.

Every one of the 20 recovery calls read two available snapshots, two permission
rounds and two ask rounds. Snapshot inboxes were empty, delivery count was zero,
and nonce literal scans passed for probe log, server log and report. The observed
form reply/cancel cases reached revision 2; permission-clear cases remained at
revision 0 with inbox cursor 2 and ordinal 1. These are observations of this run,
not general claims about which event types always advance a journal field.

The coverage claims separate permission-confirm and form-confirm proofs.
`realHostHttpWaits=true` alone is not completion evidence; the executed matrix
and checks above provide that evidence. This remains an actual-host/actual-module
**private composition**, not production-entry or tuple acceptance. W2 does not
cover running-session stop, peer ask/reply actions, the full field-type matrix,
permission `save`/`always`, scope/boot negatives, retry/execution/blocked-init/
subscriber counts or production support. Production observation whitelist
remains empty.

## W3 private child delegation probe

`scripts/research/watchdog-64/run-child-probe.ts` is a separate opt-in W3
runner. It uses the actual frozen host and the actual watch modules through the
private plugin, with only the source literal
`cli/2.3.0-watchdog-lifecycle.1/linux/x64` as the candidate identity. It never
prompts, generates, interrupts, steers or starts a model turn.

The runner:

1. creates a root parent session and enrolls an ordinary self-target alert task
   (the parent stays active; it is never paused or regenerated);
2. creates a real one-hop child with `POST /api/session { parentID }` and reads
   the child's `parentID` back from the public session info;
3. calls the actual `watchDelegationRpc` for a controlled source grant
   (prepare → confirm), keeping the nonce only in harness memory;
4. enrolls the child through the actual `watch.delegate`; delegation does not
   wake or prompt the child;
5. pauses the child task through the actual control path and requires the actual
   `TaskStopReport` to be stored, drained, not timed out and quiesced;
6. calls the actual `watchRecoveryRpc` with branch `child-rebind`, caller
   parent, parentTaskID/childTaskID and `expectedParentVersion`, using the
   candidate S2 fresh collector and the same-owner paused alert
   `resume-monitoring` intent;
7. prepares and confirms the child rebind, then checks the child's new active
   generation exactly +1 and version exactly +1, zero attempts, the old
   finalizer refusal, observer null/unknown, the parent task and source grant
   unchanged, one child in the parent view, zero delivery sends and empty
   parent/child inbox items.

The private RPC adds strict `delegation` (view/prepare/confirm/revoke),
`delegate`, `childRecovery` and `inspectChild` methods. They call the actual
`watchDelegationRpc`/`watchDelegationViewRpc`, `watch.delegate` and
`watchRecoveryRpc`; the caller identity and parent/child IDs come from the RPC
input but every authority/gate check is the actual service/ledger check. The
delegation and child-recovery previews return a nonce only from prepare; view
and confirm return null. The private `show`/`inspect` path is not used to read a
delegated child, because the actual view redacts it for the parent.

`inspectChild` first requires the actual delegation view to be `ok`, to name
the requested parent task, and to contain an entry for the requested child. A
wrong caller or a foreign parent task is rejected **before any ledger query**
with `inspection.available=false`/`binding.available=false` and no view, child,
source-grant id or pending bit. A legitimately visible parent whose source was
revoked still sees its own child entry and safe binding; visibility requires the
child entry, not `authorized=true`.

After that visibility gate it opens its own short-lived read-only SQLite
connections to the watch ledger (500 ms busy timeout, closed in `finally`). It
reads the unconsumed `watch_delegated_recovery_challenges` row and the child
task's `watch_state/task_state/version/generation/attempts_used`, plus the
actual delegation view. It returns parent/source/child bindings, intent and the
stored host ordinal/revision; never the nonce, terms, goal or raw rows. An
unavailable read leaves `pendingReview` null, not false. The child task itself
is read from the delegation view, not from `show`.

The minimal child chain must have exactly three actual calls (view, prepare,
confirm), each with two available snapshots, two permission rounds and two ask
rounds; every snapshot must name the actual child session and have an empty
inbox item list. An early failure with fewer calls is not a vacuous pass. The
runner records the actual revision/ordinal and inbox counts. Every delegation
and child-recovery prepare nonce is kept in an in-memory set and scanned
literally in the probe log, server log and serialized report; accidental report
output is redacted and marked failed. Delegation prepare/confirm ok and typed
failure facts are captured before any nonce access, so a refusal keeps its code
in the report. View and confirm are explicitly checked to carry no nonce. Task
pause uses the actual closed/drained/timeout facts; unknown cannot become
quiesced.

The parent and source are compared as full **safe projections** before/after:
the parent task projection covers task identity, version, generation, watch and
task state and attempts; the grant projection covers grant/parent bindings,
mode, state, version, generation, target and both scope fields. This is not a
whole-database-row comparison.

Run only after parent authorization:

```sh
TMPDIR=/tmp/opencode WATCH64_PROBE_CONFIRM=1 \
  bun scripts/research/watchdog-64/run-child-probe.ts
```

The offline payload and actual-module composition tests use the fake host
transport. Negative fixtures include a non-direct child row, wrong callers,
stale parent versions, inspection visibility and a real source revoke. These
negative fixtures are not relabelled as real-host scenarios.

### Passing W3 child-rebind candidate run

> **Time range:** this run predates the current alert transfer-only
> wait-ownership gate. It is historical evidence for the frozen artifact and is
> not a statement that the current source still passes the same alert
> ownership-transfer probe. The raw report and counts below are unchanged.

The parent integrated W3 at `e65b767` (including S4b, before the subsequent
pause-retry race fix), ran 104 targeted tests / 734 expectations plus clean
typecheck and diff checks, then executed the frozen candidate:

- report: `/tmp/opencode/watch64-W3-report.EeqdKS.json`;
- scratch: `/tmp/opencode/opencode/watchdog-64-child-1S01Ik` (retained);
- runtime: `cli/2.3.0-watchdog-lifecycle.1/linux/x64`;
- `ok=true`, exit 0, **96 checks / 0 failed / 6 verified claims**;
- PID 3937649 / port 36655 stopped after SIGTERM, port closed;
- live registry digest remained `fe79ebf3151c4a3fdb132d6b3193fca2`.

The public create/readback confirmed a real one-hop child. Controlled source
grant prepare/confirm and actual delegation created the child task without a
turn. Actual child pause reached stored/drained/quiesced with no timeout; the
child-rebind prepare/confirm advanced generation 1→2 and paused version 2→3,
with attempts still zero. The old finalizer refused and synchronous observer
facts were null/unknown. Parent task and source grant safe projections were
unchanged; the parent stayed active at generation/version 1.

All three recovery calls used two available snapshots naming the actual child,
two permission rounds and two ask rounds. Both public inboxes were empty,
delivery count was zero, and nonce literal scans passed for probe log, server
log and report. View/confirm returned no nonce; inspection changed from pending
to consumed after the successful confirm.

This remains an actual-host/actual-module **private composition** with an idle,
not-started, zero-attempt child. W3 does not cover parent cascade/S4b, limited
correction, cross-owner transfer, sibling child matrices, running-child stop,
child permission/form pending or production-entry/tuple support. The
production observation tuple list remains empty.

## W4 private parent-cascade probe

`scripts/research/watchdog-64/run-cascade-probe.ts` is a separate opt-in W4
runner. It uses the actual frozen host and actual watch modules through the
private plugin, with the same source literal
`cli/2.3.0-watchdog-lifecycle.1/linux/x64`. It never prompts, generates,
interrupts, steers or starts a model turn.

The positive chain:

1. a root parent session and self-enrolled active alert task;
2. two real one-hop children via `POST /api/session { parentID }`, read back
   through the public session info;
3. two controlled source grants through the actual `watchDelegationRpc`
   prepare/confirm, then two actual `watch.delegate` enrollments;
4. actual control pauses for child A, child B and the parent, each with a real
   stored/drained/not-timed-out/quiesced `TaskStopReport`; children are paused
   while the parent is still active so the actual delegation view remains
   authorized;
5. actual `watchRecoveryRpc` **parent-cascade** view/prepare/confirm with the
   parent paused, alert, same-owner `resume-monitoring`, the correct expected
   parent version and the candidate fresh collector;
6. the parent returns active with generation exactly +1 and version exactly +1;
   both non-terminal children stay paused with version +1 and unchanged owner
   and generation; all reviewed source grants are revoked with version +1; no
   new derived grant is claimed for alert children (the limited derived-grant
   path is a backend fixture, not this real slice);
7. the parent cascade audit records `intent=resume-monitoring`, the old/new
   owner/generation/versions and the real parent host inbox ordinal; the old
   parent finalizer refuses and the parent observer is null/unknown;
8. a fresh controlled source grant to A only (no inheritance), then an actual
   child-rebind prepare/confirm: A becomes active with generation +1 and
   version +1, while B keeps its paused binding and budget and the parent and
   A source are unchanged by the child rebind;
9. a real control pause retry on already-paused B produces an actual report and
   clears the cascade retirement; the parent's new source grant to B is then
   refused by the new child duty fence before a challenge or any pending grant.

The private RPC adds `cascadeRecovery` (strict view/prepare/confirm, actual
`watchRecoveryRpc`) and `inspectCascade`. `inspectCascade` first requires the
actual delegation view to be `ok` and to name the requested parent with a
non-empty child set; a wrong caller or foreign parent is rejected **before any
ledger query**. It then opens its own short-lived read-only SQLite connections
(500 ms busy timeout, closed in `finally`) and reads only safe metadata:
the latest parent-cascade audit intent/old-new owner/generation/versions, the
target, scope, mode and real host ordinal/revision; the audit-child old/new
binding/version and source/derived grant metadata; current source grant states;
and the current child task binding (owner activation, state, version,
generation, attempts). It never returns the nonce, terms, digest, goal or raw
rows and is not an authorization entry; clients cannot supply a stop proof,
consumed flag, force or consent. A wrong caller or foreign parent is rejected
before SQL with `available=false`, null view/audit and no children/grants or
child binding. On a visible parent the response carries an explicit
`available` flag, so an audit read failure is not confused with an absent audit
or an empty grant set.

The old reviewed source grants are matched by grant id: each before grant is
non-null, the post-cascade grant has the same target and a revoked state with
version exactly +1, and no source remains granted before the separate A
re-grant. The fresh A grant records its generation, target, alert mode and
scope; the child-rebind review names that same grant id/version, and a full safe
grant projection comparison before/after the child rebind shows A's source was
not changed by the rebind. The parent safe task projection is compared the same
way; these are safe projections, not whole database rows.

Every actual recovery call is pinned to the intended target session — the parent
for cascade view/prepare/confirm and child A for its rebind prepare/confirm —
with two available snapshots whose `sessionID` and `requestedSessionID` match
that target, two permission rounds, two ask rounds and an empty inbox item list.
The parent baseline is never substituted for a child target. Actual delivery
count is zero, parent/A/B public inboxes are empty, and legitimate ordinal
advances are recorded rather than treated as queued messages. Delegation,
cascade and child-rebind prepare nonces stay in an in-memory set and are scanned
literally in the probe log, server log and serialized report; produced output is
redacted before stdout and marked failed if a nonce ever appears. Delegation
prepare/confirm ok and typed failure facts are captured before any nonce access,
and view/confirm are explicitly checked to carry no nonce.

Run only after parent authorization:

```sh
TMPDIR=/tmp/opencode WATCH64_PROBE_CONFIRM=1 \
  bun scripts/research/watchdog-64/run-cascade-probe.ts
```

Offline payload and actual-module composition tests use the fake host
transport. The parent then integrated the stop-duty race fixes and W4 at
`bd349e6`, froze all write lanes, and ran the complete suite: **1,115 pass /
0 fail / 5,709 expectations across 95 files**, with typecheck and diff checks
clean, before the separate real run below.

### Passing W4 parent-cascade candidate run

> **Time range:** this run predates the current alert transfer-only
> wait-ownership gate. It is historical evidence for the frozen artifact and is
> not a statement that the current source still passes the same alert
> ownership-transfer probe. The raw report and counts below are unchanged.

- report: `/tmp/opencode/watch64-W4-report.abCl64.json`;
- scratch: `/tmp/opencode/opencode/watchdog-64-cascade-uv3nkO` (retained);
- runtime: `cli/2.3.0-watchdog-lifecycle.1/linux/x64`;
- `ok=true`, exit 0, **165 checks / 0 failed / 7 verified claims**;
- `coverage.complete=true`, with all three planned phases completed;
- PID 3978293 / port 35755 stopped after SIGTERM, port closed;
- live registry digest remained `fe79ebf3151c4a3fdb132d6b3193fca2`.

Two public one-hop children and controlled source grants were created without
a turn. Child A, child B and parent pauses each produced actual stored, drained,
closed quiescence without timeout. Parent cascade advanced parent generation
1→2 and version 2→3 to active; both children stayed paused at generation 1,
version 3 and zero attempts. Both exact old source IDs were revoked from
version 1→2, with no active source inherited. The audit bound the same activation
and recorded the actual parent inbox ordinal 1; the old finalizer refused and
observer facts were null/unknown.

A separately reviewed generation-2 source grant to A enabled only A's
child-rebind: A reached generation 2/version 4/active, B stayed generation
1/version 3/paused, and parent and new A-source safe projections were unchanged.
A subsequent real pause retry on B produced another actual stop report and
made the parent's B-source prepare return `E_WATCH_UNSUPPORTED`, without
challenge or new grant.

The five recovery calls each used two available snapshots for the correct
target, two permission rounds and two ask rounds. Parent/A/B inboxes were empty,
delivery count was zero, and nonce literal scans passed for both logs and the
report. All required claim checks were present; a missing required check would
fail the final completeness gate rather than leave `ok=true`.

This remains an actual-host/actual-module **private composition** of idle,
not-started, zero-attempt tasks. W4 does not claim the real held stop race
(the B duty/grant fence was sequential), limited derived-grant revocation,
cross-owner transfer, grandchild recursion or broader sibling matrices,
running-session stop, child permission/form pending, production-entry/tuple
support or full #64 recovery. Production observation tuples remain empty.

## W5 real-turn running probe

`scripts/research/watchdog-64/run-running-probe.ts` is the fifth opt-in runner.
It uses the same frozen artifact, the same private actual-host/actual-modules
watch composition, and the committed scripted stub provider
(`scripts/harness/stub`) as a deterministic local model: no remote endpoint, no
provider account and no credential. The harness starts the ordinary target
turns. The watchdog's open/read/enroll/pause/end operations do not start, steer
or interrupt a turn; an eligible authorized correction can start a new target
turn through the host's `queue` delivery only, and W5 measures exactly that.

The probe needs a Bun whose embedded SQLite is at least 3.51.3 for the ledger.
The system Bun 1.3.13 ships SQLite 3.51.2 and is not sufficient; this run used
Bun 1.4.4 with SQLite 3.53.4, downloaded into `/tmp/opencode` (outside the repo
and `node_modules`). The runner revalidated the artifact path, SHA-256
`2cf91390578f758cb767e29a55dbfea5506d79c9d1f8053a7c94bec8bae8b203` and
`opencode v2.3.0-watchdog-lifecycle.1` before boot.

```sh
TMPDIR=/tmp/opencode WATCH64_PROBE_CONFIRM=1   /tmp/opencode/bun-1.4.4/bun-linux-x64/bun   scripts/research/watchdog-64/run-running-probe.ts
```

### Measured outcomes

- **A held business turn survives supervision pause.** A real stub turn is held
  in flight; the watchdog observation reports the target running. A real pause
  writes a stored/drained/not-timed-out/quiesced TaskStopReport and a ledger
  stop record bound to task, generation and this activation. The business turn
  is still held after the pause, the session has no terminal outcome, no
  watchdog prompt was added, and the correction delivery count is zero. A
  resume-monitoring prepare is then refused with the actual host evidence
  `execution-not-idle`, with no challenge and no generation change. Releasing
  the stub response lets the same turn finish normally; the pause and its proof
  remain. **Measured:** the watcher pause does not interrupt or wait for the
  target business turn.
- **A timeout is not a quiescence proof.** A fault-controlled private wrapper
  parks a real `CorrectionDeliveryPort.send` *before* its real host port call
  (the report labels this injected). The pause's bounded drain times out:
  `drained=false`, `timedOut=true`, `quiesced=false`, the ledger stop record
  stays `stopping`, the attempt stays `sending`, and recovery prepare gets no
  challenge. The actual port-call counter does not advance while the wrapper is
  parked (measured 0), and after release it advances exactly once. Releasing the
  wrapper records the real accepted admission; because acceptance is not a
  receipt the attempt remains open. The target's real correction turn receives
  a `task-paused` receipt refusal. The probe then reads the authoritative
  snapshot `open` flag (the domain `isCorrectionAttemptOpen` projection), and
  only when `open=false`, no permit was issued and the refusal is recorded does
  a paused retry write `quiesced`. **Measured:** a real tracked send timeout is
  not proof, and an open attempt is never counted closed.
- **Fresh real bounded correction reaches the cap.** A fresh task with a real
  `begin` report and a real `limited-correction` grant runs three real scripted
  correction turns (receipt, permit, progress). `attempts.used` reaches 3/3,
  exactly three correction prompts and three actual delivery-port calls occur,
  no fourth attempt appears after the observation and idle windows, and the
  view reports `attempt-limit`. Nothing is replayed. **Measured.** The progress
  text and `harness-stub-result-*` reference are scripted stub values recorded
  through the real host/tool protocol; the ledger records recovery, but this
  does not prove a real business step or side effect.
- **Post-resume correction is a real check, not a pass by construction.** After
  a real recovery confirm, W5 compares the persisted granted correction grant
  generation with the recovered task generation, then waits a measured bounded
  window for a real second reservation/send/receipt/recovery. It can pass only
  when the task identity, next generation, next ordinal, real send, continue
  permit, recovery and no-replay facts all hold. In this artifact it did not
  occur; the run records a blocker (below), not a success.
- **States are observed, not assumed.** The ledger/view phases, the injected
  send's `sending`/timeout/`accepted`/`receipted` sequence, the host execution
  state, the watcher stop state and the view's 3/3 limit are recorded as facts.
  `retryPresent` is observed as false; no provider failure was induced.
- **A real child permission and form pending block unsafe resume, not the
  pause.** A real child session runs a `shell` turn that raises a configured
  `ask` permission, and another child session runs a `question` turn that opens
  a real form. Pausing each task leaves the watch paused while the business turn
  is still running and the request still pending. Fresh recovery prepare is
  refused with `permission-pending` for the permission case and with
  `execution-not-idle` for the form case; the real running turn precedes the
  form check in the collector, so this run did **not** observe `forms-pending`.
  There is no challenge and no generation change. Clearing the permission/form
  does not clear the pause. The watcher's quiescence proof is the executor's
  own; it is not presented as a claim that the business wait ended.
- **Isolation.** The live registry digest stayed
  `de70de84742f9f7b5a82a6299ace0377` before and after; the scratch instance
  stopped after SIGTERM (pid 1944625, port 35613) with its port closed. The
  report records the stub as stopped only after `stop()` resolved
  (`attempted=true, stopped=true`); clearing the handle is not evidence.

### What is still synthetic, injected or a fixture

- The model is the repository's scripted local stub, not a real provider.
- The private research entry exposes a minimal `peers` tool for `report` and
  `receipt` only; it is not the production entry and does not expose grant,
  manual correction, transfer or resume.
- Scenario B's delay is injected in a private wrapper around the real
  `CorrectionDeliveryPort.send`. It is not a slow host adapter, and the held
  provider response in A is never treated as an executor in-flight call.
- The correction observation/window policy uses a private research timing
  fixture (1.2 s/60 s) because the production config enforces a five-minute
  minimum. The three-attempt cap and every safety gate are unchanged; production
  defaults are untouched.
- `W5_CORRECTION_TUPLE` is passed only to the source-level candidate gate in the
  private entry. Production `VERIFIED_APP_TUPLES` and
  `VERIFIED_OBSERVATION_TUPLES` remain unchanged.

### Blocked: post-resume correction did not re-baseline in the measured wait

The run is **blocked, not green**. The real recovery prepare/confirm succeeded:
generation advanced 1→2, the persisted grant is `granted` with generation 2 and
mode `limited-correction`, the task is active and cumulative attempts stayed at
1. **Measured for 20 s:** no second correction attempt appeared, the delivery
count stayed 1 and the correction prompt count stayed 1. The last observed
sample was:

```
state=unknown, trusted=false, waitsPartial=true,
reason="session predates continuous observation; event-only wait sources incomplete"
```

The measured wait is not a claim of “forever”. Source inspection explains why
the observed failure is expected to persist:

- `src/watch/observe.ts:194` — `clearSessionFacts` sets `lifecycleCovered=false`.
- `src/watch/observe.ts:209-219` — `resetTargetFacts`, called on an
  owner/generation change, clears it again.
- `src/watch/observe.ts:1396-1414` — `fenceTask` (pause) also calls it.
- `src/watch/observe.ts:260-275` — `session.created` restores coverage only for
  a session ID absent from `everSeenSessions`; the recovered session's ID was
  already seen and the host emits no second creation.
- `src/watch/observe.ts:926-930` — with coverage false, `observe()` returns
  untrusted `unknown`.
- `src/watch/observe.ts:112-127` — the observer deps carry no session
  observation port, so the typed recovery evidence is not fed back to restore a
  baseline.

The **same-observer** condition is measured. A **new observer instance** starting
after recovery is **not measured** here; source suggests it is blocked too
because the existing session has no creation event after that observer starts.
That case is listed under not covered and is not claimed as measured. The
covered case remains a session created after the observer started and never
regenerated; that is the fresh-task correction lane above.

The probe does not synthesize coverage, whitelist the gate or mark the
post-resume claim passed. Report:
`/tmp/opencode/opencode/watch64-W5-report.5b65a0.json`
(`ok=false`, `blocked=true`, 151 checks / 150 green / 1 blocked;
7 of 8 claims verified, 1 blocked). That report is the measured run from before
the final offline verdict-boundary and last-sample wording hardening; the real
host was not rerun for those pure changes, so its historical JSON retains the
earlier wording and these counts/path are not a new run.

### Not covered by W5

- A new observer instance starting after recovery for an existing session: not
  instantiated or measured; source inference only.
- The real held-stop race, limited derived-grant revoke, cross-owner host paths,
  grandchild/sibling matrices and restart/迁移 transfers remain unproven here.
- Provider retry and execution `starting`/`suspended` states: no provider
  failure or stream retry was induced.
- A genuinely slow host adapter call held across pause; B's hold is injected.
- A stale-generation receipt crossing a real recovery: the recovery gate
  requires no open attempt, so an unreceipted attempt cannot legitimately cross
  a generation change.
- `transfer-only` owner-change semantics: W5 uses only same-activation
  `resume-monitoring`; the current active/paused preservation is under
  independent spec review and is not claimed either way.
- Production entry, production tuple/whitelist support and full #64 recovery.

## W6 evidence-race probe: permission after the second empty read

`scripts/research/watchdog-64/run-evidence-race-probe.ts` is a separate opt-in
security probe. It calls the real `collectRecoveryEvidence` through the private
actual-host/actual-modules composition on an idle real session, with no model,
no prompt, no grant, no correction and no credential. It adds one fault-
controlled barrier to the private permission-read wrapper: after the real
second empty `permissions.list` read returns and before the collector's asks B
and snapshot B, the collector pauses.

```sh
TMPDIR=/tmp/opencode WATCH64_PROBE_CONFIRM=1 WATCH64_KEEP_SCRATCH=1   /tmp/opencode/bun-1.4.4/bun-linux-x64/bun   scripts/research/watchdog-64/run-evidence-race-probe.ts
```

While paused, the probe creates a real pending permission through the public
session permission API: the session ruleset is set to `ask`, the creation
returns `effect=ask`, and the public list shows the request. The barrier is
then released and the collector finishes with its original two permission
reads. The host permission list still contains the request afterwards.

**Measured negative finding** (report:
`/tmp/opencode/opencode/watch64-W6-evidence-race-report.cc8d30.json`):

- baseline: `kind=stable`, `executionState=idle`, two permission reads, two
  snapshot reads, no permission;
- barrier: `reached=true`, `reads=2`, `secondEmpty=true`, still held before
  release;
- created permission: `effect=ask`, listed before and after release;
- collector result after release: `kind=stable`, `reason=null`, `revision=0`,
  `executionState=idle`, two permission reads, two snapshot reads;
- permission still pending after the collector returned;
- verdict: `stable-while-pending`; `securityGap=reproduced`;
  `reliabilityClaim=false`.

The report has **34 checks / 33 green / 1 failed**: the failed check is the
intended `race.noFalseStable`; the setup checks are green. This is a negative
security result, not a reliability pass: old observation contract v1 says
“stable” based on the two permission rounds being empty, not on a permission
snapshot at the final instant. The result does not by itself claim how often
the interleaving occurs or anything about another process.

The report above was produced before the final check-naming/scope wording
change and was not rerun, so its JSON retains the old check name
`log.noPermissionResource`. That historical check only looked for the action
string in the private probe log; it did not check the server log or permission
resources. The current runner names the same check `log.noPermissionAction`
and continues to cover only the private probe log.

Measured versus inferred: the barrier, public permission creation, final
permission list, evidence kind/reason/revision and execution state are measured;
the security implication is inferred from this one interleaving. A two-server
shared-scratch-DB case and a permission created by a real tool call were not
attempted. The live registry digest stayed
`de70de84742f9f7b5a82a6299ace0377`; the artifact SHA-256 stayed
`2cf91390578f758cb767e29a55dbfea5506d79c9d1f8053a7c94bec8bae8b203`; the
instance (pid 1952816, port 36093) stopped after SIGTERM with the port closed.

## W7 permission-at-admission probe

`scripts/research/watchdog-64/run-admission-probe.ts` is a separate opt-in
candidate probe. It uses the real host, the private actual-host/actual-modules
watch composition, the committed local stub for one real business turn, and the
private `deliveryControl` hold. The hold is injected **before** the real
`CorrectionDeliveryPort.send`; it is not a measured slow host call.

```sh
TMPDIR=/tmp/opencode WATCH64_PROBE_CONFIRM=1 WATCH64_KEEP_SCRATCH=1   /tmp/opencode/bun-1.4.4/bun-linux-x64/bun   scripts/research/watchdog-64/run-admission-probe.ts
```

The sequence is fixed:

1. the target reports `begin` through the real stub turn and receives a
   limited-correction grant through the controlled RPC;
2. the private delivery wrapper parks the executor after its real claim, with
   `attempt=sending`, `actualPortCalls=0`, `hostExecution=idle`, and a real held
   grant snapshot;
3. the probe sets an `ask` rule and creates a real pending permission through
   the public session permission API for the same idle target;
4. no pause and no grant change happen; the wrapper is released;
5. the probe records the real port call, the target admission evidence
   (`acceptedAt` and/or a task-matching correction prompt; generic `running` is
   background only), the later permission list, the receipt permit and the
   ledger-recorded recovery with a scripted progress text and synthetic
   `harness-stub-result-*` reference; that reference is recorded through the
   real host/tool protocol but does **not** prove a real business step or side
   effect;
6. cleanup pauses the watcher **before** rejecting the permission. The
   permission is cleared only when the real `pauseAndAwait` report confirms
   `paused` **and** `quiesced=true`; otherwise it remains pending and the
   isolated host is stopped.

**Measured negative finding** (report:
`/tmp/opencode/opencode/watch64-W7-admission-report.15a8c4.json`):

- held: `attempt=sending`, actual port calls `0`, wrapper entries `1`, host
  execution `idle`, grant `granted` version 1/generation 1;
- permission: public creation returned `effect=ask`; the same ID was pending in
  the real list before release;
- observer: during the 5 s best-effort wait the observer produced no sample
  (`observation=null`, `sawPermissionWait=false`); this is recorded separately
  and is **not** claimed as observed waiting;
- released: real port call `1` after 64 ms, permission still pending at that
  sample;
- admission/turn: `acceptedAt` was present, the correction prompt matched the
  target task, the host execution was `running` as background, and the attempt
  was sampled as `recovered`; the same permission ID was still pending in the
  real list after the observed admission. The receipt had `permitAt`, and the
  ledger recorded recovery at `recoveredAt` after a scripted progress report
  with a synthetic `harness-stub-result-...` reference; recovery is
  ledger-recorded, not proof of a real business step;
- permission was pending before release, after the observed admission and after
  recovery; exactly one attempt;
- cleanup: watcher paused first (`cleanup.paused=true`) with a real
  `pauseAndAwait` stop report `quiesced=true`; the permission was rejected only
  after that (`cleanup.permissionCleared=true`). A post-pause re-read showed
  `attempts.used=1` and actual port calls unchanged (`1`); the research run used
  a one-hour post-attempt cooldown, not a hard attempt cap of one;
  `oneAttemptObserved=true` is an observation, while the real cap remains 3;
- grant: a fresh post-release `turnState` read matched the held state/version/
  generation/mode and the task was active; the grant was not changed;
- verdict: `unsafe-admission-reproduced`; `noQueueWhilePending=false`;
  `reliabilityClaim=false`.

This is a **cross-time two-sample** finding, not an atomic admission-instant
measurement: the same permission ID was pending in the real list before release
and in the real list after the observed admission, and the probe did not call
`reply` or cleanup in between. “Pending at the exact admission instant” is an
inference from the candidate host's pending lifecycle and the probe's own
write control, not an atomic measurement.

The report has **41 checks / 40 green / 1 failed**: the failed check is the
intended `noQueueWhilePending`; all setup, barrier, admission-evidence,
one-attempt, grant, cleanup and isolation checks are green. Receipt, recovery
and permission-after-recovery are **recorded fields, not independent checks**;
they are not claimed as green checks. Unknown is never treated as refusal: only
an explicit `rejected` outcome with a ledger `rejectedAt` can be
`safe-refused`; an empty later permission sample is inconclusive, not a safe
pass. The receipt permit is recorded separately from ledger recovery; a permit
is not treated as recovery.

The tested tuple is `2.3.0-watchdog-lifecycle.1/linux/x64`. Production's allowed
correction tuple is `2.3.0-watchdog-location.1/linux/x64`; the report records
`matchesProductionTuple=false`. The original location artifact was not rebuilt
or substituted. The hold is injected; this does not prove a genuinely slow host
port, production entry behavior, or exactly-once admission. The pending
permission came from the public permission API, not a real tool call. The
research run used a one-hour post-attempt cooldown so cleanup could not trigger
a second attempt; it observed one attempt, but the real cap remains three. After
the measurement the runner paused and confirmed `quiesced` before clearing the
permission.

Isolation: live registry digest stayed
`de70de84742f9f7b5a82a6299ace0377`; artifact SHA-256 stayed
`2cf91390578f758cb767e29a55dbfea5506d79c9d1f8053a7c94bec8bae8b203`; the
instance (pid 2003144, port 42717) stopped after SIGTERM with the port closed;
the stub stopped; the permission was rejected; the scratch tree is retained
because the run is intentionally red.

Historical reports are retained. `watch64-W7-admission-report.0abcd3.json` had
grant `unchanged` checks that compared the held snapshot with the same object,
so they cannot be cited as a measured grant comparison; its before/after
pending-permission samples and host turn/receipt/recovery facts remain valid.
`e3a629.json` corrected unknown/grant but did not yet require a quiesced stop
or use the one-hour cooldown. The final measured run is `15a8c4.json` above.

## W8 recorded-permission metadata experiment (.3 candidate)

Status: an independent, opt-in W8 run against a separate `.3` permission
observation candidate passed for the **recorded** open/close metadata only. It
does not replace the W1–W7 artifact pin, add a production tuple or whitelist,
fix W6/W7, prove cross-process wake, or establish a clear/trusted recovery
baseline.

Candidate and frozen artifacts (checked before and after; both unchanged):

- candidate:
  `.host-source-permission-w5/packages/cli/dist-watchdog-lifecycle-permission-v3-w5/cli-linux-x64/bin/opencode`
  (absolute under the `watchdog-64-host-verification` worktree)
- version: `opencode v2.3.0-watchdog-lifecycle-permission.3`
- channel: `watchdog-lifecycle-permission3`
  (database filename `opencode-watchdog-lifecycle-permission3.db`)
- SHA-256:
  `d32a1fd3f4958e164fdc2d7038b074c0f07482fc01108f2f378d7f0aefd85cb4`
- frozen lifecycle negative:
  `.host-source/packages/cli/dist-watchdog-lifecycle-cf75a9a/cli-linux-x64/bin/opencode`,
  `opencode v2.3.0-watchdog-lifecycle.1`,
  SHA-256 `2cf91390578f758cb767e29a55dbfea5506d79c9d1f8053a7c94bec8bae8b203`

Each run uses a completely fresh scratch root with fresh HOME, TMPDIR and all four
XDG directories, the new channel database (never the `.1`/`.2` scratch), a
random loopback port and a random throwaway password. The runner checks the
candidate path/SHA-256/`--version`, the frozen path/SHA-256, and the live
`service.json` digest. It starts no stub and reads no credentials.

```sh
TMPDIR=/tmp/opencode WATCH64_PROBE_CONFIRM=1 \
  bun scripts/research/watchdog-64/permission-read-runner.ts
```

The experiment uses only the actual candidate `ctx.session.observePermissions`
through the private research RPC
`session-peers.watchdog-64.permission-read.v1` (`hello`, `open`, `drain`,
`close`) and the real public session/permission HTTP API. It never prompts,
generates, interrupts, grants, corrects, reads a credential or measures a model
request.

### Result

Report: `/tmp/opencode/opencode/watch64-W8-permission-read-report.a44122.json`
— `ok=true`, exit 0, **58 checks / 0 failed**, verdict
`verified-recorded-permission-metadata`, `green=true`, `recordedOnly=true`,
`claimsClear=false`.

The earlier report `bf7426` did observe the selected open/close events and the
three snapshots, but its fold was rebuilt from those two selected events. It did
not prove that no other stream events had been drained and discarded. The run
below records every drained event and folds that complete array; an extra
malformed, duplicate, barrier, gap, wrong-incarnation or extra valid event makes
it red. `bf7426` is retained as history, not as the complete-sequence evidence.

- Initial snapshot for a new idle Session at the requested directory:
  `state="unknown"`, `open=[]`, `cursor=1`,
  `coverage.unrecordedWriters="unknown"`, `coverage.stream="process"`.
  It is never labelled clear or trusted.
- With an `ask` rule in the Session, the public permission API created a real
  pending request (`effect="ask"`), and the host list showed the same request
  pending.
- The complete drained event array contains exactly two events. The first is
  `open` ordinal 1, wait key `ffa40f696c004d87bd51ae11b80feb33`; the second is
  `close` ordinal 2 with the same wait key. Both name the initial Session,
  boot `7da8e000-2ebf-4a45-a02e-f57570b0024a` and incarnation
  `129b709b-9341-4723-8857-44e6ef7807cd`. A second fresh snapshot was
  `state="pending"` with that same wait key and `cursor=2`.
- A third concurrent `open` was blocked as `too-many-handles`; the second handle
  then closed with `closed=true` and `closeConfirmed=true`.
- A public `reject` cleared the request from the host list. The final fresh
  snapshot was `state="unknown"`, `open=[]`, `cursor=3`. The fold over the full
  drained array reports `openKeys=[]`, `closedKeys=[<that key>]`,
  `nextOrdinal=3`, `issues=[]`, `state="unknown"`, `claimsClear=false`.
- The observation window is recorded explicitly: open drain, close drain and
  the final quiet drain all reported `watching`; the final quiet window ended
  after 315 ms with no new event (300 ms quiet budget, 2000 ms cap), the event
  count was 2, and the handle closed with status `closed`. This covers the
  snapshot through the final quiet drain **before close**; it is not a claim
  about events after close or in another process.
- Pending and final snapshots share the initial boot and incarnation; only the
  revision may change under the protocol. The pending cursor is exactly
  `open.ordinal + 1` and the final cursor exactly equals the fold's
  `nextOrdinal`, binding the sequence to that one boot/incarnation.
- After the server stopped, the actual scratch database showed exactly two
  journal rows (`open` ordinal 1, `close` ordinal 2) with equal wait key and
  owner. The journal table columns are exactly `session_id`, `ordinal`, `op`,
  `wait_key`, `owner`, `time_created`; the head is `session_id`, `ordinal`,
  `version`, `time_created`. The test action, the test resource and the request
  ID do not appear. The read path does not require `events.persist`.
- The frozen lifecycle negative answered `hello.portAvailable=false` and
  `open.blocked="unsupported"`; it was not modified.

### Isolation

The candidate (pid 2058711, port 36257) and the frozen negative (pid 2058749,
port 46703) both stopped after SIGTERM with their ports closed. No stub was
started. The live service digest stayed
`de70de84742f9f7b5a82a6299ace0377` before and after; both artifact SHA-256
values were unchanged. The successful run removed its scratch tree.

The legacy scratch is evidence: it was removed only after the final cleanup
retry confirmed the process stopped **and** the port closed
(`stopped-and-port-closed`). The stop log shows one attempt, no initial error,
and both `stopped=true` and `portClosed=true`. An unconfirmed stop retains the
tree and reports `process-not-stopped-retained` or `port-open-retained`; an
unexpected capability retains it for inspection. Synthetic tests pin all four
branches.

An even earlier attempt was not green: the runner had started the frozen
negative but did not stop it, so `isolation.stop.legacy` failed. That attempt is
not used as evidence; the final runs stop both servers in `finally`.

### Scope

The only location identity compared is `location.directory` together with the
Session ID, boot and incarnation; project, workspace, production tuple and
whitelist identity are not tested. This is a **recorded-permission metadata**
result: `unknown` never becomes clear, cross-process wake ordering and freshness
still require snapshot re-reads, and W6/W7, whole-host clear, trusted recovery,
production entry/tuple and real business action/resource content are not
covered. The `.3` candidate is a separate research artifact, not a production
release.

## Known limits

- No exactly-once or power-loss claim; the journal shares the Bus durable
  transaction boundary but does not add cluster fencing.
- `no GC` means metadata growth proportional to inbox lifecycle events.
- Whole transition/read critical sections are uninterruptible; host shutdown can
  be delayed by a listener, so bounded host-stop time is not claimed.
- Existing Session history is preserved by the additive migration; it is not
  retroactively journaled.

## W9 private participating permission-wait guard probe (.4 candidate)

Status: an independent, opt-in W9 run against the separate `.4` candidate
passed for the **participating permission-only** guard seam. It is not a
production tuple, does not fix W6/W7, and does not establish a whole-host clear
or a complete #64 recovery baseline. The W1–W8 artifact pins and historical
reports were not changed.

Pins and preflight (checked before and after; all unchanged):

- candidate `.4`:
  `.host-source-permission-w5/packages/cli/dist-watchdog-lifecycle-permission-v4-w5/cli-linux-x64/bin/opencode`
  — `opencode v2.3.0-watchdog-lifecycle-permission.4`, channel
  `watchdog-lifecycle-permission4`, SHA-256
  `b9b107da5abb0981b12b63c9a593c685e984bc6b66561f67f125e4d674faf831`;
- previous `.3` negative:
  `.host-source-permission-w5/packages/cli/dist-watchdog-lifecycle-permission-v3-w5/cli-linux-x64/bin/opencode`
  — `opencode v2.3.0-watchdog-lifecycle-permission.3`, SHA-256
  `d32a1fd3f4958e164fdc2d7038b074c0f07482fc01108f2f378d7f0aefd85cb4`;
- frozen lifecycle hash:
  `2cf91390578f758cb767e29a55dbfea5506d79c9d1f8053a7c94bec8bae8b203`
  (hash checked only; not started).

Each instance used a fresh scratch root, fresh HOME/TMPDIR and all four XDG
directories, the channel-specific database (`opencode-watchdog-lifecycle-permission4.db`
or `...permission3.db`), a random loopback port and a throwaway password. No
`.1`/`.2`/`.3` scratch database was reused.

### Result

Report: `/tmp/opencode/opencode/watch64-W9-guarded-admission-report.eeb3e5.json`
— `ok=true`, exit 0, **51 checks / 0 failed**, verdict
`verified-participating-permission-guard`, `productionEligible=false`,
`claimsWholeHostClear=false`, `participatingScope="permission-only"`,
`formWaitCoverage="observed-uncovered"`.

`eeb3e5` is the final real measurement from before the offline response-binding
and confirmed-count classifier refinement. Its original session IDs and exact
capabilities match the measured implementation; the reviewed real measurements
are the earlier `06a109` and this `eeb3e5`. The old report is retained. This
offline refinement did not start a host or produce a new host report; the
current code's manifest field is `guardedResearchAdmissionsConfirmed` (confirmed
admitted responses only), while `eeb3e5` used the earlier
`guardedResearchAdmissions` field with the same observed value 2.

- `hello` reported `seamAvailable=true` with the exact capability
  `{version:1, scope:"permission-only",
  assumption:"participating-writers-assumption", productionEligible:false,
  researchOnly:true}`. Every read/admit/promote/create response was bound to
  its actual research, foreign or form session and carried that same exact
  capability; the three session identities were distinct.
- The seam created a real same-location research Session; the public session
  read reported the requested directory. Initial guard read:
  `status="ok"`, `guard="valid"`, `guardVersion=1`,
  `permission="none"`, `permissionOpenCount=0`, `inboxPending=0`,
  `markers=0`.
- A public ordinary Session at the same location read as
  `status="unknown"`, `guard="missing"`, `permission="unsupported"`,
  `reason="not-research-session"`; guarded admission for that Session was
  `unknown`/`not-research-session`. It had no guard row.
- Prepared real pending permission #1 (`effect="ask"`, listed). Guarded
  admission was `blocked`/`permission-pending`; read stayed `permission="pending"`
  with `inboxPending=0`, `markers=0`. Reject cleared #1 and the guard returned
  to `permission="none"`.
- Guarded admission then returned `status="admitted"` with a unique inbox ID;
  read reported `permission="none"`, `inboxPending=1`, `markers=1`, and the
  public inbox listed exactly one queued item.
- Prepared real pending permission #2 (`effect="ask"`, listed). `promote`
  while #2 was pending returned `blocked`/`delivery-blocked`; read retained
  `permission="pending"`, `inboxPending=1`, `markers=1`; the public inbox still
  had one queued item. A read-only scratch DB check showed
  `session_message` rows for the admitted ID/text = 0, `session_inbox` rows = 1
  and `session_inbox_guard` markers = 1. All DB counts and the guard row were
  read inside one explicit read-only SQLite transaction snapshot; this is still
  a sampled pending observation, not an atomic admission-instant proof. Reject
  cleared #2.
- After reject, `promote` returned `delivered` with **`promoted=1`**. Final
  read: `permission="none"`, `inboxPending=0`, `markers=0`; public inbox 0.
  The stopped scratch DB showed the admitted message ID once, the fixed text
  once, no inbox rows, no guard markers, a valid guard row with
  `permission_open_count=0`, no foreign guard row and no open permission-journal
  row. The fixed probe text is not included in this document.
- A second research Session created through the seam was given a real public
  form wait. Its form was listed pending while the guard read
  `permission="none"`, `inboxPending=0`, `markers=0`, `guard="valid"`. With the
  form still pending, one fixed-text private guarded admission was attempted:
  it was **admitted** and the public inbox showed one queued research row; the
  form remained pending. No `promote` was called, so no model/runner wake was
  requested. This is recorded as **observed-uncovered negative range
  evidence**: the permission-only seam does not cover form waits, so the result
  is not a global clear. A blocked form admission would have been reported as a
  blocked/mismatch fact instead of forcing this outcome.
- The earlier W9 report `06a109` is retained as history. That run only observed
  the form-session read projection (`permission="none"` with a pending form);
  it did not attempt admission under the form wait. It is not used for the
  admission/coverage conclusion above.
- The `.3` negative was started from a separate fresh scratch with the same
  research plugin. Its `hello` had `seamAvailable=false` and a null capability;
  `create` and `read` returned `blocked="unsupported"`. The `.3` pin was not
  modified.

The report manifest distinguishes the public prompt path from research
admission: `publicSessionPromptCalls=0` and
`promptAdmission="no-public-session-prompt"`, while
`guardedResearchAdmissions=2` in `eeb3e5` (the current code names the
confirmed-only count `guardedResearchAdmissionsConfirmed`) with kind
`research-only-user-inbox-queue` (the research admission and the form-wait
admission). It is not described as "no admission". The count is only the number
of successfully decoded `admitted` responses with the exact capability and
session binding, not the total number of admission attempts; unknown/error
responses are not evidence of either admission or refusal. Both observed
admissions carry `productionEligible=false`.

Isolation: candidate PID 2175788 / port 39911 and previous PID 2175816 / port
39259 both stopped after SIGTERM with their ports closed. The live
`service.json` digest stayed
`de70de84742f9f7b5a82a6299ace0377` before and after. The `.4`, `.3` and frozen
SHA-256 values were unchanged. The successful run removed both scratch trees;
an unconfirmed stop would retain the corresponding tree.

### Scope and non-claims

The tested seam is the `.4` research-only `permissionWaitGuard`, not the older
`.1` or the current production artifact/tuple. It is a participating-writers
assumption with `productionEligible=false`; `read.status="ok"` and
`permission="none"` mean only that the participating permission journal has no
open row. They are not a host-wide clear.

No cross-process wake, multi-connection race, real runner/model delivery wait
after the delivery commit and before model start, W6/W7 race repair, whole-host
clear, trusted recovery, or production entry/tuple is claimed. No outer
controlled hold was used; the host's internal commit barrier was not measured.
The candidate's offline Deferred barrier remains offline single-connection
evidence, not a W9 real-host barrier. The form wait is an explicit
permission-only coverage limitation, not a green global clear.

## W10 private participating permission+form guard probe (.5 candidate)

Status: an independent, opt-in W10 run against the separate `.5` candidate
passed for the **participating permission+form** guard seam. It is not a
production tuple, does not fix W6/W7, and does not establish a whole-host clear
or a complete #64 recovery baseline. The W1–W9 chapters, artifact pins and
historical reports were not changed.

Pins and preflight (checked before and after; all unchanged):

- candidate `.5`:
  `.host-source-permission-w5/packages/cli/dist-watchdog-lifecycle-permission-v5-w5/cli-linux-x64/bin/opencode`
  — `opencode v2.3.0-watchdog-lifecycle-permission.5`, channel
  `watchdog-lifecycle-permission5`, SHA-256
  `6320595a80e3544ff3b05e3656ba402546e9748e535d826c8628f0eb3fb3e801`;
- source final snapshot `91dd9b8`, build HEAD `7d2456b`;
- previous `.4`:
  `.host-source-permission-w5/packages/cli/dist-watchdog-lifecycle-permission-v4-w5/cli-linux-x64/bin/opencode`
  — `opencode v2.3.0-watchdog-lifecycle-permission.4`, SHA-256
  `b9b107da5abb0981b12b63c9a593c685e984bc6b66561f67f125e4d674faf831`;
- previous `.3`:
  `.host-source-permission-w5/packages/cli/dist-watchdog-lifecycle-permission-v3-w5/cli-linux-x64/bin/opencode`
  — `opencode v2.3.0-watchdog-lifecycle-permission.3`, SHA-256
  `d32a1fd3f4958e164fdc2d7038b074c0f07482fc01108f2f378d7f0aefd85cb4`;
- frozen lifecycle hash:
  `2cf91390578f758cb767e29a55dbfea5506d79c9d1f8053a7c94bec8bae8b203`
  (hash checked only; not started).

The `.4` and `.3` binaries were hash/version preflight only. No old host was
started. In particular, the `.4` form-wait admission miss remains historical W9
evidence (`/tmp/opencode/opencode/watch64-W9-guarded-admission-report.eeb3e5.json`),
not a W10 re-measurement.

Each W10 instance used a fresh scratch root, fresh HOME/TMPDIR and all four XDG
directories, the channel-specific database
(`opencode-watchdog-lifecycle-permission5.db`), a random loopback port and a
throwaway password. No `.1`–`.4` scratch database was reused.

### Result

Report: `/tmp/opencode/opencode/watch64-W10-form-guard-report.6b24fdaf-7606-4ddb-af92-d174b624ff6e.json`
— exit 0, `ok=true`, `green=true`, **8 checks / 0 failed**, verdict
`verified-participating-permission-form-guard`, `productionEligible=false`,
`claimsWholeHostClear=false`,
`participatingScope="participating-permission+form"`,
`globalFormCoverage="observed"`. The 8 checks are probe summary items
(`hello.available`, `isolation.finalCleanup`, `verdict`, `productionEligible`,
`claimsWholeHostClear`, `participatingScope`, `globalFormCoverage`,
`isolation.scratchRemoved`), not 8 test groups.

- `hello` reported `seamAvailable=true` with capability
  `{version:2, scope:"participating-permission+form",
  assumption:"participating-writers-assumption", productionEligible:false,
  researchOnly:true}`. Every read/admit/promote/create response was bound to
  its research, foreign or form session and carried that exact capability.
  Research `ses_dea82158cffevBTMgoDt95OeJR`, foreign
  `ses_dea821582ffeu6sdyfS2wSt9T3` and form
  `ses_dea82157bffevOgLZ367XSU3sg` were distinct and all bound to the same
  `project-a` location returned by the public session read; each returned ID
  and directory matched the request.
- The seam created a real same-location research Session. Initial read:
  `status="ok"`, `guard="valid"`, `guardVersion=2`, `permission="none"`,
  `permissionOpenCount=0`, `form="none"`, `global="none"`,
  `inboxPending=0`, `markers=0`.
- A public ordinary Session at the same location read as
  `status="unknown"`, `guard="missing"`, `permission="unsupported"`,
  `form="unsupported"`, `global="unsupported"`,
  `reason="not-research-session"`; guarded admission was
  `unknown`/`not-research-session`. It had no guard row.
- Prepared a real pending permission (`effect="ask"`, listed on the same
  session). Before and after the guarded admission the same permission stayed
  listed; both reads stayed `status="ok"`, `guard="valid"`, `guardVersion=2`,
  `permission="pending"`, `permissionOpenCount=1`, `inboxPending=0`,
  `markers=0`. Guarded admission was `blocked`/`wait-pending`. The permission
  was then rejected.
- Prepared a real pending form on the form Session, listed before and after
  admission. Both reads stayed `status="ok"`, `guard="valid"`,
  `guardVersion=2`, `permission="none"`, `form="pending"`,
  `inboxPending=0`, `markers=0`. Guarded admission was
  `blocked`/`wait-pending`. This is direct `.5` evidence that the form wait
  blocks admission, unlike the historical `.4` W9 form-wait miss recorded
  above.
- After that form was cancelled without an admission, guarded admission
  returned `status="admitted"` with inbox ID
  `msg_2157deab2001cGVgM37mvCrYYi`. The public inbox listed exactly one
  matching `type="user"`, `delivery="queue"` item; read reported
  `inboxPending=1`, `markers=1`. This is an actual **research-only user queue
  admission**, not “no enqueue”.
- A second real form wait was created and listed. With it pending, private
  `promote` returned `blocked`/`delivery-blocked`; read retained
  `form="pending"`, `inboxPending=1`, `markers=1`, and the public inbox still
  listed the same single queued item. A single read-only SQLite snapshot
  showed message ID/text counts 0/0, inbox 1, marker 1, requirement 1, open
  form rows > 0, no global form row and no foreign guard row; both the form
  and research guard rows were version 2 with
  `participating-permission+form` coverage and `permission_open_count=0`.
- After cancelling that second form, `promote` returned
  `delivered`/`promoted=1`; read reported `inboxPending=0`, `markers=0`, and
  public inbox 0. The final single read-only SQLite snapshot showed exactly one
  admitted message ID and one fixed text row, zero inbox/marker/requirement
  rows, zero open form rows and no global form row. The snapshot is sampled
  read-only evidence, not proof of the host admission/delivery commit instant.
- The public global form route was actually attempted and observed: the form
  was listed and stayed pending; research read was `status="unknown"`,
  `global="pending"`, `guardVersion=2`; guarded admission was
  `blocked`/`guard-unknown`. The research public inbox was 0 before and 0 after,
  so the global attempt added no inbox row. The global form cancel succeeded.
  Global form ownership/attribution is not established.
- Confirmed research-only admissions counted by the report: 1 (the post-cancel
  form admission). Unknown/blocked responses are not counted as admissions or
  as proof of non-admission.

Isolation and artifacts: candidate PID 2282559 / port 44059 stopped after
SIGTERM with the port closed; an independent check found the PID gone and the
port refusing connections. The live `service.json` digest was
`de70de84742f9f7b5a82a6299ace0377` before and after, and the existing developer
service was not touched. The fresh scratch tree
(`watchdog-64-form-guard-OZpEwp`) was actually removed; no W10 process or
scratch remained. The `.5`, `.4`, `.3` and frozen SHA-256 values were unchanged;
the candidate, `.4` and `.3` version outputs matched their pins.

The report manifest records `publicSessionPromptCalls=0` and
`promptAdmission="no-public-session-prompt"`, so no public
`session.prompt/generate/interrupt/steer` was called. It also records
`modelUsed=false`, `credentialsRead=false`, `modelRequestMeasured=false` and
`externalModelEndpointMeasured=false`. This does not claim that all external
network traffic was monitored; it only records what the code path did and did
not measure. No real runner was started.

### Scope and non-claims

This is participating evidence for the same scratch DB, the participating
`permission+form` journal writer, and the experiment marker inbox row. It is
not a whole-host clear, a production entry/tuple/whitelist result, or a trusted
recovery claim.

- A simultaneous loss of both the guard marker and provenance could still let a
  writer be treated as unguarded; this run does not close that residual path.
- Peer ask, no-journal / old / mixed-version writers, global form ownership,
  cross-process and multi-connection wake/admission races, and the
  delivery-commit-to-real-runner-start window remain unknown/not fixed.
- W6/W7 races, automatic correction/recovery, the host internal commit barrier
  and the production observation tuple are not covered or repaired.
- The W10 focused host tests are offline evidence. They are separate from this
  real-host measurement and are not counted as W10 real-run checks.
