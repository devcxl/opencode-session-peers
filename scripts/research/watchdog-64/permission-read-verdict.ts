/**
 * Pure W8 runner verdict. It verifies the recorded-permission metadata
 * experiment only: initial unknown, a real open/pending, the matching close,
 * and a final unknown with an advanced cursor. It never claims a clear or a
 * trusted recovery baseline.
 */

import { isWaitKey, type SafeEvent, type SafeSnapshot } from "./permission-read-contract.ts"

export type W8Verdict = "verified-recorded-permission-metadata" | "blocked" | "mismatch" | "failed"

export interface W8ExperimentFacts {
  readonly portAvailable: boolean
  readonly requestedSessionID: string
  readonly locationDirectory: string
  readonly initialSnapshot: SafeSnapshot | null
  readonly openEvent: SafeEvent | null
  readonly pendingSnapshot: SafeSnapshot | null
  readonly closeEvent: SafeEvent | null
  readonly finalSnapshot: SafeSnapshot | null
  /** Only `closed` can be green; end/error/overflow/abort/timeout are red. */
  readonly streamStatus: "closed" | "ended" | "overflow" | "error" | "aborted" | "timed-out"
  readonly failure: string | null
}

export interface W8Result {
  readonly verdict: W8Verdict
  readonly green: boolean
  readonly blocked: boolean
  readonly recordedOnly: true
  readonly claimsClear: false
  readonly reason: string | null
}

const result = (
  verdict: W8Verdict,
  reason: string | null,
): W8Result => ({
  verdict,
  green: verdict === "verified-recorded-permission-metadata",
  blocked: verdict === "blocked",
  recordedOnly: true,
  claimsClear: false,
  reason,
})

function availableFor(
  snapshot: SafeSnapshot | null,
  sessionID: string,
  directory: string,
): snapshot is Extract<SafeSnapshot, { kind: "available" }> {
  return (
    snapshot !== null &&
    snapshot.kind === "available" &&
    snapshot.sessionID === sessionID &&
    snapshot.directory === directory &&
    snapshot.permission.coverage.unrecordedWriters === "unknown"
  )
}

function journalAt(
  event: SafeEvent | null,
  expected: {
    readonly op: "open" | "close"
    readonly ordinal: number
    readonly waitKey?: string
    readonly snapshot: Extract<SafeSnapshot, { kind: "available" }>
  },
): boolean {
  if (event === null || event.kind !== "journal") return false
  return (
    event.op === expected.op &&
    event.ordinal === expected.ordinal &&
    event.sessionID === expected.snapshot.sessionID &&
    event.boot === expected.snapshot.boot &&
    event.incarnation === expected.snapshot.incarnation &&
    (expected.waitKey === undefined || event.waitKey === expected.waitKey) &&
    isWaitKey(event.waitKey)
  )
}

export function classifyPermissionReadExperiment(facts: W8ExperimentFacts): W8Result {
  if (!facts.portAvailable) {
    return result("blocked", "the candidate plugin reports observePermissions unavailable")
  }
  if (facts.failure !== null) return result("failed", facts.failure)
  const initial = facts.initialSnapshot
  if (initial === null) return result("blocked", "no initial snapshot")
  if (initial.kind === "unavailable") return result("blocked", `initial snapshot unavailable: ${initial.reason}`)
  if (initial.kind === "garbled") return result("blocked", `initial snapshot garbled: ${initial.reason}`)
  if (initial.sessionID !== facts.requestedSessionID) {
    return result("mismatch", "the initial snapshot names a different session")
  }
  if (initial.directory !== facts.locationDirectory) {
    return result("mismatch", "the initial snapshot names a different location")
  }
  if (initial.permission.state !== "unknown" || initial.permission.open.length !== 0) {
    return result("mismatch", "the initial journal was not an empty unknown")
  }
  if (!availableFor(facts.pendingSnapshot, facts.requestedSessionID, facts.locationDirectory)) {
    return result("mismatch", "no matching available pending snapshot")
  }
  if (facts.pendingSnapshot.permission.state !== "pending") {
    return result("mismatch", "the second snapshot is not pending")
  }
  if (!journalAt(facts.openEvent, { op: "open", ordinal: initial.permission.cursor, snapshot: initial })) {
    return result("mismatch", "the open event does not match the initial cursor/session/incarnation")
  }
  const open = facts.openEvent
  if (open === null || open.kind !== "journal") return result("mismatch", "no open journal event")
  if (!facts.pendingSnapshot.permission.open.some((item) => item.waitKey === open.waitKey)) {
    return result("mismatch", "the pending snapshot does not contain the open waitKey")
  }
  if (facts.pendingSnapshot.permission.cursor <= open.ordinal) {
    return result("mismatch", "the pending snapshot cursor did not advance past the open ordinal")
  }
  if (!journalAt(facts.closeEvent, { op: "close", ordinal: open.ordinal + 1, waitKey: open.waitKey, snapshot: initial })) {
    return result("mismatch", "the close event is not the strict next event with the same waitKey")
  }
  const close = facts.closeEvent
  if (close === null || close.kind !== "journal") return result("mismatch", "no close journal event")
  if (!availableFor(facts.finalSnapshot, facts.requestedSessionID, facts.locationDirectory)) {
    return result("mismatch", "no matching available final snapshot")
  }
  if (facts.finalSnapshot.permission.state !== "unknown" || facts.finalSnapshot.permission.open.length !== 0) {
    return result("mismatch", "the final journal is not unknown with no open rows")
  }
  if (facts.finalSnapshot.permission.cursor <= close.ordinal) {
    return result("mismatch", "the final snapshot cursor did not advance past the close ordinal")
  }
  if (facts.streamStatus !== "closed") {
    return result("failed", `the observation stream was ${facts.streamStatus}, not cleanly closed`)
  }
  return result("verified-recorded-permission-metadata", null)
}
