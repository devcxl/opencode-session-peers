# #64 responsibility recovery: policy and ledger slice

Status: domain/ledger first slice only. Service, private `watchRecovery`
RPC/view, delegated parent/child rebind, host observation adapter and UI are
not implemented yet. The model-facing `resume`/`transfer` operations remain
explicitly unavailable.

## Schema 12

Schema 12 is an additive migration after schema 11:

- `watch_recovery_challenges`: one open challenge per task, bound to task,
  caller session, old owner/generation/task version, explicit new owner,
  target session, directory/scope, mode, deployment, recovery terms digest,
  new correction-grant terms digest (limited), canonical review summary, host
  contract version/boot/incarnation/revision (limited) and expiry.
- `watch_recovery_audit`: one successful transfer row per task/new-generation,
  with old/new owner+generation, old/new task version, old stop closure,
  old/new grant ids+versions, target/scope/directory, challenge, confirmation
  time and nullable delegation-parent/source fields for the later slice.

Migration is `10→11→12` or `11→12`, additive and transactional. Expected
ledger id, canonical path and protocol are checked inside `BEGIN IMMEDIATE`
before CREATE/UPDATE, including the already-migrated idempotent branch. Task,
attempt, episode, grant, delegation and stop history is not rewritten. Old
schema 9/unknown/corrupt/read-only/locked stores fail closed; no fallback or
budget recreation. Real multi-process migration is not verified yet.

## Pure recovery gate

`src/watch/recovery.ts` provides:

- `WATCH_RECOVERY_TERMS` and a SHA-256 digest binding task, old/new owners,
  old generation, expected task version, target, directory, scope, mode,
  deployment and old stop closure;
- `recoveryGate` with explicit gates/reasons for closing, task ended/completed,
  old owner/generation/version, stop missing/stopping/misbound/unclosed,
  open attempt/receipt, session-unresolved, new-owner invalid/same, target,
  location/scope unknown or mismatch, mode/deployment, limited host contract
  (contractVersion 1 + boot/incarnation/revision + trusted + no gap) and terms
  mismatch;
- `readRecoveryMode`; no force/consent/stopProof/consumed input exists.

The host observation source is an internal typed future seam, not a public
model DTO. Without a verified host port, limited recovery must remain
unavailable; the current implementation does not connect it.

## Ledger behavior

`prepareRecovery` refuses unless:

- caller is the task initiator; old owner/generation/task version exactly
  match; task is active or paused (never ended/completed);
- a real `quiesced` stop row with matching old owner/generation and non-null
  `closed_at` exists;
- this task has no open attempt/receipt permit and the target session has no
  other unresolved task;
- the new owner is explicit and different; target cannot change; directory/
  scope are present; limited has deployment and the host fence;
- `terms_digest` and (limited) new correction terms digest are computed from
  the reviewed facts, stored in one challenge row; previous open challenge is
  consumed, not silently reused.

`confirmRecovery` consumes the challenge in one transaction and rechecks the
same facts, expiry, identity and host fence. It keeps the same taskID, goal,
target, session and cumulative attempt budget, updates owner to the explicit
new owner, increments generation and task version, and preserves the episode
attempt/deadline history. An old grant is revoked; a limited mode signs a new
grant only from this challenge's reviewed terms/digest and confirmation id,
not a copy. It writes one audit row. A second confirmation or another process
using the same challenge gets `grant_expired`; the update/consume statements
are conditional and checked.

## Tests

Bun 1.4.4, real SQLite:

- `test/watch-recovery-policy.test.ts`: 10 pass — ordinary allowed; paused
  allowed; ended/completed refused; old owner/gen/version; missing/stopping/
  misbound/unclosed stop; open attempt/session unresolved; new owner/target/
  location/scope; limited deployment/host continuity/trust/gap; terms digest;
  no force mode.
- `test/watch-recovery-ledger.test.ts`: 6 pass — limited forward keeps task/
  goal/target/session/budget, old grant revoked, new explicit grant, new owner
  reserve allowed and old owner denied; alert revokes grant/no new grant;
  missing/stopping proof and wrong binding/version refuse; changed terms and
  concurrent second confirmation cannot win twice; limited full review required;
  schema 11→12 additive migration keeps task/grant/stop history.
- Targeted (recovery + lifecycle/shutdown/delegation entry/ledger/executor/
  observer/receipt/enrollment) passes; `tsc` and diff check clean.

Not implemented/verified: `watchRecovery` service/RPC/view, delegated child
rebind, parent cascade transfer, host observation adapter, UI, real host
multiprocess/fault/real-host acceptance. No model force/clear-unknown path is
exposed.
