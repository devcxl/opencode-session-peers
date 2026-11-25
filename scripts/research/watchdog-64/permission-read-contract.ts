/**
 * Safe local contract for the candidate `observePermissions` API.
 *
 * The installed plugin types do not know this API. These decoders accept only
 * the named metadata fields from the candidate schema and never copy a raw
 * event, action, resource, message, nonce or arbitrary host object.
 */

const WAIT_KEY = /^[0-9a-f]{32}$/u

export const PERMISSION_READ_CONTRACT_VERSION = 1 as const

export interface SafeOpen {
  readonly waitKey: string
  readonly openedAt: number
  readonly owner: "current" | "other"
}

export interface SafePermission {
  /** Next per-Session journal ordinal expected by a reader. */
  readonly cursor: number
  readonly state: "pending" | "unknown"
  readonly open: readonly SafeOpen[]
  readonly coverage: {
    readonly snapshot: "shared-database"
    readonly stream: "process" | "none"
    readonly unrecordedWriters: "unknown"
  }
}

export type SafeSnapshot =
  | {
      readonly kind: "available"
      readonly contractVersion: 1
      readonly boot: string
      readonly incarnation: string
      readonly observedAt: number
      readonly directory: string
      readonly sessionID: string
      readonly revision: number
      readonly permission: SafePermission
    }
  | {
      readonly kind: "unavailable"
      readonly contractVersion: 1
      readonly boot: string
      readonly incarnation: string
      readonly observedAt: number
      readonly reason: "session-missing" | "cross-location" | "unsupported"
    }
  | { readonly kind: "garbled"; readonly reason: string }

export type SafeEvent =
  | {
      readonly kind: "journal"
      readonly boot: string
      readonly incarnation: string
      readonly sessionID: string
      readonly ordinal: number
      readonly op: "open" | "close"
      readonly waitKey: string
      readonly at: number
    }
  | {
      readonly kind: "barrier"
      readonly boot: string
      readonly incarnation: string
      readonly event: "session.deleted" | "session.moved"
    }
  | { readonly kind: "garbled"; readonly reason: string }

export type SafeStreamFailure =
  | { readonly kind: "overflow"; readonly limit: number | null }
  | { readonly kind: "ended"; readonly reason: string }
  | { readonly kind: "error"; readonly tag: string }

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const text = (value: unknown): string | null =>
  typeof value === "string" && value.length > 0 ? value : null

const integer = (value: unknown, minimum = 0): number | null =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= minimum ? value : null

export function isWaitKey(value: unknown): value is string {
  return typeof value === "string" && WAIT_KEY.test(value)
}

/** Decode the snapshot into a new object; any unstated shape is `garbled`. */
export function decodePermissionSnapshot(value: unknown): SafeSnapshot {
  const garbled = (reason: string): SafeSnapshot => ({ kind: "garbled", reason })
  if (!isRecord(value)) return garbled("snapshot is not an object")
  const contractVersion = integer(value["contractVersion"])
  if (contractVersion !== PERMISSION_READ_CONTRACT_VERSION) return garbled("unsupported contract version")
  const boot = text(value["boot"])
  const incarnation = text(value["incarnation"])
  const observedAt = integer(value["observedAt"])
  if (boot === null || incarnation === null || observedAt === null) return garbled("missing snapshot fence")

  if (value["available"] === false) {
    const reason = value["reason"]
    if (reason !== "session-missing" && reason !== "cross-location" && reason !== "unsupported") {
      return garbled("unknown unavailable reason")
    }
    return {
      kind: "unavailable",
      contractVersion: 1,
      boot,
      incarnation,
      observedAt,
      reason,
    }
  }
  if (value["available"] !== true) return garbled("missing availability")

  const location = value["location"]
  const directory = isRecord(location) ? text(location["directory"]) : null
  const sessionID = text(value["sessionID"])
  const revision = integer(value["revision"])
  if (directory === null || sessionID === null || revision === null) return garbled("missing session identity")
  const permissionRaw = value["permission"]
  if (!isRecord(permissionRaw)) return garbled("missing permission view")
  const cursor = integer(permissionRaw["cursor"], 1)
  if (cursor === null) return garbled("invalid cursor")
  const state = permissionRaw["state"]
  if (state !== "pending" && state !== "unknown") return garbled("invalid state")
  const coverageRaw = permissionRaw["coverage"]
  if (!isRecord(coverageRaw)) return garbled("missing coverage")
  const snapshotCoverage = coverageRaw["snapshot"]
  const streamCoverage = coverageRaw["stream"]
  const writerCoverage = coverageRaw["unrecordedWriters"]
  if (snapshotCoverage !== "shared-database") return garbled("unsupported snapshot coverage")
  if (streamCoverage !== "process" && streamCoverage !== "none") return garbled("unsupported stream coverage")
  if (writerCoverage !== "unknown") return garbled("unexpected writer coverage")
  const coverage = {
    snapshot: "shared-database" as const,
    stream: streamCoverage as "process" | "none",
    unrecordedWriters: "unknown" as const,
  }

  const openRaw = permissionRaw["open"]
  if (!Array.isArray(openRaw)) return garbled("missing open rows")
  const open: SafeOpen[] = []
  const keys = new Set<string>()
  for (const item of openRaw) {
    if (!isRecord(item)) return garbled("invalid open row")
    const waitKey = item["waitKey"]
    const openedAt = integer(item["openedAt"])
    const owner = item["owner"]
    if (!isWaitKey(waitKey) || openedAt === null || (owner !== "current" && owner !== "other")) {
      return garbled("invalid open row fields")
    }
    if (keys.has(waitKey)) return garbled("duplicate open wait key")
    keys.add(waitKey)
    open.push({ waitKey, openedAt, owner })
  }
  if ((state === "pending") !== (open.length > 0)) return garbled("state does not match open rows")
  return {
    kind: "available",
    contractVersion: 1,
    boot,
    incarnation,
    observedAt,
    directory,
    sessionID,
    revision,
    permission: { cursor, state, open, coverage },
  }
}

/** Decode one stream event; only journal metadata or a barrier name leaves this function. */
export function decodePermissionEvent(value: unknown): SafeEvent {
  const garbled = (reason: string): SafeEvent => ({ kind: "garbled", reason })
  if (!isRecord(value)) return garbled("event is not an object")
  const boot = text(value["boot"])
  const incarnation = text(value["incarnation"])
  if (boot === null || incarnation === null) return garbled("missing event fence")
  const cursor = value["cursor"]
  if (!isRecord(cursor)) return garbled("missing event cursor")
  if (cursor["kind"] === "barrier") {
    const event = cursor["event"]
    if (event !== "session.deleted" && event !== "session.moved") return garbled("unknown barrier")
    return { kind: "barrier", boot, incarnation, event }
  }
  if (cursor["kind"] !== "permission") return garbled("unknown cursor kind")
  const ordinal = integer(cursor["ordinal"], 1)
  if (ordinal === null) return garbled("invalid event ordinal")
  const event = value["event"]
  if (!isRecord(event)) return garbled("missing journal event")
  if (event["type"] !== "session.permission.journal") return garbled("unknown journal event type")
  const sessionID = text(event["sessionID"])
  const op = event["op"]
  const waitKey = event["waitKey"]
  const at = integer(event["at"])
  if (
    sessionID === null ||
    (op !== "open" && op !== "close") ||
    !isWaitKey(waitKey) ||
    at === null ||
    integer(event["ordinal"], 1) !== ordinal
  ) {
    return garbled("invalid journal event fields")
  }
  return { kind: "journal", boot, incarnation, sessionID, ordinal, op, waitKey, at }
}

const SAFE_ENDED_REASONS = new Set([
  "journal head missing",
  "journal head version mismatch",
  "journal continuity gap",
  "invalid journal metadata",
  "journal ordinal gap",
  "duplicate wait open",
  "close without open",
  "wait owner mismatch",
  "journal reader ended",
])

/**
 * Classify a thrown stream failure without copying a raw message, reason, tag or
 * payload. Unknown tags/names become the fixed `unknown` code.
 */
export function decodeStreamFailure(error: unknown): SafeStreamFailure {
  const record = isRecord(error) ? error : {}
  const exactTags = [
    typeof error === "object" && error !== null ? (error as { _tag?: unknown })._tag : undefined,
    typeof error === "object" && error !== null ? (error as { name?: unknown }).name : undefined,
    typeof error === "object" && error !== null
      ? (error as { constructor?: { name?: unknown } }).constructor?.name
      : undefined,
  ].filter((value): value is string => typeof value === "string")
  const overflow =
    exactTags.includes("SessionPermissionObservation.OverflowError") || exactTags.includes("OverflowError")
  if (overflow) {
    const limit = integer(record["limit"])
    return { kind: "overflow", limit }
  }
  const ended =
    exactTags.includes("SessionPermissionObservation.EndedError") || exactTags.includes("EndedError")
  if (ended) {
    // Never copy an arbitrary error.reason. Only the host's fixed journal codes
    // are retained; anything else becomes a fixed local code.
    const raw = typeof record["reason"] === "string" ? record["reason"] : ""
    const known = SAFE_ENDED_REASONS.has(raw) ? raw : "journal-ended"
    return { kind: "ended", reason: known }
  }
  return { kind: "error", tag: "unknown" }
}

export function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { [Symbol.asyncIterator]?: unknown })[Symbol.asyncIterator] === "function"
  )
}
