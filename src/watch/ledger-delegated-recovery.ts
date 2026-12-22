/**
 * Atomic delegated responsibility recovery.
 *
 * Two narrow branches share this module:
 * - child rebind: the original child task keeps its identity/budget and moves to
 *   the current parent owner through a fresh active source grant;
 * - parent cascade: every affected child is proven quiesced, old source and
 *   derived grants are revoked, the unchanged children are paused, and the
 *   parent gets one explicit new owner (without a new delegation source).
 *
 * Nothing here treats a stored host fact, model input or old grant as current
 * authority. The service supplies fresh facts; these functions run in the main
 * ledger transaction.
 */

import type { Database } from "bun:sqlite"
import { createHash, randomUUID } from "node:crypto"

import {
  readIdentifier,
  WATCH_CORRECTION_TERMS,
  type WatchMode,
  type WatchTaskRecord,
} from "../domain/watch.ts"
import { correctionTermsDigestFor } from "./correction-terms.ts"
import {
  delegatedRecoveryTermsDigest,
  parentCascadeTermsDigest,
  WATCH_DELEGATED_RECOVERY_TERMS,
  WATCH_PARENT_CASCADE_TERMS,
  type DelegatedRecoveryChildSnapshot,
  type ParentCascadeGrantSnapshot,
} from "./delegation-recovery.ts"
import {
  delegationTermsDigest,
  WATCH_DELEGATION_TERMS,
} from "./delegation.ts"
import {
  LedgerRecoveryFailure,
  requireNoOpenReportedWait,
  type RecoveryLedgerHost,
  type RecoveryTaskRow,
} from "./ledger-recovery.ts"
import {
  readRecoveryAuditHostFence,
  readRecoveryHostFence,
  readRecoveryIntent,
  readRecoveryMode,
  type RecoveryAuditHostFence,
  type RecoveryHostFence,
  type RecoveryIntent,
} from "./recovery.ts"

export interface DelegatedRecoveryPrepareInput {
  readonly taskId: string
  readonly callerSessionId: string
  readonly oldOwnerActivation: string
  readonly oldGeneration: number
  readonly expectedVersion: number
  readonly expectedParentVersion: number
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

export interface DelegatedRecoveryConfirmInput extends DelegatedRecoveryPrepareInput {
  readonly challenge: string
  readonly termsDigest: string
}

export interface DelegatedRecoveryChallengeRecord {
  readonly challenge: string
  readonly taskID: string
  readonly callerSessionID: string
  readonly oldOwnerActivation: string
  readonly oldGeneration: number
  readonly expectedTaskVersion: number
  readonly parentTaskID: string
  readonly parentSessionID: string
  readonly parentOwnerActivation: string
  readonly parentGeneration: number
  readonly expectedParentVersion: number
  readonly newOwnerActivation: string
  readonly sourceGrantID: string
  readonly sourceGrantVersion: number
  readonly sourceGrantMode: WatchMode
  readonly targetSessionID: string
  readonly directory: string
  readonly peerScope: string
  readonly mode: WatchMode
  readonly intent: RecoveryIntent
  readonly deployment?: "single-host-same-location"
  readonly termsDigest: string
  readonly reviewSummary: string
  readonly hostFence: RecoveryHostFence | null
  readonly createdAt: number
  readonly expiresAt: number
}

export interface DelegatedRecoveryAuditRecord {
  readonly recoveryID: string
  readonly taskID: string
  readonly parentTaskID: string
  readonly parentSessionID: string
  readonly oldOwnerActivation: string
  readonly oldGeneration: number
  readonly newOwnerActivation: string
  readonly newGeneration: number
  readonly oldTaskVersion: number
  readonly newTaskVersion: number
  readonly oldSourceGrantID: string | null
  readonly oldSourceGrantVersion: number | null
  readonly newSourceGrantID: string
  readonly newSourceGrantVersion: number
  readonly oldDerivedGrantID: string | null
  readonly oldDerivedGrantVersion: number | null
  readonly newDerivedGrantID: string | null
  readonly newDerivedGrantVersion: number | null
  readonly targetSessionID: string
  readonly directory: string
  readonly peerScope: string
  readonly mode: WatchMode
  readonly intent: RecoveryIntent
  readonly deployment: "single-host-same-location" | null
  readonly termsDigest: string
  readonly oldStopClosedAt: number
  /** The child fence observed for this rebind; display/audit only. */
  readonly hostFence: RecoveryAuditHostFence | null
  readonly challengeRef: string
  readonly confirmedAt: number
}

export interface ParentCascadePrepareInput {
  readonly parentTaskId: string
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

export interface ParentCascadeConfirmInput extends ParentCascadePrepareInput {
  readonly challenge: string
  readonly termsDigest: string
}

export interface ParentCascadeChallengeRecord {
  readonly challenge: string
  readonly parentTaskID: string
  readonly callerSessionID: string
  readonly oldOwnerActivation: string
  readonly oldGeneration: number
  readonly expectedParentVersion: number
  readonly newOwnerActivation: string
  readonly targetSessionID: string
  readonly directory: string
  readonly peerScope: string
  readonly mode: WatchMode
  readonly intent: RecoveryIntent
  readonly deployment?: "single-host-same-location"
  readonly termsDigest: string
  readonly reviewSummary: string
  readonly hostFence: RecoveryHostFence | null
  readonly children: readonly DelegatedRecoveryChildSnapshot[]
  readonly sourceGrants: readonly ParentCascadeGrantSnapshot[]
  readonly createdAt: number
  readonly expiresAt: number
}

export interface ParentCascadeAuditRecord {
  readonly cascadeID: string
  readonly parentTaskID: string
  readonly callerSessionID: string
  readonly oldOwnerActivation: string
  readonly oldGeneration: number
  readonly newOwnerActivation: string
  readonly newGeneration: number
  readonly oldParentVersion: number
  readonly newParentVersion: number
  readonly targetSessionID: string
  readonly directory: string
  readonly peerScope: string
  readonly mode: WatchMode
  readonly intent: RecoveryIntent
  readonly deployment: "single-host-same-location" | null
  readonly termsDigest: string
  readonly oldStopClosedAt: number
  readonly oldParentGrantID: string | null
  readonly oldParentGrantVersion: number | null
  readonly newParentGrantID: string | null
  readonly newParentGrantVersion: number | null
  /** The parent fence observed for this cascade; display/audit only. */
  readonly hostFence: RecoveryAuditHostFence | null
  readonly challengeRef: string
  readonly confirmedAt: number
  readonly children: readonly {
    readonly taskID: string
    readonly oldOwnerActivation: string
    readonly oldGeneration: number
    readonly newGeneration: number
    readonly oldVersion: number
    readonly newVersion: number
    readonly sourceGrantID: string | null
    readonly sourceGrantVersion: number | null
    readonly derivedGrantID: string | null
    readonly derivedGrantVersion: number | null
    readonly taskStateBefore: string
    readonly stopClosedAt: number
  }[]
}

/**
 * The fixed schema-12 shape. An 11→12 migration writes exactly this, and the
 * 12→13 step is the only place that adds the ordinal and audit host columns.
 */
export const DELEGATED_RECOVERY_DDL_V12 = `
CREATE TABLE IF NOT EXISTS watch_delegated_recovery_challenges (
  challenge TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES watch_tasks(task_id),
  caller_session_id TEXT NOT NULL,
  old_owner_activation TEXT NOT NULL,
  old_generation INTEGER NOT NULL CHECK (old_generation >= 1),
  expected_task_version INTEGER NOT NULL CHECK (expected_task_version >= 1),
  parent_task_id TEXT NOT NULL REFERENCES watch_tasks(task_id),
  parent_session_id TEXT NOT NULL,
  parent_owner_activation TEXT NOT NULL,
  parent_generation INTEGER NOT NULL CHECK (parent_generation >= 1),
  expected_parent_version INTEGER NOT NULL CHECK (expected_parent_version >= 1),
  new_owner_activation TEXT NOT NULL,
  source_grant_id TEXT NOT NULL,
  source_grant_version INTEGER NOT NULL CHECK (source_grant_version >= 1),
  source_grant_mode TEXT NOT NULL CHECK (source_grant_mode IN ('alert','limited-correction')),
  target_session_id TEXT NOT NULL,
  scope_directory TEXT NOT NULL,
  scope_peer_scope TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('alert','limited-correction')),
  intent TEXT NOT NULL CHECK (intent = 'transfer-only'),
  deployment_statement TEXT CHECK (deployment_statement IS NULL OR deployment_statement = 'single-host-same-location'),
  terms_digest TEXT NOT NULL,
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
          AND host_contract_version = 1 AND host_boot_id IS NOT NULL
          AND host_incarnation IS NOT NULL AND host_revision IS NOT NULL
          AND host_inbox_frontier IS NOT NULL AND host_inbox_coverage = 'exact')
      OR (mode = 'alert' AND deployment_statement IS NULL
          AND host_contract_version IS NULL AND host_boot_id IS NULL
          AND host_incarnation IS NULL AND host_revision IS NULL
          AND host_inbox_frontier IS NULL AND host_inbox_coverage IS NULL))
);

CREATE UNIQUE INDEX IF NOT EXISTS one_open_delegated_recovery_challenge
  ON watch_delegated_recovery_challenges(task_id) WHERE consumed_at IS NULL;

CREATE TABLE IF NOT EXISTS watch_delegated_recovery_audit (
  recovery_id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES watch_tasks(task_id),
  parent_task_id TEXT NOT NULL,
  parent_session_id TEXT NOT NULL,
  old_owner_activation TEXT NOT NULL,
  old_generation INTEGER NOT NULL,
  new_owner_activation TEXT NOT NULL,
  new_generation INTEGER NOT NULL,
  old_task_version INTEGER NOT NULL,
  new_task_version INTEGER NOT NULL,
  old_source_grant_id TEXT,
  old_source_grant_version INTEGER,
  new_source_grant_id TEXT NOT NULL,
  new_source_grant_version INTEGER NOT NULL,
  old_derived_grant_id TEXT,
  old_derived_grant_version INTEGER,
  new_derived_grant_id TEXT,
  new_derived_grant_version INTEGER,
  target_session_id TEXT NOT NULL,
  scope_directory TEXT NOT NULL,
  scope_peer_scope TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('alert','limited-correction')),
  intent TEXT NOT NULL CHECK (intent = 'transfer-only'),
  deployment_statement TEXT CHECK (deployment_statement IS NULL OR deployment_statement = 'single-host-same-location'),
  terms_digest TEXT NOT NULL,
  old_stop_closed_at INTEGER NOT NULL,
  challenge_ref TEXT NOT NULL UNIQUE,
  confirmed_at INTEGER NOT NULL,
  UNIQUE (task_id, new_generation)
);

CREATE TABLE IF NOT EXISTS watch_parent_cascade_challenges (
  challenge TEXT PRIMARY KEY,
  parent_task_id TEXT NOT NULL REFERENCES watch_tasks(task_id),
  caller_session_id TEXT NOT NULL,
  old_owner_activation TEXT NOT NULL,
  old_generation INTEGER NOT NULL CHECK (old_generation >= 1),
  expected_parent_version INTEGER NOT NULL CHECK (expected_parent_version >= 1),
  new_owner_activation TEXT NOT NULL,
  target_session_id TEXT NOT NULL,
  scope_directory TEXT NOT NULL,
  scope_peer_scope TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('alert','limited-correction')),
  intent TEXT NOT NULL CHECK (intent = 'transfer-only'),
  deployment_statement TEXT CHECK (deployment_statement IS NULL OR deployment_statement = 'single-host-same-location'),
  terms_digest TEXT NOT NULL,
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
          AND host_contract_version = 1 AND host_boot_id IS NOT NULL
          AND host_incarnation IS NOT NULL AND host_revision IS NOT NULL
          AND host_inbox_frontier IS NOT NULL AND host_inbox_coverage = 'exact')
      OR (mode = 'alert' AND deployment_statement IS NULL
          AND host_contract_version IS NULL AND host_boot_id IS NULL
          AND host_incarnation IS NULL AND host_revision IS NULL
          AND host_inbox_frontier IS NULL AND host_inbox_coverage IS NULL))
);

CREATE UNIQUE INDEX IF NOT EXISTS one_open_parent_cascade_challenge
  ON watch_parent_cascade_challenges(parent_task_id) WHERE consumed_at IS NULL;

CREATE TABLE IF NOT EXISTS watch_parent_cascade_children (
  challenge TEXT NOT NULL REFERENCES watch_parent_cascade_challenges(challenge),
  task_id TEXT NOT NULL,
  target_session_id TEXT NOT NULL,
  owner_activation TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK (generation >= 1),
  task_version INTEGER NOT NULL CHECK (task_version >= 1),
  watch_state TEXT NOT NULL CHECK (watch_state IN ('active','paused','ended')),
  task_state TEXT NOT NULL CHECK (task_state IN ('not-started','in-progress','waiting','blocked','completed')),
  stop_closed_at INTEGER NOT NULL,
  source_grant_id TEXT NOT NULL,
  source_grant_version INTEGER NOT NULL CHECK (source_grant_version >= 1),
  source_grant_state TEXT NOT NULL CHECK (source_grant_state IN ('granted','revoked')),
  derived_grant_id TEXT,
  derived_grant_version INTEGER,
  derived_grant_state TEXT CHECK (derived_grant_state IS NULL OR derived_grant_state IN ('granted','revoked')),
  PRIMARY KEY (challenge, task_id),
  CHECK ((derived_grant_id IS NULL) = (derived_grant_version IS NULL)
     AND (derived_grant_id IS NULL) = (derived_grant_state IS NULL))
);

CREATE TABLE IF NOT EXISTS watch_parent_cascade_grants (
  challenge TEXT NOT NULL REFERENCES watch_parent_cascade_challenges(challenge),
  grant_id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version >= 1),
  target_session_id TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('alert','limited-correction')),
  PRIMARY KEY (challenge, grant_id)
);

CREATE TABLE IF NOT EXISTS watch_parent_cascade_audit (
  cascade_id TEXT PRIMARY KEY,
  parent_task_id TEXT NOT NULL,
  caller_session_id TEXT NOT NULL,
  old_owner_activation TEXT NOT NULL,
  old_generation INTEGER NOT NULL,
  new_owner_activation TEXT NOT NULL,
  new_generation INTEGER NOT NULL,
  old_parent_version INTEGER NOT NULL,
  new_parent_version INTEGER NOT NULL,
  target_session_id TEXT NOT NULL,
  scope_directory TEXT NOT NULL,
  scope_peer_scope TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('alert','limited-correction')),
  intent TEXT NOT NULL CHECK (intent = 'transfer-only'),
  deployment_statement TEXT CHECK (deployment_statement IS NULL OR deployment_statement = 'single-host-same-location'),
  terms_digest TEXT NOT NULL,
  old_stop_closed_at INTEGER NOT NULL,
  old_parent_grant_id TEXT,
  old_parent_grant_version INTEGER,
  new_parent_grant_id TEXT,
  new_parent_grant_version INTEGER,
  challenge_ref TEXT NOT NULL UNIQUE,
  confirmed_at INTEGER NOT NULL,
  UNIQUE (parent_task_id, new_generation)
);

CREATE TABLE IF NOT EXISTS watch_parent_cascade_audit_children (
  cascade_id TEXT NOT NULL REFERENCES watch_parent_cascade_audit(cascade_id),
  task_id TEXT NOT NULL,
  old_owner_activation TEXT NOT NULL,
  old_generation INTEGER NOT NULL,
  new_generation INTEGER NOT NULL,
  old_version INTEGER NOT NULL,
  new_version INTEGER NOT NULL,
  source_grant_id TEXT,
  source_grant_version INTEGER,
  derived_grant_id TEXT,
  derived_grant_version INTEGER,
  task_state_before TEXT NOT NULL,
  stop_closed_at INTEGER NOT NULL,
  PRIMARY KEY (cascade_id, task_id)
);
`


// Schema 13 appends the ordinal and audit fence columns; the schema-12 CHECKs
// are unchanged so 12→13 stays a plain additive ALTER.
/**
 * The fixed schema-13 shape. A 12→13 migration alters this in place; a 13→14
 * migration rebuilds only the four intent-bearing tables below.
 */
export const DELEGATED_RECOVERY_DDL_V13 = `
CREATE TABLE IF NOT EXISTS watch_delegated_recovery_challenges (
  challenge TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES watch_tasks(task_id),
  caller_session_id TEXT NOT NULL,
  old_owner_activation TEXT NOT NULL,
  old_generation INTEGER NOT NULL CHECK (old_generation >= 1),
  expected_task_version INTEGER NOT NULL CHECK (expected_task_version >= 1),
  parent_task_id TEXT NOT NULL REFERENCES watch_tasks(task_id),
  parent_session_id TEXT NOT NULL,
  parent_owner_activation TEXT NOT NULL,
  parent_generation INTEGER NOT NULL CHECK (parent_generation >= 1),
  expected_parent_version INTEGER NOT NULL CHECK (expected_parent_version >= 1),
  new_owner_activation TEXT NOT NULL,
  source_grant_id TEXT NOT NULL,
  source_grant_version INTEGER NOT NULL CHECK (source_grant_version >= 1),
  source_grant_mode TEXT NOT NULL CHECK (source_grant_mode IN ('alert','limited-correction')),
  target_session_id TEXT NOT NULL,
  scope_directory TEXT NOT NULL,
  scope_peer_scope TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('alert','limited-correction')),
  intent TEXT NOT NULL CHECK (intent = 'transfer-only'),
  deployment_statement TEXT CHECK (deployment_statement IS NULL OR deployment_statement = 'single-host-same-location'),
  terms_digest TEXT NOT NULL,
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
          AND host_contract_version = 1 AND host_boot_id IS NOT NULL
          AND host_incarnation IS NOT NULL AND host_revision IS NOT NULL
          AND host_inbox_frontier IS NOT NULL AND host_inbox_coverage = 'exact')
      OR (mode = 'alert' AND deployment_statement IS NULL
          AND host_contract_version IS NULL AND host_boot_id IS NULL
          AND host_incarnation IS NULL AND host_revision IS NULL
          AND host_inbox_frontier IS NULL AND host_inbox_coverage IS NULL))
);

CREATE UNIQUE INDEX IF NOT EXISTS one_open_delegated_recovery_challenge
  ON watch_delegated_recovery_challenges(task_id) WHERE consumed_at IS NULL;

CREATE TABLE IF NOT EXISTS watch_delegated_recovery_audit (
  recovery_id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES watch_tasks(task_id),
  parent_task_id TEXT NOT NULL,
  parent_session_id TEXT NOT NULL,
  old_owner_activation TEXT NOT NULL,
  old_generation INTEGER NOT NULL,
  new_owner_activation TEXT NOT NULL,
  new_generation INTEGER NOT NULL,
  old_task_version INTEGER NOT NULL,
  new_task_version INTEGER NOT NULL,
  old_source_grant_id TEXT,
  old_source_grant_version INTEGER,
  new_source_grant_id TEXT NOT NULL,
  new_source_grant_version INTEGER NOT NULL,
  old_derived_grant_id TEXT,
  old_derived_grant_version INTEGER,
  new_derived_grant_id TEXT,
  new_derived_grant_version INTEGER,
  target_session_id TEXT NOT NULL,
  scope_directory TEXT NOT NULL,
  scope_peer_scope TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('alert','limited-correction')),
  intent TEXT NOT NULL CHECK (intent = 'transfer-only'),
  deployment_statement TEXT CHECK (deployment_statement IS NULL OR deployment_statement = 'single-host-same-location'),
  terms_digest TEXT NOT NULL,
  old_stop_closed_at INTEGER NOT NULL,
  host_contract_version INTEGER,
  host_boot_id TEXT,
  host_incarnation TEXT,
  host_revision INTEGER,
  host_inbox_frontier INTEGER,
  host_inbox_ordinal INTEGER,
  host_inbox_coverage TEXT CHECK (host_inbox_coverage IS NULL OR host_inbox_coverage IN ('exact','live')),
  challenge_ref TEXT NOT NULL UNIQUE,
  confirmed_at INTEGER NOT NULL,
  UNIQUE (task_id, new_generation)
);

CREATE TABLE IF NOT EXISTS watch_parent_cascade_challenges (
  challenge TEXT PRIMARY KEY,
  parent_task_id TEXT NOT NULL REFERENCES watch_tasks(task_id),
  caller_session_id TEXT NOT NULL,
  old_owner_activation TEXT NOT NULL,
  old_generation INTEGER NOT NULL CHECK (old_generation >= 1),
  expected_parent_version INTEGER NOT NULL CHECK (expected_parent_version >= 1),
  new_owner_activation TEXT NOT NULL,
  target_session_id TEXT NOT NULL,
  scope_directory TEXT NOT NULL,
  scope_peer_scope TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('alert','limited-correction')),
  intent TEXT NOT NULL CHECK (intent = 'transfer-only'),
  deployment_statement TEXT CHECK (deployment_statement IS NULL OR deployment_statement = 'single-host-same-location'),
  terms_digest TEXT NOT NULL,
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
          AND host_contract_version = 1 AND host_boot_id IS NOT NULL
          AND host_incarnation IS NOT NULL AND host_revision IS NOT NULL
          AND host_inbox_frontier IS NOT NULL AND host_inbox_coverage = 'exact')
      OR (mode = 'alert' AND deployment_statement IS NULL
          AND host_contract_version IS NULL AND host_boot_id IS NULL
          AND host_incarnation IS NULL AND host_revision IS NULL
          AND host_inbox_frontier IS NULL AND host_inbox_coverage IS NULL))
);

CREATE UNIQUE INDEX IF NOT EXISTS one_open_parent_cascade_challenge
  ON watch_parent_cascade_challenges(parent_task_id) WHERE consumed_at IS NULL;

CREATE TABLE IF NOT EXISTS watch_parent_cascade_children (
  challenge TEXT NOT NULL REFERENCES watch_parent_cascade_challenges(challenge),
  task_id TEXT NOT NULL,
  target_session_id TEXT NOT NULL,
  owner_activation TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK (generation >= 1),
  task_version INTEGER NOT NULL CHECK (task_version >= 1),
  watch_state TEXT NOT NULL CHECK (watch_state IN ('active','paused','ended')),
  task_state TEXT NOT NULL CHECK (task_state IN ('not-started','in-progress','waiting','blocked','completed')),
  stop_closed_at INTEGER NOT NULL,
  source_grant_id TEXT NOT NULL,
  source_grant_version INTEGER NOT NULL CHECK (source_grant_version >= 1),
  source_grant_state TEXT NOT NULL CHECK (source_grant_state IN ('granted','revoked')),
  derived_grant_id TEXT,
  derived_grant_version INTEGER,
  derived_grant_state TEXT CHECK (derived_grant_state IS NULL OR derived_grant_state IN ('granted','revoked')),
  PRIMARY KEY (challenge, task_id),
  CHECK ((derived_grant_id IS NULL) = (derived_grant_version IS NULL)
     AND (derived_grant_id IS NULL) = (derived_grant_state IS NULL))
);

CREATE TABLE IF NOT EXISTS watch_parent_cascade_grants (
  challenge TEXT NOT NULL REFERENCES watch_parent_cascade_challenges(challenge),
  grant_id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version >= 1),
  target_session_id TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('alert','limited-correction')),
  PRIMARY KEY (challenge, grant_id)
);

CREATE TABLE IF NOT EXISTS watch_parent_cascade_audit (
  cascade_id TEXT PRIMARY KEY,
  parent_task_id TEXT NOT NULL,
  caller_session_id TEXT NOT NULL,
  old_owner_activation TEXT NOT NULL,
  old_generation INTEGER NOT NULL,
  new_owner_activation TEXT NOT NULL,
  new_generation INTEGER NOT NULL,
  old_parent_version INTEGER NOT NULL,
  new_parent_version INTEGER NOT NULL,
  target_session_id TEXT NOT NULL,
  scope_directory TEXT NOT NULL,
  scope_peer_scope TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('alert','limited-correction')),
  intent TEXT NOT NULL CHECK (intent = 'transfer-only'),
  deployment_statement TEXT CHECK (deployment_statement IS NULL OR deployment_statement = 'single-host-same-location'),
  terms_digest TEXT NOT NULL,
  old_stop_closed_at INTEGER NOT NULL,
  host_contract_version INTEGER,
  host_boot_id TEXT,
  host_incarnation TEXT,
  host_revision INTEGER,
  host_inbox_frontier INTEGER,
  host_inbox_ordinal INTEGER,
  host_inbox_coverage TEXT CHECK (host_inbox_coverage IS NULL OR host_inbox_coverage IN ('exact','live')),
  old_parent_grant_id TEXT,
  old_parent_grant_version INTEGER,
  new_parent_grant_id TEXT,
  new_parent_grant_version INTEGER,
  challenge_ref TEXT NOT NULL UNIQUE,
  confirmed_at INTEGER NOT NULL,
  UNIQUE (parent_task_id, new_generation)
);

CREATE TABLE IF NOT EXISTS watch_parent_cascade_audit_children (
  cascade_id TEXT NOT NULL REFERENCES watch_parent_cascade_audit(cascade_id),
  task_id TEXT NOT NULL,
  old_owner_activation TEXT NOT NULL,
  old_generation INTEGER NOT NULL,
  new_generation INTEGER NOT NULL,
  old_version INTEGER NOT NULL,
  new_version INTEGER NOT NULL,
  source_grant_id TEXT,
  source_grant_version INTEGER,
  derived_grant_id TEXT,
  derived_grant_version INTEGER,
  task_state_before TEXT NOT NULL,
  stop_closed_at INTEGER NOT NULL,
  PRIMARY KEY (cascade_id, task_id)
);
`


export const DELEGATED_RECOVERY_DDL = `
CREATE TABLE IF NOT EXISTS watch_delegated_recovery_challenges (
  challenge TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES watch_tasks(task_id),
  caller_session_id TEXT NOT NULL,
  old_owner_activation TEXT NOT NULL,
  old_generation INTEGER NOT NULL CHECK (old_generation >= 1),
  expected_task_version INTEGER NOT NULL CHECK (expected_task_version >= 1),
  parent_task_id TEXT NOT NULL REFERENCES watch_tasks(task_id),
  parent_session_id TEXT NOT NULL,
  parent_owner_activation TEXT NOT NULL,
  parent_generation INTEGER NOT NULL CHECK (parent_generation >= 1),
  expected_parent_version INTEGER NOT NULL CHECK (expected_parent_version >= 1),
  new_owner_activation TEXT NOT NULL,
  source_grant_id TEXT NOT NULL,
  source_grant_version INTEGER NOT NULL CHECK (source_grant_version >= 1),
  source_grant_mode TEXT NOT NULL CHECK (source_grant_mode IN ('alert','limited-correction')),
  target_session_id TEXT NOT NULL,
  scope_directory TEXT NOT NULL,
  scope_peer_scope TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('alert','limited-correction')),
  intent TEXT NOT NULL CHECK (intent IN ('transfer-only','resume-monitoring')),
  deployment_statement TEXT CHECK (deployment_statement IS NULL OR deployment_statement = 'single-host-same-location'),
  terms_digest TEXT NOT NULL,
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
  CHECK (
      (mode = 'limited-correction' AND intent = 'transfer-only'
        AND deployment_statement IS NOT NULL
        AND host_contract_version = 1 AND host_boot_id IS NOT NULL
        AND host_incarnation IS NOT NULL AND host_revision IS NOT NULL
        AND host_inbox_frontier IS NOT NULL AND host_inbox_coverage = 'exact')
      OR (mode = 'limited-correction' AND intent = 'resume-monitoring'
        AND deployment_statement IS NOT NULL
        AND host_contract_version = 1 AND host_boot_id IS NOT NULL
        AND host_incarnation IS NOT NULL AND host_revision IS NOT NULL
        AND host_inbox_frontier IS NOT NULL AND host_inbox_ordinal IS NOT NULL
        AND host_inbox_coverage = 'exact')
      OR (mode = 'alert' AND intent = 'transfer-only' AND deployment_statement IS NULL
        AND host_contract_version IS NULL AND host_boot_id IS NULL
        AND host_incarnation IS NULL AND host_revision IS NULL
        AND host_inbox_frontier IS NULL AND host_inbox_ordinal IS NULL
        AND host_inbox_coverage IS NULL)
      OR (mode = 'alert' AND intent = 'resume-monitoring' AND deployment_statement IS NULL
        AND host_contract_version = 1 AND host_boot_id IS NOT NULL
        AND host_incarnation IS NOT NULL AND host_revision IS NOT NULL
        AND host_inbox_frontier IS NOT NULL AND host_inbox_ordinal IS NOT NULL
        AND host_inbox_coverage = 'exact'))
);

CREATE UNIQUE INDEX IF NOT EXISTS one_open_delegated_recovery_challenge
  ON watch_delegated_recovery_challenges(task_id) WHERE consumed_at IS NULL;

CREATE TABLE IF NOT EXISTS watch_delegated_recovery_audit (
  recovery_id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES watch_tasks(task_id),
  parent_task_id TEXT NOT NULL,
  parent_session_id TEXT NOT NULL,
  old_owner_activation TEXT NOT NULL,
  old_generation INTEGER NOT NULL,
  new_owner_activation TEXT NOT NULL,
  new_generation INTEGER NOT NULL,
  old_task_version INTEGER NOT NULL,
  new_task_version INTEGER NOT NULL,
  old_source_grant_id TEXT,
  old_source_grant_version INTEGER,
  new_source_grant_id TEXT NOT NULL,
  new_source_grant_version INTEGER NOT NULL,
  old_derived_grant_id TEXT,
  old_derived_grant_version INTEGER,
  new_derived_grant_id TEXT,
  new_derived_grant_version INTEGER,
  target_session_id TEXT NOT NULL,
  scope_directory TEXT NOT NULL,
  scope_peer_scope TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('alert','limited-correction')),
  intent TEXT NOT NULL CHECK (intent IN ('transfer-only','resume-monitoring')),
  deployment_statement TEXT CHECK (deployment_statement IS NULL OR deployment_statement = 'single-host-same-location'),
  terms_digest TEXT NOT NULL,
  old_stop_closed_at INTEGER NOT NULL,
  host_contract_version INTEGER,
  host_boot_id TEXT,
  host_incarnation TEXT,
  host_revision INTEGER,
  host_inbox_frontier INTEGER,
  host_inbox_ordinal INTEGER,
  host_inbox_coverage TEXT CHECK (host_inbox_coverage IS NULL OR host_inbox_coverage IN ('exact','live')),
  challenge_ref TEXT NOT NULL UNIQUE,
  confirmed_at INTEGER NOT NULL,
  UNIQUE (task_id, new_generation)
);

CREATE TABLE IF NOT EXISTS watch_parent_cascade_challenges (
  challenge TEXT PRIMARY KEY,
  parent_task_id TEXT NOT NULL REFERENCES watch_tasks(task_id),
  caller_session_id TEXT NOT NULL,
  old_owner_activation TEXT NOT NULL,
  old_generation INTEGER NOT NULL CHECK (old_generation >= 1),
  expected_parent_version INTEGER NOT NULL CHECK (expected_parent_version >= 1),
  new_owner_activation TEXT NOT NULL,
  target_session_id TEXT NOT NULL,
  scope_directory TEXT NOT NULL,
  scope_peer_scope TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('alert','limited-correction')),
  intent TEXT NOT NULL CHECK (intent IN ('transfer-only','resume-monitoring')),
  deployment_statement TEXT CHECK (deployment_statement IS NULL OR deployment_statement = 'single-host-same-location'),
  terms_digest TEXT NOT NULL,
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
  CHECK (
      (mode = 'limited-correction' AND intent = 'transfer-only'
        AND deployment_statement IS NOT NULL
        AND host_contract_version = 1 AND host_boot_id IS NOT NULL
        AND host_incarnation IS NOT NULL AND host_revision IS NOT NULL
        AND host_inbox_frontier IS NOT NULL AND host_inbox_coverage = 'exact')
      OR (mode = 'limited-correction' AND intent = 'resume-monitoring'
        AND deployment_statement IS NOT NULL
        AND host_contract_version = 1 AND host_boot_id IS NOT NULL
        AND host_incarnation IS NOT NULL AND host_revision IS NOT NULL
        AND host_inbox_frontier IS NOT NULL AND host_inbox_ordinal IS NOT NULL
        AND host_inbox_coverage = 'exact')
      OR (mode = 'alert' AND intent = 'transfer-only' AND deployment_statement IS NULL
        AND host_contract_version IS NULL AND host_boot_id IS NULL
        AND host_incarnation IS NULL AND host_revision IS NULL
        AND host_inbox_frontier IS NULL AND host_inbox_ordinal IS NULL
        AND host_inbox_coverage IS NULL)
      OR (mode = 'alert' AND intent = 'resume-monitoring' AND deployment_statement IS NULL
        AND host_contract_version = 1 AND host_boot_id IS NOT NULL
        AND host_incarnation IS NOT NULL AND host_revision IS NOT NULL
        AND host_inbox_frontier IS NOT NULL AND host_inbox_ordinal IS NOT NULL
        AND host_inbox_coverage = 'exact'))
);

CREATE UNIQUE INDEX IF NOT EXISTS one_open_parent_cascade_challenge
  ON watch_parent_cascade_challenges(parent_task_id) WHERE consumed_at IS NULL;

CREATE TABLE IF NOT EXISTS watch_parent_cascade_children (
  challenge TEXT NOT NULL REFERENCES watch_parent_cascade_challenges(challenge),
  task_id TEXT NOT NULL,
  target_session_id TEXT NOT NULL,
  owner_activation TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK (generation >= 1),
  task_version INTEGER NOT NULL CHECK (task_version >= 1),
  watch_state TEXT NOT NULL CHECK (watch_state IN ('active','paused','ended')),
  task_state TEXT NOT NULL CHECK (task_state IN ('not-started','in-progress','waiting','blocked','completed')),
  stop_closed_at INTEGER NOT NULL,
  source_grant_id TEXT NOT NULL,
  source_grant_version INTEGER NOT NULL CHECK (source_grant_version >= 1),
  source_grant_state TEXT NOT NULL CHECK (source_grant_state IN ('granted','revoked')),
  derived_grant_id TEXT,
  derived_grant_version INTEGER,
  derived_grant_state TEXT CHECK (derived_grant_state IS NULL OR derived_grant_state IN ('granted','revoked')),
  PRIMARY KEY (challenge, task_id),
  CHECK ((derived_grant_id IS NULL) = (derived_grant_version IS NULL)
     AND (derived_grant_id IS NULL) = (derived_grant_state IS NULL))
);

CREATE TABLE IF NOT EXISTS watch_parent_cascade_grants (
  challenge TEXT NOT NULL REFERENCES watch_parent_cascade_challenges(challenge),
  grant_id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version >= 1),
  target_session_id TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('alert','limited-correction')),
  PRIMARY KEY (challenge, grant_id)
);

CREATE TABLE IF NOT EXISTS watch_parent_cascade_audit (
  cascade_id TEXT PRIMARY KEY,
  parent_task_id TEXT NOT NULL,
  caller_session_id TEXT NOT NULL,
  old_owner_activation TEXT NOT NULL,
  old_generation INTEGER NOT NULL,
  new_owner_activation TEXT NOT NULL,
  new_generation INTEGER NOT NULL,
  old_parent_version INTEGER NOT NULL,
  new_parent_version INTEGER NOT NULL,
  target_session_id TEXT NOT NULL,
  scope_directory TEXT NOT NULL,
  scope_peer_scope TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('alert','limited-correction')),
  intent TEXT NOT NULL CHECK (intent IN ('transfer-only','resume-monitoring')),
  deployment_statement TEXT CHECK (deployment_statement IS NULL OR deployment_statement = 'single-host-same-location'),
  terms_digest TEXT NOT NULL,
  old_stop_closed_at INTEGER NOT NULL,
  host_contract_version INTEGER,
  host_boot_id TEXT,
  host_incarnation TEXT,
  host_revision INTEGER,
  host_inbox_frontier INTEGER,
  host_inbox_ordinal INTEGER,
  host_inbox_coverage TEXT CHECK (host_inbox_coverage IS NULL OR host_inbox_coverage IN ('exact','live')),
  old_parent_grant_id TEXT,
  old_parent_grant_version INTEGER,
  new_parent_grant_id TEXT,
  new_parent_grant_version INTEGER,
  challenge_ref TEXT NOT NULL UNIQUE,
  confirmed_at INTEGER NOT NULL,
  UNIQUE (parent_task_id, new_generation)
);

CREATE TABLE IF NOT EXISTS watch_parent_cascade_audit_children (
  cascade_id TEXT NOT NULL REFERENCES watch_parent_cascade_audit(cascade_id),
  task_id TEXT NOT NULL,
  old_owner_activation TEXT NOT NULL,
  old_generation INTEGER NOT NULL,
  new_generation INTEGER NOT NULL,
  old_version INTEGER NOT NULL,
  new_version INTEGER NOT NULL,
  source_grant_id TEXT,
  source_grant_version INTEGER,
  derived_grant_id TEXT,
  derived_grant_version INTEGER,
  task_state_before TEXT NOT NULL,
  stop_closed_at INTEGER NOT NULL,
  PRIMARY KEY (cascade_id, task_id)
);
`

export const DELEGATED_RECOVERY_V14_REBUILD_TABLES = [
  "watch_delegated_recovery_challenges",
  "watch_delegated_recovery_audit",
  "watch_parent_cascade_challenges",
  "watch_parent_cascade_audit",
] as const

/** One v14 table definition, optionally renamed for a create-copy-rename step. */
export function delegatedRecoveryV14TableSql(
  table: (typeof DELEGATED_RECOVERY_V14_REBUILD_TABLES)[number],
  name: string = table,
): string {
  const marker = `CREATE TABLE IF NOT EXISTS ${table} (`
  const start = DELEGATED_RECOVERY_DDL.indexOf(marker)
  if (start < 0) throw new Error(`missing v14 table definition for ${table}`)
  const end = DELEGATED_RECOVERY_DDL.indexOf("\n);", start)
  if (end < 0) throw new Error(`unterminated v14 table definition for ${table}`)
  return DELEGATED_RECOVERY_DDL.slice(start, end + 3).replace(marker, `CREATE TABLE ${name} (`)
}
export const DELEGATED_RECOVERY_REQUIRED_TABLES = [
  "watch_delegated_recovery_challenges",
  "watch_delegated_recovery_audit",
  "watch_parent_cascade_challenges",
  "watch_parent_cascade_children",
  "watch_parent_cascade_grants",
  "watch_parent_cascade_audit",
  "watch_parent_cascade_audit_children",
] as const

export const REQUIRED_SCHEMA12_DELEGATED_RECOVERY_CHALLENGE_COLUMNS = [
  "challenge", "task_id", "caller_session_id", "old_owner_activation", "old_generation",
  "expected_task_version", "parent_task_id", "parent_session_id", "parent_owner_activation",
  "parent_generation", "expected_parent_version", "new_owner_activation", "source_grant_id",
  "source_grant_version", "source_grant_mode", "target_session_id", "scope_directory", "scope_peer_scope", "mode",
  "intent", "deployment_statement", "terms_digest", "review_summary", "host_contract_version",
  "host_boot_id", "host_incarnation", "host_revision", "host_inbox_frontier",
  "host_inbox_coverage", "created_at", "expires_at", "consumed_at",
] as const

export const REQUIRED_SCHEMA12_DELEGATED_RECOVERY_AUDIT_COLUMNS = [
  "recovery_id", "task_id", "parent_task_id", "parent_session_id", "old_owner_activation",
  "old_generation", "new_owner_activation", "new_generation", "old_task_version",
  "new_task_version", "old_source_grant_id", "old_source_grant_version", "new_source_grant_id",
  "new_source_grant_version", "old_derived_grant_id", "old_derived_grant_version",
  "new_derived_grant_id", "new_derived_grant_version", "target_session_id", "scope_directory",
  "scope_peer_scope", "mode", "intent", "deployment_statement", "terms_digest",
  "old_stop_closed_at", "challenge_ref", "confirmed_at",
] as const

export const REQUIRED_SCHEMA12_PARENT_CASCADE_CHALLENGE_COLUMNS = [
  "challenge", "parent_task_id", "caller_session_id", "old_owner_activation", "old_generation",
  "expected_parent_version", "new_owner_activation", "target_session_id", "scope_directory",
  "scope_peer_scope", "mode", "intent", "deployment_statement", "terms_digest", "review_summary",
  "host_contract_version", "host_boot_id", "host_incarnation", "host_revision",
  "host_inbox_frontier", "host_inbox_coverage", "created_at", "expires_at", "consumed_at",
] as const

export const REQUIRED_SCHEMA12_PARENT_CASCADE_AUDIT_COLUMNS = [
  "cascade_id", "parent_task_id", "caller_session_id", "old_owner_activation", "old_generation",
  "new_owner_activation", "new_generation", "old_parent_version", "new_parent_version",
  "target_session_id", "scope_directory", "scope_peer_scope", "mode", "intent",
  "deployment_statement", "terms_digest", "old_stop_closed_at",
  "old_parent_grant_id", "old_parent_grant_version", "new_parent_grant_id", "new_parent_grant_version",
  "challenge_ref", "confirmed_at",
] as const

// Schema 13 appends the observed journal ordinal to challenges and stores the
// audited host fence on both audit tables.
export const REQUIRED_DELEGATED_RECOVERY_CHALLENGE_COLUMNS = [
  ...REQUIRED_SCHEMA12_DELEGATED_RECOVERY_CHALLENGE_COLUMNS.slice(0, -5),
  "host_inbox_ordinal",
  ...REQUIRED_SCHEMA12_DELEGATED_RECOVERY_CHALLENGE_COLUMNS.slice(-5),
] as const

export const REQUIRED_DELEGATED_RECOVERY_AUDIT_COLUMNS = [
  ...REQUIRED_SCHEMA12_DELEGATED_RECOVERY_AUDIT_COLUMNS.slice(0, -2),
  "host_contract_version", "host_boot_id", "host_incarnation", "host_revision",
  "host_inbox_frontier", "host_inbox_ordinal", "host_inbox_coverage",
  ...REQUIRED_SCHEMA12_DELEGATED_RECOVERY_AUDIT_COLUMNS.slice(-2),
] as const

export const REQUIRED_PARENT_CASCADE_CHALLENGE_COLUMNS = [
  ...REQUIRED_SCHEMA12_PARENT_CASCADE_CHALLENGE_COLUMNS.slice(0, -5),
  "host_inbox_ordinal",
  ...REQUIRED_SCHEMA12_PARENT_CASCADE_CHALLENGE_COLUMNS.slice(-5),
] as const

export const REQUIRED_PARENT_CASCADE_CHILD_COLUMNS = [
  "challenge", "task_id", "target_session_id", "owner_activation", "generation", "task_version", "watch_state",
  "task_state", "stop_closed_at", "source_grant_id", "source_grant_version", "source_grant_state",
  "derived_grant_id", "derived_grant_version", "derived_grant_state",
] as const

export const REQUIRED_PARENT_CASCADE_GRANT_COLUMNS = [
  "challenge", "grant_id", "version", "target_session_id", "mode",
] as const

export const REQUIRED_PARENT_CASCADE_AUDIT_CHILD_COLUMNS = [
  "cascade_id", "task_id", "old_owner_activation", "old_generation", "new_generation",
  "old_version", "new_version", "source_grant_id", "source_grant_version",
  "derived_grant_id", "derived_grant_version", "task_state_before", "stop_closed_at",
] as const

export const REQUIRED_PARENT_CASCADE_AUDIT_COLUMNS = [
  ...REQUIRED_SCHEMA12_PARENT_CASCADE_AUDIT_COLUMNS.slice(0, -2),
  "host_contract_version", "host_boot_id", "host_incarnation", "host_revision",
  "host_inbox_frontier", "host_inbox_ordinal", "host_inbox_coverage",
  ...REQUIRED_SCHEMA12_PARENT_CASCADE_AUDIT_COLUMNS.slice(-2),
] as const

interface DelegatedLinkRow {
  readonly task_id: string
  readonly grant_id: string
  readonly grant_version: number
  readonly parent_task_id: string
  readonly parent_session_id: string
  readonly target_session_id: string
  readonly verified_parent_id: string
  readonly verified_directory: string
  readonly verified_scope: string
  readonly verified_scope_source: string
  readonly verified_at: number
}

interface DelegationGrantRow {
  readonly grant_id: string
  readonly parent_task_id: string
  readonly parent_session_id: string
  readonly parent_task_version: number
  readonly owner_activation: string
  readonly mode: string
  readonly state: string
  readonly version: number
  readonly generation: number
  readonly scope_target_session_id: string
  readonly scope_directory: string
  readonly scope_peer_scope: string
  readonly deployment_statement: string | null
  readonly review_summary: string
  readonly terms_digest: string
  readonly confirmation_id: string
  readonly granted_at: number
  readonly revoked_at: number | null
}

interface CorrectionGrantRow {
  readonly task_id: string
  readonly grant_id: string
  readonly mode: string
  readonly state: string
  readonly version: number
  readonly generation: number
}

interface StopRow {
  readonly task_id: string
  readonly generation: number
  readonly owner_activation: string
  readonly state: string
  readonly closed_at: number | null
}

interface DelegatedChallengeRow {
  readonly challenge: string
  readonly task_id: string
  readonly caller_session_id: string
  readonly old_owner_activation: string
  readonly old_generation: number
  readonly expected_task_version: number
  readonly parent_task_id: string
  readonly parent_session_id: string
  readonly parent_owner_activation: string
  readonly parent_generation: number
  readonly expected_parent_version: number
  readonly new_owner_activation: string
  readonly source_grant_id: string
  readonly source_grant_version: number
  readonly source_grant_mode: string
  readonly target_session_id: string
  readonly scope_directory: string
  readonly scope_peer_scope: string
  readonly mode: string
  readonly intent: string
  readonly deployment_statement: string | null
  readonly terms_digest: string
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

interface CascadeChallengeRow {
  readonly challenge: string
  readonly parent_task_id: string
  readonly caller_session_id: string
  readonly old_owner_activation: string
  readonly old_generation: number
  readonly expected_parent_version: number
  readonly new_owner_activation: string
  readonly target_session_id: string
  readonly scope_directory: string
  readonly scope_peer_scope: string
  readonly mode: string
  readonly intent: string
  readonly deployment_statement: string | null
  readonly terms_digest: string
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

interface CascadeChildRow {
  readonly challenge: string
  readonly task_id: string
  readonly target_session_id: string
  readonly owner_activation: string
  readonly generation: number
  readonly task_version: number
  readonly watch_state: string
  readonly task_state: string
  readonly stop_closed_at: number
  readonly source_grant_id: string
  readonly source_grant_version: number
  readonly source_grant_state: string
  readonly derived_grant_id: string | null
  readonly derived_grant_version: number | null
  readonly derived_grant_state: string | null
}

interface CascadeGrantRow {
  readonly challenge: string
  readonly grant_id: string
  readonly version: number
  readonly target_session_id: string
  readonly mode: string
}

export function prepareDelegatedRecovery(
  host: RecoveryLedgerHost,
  input: DelegatedRecoveryPrepareInput,
): DelegatedRecoveryChallengeRecord {
  const validation = readDelegatedPrepare(host, input)
  const source = validation.source
  const fence = readFence(input, validation.mode, input.intent)
  const termsDigest = delegatedRecoveryTermsDigest({
    childTaskID: validation.child.task_id,
    oldOwnerActivation: validation.child.owner_activation,
    oldGeneration: validation.child.generation,
    expectedChildVersion: validation.child.version,
    parentTaskID: validation.parent.task_id,
    parentOwnerActivation: validation.parent.owner_activation,
    parentGeneration: validation.parent.generation,
    expectedParentVersion: validation.parent.version,
    newOwnerActivation: validation.parent.owner_activation,
    sourceGrantID: source.grant_id,
    sourceGrantVersion: source.version,
    targetSessionID: validation.child.target_session_id,
    directory: validation.link.verified_directory,
    peerScope: validation.link.verified_scope,
    mode: validation.mode,
    intent: input.intent,
    deployment: input.deployment ?? null,
    stopClosedAt: validation.stop.closed_at!,
    hostFence: fence,
  })

  host.db
    .query("UPDATE watch_delegated_recovery_challenges SET consumed_at = ? WHERE task_id = ? AND consumed_at IS NULL")
    .run(input.at, validation.child.task_id)
  const challenge = randomUUID()
  const ttl = ttlOf(input.ttlMs)
  const expiresAt = input.at + ttl
  host.db
    .query(
      `INSERT INTO watch_delegated_recovery_challenges (
        challenge, task_id, caller_session_id, old_owner_activation, old_generation,
        expected_task_version, parent_task_id, parent_session_id, parent_owner_activation,
        parent_generation, expected_parent_version, new_owner_activation,
        source_grant_id, source_grant_version, source_grant_mode, target_session_id,
        scope_directory, scope_peer_scope, mode, intent, deployment_statement,
        terms_digest, review_summary, host_contract_version, host_boot_id, host_incarnation,
        host_revision, host_inbox_frontier, host_inbox_ordinal, host_inbox_coverage, created_at, expires_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      challenge,
      validation.child.task_id,
      validation.caller,
      validation.child.owner_activation,
      validation.child.generation,
      validation.child.version,
      validation.parent.task_id,
      validation.parent.target_session_id,
      validation.parent.owner_activation,
      validation.parent.generation,
      validation.parent.version,
      validation.parent.owner_activation,
      source.grant_id,
      source.version,
      parseGrantMode(source.mode),
      validation.child.target_session_id,
      validation.link.verified_directory,
      validation.link.verified_scope,
      validation.mode,
      input.intent,
      input.deployment ?? null,
      termsDigest,
      WATCH_DELEGATED_RECOVERY_TERMS,
      fence?.contractVersion ?? null,
      fence?.bootID ?? null,
      fence?.incarnation ?? null,
      fence?.revision ?? null,
      fence?.inboxFrontier ?? null,
      fence?.inboxOrdinal ?? null,
      fence?.inboxCoverage ?? null,
      input.at,
      expiresAt,
    )
  return {
    challenge,
    taskID: validation.child.task_id,
    callerSessionID: validation.caller,
    oldOwnerActivation: validation.child.owner_activation,
    oldGeneration: validation.child.generation,
    expectedTaskVersion: validation.child.version,
    parentTaskID: validation.parent.task_id,
    parentSessionID: validation.parent.target_session_id,
    parentOwnerActivation: validation.parent.owner_activation,
    parentGeneration: validation.parent.generation,
    expectedParentVersion: validation.parent.version,
    newOwnerActivation: validation.parent.owner_activation,
    sourceGrantID: source.grant_id,
    sourceGrantVersion: source.version,
    sourceGrantMode: parseGrantMode(source.mode),
    targetSessionID: validation.child.target_session_id,
    directory: validation.link.verified_directory,
    peerScope: validation.link.verified_scope,
    mode: validation.mode,
    intent: input.intent,
    ...(input.deployment === undefined ? {} : { deployment: input.deployment }),
    termsDigest,
    reviewSummary: WATCH_DELEGATED_RECOVERY_TERMS,
    hostFence: fence,
    createdAt: input.at,
    expiresAt,
  }
}

export function confirmDelegatedRecovery(
  host: RecoveryLedgerHost,
  input: DelegatedRecoveryConfirmInput,
): {
  readonly task: WatchTaskRecord
  readonly audit: DelegatedRecoveryAuditRecord
  readonly changed: boolean
} {
  const challengeID = required(input.challenge, "challenge")
  const termsDigest = required(input.termsDigest, "termsDigest")
  const row = host.db
    .query("SELECT * FROM watch_delegated_recovery_challenges WHERE challenge = ?")
    .get(challengeID) as DelegatedChallengeRow | null
  if (row === null || row.consumed_at !== null) {
    throw new LedgerRecoveryFailure("grant_expired", "the delegated recovery challenge is unknown or consumed")
  }
  if (row.expires_at <= input.at) {
    host.db
      .query("UPDATE watch_delegated_recovery_challenges SET consumed_at = ? WHERE challenge = ?")
      .run(input.at, challengeID)
    throw new LedgerRecoveryFailure("grant_expired", "the delegated recovery challenge expired")
  }
  const validation = readDelegatedPrepare(host, input)
  const mode = readMode(row.mode)
  const intent = readIntent(row.intent)
  if (
    row.task_id !== validation.child.task_id ||
    row.caller_session_id !== validation.caller ||
    row.old_owner_activation !== validation.child.owner_activation ||
    row.old_generation !== validation.child.generation ||
    row.expected_task_version !== validation.child.version ||
    row.parent_task_id !== validation.parent.task_id ||
    row.parent_session_id !== validation.parent.target_session_id ||
    row.parent_owner_activation !== validation.parent.owner_activation ||
    row.parent_generation !== validation.parent.generation ||
    row.expected_parent_version !== validation.parent.version ||
    row.new_owner_activation !== validation.parent.owner_activation ||
    row.source_grant_id !== validation.source.grant_id ||
    row.source_grant_version !== validation.source.version ||
    row.source_grant_mode !== parseGrantMode(validation.source.mode) ||
    row.target_session_id !== validation.child.target_session_id ||
    row.scope_directory !== validation.link.verified_directory ||
    row.scope_peer_scope !== validation.link.verified_scope ||
    row.mode !== input.mode ||
    row.intent !== input.intent ||
    (row.deployment_statement ?? undefined) !== input.deployment ||
    row.review_summary !== WATCH_DELEGATED_RECOVERY_TERMS
  ) {
    throw new LedgerRecoveryFailure("grant_expired", "the delegated recovery challenge does not match this request")
  }
  const fence = readFence(input, mode, intent)
  if (!sameFence(hostFenceFromRow(row), fence)) {
    throw new LedgerRecoveryFailure("not_granted", "the host observation fence changed")
  }
  const currentTerms = delegatedRecoveryTermsDigest({
    childTaskID: validation.child.task_id,
    oldOwnerActivation: validation.child.owner_activation,
    oldGeneration: validation.child.generation,
    expectedChildVersion: validation.child.version,
    parentTaskID: validation.parent.task_id,
    parentOwnerActivation: validation.parent.owner_activation,
    parentGeneration: validation.parent.generation,
    expectedParentVersion: validation.parent.version,
    newOwnerActivation: validation.parent.owner_activation,
    sourceGrantID: validation.source.grant_id,
    sourceGrantVersion: validation.source.version,
    targetSessionID: validation.child.target_session_id,
    directory: validation.link.verified_directory,
    peerScope: validation.link.verified_scope,
    mode,
    intent,
    deployment: input.deployment ?? null,
    stopClosedAt: validation.stop.closed_at!,
    hostFence: fence,
  })
  if (termsDigest !== currentTerms || row.terms_digest !== currentTerms) {
    throw new LedgerRecoveryFailure("stale_version", "the delegated recovery terms or binding changed")
  }

  const oldSourceID = validation.link.grant_id
  const oldSourceVersion = validation.link.grant_version
  const oldDerived = correctionGrantRow(host.db, validation.child.task_id)
  const newGeneration = validation.child.generation + 1
  const newVersion = validation.child.version + 1
  const childUpdate = intent === "resume-monitoring"
    ? host.db
        .query(
          `UPDATE watch_tasks
              SET watch_state = 'active', owner_activation = ?, generation = ?, version = ?, mode = ?, updated_at = ?
            WHERE task_id = ? AND watch_state = ? AND owner_activation = ? AND generation = ? AND version = ?`,
        )
        .run(
          validation.parent.owner_activation,
          newGeneration,
          newVersion,
          mode,
          input.at,
          validation.child.task_id,
          validation.child.watch_state,
          validation.child.owner_activation,
          validation.child.generation,
          validation.child.version,
        )
    : host.db
        .query(
          `UPDATE watch_tasks SET owner_activation = ?, generation = ?, version = ?, mode = ?, updated_at = ?
           WHERE task_id = ? AND owner_activation = ? AND generation = ? AND version = ?`,
        )
        .run(
          validation.parent.owner_activation,
          newGeneration,
          newVersion,
          mode,
          input.at,
          validation.child.task_id,
          validation.child.owner_activation,
          validation.child.generation,
          validation.child.version,
        )
  if (childUpdate.changes !== 1) {
    throw new LedgerRecoveryFailure("stale_version", "the child task changed during delegated recovery")
  }
  if (oldDerived !== null && oldDerived.state === "granted") {
    host.db
      .query(
        "UPDATE watch_correction_grants SET state = 'revoked', version = version + 1, revoked_at = ? WHERE task_id = ? AND state = 'granted'",
      )
      .run(input.at, validation.child.task_id)
  }
  let newDerivedID: string | null = null
  let newDerivedVersion: number | null = null
  if (mode === "limited-correction") {
    newDerivedID = randomUUID()
    newDerivedVersion = (oldDerived?.version ?? 0) + 1
    const deployment = input.deployment!
    const digest = correctionTermsDigestFor({
      initiatorSessionID: validation.child.initiator_session_id,
      targetSessionID: validation.child.target_session_id,
      goal: validation.child.goal,
      generation: newGeneration,
      deployment,
    })
    if (oldDerived === null) {
      host.db
        .query(
          `INSERT INTO watch_correction_grants (
            task_id, grant_id, mode, state, version, generation, scope_target_session_id,
            review_summary, deployment_statement, terms_digest, confirmation_id,
            source_delegation_grant_id, source_delegation_grant_version, granted_at
          ) VALUES (?, ?, 'limited-correction', 'granted', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          validation.child.task_id,
          newDerivedID,
          newDerivedVersion,
          newGeneration,
          validation.child.target_session_id,
          WATCH_CORRECTION_TERMS,
          deployment,
          digest,
          challengeRef(challengeID),
          validation.source.grant_id,
          validation.source.version,
          input.at,
        )
    } else {
      host.db
        .query(
          `UPDATE watch_correction_grants SET
            grant_id = ?, mode = 'limited-correction', state = 'granted', version = ?,
            generation = ?, scope_target_session_id = ?, review_summary = ?, deployment_statement = ?,
            terms_digest = ?, confirmation_id = ?, source_delegation_grant_id = ?,
            source_delegation_grant_version = ?, granted_at = ?, revoked_at = NULL
           WHERE task_id = ?`,
        )
        .run(
          newDerivedID,
          newDerivedVersion,
          newGeneration,
          validation.child.target_session_id,
          WATCH_CORRECTION_TERMS,
          deployment,
          digest,
          challengeRef(challengeID),
          validation.source.grant_id,
          validation.source.version,
          input.at,
          validation.child.task_id,
        )
    }
  }
  host.db
    .query(
      `UPDATE watch_delegated_tasks SET
        grant_id = ?, grant_version = ?, parent_task_id = ?, parent_session_id = ?,
        target_session_id = ?, verified_parent_id = ?, verified_directory = ?, verified_scope = ?,
        verified_at = ?
       WHERE task_id = ?`,
    )
    .run(
      validation.source.grant_id,
      validation.source.version,
      validation.parent.task_id,
      validation.parent.target_session_id,
      validation.child.target_session_id,
      validation.parent.target_session_id,
      validation.link.verified_directory,
      validation.link.verified_scope,
      input.at,
      validation.child.task_id,
    )
  const consumed = host.db
    .query("UPDATE watch_delegated_recovery_challenges SET consumed_at = ? WHERE challenge = ? AND consumed_at IS NULL")
    .run(input.at, challengeID)
  if (consumed.changes !== 1) {
    throw new LedgerRecoveryFailure("grant_expired", "the delegated recovery challenge was consumed concurrently")
  }
  const auditID = randomUUID()
  host.db
    .query(
      `INSERT INTO watch_delegated_recovery_audit (
        recovery_id, task_id, parent_task_id, parent_session_id, old_owner_activation, old_generation,
        new_owner_activation, new_generation, old_task_version, new_task_version,
        old_source_grant_id, old_source_grant_version, new_source_grant_id, new_source_grant_version,
        old_derived_grant_id, old_derived_grant_version, new_derived_grant_id, new_derived_grant_version,
        target_session_id, scope_directory, scope_peer_scope, mode, intent, deployment_statement,
        terms_digest, old_stop_closed_at,
        host_contract_version, host_boot_id, host_incarnation, host_revision, host_inbox_frontier,
        host_inbox_ordinal, host_inbox_coverage,
        challenge_ref, confirmed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      auditID,
      validation.child.task_id,
      validation.parent.task_id,
      validation.parent.target_session_id,
      validation.child.owner_activation,
      validation.child.generation,
      validation.parent.owner_activation,
      newGeneration,
      validation.child.version,
      newVersion,
      oldSourceID,
      oldSourceVersion,
      validation.source.grant_id,
      validation.source.version,
      oldDerived?.grant_id ?? null,
      oldDerived?.version ?? null,
      newDerivedID,
      newDerivedVersion,
      validation.child.target_session_id,
      validation.link.verified_directory,
      validation.link.verified_scope,
      mode,
      intent,
      input.deployment ?? null,
      currentTerms,
      validation.stop.closed_at,
      fence?.contractVersion ?? null,
      fence?.bootID ?? null,
      fence?.incarnation ?? null,
      fence?.revision ?? null,
      fence?.inboxFrontier ?? null,
      fence?.inboxOrdinal ?? null,
      fence?.inboxCoverage ?? null,
      challengeRef(challengeID),
      input.at,
    )
  return { task: host.task(validation.child.task_id), audit: delegatedAuditRow(host, auditID), changed: true }
}

export function prepareParentCascade(
  host: RecoveryLedgerHost,
  input: ParentCascadePrepareInput,
): ParentCascadeChallengeRecord {
  const validation = readCascadePrepare(host, input)
  const fence = readFence(input, validation.mode, input.intent)
  const children = validation.children
  const grants = validation.grants
  const termsDigest = parentCascadeTermsDigest({
    parentTaskID: validation.parent.task_id,
    oldOwnerActivation: validation.parent.owner_activation,
    oldGeneration: validation.parent.generation,
    expectedParentVersion: validation.parent.version,
    newOwnerActivation: input.newOwnerActivation,
    targetSessionID: validation.parent.target_session_id,
    directory: input.directory,
    peerScope: input.peerScope,
    mode: validation.mode,
    intent: input.intent,
    deployment: input.deployment ?? null,
    parentStopClosedAt: validation.stop.closed_at!,
    children: children.map(childSnapshot),
    sourceGrants: grants,
    hostFence: fence,
  })
  host.db
    .query("UPDATE watch_parent_cascade_challenges SET consumed_at = ? WHERE parent_task_id = ? AND consumed_at IS NULL")
    .run(input.at, validation.parent.task_id)
  const challenge = randomUUID()
  const expiresAt = input.at + ttlOf(input.ttlMs)
  host.db
    .query(
      `INSERT INTO watch_parent_cascade_challenges (
        challenge, parent_task_id, caller_session_id, old_owner_activation, old_generation,
        expected_parent_version, new_owner_activation, target_session_id, scope_directory,
        scope_peer_scope, mode, intent, deployment_statement, terms_digest, review_summary,
        host_contract_version, host_boot_id, host_incarnation, host_revision, host_inbox_frontier,
        host_inbox_ordinal, host_inbox_coverage, created_at, expires_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      challenge,
      validation.parent.task_id,
      validation.caller,
      validation.parent.owner_activation,
      validation.parent.generation,
      validation.parent.version,
      input.newOwnerActivation,
      validation.parent.target_session_id,
      input.directory,
      input.peerScope,
      validation.mode,
      input.intent,
      input.deployment ?? null,
      termsDigest,
      WATCH_PARENT_CASCADE_TERMS,
      fence?.contractVersion ?? null,
      fence?.bootID ?? null,
      fence?.incarnation ?? null,
      fence?.revision ?? null,
      fence?.inboxFrontier ?? null,
      fence?.inboxOrdinal ?? null,
      fence?.inboxCoverage ?? null,
      input.at,
      expiresAt,
    )
  for (const child of children) {
    host.db
      .query(
        `INSERT INTO watch_parent_cascade_children (
          challenge, task_id, target_session_id, owner_activation, generation, task_version, watch_state, task_state,
          stop_closed_at, source_grant_id, source_grant_version, source_grant_state,
          derived_grant_id, derived_grant_version, derived_grant_state
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        challenge,
        child.task.task_id,
        child.task.target_session_id,
        child.task.owner_activation,
        child.task.generation,
        child.task.version,
        child.task.watch_state,
        child.task.task_state,
        child.stop.closed_at,
        child.link.grant_id,
        child.link.grant_version,
        child.sourceGrantState,
        child.derived?.grant_id ?? null,
        child.derived?.version ?? null,
        child.derived?.state ?? null,
      )
  }
  for (const grant of grants) {
    host.db
      .query(
        "INSERT INTO watch_parent_cascade_grants (challenge, grant_id, version, target_session_id, mode) VALUES (?, ?, ?, ?, ?)",
      )
      .run(challenge, grant.grantID, grant.version, grant.targetSessionID, grant.mode)
  }
  return {
    challenge,
    parentTaskID: validation.parent.task_id,
    callerSessionID: validation.caller,
    oldOwnerActivation: validation.parent.owner_activation,
    oldGeneration: validation.parent.generation,
    expectedParentVersion: validation.parent.version,
    newOwnerActivation: input.newOwnerActivation,
    targetSessionID: validation.parent.target_session_id,
    directory: input.directory,
    peerScope: input.peerScope,
    mode: validation.mode,
    intent: input.intent,
    ...(input.deployment === undefined ? {} : { deployment: input.deployment }),
    termsDigest,
    reviewSummary: WATCH_PARENT_CASCADE_TERMS,
    hostFence: fence,
    children: children.map(childSnapshot),
    sourceGrants: grants,
    createdAt: input.at,
    expiresAt,
  }
}

export function confirmParentCascade(
  host: RecoveryLedgerHost,
  input: ParentCascadeConfirmInput,
): {
  readonly parent: WatchTaskRecord
  readonly audit: ParentCascadeAuditRecord
  readonly children: readonly WatchTaskRecord[]
  readonly changed: boolean
} {
  const challengeID = required(input.challenge, "challenge")
  const termsDigest = required(input.termsDigest, "termsDigest")
  const row = host.db
    .query("SELECT * FROM watch_parent_cascade_challenges WHERE challenge = ?")
    .get(challengeID) as CascadeChallengeRow | null
  if (row === null || row.consumed_at !== null) {
    throw new LedgerRecoveryFailure("grant_expired", "the parent cascade challenge is unknown or consumed")
  }
  if (row.expires_at <= input.at) {
    host.db
      .query("UPDATE watch_parent_cascade_challenges SET consumed_at = ? WHERE challenge = ?")
      .run(input.at, challengeID)
    throw new LedgerRecoveryFailure("grant_expired", "the parent cascade challenge expired")
  }
  const validation = readCascadePrepare(host, input)
  const mode = readMode(row.mode)
  const intent = readIntent(row.intent)
  if (
    row.parent_task_id !== validation.parent.task_id ||
    row.caller_session_id !== validation.caller ||
    row.old_owner_activation !== validation.parent.owner_activation ||
    row.old_generation !== validation.parent.generation ||
    row.expected_parent_version !== validation.parent.version ||
    row.new_owner_activation !== input.newOwnerActivation ||
    row.target_session_id !== validation.parent.target_session_id ||
    row.scope_directory !== input.directory ||
    row.scope_peer_scope !== input.peerScope ||
    row.mode !== input.mode ||
    row.intent !== input.intent ||
    (row.deployment_statement ?? undefined) !== input.deployment ||
    row.review_summary !== WATCH_PARENT_CASCADE_TERMS
  ) {
    throw new LedgerRecoveryFailure("grant_expired", "the parent cascade challenge does not match this request")
  }
  const fence = readFence(input, mode, intent)
  if (!sameFence(hostFenceFromRow(row), fence)) {
    throw new LedgerRecoveryFailure("not_granted", "the host observation fence changed")
  }
  const children = validation.children
  const grants = validation.grants
  const currentTerms = parentCascadeTermsDigest({
    parentTaskID: validation.parent.task_id,
    oldOwnerActivation: validation.parent.owner_activation,
    oldGeneration: validation.parent.generation,
    expectedParentVersion: validation.parent.version,
    newOwnerActivation: input.newOwnerActivation,
    targetSessionID: validation.parent.target_session_id,
    directory: input.directory,
    peerScope: input.peerScope,
    mode,
    intent,
    deployment: input.deployment ?? null,
    parentStopClosedAt: validation.stop.closed_at!,
    children: children.map(childSnapshot),
    sourceGrants: grants,
    hostFence: fence,
  })
  if (termsDigest !== currentTerms || row.terms_digest !== currentTerms) {
    throw new LedgerRecoveryFailure("stale_version", "the parent cascade child/source set or terms changed")
  }
  const storedChildren = cascadeChildRows(host.db, challengeID)
  const storedGrants = cascadeGrantRows(host.db, challengeID)
  if (
    !sameChildSet(storedChildren, children) ||
    !sameGrantSet(storedGrants, grants)
  ) {
    throw new LedgerRecoveryFailure("stale_version", "the parent cascade child/source set changed; review it again")
  }

  // Revoke the complete reviewed source-grant set first.
  for (const grant of grants) {
    const changed = host.db
      .query(
        "UPDATE watch_delegation_grants SET state = 'revoked', version = version + 1, revoked_at = ? WHERE grant_id = ? AND version = ? AND state = 'granted'",
      )
      .run(input.at, grant.grantID, grant.version)
    if (changed.changes !== 1) {
      throw new LedgerRecoveryFailure("stale_version", `the source grant ${grant.grantID} changed during the cascade`)
    }
  }
  const childAudits: ParentCascadeAuditRecord["children"][number][] = []
  for (const child of children) {
    if (child.derived !== null && child.derived.state === "granted") {
      const changed = host.db
        .query(
          "UPDATE watch_correction_grants SET state = 'revoked', version = version + 1, revoked_at = ? WHERE task_id = ? AND version = ? AND state = 'granted'",
        )
        .run(input.at, child.task.task_id, child.derived.version)
      if (changed.changes !== 1) {
        throw new LedgerRecoveryFailure("stale_version", `the child derived grant ${child.task.task_id} changed`)
      }
    }
    const terminal = child.task.watch_state === "ended" || child.task.task_state === "completed"
    if (!terminal) {
      const paused = host.db
        .query(
          `UPDATE watch_tasks SET watch_state = 'paused', version = version + 1, updated_at = ?
           WHERE task_id = ? AND version = ? AND owner_activation = ? AND generation = ?`,
        )
        .run(
          input.at,
          child.task.task_id,
          child.task.version,
          child.task.owner_activation,
          child.task.generation,
        )
      if (paused.changes !== 1) {
        throw new LedgerRecoveryFailure("stale_version", `the child task ${child.task.task_id} changed during the cascade`)
      }
    }
    childAudits.push({
      taskID: child.task.task_id,
      oldOwnerActivation: child.task.owner_activation,
      oldGeneration: child.task.generation,
      newGeneration: child.task.generation,
      oldVersion: child.task.version,
      newVersion: terminal ? child.task.version : child.task.version + 1,
      sourceGrantID: child.link.grant_id,
      sourceGrantVersion: child.link.grant_version,
      derivedGrantID: child.derived?.grant_id ?? null,
      derivedGrantVersion: child.derived?.version ?? null,
      taskStateBefore: child.task.task_state,
      stopClosedAt: child.stop.closed_at!,
    })
  }
  const oldParentGrant = correctionGrantRow(host.db, validation.parent.task_id)
  if (oldParentGrant !== null && oldParentGrant.state === "granted") {
    const revoked = host.db
      .query(
        "UPDATE watch_correction_grants SET state = 'revoked', version = version + 1, revoked_at = ? WHERE task_id = ? AND state = 'granted'",
      )
      .run(input.at, validation.parent.task_id)
    if (revoked.changes !== 1) {
      throw new LedgerRecoveryFailure("stale_version", "the parent correction grant changed during the cascade")
    }
  }
  const newParentGeneration = validation.parent.generation + 1
  const newParentVersion = validation.parent.version + 1
  const parentUpdate = intent === "resume-monitoring"
    ? host.db
        .query(
          `UPDATE watch_tasks
              SET watch_state = 'active', owner_activation = ?, generation = ?, version = ?, mode = ?, updated_at = ?
            WHERE task_id = ? AND watch_state = ? AND owner_activation = ? AND generation = ? AND version = ?`,
        )
        .run(
          input.newOwnerActivation,
          newParentGeneration,
          newParentVersion,
          mode,
          input.at,
          validation.parent.task_id,
          validation.parent.watch_state,
          validation.parent.owner_activation,
          validation.parent.generation,
          validation.parent.version,
        )
    : host.db
        .query(
          `UPDATE watch_tasks SET owner_activation = ?, generation = ?, version = ?, mode = ?, updated_at = ?
           WHERE task_id = ? AND owner_activation = ? AND generation = ? AND version = ?`,
        )
        .run(
          input.newOwnerActivation,
          newParentGeneration,
          newParentVersion,
          mode,
          input.at,
          validation.parent.task_id,
          validation.parent.owner_activation,
          validation.parent.generation,
          validation.parent.version,
        )
  if (parentUpdate.changes !== 1) {
    throw new LedgerRecoveryFailure("stale_version", "the parent task changed during the cascade")
  }
  const newParentGrant =
    mode === "limited-correction"
      ? replaceParentCorrectionGrant(
          host,
          validation.parent,
          oldParentGrant,
          newParentGeneration,
          input.deployment!,
          challengeRef(challengeID),
          input.at,
        )
      : null
  const consumed = host.db
    .query("UPDATE watch_parent_cascade_challenges SET consumed_at = ? WHERE challenge = ? AND consumed_at IS NULL")
    .run(input.at, challengeID)
  if (consumed.changes !== 1) {
    throw new LedgerRecoveryFailure("grant_expired", "the parent cascade challenge was consumed concurrently")
  }
  const cascadeID = randomUUID()
  host.db
    .query(
      `INSERT INTO watch_parent_cascade_audit (
        cascade_id, parent_task_id, caller_session_id, old_owner_activation, old_generation,
        new_owner_activation, new_generation, old_parent_version, new_parent_version,
        target_session_id, scope_directory, scope_peer_scope, mode, intent, deployment_statement,
        terms_digest, old_stop_closed_at,
        host_contract_version, host_boot_id, host_incarnation, host_revision, host_inbox_frontier,
        host_inbox_ordinal, host_inbox_coverage,
        old_parent_grant_id, old_parent_grant_version, new_parent_grant_id, new_parent_grant_version,
        challenge_ref, confirmed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      cascadeID,
      validation.parent.task_id,
      validation.caller,
      validation.parent.owner_activation,
      validation.parent.generation,
      input.newOwnerActivation,
      newParentGeneration,
      validation.parent.version,
      newParentVersion,
      validation.parent.target_session_id,
      input.directory,
      input.peerScope,
      mode,
      intent,
      input.deployment ?? null,
      currentTerms,
      validation.stop.closed_at,
      fence?.contractVersion ?? null,
      fence?.bootID ?? null,
      fence?.incarnation ?? null,
      fence?.revision ?? null,
      fence?.inboxFrontier ?? null,
      fence?.inboxOrdinal ?? null,
      fence?.inboxCoverage ?? null,
      oldParentGrant?.grant_id ?? null,
      oldParentGrant?.version ?? null,
      newParentGrant?.grantID ?? null,
      newParentGrant?.version ?? null,
      challengeRef(challengeID),
      input.at,
    )
  for (const child of childAudits) {
    host.db
      .query(
        `INSERT INTO watch_parent_cascade_audit_children (
          cascade_id, task_id, old_owner_activation, old_generation, new_generation,
          old_version, new_version, source_grant_id, source_grant_version,
          derived_grant_id, derived_grant_version, task_state_before, stop_closed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        cascadeID,
        child.taskID,
        child.oldOwnerActivation,
        child.oldGeneration,
        child.newGeneration,
        child.oldVersion,
        child.newVersion,
        child.sourceGrantID,
        child.sourceGrantVersion,
        child.derivedGrantID,
        child.derivedGrantVersion,
        child.taskStateBefore,
        child.stopClosedAt,
      )
  }
  return {
    parent: host.task(validation.parent.task_id),
    audit: cascadeAuditRow(host, cascadeID),
    children: children.map((child) => host.task(child.task.task_id)),
    changed: true,
  }
}

interface DelegatedValidation {
  readonly child: RecoveryTaskRow
  readonly parent: RecoveryTaskRow
  readonly link: DelegatedLinkRow
  readonly source: DelegationGrantRow
  readonly caller: string
  readonly mode: WatchMode
  readonly stop: StopRow
}

interface CascadeChildValidation {
  readonly task: RecoveryTaskRow
  readonly link: DelegatedLinkRow
  readonly stop: StopRow
  readonly derived: CorrectionGrantRow | null
  readonly sourceGrantState: "granted" | "revoked"
}

interface CascadeValidation {
  readonly parent: RecoveryTaskRow
  readonly caller: string
  readonly mode: WatchMode
  readonly stop: StopRow
  readonly children: readonly CascadeChildValidation[]
  readonly grants: readonly ParentCascadeGrantSnapshot[]
}

function readDelegatedPrepare(
  host: RecoveryLedgerHost,
  input: DelegatedRecoveryPrepareInput,
): DelegatedValidation {
  const childID = required(input.taskId, "taskId")
  const caller = required(input.callerSessionId, "callerSessionId")
  const oldOwner = required(input.oldOwnerActivation, "oldOwnerActivation")
  const newOwner = required(input.newOwnerActivation, "newOwnerActivation")
  const target = required(input.targetSessionId, "targetSessionId")
  const directory = requiredScope(input.directory, "directory")
  const peerScope = requiredScope(input.peerScope, "peerScope")
  const mode = readRecoveryMode(input.mode)
  if (!mode.ok) throw new LedgerRecoveryFailure("invalid_input", mode.reason)
  const intent = readRecoveryIntent(input.intent)
  if (!intent.ok) throw new LedgerRecoveryFailure("invalid_input", intent.reason)
  requirePositive(input.oldGeneration, "oldGeneration")
  requirePositive(input.expectedVersion, "expectedVersion")
  requirePositive(input.expectedParentVersion, "expectedParentVersion")
  requireTimestamp(input.at, "at")
  requireDeployment(input.mode, input.deployment)

  const child = host.taskRow(childID)
  if (child === null) throw new LedgerRecoveryFailure("unknown_task", childID)
  checkLedger(host, child)
  if (child.initiator_session_id !== caller) {
    throw new LedgerRecoveryFailure("caller_mismatch", "only the child task's initiator may recover it")
  }
  if (child.owner_activation !== oldOwner) {
    throw new LedgerRecoveryFailure("stale_owner", "the child task does not have the expected old owner")
  }
  if (child.generation !== input.oldGeneration) {
    throw new LedgerRecoveryFailure("stale_generation", "the child task generation changed")
  }
  if (child.version !== input.expectedVersion) {
    throw new LedgerRecoveryFailure("stale_version", "the child task version changed")
  }
  if (child.target_session_id !== target) {
    throw new LedgerRecoveryFailure("invalid_input", "the child target session must not change")
  }
  if (child.watch_state === "ended" || child.task_state === "completed") {
    throw new LedgerRecoveryFailure("invalid_transition", "an ended or completed child cannot be transferred")
  }
  if (child.watch_state !== "active" && child.watch_state !== "paused") {
    throw new LedgerRecoveryFailure("invalid_transition", "only an active or paused child can be transferred")
  }
  if (newOwner === child.owner_activation) {
    // Same-activation child resume is the only same-owner path and needs a real
    // pause. Same-owner transfer and active same-owner resume are refused.
    if (intent.value !== "resume-monitoring" || child.watch_state !== "paused") {
      throw new LedgerRecoveryFailure("invalid_input", "the child's new owner must differ from its old owner")
    }
  }
  if (intent.value === "resume-monitoring") requireNoOpenReportedWait(host, childID)
  const link = linkRow(host.db, childID)
  if (link === null) {
    throw new LedgerRecoveryFailure("invalid_transition", "this task is not a delegated child")
  }
  if (
    link.task_id !== child.task_id ||
    link.target_session_id !== child.target_session_id ||
    link.parent_task_id.length === 0 ||
    link.parent_session_id.length === 0
  ) {
    throw new LedgerRecoveryFailure("corrupt", "the delegated child link contradicts the child task")
  }
  const parent = host.taskRow(link.parent_task_id)
  if (parent === null) throw new LedgerRecoveryFailure("corrupt", "the delegated parent task is missing")
  checkLedger(host, parent)
  if (parent.initiator_session_id !== caller) {
    throw new LedgerRecoveryFailure("caller_mismatch", "only the parent task's initiator may recover its child")
  }
  if (parent.initiator_session_id !== parent.target_session_id) {
    throw new LedgerRecoveryFailure("invalid_transition", "a delegated child cannot be a parent; no recursion")
  }
  if (parent.target_session_id !== link.parent_session_id) {
    throw new LedgerRecoveryFailure("corrupt", "the delegated parent session contradicts the link")
  }
  if (parent.version !== input.expectedParentVersion) {
    throw new LedgerRecoveryFailure("stale_version", "the parent task version changed")
  }
  if (parent.watch_state !== "active" || parent.task_state === "completed") {
    throw new LedgerRecoveryFailure("not_active", "the parent task is not active and unfinished")
  }
  if (parent.owner_activation !== newOwner) {
    throw new LedgerRecoveryFailure("stale_owner", "the child's new owner must be the current parent owner")
  }
  if (link.verified_directory !== directory || link.verified_scope !== peerScope) {
    throw new LedgerRecoveryFailure("invalid_input", "the current location or plugin scope differs from the child link")
  }
  const source = activeGrantFor(host.db, parent.task_id, child.target_session_id)
  if (source === null) {
    throw new LedgerRecoveryFailure("not_granted", "no active source delegation grant covers this child")
  }
  if (
    source.parent_task_id !== parent.task_id ||
    source.parent_session_id !== parent.target_session_id ||
    source.scope_target_session_id !== child.target_session_id ||
    source.owner_activation !== parent.owner_activation ||
    source.generation !== parent.generation ||
    source.parent_task_version > parent.version
  ) {
    throw new LedgerRecoveryFailure("not_granted", "the source grant does not cover the current parent and child")
  }
  if (rank(mode.value) > rank(parseGrantMode(source.mode))) {
    throw new LedgerRecoveryFailure("not_granted", "the requested mode is wider than the source grant")
  }
  if (mode.value === "limited-correction" && source.deployment_statement !== "single-host-same-location") {
    throw new LedgerRecoveryFailure("not_granted", "limited child recovery needs the source deployment declaration")
  }
  const sourceDigest = delegationTermsDigest({
    parentTaskID: source.parent_task_id,
    parentSessionID: source.parent_session_id,
    targetSessionID: source.scope_target_session_id,
    mode: parseGrantMode(source.mode),
    directory: source.scope_directory,
    peerScope: source.scope_peer_scope,
    ownerActivation: source.owner_activation,
    generation: source.generation,
    version: source.parent_task_version,
  })
  if (
    source.scope_directory !== directory ||
    source.scope_peer_scope !== peerScope ||
    source.terms_digest !== sourceDigest ||
    source.review_summary !== WATCH_DELEGATION_TERMS
  ) {
    throw new LedgerRecoveryFailure("not_granted", "the source grant's terms, location or scope changed")
  }
  const stop = stopRow(host.db, childID, child.generation, child.owner_activation)
  if (stop === null || stop.state !== "quiesced" || stop.closed_at === null) {
    throw new LedgerRecoveryFailure("not_claimable", "the child executor has no closed quiescence record")
  }
  if (openAttempt(host.db, childID)) {
    throw new LedgerRecoveryFailure("pending_attempt", "the child task still has an unresolved attempt or receipt")
  }
  if (sessionUnresolved(host.db, child.target_session_id, childID)) {
    throw new LedgerRecoveryFailure("session_unresolved", "another task for the child session is unresolved")
  }
  return { child, parent, link, source, caller, mode: mode.value, stop }
}

function readCascadePrepare(
  host: RecoveryLedgerHost,
  input: ParentCascadePrepareInput,
): CascadeValidation {
  const parentID = required(input.parentTaskId, "parentTaskId")
  const caller = required(input.callerSessionId, "callerSessionId")
  const oldOwner = required(input.oldOwnerActivation, "oldOwnerActivation")
  const newOwner = required(input.newOwnerActivation, "newOwnerActivation")
  const target = required(input.targetSessionId, "targetSessionId")
  const directory = requiredScope(input.directory, "directory")
  const peerScope = requiredScope(input.peerScope, "peerScope")
  const mode = readRecoveryMode(input.mode)
  if (!mode.ok) throw new LedgerRecoveryFailure("invalid_input", mode.reason)
  const intent = readRecoveryIntent(input.intent)
  if (!intent.ok) throw new LedgerRecoveryFailure("invalid_input", intent.reason)
  requirePositive(input.oldGeneration, "oldGeneration")
  requirePositive(input.expectedVersion, "expectedVersion")
  requireTimestamp(input.at, "at")
  requireDeployment(input.mode, input.deployment)

  const parent = host.taskRow(parentID)
  if (parent === null) throw new LedgerRecoveryFailure("unknown_task", parentID)
  checkLedger(host, parent)
  if (parent.initiator_session_id !== caller) {
    throw new LedgerRecoveryFailure("caller_mismatch", "only the parent task's initiator may cascade it")
  }
  if (parent.initiator_session_id !== parent.target_session_id) {
    throw new LedgerRecoveryFailure("invalid_transition", "a delegated child cannot be a parent; no recursion")
  }
  if (parent.target_session_id !== target) {
    throw new LedgerRecoveryFailure("invalid_input", "the parent target session must not change")
  }
  if (parent.owner_activation !== oldOwner) {
    throw new LedgerRecoveryFailure("stale_owner", "the parent task does not have the expected old owner")
  }
  if (parent.generation !== input.oldGeneration) {
    throw new LedgerRecoveryFailure("stale_generation", "the parent task generation changed")
  }
  if (parent.version !== input.expectedVersion) {
    throw new LedgerRecoveryFailure("stale_version", "the parent task version changed")
  }
  if (parent.watch_state === "ended" || parent.task_state === "completed") {
    throw new LedgerRecoveryFailure("invalid_transition", "an ended or completed parent cannot be transferred")
  }
  if (parent.watch_state !== "active" && parent.watch_state !== "paused") {
    throw new LedgerRecoveryFailure("invalid_transition", "only an active or paused parent can be transferred")
  }
  if (newOwner === parent.owner_activation) {
    // Same-activation parent resume is the only same-owner path and needs a
    // real pause. Same-owner active resume/transfer are refused.
    if (intent.value !== "resume-monitoring" || parent.watch_state !== "paused") {
      throw new LedgerRecoveryFailure("invalid_input", "the parent's new owner must differ from its old owner")
    }
  }
  if (intent.value === "resume-monitoring") requireNoOpenReportedWait(host, parentID)
  const stop = stopRow(host.db, parentID, parent.generation, parent.owner_activation)
  if (stop === null || stop.state !== "quiesced" || stop.closed_at === null) {
    throw new LedgerRecoveryFailure("not_claimable", "the parent executor has no closed quiescence record")
  }
  if (openAttempt(host.db, parentID)) {
    throw new LedgerRecoveryFailure("pending_attempt", "the parent task still has an unresolved attempt or receipt")
  }
  if (sessionUnresolved(host.db, parent.target_session_id, parentID)) {
    throw new LedgerRecoveryFailure("session_unresolved", "another task for the parent session is unresolved")
  }

  const links = host.db
    .query("SELECT * FROM watch_delegated_tasks WHERE parent_task_id = ? ORDER BY task_id")
    .all(parent.task_id) as DelegatedLinkRow[]
  const grantRows = host.db
    .query("SELECT * FROM watch_delegation_grants WHERE parent_task_id = ? AND state = 'granted' ORDER BY grant_id")
    .all(parent.task_id) as DelegationGrantRow[]
  if (links.length === 0 && grantRows.length === 0) {
    throw new LedgerRecoveryFailure(
      "invalid_transition",
      "the parent has no delegated children or active source grants; use ordinary recovery",
    )
  }
  const children: CascadeChildValidation[] = []
  for (const link of links) {
    const child = host.taskRow(link.task_id)
    if (child === null) throw new LedgerRecoveryFailure("corrupt", `the child task ${link.task_id} is missing`)
    checkLedger(host, child)
    if (
      child.target_session_id !== link.target_session_id ||
      link.parent_task_id !== parent.task_id ||
      link.parent_session_id !== parent.target_session_id
    ) {
      throw new LedgerRecoveryFailure("corrupt", "a delegated child link contradicts its tasks")
    }
    if (
      child.watch_state !== "active" &&
      child.watch_state !== "paused" &&
      child.watch_state !== "ended"
    ) {
      throw new LedgerRecoveryFailure("invalid_transition", `the child ${child.task_id} has an unknown watch state`)
    }
    if (
      child.task_state !== "not-started" &&
      child.task_state !== "in-progress" &&
      child.task_state !== "waiting" &&
      child.task_state !== "blocked" &&
      child.task_state !== "completed"
    ) {
      throw new LedgerRecoveryFailure("invalid_transition", `the child ${child.task_id} has an unknown task state`)
    }
    if (link.verified_directory !== directory || link.verified_scope !== peerScope) {
      throw new LedgerRecoveryFailure("not_granted", `the child ${child.task_id} is at another location or scope`)
    }
    const childStop = stopRow(host.db, child.task_id, child.generation, child.owner_activation)
    if (childStop === null || childStop.state !== "quiesced" || childStop.closed_at === null) {
      throw new LedgerRecoveryFailure("not_claimable", `the child ${child.task_id} has no closed quiescence record`)
    }
    if (openAttempt(host.db, child.task_id)) {
      throw new LedgerRecoveryFailure("pending_attempt", `the child ${child.task_id} has an unresolved attempt or receipt`)
    }
    if (sessionUnresolved(host.db, child.target_session_id, child.task_id)) {
      throw new LedgerRecoveryFailure("session_unresolved", `another task for child ${child.task_id} is unresolved`)
    }
    const linkGrant = grantRowByID(host.db, link.grant_id)
    if (linkGrant === null) throw new LedgerRecoveryFailure("corrupt", "a child link names a missing source grant")
    const derived = correctionGrantRow(host.db, child.task_id)
    children.push({
      task: child,
      link,
      stop: childStop,
      derived,
      sourceGrantState: parseGrantState(linkGrant.state),
    })
  }
  const grants = grantRows.map((row) => ({
    grantID: row.grant_id,
    version: row.version,
    targetSessionID: row.scope_target_session_id,
    mode: parseGrantMode(row.mode),
  }))
  for (const grant of grants) {
    const row = grantRows.find((candidate) => candidate.grant_id === grant.grantID)!
    if (row.owner_activation !== parent.owner_activation || row.generation !== parent.generation) {
      throw new LedgerRecoveryFailure("not_granted", "an active source grant belongs to another parent owner or generation")
    }
  }
  return { parent, caller, mode: mode.value, stop, children, grants }
}

function readFence(
  input: {
    readonly mode: WatchMode
    readonly hostContractVersion?: number
    readonly hostBootID?: string
    readonly hostIncarnation?: string
    readonly hostRevision?: number
    readonly hostInboxFrontier?: number
    readonly hostInboxOrdinal?: number
    readonly hostInboxCoverage?: "exact" | "live"
  },
  mode: WatchMode,
  intent: RecoveryIntent,
): RecoveryHostFence | null {
  if (mode === "alert" && intent === "transfer-only") {
    if (
      input.hostContractVersion !== undefined ||
      input.hostBootID !== undefined ||
      input.hostIncarnation !== undefined ||
      input.hostRevision !== undefined ||
      input.hostInboxFrontier !== undefined ||
      input.hostInboxOrdinal !== undefined ||
      input.hostInboxCoverage !== undefined
    ) {
      throw new LedgerRecoveryFailure("invalid_input", "alert transfer-only recovery has no host fence")
    }
    return null
  }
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
  return fence.value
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
    // A schema-12 limited fence has no ordinal; it is not authorization.
    return null
  }
  const fence = readRecoveryHostFence({
    contractVersion: row.host_contract_version,
    bootID: row.host_boot_id,
    incarnation: row.host_incarnation,
    revision: row.host_revision,
    inboxFrontier: row.host_inbox_frontier,
    inboxOrdinal: row.host_inbox_ordinal,
    inboxCoverage: row.host_inbox_coverage,
  })
  if (!fence.ok) throw new LedgerRecoveryFailure("corrupt", `the stored host fence is invalid: ${fence.reason}`)
  return fence.value
}

function auditHostFenceFromRow(row: Record<string, unknown>): RecoveryAuditHostFence | null {
  const value = (key: string): unknown => row[key] ?? null
  if (
    value("host_contract_version") === null &&
    value("host_boot_id") === null &&
    value("host_incarnation") === null &&
    value("host_revision") === null &&
    value("host_inbox_frontier") === null &&
    value("host_inbox_ordinal") === null &&
    value("host_inbox_coverage") === null
  ) {
    return null
  }
  const fence = readRecoveryAuditHostFence({
    contractVersion: value("host_contract_version"),
    bootID: value("host_boot_id"),
    incarnation: value("host_incarnation"),
    revision: value("host_revision"),
    inboxFrontier: value("host_inbox_frontier"),
    inboxOrdinal: value("host_inbox_ordinal"),
    inboxCoverage: value("host_inbox_coverage"),
  })
  if (!fence.ok) throw new LedgerRecoveryFailure("corrupt", `the stored audit host fence is invalid: ${fence.reason}`)
  return fence.value
}

function sameFence(left: RecoveryHostFence | null, right: RecoveryHostFence | null): boolean {
  if (left === null || right === null) return left === right
  return (
    left.contractVersion === right.contractVersion &&
    left.bootID === right.bootID &&
    left.incarnation === right.incarnation &&
    left.revision === right.revision &&
    left.inboxFrontier === right.inboxFrontier &&
    left.inboxOrdinal === right.inboxOrdinal &&
    left.inboxCoverage === right.inboxCoverage
  )
}

function childSnapshot(child: CascadeChildValidation): DelegatedRecoveryChildSnapshot {
  return {
    taskID: child.task.task_id,
    targetSessionID: child.task.target_session_id,
    ownerActivation: child.task.owner_activation,
    generation: child.task.generation,
    version: child.task.version,
    watchState: child.task.watch_state as "active" | "paused" | "ended",
    taskState: child.task.task_state as
      | "not-started"
      | "in-progress"
      | "waiting"
      | "blocked"
      | "completed",
    stopClosedAt: child.stop.closed_at!,
    sourceGrantID: child.link.grant_id,
    sourceGrantVersion: child.link.grant_version,
    sourceGrantState: child.sourceGrantState,
    derivedGrantID: child.derived?.grant_id ?? null,
    derivedGrantVersion: child.derived?.version ?? null,
    derivedGrantState:
      child.derived === null ? null : (child.derived.state as "granted" | "revoked"),
  }
}

function cascadeChildRows(db: Database, challenge: string): readonly CascadeChildRow[] {
  return db
    .query("SELECT * FROM watch_parent_cascade_children WHERE challenge = ? ORDER BY task_id")
    .all(challenge) as CascadeChildRow[]
}

function cascadeGrantRows(db: Database, challenge: string): readonly CascadeGrantRow[] {
  return db
    .query("SELECT * FROM watch_parent_cascade_grants WHERE challenge = ? ORDER BY grant_id")
    .all(challenge) as CascadeGrantRow[]
}

function sameChildSet(
  stored: readonly CascadeChildRow[],
  current: readonly CascadeChildValidation[],
): boolean {
  if (stored.length !== current.length) return false
  return stored.every((row, index) => {
    const child = current[index]
    if (child === undefined) return false
    return (
      row.task_id === child.task.task_id &&
      row.target_session_id === child.task.target_session_id &&
      row.owner_activation === child.task.owner_activation &&
      row.generation === child.task.generation &&
      row.task_version === child.task.version &&
      row.watch_state === child.task.watch_state &&
      row.task_state === child.task.task_state &&
      row.stop_closed_at === child.stop.closed_at &&
      row.source_grant_id === child.link.grant_id &&
      row.source_grant_version === child.link.grant_version &&
      row.source_grant_state === child.sourceGrantState &&
      row.derived_grant_id === (child.derived?.grant_id ?? null) &&
      row.derived_grant_version === (child.derived?.version ?? null) &&
      row.derived_grant_state === (child.derived?.state ?? null)
    )
  })
}

function sameGrantSet(
  stored: readonly CascadeGrantRow[],
  current: readonly ParentCascadeGrantSnapshot[],
): boolean {
  if (stored.length !== current.length) return false
  return stored.every((row, index) => {
    const grant = current[index]
    return (
      grant !== undefined &&
      row.grant_id === grant.grantID &&
      row.version === grant.version &&
      row.target_session_id === grant.targetSessionID &&
      row.mode === grant.mode
    )
  })
}

function replaceParentCorrectionGrant(
  host: RecoveryLedgerHost,
  parent: RecoveryTaskRow,
  old: CorrectionGrantRow | null,
  generation: number,
  deployment: "single-host-same-location",
  confirmationID: string,
  at: number,
): { readonly grantID: string; readonly version: number } {
  const grantID = randomUUID()
  const version = (old?.version ?? 0) + 1
  const digest = correctionTermsDigestFor({
    initiatorSessionID: parent.initiator_session_id,
    targetSessionID: parent.target_session_id,
    goal: parent.goal,
    generation,
    deployment,
  })
  if (old === null) {
    host.db
      .query(
        `INSERT INTO watch_correction_grants (
          task_id, grant_id, mode, state, version, generation, scope_target_session_id,
          review_summary, deployment_statement, terms_digest, confirmation_id,
          source_delegation_grant_id, source_delegation_grant_version, granted_at
        ) VALUES (?, ?, 'limited-correction', 'granted', ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?)`,
      )
      .run(
        parent.task_id,
        grantID,
        version,
        generation,
        parent.target_session_id,
        WATCH_CORRECTION_TERMS,
        deployment,
        digest,
        confirmationID,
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
        grantID,
        version,
        generation,
        parent.target_session_id,
        WATCH_CORRECTION_TERMS,
        deployment,
        digest,
        confirmationID,
        at,
        parent.task_id,
      )
  }
  return { grantID, version }
}



function delegatedAuditRow(host: RecoveryLedgerHost, recoveryID: string): DelegatedRecoveryAuditRecord {
  const row = host.db
    .query("SELECT * FROM watch_delegated_recovery_audit WHERE recovery_id = ?")
    .get(recoveryID) as Record<string, unknown> | null
  if (row === null) throw new LedgerRecoveryFailure("corrupt", "the delegated recovery audit disappeared")
  return {
    recoveryID: String(row["recovery_id"]),
    taskID: String(row["task_id"]),
    parentTaskID: String(row["parent_task_id"]),
    parentSessionID: String(row["parent_session_id"]),
    oldOwnerActivation: String(row["old_owner_activation"]),
    oldGeneration: Number(row["old_generation"]),
    newOwnerActivation: String(row["new_owner_activation"]),
    newGeneration: Number(row["new_generation"]),
    oldTaskVersion: Number(row["old_task_version"]),
    newTaskVersion: Number(row["new_task_version"]),
    oldSourceGrantID: row["old_source_grant_id"] as string | null,
    oldSourceGrantVersion: row["old_source_grant_version"] as number | null,
    newSourceGrantID: String(row["new_source_grant_id"]),
    newSourceGrantVersion: Number(row["new_source_grant_version"]),
    oldDerivedGrantID: row["old_derived_grant_id"] as string | null,
    oldDerivedGrantVersion: row["old_derived_grant_version"] as number | null,
    newDerivedGrantID: row["new_derived_grant_id"] as string | null,
    newDerivedGrantVersion: row["new_derived_grant_version"] as number | null,
    targetSessionID: String(row["target_session_id"]),
    directory: String(row["scope_directory"]),
    peerScope: String(row["scope_peer_scope"]),
    mode: parseGrantMode(String(row["mode"])),
    intent: readIntent(String(row["intent"])),
    deployment: (row["deployment_statement"] as "single-host-same-location" | null) ?? null,
    termsDigest: String(row["terms_digest"]),
    oldStopClosedAt: Number(row["old_stop_closed_at"]),
    hostFence: auditHostFenceFromRow(row),
    challengeRef: String(row["challenge_ref"]),
    confirmedAt: Number(row["confirmed_at"]),
  }
}

function cascadeAuditRow(host: RecoveryLedgerHost, cascadeID: string): ParentCascadeAuditRecord {
  const row = host.db
    .query("SELECT * FROM watch_parent_cascade_audit WHERE cascade_id = ?")
    .get(cascadeID) as Record<string, unknown> | null
  if (row === null) throw new LedgerRecoveryFailure("corrupt", "the parent cascade audit disappeared")
  const childRows = host.db
    .query("SELECT * FROM watch_parent_cascade_audit_children WHERE cascade_id = ? ORDER BY task_id")
    .all(cascadeID) as Array<Record<string, unknown>>
  return {
    cascadeID,
    parentTaskID: String(row["parent_task_id"]),
    callerSessionID: String(row["caller_session_id"]),
    oldOwnerActivation: String(row["old_owner_activation"]),
    oldGeneration: Number(row["old_generation"]),
    newOwnerActivation: String(row["new_owner_activation"]),
    newGeneration: Number(row["new_generation"]),
    oldParentVersion: Number(row["old_parent_version"]),
    newParentVersion: Number(row["new_parent_version"]),
    targetSessionID: String(row["target_session_id"]),
    directory: String(row["scope_directory"]),
    peerScope: String(row["scope_peer_scope"]),
    mode: parseGrantMode(String(row["mode"])),
    intent: readIntent(String(row["intent"])),
    deployment: (row["deployment_statement"] as "single-host-same-location" | null) ?? null,
    termsDigest: String(row["terms_digest"]),
    oldStopClosedAt: Number(row["old_stop_closed_at"]),
    oldParentGrantID: row["old_parent_grant_id"] as string | null,
    oldParentGrantVersion: row["old_parent_grant_version"] as number | null,
    newParentGrantID: row["new_parent_grant_id"] as string | null,
    newParentGrantVersion: row["new_parent_grant_version"] as number | null,
    hostFence: auditHostFenceFromRow(row),
    challengeRef: String(row["challenge_ref"]),
    confirmedAt: Number(row["confirmed_at"]),
    children: childRows.map((child) => ({
      taskID: String(child["task_id"]),
      oldOwnerActivation: String(child["old_owner_activation"]),
      oldGeneration: Number(child["old_generation"]),
      newGeneration: Number(child["new_generation"]),
      oldVersion: Number(child["old_version"]),
      newVersion: Number(child["new_version"]),
      sourceGrantID: child["source_grant_id"] as string | null,
      sourceGrantVersion: child["source_grant_version"] as number | null,
      derivedGrantID: child["derived_grant_id"] as string | null,
      derivedGrantVersion: child["derived_grant_version"] as number | null,
      taskStateBefore: String(child["task_state_before"]),
      stopClosedAt: Number(child["stop_closed_at"]),
    })),
  }
}

function required(value: string, field: string): string {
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

function requirePositive(value: number, field: string): void {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new LedgerRecoveryFailure("invalid_input", `${field} must be a positive integer`)
  }
}

function requireTimestamp(value: number, field: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new LedgerRecoveryFailure("invalid_input", `${field} must be a non-negative integer`)
  }
}

function requireDeployment(
  mode: WatchMode,
  deployment: "single-host-same-location" | undefined,
): void {
  if (deployment !== undefined && deployment !== "single-host-same-location") {
    throw new LedgerRecoveryFailure("invalid_input", "deployment must be single-host-same-location")
  }
  if (mode === "limited-correction" && deployment !== "single-host-same-location") {
    throw new LedgerRecoveryFailure("invalid_input", "limited recovery needs the deployment declaration")
  }
  if (mode === "alert" && deployment !== undefined) {
    throw new LedgerRecoveryFailure("invalid_input", "alert recovery has no deployment declaration")
  }
}

function ttlOf(value: number | undefined): number {
  return Math.min(Math.max(Math.trunc(value ?? 120_000), 30_000), 300_000)
}

function readMode(value: string): WatchMode {
  const mode = readRecoveryMode(value)
  if (!mode.ok) throw new LedgerRecoveryFailure("corrupt", `unknown stored recovery mode ${value}`)
  return mode.value
}

function readIntent(value: string): RecoveryIntent {
  const intent = readRecoveryIntent(value)
  if (!intent.ok) throw new LedgerRecoveryFailure("corrupt", `unknown stored recovery intent ${value}`)
  return intent.value
}

function parseGrantMode(value: string): WatchMode {
  if (value === "alert" || value === "limited-correction") return value
  throw new LedgerRecoveryFailure("corrupt", `unknown delegation mode ${value}`)
}

function parseGrantState(value: string): "granted" | "revoked" {
  if (value === "granted" || value === "revoked") return value
  throw new LedgerRecoveryFailure("corrupt", `unknown delegation state ${value}`)
}

function rank(mode: WatchMode): number {
  return mode === "alert" ? 0 : 1
}

function checkLedger(host: RecoveryLedgerHost, row: RecoveryTaskRow): void {
  if (row.ledger_id !== host.ledgerId) {
    throw new LedgerRecoveryFailure("ledger_mismatch", "the task belongs to a different ledger")
  }
}

function linkRow(db: Database, taskID: string): DelegatedLinkRow | null {
  return db.query("SELECT * FROM watch_delegated_tasks WHERE task_id = ?").get(taskID) as
    | DelegatedLinkRow
    | null
}

function activeGrantFor(
  db: Database,
  parentTaskID: string,
  target: string,
): DelegationGrantRow | null {
  return db
    .query(
      "SELECT * FROM watch_delegation_grants WHERE parent_task_id = ? AND scope_target_session_id = ? AND state = 'granted' ORDER BY granted_at DESC, grant_id LIMIT 1",
    )
    .get(parentTaskID, target) as DelegationGrantRow | null
}

function grantRowByID(db: Database, grantID: string): DelegationGrantRow | null {
  return db.query("SELECT * FROM watch_delegation_grants WHERE grant_id = ?").get(grantID) as
    | DelegationGrantRow
    | null
}

function correctionGrantRow(db: Database, taskID: string): CorrectionGrantRow | null {
  return db.query("SELECT * FROM watch_correction_grants WHERE task_id = ?").get(taskID) as
    | CorrectionGrantRow
    | null
}

function stopRow(
  db: Database,
  taskID: string,
  generation: number,
  owner: string,
): StopRow | null {
  return db
    .query("SELECT * FROM watch_executor_stops WHERE task_id = ? AND generation = ? AND owner_activation = ?")
    .get(taskID, generation, owner) as StopRow | null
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

function challengeRef(challenge: string): string {
  return createHash("sha256").update(challenge).digest("hex")
}
