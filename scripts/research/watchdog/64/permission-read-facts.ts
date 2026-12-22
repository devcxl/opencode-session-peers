/**
 * Read-only journal verdicts for W8.
 *
 * `unknown` is the journaled absence claim, never "clear". Stream end, error,
 * overflow, abort, timeout, malformed input or an unrecorded writer cannot be
 * promoted to a trusted clear claim. This module does not fix W6/W7 and does
 * not authorize recovery.
 */

import type { SafeEvent, SafeSnapshot } from "./permission-read-contract.ts"

export type ReadVerdict =
  | "initial-unknown"
  | "initial-pending"
  | "pending"
  | "unknown"
  | "invalid"
  | "incomplete"
  | "barrier"
  | "unavailable"
  | "garbled"
  | "unsupported"

export type StreamStatus = "watching" | "closed" | "ended" | "overflow" | "error" | "aborted" | "timed-out"

export interface FoldInput {
  readonly snapshot: SafeSnapshot
  readonly events: readonly SafeEvent[]
  readonly stream: StreamStatus
}

export interface FoldResult {
  /** The journaled state only; it is never a whole-host clear claim. */
  readonly state: "pending" | "unknown" | "invalid" | "barrier"
  readonly verdict: ReadVerdict
  readonly openKeys: readonly string[]
  readonly closedKeys: readonly string[]
  /** Next expected journal ordinal, or null when no usable snapshot exists. */
  readonly nextOrdinal: number | null
  readonly issues: readonly string[]
  /** The candidate journal never proves the absence of unrecorded writers. */
  readonly claimsClear: false
  readonly reason: string | null
}

const baseResult = (claims: Omit<FoldResult, "claimsClear">): FoldResult => ({ ...claims, claimsClear: false })

export function initialVerdict(snapshot: SafeSnapshot): FoldResult {
  if (snapshot.kind === "unavailable") {
    return baseResult({
      state: "invalid",
      verdict: "unavailable",
      openKeys: [],
      closedKeys: [],
      nextOrdinal: null,
      issues: [snapshot.reason],
      reason: snapshot.reason,
    })
  }
  if (snapshot.kind === "garbled") {
    return baseResult({
      state: "invalid",
      verdict: "garbled",
      openKeys: [],
      closedKeys: [],
      nextOrdinal: null,
      issues: [snapshot.reason],
      reason: snapshot.reason,
    })
  }
  const openKeys = snapshot.permission.open.map((open) => open.waitKey)
  const pending = snapshot.permission.state === "pending"
  return baseResult({
    state: pending ? "pending" : "unknown",
    verdict: pending ? "initial-pending" : "initial-unknown",
    openKeys,
    closedKeys: [],
    nextOrdinal: snapshot.permission.cursor,
    issues: [],
    reason: null,
  })
}

/**
 * Fold the journal events starting at the snapshot cursor. A pending key is
 * paired only by a later close with the same wait key in strict ordinal order.
 */
export function foldPermissionEvents(input: FoldInput): FoldResult {
  const initial = initialVerdict(input.snapshot)
  if (input.snapshot.kind !== "available") return initial
  const snapshot = input.snapshot
  const open = new Set(initial.openKeys)
  const closed: string[] = []
  const issues: string[] = []
  const seen = new Set(initial.openKeys)
  let expected: number | null = initial.nextOrdinal
  let barrier = false
  let invalid = false

  for (const event of input.events) {
    if (event.kind === "garbled") {
      issues.push(event.reason)
      invalid = true
      continue
    }
    if (event.boot !== snapshot.boot || event.incarnation !== snapshot.incarnation) {
      issues.push("event incarnation does not match the snapshot")
      invalid = true
      continue
    }
    if (event.kind === "barrier") {
      barrier = true
      continue
    }
    if (event.sessionID !== snapshot.sessionID) {
      issues.push("event session does not match the snapshot")
      invalid = true
      continue
    }
    if (expected === null || event.ordinal !== expected) {
      issues.push(
        expected === null
          ? "journal event without a usable snapshot cursor"
          : `journal ordinal ${event.ordinal} does not follow ${expected}`,
      )
      invalid = true
    }
    expected = event.ordinal + 1
    if (event.op === "open") {
      if (seen.has(event.waitKey)) {
        issues.push("duplicate wait open")
        invalid = true
      } else {
        seen.add(event.waitKey)
        open.add(event.waitKey)
      }
      continue
    }
    if (!open.has(event.waitKey)) {
      issues.push("close without open")
      invalid = true
      continue
    }
    open.delete(event.waitKey)
    closed.push(event.waitKey)
  }

  const streamIncomplete =
    input.stream === "ended" ||
    input.stream === "overflow" ||
    input.stream === "error" ||
    input.stream === "aborted" ||
    input.stream === "timed-out"

  if (invalid) {
    return baseResult({
      state: "invalid",
      verdict: "invalid",
      openKeys: [...open],
      closedKeys: closed,
      nextOrdinal: expected,
      issues,
      reason: issues[0] ?? "invalid journal",
    })
  }
  if (barrier) {
    return baseResult({
      state: "barrier",
      verdict: "barrier",
      openKeys: [...open],
      closedKeys: closed,
      nextOrdinal: expected,
      issues,
      reason: "a session deleted/moved barrier ended the journal view",
    })
  }
  if (streamIncomplete) {
    return baseResult({
      state: open.size > 0 ? "pending" : "unknown",
      verdict: "incomplete",
      openKeys: [...open],
      closedKeys: closed,
      nextOrdinal: expected,
      issues,
      reason: `the stream was ${input.stream}; absence is not a clear claim`,
    })
  }
  const pending = open.size > 0
  return baseResult({
    state: pending ? "pending" : "unknown",
    verdict: pending ? "pending" : "unknown",
    openKeys: [...open],
    closedKeys: closed,
    nextOrdinal: expected,
    issues,
    reason: pending ? null : "no journaled open row remains; unrecorded writers are still unknown",
  })
}

/** The candidate API can never establish a whole-host clear, only a journaled state. */
export function mayClaimClear(_result: FoldResult): false {
  return false
}

/**
 * A fresh observation is `initial-unknown` only for an available empty journal.
 * This is an **experiment readiness** gate for the W8 empty-journal probe, not
 * a trusted recovery baseline. Missing interface/snapshot or a malformed value
 * is blocked, never clear.
 */
export function readyForEmptyJournalExperiment(input: {
  readonly portAvailable: boolean
  readonly snapshot: SafeSnapshot | null
}): {
  readonly experimentReady: boolean
  readonly verdict: "initial-unknown" | "initial-pending" | "unsupported" | "garbled" | "unavailable"
} {
  if (!input.portAvailable) return { experimentReady: false, verdict: "unsupported" }
  if (input.snapshot === null) return { experimentReady: false, verdict: "garbled" }
  if (input.snapshot.kind === "garbled") return { experimentReady: false, verdict: "garbled" }
  if (input.snapshot.kind === "unavailable") return { experimentReady: false, verdict: "unavailable" }
  return input.snapshot.permission.state === "unknown"
    ? { experimentReady: true, verdict: "initial-unknown" }
    : { experimentReady: false, verdict: "initial-pending" }
}
