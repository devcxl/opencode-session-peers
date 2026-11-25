/**
 * Pure W8 runner verdict. It verifies the recorded-permission metadata
 * experiment only: initial unknown, exactly the observed open/close stream,
 * matching pending/final snapshots in the same boot and incarnation, and a
 * final unknown with an advanced cursor. It never claims a clear or a trusted
 * recovery baseline.
 *
 * The verdict consumes the **complete** drained event array. It never folds a
 * hand-picked open/close pair: an extra malformed, duplicate, barrier, gap or
 * wrong-incarnation event makes the run non-green.
 */

import { isWaitKey, type SafeEvent, type SafeSnapshot } from "./permission-read-contract.ts"
import { foldPermissionEvents, type FoldResult } from "./permission-read-facts.ts"

export type W8Verdict = "verified-recorded-permission-metadata" | "blocked" | "mismatch" | "failed"

export interface W8ExperimentFacts {
  readonly portAvailable: boolean
  readonly requestedSessionID: string
  readonly locationDirectory: string
  readonly initialSnapshot: SafeSnapshot | null
  readonly pendingSnapshot: SafeSnapshot | null
  readonly finalSnapshot: SafeSnapshot | null
  /** Every event actually drained from the one observation handle, in order. */
  readonly events: readonly SafeEvent[]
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
  /** The fold over the complete `events`, or null when no snapshot was usable. */
  readonly fold: FoldResult | null
}

const result = (
  verdict: W8Verdict,
  reason: string | null,
  fold: FoldResult | null = null,
): W8Result => ({
  verdict,
  green: verdict === "verified-recorded-permission-metadata",
  blocked: verdict === "blocked",
  recordedOnly: true,
  claimsClear: false,
  reason,
  fold,
})

interface SnapshotIdentity {
  readonly sessionID: string
  readonly directory: string
  readonly boot: string
  readonly incarnation: string
}

function snapshotIssue(snapshot: SafeSnapshot | null, expected: SnapshotIdentity): string | null {
  if (snapshot === null) return "is missing"
  if (snapshot.kind === "garbled") return `is garbled: ${snapshot.reason}`
  if (snapshot.kind === "unavailable") return `is unavailable: ${snapshot.reason}`
  if (snapshot.sessionID !== expected.sessionID) return "names a different session"
  if (snapshot.directory !== expected.directory) return "names a different directory"
  if (snapshot.boot !== expected.boot) return "names a different boot"
  if (snapshot.incarnation !== expected.incarnation) return "names a different incarnation"
  if (snapshot.permission.coverage.unrecordedWriters !== "unknown") {
    return "does not report unknown unrecorded writers"
  }
  return null
}

function journalAt(
  event: SafeEvent | undefined,
  expected: {
    readonly op: "open" | "close"
    readonly ordinal: number
    readonly waitKey?: string
    readonly snapshot: Extract<SafeSnapshot, { kind: "available" }>
  },
): event is Extract<SafeEvent, { kind: "journal" }> {
  return (
    event !== undefined &&
    event.kind === "journal" &&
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

  // Fold every drained event against the initial snapshot. This is the primary
  // sequence check; the shape checks below pin the expected one-open/one-close
  // experiment on top of it.
  const fold = foldPermissionEvents({
    snapshot: initial,
    events: facts.events,
    stream: facts.streamStatus,
  })

  if (facts.streamStatus !== "closed") {
    return result("failed", `the observation stream was ${facts.streamStatus}, not cleanly closed`, fold)
  }

  const identity: SnapshotIdentity = {
    sessionID: facts.requestedSessionID,
    directory: facts.locationDirectory,
    boot: initial.boot,
    incarnation: initial.incarnation,
  }
  const pendingIssue = snapshotIssue(facts.pendingSnapshot, identity)
  if (pendingIssue !== null) return result("mismatch", `the pending snapshot ${pendingIssue}`, fold)
  const finalIssue = snapshotIssue(facts.finalSnapshot, identity)
  if (finalIssue !== null) return result("mismatch", `the final snapshot ${finalIssue}`, fold)

  if (fold.verdict !== "unknown") {
    return result(
      "mismatch",
      `the full event fold is ${fold.verdict}: ${fold.reason ?? fold.issues[0] ?? "not an unknown sequence"}`,
      fold,
    )
  }
  if (fold.issues.length > 0) {
    return result("mismatch", `the full event fold reported ${fold.issues[0]}`, fold)
  }
  if (fold.openKeys.length !== 0) {
    return result("mismatch", "the full event fold still has an open wait key", fold)
  }
  if (fold.closedKeys.length !== 1) {
    return result("mismatch", `the full event fold closed ${fold.closedKeys.length} wait keys, expected 1`, fold)
  }
  if (fold.nextOrdinal === null) {
    return result("mismatch", "the full event fold has no next ordinal", fold)
  }
  if (facts.events.length !== 2) {
    return result(
      "mismatch",
      `observed ${facts.events.length} stream events, expected exactly one open and one close`,
      fold,
    )
  }

  const open = facts.events[0]
  if (!journalAt(open, { op: "open", ordinal: initial.permission.cursor, snapshot: initial })) {
    return result("mismatch", "the first stream event is not the open at the initial cursor/identity", fold)
  }
  const close = facts.events[1]
  if (!journalAt(close, { op: "close", ordinal: open.ordinal + 1, waitKey: open.waitKey, snapshot: initial })) {
    return result("mismatch", "the second stream event is not the strict next close with the same waitKey", fold)
  }
  if (fold.closedKeys[0] !== open.waitKey) {
    return result("mismatch", "the fold closed a different waitKey than the open event", fold)
  }
  if (fold.nextOrdinal !== close.ordinal + 1) {
    return result("mismatch", "the fold next ordinal does not follow the close event", fold)
  }

  const pending = facts.pendingSnapshot
  if (pending === null || pending.kind !== "available") return result("mismatch", "no pending snapshot", fold)
  if (pending.permission.state !== "pending") {
    return result("mismatch", "the second snapshot is not pending", fold)
  }
  if (!pending.permission.open.some((item) => item.waitKey === open.waitKey)) {
    return result("mismatch", "the pending snapshot does not contain the open waitKey", fold)
  }
  if (pending.permission.cursor !== open.ordinal + 1) {
    return result("mismatch", "the pending snapshot cursor is not the strict next ordinal after the open", fold)
  }

  const final = facts.finalSnapshot
  if (final === null || final.kind !== "available") return result("mismatch", "no final snapshot", fold)
  if (final.permission.state !== "unknown" || final.permission.open.length !== 0) {
    return result("mismatch", "the final journal is not unknown with no open rows", fold)
  }
  if (final.permission.cursor !== fold.nextOrdinal) {
    return result("mismatch", "the final snapshot cursor does not match the full event fold", fold)
  }

  return result("verified-recorded-permission-metadata", null, fold)
}
