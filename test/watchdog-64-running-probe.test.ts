/**
 * Focused W5 verdict tests: the post-resume check must be able to turn green
 * from a synthetic success fixture, must stay red for blocked/failed/anti-tautology
 * fixtures, and must not count an open attempt as closed.
 */

import { describe, expect, test } from "bun:test"

import { Checks } from "../scripts/research/watchdog-64/checks.ts"
import { verifiedCoverage, type CoverageClaim } from "../scripts/research/watchdog-64/coverage.ts"
import {
  attemptClosure,
  evaluateResumeAttempt,
  stopStubHandle,
  type ResumeAttemptFact,
  type ResumeFacts,
} from "../scripts/research/watchdog-64/running-facts.ts"
import { isCorrectionAttemptOpen } from "../src/domain/watch.ts"

const RESUME_CLAIM: CoverageClaim = {
  name: "post-resume correction re-baselines after the generation change",
  group: "watch",
  prefixes: ["correction.resume."],
  requires: ["correction.resume.attempt2"],
}

function attempt(overrides: Partial<ResumeAttemptFact> = {}): ResumeAttemptFact {
  return {
    ordinal: 2,
    phase: "recovered",
    claimedGeneration: 2,
    receiptPermitAt: 100,
    receiptRefusalReason: null,
    recoveredAt: 110,
    ...overrides,
  }
}

function successFacts(overrides: Partial<ResumeFacts> = {}): ResumeFacts {
  return {
    expectedTaskID: "task-1",
    expectedSessionID: "ses-1",
    initialGeneration: 1,
    initialAttempts: 1,
    taskID: "task-1",
    targetSessionID: "ses-1",
    generation: 2,
    attemptsUsed: 2,
    attempts: [
      {
        ordinal: 1,
        phase: "receipted",
        claimedGeneration: 1,
        receiptPermitAt: null,
        receiptRefusalReason: "task-paused",
        recoveredAt: null,
      },
      attempt(),
    ],
    sendsBefore: 1,
    sendsAfter: 2,
    promptsBefore: 1,
    promptsAfter: 2,
    boundedWaitMs: 20_000,
    ...overrides,
  }
}

describe("the real correction-open predicate", () => {
  test("accepted and receipted-with-permit are open; receipted without permit is closed", () => {
    expect(isCorrectionAttemptOpen({ phase: "accepted" })).toBe(true)
    expect(isCorrectionAttemptOpen({ phase: "sending" })).toBe(true)
    expect(isCorrectionAttemptOpen({ phase: "receipted", receiptPermitAt: 5 })).toBe(true)
    expect(isCorrectionAttemptOpen({ phase: "receipted" })).toBe(false)
    expect(isCorrectionAttemptOpen({ phase: "receipted", receiptPermitAt: 5, closedAt: 6 })).toBe(false)
    expect(isCorrectionAttemptOpen({ phase: "recovered" })).toBe(false)
  })

  test("an authoritative open=true is never treated as closed", () => {
    expect(attemptClosure({ open: true, receiptPermitAt: null, receiptRefusalReason: "task-paused" })).toEqual({
      closed: false,
      reason: "the snapshot does not say the attempt is closed",
    })
    expect(attemptClosure({ open: null, receiptPermitAt: null, receiptRefusalReason: "task-paused" }).closed).toBe(false)
    expect(attemptClosure({ open: false, receiptPermitAt: 7, receiptRefusalReason: "task-paused" }).closed).toBe(false)
    expect(attemptClosure({ open: false, receiptPermitAt: null, receiptRefusalReason: null }).closed).toBe(false)
    expect(attemptClosure({ open: false, receiptPermitAt: null, receiptRefusalReason: "task-paused" })).toEqual({
      closed: true,
      reason: null,
    })
  })
})

describe("the post-resume verdict", () => {
  test("a synthetic success fixture passes and verifies the claim", () => {
    const verdict = evaluateResumeAttempt(successFacts())
    expect(verdict.status).toBe("passed")
    expect(verdict.reason).toBeNull()
    const checks = new Checks()
    checks.add("correction.resume.attempt2", verdict.status === "passed")
    expect(verifiedCoverage([RESUME_CLAIM], new Set(["watch"]), checks.entries)).toEqual([RESUME_CLAIM.name])
  })

  test("a consistent no-attempt wait is blocked and cannot verify the claim", () => {
    const verdict = evaluateResumeAttempt(
      successFacts({
        attemptsUsed: 1,
        attempts: [
          {
            ordinal: 1,
            phase: "receipted",
            claimedGeneration: 1,
            receiptPermitAt: null,
            receiptRefusalReason: "task-paused",
            recoveredAt: null,
          },
        ],
        sendsAfter: 1,
        promptsAfter: 1,
      }),
    )
    expect(verdict.status).toBe("blocked")
    expect(verdict.reason).toContain("no correction attempt 2")
    const checks = new Checks()
    checks.add("correction.resume.attempt2", verdict.status === "passed")
    expect(verifiedCoverage([RESUME_CLAIM], new Set(["watch"]), checks.entries)).toEqual([])
  })

  test("a missing next attempt with an extra real send fails, not blocked", () => {
    const verdict = evaluateResumeAttempt(successFacts({ sendsAfter: 2, attemptsUsed: 1, attempts: [successFacts().attempts[0]!] }))
    expect(verdict.status).toBe("failed")
    expect(verdict.reason).toContain("delivery count changed")
  })

  test("a missing next attempt with an extra correction prompt fails, not blocked", () => {
    const verdict = evaluateResumeAttempt(successFacts({ promptsAfter: 2, sendsAfter: 1, attemptsUsed: 1, attempts: [successFacts().attempts[0]!] }))
    expect(verdict.status).toBe("failed")
    expect(verdict.reason).toContain("prompt count changed")
  })

  test("a budget regression or incoherent history fails, not blocked", () => {
    const decrement = evaluateResumeAttempt(
      successFacts({ attemptsUsed: 0, attempts: [], sendsAfter: 1, promptsAfter: 1 }),
    )
    expect(decrement.status).toBe("failed")
    expect(decrement.reason).toContain("fell")

    const missing = evaluateResumeAttempt(
      successFacts({ attemptsUsed: 1, attempts: [], sendsAfter: 1, promptsAfter: 1 }),
    )
    expect(missing.status).toBe("failed")
    expect(missing.reason).toContain("incoherent")

    const duplicate = evaluateResumeAttempt(
      successFacts({
        attemptsUsed: 1,
        attempts: [successFacts().attempts[0]!, successFacts().attempts[0]!],
        sendsAfter: 1,
        promptsAfter: 1,
      }),
    )
    expect(duplicate.status).toBe("failed")
    expect(duplicate.reason).toContain("incoherent")
  })

  test("a second attempt that is not recovered or has no permit fails", () => {
    expect(evaluateResumeAttempt(successFacts({ attempts: [successFacts().attempts[0]!, attempt({ phase: "accepted" })] })).status).toBe("failed")
    expect(
      evaluateResumeAttempt(
        successFacts({ attempts: [successFacts().attempts[0]!, attempt({ receiptPermitAt: null })] }),
      ).status,
    ).toBe("failed")
  })

  test("wrong identity, generation, ordinal, send count, prompt count or duplicates never pass", () => {
    expect(evaluateResumeAttempt(successFacts({ taskID: "other" })).status).toBe("failed")
    expect(evaluateResumeAttempt(successFacts({ generation: 1 })).status).toBe("failed")
    expect(
      evaluateResumeAttempt(successFacts({ attempts: [successFacts().attempts[0]!, attempt({ ordinal: 3 })] })).status,
    ).toBe("failed")
    expect(evaluateResumeAttempt(successFacts({ sendsAfter: 1 })).status).toBe("failed")
    expect(evaluateResumeAttempt(successFacts({ promptsAfter: 3 })).status).toBe("failed")
    const duplicate = evaluateResumeAttempt(
      successFacts({
        attemptsUsed: 3,
        attempts: [successFacts().attempts[0]!, attempt(), attempt()],
        sendsAfter: 3,
        promptsAfter: 3,
      }),
    )
    expect(duplicate.status).toBe("failed")
    expect(duplicate.reason).toContain("incoherent")
  })
})

describe("the stub stop evidence", () => {
  test("only a resolved stop counts; a thrown stop and a cleared handle do not", async () => {
    expect(await stopStubHandle(undefined)).toEqual({
      attempted: false,
      stopped: false,
      observed: "not started",
    })
    expect(
      await stopStubHandle({
        stop: async () => undefined,
      }),
    ).toEqual({ attempted: true, stopped: true, observed: "stopped" })
    const failed = await stopStubHandle({
      stop: async () => {
        throw new Error("boom")
      },
    })
    expect(failed.attempted).toBe(true)
    expect(failed.stopped).toBe(false)
    expect(failed.observed).toContain("boom")
  })
})
