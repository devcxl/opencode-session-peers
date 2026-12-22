/**
 * Atomic responsibility recovery in the private ledger.
 *
 * A recovery is not a retry and not a force takeover. Prepare issues one
 * short-lived challenge only after the old executor has a real quiescence
 * proof and no unresolved attempt/receipt. Confirm consumes it in one
 * transaction: same task/target/session/goal, generation+1, old grant revoked,
 * and a new limited-correction grant only when this exact review carried its
 * terms. No model consent, stop proof or consumed boolean is accepted.
 */

import type { Database } from "bun:sqlite"
import { createHash, randomUUID } from "node:crypto"

import {
  WATCH_CORRECTION_TERMS,
  readIdentifier,
  type WatchMode,
  type WatchTaskRecord,
} from "../domain/watch.ts"
import { correctionTermsDigestFor } from "./correction-terms.ts"
import type { WatchLedgerErrorCode } from "./ledger.ts"
import {
  readRecoveryAuditHostFence,
  readRecoveryHostFence,
  readRecoveryIntent,
  readRecoveryMode,
  recoveryTermsDigest,
  WATCH_RECOVERY_TERMS,
  type RecoveryAuditHostFence,
  type RecoveryHostFence,
  type RecoveryIntent,
} from "./recovery.ts"

export class LedgerRecoveryFailure extends Error {
  constructor(
    readonly code: WatchLedgerErrorCode,
    readonly detail: string,
  ) {
    super(detail)
    this.name = "LedgerRecoveryFailure"
  }
}

export interface RecoveryTaskRow {
  readonly task_id: string
  readonly ledger_id: string
  readonly initiator_session_id: string
  readonly target_session_id: string
  readonly goal: string
  readonly mode: string
  readonly watch_state: string
  readonly task_state: string
  readonly version: number
  readonly generation: number
  readonly attempts_used: number
  readonly owner_activation: string
  readonly created_at: number
  readonly updated_at: number
  readonly completed_at: number | null
  readonly ended_at: number | null
}

export interface RecoveryLedgerHost {
  readonly db: Database
  readonly ledgerId: string
  now(): number
  taskRow(taskID: string): RecoveryTaskRow | null
  task(taskID: string): WatchTaskRecord
}

export interface RecoveryPrepareInput {
  readonly taskId: string
  readonly callerSessionId: string
  readonly oldOwnerActivation: string
  readonly oldGeneration: number
  readonly expectedVersion: number
  readonly newOwnerActivation: string
  readonly targetSessionId: string
  readonly directory: string
  readonly peerScope: string
  readonly mode: WatchMode
  readonly intent: RecoveryIntent
  readonly deployment?: "single-host-same-location"
  readonly hostContractVersion?: number
  readonly hostBootID?: string
  readonly hostIncarnation?: string
  readonly hostRevision?: number
  readonly hostInboxFrontier?: number
  readonly hostInboxOrdinal?: number
  readonly hostInboxCoverage?: "exact" | "live"
  readonly at: number
  readonly ttlMs?: number
}

export interface RecoveryConfirmInput {
  readonly challenge: string
  readonly taskId: string
  readonly callerSessionId: string
  readonly oldOwnerActivation: string
  readonly oldGeneration: number
  readonly expectedVersion: number
  readonly newOwnerActivation: string
  readonly targetSessionId: string
  readonly directory: string
  readonly peerScope: string
  readonly mode: WatchMode
  readonly intent: RecoveryIntent
  readonly deployment?: "single-host-same-location"
  readonly termsDigest: string
  readonly hostContractVersion?: number
  readonly hostBootID?: string
  readonly hostIncarnation?: string
  readonly hostRevision?: number
  readonly hostInboxFrontier?: number
  readonly hostInboxOrdinal?: number
  readonly hostInboxCoverage?: "exact" | "live"
  readonly at: number
}

export interface RecoveryChallengeRecord {
  readonly challenge: string
  readonly taskID: string
  readonly callerSessionID: string
  readonly oldOwnerActivation: string
  readonly oldGeneration: number
  readonly expectedTaskVersion: number
  readonly newOwnerActivation: string
  readonly targetSessionID: string
  readonly directory: string
  readonly peerScope: string
  readonly mode: WatchMode
  readonly intent: RecoveryIntent
  readonly deployment?: "single-host-same-location"
  readonly termsDigest: string
  readonly grantTermsDigest: string | null
  readonly reviewSummary: string
  readonly hostFence: RecoveryHostFence | null
  readonly createdAt: number
  readonly expiresAt: number
}

export interface RecoveryAuditRecord {
  readonly recoveryID: string
  readonly taskID: string
  readonly oldOwnerActivation: string
  readonly oldGeneration: number
  readonly newOwnerActivation: string
  readonly newGeneration: number
  readonly oldTaskVersion: number
  readonly newTaskVersion: number
  readonly mode: WatchMode
  readonly intent: RecoveryIntent
  readonly deployment: "single-host-same-location" | null
  readonly termsDigest: string
  readonly grantTermsDigest: string | null
  readonly oldStopClosedAt: number
  readonly oldGrantID: string | null
  readonly oldGrantVersion: number | null
  readonly newGrantID: string | null
  readonly newGrantVersion: number | null
  readonly targetSessionID: string
  readonly directory: string
  readonly peerScope: string
  readonly challengeRef: string
  /** Display-only; a schema-12 row has a null ordinal and is never authority. */
  readonly hostFence: RecoveryAuditHostFence | null
  readonly confirmedAt: number
}

/** Read-only facts the controlled view/prepare path needs; no authority flags. */
export interface RecoveryFacts {
  readonly task: WatchTaskRecord
  readonly stop: {
    readonly state: "missing" | "stopping" | "quiesced"
    readonly ownerActivation: string | null
    readonly generation: number | null
    readonly closedAt: number | null
  }
  readonly attemptOpen: boolean
  readonly sessionUnresolved: boolean
  readonly delegatedChild: boolean
  readonly parentDelegationLink: boolean
  readonly grant: {
    readonly grantID: string
    readonly version: number
    readonly state: "granted" | "revoked"
  } | null
}

/**
 * The fixed schema-12 shape. It is kept verbatim so an 11→12 migration writes
 * exactly 12, and a later 12→13 step is the only place that adds the ordinal.
 */
export const RECOVERY_DDL_V12 = `
CREATE TABLE IF NOT EXISTS watch_recovery_challenges (
  challenge TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES watch_tasks(task_id),
  caller_session_id TEXT NOT NULL,
  old_owner_activation TEXT NOT NULL,
  old_generation INTEGER NOT NULL CHECK (old_generation >= 1),
  expected_task_version INTEGER NOT NULL CHECK (expected_task_version >= 1),
  new_owner_activation TEXT NOT NULL,
  target_session_id TEXT NOT NULL,
  scope_directory TEXT NOT NULL,
  scope_peer_scope TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('alert','limited-correction')),
  intent TEXT NOT NULL CHECK (intent IN ('transfer-only','resume-monitoring')),
  deployment_statement TEXT CHECK (deployment_statement IS NULL OR deployment_statement = 'single-host-same-location'),
  terms_digest TEXT NOT NULL,
  grant_terms_digest TEXT,
  review_summary TEXT NOT NULL,
  host_contract_version INTEGER,
  host_boot_id TEXT,
  host_incarnation TEXT,
  host_revision INTEGER,
  host_inbox_frontier INTEGER,
  host_inbox_coverage TEXT CHECK (host_inbox_coverage IS NULL OR host_inbox_coverage IN ('exact','live')),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  consumed_at INTEGER,
  CHECK ((mode = 'limited-correction' AND deployment_statement IS NOT NULL
          AND grant_terms_digest IS NOT NULL AND host_contract_version IS NOT NULL
          AND host_boot_id IS NOT NULL AND host_incarnation IS NOT NULL
          AND host_revision IS NOT NULL AND host_inbox_frontier IS NOT NULL
          AND host_inbox_coverage = 'exact')
      OR (mode = 'alert' AND deployment_statement IS NULL AND grant_terms_digest IS NULL))
);

CREATE UNIQUE INDEX IF NOT EXISTS one_open_recovery_challenge
  ON watch_recovery_challenges(task_id) WHERE consumed_at IS NULL;

CREATE TABLE IF NOT EXISTS watch_recovery_audit (
  recovery_id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES watch_tasks(task_id),
  old_owner_activation TEXT NOT NULL,
  old_generation INTEGER NOT NULL,
  new_owner_activation TEXT NOT NULL,
  new_generation INTEGER NOT NULL,
  old_task_version INTEGER NOT NULL,
  new_task_version INTEGER NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('alert','limited-correction')),
  intent TEXT NOT NULL CHECK (intent IN ('transfer-only','resume-monitoring')),
  deployment_statement TEXT CHECK (deployment_statement IS NULL OR deployment_statement = 'single-host-same-location'),
  terms_digest TEXT NOT NULL,
  grant_terms_digest TEXT,
  old_stop_closed_at INTEGER NOT NULL,
  old_grant_id TEXT,
  old_grant_version INTEGER,
  new_grant_id TEXT,
  new_grant_version INTEGER,
  target_session_id TEXT NOT NULL,
  scope_directory TEXT NOT NULL,
  scope_peer_scope TEXT NOT NULL,
  challenge_ref TEXT NOT NULL UNIQUE,
  host_contract_version INTEGER,
  host_boot_id TEXT,
  host_incarnation TEXT,
  host_revision INTEGER,
  host_inbox_frontier INTEGER,
  host_inbox_coverage TEXT CHECK (host_inbox_coverage IS NULL OR host_inbox_coverage IN ('exact','live')),
  delegation_parent_task_id TEXT,
  delegation_parent_session_id TEXT,
  delegation_source_grant_id TEXT,
  delegation_source_grant_version INTEGER,
  confirmed_at INTEGER NOT NULL,
  UNIQUE (task_id, new_generation)
);
`

// Schema 13 appends the ordinal column. The schema-12 CHECK is intentionally
// unchanged so 12→13 is a plain additive ALTER on existing tables; the strict
// fence readers still require an ordinal before any authorization use.
export const RECOVERY_DDL = `
CREATE TABLE IF NOT EXISTS watch_recovery_challenges (
  challenge TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES watch_tasks(task_id),
  caller_session_id TEXT NOT NULL,
  old_owner_activation TEXT NOT NULL,
  old_generation INTEGER NOT NULL CHECK (old_generation >= 1),
  expected_task_version INTEGER NOT NULL CHECK (expected_task_version >= 1),
  new_owner_activation TEXT NOT NULL,
  target_session_id TEXT NOT NULL,
  scope_directory TEXT NOT NULL,
  scope_peer_scope TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('alert','limited-correction')),
  intent TEXT NOT NULL CHECK (intent IN ('transfer-only','resume-monitoring')),
  deployment_statement TEXT CHECK (deployment_statement IS NULL OR deployment_statement = 'single-host-same-location'),
  terms_digest TEXT NOT NULL,
  grant_terms_digest TEXT,
  review_summary TEXT NOT NULL,
  host_contract_version INTEGER,
  host_boot_id TEXT,
  host_incarnation TEXT,
  host_revision INTEGER,
  host_inbox_frontier INTEGER,
  host_inbox_ordinal INTEGER,
  host_inbox_coverage TEXT CHECK (host_inbox_coverage IS NULL OR host_inbox_coverage IN ('exact','live')),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  consumed_at INTEGER,
  CHECK ((mode = 'limited-correction' AND deployment_statement IS NOT NULL
          AND grant_terms_digest IS NOT NULL AND host_contract_version IS NOT NULL
          AND host_boot_id IS NOT NULL AND host_incarnation IS NOT NULL
          AND host_revision IS NOT NULL AND host_inbox_frontier IS NOT NULL
          AND host_inbox_coverage = 'exact')
      OR (mode = 'alert' AND deployment_statement IS NULL AND grant_terms_digest IS NULL))
);

CREATE UNIQUE INDEX IF NOT EXISTS one_open_recovery_challenge
  ON watch_recovery_challenges(task_id) WHERE consumed_at IS NULL;

CREATE TABLE IF NOT EXISTS watch_recovery_audit (
  recovery_id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES watch_tasks(task_id),
  old_owner_activation TEXT NOT NULL,
  old_generation INTEGER NOT NULL,
  new_owner_activation TEXT NOT NULL,
  new_generation INTEGER NOT NULL,
  old_task_version INTEGER NOT NULL,
  new_task_version INTEGER NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('alert','limited-correction')),
  intent TEXT NOT NULL CHECK (intent IN ('transfer-only','resume-monitoring')),
  deployment_statement TEXT CHECK (deployment_statement IS NULL OR deployment_statement = 'single-host-same-location'),
  terms_digest TEXT NOT NULL,
  grant_terms_digest TEXT,
  old_stop_closed_at INTEGER NOT NULL,
  old_grant_id TEXT,
  old_grant_version INTEGER,
  new_grant_id TEXT,
  new_grant_version INTEGER,
  target_session_id TEXT NOT NULL,
  scope_directory TEXT NOT NULL,
  scope_peer_scope TEXT NOT NULL,
  challenge_ref TEXT NOT NULL UNIQUE,
  host_contract_version INTEGER,
  host_boot_id TEXT,
  host_incarnation TEXT,
  host_revision INTEGER,
  host_inbox_frontier INTEGER,
  host_inbox_ordinal INTEGER,
  host_inbox_coverage TEXT CHECK (host_inbox_coverage IS NULL OR host_inbox_coverage IN ('exact','live')),
  delegation_parent_task_id TEXT,
  delegation_parent_session_id TEXT,
  delegation_source_grant_id TEXT,
  delegation_source_grant_version INTEGER,
  confirmed_at INTEGER NOT NULL,
  UNIQUE (task_id, new_generation)
);
`

export const RECOVERY_REQUIRED_TABLES = ["watch_recovery_challenges", "watch_recovery_audit"] as const

export const REQUIRED_SCHEMA12_RECOVERY_CHALLENGE_COLUMNS = [
  "challenge",
  "task_id",
  "caller_session_id",
  "old_owner_activation",
  "old_generation",
  "expected_task_version",
  "new_owner_activation",
  "target_session_id",
  "scope_directory",
  "scope_peer_scope",
  "mode",
  "intent",
  "deployment_statement",
  "terms_digest",
  "grant_terms_digest",
  "review_summary",
  "host_contract_version",
  "host_boot_id",
  "host_incarnation",
  "host_revision",
  "host_inbox_frontier",
  "host_inbox_coverage",
  "created_at",
  "expires_at",
  "consumed_at",
] as const

export const REQUIRED_SCHEMA12_RECOVERY_AUDIT_COLUMNS = [
  "recovery_id",
  "task_id",
  "old_owner_activation",
  "old_generation",
  "new_owner_activation",
  "new_generation",
  "old_task_version",
  "new_task_version",
  "mode",
  "intent",
  "deployment_statement",
  "terms_digest",
  "grant_terms_digest",
  "old_stop_closed_at",
  "old_grant_id",
  "old_grant_version",
  "new_grant_id",
  "new_grant_version",
  "target_session_id",
  "scope_directory",
  "scope_peer_scope",
  "challenge_ref",
  "host_contract_version",
  "host_boot_id",
  "host_incarnation",
  "host_revision",
  "host_inbox_frontier",
  "host_inbox_coverage",
  "delegation_parent_task_id",
  "delegation_parent_session_id",
  "delegation_source_grant_id",
  "delegation_source_grant_version",
  "confirmed_at",
] as const

export const REQUIRED_RECOVERY_CHALLENGE_COLUMNS = [
  ...REQUIRED_SCHEMA12_RECOVERY_CHALLENGE_COLUMNS.slice(0, -1),
  "host_inbox_ordinal",
  ...REQUIRED_SCHEMA12_RECOVERY_CHALLENGE_COLUMNS.slice(-1),
] as const

export const REQUIRED_RECOVERY_AUDIT_COLUMNS = [
  ...REQUIRED_SCHEMA12_RECOVERY_AUDIT_COLUMNS,
  "host_inbox_ordinal",
] as const

interface RecoveryStopRow {
  readonly task_id: string
  readonly generation: number
  readonly owner_activation: string
  readonly state: string
  readonly closed_at: number | null
}

interface RecoveryGrantRow {
  readonly task_id: string
  readonly grant_id: string
  readonly version: number
  readonly state: string
}

interface RecoveryChallengeRow {
  readonly challenge: string
  readonly task_id: string
  readonly caller_session_id: string
  readonly old_owner_activation: string
  readonly old_generation: number
  readonly expected_task_version: number
  readonly new_owner_activation: string
  readonly target_session_id: string
  readonly scope_directory: string
  readonly scope_peer_scope: string
  readonly mode: string
  readonly intent: string
  readonly deployment_statement: string | null
  readonly terms_digest: string
  readonly grant_terms_digest: string | null
  readonly review_summary: string
  readonly host_contract_version: number | null
  readonly host_boot_id: string | null
  readonly host_incarnation: string | null
  readonly host_revision: number | null
  readonly host_inbox_frontier: number | null
  readonly host_inbox_ordinal: number | null
  readonly host_inbox_coverage: string | null
  readonly created_at: number
  readonly expires_at: number
  readonly consumed_at: number | null
}

interface RecoveryAuditRow {
  readonly recovery_id: string
  readonly task_id: string
  readonly old_owner_activation: string
  readonly old_generation: number
  readonly new_owner_activation: string
  readonly new_generation: number
  readonly old_task_version: number
  readonly new_task_version: number
  readonly mode: string
  readonly intent: string
  readonly deployment_statement: string | null
  readonly terms_digest: string
  readonly grant_terms_digest: string | null
  readonly old_stop_closed_at: number
  readonly old_grant_id: string | null
  readonly old_grant_version: number | null
  readonly new_grant_id: string | null
  readonly new_grant_version: number | null
  readonly target_session_id: string
  readonly scope_directory: string
  readonly scope_peer_scope: string
  readonly challenge_ref: string
  readonly host_contract_version: number | null
  readonly host_boot_id: string | null
  readonly host_incarnation: string | null
  readonly host_revision: number | null
  readonly host_inbox_frontier: number | null
  readonly host_inbox_ordinal: number | null
  readonly host_inbox_coverage: string | null
  readonly confirmed_at: number
}

export function recoveryFactsFor(host: RecoveryLedgerHost, taskID: string): RecoveryFacts {
  const id = requiredIdentifier(taskID, "taskID")
  const task = host.task(id)
  const stop = stopRow(host.db, id, task.generation, task.ownerActivation)
  const grant = grantRow(host.db, id)
  const links = delegationLinks(host.db, id)
  return {
    task,
    stop:
      stop === null
        ? { state: "missing", ownerActivation: null, generation: null, closedAt: null }
        : {
            state: parseStopState(stop.state),
            ownerActivation: stop.owner_activation,
            generation: stop.generation,
            closedAt: stop.closed_at,
          },
    attemptOpen: openAttempt(host.db, id),
    sessionUnresolved: sessionUnresolved(host.db, task.targetSessionID, id),
    delegatedChild: links.delegatedChild,
    parentDelegationLink: links.parentDelegationLink,
    grant:
      grant === null
        ? null
        : {
            grantID: grant.grant_id,
            version: grant.version,
            state: parseGrantState(grant.state),
          },
  }
}

export function prepareRecovery(host: RecoveryLedgerHost, input: RecoveryPrepareInput): RecoveryChallengeRecord {
  const taskID = requiredIdentifier(input.taskId, "taskId")
  const caller = requiredIdentifier(input.callerSessionId, "callerSessionId")
  const oldOwner = requiredIdentifier(input.oldOwnerActivation, "oldOwnerActivation")
  const newOwner = requiredIdentifier(input.newOwnerActivation, "newOwnerActivation")
  const target = requiredIdentifier(input.targetSessionId, "targetSessionId")
  const directory = requiredScope(input.directory, "directory")
  const peerScope = requiredScope(input.peerScope, "peerScope")
  const mode = readRecoveryMode(input.mode)
  if (!mode.ok) throw new LedgerRecoveryFailure("invalid_input", mode.reason)
  const intent = readRecoveryIntent(input.intent)
  if (!intent.ok) throw new LedgerRecoveryFailure("invalid_input", intent.reason)
  // Resume is a controlled transition, not a caller flag. The verified host
  // fence and the paused/stop checks below are still mandatory.
  const resume = intent.value === "resume-monitoring"
  if (!Number.isSafeInteger(input.oldGeneration) || input.oldGeneration < 1) {
    throw new LedgerRecoveryFailure("invalid_input", "oldGeneration must be a positive integer")
  }
  if (!Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 1) {
    throw new LedgerRecoveryFailure("invalid_input", "expectedVersion must be a positive integer")
  }
  if (!Number.isSafeInteger(input.at) || input.at < 0) {
    throw new LedgerRecoveryFailure("invalid_input", "at must be a non-negative integer")
  }
  if (input.deployment !== undefined && input.deployment !== "single-host-same-location") {
    throw new LedgerRecoveryFailure("invalid_input", "deployment must be single-host-same-location")
  }
  if (mode.value === "limited-correction" && input.deployment !== "single-host-same-location") {
    throw new LedgerRecoveryFailure("invalid_input", "limited recovery needs the deployment declaration")
  }
  let hostFence: RecoveryHostFence | null = null
  const needsHost = mode.value === "limited-correction" || resume
  if (needsHost) {
    const fence = readRecoveryHostFence({
      contractVersion: input.hostContractVersion,
      bootID: input.hostBootID,
      incarnation: input.hostIncarnation,
      revision: input.hostRevision,
      inboxFrontier: input.hostInboxFrontier,
      inboxOrdinal: input.hostInboxOrdinal,
      inboxCoverage: input.hostInboxCoverage,
    })
    if (!fence.ok) throw new LedgerRecoveryFailure("invalid_input", `limited recovery: ${fence.reason}`)
    hostFence = fence.value
  } else if (
    input.hostContractVersion !== undefined ||
    input.hostBootID !== undefined ||
    input.hostIncarnation !== undefined ||
    input.hostRevision !== undefined ||
    input.hostInboxFrontier !== undefined ||
    input.hostInboxOrdinal !== undefined ||
    input.hostInboxCoverage !== undefined
  ) {
    throw new LedgerRecoveryFailure("invalid_input", "alert recovery has no host fence")
  }
  if (mode.value === "alert" && input.deployment !== undefined) {
    throw new LedgerRecoveryFailure("invalid_input", "alert recovery has no deployment declaration")
  }

  const task = host.taskRow(taskID)
  if (task === null) throw new LedgerRecoveryFailure("unknown_task", taskID)
  checkLedger(host, task)
  if (task.initiator_session_id !== caller) {
    throw new LedgerRecoveryFailure("caller_mismatch", "only the task initiator may prepare recovery")
  }
  if (task.owner_activation !== oldOwner) {
    throw new LedgerRecoveryFailure("stale_owner", "the task is not owned by the expected old activation")
  }
  if (task.generation !== input.oldGeneration) {
    throw new LedgerRecoveryFailure("stale_generation", "the task generation changed")
  }
  if (task.version !== input.expectedVersion) {
    throw new LedgerRecoveryFailure("stale_version", "the task version changed")
  }
  if (task.watch_state === "ended" || task.task_state === "completed") {
    throw new LedgerRecoveryFailure("invalid_transition", "a completed or ended task cannot be transferred")
  }
  if (task.watch_state !== "active" && task.watch_state !== "paused") {
    throw new LedgerRecoveryFailure("invalid_transition", "only an active or paused task can be recovered")
  }
  if (resume) {
    // A same-activation resume is the only same-owner path, and it requires a
    // real pause. A cross-owner resume keeps the ordinary baseline rules.
    if (newOwner === oldOwner && task.watch_state !== "paused") {
      throw new LedgerRecoveryFailure("invalid_transition", "same-activation resume requires a paused task")
    }
  } else if (newOwner === oldOwner) {
    throw new LedgerRecoveryFailure("invalid_input", "the new owner must differ from the old owner")
  }
  if (target !== task.target_session_id) {
    throw new LedgerRecoveryFailure("invalid_input", "the target session must not change")
  }

  assertOrdinaryRecoveryAllowed(host.db, taskID)
  if (resume) requireNoOpenReportedWait(host, taskID)

  const stop = stopRow(host.db, taskID, input.oldGeneration, oldOwner)
  if (stop === null) throw new LedgerRecoveryFailure("not_claimable", "no quiescence record matches the old executor")
  if (stop.state !== "quiesced" || stop.closed_at === null) {
    throw new LedgerRecoveryFailure("not_claimable", "the old executor has no closed quiescence record")
  }
  if (openAttempt(host.db, taskID)) {
    throw new LedgerRecoveryFailure("pending_attempt", "the task still has an unresolved attempt or receipt")
  }
  if (sessionUnresolved(host.db, task.target_session_id, taskID)) {
    throw new LedgerRecoveryFailure("session_unresolved", "another task for this session still has an unresolved attempt")
  }

  const grantTermsDigest =
    mode.value === "limited-correction"
      ? correctionTermsDigestFor({
          initiatorSessionID: task.initiator_session_id,
          targetSessionID: task.target_session_id,
          goal: task.goal,
          generation: task.generation + 1,
          deployment: input.deployment!,
        })
      : null
  const termsDigest = recoveryTermsDigest({
    taskID: task.task_id,
    oldOwnerActivation: oldOwner,
    oldGeneration: task.generation,
    expectedTaskVersion: task.version,
    newOwnerActivation: newOwner,
    targetSessionID: task.target_session_id,
    directory,
    peerScope,
    mode: mode.value,
    intent: intent.value,
    deployment: input.deployment ?? null,
    stopClosedAt: stop.closed_at,
    hostContractVersion: hostFence?.contractVersion ?? null,
    hostBootID: hostFence?.bootID ?? null,
    hostIncarnation: hostFence?.incarnation ?? null,
    hostRevision: hostFence?.revision ?? null,
    hostInboxFrontier: hostFence?.inboxFrontier ?? null,
    hostInboxOrdinal: hostFence?.inboxOrdinal ?? null,
    hostInboxCoverage: hostFence?.inboxCoverage ?? null,
  })

  host.db
    .query("UPDATE watch_recovery_challenges SET consumed_at = ? WHERE task_id = ? AND consumed_at IS NULL")
    .run(input.at, taskID)
  const challenge = randomUUID()
  const ttl = Math.min(Math.max(Math.trunc(input.ttlMs ?? 120_000), 30_000), 300_000)
  const expiresAt = input.at + ttl
  host.db
    .query(
      `INSERT INTO watch_recovery_challenges (
        challenge, task_id, caller_session_id, old_owner_activation, old_generation,
        expected_task_version, new_owner_activation, target_session_id,
        scope_directory, scope_peer_scope, mode, intent, deployment_statement,
        terms_digest, grant_terms_digest, review_summary,
        host_contract_version, host_boot_id, host_incarnation, host_revision, host_inbox_frontier,
        host_inbox_ordinal, host_inbox_coverage,
        created_at, expires_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      challenge,
      task.task_id,
      caller,
      oldOwner,
      task.generation,
      task.version,
      newOwner,
      task.target_session_id,
      directory,
      peerScope,
      mode.value,
      intent.value,
      input.deployment ?? null,
      termsDigest,
      grantTermsDigest,
      WATCH_RECOVERY_TERMS,
      hostFence?.contractVersion ?? null,
      hostFence?.bootID ?? null,
      hostFence?.incarnation ?? null,
      hostFence?.revision ?? null,
      hostFence?.inboxFrontier ?? null,
      hostFence?.inboxOrdinal ?? null,
      hostFence?.inboxCoverage ?? null,
      input.at,
      expiresAt,
    )
  return {
    challenge,
    taskID: task.task_id,
    callerSessionID: caller,
    oldOwnerActivation: oldOwner,
    oldGeneration: task.generation,
    expectedTaskVersion: task.version,
    newOwnerActivation: newOwner,
    targetSessionID: task.target_session_id,
    directory,
    peerScope,
    mode: mode.value,
    intent: intent.value,
    ...(input.deployment === undefined ? {} : { deployment: input.deployment }),
    termsDigest,
    grantTermsDigest,
    reviewSummary: WATCH_RECOVERY_TERMS,
    hostFence,
    createdAt: input.at,
    expiresAt,
  }
}

export function confirmRecovery(
  host: RecoveryLedgerHost,
  input: RecoveryConfirmInput,
): { readonly task: WatchTaskRecord; readonly audit: RecoveryAuditRecord; readonly changed: boolean } {
  const challengeID = requiredIdentifier(input.challenge, "challenge")
  const taskID = requiredIdentifier(input.taskId, "taskId")
  const caller = requiredIdentifier(input.callerSessionId, "callerSessionId")
  const oldOwner = requiredIdentifier(input.oldOwnerActivation, "oldOwnerActivation")
  const newOwner = requiredIdentifier(input.newOwnerActivation, "newOwnerActivation")
  const target = requiredIdentifier(input.targetSessionId, "targetSessionId")
  const directory = requiredScope(input.directory, "directory")
  const peerScope = requiredScope(input.peerScope, "peerScope")
  const termsDigest = requiredIdentifier(input.termsDigest, "termsDigest")
  const mode = readRecoveryMode(input.mode)
  if (!mode.ok) throw new LedgerRecoveryFailure("invalid_input", mode.reason)
  const intent = readRecoveryIntent(input.intent)
  if (!intent.ok) throw new LedgerRecoveryFailure("invalid_input", intent.reason)
  const resume = intent.value === "resume-monitoring"
  if (!Number.isSafeInteger(input.at) || input.at < 0) {
    throw new LedgerRecoveryFailure("invalid_input", "at must be a non-negative integer")
  }
  if (input.deployment !== undefined && input.deployment !== "single-host-same-location") {
    throw new LedgerRecoveryFailure("invalid_input", "deployment must be single-host-same-location")
  }
  if (mode.value === "limited-correction" && input.deployment !== "single-host-same-location") {
    throw new LedgerRecoveryFailure("invalid_input", "limited recovery needs the deployment declaration")
  }
  let hostFence: RecoveryHostFence | null = null
  const needsHost = mode.value === "limited-correction" || resume
  if (needsHost) {
    const fence = readRecoveryHostFence({
      contractVersion: input.hostContractVersion,
      bootID: input.hostBootID,
      incarnation: input.hostIncarnation,
      revision: input.hostRevision,
      inboxFrontier: input.hostInboxFrontier,
      inboxOrdinal: input.hostInboxOrdinal,
      inboxCoverage: input.hostInboxCoverage,
    })
    if (!fence.ok) throw new LedgerRecoveryFailure("invalid_input", `limited recovery: ${fence.reason}`)
    hostFence = fence.value
  } else if (
    input.hostContractVersion !== undefined ||
    input.hostBootID !== undefined ||
    input.hostIncarnation !== undefined ||
    input.hostRevision !== undefined ||
    input.hostInboxFrontier !== undefined ||
    input.hostInboxOrdinal !== undefined ||
    input.hostInboxCoverage !== undefined
  ) {
    throw new LedgerRecoveryFailure("invalid_input", "alert recovery has no host fence")
  }
  if (mode.value === "alert" && input.deployment !== undefined) {
    throw new LedgerRecoveryFailure("invalid_input", "alert recovery has no deployment declaration")
  }

  const row = host.db.query("SELECT * FROM watch_recovery_challenges WHERE challenge = ?").get(challengeID) as
    | RecoveryChallengeRow
    | null
  if (row === null || row.consumed_at !== null) {
    throw new LedgerRecoveryFailure("grant_expired", "the recovery challenge is unknown or consumed")
  }
  if (row.expires_at <= input.at) {
    host.db.query("UPDATE watch_recovery_challenges SET consumed_at = ? WHERE challenge = ?").run(input.at, challengeID)
    throw new LedgerRecoveryFailure("grant_expired", "the recovery challenge expired")
  }
  if (
    row.task_id !== taskID ||
    row.caller_session_id !== caller ||
    row.old_owner_activation !== oldOwner ||
    row.old_generation !== input.oldGeneration ||
    row.expected_task_version !== input.expectedVersion ||
    row.new_owner_activation !== newOwner ||
    row.target_session_id !== target ||
    row.scope_directory !== directory ||
    row.scope_peer_scope !== peerScope ||
    row.mode !== mode.value ||
    row.intent !== intent.value ||
    (row.deployment_statement ?? undefined) !== input.deployment ||
    row.review_summary !== WATCH_RECOVERY_TERMS
  ) {
    throw new LedgerRecoveryFailure("grant_expired", "the recovery challenge does not match this request")
  }
  const task = host.taskRow(taskID)
  if (task === null) throw new LedgerRecoveryFailure("unknown_task", taskID)
  checkLedger(host, task)
  if (task.initiator_session_id !== caller) {
    throw new LedgerRecoveryFailure("caller_mismatch", "only the task initiator may confirm recovery")
  }
  if (task.owner_activation !== oldOwner || task.generation !== input.oldGeneration) {
    throw new LedgerRecoveryFailure("stale_owner", "the old owner or generation changed")
  }
  if (task.version !== input.expectedVersion) {
    throw new LedgerRecoveryFailure("stale_version", "the task version changed")
  }
  if (task.watch_state === "ended" || task.task_state === "completed") {
    throw new LedgerRecoveryFailure("invalid_transition", "a completed or ended task cannot be transferred")
  }
  if (task.watch_state !== "active" && task.watch_state !== "paused") {
    throw new LedgerRecoveryFailure("invalid_transition", "only an active or paused task can be recovered")
  }
  if (resume) {
    if (newOwner === oldOwner && task.watch_state !== "paused") {
      throw new LedgerRecoveryFailure("invalid_transition", "same-activation resume requires a paused task")
    }
  } else if (newOwner === oldOwner) {
    throw new LedgerRecoveryFailure("invalid_input", "the new owner must differ from the old owner")
  }

  assertOrdinaryRecoveryAllowed(host.db, taskID)
  if (resume) requireNoOpenReportedWait(host, taskID)

  const stop = stopRow(host.db, taskID, input.oldGeneration, oldOwner)
  if (stop === null || stop.state !== "quiesced" || stop.closed_at === null) {
    throw new LedgerRecoveryFailure("not_claimable", "the old executor has no closed quiescence record")
  }
  if (openAttempt(host.db, taskID)) {
    throw new LedgerRecoveryFailure("pending_attempt", "the task still has an unresolved attempt or receipt")
  }
  if (sessionUnresolved(host.db, task.target_session_id, taskID)) {
    throw new LedgerRecoveryFailure("session_unresolved", "another task for this session still has an unresolved attempt")
  }
  if (!sameFence(hostFenceFromRow(row), hostFence)) {
    throw new LedgerRecoveryFailure("not_granted", "the host observation fence changed")
  }
  const currentTerms = recoveryTermsDigest({
    taskID: task.task_id,
    oldOwnerActivation: oldOwner,
    oldGeneration: task.generation,
    expectedTaskVersion: task.version,
    newOwnerActivation: newOwner,
    targetSessionID: task.target_session_id,
    directory,
    peerScope,
    mode: mode.value,
    intent: intent.value,
    deployment: input.deployment ?? null,
    stopClosedAt: stop.closed_at,
    hostContractVersion: hostFence?.contractVersion ?? null,
    hostBootID: hostFence?.bootID ?? null,
    hostIncarnation: hostFence?.incarnation ?? null,
    hostRevision: hostFence?.revision ?? null,
    hostInboxFrontier: hostFence?.inboxFrontier ?? null,
    hostInboxOrdinal: hostFence?.inboxOrdinal ?? null,
    hostInboxCoverage: hostFence?.inboxCoverage ?? null,
  })
  if (termsDigest !== currentTerms || row.terms_digest !== currentTerms) {
    throw new LedgerRecoveryFailure("stale_version", "the recovery terms or task facts changed")
  }
  const grantTermsDigest =
    mode.value === "limited-correction"
      ? correctionTermsDigestFor({
          initiatorSessionID: task.initiator_session_id,
          targetSessionID: task.target_session_id,
          goal: task.goal,
          generation: task.generation + 1,
          deployment: input.deployment!,
        })
      : null
  if (mode.value === "limited-correction" && row.grant_terms_digest !== grantTermsDigest) {
    throw new LedgerRecoveryFailure("not_granted", "the new correction review does not match")
  }

  const challengeRef = challengeReference(challengeID)
  const oldGrant = grantRow(host.db, taskID)
  const newGeneration = task.generation + 1
  const newVersion = task.version + 1
  const at = input.at
  const taskUpdate = resume
    ? host.db
        .query(
          `UPDATE watch_tasks
              SET watch_state = 'active', owner_activation = ?, generation = ?, version = ?, mode = ?, updated_at = ?
            WHERE task_id = ? AND watch_state = ? AND owner_activation = ? AND generation = ? AND version = ?`,
        )
        .run(
          newOwner,
          newGeneration,
          newVersion,
          mode.value,
          at,
          taskID,
          task.watch_state,
          oldOwner,
          task.generation,
          task.version,
        )
    : host.db
        .query(
          `UPDATE watch_tasks SET owner_activation = ?, generation = ?, version = ?, mode = ?, updated_at = ?
           WHERE task_id = ? AND owner_activation = ? AND generation = ? AND version = ?`,
        )
        .run(newOwner, newGeneration, newVersion, mode.value, at, taskID, oldOwner, task.generation, task.version)
  if (taskUpdate.changes !== 1) {
    throw new LedgerRecoveryFailure("stale_version", "the task changed during recovery confirmation")
  }
  if (oldGrant !== null) {
    host.db
      .query("UPDATE watch_correction_grants SET state = 'revoked', version = version + 1, revoked_at = ? WHERE task_id = ?")
      .run(at, taskID)
  }
  let newGrantID: string | null = null
  let newGrantVersion: number | null = null
  if (mode.value === "limited-correction") {
    newGrantID = randomUUID()
    newGrantVersion = (oldGrant?.version ?? 0) + 1
    const review = WATCH_CORRECTION_TERMS
    const deployment = input.deployment!
    if (oldGrant === null) {
      host.db
        .query(
          `INSERT INTO watch_correction_grants (
            task_id, grant_id, mode, state, version, generation,
            scope_target_session_id, review_summary, deployment_statement, terms_digest,
            confirmation_id, source_delegation_grant_id, source_delegation_grant_version, granted_at
          ) VALUES (?, ?, 'limited-correction', 'granted', ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?)`,
        )
        .run(
          taskID,
          newGrantID,
          newGrantVersion,
          newGeneration,
          task.target_session_id,
          review,
          deployment,
          grantTermsDigest,
          challengeRef,
          at,
        )
    } else {
      host.db
        .query(
          `UPDATE watch_correction_grants SET
            grant_id = ?, mode = 'limited-correction', state = 'granted', version = ?,
            generation = ?, scope_target_session_id = ?, review_summary = ?, deployment_statement = ?,
            terms_digest = ?, confirmation_id = ?, source_delegation_grant_id = NULL,
            source_delegation_grant_version = NULL, granted_at = ?, revoked_at = NULL
           WHERE task_id = ?`,
        )
        .run(
          newGrantID,
          newGrantVersion,
          newGeneration,
          task.target_session_id,
          review,
          deployment,
          grantTermsDigest,
          challengeRef,
          at,
          taskID,
        )
    }
  }
  const consumed = host.db
    .query("UPDATE watch_recovery_challenges SET consumed_at = ? WHERE challenge = ? AND consumed_at IS NULL")
    .run(at, challengeID)
  if (consumed.changes !== 1) {
    throw new LedgerRecoveryFailure("grant_expired", "the recovery challenge was consumed concurrently")
  }
  const auditID = randomUUID()
  host.db
    .query(
      `INSERT INTO watch_recovery_audit (
        recovery_id, task_id, old_owner_activation, old_generation, new_owner_activation, new_generation,
        old_task_version, new_task_version, mode, intent, deployment_statement, terms_digest, grant_terms_digest,
        old_stop_closed_at, old_grant_id, old_grant_version, new_grant_id, new_grant_version,
        target_session_id, scope_directory, scope_peer_scope, challenge_ref,
        host_contract_version, host_boot_id, host_incarnation, host_revision, host_inbox_frontier,
        host_inbox_ordinal, host_inbox_coverage,
        confirmed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      auditID,
      taskID,
      oldOwner,
      task.generation,
      newOwner,
      newGeneration,
      task.version,
      newVersion,
      mode.value,
      intent.value,
      input.deployment ?? null,
      currentTerms,
      grantTermsDigest,
      stop.closed_at,
      oldGrant?.grant_id ?? null,
      oldGrant?.version ?? null,
      newGrantID,
      newGrantVersion,
      task.target_session_id,
      directory,
      peerScope,
      challengeRef,
      hostFence?.contractVersion ?? null,
      hostFence?.bootID ?? null,
      hostFence?.incarnation ?? null,
      hostFence?.revision ?? null,
      hostFence?.inboxFrontier ?? null,
      hostFence?.inboxOrdinal ?? null,
      hostFence?.inboxCoverage ?? null,
      at,
    )
  return {
    task: host.task(taskID),
    audit: auditRow(host, auditID),
    changed: true,
  }
}

export function recoveryAuditFor(host: RecoveryLedgerHost, taskID: string): RecoveryAuditRecord | null {
  const id = requiredIdentifier(taskID, "taskID")
  const row = host.db
    .query("SELECT * FROM watch_recovery_audit WHERE task_id = ? ORDER BY confirmed_at DESC, recovery_id DESC LIMIT 1")
    .get(id) as RecoveryAuditRow | null
  return row === null ? null : auditFromRow(row)
}

export function recoveryChallengeFor(host: RecoveryLedgerHost, taskID: string): RecoveryChallengeRecord | null {
  const id = requiredIdentifier(taskID, "taskID")
  const row = host.db
    .query(
      "SELECT * FROM watch_recovery_challenges WHERE task_id = ? AND consumed_at IS NULL ORDER BY created_at DESC LIMIT 1",
    )
    .get(id) as RecoveryChallengeRow | null
  return row === null ? null : challengeFromRow(row)
}

export function requireNoOpenReportedWait(host: RecoveryLedgerHost, taskID: string): void {
  // Read the real persisted wait rows in the same transaction as the resume.
  const waits = host.task(taskID).reportedWaits.filter((wait) => wait.clearedAt === undefined)
  if (waits.length > 0) {
    throw new LedgerRecoveryFailure(
      "invalid_transition",
      `reported wait ${waits.map((wait) => wait.waitID).join(",")} is not cleared`,
    )
  }
}

function stopRow(db: Database, taskID: string, generation: number, owner: string): RecoveryStopRow | null {
  return db
    .query(
      "SELECT * FROM watch_executor_stops WHERE task_id = ? AND generation = ? AND owner_activation = ?",
    )
    .get(taskID, generation, owner) as RecoveryStopRow | null
}

function openAttempt(db: Database, taskID: string): boolean {
  const row = db
    .query(
      `SELECT 1 AS yes FROM watch_correction_attempts WHERE task_id = ?
       AND (state IN ('reserved','sending','accepted','unknown')
         OR (state = 'receipted' AND receipt_permit_at IS NOT NULL AND closed_at IS NULL)) LIMIT 1`,
    )
    .get(taskID) as { yes: number } | null
  return row !== null
}

function sessionUnresolved(db: Database, targetSessionID: string, taskID: string): boolean {
  const row = db
    .query(
      `SELECT 1 AS yes FROM watch_correction_attempts a
       JOIN watch_tasks t ON t.task_id = a.task_id
       WHERE t.target_session_id = ? AND t.task_id <> ?
         AND (a.state IN ('reserved','sending','accepted','unknown')
           OR (a.state = 'receipted' AND a.receipt_permit_at IS NOT NULL AND a.closed_at IS NULL))
       LIMIT 1`,
    )
    .get(targetSessionID, taskID) as { yes: number } | null
  return row !== null
}

function grantRow(db: Database, taskID: string): RecoveryGrantRow | null {
  return db
    .query("SELECT task_id, grant_id, version, state FROM watch_correction_grants WHERE task_id = ?")
    .get(taskID) as RecoveryGrantRow | null
}

function challengeFromRow(row: RecoveryChallengeRow): RecoveryChallengeRecord {
  return {
    challenge: row.challenge,
    taskID: row.task_id,
    callerSessionID: row.caller_session_id,
    oldOwnerActivation: row.old_owner_activation,
    oldGeneration: row.old_generation,
    expectedTaskVersion: row.expected_task_version,
    newOwnerActivation: row.new_owner_activation,
    targetSessionID: row.target_session_id,
    directory: row.scope_directory,
    peerScope: row.scope_peer_scope,
    mode: parseMode(row.mode),
    intent: parseIntent(row.intent),
    ...(row.deployment_statement === null
      ? {}
      : { deployment: row.deployment_statement as "single-host-same-location" }),
    termsDigest: row.terms_digest,
    grantTermsDigest: row.grant_terms_digest,
    reviewSummary: row.review_summary,
    hostFence: hostFenceFromRow(row),
    createdAt: row.created_at,
    expiresAt: row.expires_at,
  }
}

function auditRow(host: RecoveryLedgerHost, recoveryID: string): RecoveryAuditRecord {
  const row = host.db.query("SELECT * FROM watch_recovery_audit WHERE recovery_id = ?").get(recoveryID) as
    | RecoveryAuditRow
    | null
  if (row === null) throw new LedgerRecoveryFailure("corrupt", "the recovery audit disappeared")
  return auditFromRow(row)
}

function auditFromRow(row: RecoveryAuditRow): RecoveryAuditRecord {
  return {
    recoveryID: row.recovery_id,
    taskID: row.task_id,
    oldOwnerActivation: row.old_owner_activation,
    oldGeneration: row.old_generation,
    newOwnerActivation: row.new_owner_activation,
    newGeneration: row.new_generation,
    oldTaskVersion: row.old_task_version,
    newTaskVersion: row.new_task_version,
    mode: parseMode(row.mode),
    intent: parseIntent(row.intent),
    deployment: (row.deployment_statement as "single-host-same-location" | null) ?? null,
    termsDigest: row.terms_digest,
    grantTermsDigest: row.grant_terms_digest,
    oldStopClosedAt: row.old_stop_closed_at,
    oldGrantID: row.old_grant_id,
    oldGrantVersion: row.old_grant_version,
    newGrantID: row.new_grant_id,
    newGrantVersion: row.new_grant_version,
    targetSessionID: row.target_session_id,
    directory: row.scope_directory,
    peerScope: row.scope_peer_scope,
    challengeRef: row.challenge_ref,
    hostFence: auditHostFenceFromRow(row),
    confirmedAt: row.confirmed_at,
  }
}

function checkLedger(host: RecoveryLedgerHost, row: RecoveryTaskRow): void {
  if (row.ledger_id !== host.ledgerId) {
    throw new LedgerRecoveryFailure("ledger_mismatch", "the task belongs to a different ledger")
  }
}

function parseMode(value: string): WatchMode {
  if (value === "alert" || value === "limited-correction") return value
  throw new LedgerRecoveryFailure("corrupt", `unknown recovery mode ${value}`)
}

function parseIntent(value: string): RecoveryIntent {
  if (value === "transfer-only" || value === "resume-monitoring") return value
  throw new LedgerRecoveryFailure("corrupt", `unknown recovery intent ${value}`)
}

function parseStopState(value: string): "stopping" | "quiesced" {
  if (value === "stopping" || value === "quiesced") return value
  throw new LedgerRecoveryFailure("corrupt", `unknown executor stop state ${value}`)
}

function parseGrantState(value: string): "granted" | "revoked" {
  if (value === "granted" || value === "revoked") return value
  throw new LedgerRecoveryFailure("corrupt", `unknown correction grant state ${value}`)
}

function delegationLinks(
  db: Database,
  taskID: string,
): { readonly delegatedChild: boolean; readonly parentDelegationLink: boolean } {
  const delegatedChild =
    db.query("SELECT 1 AS yes FROM watch_delegated_tasks WHERE task_id = ? LIMIT 1").get(taskID) !== null
  const parentDelegationLink =
    db
      .query(
        `SELECT 1 AS yes FROM watch_delegation_grants WHERE parent_task_id = ? AND state = 'granted'
         UNION ALL
         SELECT 1 AS yes FROM watch_delegated_tasks WHERE parent_task_id = ?
         LIMIT 1`,
      )
      .get(taskID, taskID) !== null
  return { delegatedChild, parentDelegationLink }
}

function hostFenceFromRow(row: {
  readonly host_contract_version: number | null
  readonly host_boot_id: string | null
  readonly host_incarnation: string | null
  readonly host_revision: number | null
  readonly host_inbox_frontier: number | null
  readonly host_inbox_ordinal: number | null
  readonly host_inbox_coverage: string | null
}): RecoveryHostFence | null {
  if (
    row.host_contract_version === null &&
    row.host_boot_id === null &&
    row.host_incarnation === null &&
    row.host_revision === null &&
    row.host_inbox_frontier === null &&
    row.host_inbox_ordinal === null &&
    row.host_inbox_coverage === null
  ) {
    return null
  }
  if (row.host_inbox_ordinal === null) {
    // A schema-12 limited fence has no ordinal. It is not an authorization
    // fence, so confirm refuses it and review must issue a new challenge.
    return null
  }
  const checked = readRecoveryHostFence({
    contractVersion: row.host_contract_version,
    bootID: row.host_boot_id,
    incarnation: row.host_incarnation,
    revision: row.host_revision,
    inboxFrontier: row.host_inbox_frontier,
    inboxOrdinal: row.host_inbox_ordinal,
    inboxCoverage: row.host_inbox_coverage,
  })
  if (!checked.ok) {
    throw new LedgerRecoveryFailure("corrupt", `the stored host fence is invalid: ${checked.reason}`)
  }
  return checked.value
}

function auditHostFenceFromRow(row: {
  readonly host_contract_version: number | null
  readonly host_boot_id: string | null
  readonly host_incarnation: string | null
  readonly host_revision: number | null
  readonly host_inbox_frontier: number | null
  readonly host_inbox_ordinal: number | null
  readonly host_inbox_coverage: string | null
}): RecoveryAuditHostFence | null {
  if (
    row.host_contract_version === null &&
    row.host_boot_id === null &&
    row.host_incarnation === null &&
    row.host_revision === null &&
    row.host_inbox_frontier === null &&
    row.host_inbox_ordinal === null &&
    row.host_inbox_coverage === null
  ) {
    return null
  }
  const checked = readRecoveryAuditHostFence({
    contractVersion: row.host_contract_version,
    bootID: row.host_boot_id,
    incarnation: row.host_incarnation,
    revision: row.host_revision,
    inboxFrontier: row.host_inbox_frontier,
    inboxOrdinal: row.host_inbox_ordinal,
    inboxCoverage: row.host_inbox_coverage,
  })
  if (!checked.ok) {
    throw new LedgerRecoveryFailure("corrupt", `the stored audit host fence is invalid: ${checked.reason}`)
  }
  return checked.value
}

function sameFence(left: RecoveryHostFence | null, right: RecoveryHostFence | null): boolean {
  if (left === null || right === null) return left === right
  return (
    left.contractVersion === right.contractVersion &&
    left.bootID === right.bootID &&
    left.incarnation === right.incarnation &&
    left.revision === right.revision &&
    left.inboxFrontier === right.inboxFrontier &&
    left.inboxOrdinal === right.inboxOrdinal
  )
}

function challengeReference(challenge: string): string {
  // Audit and the grant confirmation keep only a non-secret reference. The raw
  // nonce lives solely in the private challenge row and the controlled closure.
  return createHash("sha256").update(challenge).digest("hex")
}

function assertOrdinaryRecoveryAllowed(db: Database, taskID: string): void {
  const links = delegationLinks(db, taskID)
  if (links.delegatedChild) {
    throw new LedgerRecoveryFailure(
      "invalid_transition",
      "a delegated child must recover through the delegated same-task rebind branch",
    )
  }
  if (links.parentDelegationLink) {
    throw new LedgerRecoveryFailure(
      "invalid_transition",
      "a task with an active delegation source or child link needs the delegated cascade branch",
    )
  }
}

function requiredIdentifier(value: string, field: string): string {
  const checked = readIdentifier(value, field)
  if (!checked.ok) throw new LedgerRecoveryFailure("invalid_input", checked.reason)
  return checked.value
}

function requiredScope(value: string, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > 200) {
    throw new LedgerRecoveryFailure("invalid_input", `${field} must be a bounded non-empty string`)
  }
  return value.trim()
}
