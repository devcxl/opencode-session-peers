/**
 * Pure responsibility-recovery policy.
 *
 * Recovery is not a correction retry and not a force takeover. It is a
 * controlled transfer of the same task from an old, really quiesced executor
 * to one explicitly named new owner. A missing/stopping/timeout proof, an
 * unresolved attempt or receipt, a changed task version, a wrong parent/scope
 * or a host observation gap is a refusal, even when the panel is not open.
 */

import { createHash } from "node:crypto"

import {
  canonicalJson,
  readIdentifier,
  WATCH_CORRECTION_TERMS,
  type Checked,
  type WatchMode,
  type WatchTaskRecord,
} from "../domain/watch.ts"

export const WATCH_RECOVERY_TERMS =
  "Responsibility recovery keeps the same task, target, session and cumulative three-attempt budget; it does not resume business work or reset the episode. The new owner must be explicitly named and must be the current plugin activation. The old executor must have a real persisted quiescence proof for its owner and generation, with no unresolved attempt or receipt. A timeout, missing/unknown proof, unknown wait, pending message, changed scope/parent/location or stale task version is safe pause only; there is no force, clear-unknown or model consent path. Limited correction additionally requires the verified host observation contract and a new explicit correction review; it is never copied from the old grant."

export type RecoveryStopState = "missing" | "stopping" | "quiesced"

export interface RecoveryStopFacts {
  readonly state: RecoveryStopState
  readonly ownerActivation: string | null
  readonly generation: number | null
  readonly closedAt: number | null
}

/** The internal host observation source contract; not a public model DTO. */
export interface RecoveryHostFacts {
  readonly contractVersion: number | null
  readonly location: string | null
  readonly peerScope: string | null
  readonly bootID: string | null
  readonly incarnation: string | null
  readonly revision: number | null
  readonly trusted: boolean
  readonly gap: boolean
  readonly reason: string | null
}

export interface RecoveryGateInput {
  readonly task: WatchTaskRecord
  readonly oldOwnerActivation: string
  readonly oldGeneration: number
  readonly expectedTaskVersion: number
  readonly newOwnerActivation: string
  readonly targetSessionID: string
  readonly mode: WatchMode
  readonly deployment?: "single-host-same-location"
  readonly stop: RecoveryStopFacts
  readonly taskAttemptOpen: boolean
  readonly sessionUnresolved: boolean
  readonly host: RecoveryHostFacts | null
  readonly directory: string | null
  readonly peerScope: string | null
  readonly closing: boolean
  readonly now: number
  /** Present on confirm: the challenge digest and the recomputed current digest. */
  readonly termsDigest?: string
  readonly expectedTermsDigest?: string
}

export type RecoveryGate =
  | "closing"
  | "task"
  | "old-owner"
  | "old-generation"
  | "task-version"
  | "stop-proof"
  | "pending-attempt"
  | "session"
  | "new-owner"
  | "target"
  | "location"
  | "scope"
  | "mode"
  | "deployment"
  | "host"
  | "terms"

export interface RecoveryGateView {
  readonly gate: RecoveryGate
  readonly ok: boolean
  readonly reason: string | null
  readonly observed: string | null
  readonly required: string | null
}

export type RecoveryStopReason =
  | "closing"
  | "task-ended"
  | "task-completed"
  | "old-owner-mismatch"
  | "old-generation-mismatch"
  | "task-version-stale"
  | "stop-proof-missing"
  | "stop-proof-pending"
  | "stop-proof-binding"
  | "stop-proof-unclosed"
  | "pending-attempt"
  | "session-unresolved"
  | "new-owner-invalid"
  | "new-owner-same"
  | "target-mismatch"
  | "location-unknown"
  | "location-mismatch"
  | "scope-unknown"
  | "scope-mismatch"
  | "mode-invalid"
  | "deployment-required"
  | "host-contract-missing"
  | "host-untrusted"
  | "host-gap"
  | "host-incarnation-mismatch"
  | "terms-mismatch"

export interface RecoveryGateResult {
  readonly allowed: boolean
  readonly stopReason: RecoveryStopReason | null
  readonly missingEvidence: string | null
  readonly gates: readonly RecoveryGateView[]
}

export function readRecoveryMode(value: unknown): Checked<WatchMode> {
  if (value === "alert" || value === "limited-correction") return { ok: true, value }
  return { ok: false, reason: "mode must be alert or limited-correction" }
}

export function recoveryTermsDigest(input: {
  readonly taskID: string
  readonly oldOwnerActivation: string
  readonly oldGeneration: number
  readonly expectedTaskVersion: number
  readonly newOwnerActivation: string
  readonly targetSessionID: string
  readonly directory: string
  readonly peerScope: string
  readonly mode: WatchMode
  readonly deployment: "single-host-same-location" | null
  readonly stopClosedAt: number
}): string {
  return createDigest([
    WATCH_RECOVERY_TERMS,
    WATCH_CORRECTION_TERMS,
    input.taskID,
    input.oldOwnerActivation,
    input.oldGeneration,
    input.expectedTaskVersion,
    input.newOwnerActivation,
    input.targetSessionID,
    input.directory,
    input.peerScope,
    input.mode,
    input.deployment,
    input.stopClosedAt,
  ])
}

function createDigest(parts: readonly unknown[]): string {
  // Kept in this pure module so the challenge can bind all reviewed facts.
  // The ledger stores the digest; this is not a secret or a user proof.
  return createHash("sha256").update(canonicalJson(parts)).digest("hex")
}

export function recoveryGate(input: RecoveryGateInput): RecoveryGateResult {
  const gates: RecoveryGateView[] = []
  const push = (gate: RecoveryGate, ok: boolean, observed: string, required: string) => {
    gates.push({ gate, ok, reason: ok ? null : `requires ${required}`, observed, required })
  }

  push("closing", !input.closing, input.closing ? "closing" : "open", "an open application")
  if (input.closing) return stop(gates, "closing")

  push(
    "task",
    input.task.watchState !== "ended" && input.task.taskState !== "completed",
    `${input.task.watchState}/${input.task.taskState}`,
    "an unfinished, non-ended task",
  )
  if (input.task.watchState === "ended") return stop(gates, "task-ended")
  if (input.task.taskState === "completed") return stop(gates, "task-completed")
  if (input.task.watchState !== "active" && input.task.watchState !== "paused") {
    return stop(gates, "task-ended")
  }

  const ownerOk = input.task.ownerActivation === input.oldOwnerActivation
  push("old-owner", ownerOk, input.task.ownerActivation, "the expected old owner")
  if (!ownerOk) return stop(gates, "old-owner-mismatch")

  const generationOk = input.task.generation === input.oldGeneration
  push("old-generation", generationOk, String(input.task.generation), "the expected old generation")
  if (!generationOk) return stop(gates, "old-generation-mismatch")

  const versionOk = input.task.version === input.expectedTaskVersion
  push("task-version", versionOk, String(input.task.version), "the expected task version")
  if (!versionOk) return stop(gates, "task-version-stale")

  const stopState = input.stop.state
  push(
    "stop-proof",
    stopState === "quiesced",
    stopState,
    "a persisted quiesced stop record",
  )
  if (stopState === "missing") return stop(gates, "stop-proof-missing")
  if (stopState === "stopping") return stop(gates, "stop-proof-pending")
  const stopBinding =
    input.stop.ownerActivation === input.oldOwnerActivation &&
    input.stop.generation === input.oldGeneration
  push(
    "stop-proof",
    stopBinding,
    `${input.stop.ownerActivation ?? "null"}/${input.stop.generation ?? "null"}`,
    "the old owner and generation on the stop record",
  )
  if (!stopBinding) return stop(gates, "stop-proof-binding")
  push(
    "stop-proof",
    input.stop.closedAt !== null,
    input.stop.closedAt === null ? "unclosed" : String(input.stop.closedAt),
    "a closed quiescence record",
  )
  if (input.stop.closedAt === null) return stop(gates, "stop-proof-unclosed")

  push("pending-attempt", !input.taskAttemptOpen, input.taskAttemptOpen ? "open" : "none", "no open attempt or receipt permit")
  if (input.taskAttemptOpen) return stop(gates, "pending-attempt")
  push("session", !input.sessionUnresolved, input.sessionUnresolved ? "unresolved" : "clear", "no unresolved older task for the target session")
  if (input.sessionUnresolved) return stop(gates, "session-unresolved")

  const newOwner = readIdentifier(input.newOwnerActivation, "newOwnerActivation")
  push(
    "new-owner",
    newOwner.ok && newOwner.value !== input.oldOwnerActivation,
    newOwner.ok ? newOwner.value : newOwner.reason,
    "a non-empty owner different from the old owner",
  )
  if (!newOwner.ok) return stop(gates, "new-owner-invalid")
  if (newOwner.value === input.oldOwnerActivation) return stop(gates, "new-owner-same")

  const targetOk = input.task.targetSessionID === input.targetSessionID
  push("target", targetOk, input.task.targetSessionID, "the same target session")
  if (!targetOk) return stop(gates, "target-mismatch")

  const locationOk = input.directory !== null && input.host?.location === input.directory
  push(
    "location",
    input.directory !== null && locationOk,
    `${input.directory ?? "unknown"}/${input.host?.location ?? "unknown"}`,
    "the current same host location",
  )
  if (input.directory === null || input.host?.location == null) return stop(gates, "location-unknown")
  if (!locationOk) return stop(gates, "location-mismatch")

  const scopeOk = input.peerScope !== null && input.host?.peerScope === input.peerScope
  push(
    "scope",
    input.peerScope !== null && scopeOk,
    `${input.peerScope ?? "unknown"}/${input.host?.peerScope ?? "unknown"}`,
    "the current known plugin scope",
  )
  if (input.peerScope === null || input.host?.peerScope == null) return stop(gates, "scope-unknown")
  if (!scopeOk) return stop(gates, "scope-mismatch")

  const mode = readRecoveryMode(input.mode)
  push("mode", mode.ok, mode.ok ? mode.value : mode.reason, "alert or limited-correction")
  if (!mode.ok) return stop(gates, "mode-invalid")

  if (input.mode === "limited-correction") {
    push(
      "deployment",
      input.deployment === "single-host-same-location",
      input.deployment ?? "unknown",
      "the explicit single-host-same-location declaration",
    )
    if (input.deployment !== "single-host-same-location") return stop(gates, "deployment-required")

    const host = input.host
    const hostContract =
      host !== null &&
      host.contractVersion === 1 &&
      host.bootID !== null &&
      host.incarnation !== null &&
      host.revision !== null
    push(
      "host",
      hostContract,
      host === null ? "missing" : `v${host.contractVersion ?? "?"}/${host.bootID ?? "?"}/${host.incarnation ?? "?"}/${host.revision ?? "?"}`,
      "host observation contractVersion 1 with boot/incarnation/revision",
    )
    if (!hostContract) return stop(gates, "host-contract-missing")
    push("host", host.trusted, host.trusted ? "trusted" : "untrusted", "a trusted host snapshot")
    if (!host.trusted) return stop(gates, "host-untrusted")
    push("host", !host.gap, host.gap ? "gap" : "continuous", "a continuous snapshot without gap/overflow")
    if (host.gap) return stop(gates, "host-gap")
  }

  if (input.expectedTermsDigest !== undefined) {
    const termsOk = input.termsDigest === input.expectedTermsDigest
    push("terms", termsOk, termsOk ? "current" : "changed", "the reviewed recovery terms")
    if (!termsOk) return stop(gates, "terms-mismatch")
  }

  return { allowed: true, stopReason: null, missingEvidence: null, gates }
}

function stop(gates: readonly RecoveryGateView[], reason: RecoveryStopReason): RecoveryGateResult {
  return {
    allowed: false,
    stopReason: reason,
    missingEvidence: gates.find((gate) => !gate.ok)?.reason ?? null,
    gates,
  }
}
