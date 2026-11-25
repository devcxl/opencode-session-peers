/**
 * W1 private research entry: actual host + actual plugin modules composition.
 *
 * This is NOT the production plugin entry, not a whitelist/tuple change and not
 * a production RPC extension. It imports the committed host ports and watchdog
 * modules and supplies only the wiring plus a private observation/control RPC.
 * It never prompts, generates, interrupts, steers or calls a model.
 */

import { randomUUID } from "node:crypto"
import { appendFileSync, mkdirSync } from "node:fs"
import { dirname } from "node:path"

import { Database } from "bun:sqlite"

import type { Plugin } from "@opencode/plugin"

import { parseConfig } from "../../../../src/config.ts"
import type { AskRecord, ReplyRecord } from "../../../../src/domain/types.ts"
import { isCorrectionAttemptOpen } from "../../../../src/domain/watch.ts"
import type { WatchObservationView, WatchTaskRecord, WatchTaskView } from "../../../../src/domain/watch.ts"
import type { CorrectionDeliveryPort } from "../../../../src/host/correction-delivery.ts"
import { createHost } from "../../../../src/host/index.ts"
import type { SessionObservationEvidence, SessionObservationPort } from "../../../../src/host/observation.ts"
import type { PermissionLookup } from "../../../../src/host/permission.ts"
import type { RecordStore } from "../../../../src/host/storage.ts"
import { watchLedgerPath } from "../../../../src/host/watch.ts"
import { watchDelegationRpc, watchDelegationViewRpc } from "../../../../src/actions/watch-delegation-rpc.ts"
import { sessionAtLocation } from "../../../../src/watch/access.ts"
import type {
  WatchDelegationGrantPayload,
  WatchDelegationViewPayload,
} from "../../../../src/watch/delegation-contract.ts"
import { createDelegationAuthority, createScopeFactReader } from "../../../../src/watch/delegation-authority.ts"
import { correctionGateWithVerifiedTuples } from "../../../../src/watch/correction.ts"
import { createCorrectionExecutor } from "../../../../src/watch/executor.ts"
import { createWatchObserver } from "../../../../src/watch/observe.ts"
import type { WatchRecoveryPayload } from "../../../../src/watch/recovery-contract.ts"
import { recoveryEvidencePortWithVerifiedTuples } from "../../../../src/watch/recovery-evidence-port.ts"
import { collectRecoveryEvidence, type RecoveryEvidence } from "../../../../src/watch/recovery-evidence.ts"
import { watchRecoveryRpc } from "../../../../src/watch/recovery-rpc.ts"
import { watchGrantRpc } from "../../../../src/actions/watch-grant-rpc.ts"
import { createWatchApplication, type WatchOutcome } from "../../../../src/watch/service.ts"
import {
  coordinateWatchShutdown,
} from "../../../../src/watch/shutdown.ts"
import {
  createTaskStopCoordinator,
  type TaskStopCoordinator,
  type TaskStopReport,
} from "../../../../src/watch/task-stop.ts"
import type { SafeSnapshotSummary } from "../safe-facts.ts"
import { shouldPausePermissionRound } from "../evidence-race-facts.ts"
import { W1_CANDIDATE_TUPLE, W5_CORRECTION_TUPLE, WATCH_RPC_ID } from "./protocol.ts"

type WatchModeValue = "alert" | "limited-correction"
type RecoveryIntentValue = "transfer-only" | "resume-monitoring"

interface SafeTask {
  readonly taskID: string
  readonly initiatorSessionID: string
  readonly targetSessionID: string
  readonly mode: string
  readonly watchState: string
  readonly taskState: string
  readonly version: number
  readonly generation: number
  readonly ownership: string
  readonly participation: string
  readonly attempts: { readonly used: number; readonly limit: number }
  readonly pauseKind: string | null
}

interface SafeOutcome {
  readonly ok: boolean
  readonly task: SafeTask | null
  readonly failure: { readonly code: string; readonly reason: string } | null
  readonly created: boolean
  readonly duplicate: boolean
  readonly changed: boolean
}

interface SafeStop {
  readonly taskID: string
  readonly barrier: string
  readonly drained: boolean
  readonly timedOut: boolean
  readonly quiesced: boolean
  readonly reason: string | null
}

interface SafeEvidence {
  readonly kind: "stable" | "missing"
  readonly reason: string | null
  readonly directory: string | null
  readonly boot: string | null
  readonly incarnation: string | null
  readonly revision: number | null
  readonly inboxCursor: number | null
  readonly inboxOrdinal: number | null
  readonly coverage: string | null
  readonly executionState: string | null
}

interface SafeObservation {
  readonly state: string
  readonly reason: string | null
  readonly observedAt: number | null
  readonly trusted: boolean
  readonly waitsPartial: boolean
  readonly waitsTruncated: boolean
}

interface SafeRecovery {
  readonly ok: boolean
  readonly operation: string
  readonly task: SafeTask | null
  readonly review: {
    readonly branch: string
    readonly intent: string
    readonly newOwnerActivation: string
    readonly targetSessionID: string
    readonly mode: string
    readonly resultingWatchState: string | null
    readonly expectedTaskVersion: number
    readonly expectedParentVersion: number | null
    readonly oldOwnerActivation: string
    readonly oldGeneration: number
    readonly parentTaskID: string | null
    readonly childTaskID: string | null
    readonly sourceGrants: readonly {
      readonly grantID: string
      readonly version: number
      readonly targetSessionID: string
      readonly mode: string
    }[]
    readonly children: readonly {
      readonly taskID: string
      readonly targetSessionID: string
      readonly ownerActivation: string
      readonly generation: number
      readonly version: number
      readonly watchState: string
      readonly taskState: string
      readonly stopClosedAt: number | null
      readonly sourceGrantID: string
      readonly sourceGrantVersion: number
      readonly sourceGrantState: string
      readonly derivedGrantID: string | null
      readonly derivedGrantVersion: number | null
      readonly derivedGrantState: string | null
    }[]
  } | null
  readonly missingEvidence: string | null
  readonly failure: { readonly code: string; readonly reason: string } | null
}

function safeTask(task: WatchTaskView | null): SafeTask | null {
  if (task === null) return null
  return {
    taskID: task.taskID,
    initiatorSessionID: task.initiatorSessionID,
    targetSessionID: task.targetSessionID,
    mode: task.mode,
    watchState: task.watchState,
    taskState: task.taskState,
    version: task.version,
    generation: task.generation,
    ownership: task.ownership,
    participation: task.participation,
    attempts: { used: task.attempts.used, limit: task.attempts.limit },
    pauseKind: task.pause === null ? null : task.pause.kind,
  }
}

function safeOutcome(outcome: WatchOutcome): SafeOutcome {
  return {
    ok: outcome.ok,
    task: safeTask(outcome.task),
    failure: outcome.failure === null ? null : { code: outcome.failure.code, reason: outcome.failure.reason },
    created: outcome.created,
    duplicate: outcome.duplicate,
    changed: outcome.changed,
  }
}

function safeStop(stop: TaskStopReport): SafeStop {
  return {
    taskID: stop.taskID,
    barrier: stop.barrier,
    drained: stop.drained,
    timedOut: stop.timedOut,
    quiesced: stop.quiesced,
    reason: stop.reason,
  }
}

function safeEvidence(evidence: RecoveryEvidence | null): SafeEvidence | null {
  if (evidence === null) return null
  if (evidence.kind === "missing")
    return {
      kind: "missing",
      reason: evidence.reason,
      directory: null,
      boot: null,
      incarnation: null,
      revision: null,
      inboxCursor: null,
      inboxOrdinal: null,
      coverage: null,
      executionState: null,
    }
  return {
    kind: "stable",
    reason: null,
    directory: evidence.directory,
    boot: evidence.boot,
    incarnation: evidence.incarnation,
    revision: evidence.revision,
    inboxCursor: evidence.inboxCursor,
    inboxOrdinal: evidence.inboxOrdinal,
    coverage: evidence.coverage.inbox,
    executionState: evidence.execution.state,
  }
}

function safeObservation(observation: WatchObservationView | null): SafeObservation | null {
  if (observation === null) return null
  return {
    state: observation.state,
    reason: observation.reason,
    observedAt: observation.observedAt,
    trusted: observation.trusted,
    waitsPartial: observation.waitsPartial,
    waitsTruncated: observation.waitsTruncated,
  }
}

/**
 * Metadata-only view of one actual `session.observe` result. The items, text
 * and reply content stay out; only the fence fields and counts are copied.
 */
function safeSnapshot(
  evidence: SessionObservationEvidence,
  requestedSessionID: string,
): SafeSnapshotSummary {
  if (evidence.kind === "unknown") {
    return {
      kind: "unknown",
      reason: evidence.reason,
      requestedSessionID,
      sessionID: null,
      directory: null,
      contractVersion: null,
      boot: null,
      incarnation: null,
      revision: null,
      inboxCursor: null,
      inboxOrdinal: null,
      observedAt: null,
      execution: null,
      coverage: null,
      formsCount: null,
      retryPresent: null,
      inboxCount: null,
    }
  }
  if (evidence.kind === "unavailable") {
    return {
      kind: "unavailable",
      reason: evidence.reason,
      requestedSessionID,
      sessionID: null,
      directory: null,
      contractVersion: evidence.contractVersion,
      boot: evidence.boot,
      incarnation: evidence.incarnation,
      revision: null,
      inboxCursor: null,
      inboxOrdinal: null,
      observedAt: evidence.observedAt,
      execution: null,
      coverage: null,
      formsCount: null,
      retryPresent: null,
      inboxCount: null,
    }
  }
  return {
    kind: "available",
    reason: null,
    requestedSessionID,
    sessionID: evidence.sessionID,
    directory: evidence.location.directory,
    contractVersion: evidence.contractVersion,
    boot: evidence.boot,
    incarnation: evidence.incarnation,
    revision: evidence.cursor.revision,
    inboxCursor: evidence.inbox.cursor,
    inboxOrdinal: evidence.inbox.ordinal,
    observedAt: evidence.observedAt,
    execution: {
      state: evidence.execution.state,
      claimed: evidence.execution.claimed,
      lastBusyAt: evidence.execution.lastBusyAt,
      lastIdleAt: evidence.execution.lastIdleAt,
      outcome: evidence.execution.outcome,
    },
    coverage: {
      execution: evidence.coverage.execution,
      forms: evidence.coverage.forms,
      retry: evidence.coverage.retry,
      inbox: evidence.coverage.inbox,
    },
    formsCount: evidence.forms.length,
    retryPresent: evidence.retry !== null,
    inboxCount: evidence.inbox.items.length,
  }
}

function safeRecovery(payload: WatchRecoveryPayload, operation: string): SafeRecovery {
  const review = payload.review
  return {
    ok: payload.ok,
    operation,
    task: safeTask(payload.task),
    review:
      review === null
        ? null
        : {
            branch: review.branch,
            intent: review.intent,
            newOwnerActivation: review.newOwnerActivation,
            targetSessionID: review.targetSessionID,
            mode: review.mode,
            resultingWatchState: review.resultingWatchState,
            expectedTaskVersion: review.expectedTaskVersion,
            expectedParentVersion: review.expectedParentVersion,
            oldOwnerActivation: review.oldOwnerActivation,
            oldGeneration: review.oldGeneration,
            parentTaskID: review.parentTaskID,
            childTaskID: review.childTaskID,
            sourceGrants: review.sourceGrants.map((grant) => ({
              grantID: grant.grantID,
              version: grant.version,
              targetSessionID: grant.targetSessionID,
              mode: grant.mode,
            })),
            children: review.children.map((child) => ({
              taskID: child.taskID,
              targetSessionID: child.targetSessionID,
              ownerActivation: child.ownerActivation,
              generation: child.generation,
              version: child.version,
              watchState: child.watchState,
              taskState: child.taskState,
              stopClosedAt: child.stopClosedAt,
              sourceGrantID: child.sourceGrantID,
              sourceGrantVersion: child.sourceGrantVersion,
              sourceGrantState: child.sourceGrantState,
              derivedGrantID: child.derivedGrantID,
              derivedGrantVersion: child.derivedGrantVersion,
              derivedGrantState: child.derivedGrantState,
            })),
          },
    missingEvidence: payload.missingEvidence,
    failure: payload.failure === null ? null : { code: payload.failure.code, reason: payload.failure.reason },
  }
}

/**
 * Minimal read-only inspection of the plugin's own ledger.
 *
 * It answers only "is there an unconsumed recovery challenge for this task and
 * which activation does it name". The challenge nonce, terms, goal and raw
 * rows never leave the query. The connection is own, short-lived and read-only.
 */
interface PendingReviewRead {
  readonly available: boolean
  readonly pendingReview: boolean
  readonly expiresAt: number | null
  readonly ownerActivation: string | null
}

function readPendingReview(path: string, taskID: string): PendingReviewRead {
  let database: Database | undefined
  try {
    database = new Database(path, { readonly: true })
    database.run("PRAGMA busy_timeout = 500")
    const row = database
      .query(
        `SELECT expires_at, new_owner_activation
         FROM watch_recovery_challenges
         WHERE task_id = ? AND consumed_at IS NULL
         ORDER BY created_at DESC
         LIMIT 1`,
      )
      .get(taskID) as { expires_at?: unknown; new_owner_activation?: unknown } | null
    if (row === null) return { available: true, pendingReview: false, expiresAt: null, ownerActivation: null }
    return {
      available: true,
      pendingReview: true,
      expiresAt: typeof row.expires_at === "number" && Number.isFinite(row.expires_at) ? row.expires_at : null,
      ownerActivation:
        typeof row.new_owner_activation === "string" && row.new_owner_activation.length > 0
          ? row.new_owner_activation
          : null,
    }
  } catch {
    return { available: false, pendingReview: false, expiresAt: null, ownerActivation: null }
  } finally {
    try {
      database?.close()
    } catch {
      // Inspection evidence must never fail the host action.
    }
  }
}

interface ExecutorStopRead {
  readonly available: boolean
  readonly state: string | null
  readonly ownerActivation: string | null
  readonly startedAt: number | null
  readonly closedAt: number | null
  readonly inFlightAtStop: number | null
  readonly evidenceVersion: number | null
  readonly openAttemptCount: number | null
}

/**
 * Read-only view of one task generation's executor stop record. Only the
 * binding facts and counters leave the query; open attempt ids stay inside.
 */
function readExecutorStop(
  path: string,
  taskID: string,
  generation: number,
  ownerActivation: string,
): ExecutorStopRead {
  let database: Database | undefined
  try {
    database = new Database(path, { readonly: true })
    database.run("PRAGMA busy_timeout = 500")
    const row = database
      .query(
        `SELECT state, owner_activation, started_at, closed_at, in_flight_at_stop, evidence_version, open_attempt_ids
         FROM watch_executor_stops
         WHERE task_id = ? AND generation = ? AND owner_activation = ?`,
      )
      .get(taskID, generation, ownerActivation) as Record<string, unknown> | null
    if (row === null) {
      return {
        available: true,
        state: null,
        ownerActivation: null,
        startedAt: null,
        closedAt: null,
        inFlightAtStop: null,
        evidenceVersion: null,
        openAttemptCount: null,
      }
    }
    let openAttemptCount: number | null = null
    const raw = row["open_attempt_ids"]
    if (typeof raw === "string") {
      try {
        const parsed = JSON.parse(raw) as unknown
        if (Array.isArray(parsed)) openAttemptCount = parsed.length
      } catch {
        openAttemptCount = null
      }
    }
    return {
      available: true,
      state: safeString(row["state"]),
      ownerActivation: safeString(row["owner_activation"]),
      startedAt: safeInteger(row["started_at"]),
      closedAt: safeInteger(row["closed_at"]),
      inFlightAtStop: safeInteger(row["in_flight_at_stop"]),
      evidenceVersion: safeInteger(row["evidence_version"]),
      openAttemptCount,
    }
  } catch {
    return {
      available: false,
      state: null,
      ownerActivation: null,
      startedAt: null,
      closedAt: null,
      inFlightAtStop: null,
      evidenceVersion: null,
      openAttemptCount: null,
    }
  } finally {
    try {
      database?.close()
    } catch {
      // Inspection evidence must never fail the host action.
    }
  }
}

interface SafeCorrectionAttempt {
  readonly ordinal: number
  readonly phase: string
  readonly reservedAt: number
  readonly claimedAt: number | null
  readonly claimedGeneration: number | null
  readonly acceptedAt: number | null
  readonly receiptAt: number | null
  readonly receiptPermitAt: number | null
  readonly receiptRefusalReason: string | null
  readonly lastSeenReason: string | null
  readonly recoveredAt: number | null
  readonly closedAt: number | null
  readonly stopReason: string | null
}

interface SafeDelegationGrant {
  readonly grantID: string
  readonly parentTaskID: string
  readonly parentSessionID: string
  readonly mode: string
  readonly state: string
  readonly version: number
  readonly generation: number
  readonly targetSessionID: string
  readonly scopeDirectory: string
  readonly scopePeerScope: string
  readonly deployment: string | null
  readonly grantedAt: number
  readonly revokedAt: number | null
}

interface SafeDelegationChild {
  readonly taskID: string
  readonly parentTaskID: string
  readonly parentSessionID: string
  readonly targetSessionID: string
  readonly authorized: boolean
  readonly authorization: {
    readonly allowed: boolean
    readonly reason: string | null
    readonly grantID: string | null
    readonly grantVersion: number | null
    readonly mode: string | null
    readonly scopeDirectory: string | null
    readonly scopePeerScope: string | null
    readonly scopeSource: string
    readonly checkedAt: number
  }
  readonly task: SafeTask | null
}

interface SafeDelegationView {
  readonly ok: boolean
  readonly parentTaskID: string
  readonly parentSessionID: string
  readonly grants: readonly SafeDelegationGrant[]
  readonly children: readonly SafeDelegationChild[]
  readonly failure: { readonly code: string; readonly reason: string } | null
}

function safeDelegationGrant(
  grant: NonNullable<WatchDelegationGrantPayload["grant"]>,
): SafeDelegationGrant {
  return {
    grantID: grant.grantID,
    parentTaskID: grant.parentTaskID,
    parentSessionID: grant.parentSessionID,
    mode: grant.mode,
    state: grant.state,
    version: grant.version,
    generation: grant.generation,
    targetSessionID: grant.targetSessionID,
    scopeDirectory: grant.scopeDirectory,
    scopePeerScope: grant.scopePeerScope,
    deployment: grant.deployment,
    grantedAt: grant.grantedAt,
    revokedAt: grant.revokedAt,
  }
}

function safeDelegationView(view: WatchDelegationViewPayload): SafeDelegationView {
  return {
    ok: view.ok,
    parentTaskID: view.parentTaskID,
    parentSessionID: view.parentSessionID,
    grants: view.grants.map(safeDelegationGrant),
    children: view.children.map((child) => ({
      taskID: child.taskID,
      parentTaskID: child.parentTaskID,
      parentSessionID: child.parentSessionID,
      targetSessionID: child.targetSessionID,
      authorized: child.authorized,
      authorization: {
        allowed: child.authorization.allowed,
        reason: child.authorization.reason,
        grantID: child.authorization.grantID,
        grantVersion: child.authorization.grantVersion,
        mode: child.authorization.mode,
        scopeDirectory: child.authorization.scopeDirectory,
        scopePeerScope: child.authorization.scopePeerScope,
        scopeSource: child.authorization.scopeSource,
        checkedAt: child.authorization.checkedAt,
      },
      task: safeTask(child.task),
    })),
    failure: view.failure === null ? null : { code: view.failure.code, reason: view.failure.reason },
  }
}

interface PendingDelegatedReview {
  readonly available: boolean
  readonly pendingReview: boolean | null
  readonly expiresAt: number | null
  readonly ownerActivation: string | null
  readonly parentTaskID: string | null
  readonly childTaskID: string | null
  readonly sourceGrantID: string | null
  readonly sourceGrantVersion: number | null
  readonly sourceGrantMode: string | null
  readonly intent: string | null
  readonly hostInboxOrdinal: number | null
  readonly hostRevision: number | null
}

const emptyDelegatedReview = (available: boolean): PendingDelegatedReview => ({
  available,
  pendingReview: available ? false : null,
  expiresAt: null,
  ownerActivation: null,
  parentTaskID: null,
  childTaskID: null,
  sourceGrantID: null,
  sourceGrantVersion: null,
  sourceGrantMode: null,
  intent: null,
  hostInboxOrdinal: null,
  hostRevision: null,
})

const safeString = (value: unknown): string | null =>
  typeof value === "string" && value.length > 0 ? value : null
const safeInteger = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null

/**
 * Read-only view of an unconsumed delegated child-rebind challenge.
 * The nonce, terms and raw rows never leave this query.
 */
function readPendingDelegatedReview(path: string, taskID: string): PendingDelegatedReview {
  let database: Database | undefined
  try {
    database = new Database(path, { readonly: true })
    database.run("PRAGMA busy_timeout = 500")
    const row = database
      .query(
        `SELECT expires_at, new_owner_activation, parent_task_id, task_id,
                source_grant_id, source_grant_version, source_grant_mode, intent,
                host_inbox_ordinal, host_revision
         FROM watch_delegated_recovery_challenges
         WHERE task_id = ? AND consumed_at IS NULL
         ORDER BY created_at DESC
         LIMIT 1`,
      )
      .get(taskID) as Record<string, unknown> | null
    if (row === null) return emptyDelegatedReview(true)
    return {
      available: true,
      pendingReview: true,
      expiresAt: safeInteger(row["expires_at"]),
      ownerActivation: safeString(row["new_owner_activation"]),
      parentTaskID: safeString(row["parent_task_id"]),
      childTaskID: safeString(row["task_id"]),
      sourceGrantID: safeString(row["source_grant_id"]),
      sourceGrantVersion: safeInteger(row["source_grant_version"]),
      sourceGrantMode: safeString(row["source_grant_mode"]),
      intent: safeString(row["intent"]),
      hostInboxOrdinal: safeInteger(row["host_inbox_ordinal"]),
      hostRevision: safeInteger(row["host_revision"]),
    }
  } catch {
    return emptyDelegatedReview(false)
  } finally {
    try {
      database?.close()
    } catch {
      // Inspection evidence must never fail the host action.
    }
  }
}

const emptyChildBinding = (): ChildBindingRead => ({
  available: false,
  ownerActivation: null,
  watchState: null,
  taskState: null,
  version: null,
  generation: null,
  attemptsUsed: null,
})

interface ChildBindingRead {
  readonly available: boolean
  readonly ownerActivation: string | null
  readonly watchState: string | null
  readonly taskState: string | null
  readonly version: number | null
  readonly generation: number | null
  readonly attemptsUsed: number | null
}

/** The child task's own ledger row, safe metadata only; no goal, report or audit text. */
function readChildBinding(path: string, taskID: string): ChildBindingRead {
  let database: Database | undefined
  try {
    database = new Database(path, { readonly: true })
    database.run("PRAGMA busy_timeout = 500")
    const row = database
      .query(
        `SELECT owner_activation, watch_state, task_state, version, generation, attempts_used
         FROM watch_tasks WHERE task_id = ?`,
      )
      .get(taskID) as Record<string, unknown> | null
    if (row === null) return emptyChildBinding()
    return {
      available: true,
      ownerActivation: safeString(row["owner_activation"]),
      watchState: safeString(row["watch_state"]),
      taskState: safeString(row["task_state"]),
      version: safeInteger(row["version"]),
      generation: safeInteger(row["generation"]),
      attemptsUsed: safeInteger(row["attempts_used"]),
    }
  } catch {
    return emptyChildBinding()
  } finally {
    try {
      database?.close()
    } catch {
      // Inspection evidence must never fail the host action.
    }
  }
}

interface CascadeAuditRead {
  readonly available: boolean
  readonly audit: {
    readonly oldOwnerActivation: string | null
    readonly oldGeneration: number | null
    readonly newOwnerActivation: string | null
    readonly newGeneration: number | null
    readonly oldParentVersion: number | null
    readonly newParentVersion: number | null
    readonly targetSessionID: string | null
    readonly scopeDirectory: string | null
    readonly scopePeerScope: string | null
    readonly mode: string | null
    readonly intent: string | null
    readonly hostInboxOrdinal: number | null
    readonly hostRevision: number | null
    readonly confirmedAt: number | null
  } | null
  readonly children: readonly {
    readonly taskID: string
    readonly oldOwnerActivation: string | null
    readonly oldGeneration: number | null
    readonly newGeneration: number | null
    readonly oldVersion: number | null
    readonly newVersion: number | null
    readonly sourceGrantID: string | null
    readonly sourceGrantVersion: number | null
    readonly derivedGrantID: string | null
    readonly derivedGrantVersion: number | null
    readonly taskStateBefore: string | null
    readonly stopClosedAt: number | null
    readonly ownerActivation: string | null
    readonly watchState: string | null
    readonly taskState: string | null
    readonly version: number | null
    readonly generation: number | null
    readonly attemptsUsed: number | null
  }[]
  readonly grants: readonly {
    readonly grantID: string | null
    readonly version: number | null
    readonly state: string | null
    readonly mode: string | null
    readonly targetSessionID: string | null
  }[]
}

/** Read-only parent-cascade audit metadata; no nonce, terms, goal or raw rows. */
function readCascadeAudit(path: string, parentTaskID: string): CascadeAuditRead {
  let database: Database | undefined
  try {
    database = new Database(path, { readonly: true })
    database.run("PRAGMA busy_timeout = 500")
    const auditRow = database
      .query(
        `SELECT cascade_id, old_owner_activation, old_generation, new_owner_activation, new_generation,
                old_parent_version, new_parent_version, target_session_id, scope_directory, scope_peer_scope,
                mode, intent, host_inbox_ordinal, host_revision, confirmed_at
         FROM watch_parent_cascade_audit
         WHERE parent_task_id = ?
         ORDER BY confirmed_at DESC LIMIT 1`,
      )
      .get(parentTaskID) as Record<string, unknown> | null
    if (auditRow === null) {
      return { available: true, audit: null, children: [], grants: [] }
    }
    const cascadeID = safeString(auditRow["cascade_id"])
    const audit = {
      oldOwnerActivation: safeString(auditRow["old_owner_activation"]),
      oldGeneration: safeInteger(auditRow["old_generation"]),
      newOwnerActivation: safeString(auditRow["new_owner_activation"]),
      newGeneration: safeInteger(auditRow["new_generation"]),
      oldParentVersion: safeInteger(auditRow["old_parent_version"]),
      newParentVersion: safeInteger(auditRow["new_parent_version"]),
      targetSessionID: safeString(auditRow["target_session_id"]),
      scopeDirectory: safeString(auditRow["scope_directory"]),
      scopePeerScope: safeString(auditRow["scope_peer_scope"]),
      mode: safeString(auditRow["mode"]),
      intent: safeString(auditRow["intent"]),
      hostInboxOrdinal: safeInteger(auditRow["host_inbox_ordinal"]),
      hostRevision: safeInteger(auditRow["host_revision"]),
      confirmedAt: safeInteger(auditRow["confirmed_at"]),
    }
    const children: CascadeAuditRead["children"][number][] = []
    if (cascadeID !== null) {
      const rows = database
        .query(
          `SELECT task_id, old_owner_activation, old_generation, new_generation, old_version, new_version,
                  source_grant_id, source_grant_version, derived_grant_id, derived_grant_version,
                  task_state_before, stop_closed_at
           FROM watch_parent_cascade_audit_children
           WHERE cascade_id = ? ORDER BY task_id`,
        )
        .all(cascadeID) as Record<string, unknown>[]
      for (const row of rows) {
        const taskID = safeString(row["task_id"])
        const task = taskID === null
          ? null
          : (database
              .query(
                `SELECT owner_activation, watch_state, task_state, version, generation, attempts_used
                 FROM watch_tasks WHERE task_id = ?`,
              )
              .get(taskID) as Record<string, unknown> | null)
        children.push({
          taskID: taskID ?? "",
          oldOwnerActivation: safeString(row["old_owner_activation"]),
          oldGeneration: safeInteger(row["old_generation"]),
          newGeneration: safeInteger(row["new_generation"]),
          oldVersion: safeInteger(row["old_version"]),
          newVersion: safeInteger(row["new_version"]),
          sourceGrantID: safeString(row["source_grant_id"]),
          sourceGrantVersion: safeInteger(row["source_grant_version"]),
          derivedGrantID: safeString(row["derived_grant_id"]),
          derivedGrantVersion: safeInteger(row["derived_grant_version"]),
          taskStateBefore: safeString(row["task_state_before"]),
          stopClosedAt: safeInteger(row["stop_closed_at"]),
          ownerActivation: task === null ? null : safeString(task["owner_activation"]),
          watchState: task === null ? null : safeString(task["watch_state"]),
          taskState: task === null ? null : safeString(task["task_state"]),
          version: task === null ? null : safeInteger(task["version"]),
          generation: task === null ? null : safeInteger(task["generation"]),
          attemptsUsed: task === null ? null : safeInteger(task["attempts_used"]),
        })
      }
    }
    const grantRows = database
      .query(
        `SELECT grant_id, version, state, mode, scope_target_session_id
         FROM watch_delegation_grants WHERE parent_task_id = ? ORDER BY granted_at`,
      )
      .all(parentTaskID) as Record<string, unknown>[]
    return {
      available: true,
      audit,
      children,
      grants: grantRows.map((row) => ({
        grantID: safeString(row["grant_id"]),
        version: safeInteger(row["version"]),
        state: safeString(row["state"]),
        mode: safeString(row["mode"]),
        targetSessionID: safeString(row["scope_target_session_id"]),
      })),
    }
  } catch {
    return { available: false, audit: null, children: [], grants: [] }
  } finally {
    try {
      database?.close()
    } catch {
      // Inspection evidence must never fail the host action.
    }
  }
}

class InputError extends Error {}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

function inputRecord(value: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (value === undefined) return {}
  if (!isRecord(value)) throw new InputError("input must be an object")
  const known = new Set(allowed)
  for (const key of Object.keys(value)) if (!known.has(key)) throw new InputError("unexpected input key")
  return value
}

function requiredString(source: Record<string, unknown>, key: string): string {
  const value = source[key]
  if (typeof value !== "string" || value.length === 0) throw new InputError(`${key} must be a non-empty string`)
  return value
}

function optionalString(source: Record<string, unknown>, key: string): string | undefined {
  const value = source[key]
  if (value === undefined) return undefined
  if (typeof value !== "string" || value.length === 0) throw new InputError(`${key} must be a non-empty string`)
  return value
}

function requiredPositive(source: Record<string, unknown>, key: string): number {
  const value = source[key]
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0)
    throw new InputError(`${key} must be a positive integer`)
  return value
}

function optionalPositive(source: Record<string, unknown>, key: string): number | undefined {
  if (source[key] === undefined) return undefined
  return requiredPositive(source, key)
}

function requiredLiteral<const Values extends readonly string[]>(
  source: Record<string, unknown>,
  key: string,
  values: Values,
): Values[number] {
  const value = source[key]
  for (const candidate of values) if (value === candidate) return candidate
  throw new InputError(`${key} has an unknown value`)
}

const WATCH_DEFINITION = {
  id: WATCH_RPC_ID,
  methods: {
    hello: { input: { type: "object", additionalProperties: true }, output: { type: "object", additionalProperties: true } },
    enroll: { input: { type: "object", additionalProperties: true }, output: { type: "object", additionalProperties: true } },
    pauseAndAwait: { input: { type: "object", additionalProperties: true }, output: { type: "object", additionalProperties: true } },
    recovery: { input: { type: "object", additionalProperties: true }, output: { type: "object", additionalProperties: true } },
    delegation: { input: { type: "object", additionalProperties: true }, output: { type: "object", additionalProperties: true } },
    delegate: { input: { type: "object", additionalProperties: true }, output: { type: "object", additionalProperties: true } },
    childRecovery: { input: { type: "object", additionalProperties: true }, output: { type: "object", additionalProperties: true } },
    cascadeRecovery: { input: { type: "object", additionalProperties: true }, output: { type: "object", additionalProperties: true } },
    show: { input: { type: "object", additionalProperties: true }, output: { type: "object", additionalProperties: true } },
    inspect: { input: { type: "object", additionalProperties: true }, output: { type: "object", additionalProperties: true } },
    inspectChild: { input: { type: "object", additionalProperties: true }, output: { type: "object", additionalProperties: true } },
    inspectCascade: { input: { type: "object", additionalProperties: true }, output: { type: "object", additionalProperties: true } },
    grant: { input: { type: "object", additionalProperties: true }, output: { type: "object", additionalProperties: true } },
    turnState: { input: { type: "object", additionalProperties: true }, output: { type: "object", additionalProperties: true } },
    deliveryControl: { input: { type: "object", additionalProperties: true }, output: { type: "object", additionalProperties: true } },
    evidenceBarrier: { input: { type: "object", additionalProperties: true }, output: { type: "object", additionalProperties: true } },
    evidenceProbe: { input: { type: "object", additionalProperties: true }, output: { type: "object", additionalProperties: true } },
    diagnostics: { input: { type: "object", additionalProperties: true }, output: { type: "object", additionalProperties: true } },
  },
  events: {},
} as const

export async function setupWatchProbe(
  context: Plugin.Context,
  testOptions: { readonly sqliteVersion?: string } = {},
): Promise<() => Promise<void>> {
    const host = createHost(context)
    const { config } = parseConfig(host.options)
    if (!config.enabled) throw new Error("the W1 watch probe requires an enabled plugin")
    const logPath = process.env["WATCH64_PROBE_LOG"]
    const log = (record: Readonly<Record<string, unknown>>): void => {
      if (logPath === undefined || logPath.length === 0) return
      try {
        mkdirSync(dirname(logPath), { recursive: true, mode: 0o700 })
        appendFileSync(logPath, `${JSON.stringify({ at: Date.now(), ...record })}\n`, { mode: 0o600 })
      } catch {
        // Probe evidence must never fail the host action.
      }
    }

    const activationID = randomUUID()
    const ledgerPath = watchLedgerPath()
    const scopeOf = createScopeFactReader({
      configScope: config.scope,
      directory: host.location.directory,
      sessions: host.sessions,
      peers: host.storage.peers,
    })
    /**
     * W5 research timing fixture. The production config enforces a five-minute
     * minimum observation window, which would make a multi-attempt real-turn
     * probe take tens of minutes. This private entry lets the probe opt into a
     * shorter observation/window; the three-attempt cap and every safety gate
     * are unchanged, and no production config or default is modified.
     */
    const researchPolicyRaw = (host.options as { researchPolicy?: unknown } | undefined)?.researchPolicy
    const researchPolicy =
      typeof researchPolicyRaw === "object" && researchPolicyRaw !== null && !Array.isArray(researchPolicyRaw)
        ? (researchPolicyRaw as { observationMs?: unknown; windowMs?: unknown })
        : undefined
    const fixtureMs = (value: unknown): number | undefined =>
      typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= 60 * 60_000
        ? value
        : undefined
    const correctionPolicy = {
      observationMs: fixtureMs(researchPolicy?.observationMs) ?? config.watch.correctionObservationMs,
      windowMs: fixtureMs(researchPolicy?.windowMs) ?? config.watch.correctionWindowMs,
    }
    const recoveryScopeFor = async (sessionID: string) => {
      if (!(await sessionAtLocation(host.sessions, sessionID, host.location.directory))) return null
      const scope = await scopeOf(sessionID)
      return scope === null ? null : { directory: host.location.directory, peerScope: scope.scope }
    }

    let deliverySends = 0
    /**
     * Fault-controlled research seam: when held, a real correction delivery
     * awaits this promise before it calls the actual `CorrectionDeliveryPort`.
     * The probe's report labels it injected; it is never presented as a slow
     * host adapter or as a held model response.
     */
    let deliveryHold: Promise<void> | null = null
    let releaseDeliveryHold: (() => void) | null = null
    let deliveryHeldCalls = 0
    const beginDeliveryHold = (): void => {
      if (deliveryHold !== null) return
      deliveryHold = new Promise<void>((resolve) => {
        releaseDeliveryHold = resolve
      })
    }
    const endDeliveryHold = (): void => {
      const release = releaseDeliveryHold
      deliveryHold = null
      releaseDeliveryHold = null
      release?.()
    }
    let observationReads = 0
    let snapshotReads = 0
    let permissionReads = 0
    let askReads = 0
    let replyReads = 0
    let lastEvidence: RecoveryEvidence | null = null
    /** A function boundary keeps the closure write visible to the type checker. */
    const lastCollected = (): RecoveryEvidence | null => lastEvidence
    /**
     * The bucket of the recovery call currently running, or null outside one.
     * At most two entries: the collector's current A/B reads. It is cleared
     * after each call and never consulted as a stability baseline.
     */
    let currentSnapshots: SafeSnapshotSummary[] | null = null
    const pauseReports = new Map<string, Promise<TaskStopReport>>()

    interface EvidenceBarrier {
      readonly sessionID: string
      active: boolean
      reads: number
      reached: boolean
      secondEmpty: boolean | null
      readonly release: Promise<void>
      readonly releaseFn: () => void
      readonly resolveReached: () => void
    }
    let evidenceBarrier: EvidenceBarrier | null = null
    const armEvidenceBarrier = (sessionID: string): void => {
      let releaseFn!: () => void
      let resolveReached!: () => void
      const release = new Promise<void>((resolve) => {
        releaseFn = resolve
      })
      const reached = new Promise<void>((resolve) => {
        resolveReached = resolve
      })
      // Keep the reached promise referenced for the handler's await.
      void reached
      evidenceBarrier = {
        sessionID,
        active: true,
        reads: 0,
        reached: false,
        secondEmpty: null,
        release,
        releaseFn,
        resolveReached,
      }
    }
    const releaseEvidenceBarrier = (): void => {
      const barrier = evidenceBarrier
      if (barrier === null) return
      barrier.active = false
      barrier.releaseFn()
    }

    const observation: SessionObservationPort | undefined =
      host.sessionObservation === undefined
        ? undefined
        : {
            read: async (sessionID, options) => {
              snapshotReads += 1
              const evidence = await host.sessionObservation!.read(sessionID, options)
              if (currentSnapshots !== null && currentSnapshots.length < 2)
                currentSnapshots.push(safeSnapshot(evidence, sessionID))
              return evidence
            },
            diagnostics: () => host.sessionObservation!.diagnostics(),
          }
    const permissions: PermissionLookup | undefined =
      host.sessionObservation === undefined
        ? undefined
        : {
            list: async (sessionID) => {
              permissionReads += 1
              const requests = await host.permissions.list(sessionID)
              const barrier = evidenceBarrier
              if (barrier !== null && barrier.active && barrier.sessionID === sessionID) {
                barrier.reads += 1
                if (
                  shouldPausePermissionRound({
                    armed: barrier.active,
                    sessionMatches: true,
                    readIndex: barrier.reads,
                    pending: requests.length,
                  })
                ) {
                  barrier.reached = true
                  barrier.secondEmpty = true
                  barrier.resolveReached()
                  await barrier.release
                  barrier.active = false
                } else if (barrier.reads === 2) {
                  // A non-empty second read needs no pause: the collector will
                  // already fail closed with permission-pending.
                  barrier.reached = true
                  barrier.secondEmpty = requests.length === 0
                  barrier.resolveReached()
                  barrier.active = false
                }
              }
              return requests
            },
          }
    const asks: RecordStore<AskRecord> | undefined =
      host.sessionObservation === undefined
        ? undefined
        : {
            ...host.storage.asks,
            list: async () => {
              askReads += 1
              return host.storage.asks.list()
            },
          }
    const replies: RecordStore<ReplyRecord> | undefined =
      host.sessionObservation === undefined
        ? undefined
        : {
            ...host.storage.replies,
            read: async (id) => {
              replyReads += 1
              return host.storage.replies.read(id)
            },
            list: async () => {
              replyReads += 1
              return host.storage.replies.list()
            },
          }
    const source =
      observation === undefined || permissions === undefined || asks === undefined || replies === undefined
        ? undefined
        : { observation, permissions, asks, replies }

    const candidateBuilder = recoveryEvidencePortWithVerifiedTuples([W1_CANDIDATE_TUPLE])
    /**
     * H1 discriminator: the candidate factory accepts only a matching
     * appName/version/platform/arch tuple and a complete source port set.
     */
    const evidencePortAvailable = (): boolean =>
      candidateBuilder({ runtime: host.runtime, source, now: () => host.scheduler.now() }) !== undefined

    let observerRaw: ReturnType<typeof createWatchObserver> | undefined
    let observer:
      | (ReturnType<typeof createWatchObserver> & {
          readonly observationFor: (taskID: string) => WatchObservationView | null
          readonly refresh: (taskID: string) => Promise<WatchObservationView | null>
        })
      | undefined
    let executor: ReturnType<typeof createCorrectionExecutor> | undefined
    let taskStop: TaskStopCoordinator | undefined
    let watchRef: { isClosing(): boolean } | undefined
    let rpcRegistration: { dispose(): Promise<void> } | undefined

    const watch = createWatchApplication({
      ledgerPath,
      activationID,
      runtime: host.runtime,
      ...(testOptions.sqliteVersion === undefined ? {} : { sqliteVersion: testOptions.sqliteVersion }),
      now: () => host.scheduler.now(),
      onChanged: () => undefined,
      sessionAtLocation: (sessionID) =>
        sessionAtLocation(host.sessions, sessionID, host.location.directory),
      observationFor: (taskID) => observer?.observationFor(taskID) ?? null,
      policy: correctionPolicy,
      delegation: (ledger) =>
        createDelegationAuthority({
          ledger,
          sessions: host.sessions,
          scopeOf,
          activationID,
          closing: () => watchRef?.isClosing() ?? true,
          now: () => host.scheduler.now(),
        }),
      onTaskPaused: (task: WatchTaskRecord) => {
        const report = taskStop?.begin(task)
        if (report !== undefined) pauseReports.set(task.taskID, report)
        return report
      },
      recoveryPort: () => {
        const port = candidateBuilder({
          runtime: host.runtime,
          source,
          now: () => host.scheduler.now(),
        })
        const evidence = port === undefined
          ? undefined
          : async (input: { readonly sessionID: string; readonly taskID: string }) => {
              const result = await port(input)
              lastEvidence = result
              return result
            }
        return {
          scope: recoveryScopeFor,
          ...(evidence === undefined ? {} : { evidence }),
          sessionFacts: async (sessionID: string) => {
            try {
              const session = await host.sessions.get(sessionID)
              return { parentID: session.parentID ?? null, directory: session.directory }
            } catch {
              return null
            }
          },
        }
      },
    })
    watchRef = watch

    /**
     * A minimal private `peers` tool for the probe's real business turn.
     *
     * Only the `watch.report` operation is exposed; there is no enroll, pause,
     * grant, correct, transfer or resume here. It exists because this private
     * research entry does not load the production `peers` tool, while the real
     * correction gate needs the target's actual protocol participation. The
     * model calls it through the host tool path exactly like a business turn.
     */
    await host.tools.register({
      name: "peers",
      description:
        "W5 research probe: report a watched task's state or answer a correction receipt. No supervision control.",
      input: {
        type: "object",
        additionalProperties: false,
        properties: {
          action: { type: "string", enum: ["watch"] },
          watch: {
            type: "object",
            additionalProperties: false,
            properties: {
              operation: { type: "string", enum: ["report", "receipt"] },
              taskID: { type: "string" },
              expectedVersion: { type: "integer" },
              reportId: { type: "string" },
              kind: { type: "string", enum: ["begin", "progress", "waiting", "blocked", "completed"] },
              evidence: { type: "object", additionalProperties: true },
              attemptID: { type: "string" },
              correlation: { type: "string" },
            },
            required: ["operation"],
          },
        },
        required: ["action"],
      },
      async handle(input, call) {
        const source = isRecord(input) ? input : {}
        const request = isRecord(source["watch"]) ? source["watch"] : {}
        const taskID = typeof request["taskID"] === "string" ? request["taskID"] : undefined
        const expectedVersion =
          typeof request["expectedVersion"] === "number" ? request["expectedVersion"] : undefined
        const reportID = typeof request["reportId"] === "string" ? request["reportId"] : undefined
        const kind = request["kind"]
        const attemptID = typeof request["attemptID"] === "string" ? request["attemptID"] : undefined
        const correlation = typeof request["correlation"] === "string" ? request["correlation"] : undefined
        if (source["action"] !== "watch" || request["operation"] !== "report") {
          if (
            source["action"] === "watch" &&
            request["operation"] === "receipt" &&
            taskID !== undefined &&
            attemptID !== undefined &&
            correlation !== undefined
          ) {
            try {
              const outcome = await watch.receipt({
                callerSessionID: call.sessionID,
                taskID,
                attemptID,
                correlation,
              })
              const text = !outcome.ok
                ? `${outcome.failure?.reason ?? "The correction receipt was refused."} No continuation was authorized.`
                : outcome.continuePermit
                  ? "**Correction receipt recorded.** One continue permit was issued for this attempt."
                  : outcome.duplicate
                    ? "**Correction receipt already recorded.** No second continue permit was issued."
                    : `**Correction receipt recorded as seen, but no continue permit was issued.** Reason: ${outcome.refusalReason ?? "not eligible"}.`
              return {
                text,
                details: {
                  watch: {
                    ok: outcome.ok,
                    continuePermit: outcome.continuePermit,
                    duplicate: outcome.duplicate,
                    seen: outcome.seen,
                    refusalReason: outcome.refusalReason,
                    task: outcome.task === null ? null : safeTask(outcome.task),
                    failure:
                      outcome.failure === null
                        ? null
                        : { code: outcome.failure.code, reason: outcome.failure.reason },
                  },
                },
              }
            } catch {
              return {
                text: "The correction receipt failed without a typed answer.",
                details: { watch: { ok: false, failure: { code: "E_WATCH_UNAVAILABLE", reason: "receipt failed" } } },
              }
            }
          }
          return {
            text: "W5 research watch action refused: only report and receipt are exposed.",
            details: { watch: { ok: false, failure: { code: "E_WATCH_INVALID", reason: "unsupported watch action" } } },
          }
        }
        if (
          taskID === undefined ||
          expectedVersion === undefined ||
          reportID === undefined ||
          (kind !== "begin" && kind !== "progress" && kind !== "waiting" && kind !== "blocked" && kind !== "completed")
        ) {
          return {
            text: "W5 research report refused: report needs taskID, expectedVersion, reportId and kind.",
            details: { watch: { ok: false, failure: { code: "E_WATCH_INVALID", reason: "report fields missing" } } },
          }
        }
        try {
          const outcome = watch.report({
            callerSessionID: call.sessionID,
            taskID,
            expectedVersion,
            reportID,
            kind,
            evidence: isRecord(request["evidence"]) ? (request["evidence"] as never) : ({} as never),
          })
          return {
            text: outcome.ok ? "Report recorded." : `Report refused: ${outcome.failure?.reason ?? "unknown"}.`,
            details: {
              watch: {
                ok: outcome.ok,
                task: outcome.task === null ? null : safeTask(outcome.task),
                failure:
                  outcome.failure === null
                    ? null
                    : { code: outcome.failure.code, reason: outcome.failure.reason },
              },
            },
          }
        } catch {
          return {
            text: "Report failed without a typed answer.",
            details: { watch: { ok: false, failure: { code: "E_WATCH_UNAVAILABLE", reason: "report failed" } } },
          }
        }
      },
    })

    const authority = watch.correctionAuthority()
    if (authority === undefined) {
      const status = watch.status()
      throw new Error(`the W1 watch probe has no correction authority: ${status.reason ?? "ledger unavailable"}`)
    }
    const candidateGate = correctionGateWithVerifiedTuples([W5_CORRECTION_TUPLE])
    const gateStateFor = async (taskID: string): Promise<Record<string, unknown> | null> => {
      const task = watch.liveTasks().find((candidate) => candidate.taskID === taskID)
      const snapshot = authority.snapshot(taskID)
      if (task === undefined || snapshot === undefined) return null
      const status = watch.status()
      const sameLocation = await sessionAtLocation(host.sessions, task.targetSessionID, host.location.directory)
      const result = candidateGate({
        task,
        snapshot,
        observation: observer?.observationFor(taskID) ?? null,
        runtime: {
          appVersion: status.appVersion,
          platform: status.platform,
          arch: status.arch,
          sqliteVersion: status.sqliteVersion,
          journalMode: status.journalMode,
          synchronous: status.synchronous,
          busyTimeoutMs: status.busyTimeoutMs,
          filesystem: status.filesystem,
        },
        ownerActivation: activationID,
        sameLocation,
        singleHostDeclared: snapshot.grant?.deployment === "single-host-same-location",
        closing: false,
        executorReady: true,
        now: host.scheduler.now(),
        policy: correctionPolicy,
      })
      return {
        eligible: result.eligible,
        stopReason: result.stopReason,
        missingEvidence: result.missingEvidence,
        gates: result.gates.map((gate) => ({
          gate: gate.gate,
          ok: gate.ok,
          observed: gate.observed,
          required: gate.required,
        })),
        policy: result.policy,
      }
    }

    const delivery: CorrectionDeliveryPort = {
      send: async (request) => {
        // Injected research hold around the real port. `deliverySends` counts
        // only calls that actually reach the real port; `deliveryHeldCalls`
        // counts wrapper entries parked before it.
        const hold = deliveryHold
        if (hold !== null) {
          deliveryHeldCalls += 1
          await hold
        }
        deliverySends += 1
        return host.correctionDelivery.send(request)
      },
    }
    executor = createCorrectionExecutor({
      authority,
      /**
       * Source-level candidate evidence, like the evidence port above: the
       * frozen artifact's actual runtime tuple is admitted only in this private
       * research composition. Production `VERIFIED_APP_TUPLES` remains empty of
       * this build and the gate still checks every other real runtime fact.
       */
      gate: correctionGateWithVerifiedTuples([W5_CORRECTION_TUPLE]),
      observationFor: (taskID) => observer?.observationFor(taskID) ?? null,
      refreshObservation: async (taskID) => (await observer?.refresh(taskID)) ?? null,
      markOwnReservation: (taskID, fromVersion, toVersion) =>
        observer?.markOwnReservation(taskID, fromVersion, toVersion),
      sameLocation: (sessionID) => sessionAtLocation(host.sessions, sessionID, host.location.directory),
      checkDelegatedAuthority: (taskID) => watch.checkDelegatedAuthority(taskID),
      runtime: () => {
        const status = watch.status()
        return {
          appVersion: status.appVersion,
          platform: status.platform,
          arch: status.arch,
          sqliteVersion: status.sqliteVersion,
          journalMode: status.journalMode,
          synchronous: status.synchronous,
          busyTimeoutMs: status.busyTimeoutMs,
          filesystem: status.filesystem,
        }
      },
      delivery,
      activationID,
      now: () => host.scheduler.now(),
      policy: correctionPolicy,
      warn: () => undefined,
    })

    observerRaw = createWatchObserver({
      config: config.watch,
      directory: host.location.directory,
      sessions: host.sessions,
      permissions: host.permissions,
      events: host.events,
      scheduler: host.scheduler,
      store: watch,
      asks: host.storage.asks,
      replies: host.storage.replies,
      onChanged: () => undefined,
      onSample: (taskID) => executor?.kick(taskID),
      warn: () => undefined,
    })
    observer = {
      ...observerRaw,
      observationFor: (taskID) => {
        observationReads += 1
        return observerRaw!.observationFor(taskID)
      },
      refresh: (taskID) => {
        observationReads += 1
        return observerRaw!.refresh(taskID)
      },
    }
    observer.start()
    taskStop = createTaskStopCoordinator({
      executor,
      observer,
      service: watch,
      warn: () => undefined,
    })

    const handlers: {
      [K in keyof typeof WATCH_DEFINITION.methods]: (input: unknown) => Promise<unknown>
    } = {
      async hello(input: unknown) {
        inputRecord(input, [])
        return {
          ok: true,
          version: host.runtime.appVersion,
          directory: host.location.directory,
          activationID,
          enabled: config.enabled,
          runtime: {
            appName: host.runtime.appName,
            appVersion: host.runtime.appVersion,
            platform: host.runtime.platform,
            arch: host.runtime.arch,
          },
        }
      },

      async enroll(input: unknown) {
        try {
          const source = inputRecord(input, ["callerSessionID", "targetSessionID", "requestID", "goal", "mode"])
          const targetSessionID = optionalString(source, "targetSessionID")
          const mode = optionalString(source, "mode")
          const outcome = watch.enroll({
            callerSessionID: requiredString(source, "callerSessionID"),
            requestID: requiredString(source, "requestID"),
            goal: requiredString(source, "goal"),
            ...(targetSessionID === undefined ? {} : { targetSessionID }),
            ...(mode === undefined ? {} : { mode }),
          })
          log({ kind: "watch-op", op: "enroll", ok: outcome.ok, taskID: outcome.task?.taskID ?? null })
          return { ok: true, outcome: safeOutcome(outcome) }
        } catch (error) {
          if (error instanceof InputError) return { ok: false, reason: "invalid-input" }
          throw error
        }
      },

      async pauseAndAwait(input: unknown) {
        try {
          const source = inputRecord(input, ["callerSessionID", "taskID", "expectedVersion"])
          const taskID = requiredString(source, "taskID")
          const outcome = watch.control({
            callerSessionID: requiredString(source, "callerSessionID"),
            taskID,
            expectedVersion: requiredPositive(source, "expectedVersion"),
            operation: "pause",
          })
          const stop = outcome.ok ? await pauseReports.get(taskID) : undefined
          log({
            kind: "watch-op",
            op: "pause",
            ok: outcome.ok,
            taskID,
            quiesced: stop?.quiesced ?? null,
          })
          return { ok: true, outcome: safeOutcome(outcome), stop: stop === undefined ? null : safeStop(stop) }
        } catch (error) {
          if (error instanceof InputError) return { ok: false, reason: "invalid-input" }
          throw error
        }
      },

      async recovery(input: unknown) {
        try {
          const source = inputRecord(input, [
            "operation",
            "sessionID",
            "taskID",
            "mode",
            "intent",
            "expectedVersion",
            "challenge",
            "termsDigest",
            "deployment",
          ])
          const operation = requiredLiteral(source, "operation", ["view", "prepare", "confirm"] as const)
          const sessionID = requiredString(source, "sessionID")
          const taskID = requiredString(source, "taskID")
          const mode = requiredLiteral(source, "mode", ["alert", "limited-correction"] as const) as WatchModeValue
          const intent = requiredLiteral(source, "intent", ["transfer-only", "resume-monitoring"] as const) as RecoveryIntentValue
          const expectedVersion = optionalPositive(source, "expectedVersion")
          const challenge = optionalString(source, "challenge")
          const termsDigest = optionalString(source, "termsDigest")
          const deployment = optionalString(source, "deployment")
          if (operation !== "view" && expectedVersion === undefined) return { ok: false, reason: "invalid-input" }
          if (operation === "confirm" && (challenge === undefined || termsDigest === undefined))
            return { ok: false, reason: "invalid-input" }
          const request: Record<string, unknown> = {
            operation,
            branch: "ordinary",
            sessionID,
            taskID,
            mode,
            intent,
            ...(expectedVersion === undefined ? {} : { expectedVersion }),
            ...(challenge === undefined ? {} : { challenge }),
            ...(termsDigest === undefined ? {} : { termsDigest }),
            ...(deployment === undefined ? {} : { deployment }),
          }

          const beforeTask =
            operation === "confirm" ? watch.show({ sessionID, taskID }).task : null
          const beforeObservation =
            operation === "confirm" && observer !== undefined ? observer.observationFor(taskID) : null
          const beforeReads = observationReads
          const beforeCounts = { snapshots: snapshotReads, permissions: permissionReads, asks: askReads, replies: replyReads }
          const portAvailable = evidencePortAvailable()
          lastEvidence = null
          currentSnapshots = []
          let payload: WatchRecoveryPayload | undefined
          let snapshots: readonly SafeSnapshotSummary[] = []
          try {
            payload = await watchRecoveryRpc(
              {
                enabled: true,
                watch,
                sessions: host.sessions,
                directory: host.location.directory,
                scopeFor: recoveryScopeFor,
              },
              request,
            )
          } finally {
            // This bucket is the current call's two reads only.
            snapshots = currentSnapshots
            currentSnapshots = null
          }
          if (payload === undefined) throw new Error("the recovery call returned no payload")
          const afterObservation =
            operation === "confirm" && observer !== undefined ? observer.observationFor(taskID) : null
          const reads = {
            snapshots: snapshotReads - beforeCounts.snapshots,
            permissions: permissionReads - beforeCounts.permissions,
            asks: askReads - beforeCounts.asks,
            replies: replyReads - beforeCounts.replies,
          }
          let oldFinalizer: { readonly quiesced: boolean; readonly reason: string | null } | null = null
          if (operation === "confirm" && payload.ok && beforeTask !== null && beforeTask.ownership === "this-instance" && executor !== undefined) {
            oldFinalizer = await executor.finalizeTaskQuiescence({
              taskID,
              ownerActivation: activationID,
              generation: beforeTask.generation,
              drained: true,
              timedOut: false,
            })
          }
          const evidenceNow = lastCollected()
          const evidenceMissing = evidenceNow?.kind === "missing" ? evidenceNow.reason : null
          log({
            kind: "watch-op",
            op: `recovery-${operation}`,
            ok: payload.ok,
            taskID,
            // Typed contract metadata only; a transport error never reaches here.
            failureCode: payload.failure?.code ?? null,
            missingReason: payload.missingEvidence ?? evidenceMissing,
            evidenceMissing,
            portAvailable,
            snapshotsRead: reads.snapshots,
            assistantReads: observationReads - beforeReads,
            challenge: operation === "prepare" && payload.challenge !== null,
            oldFinalizerQuiesced: oldFinalizer?.quiesced ?? null,
          })
          return {
            ok: true,
            operation,
            payload: safeRecovery(payload, operation),
            challenge: operation === "prepare" ? (payload.challenge?.challenge ?? null) : null,
            termsDigest: operation === "prepare" ? (payload.challenge?.termsDigest ?? null) : null,
            evidence: safeEvidence(evidenceNow),
            evidenceMissing,
            portAvailable,
            snapshots,
            reads,
            observerBefore: safeObservation(beforeObservation),
            observerAfter: safeObservation(afterObservation),
            observationReads: observationReads - beforeReads,
            oldTask: safeTask(beforeTask),
            oldFinalizer,
          }
        } catch (error) {
          if (error instanceof InputError) return { ok: false, reason: "invalid-input" }
          throw error
        }
      },

      async show(input: unknown) {
        try {
          const source = inputRecord(input, ["sessionID", "taskID"])
          const taskID = optionalString(source, "taskID")
          const outcome = watch.show({
            sessionID: requiredString(source, "sessionID"),
            ...(taskID === undefined ? {} : { taskID }),
          })
          return { ok: true, outcome: safeOutcome(outcome) }
        } catch (error) {
          if (error instanceof InputError) return { ok: false, reason: "invalid-input" }
          throw error
        }
      },

      async inspect(input: unknown) {
        try {
          const source = inputRecord(input, ["sessionID", "taskID"])
          const sessionID = requiredString(source, "sessionID")
          const taskID = requiredString(source, "taskID")
          const outcome = watch.show({ sessionID, taskID })
          const pending =
            outcome.ok && outcome.task !== null
              ? readPendingReview(ledgerPath, taskID)
              : { available: true, pendingReview: false, expiresAt: null, ownerActivation: null }
          log({
            kind: "watch-op",
            op: "inspect",
            ok: outcome.ok,
            taskID,
            pendingReview: pending.available ? pending.pendingReview : null,
          })
          return {
            ok: true,
            outcome: safeOutcome(outcome),
            inspection:
              outcome.ok && outcome.task !== null
                ? {
                    available: pending.available,
                    pendingReview: pending.available ? pending.pendingReview : false,
                    expiresAt: pending.expiresAt,
                    ownerActivation: pending.ownerActivation,
                  }
                : null,
          }
        } catch (error) {
          if (error instanceof InputError) return { ok: false, reason: "invalid-input" }
          throw error
        }
      },

      async delegation(input: unknown) {
        try {
          if (!isRecord(input)) throw new InputError("input must be an object")
          const operation = requiredLiteral(input, "operation", ["view", "prepare", "confirm", "revoke"] as const)
          const allowed =
            operation === "view"
              ? ["operation", "sessionID", "parentTaskID"]
              : operation === "revoke"
                ? ["operation", "sessionID", "parentTaskID", "expectedVersion", "targetSessionID"]
                : [
                    "operation",
                    "sessionID",
                    "parentTaskID",
                    "expectedVersion",
                    "targetSessionID",
                    "mode",
                    "deployment",
                    ...(operation === "confirm"
                      ? ["challenge", "generation", "termsDigest", "scopeDirectory", "scopePeerScope"]
                      : []),
                  ]
          inputRecord(input, allowed)
          const sessionID = requiredString(input, "sessionID")
          const parentTaskID = requiredString(input, "parentTaskID")
          const deps = {
            enabled: true,
            watch,
            sessions: host.sessions,
            directory: host.location.directory,
          }
          if (operation === "view") {
            const view = await watchDelegationViewRpc(deps, { sessionID, parentTaskID })
            log({
              kind: "watch-op",
              op: "delegation-view",
              ok: view.ok,
              parentTaskID,
              failureCode: view.failure?.code ?? null,
            })
            return {
              ok: true,
              operation,
              delegationOk: view.ok,
              view: safeDelegationView(view),
              challenge: null,
              grant: null,
              task: null,
              failure:
                view.failure === null ? null : { code: view.failure.code, reason: view.failure.reason },
            }
          }
          const expectedVersion = requiredPositive(input, "expectedVersion")
          const targetSessionID = requiredString(input, "targetSessionID")
          const request: Record<string, unknown> = {
            operation,
            sessionID,
            parentTaskID,
            expectedVersion,
            targetSessionID,
          }
          if (operation !== "revoke") {
            request["mode"] = requiredLiteral(input, "mode", ["alert", "limited-correction"] as const)
            const deployment = optionalString(input, "deployment")
            if (deployment !== undefined) request["deployment"] = deployment
          }
          if (operation === "confirm") {
            request["challenge"] = requiredString(input, "challenge")
            request["generation"] = requiredPositive(input, "generation")
            request["termsDigest"] = requiredString(input, "termsDigest")
            request["scopeDirectory"] = requiredString(input, "scopeDirectory")
            request["scopePeerScope"] = requiredString(input, "scopePeerScope")
          }
          const payload = await watchDelegationRpc(deps, request)
          log({
            kind: "watch-op",
            op: `delegation-${operation}`,
            ok: payload.ok,
            parentTaskID,
            failureCode: payload.failure?.code ?? null,
            challenge: operation === "prepare" && payload.challenge !== null,
          })
          return {
            ok: true,
            operation,
            delegationOk: payload.ok,
            view: null,
            challenge: operation === "prepare" && payload.challenge !== null ? payload.challenge : null,
            grant: payload.grant === null ? null : safeDelegationGrant(payload.grant),
            task: safeTask(payload.task),
            failure:
              payload.failure === null
                ? null
                : { code: payload.failure.code, reason: payload.failure.reason },
            review: {
              deploymentRequired: payload.review.deploymentRequired,
              derivesCorrectionGrant: payload.review.derivesCorrectionGrant,
            },
          }
        } catch (error) {
          if (error instanceof InputError) return { ok: false, reason: "invalid-input" }
          throw error
        }
      },

      async delegate(input: unknown) {
        try {
          const source = inputRecord(input, [
            "callerSessionID",
            "parentTaskID",
            "targetSessionID",
            "requestID",
            "goal",
            "mode",
            "expectedVersion",
          ])
          const mode = optionalString(source, "mode")
          const outcome = await watch.delegate({
            callerSessionID: requiredString(source, "callerSessionID"),
            parentTaskID: requiredString(source, "parentTaskID"),
            targetSessionID: requiredString(source, "targetSessionID"),
            requestID: requiredString(source, "requestID"),
            goal: requiredString(source, "goal"),
            ...(mode === undefined ? {} : { mode }),
            expectedVersion: requiredPositive(source, "expectedVersion"),
          })
          log({
            kind: "watch-op",
            op: "delegate",
            ok: outcome.ok,
            taskID: outcome.task?.taskID ?? null,
            failureCode: outcome.failure?.code ?? null,
          })
          return { ok: true, outcome: safeOutcome(outcome) }
        } catch (error) {
          if (error instanceof InputError) return { ok: false, reason: "invalid-input" }
          throw error
        }
      },

      async childRecovery(input: unknown) {
        try {
          const source = inputRecord(input, [
            "operation",
            "sessionID",
            "parentTaskID",
            "childTaskID",
            "mode",
            "intent",
            "expectedVersion",
            "expectedParentVersion",
            "challenge",
            "termsDigest",
          ])
          const operation = requiredLiteral(source, "operation", ["view", "prepare", "confirm"] as const)
          const sessionID = requiredString(source, "sessionID")
          const parentTaskID = requiredString(source, "parentTaskID")
          const childTaskID = requiredString(source, "childTaskID")
          const mode = requiredLiteral(source, "mode", ["alert", "limited-correction"] as const) as WatchModeValue
          const intent = requiredLiteral(source, "intent", [
            "transfer-only",
            "resume-monitoring",
          ] as const) as RecoveryIntentValue
          const expectedVersion = optionalPositive(source, "expectedVersion")
          const expectedParentVersion = optionalPositive(source, "expectedParentVersion")
          const challenge = optionalString(source, "challenge")
          const termsDigest = optionalString(source, "termsDigest")
          if (operation !== "view" && expectedVersion === undefined) {
            return { ok: false, reason: "invalid-input" }
          }
          if (operation !== "view" && expectedParentVersion === undefined) {
            return { ok: false, reason: "invalid-input" }
          }
          if (operation === "confirm" && (challenge === undefined || termsDigest === undefined)) {
            return { ok: false, reason: "invalid-input" }
          }
          const request: Record<string, unknown> = {
            operation,
            branch: "child-rebind",
            sessionID,
            parentTaskID,
            childTaskID,
            mode,
            intent,
            ...(expectedVersion === undefined ? {} : { expectedVersion }),
            ...(expectedParentVersion === undefined ? {} : { expectedParentVersion }),
            ...(challenge === undefined ? {} : { challenge }),
            ...(termsDigest === undefined ? {} : { termsDigest }),
          }

          const beforeView =
            operation === "confirm"
              ? await watch.delegationView({ sessionID, parentTaskID })
              : null
          const beforeTask =
            beforeView === null
              ? null
              : (beforeView.children.find((child) => child.taskID === childTaskID)?.task ?? null)
          const beforeObservation =
            operation === "confirm" && observer !== undefined ? observer.observationFor(childTaskID) : null
          const beforeReads = observationReads
          const beforeCounts = {
            snapshots: snapshotReads,
            permissions: permissionReads,
            asks: askReads,
            replies: replyReads,
          }
          const portAvailable = evidencePortAvailable()
          lastEvidence = null
          currentSnapshots = []
          let payload: WatchRecoveryPayload | undefined
          let snapshots: readonly SafeSnapshotSummary[] = []
          try {
            payload = await watchRecoveryRpc(
              {
                enabled: true,
                watch,
                sessions: host.sessions,
                directory: host.location.directory,
                scopeFor: recoveryScopeFor,
              },
              request,
            )
          } finally {
            snapshots = currentSnapshots
            currentSnapshots = null
          }
          if (payload === undefined) throw new Error("the child recovery call returned no payload")
          const afterObservation =
            operation === "confirm" && observer !== undefined ? observer.observationFor(childTaskID) : null
          const reads = {
            snapshots: snapshotReads - beforeCounts.snapshots,
            permissions: permissionReads - beforeCounts.permissions,
            asks: askReads - beforeCounts.asks,
            replies: replyReads - beforeCounts.replies,
          }
          let oldFinalizer: { readonly quiesced: boolean; readonly reason: string | null } | null = null
          if (
            operation === "confirm" &&
            payload.ok &&
            beforeTask !== null &&
            beforeTask.ownership === "this-instance" &&
            executor !== undefined
          ) {
            oldFinalizer = await executor.finalizeTaskQuiescence({
              taskID: childTaskID,
              ownerActivation: activationID,
              generation: beforeTask.generation,
              drained: true,
              timedOut: false,
            })
          }
          const evidenceNow = lastCollected()
          const evidenceMissing = evidenceNow?.kind === "missing" ? evidenceNow.reason : null
          log({
            kind: "watch-op",
            op: `child-recovery-${operation}`,
            ok: payload.ok,
            taskID: childTaskID,
            failureCode: payload.failure?.code ?? null,
            missingReason: payload.missingEvidence ?? evidenceMissing,
            evidenceMissing,
            portAvailable,
            snapshotsRead: reads.snapshots,
            assistantReads: observationReads - beforeReads,
            challenge: operation === "prepare" && payload.challenge !== null,
            oldFinalizerQuiesced: oldFinalizer?.quiesced ?? null,
          })
          return {
            ok: true,
            operation,
            payload: safeRecovery(payload, operation),
            challenge: operation === "prepare" ? (payload.challenge?.challenge ?? null) : null,
            termsDigest: operation === "prepare" ? (payload.challenge?.termsDigest ?? null) : null,
            evidence: safeEvidence(evidenceNow),
            evidenceMissing,
            portAvailable,
            snapshots,
            reads,
            observerBefore: safeObservation(beforeObservation),
            observerAfter: safeObservation(afterObservation),
            observationReads: observationReads - beforeReads,
            oldTask: safeTask(beforeTask),
            oldFinalizer,
          }
        } catch (error) {
          if (error instanceof InputError) return { ok: false, reason: "invalid-input" }
          throw error
        }
      },

      async cascadeRecovery(input: unknown) {
        try {
          const source = inputRecord(input, [
            "operation",
            "sessionID",
            "parentTaskID",
            "mode",
            "intent",
            "expectedVersion",
            "challenge",
            "termsDigest",
          ])
          const operation = requiredLiteral(source, "operation", ["view", "prepare", "confirm"] as const)
          const sessionID = requiredString(source, "sessionID")
          const parentTaskID = requiredString(source, "parentTaskID")
          const mode = requiredLiteral(source, "mode", ["alert", "limited-correction"] as const) as WatchModeValue
          const intent = requiredLiteral(source, "intent", [
            "transfer-only",
            "resume-monitoring",
          ] as const) as RecoveryIntentValue
          const expectedVersion = optionalPositive(source, "expectedVersion")
          const challenge = optionalString(source, "challenge")
          const termsDigest = optionalString(source, "termsDigest")
          if (operation !== "view" && expectedVersion === undefined) {
            return { ok: false, reason: "invalid-input" }
          }
          if (operation === "confirm" && (challenge === undefined || termsDigest === undefined)) {
            return { ok: false, reason: "invalid-input" }
          }
          const request: Record<string, unknown> = {
            operation,
            branch: "parent-cascade",
            sessionID,
            parentTaskID,
            mode,
            intent,
            ...(expectedVersion === undefined ? {} : { expectedVersion }),
            ...(challenge === undefined ? {} : { challenge }),
            ...(termsDigest === undefined ? {} : { termsDigest }),
          }

          const beforeTask =
            operation === "confirm" ? watch.show({ sessionID, taskID: parentTaskID }).task : null
          const beforeObservation =
            operation === "confirm" && observer !== undefined ? observer.observationFor(parentTaskID) : null
          const beforeReads = observationReads
          const beforeCounts = {
            snapshots: snapshotReads,
            permissions: permissionReads,
            asks: askReads,
            replies: replyReads,
          }
          const portAvailable = evidencePortAvailable()
          lastEvidence = null
          currentSnapshots = []
          let payload: WatchRecoveryPayload | undefined
          let snapshots: readonly SafeSnapshotSummary[] = []
          try {
            payload = await watchRecoveryRpc(
              {
                enabled: true,
                watch,
                sessions: host.sessions,
                directory: host.location.directory,
                scopeFor: recoveryScopeFor,
              },
              request,
            )
          } finally {
            snapshots = currentSnapshots
            currentSnapshots = null
          }
          if (payload === undefined) throw new Error("the cascade recovery call returned no payload")
          const afterObservation =
            operation === "confirm" && observer !== undefined ? observer.observationFor(parentTaskID) : null
          const reads = {
            snapshots: snapshotReads - beforeCounts.snapshots,
            permissions: permissionReads - beforeCounts.permissions,
            asks: askReads - beforeCounts.asks,
            replies: replyReads - beforeCounts.replies,
          }
          let oldFinalizer: { readonly quiesced: boolean; readonly reason: string | null } | null = null
          if (
            operation === "confirm" &&
            payload.ok &&
            beforeTask !== null &&
            beforeTask.ownership === "this-instance" &&
            executor !== undefined
          ) {
            oldFinalizer = await executor.finalizeTaskQuiescence({
              taskID: parentTaskID,
              ownerActivation: activationID,
              generation: beforeTask.generation,
              drained: true,
              timedOut: false,
            })
          }
          const evidenceNow = lastCollected()
          const evidenceMissing = evidenceNow?.kind === "missing" ? evidenceNow.reason : null
          log({
            kind: "watch-op",
            op: `cascade-recovery-${operation}`,
            ok: payload.ok,
            taskID: parentTaskID,
            failureCode: payload.failure?.code ?? null,
            missingReason: payload.missingEvidence ?? evidenceMissing,
            evidenceMissing,
            portAvailable,
            snapshotsRead: reads.snapshots,
            assistantReads: observationReads - beforeReads,
            challenge: operation === "prepare" && payload.challenge !== null,
            oldFinalizerQuiesced: oldFinalizer?.quiesced ?? null,
          })
          return {
            ok: true,
            operation,
            payload: safeRecovery(payload, operation),
            challenge: operation === "prepare" ? (payload.challenge?.challenge ?? null) : null,
            termsDigest: operation === "prepare" ? (payload.challenge?.termsDigest ?? null) : null,
            evidence: safeEvidence(evidenceNow),
            evidenceMissing,
            portAvailable,
            snapshots,
            reads,
            observerBefore: safeObservation(beforeObservation),
            observerAfter: safeObservation(afterObservation),
            observationReads: observationReads - beforeReads,
            oldTask: safeTask(beforeTask),
            oldFinalizer,
          }
        } catch (error) {
          if (error instanceof InputError) return { ok: false, reason: "invalid-input" }
          throw error
        }
      },

      async inspectChild(input: unknown) {
        try {
          const source = inputRecord(input, ["sessionID", "parentTaskID", "childTaskID"])
          const sessionID = requiredString(source, "sessionID")
          const parentTaskID = requiredString(source, "parentTaskID")
          const childTaskID = requiredString(source, "childTaskID")
          const view = await watch.delegationView({ sessionID, parentTaskID })
          const childEntry = view.children.find((entry) => entry.taskID === childTaskID)
          // The delegation view is the visibility boundary. Do not touch the
          // ledger for a caller/parent/child the view does not show.
          if (!view.ok || view.parentTaskID !== parentTaskID || childEntry === undefined) {
            log({
              kind: "watch-op",
              op: "inspect-child",
              ok: false,
              taskID: childTaskID,
              pendingReview: null,
            })
            return {
              ok: true,
              view: null,
              child: null,
              binding: emptyChildBinding(),
              inspection: {
                available: false,
                pendingReview: null,
                expiresAt: null,
                ownerMatches: null,
                parentTaskID: null,
                childTaskID: null,
                sourceGrantID: null,
                sourceGrantVersion: null,
                sourceGrantMode: null,
                intent: null,
                hostInboxOrdinal: null,
                hostRevision: null,
              },
            }
          }
          const child = childEntry.task
          const pending = readPendingDelegatedReview(ledgerPath, childTaskID)
          const binding = readChildBinding(ledgerPath, childTaskID)
          const pendingReview = pending.available ? pending.pendingReview : null
          const ownerMatches =
            pending.available && pending.ownerActivation !== null
              ? pending.ownerActivation === activationID
              : null
          log({
            kind: "watch-op",
            op: "inspect-child",
            ok: true,
            taskID: childTaskID,
            pendingReview,
          })
          return {
            ok: true,
            view: safeDelegationView(view),
            child: safeTask(child),
            binding,
            inspection: {
              available: pending.available,
              pendingReview,
              expiresAt: pending.expiresAt,
              ownerMatches,
              parentTaskID: pending.parentTaskID,
              childTaskID: pending.childTaskID,
              sourceGrantID: pending.sourceGrantID,
              sourceGrantVersion: pending.sourceGrantVersion,
              sourceGrantMode: pending.sourceGrantMode,
              intent: pending.intent,
              hostInboxOrdinal: pending.hostInboxOrdinal,
              hostRevision: pending.hostRevision,
            },
          }
        } catch (error) {
          if (error instanceof InputError) return { ok: false, reason: "invalid-input" }
          throw error
        }
      },

      async inspectCascade(input: unknown) {
        try {
          const source = inputRecord(input, ["sessionID", "parentTaskID"])
          const sessionID = requiredString(source, "sessionID")
          const parentTaskID = requiredString(source, "parentTaskID")
          const view = await watch.delegationView({ sessionID, parentTaskID })
          if (!view.ok || view.parentTaskID !== parentTaskID || view.children.length === 0) {
            log({
              kind: "watch-op",
              op: "inspect-cascade",
              ok: false,
              taskID: parentTaskID,
              audit: false,
            })
            return { ok: true, available: false, view: null, audit: null, children: [], grants: [] }
          }
          const audit = readCascadeAudit(ledgerPath, parentTaskID)
          log({
            kind: "watch-op",
            op: "inspect-cascade",
            ok: true,
            taskID: parentTaskID,
            audit: audit.audit !== null,
          })
          return {
            ok: true,
            available: audit.available,
            view: safeDelegationView(view),
            audit: audit.audit,
            children: audit.children,
            grants: audit.grants,
          }
        } catch (error) {
          if (error instanceof InputError) return { ok: false, reason: "invalid-input" }
          throw error
        }
      },

      async grant(input: unknown) {
        try {
          const source = inputRecord(input, [
            "operation",
            "sessionID",
            "taskID",
            "expectedVersion",
            "deployment",
            "challenge",
            "generation",
            "termsDigest",
          ])
          const payload = await watchGrantRpc(
            {
              enabled: true,
              watch,
              sessions: host.sessions,
              directory: host.location.directory,
            },
            source,
          )
          log({
            kind: "watch-op",
            op: `grant-${String(source["operation"] ?? "?")}`,
            ok: payload.ok,
            failureCode: payload.failure?.code ?? null,
          })
          return {
            ok: true,
            grantOk: payload.ok,
            challenge: payload.challenge === null ? null : payload.challenge.challenge,
            termsDigest: payload.challenge === null ? null : payload.challenge.termsDigest,
            expectedVersion: payload.challenge === null ? null : payload.challenge.expectedVersion,
            challengeGeneration: payload.challenge === null ? null : payload.challenge.generation,
            task: safeTask(payload.task),
            failure:
              payload.failure === null
                ? null
                : { code: payload.failure.code, reason: payload.failure.reason },
          }
        } catch (error) {
          if (error instanceof InputError) return { ok: false, reason: "invalid-input" }
          throw error
        }
      },

      /**
       * Read-only probe observation: the watchdog's own sample, the executor's
       * stop record for the current generation, the safe attempt phases and the
       * S1 host execution/form fence. No goal, prompt, correlation, nonce or raw
       * row leaves this method.
       */
      async turnState(input: unknown) {
        try {
          const source = inputRecord(input, ["sessionID", "taskID"])
          const sessionID = requiredString(source, "sessionID")
          const taskID = requiredString(source, "taskID")
          const shown = watch.show({ sessionID, taskID })
          if (!shown.ok || shown.task === null) {
            return { ok: true, available: false, task: null, observation: null, stop: null, attempts: null, grant: null, host: null }
          }
          const task = shown.task
          const rawObservation = observer === undefined ? null : observer.observationFor(taskID)
          const observation =
            rawObservation === null
              ? null
              : {
                  ...safeObservation(rawObservation),
                  waits: rawObservation.waits.map((wait) => ({
                    source: wait.source,
                    object: wait.object,
                    status: wait.status,
                  })),
                }
          const snapshot = authority.snapshot(taskID)
          const open = snapshot === undefined ? null : snapshot.attempts.some(isCorrectionAttemptOpen)
          const attempts =
            snapshot === undefined
              ? null
              : snapshot.attempts.map((attempt): SafeCorrectionAttempt => ({
                  ordinal: attempt.ordinal,
                  phase: attempt.phase,
                  reservedAt: attempt.reservedAt,
                  claimedAt: attempt.claimedAt ?? null,
                  claimedGeneration: attempt.claimedGeneration ?? null,
                  acceptedAt: attempt.acceptedAt ?? null,
                  receiptAt: attempt.receiptAt ?? null,
                  receiptPermitAt: attempt.receiptPermitAt ?? null,
                  receiptRefusalReason: attempt.receiptRefusalReason ?? null,
                  lastSeenReason: attempt.lastSeenReason ?? null,
                  recoveredAt: attempt.recoveredAt ?? null,
                  closedAt: attempt.closedAt ?? null,
                  stopReason: attempt.stopReason ?? null,
                }))
          const grant =
            snapshot === undefined || snapshot.grant === null
              ? null
              : {
                  state: snapshot.grant.state,
                  version: snapshot.grant.version,
                  generation: snapshot.grant.generation,
                  mode: snapshot.grant.mode,
                  deployment: snapshot.grant.deployment,
                }
          const stop = readExecutorStop(ledgerPath, taskID, task.generation, activationID)
          const gate = await gateStateFor(taskID)
          let hostFacts: SafeSnapshotSummary | null = null
          if (host.sessionObservation !== undefined) {
            try {
              hostFacts = safeSnapshot(
                await host.sessionObservation.read(task.targetSessionID),
                task.targetSessionID,
              )
            } catch {
              hostFacts = null
            }
          }
          log({
            kind: "watch-op",
            op: "turn-state",
            taskID,
            stopState: stop.state,
            attemptCount: attempts === null ? null : attempts.length,
            observationState: observation === null ? null : observation.state,
            observationReason: observation === null ? null : observation.reason,
            observationPartial: observation === null ? null : observation.waitsPartial,
            gateStop: gate === null ? null : gate["stopReason"],
            open,
          })
          return {
            ok: true,
            available: true,
            task: safeTask(task),
            observation,
            stop,
            attempts,
            open,
            grant,
            gate,
            view: {
              attempts: task.attempts,
              correction: {
                actual: task.correction.actual,
                phase: task.correction.phase,
                attempts: task.correction.attempts,
                stop:
                  task.correction.stop === null
                    ? null
                    : {
                        reason: task.correction.stop.reason,
                        missingEvidence: task.correction.stop.missingEvidence,
                      },
                history: task.correction.history.map((attempt) => ({
                  ordinal: attempt.ordinal,
                  phase: attempt.phase,
                })),
              },
            },
            host: hostFacts,
          }
        } catch (error) {
          if (error instanceof InputError) return { ok: false, reason: "invalid-input" }
          throw error
        }
      },

      /** Injected research seam: park a real correction delivery before its real port call. */
      async deliveryControl(input: unknown) {
        try {
          const source = inputRecord(input, ["operation"])
          const operation = requiredLiteral(source, "operation", ["hold", "release"] as const)
          if (operation === "hold") beginDeliveryHold()
          else endDeliveryHold()
          log({ kind: "watch-op", op: "delivery-control", held: deliveryHold !== null, calls: deliveryHeldCalls })
          return { ok: true, held: deliveryHold !== null, calls: deliveryHeldCalls }
        } catch (error) {
          if (error instanceof InputError) return { ok: false, reason: "invalid-input" }
          throw error
        }
      },

      async evidenceBarrier(input: unknown) {
        try {
          const request = inputRecord(input, ["operation", "sessionID"])
          const operation = requiredLiteral(request, "operation", ["arm", "status", "release"] as const)
          if (operation === "arm") {
            armEvidenceBarrier(requiredString(request, "sessionID"))
          } else if (operation === "release") {
            releaseEvidenceBarrier()
          }
          const barrier = evidenceBarrier
          return {
            ok: true,
            armed: barrier?.active === true,
            sessionID: barrier?.sessionID ?? null,
            reads: barrier?.reads ?? 0,
            reached: barrier?.reached === true,
            secondEmpty: barrier?.secondEmpty ?? null,
            released: operation === "release" || barrier?.active === false,
          }
        } catch (error) {
          if (error instanceof InputError) return { ok: false, reason: "invalid-input" }
          throw error
        }
      },

      async evidenceProbe(input: unknown) {
        try {
          const request = inputRecord(input, ["sessionID"])
          const sessionID = requiredString(request, "sessionID")
          if (!(await sessionAtLocation(host.sessions, sessionID, host.location.directory))) {
            return { ok: true, available: false, reason: "not-local", evidence: null, reads: null }
          }
          if (source === undefined) {
            return { ok: true, available: false, reason: "no-source", evidence: null, reads: null }
          }
          const before = {
            snapshots: snapshotReads,
            permissions: permissionReads,
            asks: askReads,
            replies: replyReads,
          }
          let evidence: RecoveryEvidence
          try {
            evidence = await collectRecoveryEvidence(source, sessionID, { now: () => host.scheduler.now() })
          } catch {
            return { ok: true, available: false, reason: "collector-failed", evidence: null, reads: null }
          }
          const safe = safeEvidence(evidence)
          const reads = {
            snapshots: snapshotReads - before.snapshots,
            permissions: permissionReads - before.permissions,
            asks: askReads - before.asks,
            replies: replyReads - before.replies,
          }
          log({
            kind: "watch-op",
            op: "evidence-probe",
            sessionID,
            evidenceKind: evidence.kind,
            evidenceReason: evidence.kind === "missing" ? evidence.reason : null,
            revision: evidence.kind === "stable" ? evidence.revision : null,
            permissionReads: reads.permissions,
            snapshotReads: reads.snapshots,
          })
          return {
            ok: true,
            available: true,
            evidence: safe,
            kind: evidence.kind,
            reason: evidence.kind === "missing" ? evidence.reason : null,
            detail: evidence.kind === "missing" ? evidence.detail : null,
            observedAt: evidence.kind === "stable" ? evidence.observedAt : null,
            revision: evidence.kind === "stable" ? evidence.revision : null,
            executionState: safe?.executionState ?? null,
            directory: safe?.directory ?? null,
            reads,
          }
        } catch (error) {
          if (error instanceof InputError) return { ok: false, reason: "invalid-input" }
          throw error
        }
      },

      async diagnostics(input: unknown) {
        inputRecord(input, [])
        return {
          ok: true,
          deliverySends,
          deliveryPortCalls: deliverySends,
          deliveryHeldCalls,
          observationReads,
          counts: {
            snapshots: snapshotReads,
            permissions: permissionReads,
            asks: askReads,
            replies: replyReads,
          },
          evidence: safeEvidence(lastEvidence),
          evidenceMissing: lastEvidence?.kind === "missing" ? lastEvidence.reason : null,
          portAvailable: evidencePortAvailable(),
          runtime: {
            appName: host.runtime.appName,
            appVersion: host.runtime.appVersion,
            platform: host.runtime.platform,
            arch: host.runtime.arch,
          },
          watch: {
            appVersion: host.runtime.appVersion,
            platform: host.runtime.platform,
            arch: host.runtime.arch,
            status: watch.status(),
          },
        }
      },
    }

    rpcRegistration = await context.rpc.register(WATCH_DEFINITION, handlers)
    log({
      kind: "setup",
      version: host.runtime.appVersion,
      appName: host.runtime.appName,
      platform: host.runtime.platform,
      arch: host.runtime.arch,
      directory: host.location.directory,
    })

    return async () => {
      watch.beginClosing()
      // An injected delivery hold or evidence barrier must not outlive the
      // activation or shutdown would wait for a probe that is already gone.
      endDeliveryHold()
      releaseEvidenceBarrier()
      executor?.beginStopping()
      observer?.dispose()
      await rpcRegistration?.dispose()
      const shutdown = await coordinateWatchShutdown({
        executor,
        observer,
        watch,
        disposeLedger: () => watch.dispose(),
        warn: () => undefined,
        timeoutMs: 5_000,
      })
      log({
        kind: "cleanup",
        outcome: shutdown.outcome,
        reportQuiesced: shutdown.report?.quiesced ?? null,
      })
      if (shutdown.outcome === "retained") void shutdown.cleanup.catch(() => undefined)
    }
}

export default {
  id: "session-peers-watchdog-64-watch-probe",
  setup: (context: Plugin.Context) => setupWatchProbe(context),
} satisfies Plugin.Plugin
