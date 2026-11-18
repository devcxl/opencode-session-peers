/**
 * Fresh recovery evidence collection.
 *
 * This collector is deliberately separate from the live observer: it opens the
 * host's typed session observation twice around two independent permission/ask
 * reads, then derives a stable fence only from the actual evidence. It never
 * trusts a caller-supplied `trusted`/`gap` flag, never uses a cached observer
 * view, and never opens an event stream or writes anything.
 */

import type { AskRecord, ReplyRecord, SessionID } from "../domain/types.ts"
import type {
  ObservationCoverage,
  ObservationExecution,
  ObservationInbox,
  SessionObservationEvidence,
  SessionObservationPort,
} from "../host/observation.ts"
import type { PermissionLookup } from "../host/permission.ts"
import type { RecordStore } from "../host/storage.ts"

export interface RecoveryEvidenceSource {
  readonly observation: SessionObservationPort
  readonly permissions: PermissionLookup
  readonly asks: RecordStore<AskRecord>
  readonly replies: RecordStore<ReplyRecord>
}

export type RecoveryEvidenceReason =
  | "aborted"
  | "timeout"
  | "snapshot-unavailable"
  | "snapshot-unknown"
  | "contract-mismatch"
  | "coverage-not-exact"
  | "session-mismatch"
  | "snapshot-mismatch"
  | "execution-not-idle"
  | "forms-pending"
  | "retry-active"
  | "inbox-pending"
  | "permission-pending"
  | "permission-unknown"
  | "ask-pending"
  | "ask-unknown"
  | "ask-set-changed"

export interface RecoveryEvidenceStable {
  readonly kind: "stable"
  readonly sessionID: SessionID
  readonly observedAt: number
  /** The host's real location; the caller compares it to its fresh scope port. */
  readonly directory: string
  readonly contractVersion: 1
  readonly boot: string
  readonly incarnation: string
  readonly revision: number
  readonly inboxCursor: number
  readonly inboxOrdinal: number
  readonly coverage: ObservationCoverage
  readonly execution: ObservationExecution
}

export interface RecoveryEvidenceMissing {
  readonly kind: "missing"
  readonly reason: RecoveryEvidenceReason
  readonly detail: string | null
}

export type RecoveryEvidence = RecoveryEvidenceStable | RecoveryEvidenceMissing

export interface RecoveryEvidenceOptions {
  readonly now?: () => number
  readonly timeoutMs?: number
  readonly signal?: AbortSignal
}

interface PermissionRound {
  readonly ok: boolean
  readonly pending: number
}

interface AskRound {
  readonly ok: boolean
  readonly pending: number
  readonly ids: readonly string[]
}

const exact = (coverage: ObservationCoverage): boolean =>
  coverage.execution === "exact" &&
  coverage.forms === "exact" &&
  coverage.retry === "exact" &&
  coverage.inbox === "exact"

const sameInbox = (left: ObservationInbox, right: ObservationInbox): boolean =>
  left.cursor === right.cursor && left.ordinal === right.ordinal

const sameExecution = (left: ObservationExecution, right: ObservationExecution): boolean =>
  left.state === right.state &&
  left.claimed === right.claimed &&
  left.lastBusyAt === right.lastBusyAt &&
  left.lastIdleAt === right.lastIdleAt &&
  left.outcome === right.outcome

export async function collectRecoveryEvidence(
  source: RecoveryEvidenceSource,
  sessionID: SessionID,
  options: RecoveryEvidenceOptions = {},
): Promise<RecoveryEvidence> {
  const now = options.now ?? Date.now
  const timeoutMs = Math.max(1, Math.trunc(options.timeoutMs ?? 2_000))
  const missing = (reason: RecoveryEvidenceReason, detail: string | null = null): RecoveryEvidenceMissing => ({
    kind: "missing",
    reason,
    detail,
  })
  if (options.signal?.aborted === true) return missing("aborted")

  const bounded = async <T>(run: () => Promise<T>): Promise<BoundedResult<T>> => {
    if (options.signal?.aborted === true) return ABORTED
    const controller = new AbortController()
    const abortFromOuter = () => controller.abort()
    options.signal?.addEventListener("abort", abortFromOuter, { once: true })
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const timeout = new Promise<typeof TIMEOUT>((resolve) => {
        timer = setTimeout(() => {
          controller.abort()
          resolve(TIMEOUT)
        }, timeoutMs)
      })
      const aborted = new Promise<typeof ABORTED>((resolve) => {
        controller.signal.addEventListener("abort", () => resolve(ABORTED), { once: true })
      })
      return (await Promise.race([run(), timeout, aborted])) as BoundedResult<T>
    } catch {
      return FAILED
    } finally {
      if (timer !== undefined) clearTimeout(timer)
      options.signal?.removeEventListener("abort", abortFromOuter)
    }
  }

  const readSnapshot = async (): Promise<SessionObservationEvidence | RecoveryEvidenceMissing> => {
    const result = await bounded(() =>
      source.observation.read(sessionID, {
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      }),
    )
    if (result === TIMEOUT) return missing("timeout", "the host observation read timed out")
    if (result === ABORTED) return missing("aborted")
    if (result === FAILED) return missing("snapshot-unknown", "the host observation read failed")
    return result
  }

  const readPermissions = async (): Promise<PermissionRound | RecoveryEvidenceMissing> => {
    const result = await bounded(() => source.permissions.list(sessionID))
    if (result === TIMEOUT) return missing("timeout", "the permission read timed out")
    if (result === ABORTED) return missing("aborted")
    if (result === FAILED) return { ok: false, pending: 0 }
    return { ok: true, pending: result.length }
  }

  const readAsks = async (): Promise<AskRound | RecoveryEvidenceMissing> => {
    const result = await bounded(() => source.asks.list())
    if (result === TIMEOUT) return missing("timeout", "the ask list read timed out")
    if (result === ABORTED) return missing("aborted")
    if (result === FAILED) return { ok: false, pending: 0, ids: [] }
    const records = result.filter((record) => record.value.askerSessionID === sessionID)
    const ids: string[] = []
    let pending = 0
    for (const record of records) {
      ids.push(record.id)
      const reply = await bounded(() => source.replies.read(record.id))
      if (reply === TIMEOUT) return missing("timeout", "a peer reply read timed out")
      if (reply === ABORTED) return missing("aborted")
      if (reply === FAILED) return missing("ask-unknown", `the reply for ${record.id} could not be read`)
      if (reply === undefined) pending += 1
    }
    return { ok: true, pending, ids: ids.sort() }
  }

  const snapshotA = await readSnapshot()
  if (isMissing(snapshotA)) return snapshotA
  const permissionsA = await readPermissions()
  if (isMissing(permissionsA)) return permissionsA
  const asksA = await readAsks()
  if (isMissing(asksA)) return asksA
  const permissionsB = await readPermissions()
  if (isMissing(permissionsB)) return permissionsB
  const asksB = await readAsks()
  if (isMissing(asksB)) return asksB
  const snapshotB = await readSnapshot()
  if (isMissing(snapshotB)) return snapshotB

  if (permissionsA.ok !== permissionsB.ok) return missing("permission-unknown")
  if (!permissionsA.ok || !permissionsB.ok) return missing("permission-unknown")
  if (permissionsA.pending > 0 || permissionsB.pending > 0) return missing("permission-pending")
  if (!asksA.ok || !asksB.ok) return missing("ask-unknown")
  if (asksA.ids.join("\0") !== asksB.ids.join("\0")) return missing("ask-set-changed")
  if (asksA.pending !== asksB.pending) return missing("ask-pending", "the ask state changed between reads")
  if (asksA.pending > 0) return missing("ask-pending")

  for (const snapshot of [snapshotA, snapshotB]) {
    if (snapshot.kind === "unavailable") return missing("snapshot-unavailable", snapshot.reason)
    if (snapshot.kind !== "available") return missing("snapshot-unknown", snapshot.reason)
  }
  if (snapshotA.kind !== "available" || snapshotB.kind !== "available") return missing("snapshot-unknown")

  if (
    snapshotA.contractVersion !== 1 ||
    snapshotB.contractVersion !== 1 ||
    snapshotA.sessionID !== sessionID ||
    snapshotB.sessionID !== sessionID
  ) {
    return missing("contract-mismatch")
  }
  if (!exact(snapshotA.coverage) || !exact(snapshotB.coverage)) return missing("coverage-not-exact")
  if (
    snapshotA.boot !== snapshotB.boot ||
    snapshotA.incarnation !== snapshotB.incarnation ||
    snapshotA.cursor.revision !== snapshotB.cursor.revision ||
    snapshotA.cursor.inbox !== snapshotB.cursor.inbox ||
    !sameInbox(snapshotA.inbox, snapshotB.inbox) ||
    snapshotA.location.directory !== snapshotB.location.directory
  ) {
    return missing("snapshot-mismatch")
  }
  if (
    !Number.isFinite(snapshotA.observedAt) ||
    !Number.isFinite(snapshotB.observedAt) ||
    snapshotA.observedAt > now() ||
    snapshotB.observedAt > now() ||
    snapshotB.observedAt < snapshotA.observedAt
  ) {
    return missing("snapshot-mismatch", "the observation time moved backwards or into the future")
  }
  if (
    snapshotA.execution.state !== "idle" ||
    snapshotB.execution.state !== "idle" ||
    snapshotA.execution.claimed ||
    snapshotB.execution.claimed ||
    !sameExecution(snapshotA.execution, snapshotB.execution)
  ) {
    return missing("execution-not-idle")
  }
  if (snapshotA.forms.length !== 0 || snapshotB.forms.length !== 0) return missing("forms-pending")
  if (snapshotA.retry !== null || snapshotB.retry !== null) return missing("retry-active")
  if (snapshotA.inbox.items.length !== 0 || snapshotB.inbox.items.length !== 0) return missing("inbox-pending")

  return {
    kind: "stable",
    sessionID,
    observedAt: snapshotB.observedAt,
    directory: snapshotB.location.directory,
    contractVersion: 1,
    boot: snapshotB.boot,
    incarnation: snapshotB.incarnation,
    revision: snapshotB.cursor.revision,
    inboxCursor: snapshotB.inbox.cursor,
    inboxOrdinal: snapshotB.inbox.ordinal,
    coverage: snapshotB.coverage,
    execution: snapshotB.execution,
  }
}

const TIMEOUT = Symbol("recovery-evidence-timeout")
const ABORTED = Symbol("recovery-evidence-aborted")
const FAILED = Symbol("recovery-evidence-failed")

function isMissing(value: unknown): value is RecoveryEvidenceMissing {
  return typeof value === "object" && value !== null && "kind" in value && value.kind === "missing"
}

type BoundedResult<T> = T | typeof TIMEOUT | typeof ABORTED | typeof FAILED

// Keep the public helper's generic result explicit for callers reading errors.
export type RecoveryEvidenceRead<T> = BoundedResult<T>
