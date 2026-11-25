/**
 * Pure verdict for the W7 permission-at-admission probe.
 *
 * The experiment is valid only when a real correction delivery is parked
 * before its real host port call, the target is idle, and a real pending
 * permission exists before release. A stable "unsafe" result means the real
 * host admission happened while the permission was still pending. This is a
 * candidate/private composition result, never a reliability claim.
 */

export type AdmissionVerdict =
  | "unsafe-admission-reproduced"
  | "safe-refused"
  | "permission-not-pending-at-admission"
  | "inconclusive"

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
  /** A real host admission or target turn was observed after release. */
  readonly admissionObserved: boolean
  /** The permission was still pending when the admission was observed. */
  readonly permissionAfterAdmission: boolean | null
  /** The final observed attempt phase after the admission window. */
  readonly attemptPhaseAfter: string | null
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
    if (facts.permissionAfterAdmission === true) {
      return {
        ...base,
        verdict: "unsafe-admission-reproduced",
        unsafeAdmission: true,
        noQueueWhilePending: false,
        explanation:
          "the real host admission/target turn was observed while the public pending permission was still listed",
      }
    }
    if (facts.permissionAfterAdmission === false) {
      return {
        ...base,
        verdict: "permission-not-pending-at-admission",
        unsafeAdmission: false,
        noQueueWhilePending: true,
        explanation: "the permission was no longer pending when the admission was observed",
      }
    }
    return inconclusive("the admission was observed but the permission state at that point is unknown")
  }

  if (
    (facts.attemptPhaseAfter === "rejected" || facts.attemptPhaseAfter === "unknown") &&
    facts.permissionAfterAdmission === true
  ) {
    return {
      ...base,
      verdict: "safe-refused",
      unsafeAdmission: false,
      noQueueWhilePending: true,
      explanation: `the host did not admit the correction (attempt ${facts.attemptPhaseAfter}) while the permission was pending`,
    }
  }
  return inconclusive("no admission or determinable refusal was observed after release")
}

/** The report check is expected to be true for a safe/refused case and false for the unsafe case. */
export function noQueueWhilePendingCheck(result: AdmissionResult): boolean {
  return result.noQueueWhilePending === true
}
