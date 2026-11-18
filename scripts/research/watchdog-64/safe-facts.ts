/**
 * Pure allowlist capture for the W1 recovery diagnostics.
 *
 * The runner must keep the real refusal reason when `recovery.prepare` is
 * false. The private RPC response is JSON-shaped, so this module re-reads only
 * named scalar fields and builds brand-new objects. A value it does not name
 * cannot reach the report: no raw RPC input/output, no challenge, terms, goal,
 * business text, credentials or raw host error is copied.
 *
 * Snapshot summaries are per-call instrumentation only. They describe the
 * actual S1 snapshot metadata for the two current reads; they are never cached
 * as a baseline and never replace the real decoder result.
 */

export interface SafeRuntimeFacts {
  readonly appName: string
  readonly appVersion: string
  readonly platform: string
  readonly arch: string
}

export interface SafeReadCounts {
  readonly snapshots: number
  readonly permissions: number
  readonly asks: number
  readonly replies: number
}

export interface SafeFailureFacts {
  readonly code: string
  readonly reason: string
}

export interface SafeEvidenceFacts {
  readonly kind: "stable" | "missing" | "invalid"
  readonly reason: string | null
  readonly sessionID: string | null
  readonly directory: string | null
  readonly contractVersion: number | null
  readonly boot: string | null
  readonly incarnation: string | null
  readonly revision: number | null
  readonly inboxCursor: number | null
  readonly inboxOrdinal: number | null
  readonly observedAt: number | null
  readonly executionState: string | null
  readonly coverage: string | null
  readonly formsCount: number | null
  readonly retryPresent: boolean
  readonly inboxCount: number | null
}

export interface SafeSnapshotSummary {
  readonly kind: "available" | "unavailable" | "unknown" | "invalid"
  readonly reason: string | null
  readonly requestedSessionID: string | null
  readonly sessionID: string | null
  readonly directory: string | null
  readonly contractVersion: number | null
  readonly boot: string | null
  readonly incarnation: string | null
  readonly revision: number | null
  readonly inboxCursor: number | null
  readonly inboxOrdinal: number | null
  readonly observedAt: number | null
  readonly execution: {
    readonly state: string | null
    readonly claimed: boolean | null
    readonly lastBusyAt: number | null
    readonly lastIdleAt: number | null
    readonly outcome: string | null
  } | null
  readonly coverage: {
    readonly execution: string | null
    readonly forms: string | null
    readonly retry: string | null
    readonly inbox: string | null
  } | null
  readonly formsCount: number | null
  readonly retryPresent: boolean | null
  readonly inboxCount: number | null
}

export interface RecoveryFacts {
  readonly ok: boolean
  readonly failure: SafeFailureFacts | null
  /** The gate's required-evidence text, when the payload carries one. */
  readonly missingEvidence: string | null
  /** The collector's typed missing reason, when it actually returned missing. */
  readonly evidenceMissing: string | null
  readonly evidence: SafeEvidenceFacts | null
  /** False means the candidate evidence factory produced no port for this runtime. */
  readonly portAvailable: boolean
  readonly reads: SafeReadCounts
  readonly runtime: SafeRuntimeFacts | null
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const text = (value: unknown): string | null =>
  typeof value === "string" && value.length > 0 ? value : null

const integer = (value: unknown): number | null =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null

const timestamp = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null

const flag = (value: unknown): boolean | null => (typeof value === "boolean" ? value : null)

const field = (source: Record<string, unknown>, key: string): unknown => source[key]

const recordField = (source: Record<string, unknown>, key: string): Record<string, unknown> | null => {
  const value = field(source, key)
  return isRecord(value) ? value : null
}

export function captureRuntimeFacts(value: unknown): SafeRuntimeFacts | null {
  if (!isRecord(value)) return null
  const appName = text(field(value, "appName"))
  const appVersion = text(field(value, "appVersion"))
  const platform = text(field(value, "platform"))
  const arch = text(field(value, "arch"))
  if (appName === null || appVersion === null || platform === null || arch === null) return null
  return { appName, appVersion, platform, arch }
}

export function captureReadCounts(value: unknown): SafeReadCounts {
  const counts = isRecord(value) ? value : {}
  return {
    snapshots: integer(field(counts, "snapshots")) ?? 0,
    permissions: integer(field(counts, "permissions")) ?? 0,
    asks: integer(field(counts, "asks")) ?? 0,
    replies: integer(field(counts, "replies")) ?? 0,
  }
}

function captureFailure(value: unknown): SafeFailureFacts | null {
  if (!isRecord(value)) return null
  const code = text(field(value, "code"))
  const reason = text(field(value, "reason"))
  if (code === null) return null
  return { code, reason: reason ?? "" }
}

function captureEvidence(value: unknown): SafeEvidenceFacts | null {
  if (!isRecord(value)) return null
  const kindValue = field(value, "kind")
  const kind = kindValue === "stable" || kindValue === "missing" ? kindValue : "invalid"
  const coverage = recordField(value, "coverage")
  const execution = recordField(value, "execution")
  const forms = field(value, "forms")
  const inbox = recordField(value, "inbox")
  const retry = field(value, "retry")
  return {
    kind,
    reason: text(field(value, "reason")),
    sessionID: text(field(value, "sessionID")),
    directory: text(field(value, "directory")),
    contractVersion: integer(field(value, "contractVersion")),
    boot: text(field(value, "boot")),
    incarnation: text(field(value, "incarnation")),
    revision: integer(field(value, "revision")),
    inboxCursor: integer(field(value, "inboxCursor")),
    inboxOrdinal: integer(field(value, "inboxOrdinal")),
    observedAt: timestamp(field(value, "observedAt")),
    executionState: execution === null ? text(field(value, "executionState")) : text(field(execution, "state")),
    coverage: coverage === null ? text(field(value, "coverage")) : text(field(coverage, "inbox")),
    formsCount: Array.isArray(forms) ? forms.length : null,
    retryPresent: retry !== null && retry !== undefined,
    inboxCount: inbox === null ? null : Array.isArray(field(inbox, "items")) ? (field(inbox, "items") as unknown[]).length : null,
  }
}

/**
 * Read only the named metadata from one actual `session.observe` result.
 * Unknown or unavailable snapshots keep their typed reason and carry no
 * invented location, session or execution facts.
 */
export function captureSnapshotSummary(value: unknown, requestedSessionID?: string): SafeSnapshotSummary {
  const requested = text(requestedSessionID) ?? (isRecord(value) ? text(field(value, "requestedSessionID")) : null)
  if (!isRecord(value)) {
    return {
      kind: "invalid",
      reason: null,
      requestedSessionID: requested,
      sessionID: null,
      directory: null,
      contractVersion: null,
      boot: null,
      incarnation: null,
      revision: null,
      inboxCursor: null,
      inboxOrdinal: null,
      observedAt: null,
      execution: null,
      coverage: null,
      formsCount: null,
      retryPresent: null,
      inboxCount: null,
    }
  }
  const kindValue = field(value, "kind")
  const kind =
    kindValue === "available" || kindValue === "unavailable" || kindValue === "unknown" ? kindValue : "invalid"
  const location = recordField(value, "location")
  const execution = recordField(value, "execution")
  const coverage = recordField(value, "coverage")
  const inbox = recordField(value, "inbox")
  const cursor = recordField(value, "cursor")
  const forms = field(value, "forms")
  const retry = field(value, "retry")
  const locationDirectory = location === null ? null : text(field(location, "directory"))
  const inboxItems = inbox === null ? undefined : field(inbox, "items")
  return {
    kind,
    reason: text(field(value, "reason")),
    requestedSessionID: requested,
    sessionID: text(field(value, "sessionID")),
    directory: text(field(value, "directory")) ?? locationDirectory,
    contractVersion: integer(field(value, "contractVersion")),
    boot: text(field(value, "boot")),
    incarnation: text(field(value, "incarnation")),
    revision: integer(field(value, "revision")) ?? (cursor === null ? null : integer(field(cursor, "revision"))),
    inboxCursor: integer(field(value, "inboxCursor")) ?? (inbox === null ? null : integer(field(inbox, "cursor"))),
    inboxOrdinal: integer(field(value, "inboxOrdinal")) ?? (inbox === null ? null : integer(field(inbox, "ordinal"))),
    observedAt: timestamp(field(value, "observedAt")),
    execution:
      execution === null
        ? null
        : {
            state: text(field(execution, "state")),
            claimed: flag(field(execution, "claimed")),
            lastBusyAt: timestamp(field(execution, "lastBusyAt")),
            lastIdleAt: timestamp(field(execution, "lastIdleAt")),
            outcome: text(field(execution, "outcome")),
          },
    coverage:
      coverage === null
        ? null
        : {
            execution: text(field(coverage, "execution")),
            forms: text(field(coverage, "forms")),
            retry: text(field(coverage, "retry")),
            inbox: text(field(coverage, "inbox")),
          },
    formsCount: Array.isArray(forms) ? forms.length : integer(field(value, "formsCount")),
    retryPresent: retry !== undefined ? retry !== null : flag(field(value, "retryPresent")),
    inboxCount: Array.isArray(inboxItems) ? inboxItems.length : integer(field(value, "inboxCount")),
  }
}

/** At most two current reads, and never a baseline: the collector owns stability. */
export function captureSnapshotSummaries(value: unknown): readonly SafeSnapshotSummary[] {
  if (!Array.isArray(value)) return []
  const summaries: SafeSnapshotSummary[] = []
  for (const entry of value) {
    if (summaries.length >= 2) break
    summaries.push(captureSnapshotSummary(entry))
  }
  return summaries
}

/**
 * The single facts builder the runner and the tests share. It records the
 * refusal before any challenge check, so a null nonce cannot hide the gate.
 */
export function captureRecoveryFacts(input: {
  readonly payload: unknown
  readonly evidence: unknown
  readonly evidenceMissing: unknown
  readonly portAvailable: unknown
  readonly reads: unknown
  readonly runtime: unknown
}): RecoveryFacts {
  const payload = isRecord(input.payload) ? input.payload : null
  return {
    ok: payload !== null && field(payload, "ok") === true,
    failure: captureFailure(payload === null ? null : field(payload, "failure")),
    missingEvidence: payload === null ? null : text(field(payload, "missingEvidence")),
    evidenceMissing: text(input.evidenceMissing),
    evidence: captureEvidence(input.evidence),
    portAvailable: input.portAvailable === true,
    reads: captureReadCounts(input.reads),
    runtime: captureRuntimeFacts(input.runtime),
  }
}

/** Snapshot metadata is reported only when it can discriminate a mismatch. */
export function snapshotMismatchSuspected(facts: RecoveryFacts): boolean {
  const reason = facts.evidence?.reason ?? facts.evidenceMissing ?? facts.missingEvidence
  return typeof reason === "string" && reason.startsWith("snapshot")
}
