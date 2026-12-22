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
  "Responsibility recovery keeps the same task, target, session and cumulative three-attempt budget; it does not resume business work or reset the episode. The new owner must be explicitly named and must be the current plugin activation. The old executor must have a real persisted quiescence proof for its owner and generation, with no unresolved attempt or receipt. A timeout, missing/unknown proof, unknown wait, pending message, changed scope/parent/location or stale task version is safe pause only; there is no force, clear-unknown or model consent path. The reviewed intent is either transfer-only, which preserves a paused watch, or resume-monitoring, which may only return to active from a verified new observation baseline. Limited correction additionally requires the verified host observation contract and a new explicit correction review; it is never copied from the old grant."

export type RecoveryStopState = "missing" | "stopping" | "quiesced"

/** The user's explicit recovery intent; never inferred from a changed owner. */
export type RecoveryIntent = "transfer-only" | "resume-monitoring"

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
  /** Cursor is the next aggregate durable sequence, not a max-inclusive value. */
  readonly inboxFrontier: number | null
  /** The host's next durable journal ordinal; host metadata, never authority. */
  readonly inboxOrdinal: number | null
  readonly inboxCoverage: "exact" | "live" | null
  readonly trusted: boolean
  readonly gap: boolean
  readonly reason: string | null
}

/**
 * What a verified observation adapter returns. Scope/location are supplied by
 * the separate fresh scope port; this type deliberately cannot override them.
 */
export interface RecoveryObservation
  extends Omit<RecoveryHostFacts, "location" | "peerScope" | "inboxCoverage"> {
  /** The adapter must state whether the inbox cursor is durable-exact. */
  readonly inboxCoverage: "exact" | "live"
}

/** Fresh location/scope facts for the target session, from a trusted port. */
export interface RecoveryScopeFacts {
  readonly directory: string
  readonly peerScope: string
  /** Optional freshness token; when both reads carry one they must match. */
  readonly version?: string
}

/** The persisted fence subset; it carries no trust or permission flags. */
export interface RecoveryHostFence {
  readonly contractVersion: 1
  readonly bootID: string
  readonly incarnation: string
  readonly revision: number
  /** Next aggregate durable inbox sequence; a live-only cursor is not usable. */
  readonly inboxFrontier: number
  /** The host journal ordinal observed with the frontier; not a stop proof. */
  readonly inboxOrdinal: number
  readonly inboxCoverage: "exact"
}

/**
 * A display-only audit copy of a fence. Schema-12 rows predate the ordinal
 * column, so their ordinal is null. That absence is never authorization: the
 * strict `RecoveryHostFence` is required for prepare/confirm.
 */
export interface RecoveryAuditHostFence extends Omit<RecoveryHostFence, "inboxOrdinal"> {
  readonly inboxOrdinal: number | null
}

interface RecoveryHostFenceBase {
  readonly contractVersion: 1
  readonly bootID: string
  readonly incarnation: string
  readonly revision: number
  readonly inboxFrontier: number
  readonly inboxCoverage: "exact"
}

function readRecoveryHostFenceBase(input: {
  readonly contractVersion: unknown
  readonly bootID: unknown
  readonly incarnation: unknown
  readonly revision: unknown
  readonly inboxFrontier: unknown
  readonly inboxCoverage: unknown
}): Checked<RecoveryHostFenceBase> {
  if (input.contractVersion !== 1) {
    return { ok: false, reason: "host contractVersion must be 1" }
  }
  if (input.inboxCoverage !== "exact") {
    return { ok: false, reason: "host inbox coverage must be exact" }
  }
  const boot = readIdentifier(input.bootID, "host bootID")
  if (!boot.ok) return boot
  const incarnation = readIdentifier(input.incarnation, "host incarnation")
  if (!incarnation.ok) return incarnation
  if (!Number.isSafeInteger(input.revision) || (input.revision as number) < 0) {
    return { ok: false, reason: "host revision must be a non-negative safe integer" }
  }
  if (!Number.isSafeInteger(input.inboxFrontier) || (input.inboxFrontier as number) < 0) {
    return { ok: false, reason: "host inbox frontier must be a non-negative safe integer" }
  }
  return {
    ok: true,
    value: {
      contractVersion: 1,
      bootID: boot.value,
      incarnation: incarnation.value,
      revision: input.revision as number,
      inboxFrontier: input.inboxFrontier as number,
      inboxCoverage: "exact",
    },
  }
}

const readNonNegativeInteger = (value: unknown, field: string): Checked<number> =>
  Number.isSafeInteger(value) && (value as number) >= 0
    ? { ok: true, value: value as number }
    : { ok: false, reason: `${field} must be a non-negative safe integer` }

export function readRecoveryHostFence(input: {
  readonly contractVersion: unknown
  readonly bootID: unknown
  readonly incarnation: unknown
  readonly revision: unknown
  readonly inboxFrontier: unknown
  readonly inboxOrdinal: unknown
  readonly inboxCoverage: unknown
}): Checked<RecoveryHostFence> {
  const base = readRecoveryHostFenceBase(input)
  if (!base.ok) return base
  const ordinal = readNonNegativeInteger(input.inboxOrdinal, "host inbox ordinal")
  if (!ordinal.ok) return ordinal
  return { ok: true, value: { ...base.value, inboxOrdinal: ordinal.value } }
}

export function readRecoveryAuditHostFence(input: {
  readonly contractVersion: unknown
  readonly bootID: unknown
  readonly incarnation: unknown
  readonly revision: unknown
  readonly inboxFrontier: unknown
  readonly inboxOrdinal: unknown
  readonly inboxCoverage: unknown
}): Checked<RecoveryAuditHostFence> {
  const base = readRecoveryHostFenceBase(input)
  if (!base.ok) return base
  if (input.inboxOrdinal === null || input.inboxOrdinal === undefined) {
    return { ok: true, value: { ...base.value, inboxOrdinal: null } }
  }
  const ordinal = readNonNegativeInteger(input.inboxOrdinal, "host inbox ordinal")
  if (!ordinal.ok) return ordinal
  return { ok: true, value: { ...base.value, inboxOrdinal: ordinal.value } }
}

export interface RecoveryGateInput {
  readonly task: WatchTaskRecord
  readonly oldOwnerActivation: string
  readonly oldGeneration: number
  readonly expectedTaskVersion: number
  readonly newOwnerActivation: string
  readonly targetSessionID: string
  readonly mode: WatchMode
  readonly intent: RecoveryIntent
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
  | "intent"
  | "wait-ownership"
  | "reported-wait"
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
  | "intent-invalid"
  | "resume-host-unready"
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
  | "resume-active"
  | "wait-ownership-unverified"
  | "reported-wait-open"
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
  /** Transfer-only preserves a paused watch; resume-monitoring only returns active. */
  readonly resultingWatchState: "active" | "paused" | null
}

export function readRecoveryMode(value: unknown): Checked<WatchMode> {
  if (value === "alert" || value === "limited-correction") return { ok: true, value }
  return { ok: false, reason: "mode must be alert or limited-correction" }
}

export function readRecoveryIntent(value: unknown): Checked<RecoveryIntent> {
  if (value === "transfer-only" || value === "resume-monitoring") return { ok: true, value }
  return { ok: false, reason: "intent must be transfer-only or resume-monitoring" }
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
  readonly intent: RecoveryIntent
  readonly deployment: "single-host-same-location" | null
  readonly stopClosedAt: number
  readonly hostContractVersion: number | null
  readonly hostBootID: string | null
  readonly hostIncarnation: string | null
  readonly hostRevision: number | null
  readonly hostInboxFrontier: number | null
  readonly hostInboxOrdinal: number | null
  readonly hostInboxCoverage: "exact" | "live" | null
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
    input.intent,
    input.deployment,
    input.stopClosedAt,
    input.hostContractVersion,
    input.hostBootID,
    input.hostIncarnation,
    input.hostRevision,
    input.hostInboxFrontier,
    input.hostInboxCoverage,
    // Only a real host fence carries an ordinal into the reviewed digest.
    // Alert recovery has no fence, so its pre-existing digest stays valid.
    ...(input.hostContractVersion === null ? [] : [input.hostInboxOrdinal]),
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

  const intent = readRecoveryIntent(input.intent)
  const newOwner = readIdentifier(input.newOwnerActivation, "newOwnerActivation")
  const sameOwner = newOwner.ok && newOwner.value === input.oldOwnerActivation
  // A same-activation caller may only resume an already paused task. A
  // cross-owner resume and every cross-owner transfer keep the existing
  // recovery rules; same-owner transfer and active same-owner resume do not.
  const sameOwnerAllowed = sameOwner && intent.ok && intent.value === "resume-monitoring" &&
    input.task.watchState === "paused"
  push(
    "new-owner",
    newOwner.ok && (!sameOwner || sameOwnerAllowed),
    newOwner.ok ? newOwner.value : newOwner.reason,
    sameOwner
      ? "the current activation for a paused manual resume"
      : "a non-empty owner different from the old owner",
  )
  if (!newOwner.ok) return stop(gates, "new-owner-invalid")
  if (sameOwner && !sameOwnerAllowed) {
    return stop(
      gates,
      intent.ok && intent.value === "resume-monitoring" ? "resume-active" : "new-owner-same",
    )
  }

  const targetOk = input.task.targetSessionID === input.targetSessionID
  push("target", targetOk, input.task.targetSessionID, "the same target session")
  if (!targetOk) return stop(gates, "target-mismatch")

  const mode = readRecoveryMode(input.mode)
  push("mode", mode.ok, mode.ok ? mode.value : mode.reason, "alert or limited-correction")
  if (!mode.ok) return stop(gates, "mode-invalid")

  push("intent", intent.ok, intent.ok ? intent.value : intent.reason, "transfer-only or resume-monitoring")
  if (!intent.ok) return stop(gates, "intent-invalid")

  if (intent.value === "resume-monitoring") {
    // A previously reported wait is a current business wait until it is
    // cleared, even after its deadline. Transfer-only keeps its existing
    // paused/active semantics.
    const openWaits = input.task.reportedWaits.filter((wait) => wait.clearedAt === undefined)
    push(
      "reported-wait",
      openWaits.length === 0,
      openWaits.length === 0 ? "none" : openWaits.map((wait) => wait.waitID).join(","),
      "no uncleared reported wait",
    )
    if (openWaits.length > 0) return stop(gates, "reported-wait-open")
  }

  const host = input.host
  const hostFence =
    host === null
      ? null
      : readRecoveryHostFence({
          contractVersion: host.contractVersion,
          bootID: host.bootID,
          incarnation: host.incarnation,
          revision: host.revision,
          inboxFrontier: host.inboxFrontier,
          inboxOrdinal: host.inboxOrdinal,
          inboxCoverage: host.inboxCoverage,
        })
  const hostContract = hostFence !== null && hostFence.ok
  // Resume-monitoring always needs a fresh baseline, even when the task is
  // still active; a live task is not evidence that the new owner can observe it.
  const requireHost = input.mode === "limited-correction" || intent.value === "resume-monitoring"
  if (requireHost) {
    push(
      "host",
      hostContract,
      host === null
        ? "missing"
        : `v${host.contractVersion ?? "?"}/${host.bootID ?? "?"}/${host.incarnation ?? "?"}/${host.revision ?? "?"}/${host.inboxFrontier ?? "?"}/${host.inboxOrdinal ?? "?"}`,
      "host observation contractVersion 1 with boot/incarnation/revision/inbox frontier and ordinal",
    )
    if (host === null || hostFence === null || !hostFence.ok) {
      return stop(
        gates,
        input.mode === "limited-correction" ? "host-contract-missing" : "resume-host-unready",
      )
    }
    push("host", host.trusted, host.trusted ? "trusted" : "untrusted", "a trusted host snapshot")
    if (!host.trusted) return stop(gates, "host-untrusted")
    push("host", !host.gap, host.gap ? "gap" : "continuous", "a continuous snapshot without gap/overflow")
    if (host.gap) return stop(gates, "host-gap")
  }

  if (input.mode === "limited-correction") {
    push(
      "deployment",
      input.deployment === "single-host-same-location",
      input.deployment ?? "unknown",
      "the explicit single-host-same-location declaration",
    )
    if (input.deployment !== "single-host-same-location") return stop(gates, "deployment-required")
  }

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

  if (input.expectedTermsDigest !== undefined) {
    const termsOk = input.termsDigest === input.expectedTermsDigest
    push("terms", termsOk, termsOk ? "current" : "changed", "the reviewed recovery terms")
    if (!termsOk) return stop(gates, "terms-mismatch")
  }

  if (mode.value === "alert" && intent.value === "transfer-only") {
    // W6 showed that the old double permission read can report stable while a
    // new pending wait exists. An empty/stable read is therefore not proof that
    // no wait remains. This build has no trusted wait-ownership source, so the
    // conservative gate refuses an otherwise ready transfer instead of
    // inventing an optimistic exception. Resume-monitoring and
    // limited-correction keep their own gates.
    push(
      "wait-ownership",
      false,
      "unavailable",
      "a trusted wait-ownership proof that excludes a new pending wait",
    )
    return stop(gates, "wait-ownership-unverified")
  }

  return {
    allowed: true,
    stopReason: null,
    missingEvidence: null,
    gates,
    resultingWatchState:
      input.intent === "resume-monitoring" || input.task.watchState === "active"
        ? "active"
        : "paused",
  }
}

function stop(gates: readonly RecoveryGateView[], reason: RecoveryStopReason): RecoveryGateResult {
  return {
    allowed: false,
    stopReason: reason,
    missingEvidence: gates.find((gate) => !gate.ok)?.reason ?? null,
    gates,
    resultingWatchState: null,
  }
}
