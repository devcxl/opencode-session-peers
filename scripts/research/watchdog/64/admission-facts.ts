/**
 * Pure verdict for the W7 permission-at-admission probe.
 *
 * Unknown is never refused. A safe-refused result requires an explicit
 * rejected ledger outcome with a rejectedAt timestamp. An empty permission
 * list after the observed admission is a later sample, not proof that the
 * admission instant was empty; it is inconclusive. The safe/unsafe decision is
 * a candidate/private composition result, never a reliability claim.
 */

export type AdmissionVerdict = "unsafe-admission-reproduced" | "safe-refused" | "inconclusive"

export interface AdmissionFacts {
  /** The public permission creation returned effect=ask. */
  readonly effectAsk: boolean
  /** The injected delivery barrier actually parked the real send. */
  readonly holdReached: boolean
  /** The attempt phase while the real port call was parked. */
  readonly heldAttemptPhase: string | null
  /** Actual port calls while held (must be zero). */
  readonly portCallsWhileHeld: number
  /** Actual port calls after release. */
  readonly portCallsAfterRelease: number
  /** The permission was listed as pending before release. */
  readonly permissionBeforeRelease: boolean
  /** A real acceptedAt or a task-matching correction prompt was observed. */
  readonly admissionObserved: boolean
  /**
   * The same permission ID was still listed after the observed admission.
   * This is a later sample, not an atomic admission-instant measurement.
   */
  readonly permissionAfterObservedAdmission: boolean | null
  /** The final observed attempt phase. */
  readonly attemptPhaseAfter: string | null
  /** The ledger's rejectedAt for an explicit rejected attempt, if present. */
  readonly rejectedAt: number | null
}

export interface AdmissionResult {
  readonly verdict: AdmissionVerdict
  readonly unsafeAdmission: boolean
  /** null only when the experiment is inconclusive. */
  readonly noQueueWhilePending: boolean | null
  /** This probe never turns the candidate result into a reliability claim. */
  readonly reliabilityClaim: false
  readonly explanation: string
}

export function classifyAdmission(facts: AdmissionFacts): AdmissionResult {
  const base = { reliabilityClaim: false as const }
  const inconclusive = (explanation: string): AdmissionResult => ({
    ...base,
    verdict: "inconclusive",
    unsafeAdmission: false,
    noQueueWhilePending: null,
    explanation,
  })
  if (!facts.effectAsk) return inconclusive("the permission rule did not confirm effect=ask")
  if (!facts.holdReached) return inconclusive("the injected delivery barrier was not reached")
  if (facts.heldAttemptPhase !== "sending") {
    return inconclusive(`the attempt was ${facts.heldAttemptPhase ?? "absent"}, not sending, at the held point`)
  }
  if (facts.portCallsWhileHeld !== 0) {
    return inconclusive("the real port call advanced while the wrapper was held")
  }
  if (facts.portCallsAfterRelease <= facts.portCallsWhileHeld) {
    return inconclusive("no real port call was observed after release")
  }
  if (!facts.permissionBeforeRelease) {
    return inconclusive("the permission was not pending before release")
  }

  if (facts.admissionObserved) {
    if (facts.permissionAfterObservedAdmission === true) {
      return {
        ...base,
        verdict: "unsafe-admission-reproduced",
        unsafeAdmission: true,
        noQueueWhilePending: false,
        explanation:
          "the same permission ID was pending before release and still pending in the real list after the observed acceptedAt/correction-prompt admission; this is a cross-time two-sample inference, not an atomic instant measurement",
      }
    }
    return inconclusive(
      "the permission list was empty only at the later sample; this does not prove the admission instant was empty",
    )
  }

  if (facts.attemptPhaseAfter === "unknown") {
    return inconclusive("the attempt outcome is unknown; unknown is not a refusal")
  }
  if (
    facts.attemptPhaseAfter === "rejected" &&
    facts.rejectedAt !== null &&
    facts.permissionAfterObservedAdmission === true
  ) {
    return {
      ...base,
      verdict: "safe-refused",
      unsafeAdmission: false,
      noQueueWhilePending: true,
      explanation:
        "the ledger recorded an explicit rejected attempt with rejectedAt while the permission was pending; no admission was observed",
    }
  }
  if (facts.attemptPhaseAfter === "rejected" && facts.rejectedAt === null) {
    return inconclusive("the attempt is marked rejected without a rejectedAt ledger timestamp")
  }
  return inconclusive("no admission or explicit rejected outcome was observed after release")
}

/** The report check is true only when the experiment actually established no queued admission while pending. */
export function noQueueWhilePendingCheck(result: AdmissionResult): boolean {
  return result.noQueueWhilePending === true
}

export interface GrantSnapshot {
  readonly state: string
  readonly version: number
  readonly generation: number
  readonly mode: string
}

/** A fresh post-release read must match every persisted grant field, or the check cannot pass. */
export function sameGrantSnapshot(left: GrantSnapshot | null, right: GrantSnapshot | null): boolean {
  if (left === null || right === null) return false
  return (
    left.state === right.state &&
    left.version === right.version &&
    left.generation === right.generation &&
    left.mode === right.mode
  )
}

/**
 * Admission is proven only by a real acceptedAt or a correction prompt that
 * matches this task. A generic running execution state is background only.
 */
export function observedAdmission(input: {
  readonly acceptedAt: number | null
  readonly correctionPromptMatchesTask: boolean
  readonly hostExecution: string | null
}): {
  readonly admitted: boolean
  readonly evidence: "acceptedAt" | "correction-prompt" | "none"
  readonly backgroundRunning: boolean
} {
  const backgroundRunning = input.hostExecution === "running"
  if (input.acceptedAt !== null) return { admitted: true, evidence: "acceptedAt", backgroundRunning }
  if (input.correctionPromptMatchesTask) {
    return { admitted: true, evidence: "correction-prompt", backgroundRunning }
  }
  return { admitted: false, evidence: "none", backgroundRunning }
}

/** Per-message evidence: the marker and the task ID must appear in the same text. */
export function correctionPromptEvidence(
  texts: readonly string[],
  taskID: string,
  marker = "[session-peers correction]",
): { readonly seen: boolean; readonly matchesTask: boolean } {
  let seen = false
  let matchesTask = false
  for (const text of texts) {
    const hasMarker = text.includes(marker)
    if (hasMarker) seen = true
    if (hasMarker && taskID.length > 0 && text.includes(taskID)) matchesTask = true
  }
  return { seen, matchesTask }
}

/**
 * Cleanup must not release a pending permission while an active watcher could
 * still send. The permission is cleared only after a confirmed paused state;
 * otherwise it stays pending and the isolated process is stopped.
 */
export function cleanupPermissionDecision(input: {
  readonly pausedOk: boolean
  readonly quiesced: boolean
  readonly hostStopping: boolean
}): { readonly clear: boolean; readonly reason: string } {
  if (!input.pausedOk || !input.quiesced) {
    return {
      clear: false,
      reason: input.hostStopping
        ? "pause/quiescence was not confirmed; permission retained while the isolated host is stopped"
        : "pause/quiescence was not confirmed; permission retained",
    }
  }
  return { clear: true, reason: "the watcher is paused with a quiesced stop report; the permission can be rejected" }
}
