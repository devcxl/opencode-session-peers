/**
 * Small pure helpers for the W2 wait probe.
 *
 * They keep the retry decision, the inspect mapping and the nonce boundary out
 * of the runner so a focused test can prove the "not retried is not a failure"
 * and "inspect unavailable is not pending=false" cases without a server.
 */

export interface SafeWaitTask {
  readonly taskID: string
  readonly version: number
  readonly generation: number
  readonly watchState: string
  readonly taskState: string
  readonly attemptsUsed: number
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const field = (source: Record<string, unknown>, key: string): unknown => source[key]

export function captureWaitTask(value: unknown): SafeWaitTask | null {
  if (!isRecord(value)) return null
  const attempts = isRecord(field(value, "attempts")) ? field(value, "attempts") : null
  const attemptsUsed = attempts !== null && isRecord(attempts) ? field(attempts, "used") : null
  if (
    typeof field(value, "taskID") !== "string" ||
    typeof field(value, "version") !== "number" ||
    typeof field(value, "generation") !== "number" ||
    typeof field(value, "watchState") !== "string" ||
    typeof field(value, "taskState") !== "string" ||
    typeof attemptsUsed !== "number"
  )
    return null
  return {
    taskID: field(value, "taskID") as string,
    version: field(value, "version") as number,
    generation: field(value, "generation") as number,
    watchState: field(value, "watchState") as string,
    taskState: field(value, "taskState") as string,
    attemptsUsed,
  }
}

export interface SafeInspection {
  readonly available: boolean
  /** Null when the inspection was unavailable; never a synthesized false. */
  readonly pendingReview: boolean | null
  readonly ownerActivation: string | null
  readonly outcomeOk: boolean
  readonly task: SafeWaitTask | null
}

/**
 * The inspect RPC's read-only result, narrowed to the fields the probe uses.
 * An unavailable ledger is `available=false` with `pendingReview=null`; it is
 * not evidence that no challenge exists.
 */
export function captureInspection(value: unknown): SafeInspection {
  if (!isRecord(value)) {
    return { available: false, pendingReview: null, ownerActivation: null, outcomeOk: false, task: null }
  }
  const outcome = isRecord(field(value, "outcome")) ? (field(value, "outcome") as Record<string, unknown>) : null
  const inspection = isRecord(field(value, "inspection"))
    ? (field(value, "inspection") as Record<string, unknown>)
    : null
  const available = inspection !== null && field(inspection, "available") === true
  const owner = inspection === null ? null : field(inspection, "ownerActivation")
  return {
    available,
    pendingReview: available ? field(inspection, "pendingReview") === true : null,
    ownerActivation: available && typeof owner === "string" && owner.length > 0 ? owner : null,
    outcomeOk: outcome !== null && field(outcome, "ok") === true,
    task: outcome === null ? null : captureWaitTask(field(outcome, "task")),
  }
}

export type RecoveryAttemptDecision = "succeeded" | "retry" | "failed"

/**
 * One bounded retry for a real stale result. A first-attempt success is
 * `succeeded`, not a failed retry; a non-stale refusal is `failed` immediately.
 */
export function recoveryAttemptDecision(input: {
  readonly ok: boolean
  readonly stale: boolean
  readonly attempt: number
  readonly maxAttempts: number
}): RecoveryAttemptDecision {
  if (input.ok) return "succeeded"
  if (input.stale && input.attempt + 1 < input.maxAttempts) return "retry"
  return "failed"
}

/** Nonces are 128-bit UUID-like strings; shorter strings are not redacted. */
const nonceLength = (nonce: string): boolean => nonce.length >= 16

export function containsAnyNonce(text: string, nonces: Iterable<string>): boolean {
  for (const nonce of nonces) if (nonceLength(nonce) && text.includes(nonce)) return true
  return false
}

/** Replace every in-memory prepare nonce before printing a report. */
export function redactNonces(text: string, nonces: Iterable<string>): string {
  let output = text
  for (const nonce of nonces) if (nonceLength(nonce)) output = output.split(nonce).join("[REDACTED]")
  return output
}
