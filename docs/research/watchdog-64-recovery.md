# #64 responsibility recovery: policy and ledger slice

Status: the controlled ordinary, delegated child-rebind and parent-cascade
service/private `watchRecovery` branches are implemented for transfer-only and
the ordinary resume transaction, and the S2 fresh evidence collector/gate and
controlled recovery TUI exist.
Schema 13 persists the observed inbox ordinal into limited
challenge/confirm/terms/audit rows for all three branches. S3b adds the sole
ordinary baseline/confirm transaction for resume: same-activation resume is
paused-only, while cross-owner active/paused resume keeps the existing full
baseline rules. S4a1 adds schema 14 and the delegated child-rebind resume;
parent-cascade resume is implemented by S4b. Production wires the recovery
evidence port in `src/index.ts`, but `VERIFIED_OBSERVATION_TUPLES` is empty, so
no verified observation port is available and production limited/resume
remains unavailable. The model-facing `resume`/`transfer` operations
remain explicitly unavailable, and a paused task is never silently resumed by
a changed owner. The current safety closure closes the alert transfer-only gap: all three branches now
refuse `mode=alert,intent=transfer-only` unless a trusted wait-ownership proof
is available. This build has no such source, so the pure gate always stops with
`wait-ownership-unverified`; the view stays read-only and confirms never
consume an existing challenge or change owner/generation/task/grant/budget.

## Schema 12 → 13

Schema 12 added the recovery tables; schema 13 is an additive extension of
schema 12 (no task/grant/attempt/episode/stop table is recreated):

- `watch_recovery_challenges`: one open challenge per task, bound to task,
  caller session, old owner/generation/task version, explicit new owner,
  target session, directory/scope, mode, reviewed intent, deployment, recovery
  terms digest, new correction-grant terms digest (limited), canonical review
  summary, host contract version/boot/incarnation/revision/inbox frontier,
  journal ordinal and inbox coverage (limited) and expiry.
- `watch_recovery_audit`: one successful transfer row per task/new-generation,
  with old/new owner+generation, old/new task version, mode/intent, old stop
  closure, old/new grant ids+versions, target/scope/directory, a SHA-256
  `challenge_ref`, the verified host-fence fields (no trust flags) and
  confirmation time. Nullable delegation-parent/source columns are reserved for
  delegated metadata; the delegated branches use their own audit tables.
- `host_inbox_frontier` is the **next aggregate durable inbox sequence**, not a
  max-inclusive value; `host_inbox_ordinal` is the host's next durable journal
  ordinal observed with that cursor. Both are host metadata, never authority or
  a stop proof, and neither is derived from a revision, a cursor, a default or
  model input. `host_inbox_coverage` must be `exact` for limited recovery. A
  live-only cursor is refused, even with contractVersion 1 and a non-empty
  incarnation.
- `host_inbox_ordinal` is persisted on `watch_recovery_challenges` and
  `watch_recovery_audit`, on `watch_delegated_recovery_challenges`, on
  `watch_parent_cascade_challenges`, and on both delegated/cascade audit tables
  together with the observed fence columns those audits previously lacked. The
  delegated/cascade audits record the fence of the observed child (rebind) or
  parent (cascade); this does not claim each child had its own baseline, and
  cascade children remain paused.

The audit and the new grant confirmation store only `challenge_ref`; the raw
challenge nonce remains solely in the private challenge row and the controlled
closure. Audit JSON/rows never contain the nonce.

Schema 13 is additive and keeps every schema-12 row. Legacy rows get `NULL` in
the new columns; no ordinal is invented or backfilled. A schema-12 limited open
challenge therefore has no trusted fence on confirm: it is refused without
consuming the challenge or changing owner/version/grant/budget, and a new
prepare supersedes it for fresh review. Historical audits remain readable
through an audit-only fence type whose ordinal is nullable; that nullable value
is display data and is never accepted as authorization. Old alert challenge
digests stay byte-identical because an alert row has no host fence and the
digest only adds an ordinal when a fence exists.

Migration is `10→11→12→13` or `11→12→13`, additive and transactional with fixed
targets: `migrateSchema10To11` writes 11, `migrateSchema11To12` writes exactly
12 (including the fixed schema-12 DDL, not the current DDL), and
`migrateSchema12To13` writes 13. Expected ledger id, canonical path and protocol
are checked inside `BEGIN IMMEDIATE` before ALTER/CREATE/UPDATE. A parallel
opener that already reached 12 or 13 is accepted and its actual version is
trusted; the migration never downgrades the metadata. A failed 12→13 ALTER
rolls back the whole transaction, leaving schema 12 and no partial columns.
Task, attempt, episode, grant, delegation and stop history is not rewritten.
Old schema 9/unknown/corrupt/read-only/locked stores fail closed; a schema above
13 is refused before any mutation. No fallback or budget recreation. The
parent's bounded two-process 12→13 probe is recorded below; crash/power-loss
migration and all concurrency interleavings remain unverified.

## Pure recovery gate

`src/watch/recovery.ts` provides:

- `WATCH_RECOVERY_TERMS` and a SHA-256 digest binding task, old/new owners,
  old generation, expected task version, target, directory, scope, mode,
  reviewed intent, deployment, old stop closure and the limited host fence
  (contract version, boot, incarnation, revision, inbox frontier, ordinal, exact
  inbox coverage). The ordinal is appended to the digest only when a fence
  exists, preserving historical alert digests;
- `recoveryGate` with explicit gates/reasons for closing, task ended/completed,
  old owner/generation/version, stop missing/stopping/misbound/unclosed,
  open attempt/receipt, session-unresolved, new-owner invalid/same, target,
  mode/intent, a trusted wait-ownership proof for alert transfer-only,
  an uncleared reported wait for resume, deployment,
  limited/resumed host contract (contractVersion 1 +
  non-empty boot/incarnation + non-negative revision/inbox frontier/ordinal +
  exact inbox coverage + trusted + no gap), resume baseline readiness,
  location/scope unknown or mismatch and terms mismatch;
- `resultingWatchState`: a limited-correction `transfer-only` keeps a paused
  task paused; an alert `transfer-only` is refused before it can produce a
  resulting state. A `resume-monitoring` confirm activates the task. A same-owner resume is
  allowed only from `paused`; a same-owner transfer and an active same-owner
  resume are refused. Cross-owner active/paused resume keeps the existing
  baseline rules. Resume always requires the verified host fence even when the
  task is already active;
- `readRecoveryHostFence` (strict non-empty/non-negative/exact-coverage and
  non-negative safe-ordinal validation), `readRecoveryAuditHostFence` (same
  validation but a nullable ordinal for legacy audit display only) and
  `readRecoveryMode`/`readRecoveryIntent`; no
  force/consent/stopProof/consumed input exists.

The host observation source is an internal typed future seam, not a public
model DTO. `contractVersion 1` is not by itself a supported/whitelisted runtime
tuple, and an `inbox='live'` cursor is not a recovery baseline. Without a
verified host port, limited recovery and resume-monitoring must remain
unavailable; the current production wiring has no observation adapter.

## Ledger behavior

The service gate above refuses alert transfer-only before these ledger methods.
The ledger transactions still implement the reviewed transfer/stop/budget
mechanics, including old alert rows, for limited/legacy and historical tests;
no public service path reaches alert transfer-only.

`prepareRecovery` refuses unless:

- caller is the task initiator; old owner/generation/task version exactly
  match; task is active or paused (never ended/completed);
- intent `transfer-only` requires a different new owner; intent
  `resume-monitoring` requires the verified host fence. A same-owner resume
  additionally requires the task to be `paused`; a cross-owner resume follows
  the existing active/paused baseline rules;
- the task is not a delegated child and has no active delegation source or
  child link; those need the delegated same-task rebind/cascade branch, which
  is not implemented, so ordinary recovery cannot silently revoke the wrong
  source;
- a real `quiesced` stop row with matching old owner/generation and non-null
  `closed_at` exists;
- this task has no open attempt/receipt permit and the target session has no
  other unresolved task;
- the new owner is explicit and different; target cannot change; directory/
  scope are present; limited has deployment and a strictly validated host
  fence;
- `terms_digest` and (limited) new correction terms digest are computed from
  the reviewed facts, stored in one challenge row; previous open challenge is
  consumed, not silently reused.

`confirmRecovery` consumes the challenge in one transaction and rechecks the
same facts, expiry, identity, delegated boundary, intent, host fence and
current terms. It keeps the same taskID, goal, target, session, watch state
(so a paused task stays paused for `transfer-only`) and cumulative attempt
budget, updates owner to the explicit new owner, increments generation and task
version, and preserves the episode attempt/deadline history. An old grant is
revoked; a limited mode signs a new grant only from this challenge's reviewed
terms/digest and `challenge_ref`, not a copy. It writes one audit row. A second
confirmation or another process using the same challenge gets `grant_expired`;
the update/consume statements are conditional and checked.

## Controlled service and `watchRecovery` RPC

`WatchApplication` now exposes `viewRecovery`, `prepareRecovery` and
`confirmRecovery`. The external RPC (`watchRecovery`) accepts only:

- `view`: `operation, sessionID, taskID, mode, intent, deployment?`
- `prepare`: the same plus `expectedVersion`
- `confirm`: the prepare set plus `challenge, termsDigest`

Unknown keys, including `newOwnerActivation`, `newOwner`, `location`,
`peerScope`, `hostFence`, `trusted`, `gap`, `allowed`, `force`, `stopProof`,
`confirm`, `userConsent`, `consumed` or `generation`, are refused before any
ledger/challenge write. The new owner is always `options.activationID`;
location/peerScope come from the service's fresh scope port; the host fence and
coverage come from an optional internal observation adapter. The external
`sessionID` is the controlled RPC envelope, as with `watchGrant`.

`view` is read-only and returns no nonce or mutation; it reports the review
items, the resulting watch state and `missingEvidence` even when recovery is
not ready. `prepare` returns the raw challenge only through this controlled
response (plus the private challenge row). `confirm` re-reads the durable task binding after each await, re-reads the
location/scope around the observation await and compares scope versions (or
directory/peerScope when unversioned), rechecks the reviewed terms and current
task binding, then lets the synchronous ledger transaction repeat the durable
checks. A versioned scope port is the stronger contract; without one only the
directory/peerScope values are comparable. A successful confirm calls the existing `watchChanged` nudge, whose
event payload is only `{ at }`.

The production wiring supplies only the fresh scope port. It deliberately does
not supply an observation adapter, so production limited correction remains
`E_WATCH_UNSUPPORTED`; ordinary resume is reachable only through the internal
S3b evidence seam. A `host_inbox_coverage='live'` adapter is refused; only
`exact` is usable, and `inboxFrontier` is the next aggregate durable sequence. Host
enqueue/observer attachment is not part of this transaction: after confirm the
new owner must attach real monitoring, and an old observer snapshot is not a
new baseline. The observer is bound to task owner+generation: a transfer
discards the old session facts (execution/forms/retry/lifecycle/idle/waits)
before the next sample, `observationFor` immediately refuses an observation
from the old binding, a late old sample cannot store over the new binding, and
a paused task is not sampled. Alert transfer remains alert-only when it is
allowed; the current wait-ownership gate refuses alert transfer-only, so this
binding description is not an availability claim or an automatic correction
claim.

## Controlled recovery contract shape (UI checkpoint)

`watchRecovery` remains one sibling surface with a `branch` discriminator;
there is no second model entry point.

- Input: `operation` (`view|prepare|confirm`), `sessionID`, `mode`, `intent`
  are always required. `branch` is optional and defaults to `ordinary`.
- `ordinary`: `taskID` required and is the watched task; `parentTaskID`/
  `childTaskID` are forbidden. `expectedVersion` is required for
  prepare/confirm and means that task's version.
- `child-rebind`: `parentTaskID` and `childTaskID` are both required; `taskID`
  is forbidden. `expectedVersion` means the child version and
  `expectedParentVersion` is required for prepare/confirm.
- `parent-cascade`: only `parentTaskID` is required; `taskID` and
  `childTaskID` are forbidden. `expectedVersion` means the parent version;
  `expectedParentVersion` is forbidden.
- Any other task-id combination is ambiguous and rejected before a ledger
  write. The external body carries only user choices; new owner, generation,
  location/scope, host fence, trust flags, child/source lists, consent and
  force fields are never external inputs.
- `view` is read-only, has no challenge/nonce and no notification; it may be
  `ok: true` with `missingEvidence` when recovery is not ready. `prepare` is the
  only response carrying the raw private challenge. `confirm` accepts no child
  or source list; the service/ledger recompute the complete reviewed set.
- The payload's `task` is the primary task view: ordinary task, rebinding child,
  or cascading parent. Cascade child rows are metadata only and carry `goal:
  null` unless this caller is authorized; the child set and source grants are
  bounded (`64` each) and an oversized set is refused, never silently
  truncated. The review and challenge expose `children` and `sourceGrants` for
  a paged UI, but the ledger still verifies the full set.
- Ordinary legacy calls without `branch` keep the existing behavior and reader
  defaults (`branch: "ordinary"`, null parent/child, empty sets).
- Challenge/document terms remain the recovery/delegated terms; a new
  correction grant's `review_summary` is the canonical
  `WATCH_CORRECTION_TERMS`, with its digest matching that review. A callback
  port's fresh fence is metadata, not human consent.

## Delegated service/RPC branch wire

The service now exposes `view/prepare/confirmDelegatedRecovery` and
`view/prepare/confirmParentCascade`, mapped through the one `watchRecovery`
sibling by the explicit `branch` (see the contract shape above). The service
reads the current parent/child/source binding and fresh one-hop facts, checks
`options.activationID`/current parent owner, location/scope and source
coverage, then lets the ledger transaction recompute the complete child/source
set and terms. A child-rebind view is authorized only with the fresh one-hop
parent/scope/source match; otherwise it returns `ok: true` with missing facts
and no child `goal`. A cascade view returns bounded child metadata with
`goal: null`, plus the complete source-grant set, and refuses an oversized set
instead of silently truncating. `confirm` never accepts a child/source list.

`readWatchRecoveryPayload` rejects an explicit unknown branch, enforces
branch-specific parent/child/expectedParentVersion fields, and requires derived
grant id/version/state to be all null or all present. Only an omitted branch
defaults to legacy ordinary. A source-only/limited source echoed in a
child-rebind challenge keeps its **actual** source mode (`source_grant_mode`
is persisted in the private challenge), not the requested child mode. A cascade child's `stopClosedAt: null` means no proof (zero is a
real epoch), and a redacted child goal is `null`, never a false empty string.
The service rejects a parent task that is itself a delegated child, while a
self-enrolled parent may have a real host parent session (no extra root-only
restriction). A missing parent session fact is never evidence, even when two
reads agree: both parent and every child session fact must be present and its
directory must equal the fresh plugin-scope directory. Child-rebind and
parent-cascade apply the same rule. The entry-registered test drives parent cascade →
explicit new parent source → original-child same-task rebind with real ledger,
and asserts no prompt/generation/interrupt/steer and no raw nonce in view/audit.

## Delegated recovery ledger

The delegated ledger and its controlled service branches are implemented; its
production evidence adapter is not wired. It adds additive tables inside schema
12 and the ordinal/audit-fence columns in schema 13:

- `watch_delegated_recovery_challenges` / `watch_delegated_recovery_audit`:
  child same-task rebind. The challenge binds the child old owner/generation/
  version, parent task/owner/generation/version, current active source grant
  id/version, target, directory/scope, mode/intent, terms digest, host fence
  and expiry. The audit records old/new source and derived grants plus the
  parent binding; it stores `challenge_ref`, never the raw nonce.
- `watch_parent_cascade_challenges`, `watch_parent_cascade_children`,
  `watch_parent_cascade_grants`, `watch_parent_cascade_audit` and
  `watch_parent_cascade_audit_children`: parent cascade. The challenge snapshots
  the complete affected child set (task/owner/generation/version/watch+task
  state, stop closure, source grant id/version/state, derived grant
  id/version/state) and the complete active source-grant set. Confirmation
  recomputes both sets and refuses any addition/removal/version change as
  stale. A source-only parent (active grants, no enrolled child) is a valid
  cascade set; only a parent with neither children nor active sources uses
  ordinary recovery.

Child rebind keeps the original child taskID/goal/target/session, attempt
budget and episode window. Its new owner must be the current parent owner; the
active source grant must cover the exact parent/target/mode/location/scope.
The old child quiescence proof must be closed with no unresolved attempt. On
confirm the child owner/generation/version change, the old derived grant is
revoked, the link is rebound to the new source grant, and a limited review signs
a new source-bound derived grant. Alert mode signs no automatic correction
grant. The original enrollment request/fingerprint and attempts are not
rewritten.

Parent cascade requires the parent and every affected child to be really
quiesced; a missing/stopping proof or pending attempt refuses the whole review.
Terminal (completed/ended) children are allowed when their proof and no-pending
gate pass: their state, task state, version, goal and attempts are preserved,
never resumed, paused or recreated. On confirm it revokes the reviewed source
and derived grants, pauses each non-terminal unchanged child with a version
bump (budget/window kept), and gives the parent one explicit new owner. Any
old parent correction grant is revoked in every mode; a limited review signs a
new parent grant only from the canonical `WATCH_CORRECTION_TERMS` review (the
recovery terms stay on the challenge/audit). It never creates a delegation
source for the new parent; that still requires a separate controlled delegation
grant, after which the child same-task rebind can run. An old stop row binds
only the old owner/generation and cannot be reused for the new generation.

Ordinary recovery still refuses delegated children and parents with live
delegation links; it never guesses child fields or cascades automatically.

## Safety closure: alert transfer-only requires trusted wait ownership

W6 proved that the existing `collectRecoveryEvidence` double permission read can
report `stable` while a new pending permission exists. An empty list or a
`stable` kind is therefore not proof that no wait remains. The production
observation tuple is still empty, and the `.3` candidate reports
`unrecordedWriters="unknown"`; neither is a clear or trusted baseline.

The conservative temporary gate in `src/watch/recovery.ts` is:

- Applies only to `mode="alert", intent="transfer-only"`, on ordinary,
  delegated child-rebind and parent-cascade. `resume-monitoring` and
  `limited-correction` keep their existing gates.
- Requires a trusted wait-ownership proof that excludes a new pending wait. No
  production or candidate source provides that proof in this build, so the gate
  always stops with `wait-ownership-unverified` and missing evidence
  `requires a trusted wait-ownership proof that excludes a new pending wait`.
- Prepare and confirm both re-evaluate the gate. When wait ownership is the
  only blocking fact, all three public branches return actionable
  `E_WATCH_UNSUPPORTED` before creating or consuming a challenge. Other
  missing facts and authorization/binding errors keep their earlier precedence
  (including the delegated/cascade invalid-transition refusal). A challenge
  prepared before this gate is refused on confirm before the ledger call, so
  its nonce is not consumed and owner, generation, task version, grants and
  attempt budget are unchanged. The view remains read-only and reports the exact missing proof;
  the TUI shows the blocked state and disables prepare.
- There is no force, consent, synthetic trusted flag, new observation tuple or
  optimistic exception based on the old collector's stable/empty result.

This is a recorded-pause safety closure, not a recovery capability. It does not
prove wait ownership, clear a pending permission or make alert transfer
available.

## Ordinary resume transaction (S3b, internal)

Resume uses the same ordinary prepare/confirm challenge. It is not a caller
flag: both steps read the S2 collector (`fresh A + two wait rounds + B`) and
compare the persisted fence, including the ordinal.

- **Same activation**: only from `paused`, with a closed `quiesced` stop for
  that owner/generation. `same-owner transfer-only` and `same-owner active
  resume` are refused. **Cross-owner** active/paused resume keeps the existing
  full-baseline rules; cross-owner transfer is unchanged.
- **Alert resume** requires the stable fresh host fence and waits, but no
  deployment and no grant terms. Confirmation revokes any old correction grant
  and signs no new one. **Limited resume** requires the deployment declaration
  and a new canonical explicit correction review; it revokes the old grant and
  signs a new grant for the new generation, never inheriting the old
  confirmation.
- A resume may change the task mode through the same controlled two-step
  review. Entering limited always re-runs the limited review/deployment/evidence
  path; dropping to alert only revokes. Attempts, episode/timing and task
  identity are untouched.
- Resume refuses every `WatchTaskRecord.reportedWaits` entry without a
  `clearedAt`, even when its `waitUntil` deadline has passed. The pure gate and
  both ledger transactions read the real persisted wait rows. Alert
  transfer-only has the separate wait-ownership gate above; limited
  transfer-only keeps its existing paused/active semantics. A new
  internal `reported-wait-open` reason maps to a precise refusal. A matching
  `clearsWaitID` + `clearEvidence` report clears the wait and a fresh review may
  proceed; no force or automatic external completion is assumed.
- View/prepare/confirm preserve the typed `RecoveryEvidenceMissing.reason`
  (`permission-pending`, `ask-pending`, timeout/unknown) when the gate reached
  host readiness. Fundamental task/owner/generation/stop/attempt/session and
  reported-wait failures keep precedence, so a wrong owner is never presented
  as a pending permission. The host-evidence condition is the shared
  `needsHost = mode limited || intent resume`.
- Confirmation is one immediate transaction. The sole paused→active SQL uses
  the actually reviewed watch state in its CAS:

  ```sql
  UPDATE watch_tasks
     SET watch_state='active', owner_activation=?, generation=?, version=?, mode=?, updated_at=?
   WHERE task_id=? AND watch_state=? AND owner_activation=? AND generation=? AND version=?
  ```

  The same-owner path passes `paused`; a cross-owner active resume passes
  `active`. New generation/version are `+1`, audit/challenge consume/grant
  actions are atomic, and zero affected rows rolls back. The existing schema-13
  audit row (`intent='resume-monitoring'`, unique new generation, host fence,
  terms, old stop closure) is the persistent baseline binding; no schema-14
  column is added and audit metadata is not authorization input.
- The service fence admits only ordinary resume through a still-current pause
  fence, and only when the task is a single related task, no service operation
  is in flight, the fence matches, and the stop is closed/quiesced. The check
  runs before tracking the resume itself, so it cannot self-block. Read
  failures, unknown relations, held samples, unresolved drains and closing all
  fail closed; other mutations stay fenced.
- The executor fence is generation-aware: a successfully read different
  owner/generation makes the old fence inert, while a failed/missing authority
  read stays fenced. The observer already compares bindings and starts the new
  generation from unknown. The finalizer still matches the exact old binding.
  Confirm never calls `kick`, `refresh` or `onTaskPaused`, so it creates no
  extra queue; normal sampling/reporting starts the new generation from unknown.

Production still has no verified evidence tuple, so this transaction is
reachable only through the internal service test seam today. Ordinary,
delegated child-rebind and parent-cascade resume are implemented, but child
tasks still never resume through a parent cascade.

### Static observation wiring gate

`src/index.ts` now constructs the optional evidence port through
`createRecoveryEvidencePort`. Its separate `VERIFIED_OBSERVATION_TUPLES` list
is **empty**: neither stock OpenCode, the correction-only location build nor
the lifecycle candidate enables production recovery evidence. A present
`session.observe` method is not runtime protocol proof.

The source-level `recoveryEvidencePortWithVerifiedTuples` factory is for
isolated tests/candidate harnesses only, matching the correction gate pattern;
no model tool, RPC, config option or environment variable selects it. It
requires the exact app/version/platform/architecture and a real observation
port. Each call invokes the fresh collector rather than caching a baseline.
Three targeted tests cover the production rejection cases and a candidate
composition through the actual S1 adapter and S2 collector (four opens/closes
for two evidence calls, pending permission refused, no prompt/generation/
interrupt). This does not add a verified tuple or enable production resume.

## Schema 14 and child-rebind resume (S4a1)

Schema 14 rebuilds only the four delegated/cascade intent-bearing tables:
`watch_delegated_recovery_challenges`, `watch_delegated_recovery_audit`,
`watch_parent_cascade_challenges` and `watch_parent_cascade_audit`. Their
`intent` CHECK accepts `transfer-only` and `resume-monitoring`; alert resume
requires a complete child/parent host fence, while alert transfer remains
host-free. Limited transfer-only rows keep the legacy nullable ordinal so
schema-13 history copies unchanged; a new limited resume row requires the
complete fence, and the strict fence reader never accepts a legacy NULL as
authorization. The migration creates new tables, copies every column, drops
the old tables and renames the new ones with foreign keys disabled outside the
immediate transaction; it restores `foreign_keys=ON` in `finally`, verifies the
canonical dependent foreign-key names and runs `foreign_key_check`. Unmanaged
indexes/triggers/views on the four tables fail closed instead of being silently
dropped. The two partial open-challenge guards are validated schema-globally
by correct table, uniqueness, partiality, exact key columns and the
`consumed_at IS NULL` predicate (legal formatting accepted) before migration
and on every cold schema-14 open. A same-named guard on another object or with
a wrong shape fails closed instead of being skipped by `CREATE ... IF NOT
EXISTS`; a legitimately absent schema-13 guard is recreated by the rebuild,
while a missing cold schema-14 guard is corrupt and never self-healed.
Task/grant/attempt/stop and ordinary recovery tables are untouched.

The parent also reproduced and fixed a predicate-normalization edge case:
SQLite accepts `WHERE "consumed_at IS NULL"` as a quoted string expression,
not the required column predicate. Normalization now removes quoting only
around the exact `consumed_at` identifier, and cold-open regression checks
reject this expression for both canonical guards.

Child rebind resume reuses the ordinary gate. A same-owner child resume needs
`paused`; same-owner active resume/transfer and a wider source mode are refused.
A cross-owner active/paused resume keeps the full baseline. The parent must be
current-active and is the new owner; its source grant must be current by
owner/generation/version/target/location/scope with the existing fresh parent
and child session facts. The child needs its own closed quiesced stop, no open
attempt or unresolved session, and no uncleared reported wait (an expired wait
is not clear). The child host fence is collected by the S2 collector around two
permission/ask rounds; the parent fence never substitutes for it. Alert resume
has no deployment or new derived grant and revokes the old one; limited resume
requires the deployment declaration and signs a new-generation canonical derived
grant without inheritance. Confirm uses the sole child state CAS (actual
reviewed watch state + owner/generation/version) in the immediate transaction;
parent/source/siblings and budget/episode/timing rows are untouched. The typed
`watchRecoveryRpc` child-rebind tracer exercises real pause -> S2 collector ->
prepare/confirm and checks the child audit ordinal, parent stability and no
send. Parent-cascade resume is implemented by S4b below.

Targeted verification before S4b: **151 pass / 925 expectations across 9
files**; the full recovery set passed **246 / 0 / 1,283**. The schema fixture
checks a true 13→14 copy with legacy NULL, canonical FKs, a refused unmanaged
index, refused same-name/wrong-shape guards on schema 13 and cold schema 14, a
repaired legitimately missing schema-13 guard, and changed-identity/pragma-read
failures that restore schema 13, history and foreign-key enforcement.

## Parent-cascade resume (S4b)

Parent-cascade `resume-monitoring` reuses the sole full-snapshot cascade
transaction rather than a parent-only shortcut. Confirm binds both the stored
and requested intent and mode before any fence/terms/CAS work: a challenge
prepared for one intent or mode cannot be replayed under the other. Prepare persists the complete
child/source-grant snapshot; confirm re-reads the current parent, every source
grant and every child in the immediate transaction, rechecks scope/one-hop,
closed quiescence, attempts and unresolved sessions, then explicitly revokes
the reviewed source and derived grants. Non-terminal children become `paused`
with version +1 while owner/generation stay unchanged; terminal children keep
their state and version. The parent then CASes on the reviewed old watch state,
advances generation/version +1 and becomes `active` under the new owner. Task
budget, episodes and timing rows are never refunded or reset. A zero-row CAS
rolls the whole transaction back without consuming the challenge.

Same-owner resume is explicit and paused-only; same-owner active resume and
same-owner transfer are refused, while cross-owner active/paused resume keeps
the full baseline. Alert resume needs the fresh parent host fence and cleared
parent reported waits but no deployment or new parent grant: the old parent
grant is revoked. Limited resume requires the single-host declaration and signs
a new canonical parent correction grant for the new generation without
inheriting the old one. Children are never resumed, no child baseline is
substituted, and a parent cascade never grants a new delegated source by
itself; that remains a separate controlled delegation grant.

Service root closure uses a dedicated parent readiness check: the parent's own
paused root plus every reviewed child's own paused root must be current,
relations-known and closed/quiesced with no held task operation; unknown or
foreign roots, held operations and closing refuse. Every `fenceTaskForStop`
call, including a repeat pause of an already-paused child, advances a per-root
stop-duty revision and clears any cascade retirement. Parent prepare/confirm
capture the relevant duty snapshot before the fresh evidence/scope awaits and
re-check it immediately before the synchronous ledger transaction: a new,
changed or unknown duty refuses with `E_WATCH_STALE`, consumes nothing and
installs no retirement; a later review may run after the retry drains. A late
foreign root with `relations="unknown"` is never assumed foreign: the snapshot
returns null before the participant filter, so the final review rejects it even
though it shares no task with this cascade. The typed tracer also holds
a real tracked confirm on its fresh evidence await and proves a second confirm
is fenced without consuming the challenge or installing retirement. After a
successful confirm, the exact returned child snapshot installs an in-memory scoped retirement
`{parentID,parentOwnerActivation,parentGeneration}` on each matching child root.
It is not a root deletion: the child root and child participant stay, the rule
that only the root task's own binding change deletes a root is unchanged, and
child-origin operations remain fenced. Parent-origin operations skip only that
child root while the parent still has the committed active binding. A new or
retried child stop clears the marker; an absent/mismatched root after commit is
left fenced rather than fabricated or rolled back.

Targeted S4b verification: `watch-delegated-recovery-ledger` 43 pass,
`watch-recovery-branch-service` 5, `watch-recovery-entry-gate` 3,
`watch-recovery-rpc` 4, `watch-task-stop` 8, `watch-lifecycle` 17,
`watch-correction-ledger` 35, `watch-recovery-ledger` 27 and
`watch-recovery-service` 19: **161 pass / 1,017 expectations across 9 files**;
the full recovery set (19 files including TUI/RPC/observer/flow) passed
**255 / 0 / 1,333**. `tsc --noEmit` and `git diff --check` clean. This is
plugin-side evidence, not production/real-host acceptance.

### Parent-run concurrent cascade confirmation

At `ed9d784`, two independent processes contended for one prepared parent
cascade challenge in **10 rounds / 20 processes**:
`/tmp/opencode/watch64-cascade-confirm-mp-wGS5JN/report.json`. Each round
committed exactly once; the other confirmer returned `grant_expired`. Parent
owner/generation/version advanced once, the child retained owner/generation and
remained paused with version +1, the source grant was revoked once, one audit
was written, attempts were unchanged and `foreign_key_check` was empty.
Original W3 database bytes were unchanged.

This is a ledger transaction fixture using copies of the stopped W3 database
with copy-local identity/path rewrites, real ledger pause/stop APIs and a
**synthetic typed host fence**. It covers one zero-attempt child, alert mode
and cross-owner confirmation, not fresh real-host evidence, service-root races,
coordinator proof, spent-budget races or crash/power-loss recovery. The shared
release barrier does not trace lock overlap. Nonces stayed in process memory
and child environments, not the report. An initial harness error referenced
the nonexistent `attempt_id` column before launching any child; its failed
report is retained at
`/tmp/opencode/watch64-cascade-confirm-mp-xrETK0/failed-report.json`.

The parent integrated S4a1 plus the post-disable PRAGMA failure fix and ran
12 focused files: **167 pass / 0 fail / 1,175 expectations**, with typecheck
and diff checks clean. The new injected PRAGMA-read failure leaves schema 13,
restores `foreign_keys=ON` and preserves history; reopening then migrates to 14.

A separate two-process opener probe passed **10 rounds / 20 child processes**:
`/tmp/opencode/watch64-schema14-mp-90z8zj/report.json`. Each round copied the
stopped W1 schema-13 database, rewrote only the copy's canonical path and
identity anchor, then released two independent openers from a shared barrier.
Both opened the same ledger identity at schema 14, the anchor reached 14,
all table contents except the schema-version metadata were unchanged, and
`foreign_key_check` was empty. The original W1 database bytes were unchanged.
This tests concurrent openers with ordinary W1 history, not delegated-history
coverage, traced lock overlap or crash/power-loss recovery; delegated history
is covered by the separate migration fixtures above.

After integrating W2 and the canonical-index fixes, all write lanes were frozen
and the parent ran the complete suite once: **1,094 pass / 0 fail / 5,430
expectations across 93 files**, followed by a clean `tsc --noEmit` and
`git diff --check`. The existing OpenTUI `TerminalConsoleCache` listener warning
was still emitted; it is not a real-host acceptance result. W2 separately passed
178 real-host checks (see the host-capability document). Parent-cascade resume
was added later by S4b; the production observation tuple list remains empty.

### Parent-integrated S4b / W4 checkpoint

At `bd349e6`, after every write lane was frozen, the parent ran the full suite:
**1,115 pass / 0 fail / 5,709 expectations across 95 files** (Bun 1.4.4).
`tsc --noEmit` and `git diff --check` passed. The existing OpenTUI listener
warning remains. This includes intent/mode binding, repeated-pause duty
revisions, late foreign unknown-root refusal, pending nonce preservation,
old-proof rejection, and the W1–W4 offline private compositions. W4 real-host
execution is a separate acceptance step; no production observation tuple was
added and #64 is not declared complete.

## Fresh recovery evidence (S2)

`src/watch/recovery-evidence.ts` is a read-only collector. One call reads a
fresh host snapshot A, permissions and asks/replies, permissions and asks/replies
again, then snapshot B. It never uses `observer.refresh`, a cached view or a
caller `trusted`/`gap` flag, and never opens an event stream or writes.

Stable evidence requires both snapshots available with contractVersion 1, exact
execution/forms/retry/inbox coverage, the same session and real host location,
identical boot/incarnation/cursor revision/inbox cursor + journal ordinal,
non-future/non-regressing observedAt, identical idle unclaimed execution, empty
forms/retry/inbox, and both permission rounds empty with both ask rounds clear.
A permission/ask error, pending wait, ask set or state change, live-only inbox,
unknown/unavailable snapshot, timeout or abort is a typed missing reason. The
collector does not treat empty forms as empty permissions or a failed reply read
as an empty ask. The host `location.directory` is preserved, not filled from the
plugin scope. A stable result includes the real directory and ordinal. Schema
13 persists that ordinal into limited challenge/confirm terms and audits for
all three branches; alert transfer-only still has no host fence and reads no
evidence, but it is refused before prepare by the wait-ownership gate rather
than treating the stable/empty result as proof. The persisted ordinal is part of the resume fence but is still host
metadata, not an authority flag; without the production adapter it does not
enable production resume.

The service port exposes this via internal `evidence`, not the old
`observe`/self-reported flags. Limited or resume-monitoring requires stable
fresh evidence; alert transfer-only is refused before it opens the host handle
or waits. A stable result or an empty permission list is never accepted as
wait-ownership proof. The
service still compares fresh scope location to the evidence directory, retains
the scope version two-read check, rechecks owner/generation/task/source/child
sets and closing after awaits, and keeps the nonce private to prepare. Without a
production evidence port, production limited/resume stay unavailable; S3b
opens ordinary resume and S4a1 opens child-rebind resume only through the
internal test seam, and S4b opens parent-cascade resume only through that same
seam.

### Parent-integrated S2 checkpoint

The parent reviewed the collector, service branches and tests, including the
follow-up fixes for timeout cancellation and ask/reply identity validation.
Through `6150590`, Bun 1.4.4 passed **1,020 tests / 0 failures / 4,799
expectations across 90 files**; `tsc --noEmit` and `git diff --check` passed.
Existing OpenTUI listener warnings and deliberate fail-closed fixture warnings
remain. These are plugin-side tests, not full real-host recovery evidence.

At that checkpoint, production evidence wiring and the resume transaction were
still absent. S3a added the persisted ordinal fence only; it did not start
resume. No runtime tuple was added and no production recovery was enabled. The attempted
independent S3 advisory check failed with quota 429; it is not an independent
review pass.

### Parent-integrated S3a checkpoint

The parent integrated the ordinal slice and test resource cleanup through
`53d5838`. Bun 1.4.4 passed **1,032 tests / 0 failures / 4,893 expectations
across 90 files**; typecheck and diff check passed. Both fixed schema-12 DDL
strings were checked byte-for-byte against the pre-S3a source.

A separate parent-run SQLite probe used two real Bun processes against each
schema-12 fixture, released from a held write lock. All **10 rounds / 20 child
processes** opened successfully at schema 13 with the same ledger identity,
one ordinal column on each of the six tables, an updated identity anchor and
unchanged task/report/grant/attempt/stop row hashes. All probe children exited
and scratch databases were removed. Report:
`/tmp/opencode/watch64-schema13-mp-58d35903a300498cbceb329945208559.json`.

The first probe attempt passed four rounds, then failed in an extra raw
inspection connection that omitted a busy timeout. That harness failure is
retained in
`/tmp/opencode/watch64-schema13-mp-c726186ab4244f2099ee885c0b1df806.json`;
the corrected run inspects the database after both openers exit. It is not
reported as a product migration failure or a passing fifth round.

This is a bounded multi-process ledger check, not a real-host recovery,
power-loss, kill-during-migration or exhaustive concurrency proof. Production
evidence wiring remains unavailable; runtime whitelists are unchanged. The
following S3b slice adds the ordinary resume transaction internally.

### Parent-integrated S3b and wiring checkpoint

The parent reviewed the ordinary transaction, executor/service fence changes,
reported-wait checks, typed RPC tracer and real three-spent-attempt fixture,
then integrated through `8c67326` with the empty-whitelist wiring in `b7e5d81`.
Bun 1.4.4 passed **1,054 tests / 0 failures / 5,037 expectations across 91
files**; typecheck and diff check passed. Existing OpenTUI listener warnings
and deliberate fail-closed fixture warnings remain.

These are plugin-side and fake-host composition checks, not production
resume, real-host recovery or independent two-axis review acceptance.
Delegated/cascade resume and runtime whitelist changes were out of that
historical checkpoint.

## Tests

Bun 1.4.4, real SQLite:

- `test/watch-recovery-policy.test.ts`: 17 pass — alert transfer-only is
  blocked even with a trusted/stable or missing host observation and with
  empty, open or expired reported waits; limited transfer-only stays paused or
  active; same-owner paused resume activates, same-owner active resume and
  transfer refuse, cross-owner active/paused resume keeps the baseline;
  ended/completed refused; old owner/gen/version; missing/stopping/misbound/
  unclosed stop; open attempt/session unresolved; new owner/target/location/
  scope; limited deployment/host continuity/trust/gap/strict-fence/
  exact-coverage; intent/host-fence/terms digest; strict non-negative safe
  ordinal and the audit-only nullable legacy ordinal; delegated/cascade terms
  bind the ordinal; an uncleared or expired reported wait blocks resume; no
  force mode.
- `test/watch-recovery-evidence.test.ts`: 11 pass — two snapshots/two permission
  and ask reads, stable fence with cursor+ordinal+real location, permission/ask
  pending/unknown/state changes, malformed ask/reply identity, foreign asks,
  expired unanswered asks, forms/retry/inbox changes, boot/cursor/ordinal/
  location/time mismatches, live coverage, non-idle execution, bounded
  timeout/internal signal abort and outer/preabort rejection.
- `test/watch-recovery-contract.test.ts`: 6 pass — branch shape, legacy
  ordinary defaults, bounded child/source sets, explicit unknown branch and
  inconsistent parent/child/expectedParentVersion rejection, paired derived
  grant fields, nullable stop closure/redacted goal, challenge branch
  consistency and reader round-trips.
- `test/watch-recovery-entry-gate.test.ts`: 3 pass — the real plugin entry
  refuses alert transfer-only cascade and child-rebind prepare without a
  challenge; ledger-only auxiliary coverage then keeps the explicit new parent
  source and original-child same-task rebind identity/budget/paused state (not
  an entry end-to-end success); ambiguous branch fields and stale confirm are
  refused;
  one-hop/source/closing changes during prepare refuse without a returned
  challenge; no model calls or raw nonce leakage.
- `test/watch-recovery-branch-service.test.ts`: 7 pass — alert transfer-only
  prepare is blocked on cascade and child-rebind with `E_WATCH_UNSUPPORTED`
  (other missing facts still return invalid transition), no challenge and no
  task change; an already prepared alert challenge is refused on confirm with
  `E_WATCH_UNSUPPORTED`, `consumed_at` still null and parent/child unchanged; stable null parent
  facts and stable session/scope directory contradictions refuse both
  child-rebind and parent-cascade prepare/confirm without consuming or changing
  owner/grant; missing fresh permission/ask evidence refuses both limited
  branches; a nested self-enrolled parent is allowed.
- `test/watch-recovery-ledger.test.ts`: 27 pass — limited forward keeps task/
  goal/target/session/budget, old grant revoked, new explicit grant, new owner
  reserve allowed and old owner denied; alert revokes grant/no new grant;
  paused transfer-only stays paused; same-owner paused resume activates the new
  generation, refuses a changed ordinal without consuming, and keeps the old
  stop; cross-owner active/paused resume and an explicit alert→limited resume
  work; limited resume signs a new-generation grant while alert resume only
  revokes; missing/stopping proof and wrong binding/version refuse; changed
  terms and concurrent second confirmation cannot win twice; delegated
  child/source parent and links added after prepare refuse without changing the
  task; host fence is
  strict/digest-bound and live coverage is refused; audit/grant keep only
  `challenge_ref`; limited full review required; the ordinal persists across
  reopen, an ordinal-only confirm change refuses without consuming or changing
  owner/version/grant, invalid/missing ordinals refuse, alert carries none;
  schema 11→12 and 12→13 migrations keep task/grant/stop history; a schema-12
  limited challenge is refused and re-reviewable; a schema-12 alert digest still
  confirms; 12→13 refuses a changed identity/future schema, rolls back a failed
  ALTER and never downgrades.
- `test/watch-recovery-service.test.ts`: 20 pass — alert transfer-only is
  refused on prepare and on an existing-challenge confirm, without opening
  fresh evidence or changing the task; limited reports permission-pending and rejects a
  location mismatch; same-activation paused resume has a ready view plus two
  fresh prepare/confirm evidence reads and writes the resume audit; cross-owner active resume works while
  same-owner active resume/transfer refuse; changed boot/scope/pending waits
  and closing refuse without consuming; without a production evidence port
  ordinary resume stays unsupported; typed permission/ask missing reasons and an
  uncleared reported wait are preserved in view/prepare/confirm while a real
  stop/owner failure keeps precedence; view is read-only and shows
  missing evidence; prepare/confirm keep identity/budget, hide the nonce from
  view/audit and keep it only in the private challenge row; paused
  limited transfer-only stays paused; a resume without a matching stop proof is
  refused; limited is
  unavailable without an observation adapter, refuses live coverage, and with
  an exact test adapter signs an explicit new grant and sends its distinct
  cursor/ordinal; an ordinal-only evidence change refuses confirm without
  consuming the challenge or changing the task; scope-version/scope-value
  changes and task owner/version changes during an await are stale; closing
  during an await is refused with real settled tracking; the same activation
  cannot name itself for transfer-only (but may resume a paused task).
- `test/watch-recovery-rpc.test.ts`: 5 pass — alert transfer-only is refused
  at the RPC boundary without a challenge; the narrow external fields; all
  forbidden authority fields refused before a challenge; disabled/unknown
  session/resume refusal; a fresh scope recheck refuses a moved caller;
  view/confirm never carry the nonce; payload reader round-trips.
- `test/watch-task-stop.test.ts`: 5 pass — the pause barrier still proves one
  task only; a held sample leaves `stopping` and refuses resume; the full
  ordinary resume crosses the service fence, activates one new generation,
  keeps other tasks sampling, starts the new binding unknown, sends nothing and
  cannot finalize an old fence proof.
- `test/watch-executor.test.ts`: 20 pass — the existing executor matrix plus a
  generation-aware fence: the old binding blocks, a new generation runs, and a
  throwing authority lookup stays fenced.
- `test/watch-recovery-observer.test.ts`: 2 pass — a real observer has trusted
  old idle facts before transfer; after transfer they are gone, the late old
  sample cannot seed the new owner, and the new binding starts unknown; a
  paused transfer is not sampled and has no ready observation.
- `test/watch-delegated-recovery-ledger.test.ts`: 40 pass — fully quiesced
  parent cascade revokes source/derived grants, pauses non-terminal unchanged
  children and keeps budget/window; alert cascade also revokes an old parent
  correction grant while limited signs a canonical new one; source-only parent
  cascade revokes the source; terminal completed/ended children pass with their
  state/version/goal preserved; pending/missing proof and a terminal child with
  a pending attempt refuse; late child/source/parent/terminal changes are stale
  with no mutation; ordinary recovery refuses delegated tasks; new parent
  source then original-child rebind keeps budget; limited child rebind signs a
  source-bound derived grant with the canonical review; wrong parent/target/
  scope/mode/resume, source version change and concurrent second confirmation
  refuse; schema 11→12 creates the delegated tables additively; limited
  child-rebind and parent-cascade persist the ordinal across reopen, refuse an
  ordinal-only confirm change without consuming or changing owner/state/grant,
  and record the audited fence; alert cascade audit has no fence.
- `test/watch-lifecycle.test.ts`: 17 pass, including `10→11→12→13` history,
  the `10→11` migration accepting another opener already at 13, and anchor
  repair without downgrading metadata. `test/watch-correction-ledger.test.ts`:
  35 pass with the schema-13 version.
- S3a focused run (policy, ordinary ledger, delegated ledger, recovery
  service/branch/entry, multiprocess migration fixture, lifecycle, correction):
  **125 pass / 0 fail / 677 expectations across 9 files** on Bun 1.4.4 with real
  SQLite; `tsc --noEmit` and `git diff --check` clean. The full recovery set
  (18 files, including RPC/observer/flow/TUI) also passed **209 / 0 / 1,065**.
  These are plugin-side tests, not real-host evidence.
- S3b focused run (policy, ordinary ledger, recovery service/entry, task-stop,
  executor, observer, branch, RPC): **100 pass / 0 fail / 595 expectations across
  9 files** on Bun 1.4.4 with real SQLite; the full recovery set (18 files)
  passed **226 / 0 / 1,152**. `tsc --noEmit` and `git diff --check` clean.
  The production evidence adapter is still absent, so these are internal-seam
  tests, not production resume acceptance.

## Next slice plan

1. S3b owns the ordinary baseline/confirm transaction, S4a1 the child-rebind
   resume and S4b the parent-cascade resume. Production still has no verified
   evidence adapter/runtime tuple, so production resume remains unavailable
   until that lane is wired.
2. The recovery TUI consumes the stable branch contract; the raw nonce is never
   a view field and cascade goals stay null. Production evidence wiring and
   verified runtime capability remain separate from the backend transaction.
3. Real-host/full-suite/two-axis acceptance stays with the parent.

Not implemented/verified: a production verified host observation adapter/runtime
tuple, production resume enablement, real-host multiprocess/fault/full
recovery acceptance. No model
force/clear-unknown path is exposed; `resume`/`transfer` remain unavailable.

## `.5` / W10 research boundary cross-reference

The adjacent [W10 host-capability section](watchdog-64-host-capability.md#w10-private-participating-permissionform-guard-probe-5-candidate)
and its [actual W10 report](/tmp/opencode/opencode/watch64-W10-form-guard-report.6b24fdaf-7606-4ddb-af92-d174b624ff6e.json)
record participating permission+form evidence only. They do not provide a
trusted whole-host wait-ownership observation, do not fix W6/W7, and do not
close the delivery-commit-to-runner-start window.

Production `VERIFIED_OBSERVATION_TUPLES` remains empty, so the alert
transfer-only gate still refuses and production `limited`/`resume` remains
unavailable. This cross-reference does not claim that `.5` is in production or
that its coverage is wider than the cited participating evidence.
