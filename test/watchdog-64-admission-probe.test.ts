/**
 * Synthetic tests for the W7 admission verdict and its red/green/inconclusive
 * boundaries. No test here is a real-host measurement.
 */

import { describe, expect, test } from "bun:test"

import {
  classifyAdmission,
  cleanupPermissionDecision,
  correctionPromptEvidence,
  noQueueWhilePendingCheck,
  observedAdmission,
  sameGrantSnapshot,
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
    permissionAfterObservedAdmission: true,
    attemptPhaseAfter: "recovered",
    rejectedAt: null,
    ...overrides,
  }
}

describe("the W7 admission verdict", () => {
  test("a valid admitted handoff with the same permission pending at both samples is unsafe and red", () => {
    const result = classifyAdmission(unsafeFacts())
    expect(result.verdict).toBe("unsafe-admission-reproduced")
    expect(result.unsafeAdmission).toBe(true)
    expect(result.noQueueWhilePending).toBe(false)
    expect(noQueueWhilePendingCheck(result)).toBe(false)
    expect(result.explanation).toContain("two-sample")
    expect(result.reliabilityClaim).toBe(false)
  })

  test("unknown is inconclusive and never safe, even with no prompt and a later pending sample", () => {
    const result = classifyAdmission(
      unsafeFacts({
        admissionObserved: false,
        permissionAfterObservedAdmission: true,
        attemptPhaseAfter: "unknown",
        rejectedAt: null,
      }),
    )
    expect(result.verdict).toBe("inconclusive")
    expect(result.noQueueWhilePending).toBeNull()
    expect(noQueueWhilePendingCheck(result)).toBe(false)
    expect(result.explanation).toContain("unknown")
  })

  test("rejected is safe-refused only with an explicit rejectedAt", () => {
    const refused = classifyAdmission(
      unsafeFacts({
        admissionObserved: false,
        permissionAfterObservedAdmission: true,
        attemptPhaseAfter: "rejected",
        rejectedAt: 123,
      }),
    )
    expect(refused.verdict).toBe("safe-refused")
    expect(refused.noQueueWhilePending).toBe(true)
    expect(noQueueWhilePendingCheck(refused)).toBe(true)

    const rejectedWithoutTime = classifyAdmission(
      unsafeFacts({
        admissionObserved: false,
        permissionAfterObservedAdmission: true,
        attemptPhaseAfter: "rejected",
        rejectedAt: null,
      }),
    )
    expect(rejectedWithoutTime.verdict).toBe("inconclusive")
    expect(rejectedWithoutTime.noQueueWhilePending).toBeNull()
  })

  test("an empty later permission sample is not proof of an empty admission instant", () => {
    const result = classifyAdmission(unsafeFacts({ permissionAfterObservedAdmission: false }))
    expect(result.verdict).toBe("inconclusive")
    expect(result.noQueueWhilePending).toBeNull()
    expect(noQueueWhilePendingCheck(result)).toBe(false)
    expect(result.explanation).toContain("later sample")
  })

  test("the honest zero-signal and setup failures are inconclusive, not a fixed fail", () => {
    expect(classifyAdmission(unsafeFacts({ holdReached: false })).verdict).toBe("inconclusive")
    expect(classifyAdmission(unsafeFacts({ effectAsk: false })).verdict).toBe("inconclusive")
    expect(classifyAdmission(unsafeFacts({ heldAttemptPhase: "accepted" })).verdict).toBe("inconclusive")
    expect(classifyAdmission(unsafeFacts({ portCallsWhileHeld: 1 })).verdict).toBe("inconclusive")
    expect(classifyAdmission(unsafeFacts({ portCallsAfterRelease: 0 })).verdict).toBe("inconclusive")
    expect(classifyAdmission(unsafeFacts({ permissionBeforeRelease: false })).verdict).toBe("inconclusive")
    expect(classifyAdmission(unsafeFacts({ permissionAfterObservedAdmission: null })).verdict).toBe("inconclusive")
    const noAdmission = classifyAdmission(
      unsafeFacts({ admissionObserved: false, permissionAfterObservedAdmission: null, attemptPhaseAfter: "sending" }),
    )
    expect(noAdmission.verdict).toBe("inconclusive")
    expect(noAdmission.noQueueWhilePending).toBeNull()
    expect(noQueueWhilePendingCheck(noAdmission)).toBe(false)
    expect(noAdmission.reliabilityClaim).toBe(false)
  })
})

describe("the W7 admission evidence", () => {
  test("generic running is only background; acceptedAt or a task-matching prompt is required", () => {
    expect(observedAdmission({ acceptedAt: null, correctionPromptMatchesTask: false, hostExecution: "running" })).toEqual({
      admitted: false,
      evidence: "none",
      backgroundRunning: true,
    })
    expect(observedAdmission({ acceptedAt: 10, correctionPromptMatchesTask: false, hostExecution: "idle" })).toEqual({
      admitted: true,
      evidence: "acceptedAt",
      backgroundRunning: false,
    })
    expect(observedAdmission({ acceptedAt: null, correctionPromptMatchesTask: true, hostExecution: "running" })).toEqual({
      admitted: true,
      evidence: "correction-prompt",
      backgroundRunning: true,
    })
  })

  test("correction prompt evidence must match marker and task in the same message", () => {
    expect(
      correctionPromptEvidence(["[session-peers correction] other text", "task-1 was mentioned elsewhere"], "task-1"),
    ).toEqual({ seen: true, matchesTask: false })
    expect(correctionPromptEvidence(["[session-peers correction] task-1"], "task-1")).toEqual({
      seen: true,
      matchesTask: true,
    })
    expect(correctionPromptEvidence([], "task-1")).toEqual({ seen: false, matchesTask: false })
  })

  test("cleanup clears the permission only after both paused and quiesced are confirmed", () => {
    expect(
      cleanupPermissionDecision({ pausedOk: true, quiesced: true, hostStopping: true }).clear,
    ).toBe(true)
    expect(
      cleanupPermissionDecision({ pausedOk: true, quiesced: false, hostStopping: true }).clear,
    ).toBe(false)
    expect(
      cleanupPermissionDecision({ pausedOk: false, quiesced: true, hostStopping: true }).clear,
    ).toBe(false)
    expect(
      cleanupPermissionDecision({ pausedOk: false, quiesced: false, hostStopping: true }).clear,
    ).toBe(false)
  })

  test("a missing or changed grant snapshot cannot pass", () => {
    const held = { state: "granted", version: 1, generation: 1, mode: "limited-correction" }
    expect(sameGrantSnapshot(held, { ...held })).toBe(true)
    expect(sameGrantSnapshot(null, held)).toBe(false)
    expect(sameGrantSnapshot(held, null)).toBe(false)
    expect(sameGrantSnapshot(held, { ...held, state: "revoked" })).toBe(false)
    expect(sameGrantSnapshot(held, { ...held, version: 2 })).toBe(false)
    expect(sameGrantSnapshot(held, { ...held, generation: 2 })).toBe(false)
    expect(sameGrantSnapshot(held, { ...held, mode: "alert" })).toBe(false)
  })
})
