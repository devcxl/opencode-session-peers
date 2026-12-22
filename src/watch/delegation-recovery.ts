/**
 * Pure terms/digests for delegated responsibility recovery.
 *
 * These are not new authority surfaces: the ledger still owns every durable
 * check. The digest only binds the exact reviewed child set, source grants and
 * old quiescence facts so a later confirmation cannot silently widen them.
 */

import { createHash } from "node:crypto"

import { canonicalJson, type WatchMode } from "../domain/watch.ts"
import type { RecoveryHostFence, RecoveryIntent } from "./recovery.ts"

export const WATCH_DELEGATED_RECOVERY_TERMS =
  "Delegated child recovery keeps the original child task, goal, target session and cumulative attempt budget. The new owner must be the current valid parent owner. A fresh one-hop parent identity, same location, known plugin scope and active source delegation grant must cover this exact child and mode. The old child executor must have a persisted quiescence proof for its owner and generation with no unresolved attempt; a pending, missing or timeout proof is safe pause only. The old source and derived grants are revoked, and a new derived grant is signed only from this review. No new child task, budget reset, model consent or force path exists."

export const WATCH_PARENT_CASCADE_TERMS =
  "Parent cascade transfer keeps the parent and every affected child task, goal, target session, attempt budget and episode window. It requires a persisted quiescence proof for the parent and every child, with no unresolved attempt, and binds the complete child/source-grant set and versions. Confirmation atomically revokes the old source and derived grants, pauses the unchanged children, and gives the parent one explicit new owner. It does not grant the new parent any delegation source; that needs a separate controlled delegation grant. No force, new child task, budget reset or silent inheritance exists."

export interface DelegatedRecoveryChildSnapshot {
  readonly taskID: string
  readonly targetSessionID: string
  readonly ownerActivation: string
  readonly generation: number
  readonly version: number
  readonly watchState: "active" | "paused" | "ended"
  readonly taskState: "not-started" | "in-progress" | "waiting" | "blocked" | "completed"
  readonly stopClosedAt: number
  readonly sourceGrantID: string
  readonly sourceGrantVersion: number
  readonly sourceGrantState: "granted" | "revoked"
  readonly derivedGrantID: string | null
  readonly derivedGrantVersion: number | null
  readonly derivedGrantState: "granted" | "revoked" | null
}

export interface ParentCascadeGrantSnapshot {
  readonly grantID: string
  readonly version: number
  readonly targetSessionID: string
  readonly mode: WatchMode
}

export function delegatedRecoveryTermsDigest(input: {
  readonly childTaskID: string
  readonly oldOwnerActivation: string
  readonly oldGeneration: number
  readonly expectedChildVersion: number
  readonly parentTaskID: string
  readonly parentOwnerActivation: string
  readonly parentGeneration: number
  readonly expectedParentVersion: number
  readonly newOwnerActivation: string
  readonly sourceGrantID: string
  readonly sourceGrantVersion: number
  readonly targetSessionID: string
  readonly directory: string
  readonly peerScope: string
  readonly mode: WatchMode
  readonly intent: RecoveryIntent
  readonly deployment: "single-host-same-location" | null
  readonly stopClosedAt: number
  readonly hostFence: RecoveryHostFence | null
}): string {
  return digest([
    WATCH_DELEGATED_RECOVERY_TERMS,
    input.childTaskID,
    input.oldOwnerActivation,
    input.oldGeneration,
    input.expectedChildVersion,
    input.parentTaskID,
    input.parentOwnerActivation,
    input.parentGeneration,
    input.expectedParentVersion,
    input.newOwnerActivation,
    input.sourceGrantID,
    input.sourceGrantVersion,
    input.targetSessionID,
    input.directory,
    input.peerScope,
    input.mode,
    input.intent,
    input.deployment,
    input.stopClosedAt,
    input.hostFence,
  ])
}

export function parentCascadeTermsDigest(input: {
  readonly parentTaskID: string
  readonly oldOwnerActivation: string
  readonly oldGeneration: number
  readonly expectedParentVersion: number
  readonly newOwnerActivation: string
  readonly targetSessionID: string
  readonly directory: string
  readonly peerScope: string
  readonly mode: WatchMode
  readonly intent: RecoveryIntent
  readonly deployment: "single-host-same-location" | null
  readonly parentStopClosedAt: number
  readonly children: readonly DelegatedRecoveryChildSnapshot[]
  readonly sourceGrants: readonly ParentCascadeGrantSnapshot[]
  readonly hostFence: RecoveryHostFence | null
}): string {
  return digest([
    WATCH_PARENT_CASCADE_TERMS,
    input.parentTaskID,
    input.oldOwnerActivation,
    input.oldGeneration,
    input.expectedParentVersion,
    input.newOwnerActivation,
    input.targetSessionID,
    input.directory,
    input.peerScope,
    input.mode,
    input.intent,
    input.deployment,
    input.parentStopClosedAt,
    [...input.children].sort((a, b) => a.taskID.localeCompare(b.taskID)),
    [...input.sourceGrants].sort((a, b) => a.grantID.localeCompare(b.grantID)),
    input.hostFence,
  ])
}

function digest(parts: readonly unknown[]): string {
  return createHash("sha256").update(canonicalJson(parts)).digest("hex")
}
