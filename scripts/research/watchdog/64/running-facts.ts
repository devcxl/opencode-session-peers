/**
 * Pure verdicts for the W5 post-resume correction wait.
 *
 * The runner must be able to turn green when the real production path starts
 * working, and must not turn green from an open attempt or a replayed prompt.
 * These functions read facts only; the authoritative "attempt is open" boolean
 * comes from the private probe's snapshot, not from a second predicate here.
 */

export interface ResumeAttemptFact {
  readonly ordinal: number
  readonly phase: string
  readonly claimedGeneration: number | null
  readonly receiptPermitAt: number | null
  readonly receiptRefusalReason: string | null
  readonly recoveredAt: number | null
}

export interface ResumeFacts {
  readonly expectedTaskID: string
  readonly expectedSessionID: string
  readonly initialGeneration: number
  readonly initialAttempts: number
  readonly taskID: string
  readonly targetSessionID: string
  readonly generation: number
  readonly attemptsUsed: number
  readonly attempts: readonly ResumeAttemptFact[]
  readonly sendsBefore: number
  readonly sendsAfter: number
  readonly promptsBefore: number
  readonly promptsAfter: number
  readonly boundedWaitMs: number
}

export type ResumeVerdict =
  | {
      readonly status: "passed"
      readonly reason: null
      readonly details: Readonly<Record<string, unknown>>
    }
  | {
      readonly status: "blocked" | "failed"
      readonly reason: string
      readonly details: Readonly<Record<string, unknown>>
    }

/**
 * The measured post-resume outcome. `blocked` means no second attempt appeared
 * at all in the bounded wait (the lifecycle-coverage symptom); `failed` means a
 * second attempt appeared but did not prove the required identity, generation,
 * receipt, recovery or no-replay facts.
 */
export function evaluateResumeAttempt(facts: ResumeFacts): ResumeVerdict {
  const base = {
    taskID: facts.taskID,
    targetSessionID: facts.targetSessionID,
    initialGeneration: facts.initialGeneration,
    generation: facts.generation,
    initialAttempts: facts.initialAttempts,
    attemptsUsed: facts.attemptsUsed,
    sendsBefore: facts.sendsBefore,
    sendsAfter: facts.sendsAfter,
    promptsBefore: facts.promptsBefore,
    promptsAfter: facts.promptsAfter,
    boundedWaitMs: facts.boundedWaitMs,
  }
  if (facts.taskID !== facts.expectedTaskID || facts.targetSessionID !== facts.expectedSessionID) {
    return {
      status: "failed",
      reason: "the recovered task or target session identity changed",
      details: base,
    }
  }
  if (facts.generation !== facts.initialGeneration + 1) {
    return {
      status: "failed",
      reason: `the recovered generation is ${facts.generation}, expected ${facts.initialGeneration + 1}`,
      details: base,
    }
  }
  const nextOrdinal = facts.initialAttempts + 1
  const next = facts.attempts.find((attempt) => attempt.ordinal === nextOrdinal)
  const ordinals = facts.attempts.map((attempt) => attempt.ordinal).sort((left, right) => left - right)
  const coherentHistory =
    facts.attempts.length === facts.attemptsUsed &&
    new Set(ordinals).size === ordinals.length &&
    ordinals.every((ordinal, index) => ordinal === index + 1)
  if (next === undefined) {
    // A missing next attempt may be an honest no-attempt wait only when every
    // monotonic fact is unchanged and the history is still coherent. Extra
    // sends/prompts or a budget regression are failures, not "blocked".
    if (facts.attemptsUsed > facts.initialAttempts) {
      return {
        status: "failed",
        reason: `attempts.used advanced to ${facts.attemptsUsed} but no attempt ${nextOrdinal} row exists`,
        details: base,
      }
    }
    if (facts.attemptsUsed < facts.initialAttempts) {
      return {
        status: "failed",
        reason: `attempts.used fell from ${facts.initialAttempts} to ${facts.attemptsUsed}`,
        details: base,
      }
    }
    if (!coherentHistory) {
      return {
        status: "failed",
        reason: `the attempt history is incoherent: ${facts.attempts.length} rows for attempts.used ${facts.attemptsUsed}`,
        details: { ...base, ordinals },
      }
    }
    if (facts.sendsAfter !== facts.sendsBefore) {
      return {
        status: "failed",
        reason: `the real delivery count changed without an attempt (${facts.sendsBefore} -> ${facts.sendsAfter})`,
        details: base,
      }
    }
    if (facts.promptsAfter !== facts.promptsBefore) {
      return {
        status: "failed",
        reason: `the correction prompt count changed without an attempt (${facts.promptsBefore} -> ${facts.promptsAfter})`,
        details: base,
      }
    }
    return {
      status: "blocked",
      reason: `no correction attempt ${nextOrdinal} appeared within ${facts.boundedWaitMs} ms`,
      details: base,
    }
  }
  if (next.phase !== "recovered") {
    return {
      status: "failed",
      reason: `correction attempt ${nextOrdinal} reached ${next.phase}, not recovered`,
      details: { ...base, next },
    }
  }
  if (next.claimedGeneration !== facts.generation) {
    return {
      status: "failed",
      reason: `correction attempt ${nextOrdinal} was claimed for generation ${next.claimedGeneration ?? "unknown"}`,
      details: { ...base, next },
    }
  }
  if (next.receiptPermitAt === null || next.recoveredAt === null) {
    return {
      status: "failed",
      reason: `correction attempt ${nextOrdinal} has no continue permit or recovery`,
      details: { ...base, next },
    }
  }
  if (facts.attemptsUsed < nextOrdinal) {
    return {
      status: "failed",
      reason: `attempts.used is ${facts.attemptsUsed}, below the next ordinal ${nextOrdinal}`,
      details: { ...base, next },
    }
  }
  if (facts.attemptsUsed > 3) {
    return {
      status: "failed",
      reason: `attempts.used ${facts.attemptsUsed} exceeds the three-attempt cap`,
      details: { ...base, next },
    }
  }
  if (!coherentHistory) {
    return {
      status: "failed",
      reason: `the attempt history is incoherent: ${facts.attempts.length} rows / ordinals ${ordinals.join(",")} for attempts.used ${facts.attemptsUsed}`,
      details: { ...base, next, ordinals },
    }
  }
  const sendDelta = facts.sendsAfter - facts.sendsBefore
  const expectedSends = facts.attemptsUsed - facts.initialAttempts
  if (sendDelta < 1 || sendDelta !== expectedSends) {
    return {
      status: "failed",
      reason: `the real delivery count moved by ${sendDelta}, expected ${expectedSends}`,
      details: { ...base, next, sendDelta, expectedSends },
    }
  }
  if (facts.promptsAfter !== facts.attemptsUsed || facts.promptsAfter <= facts.promptsBefore) {
    return {
      status: "failed",
      reason: `the correction prompt count is ${facts.promptsAfter} for ${facts.attemptsUsed} attempts (no replay)`,
      details: { ...base, next },
    }
  }
  return {
    status: "passed",
    reason: null,
    details: {
      ...base,
      next,
      sendDelta,
      expectedSends,
      taskIdentity: "same",
      generationAdvanced: true,
      receiptPermit: true,
      recovered: true,
      noReplay: true,
    },
  }
}

export interface AttemptClosureFacts {
  /** The authoritative snapshot boolean from the private probe. */
  readonly open: boolean | null
  readonly receiptPermitAt: number | null
  readonly receiptRefusalReason: string | null
}

/**
 * A receipted attempt may count as closed only when the authoritative snapshot
 * says it is not open, no permit was issued, and the ledger recorded a refusal
 * reason (the paused task's `task-paused`). Any unknown stays unclosed.
 */
export function attemptClosure(facts: AttemptClosureFacts): {
  readonly closed: boolean
  readonly reason: string | null
} {
  if (facts.open !== false) return { closed: false, reason: "the snapshot does not say the attempt is closed" }
  if (facts.receiptPermitAt !== null) return { closed: false, reason: "a continue permit was issued" }
  if (facts.receiptRefusalReason === null) return { closed: false, reason: "no receipt refusal reason was recorded" }
  return { closed: true, reason: null }
}

export interface StubStopFacts {
  readonly attempted: boolean
  readonly stopped: boolean
  readonly observed: string
}

/**
 * Stop the stub handle and report success only after `stop()` resolves. A
 * thrown stop keeps `stopped=false`; clearing the handle is not evidence.
 */
export async function stopStubHandle(
  handle: { stop(): Promise<void> } | undefined,
): Promise<StubStopFacts> {
  if (handle === undefined) return { attempted: false, stopped: false, observed: "not started" }
  try {
    await handle.stop()
    return { attempted: true, stopped: true, observed: "stopped" }
  } catch (error) {
    return {
      attempted: true,
      stopped: false,
      observed: `stop threw: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
}
