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

type PermissionRound =
  | { readonly ok: true; readonly pending: number }
  | { readonly ok: false }

interface AskState {
  readonly id: string
  readonly targetSessionID: string
  readonly askerInstanceID: string
  readonly createdAt: number
  readonly expiresAt: number
  readonly status: "pending" | "replied"
  readonly replyFrom: string | null
}

type AskRound =
  | { readonly ok: true; readonly records: readonly AskState[] }
  | { readonly ok: false }

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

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
  const requestedTimeout = options.timeoutMs ?? 2_000
  const timeoutMs =
    Number.isFinite(requestedTimeout) && requestedTimeout > 0
      ? Math.min(Math.max(1, Math.trunc(requestedTimeout)), 30_000)
      : 2_000
  const missing = (reason: RecoveryEvidenceReason, detail: string | null = null): RecoveryEvidenceMissing => ({
    kind: "missing",
    reason,
    detail,
  })
  if (options.signal?.aborted === true) return missing("aborted")

  const bounded = async <T>(run: (signal: AbortSignal) => Promise<T>): Promise<BoundedResult<T>> => {
    if (options.signal?.aborted === true) return ABORTED
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    let settled = false
    let resolveResult!: (value: BoundedResult<T>) => void
    const result = new Promise<BoundedResult<T>>((resolve) => {
      resolveResult = resolve
    })
    const finish = (value: BoundedResult<T>) => {
      if (settled) return
      settled = true
      resolveResult(value)
    }
    const abortFromOuter = () => {
      finish(ABORTED)
      controller.abort()
    }
    options.signal?.addEventListener("abort", abortFromOuter, { once: true })
    timer = setTimeout(() => {
      // Resolve the timeout before aborting: the internal abort listener must
      // not turn a timeout into an outer-abort report.
      finish(TIMEOUT)
      controller.abort()
    }, timeoutMs)
    try {
      try {
        run(controller.signal).then(
          (value) => finish(value),
          () => finish(FAILED),
        )
      } catch {
        finish(FAILED)
      }
      return await result
    } finally {
      if (timer !== undefined) clearTimeout(timer)
      options.signal?.removeEventListener("abort", abortFromOuter)
    }
  }
  const readSnapshot = async (): Promise<SessionObservationEvidence | RecoveryEvidenceMissing> => {
    const result = await bounded((signal) => source.observation.read(sessionID, { signal }))
    if (result === TIMEOUT) return missing("timeout", "the host observation read timed out")
    if (result === ABORTED) return missing("aborted")
    if (result === FAILED) return missing("snapshot-unknown", "the host observation read failed")
    return result
  }

  const readPermissions = async (): Promise<PermissionRound | RecoveryEvidenceMissing> => {
    const result = await bounded(() => source.permissions.list(sessionID))
    if (result === TIMEOUT) return missing("timeout", "the permission read timed out")
    if (result === ABORTED) return missing("aborted")
    if (result === FAILED || !Array.isArray(result)) return { ok: false }
    return { ok: true, pending: result.length }
  }

  const readAsks = async (): Promise<AskRound | RecoveryEvidenceMissing> => {
    const result = await bounded(() => source.asks.list())
    if (result === TIMEOUT) return missing("timeout", "the ask list read timed out")
    if (result === ABORTED) return missing("aborted")
    if (result === FAILED || !Array.isArray(result)) return { ok: false }
    const records: AskState[] = []
    const seen = new Set<string>()
    for (const record of result) {
      if (!isRecord(record) || !isRecord(record.value)) return { ok: false }
      const id = record.id
      const value = record.value
      const askID = value.askID
      const askerSessionID = value.askerSessionID
      const targetSessionID = value.targetSessionID
      const askerInstanceID = value.askerInstanceID
      const createdAt = value.createdAt
      const expiresAt = value.expiresAt
      if (
        typeof id !== "string" ||
        id.length === 0 ||
        typeof askID !== "string" ||
        askID !== id ||
        typeof askerSessionID !== "string" ||
        askerSessionID.length === 0 ||
        typeof targetSessionID !== "string" ||
        targetSessionID.length === 0 ||
        typeof askerInstanceID !== "string" ||
        askerInstanceID.length === 0 ||
        typeof createdAt !== "number" ||
        !Number.isFinite(createdAt) ||
        typeof expiresAt !== "number" ||
        !Number.isFinite(expiresAt)
      ) {
        // Missing metadata cannot be proven foreign; it is not silently empty.
        return { ok: false }
      }
      if (askerSessionID !== sessionID) continue
      if (seen.has(id)) return { ok: false }
      seen.add(id)
      const reply = await bounded(() => source.replies.read(id))
      if (reply === TIMEOUT) return missing("timeout", "a peer reply read timed out")
      if (reply === ABORTED) return missing("aborted")
      if (reply === FAILED) return missing("ask-unknown", `the reply for ${id} could not be read`)
      if (reply === undefined) {
        records.push({
          id,
          targetSessionID,
          askerInstanceID,
          createdAt,
          expiresAt,
          status: "pending",
          replyFrom: null,
        })
        continue
      }
      if (
        !isRecord(reply) ||
        reply.askID !== id ||
        reply.fromSessionID !== targetSessionID ||
        typeof reply.fromTitle !== "string" ||
        typeof reply.text !== "string"
      ) {
        return missing("ask-unknown", `the reply identity for ${id} is invalid`)
      }
      records.push({
        id,
        targetSessionID,
        askerInstanceID,
        createdAt,
        expiresAt,
        status: "replied",
        replyFrom: targetSessionID,
      })
    }
    return { ok: true, records }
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

  if (!permissionsA.ok || !permissionsB.ok) return missing("permission-unknown")
  if (permissionsA.pending > 0 || permissionsB.pending > 0) return missing("permission-pending")
  if (!asksA.ok || !asksB.ok) return missing("ask-unknown")
  const askIds = (round: { readonly records: readonly AskState[] }): string =>
    round.records.map((record) => record.id).sort().join("\0")
  if (askIds(asksA) !== askIds(asksB)) return missing("ask-set-changed")
  const asksBByID = new Map(asksB.records.map((record) => [record.id, record]))
  for (const recordA of asksA.records) {
    const recordB = asksBByID.get(recordA.id)
    if (
      recordB === undefined ||
      recordA.targetSessionID !== recordB.targetSessionID ||
      recordA.askerInstanceID !== recordB.askerInstanceID ||
      recordA.createdAt !== recordB.createdAt ||
      recordA.expiresAt !== recordB.expiresAt ||
      recordA.status !== recordB.status ||
      recordA.replyFrom !== recordB.replyFrom
    ) {
      return missing("ask-pending", "the ask identity or state changed between reads")
    }
    if (recordA.status === "pending") return missing("ask-pending")
  }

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
