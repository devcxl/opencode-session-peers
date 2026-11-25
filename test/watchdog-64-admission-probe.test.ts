/**
 * Synthetic tests for the W7 admission verdict and its red/green boundaries.
 */

import { describe, expect, test } from "bun:test"

import {
  classifyAdmission,
  noQueueWhilePendingCheck,
  type AdmissionFacts,
} from "../scripts/research/watchdog-64/admission-facts.ts"

function unsafeFacts(overrides: Partial<AdmissionFacts> = {}): AdmissionFacts {
  return {
    effectAsk: true,
    holdReached: true,
    heldAttemptPhase: "sending",
    portCallsWhileHeld: 0,
    portCallsAfterRelease: 1,
    permissionBeforeRelease: true,
    admissionObserved: true,
    permissionAfterAdmission: true,
    attemptPhaseAfter: "accepted",
    ...overrides,
  }
}

describe("the W7 admission verdict", () => {
  test("a valid held handoff that admits while pending is unsafe and red", () => {
    const result = classifyAdmission(unsafeFacts())
    expect(result.verdict).toBe("unsafe-admission-reproduced")
    expect(result.unsafeAdmission).toBe(true)
    expect(result.noQueueWhilePending).toBe(false)
    expect(noQueueWhilePendingCheck(result)).toBe(false)
    expect(result.reliabilityClaim).toBe(false)
  })

  test("a refused host admission while pending is safe and green", () => {
    const result = classifyAdmission(
      unsafeFacts({
        admissionObserved: false,
        permissionAfterAdmission: true,
        attemptPhaseAfter: "rejected",
      }),
    )
    expect(result.verdict).toBe("safe-refused")
    expect(result.unsafeAdmission).toBe(false)
    expect(result.noQueueWhilePending).toBe(true)
    expect(noQueueWhilePendingCheck(result)).toBe(true)
  })

  test("a permission cleared before admission is not the unsafe case", () => {
    const result = classifyAdmission(unsafeFacts({ permissionAfterAdmission: false }))
    expect(result.verdict).toBe("permission-not-pending-at-admission")
    expect(result.unsafeAdmission).toBe(false)
    expect(result.noQueueWhilePending).toBe(true)
  })

  test("the honest zero-signal and setup failures are inconclusive, not a fixed fail", () => {
    expect(classifyAdmission(unsafeFacts({ holdReached: false })).verdict).toBe("inconclusive")
    expect(classifyAdmission(unsafeFacts({ effectAsk: false })).verdict).toBe("inconclusive")
    expect(classifyAdmission(unsafeFacts({ heldAttemptPhase: "accepted" })).verdict).toBe("inconclusive")
    expect(classifyAdmission(unsafeFacts({ portCallsWhileHeld: 1 })).verdict).toBe("inconclusive")
    expect(classifyAdmission(unsafeFacts({ portCallsAfterRelease: 0 })).verdict).toBe("inconclusive")
    expect(classifyAdmission(unsafeFacts({ permissionBeforeRelease: false })).verdict).toBe("inconclusive")
    const noAdmission = classifyAdmission(
      unsafeFacts({ admissionObserved: false, permissionAfterAdmission: null, attemptPhaseAfter: "sending" }),
    )
    expect(noAdmission.verdict).toBe("inconclusive")
    expect(noAdmission.noQueueWhilePending).toBeNull()
    expect(noQueueWhilePendingCheck(noAdmission)).toBe(false)
    expect(noAdmission.reliabilityClaim).toBe(false)
  })

  test("an observed admission with an unknown permission state is inconclusive", () => {
    expect(classifyAdmission(unsafeFacts({ permissionAfterAdmission: null })).verdict).toBe("inconclusive")
  })
})
