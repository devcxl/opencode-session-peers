/**
 * One typed, read-only observation evidence read.
 *
 * The installed plugin types (2.0.16) do not declare `session.observe`, even
 * though the candidate host exposes it at runtime. This module therefore owns a
 * local narrow interface and detects the method at the host boundary. It never
 * upgrades the package or imports the research probe's protocol.
 *
 * Every read opens a fresh host observation, decodes only metadata from its
 * snapshot, and closes the handle before returning. It never caches a handle or
 * snapshot, never consumes the event stream, and never calls prompt, generate,
 * interrupt, steer or a tool. The snapshot's real location is preserved; this
 * module does not know or inject the plugin instance's location.
 *
 * A timeout, a close failure, or more than one active open quarantines the port:
 * later reads fail closed instead of accumulating subscriptions. A late open is
 * kept as a real pending operation and its handle is closed when it arrives.
 */

import type { Plugin } from "@opencode/plugin"

import type { SessionID } from "../domain/types.ts"

export type ObservationExecutionState = "idle" | "starting" | "running" | "suspended"
export type ObservationOutcome = "succeeded" | "failed" | "interrupted"
export type ObservationInboxType = "user" | "synthetic" | "compaction" | "move"
export type ObservationDelivery = "steer" | "queue"
export type ObservationUnavailableReason = "session-missing" | "cross-location" | "unsupported"

export type ObservationUnknownReason =
  | "aborted"
  | "open-failed"
  | "timeout"
  | "invalid-shape"
  | "session-mismatch"
  | "empty-fence"
  | "coverage-unknown"
  | "close-failed"
  | "close-timeout"
  | "busy"
  | "quarantined"

export interface ObservationExecution {
  readonly state: ObservationExecutionState
  readonly claimed: boolean
  readonly lastBusyAt: number | null
  readonly lastIdleAt: number | null
  readonly outcome: ObservationOutcome | null
}

export interface ObservationForm {
  readonly id: string
  readonly sessionID: SessionID
  readonly status: "pending"
}

export interface ObservationRetry {
  readonly attempt: number
  readonly at: number
  readonly errorType: string
}

export interface ObservationInboxItem {
  readonly id: string
  readonly type: ObservationInboxType
  readonly delivery: ObservationDelivery
}

export interface ObservationInbox {
  /** Next durable aggregate sequence after the snapshot. */
  readonly cursor: number
  /** Next per-session journal ordinal expected by a reader. */
  readonly ordinal: number
  readonly items: readonly ObservationInboxItem[]
}

export interface ObservationCursor {
  readonly revision: number
  readonly inbox: number
}

export interface ObservationCoverage {
  readonly execution: "exact"
  readonly forms: "exact"
  readonly retry: "exact"
  readonly inbox: "exact" | "live"
}

export interface SessionObservationAvailable {
  readonly kind: "available"
  readonly contractVersion: 1
  readonly boot: string
  readonly incarnation: string
  readonly observedAt: number
  /** The session's real location as the host reported it; never filled from this instance. */
  readonly location: { readonly directory: string }
  readonly sessionID: SessionID
  readonly execution: ObservationExecution
  readonly forms: readonly ObservationForm[]
  readonly retry: ObservationRetry | null
  readonly inbox: ObservationInbox
  readonly cursor: ObservationCursor
  readonly coverage: ObservationCoverage
}

export interface SessionObservationUnavailable {
  readonly kind: "unavailable"
  readonly contractVersion: 1
  readonly boot: string
  readonly incarnation: string
  readonly observedAt: number
  readonly reason: ObservationUnavailableReason
}

export interface SessionObservationUnknown {
  readonly kind: "unknown"
  readonly reason: ObservationUnknownReason
}

export type SessionObservationEvidence =
  | SessionObservationAvailable
  | SessionObservationUnavailable
  | SessionObservationUnknown

export type ObservationQuarantine = "too-many-active" | "open-timeout" | "close-timeout" | "close-failed"

export interface SessionObservationDiagnostics {
  /** Opens still in flight plus handles still open. Zero only after their real end. */
  readonly pending: number
  readonly active: number
  readonly opens: number
  readonly closes: number
  readonly quarantined: ObservationQuarantine | null
}

export interface SessionObservationReadOptions {
  readonly signal?: AbortSignal
}

export interface SessionObservationPort {
  /** Opens one fresh observation, decodes its snapshot, and closes it before returning. */
  read(sessionID: SessionID, options?: SessionObservationReadOptions): Promise<SessionObservationEvidence>
  diagnostics(): SessionObservationDiagnostics
}

export interface ObservationTimers {
  /** Schedules one bounded callback; the returned function cancels it. */
  schedule(milliseconds: number, callback: () => void): () => void
}

export interface SessionObservationOptions {
  readonly openTimeoutMs?: number
  readonly closeTimeoutMs?: number
  /** At most this many in-flight opens/open handles may exist at once. */
  readonly maxActive?: number
  readonly timers?: ObservationTimers
}

interface ObservedHandle {
  readonly snapshot: unknown
  readonly close: () => Promise<void>
}

type ObservationMethod = (input: {
  readonly sessionID: string
  readonly signal?: AbortSignal
}) => Promise<unknown>

type Race<T> =
  | { readonly kind: "value"; readonly value: T }
  | { readonly kind: "error" }
  | { readonly kind: "timeout" }
  | { readonly kind: "aborted" }

const DEFAULT_OPEN_TIMEOUT_MS = 1_000
const DEFAULT_CLOSE_TIMEOUT_MS = 500
const DEFAULT_MAX_ACTIVE = 1

const systemTimers: ObservationTimers = {
  schedule(milliseconds, callback) {
    const timer = setTimeout(callback, milliseconds)
    return () => clearTimeout(timer)
  },
}

class DecodeError extends Error {
  constructor(readonly reason: ObservationUnknownReason) {
    super(reason)
    this.name = "ObservationDecodeError"
  }
}

const invalid = (): never => {
  throw new DecodeError("invalid-shape")
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

function recordAt(value: unknown, path: string): Record<string, unknown> {
  if (!isRecord(value)) return invalid()
  return value
}

function exactKeys(source: Record<string, unknown>, expected: readonly string[], path: string): void {
  const known = new Set(expected)
  for (const key of expected) if (!(key in source)) invalid()
  for (const key of Object.keys(source)) if (!known.has(key)) invalid()
  void path
}

function field(source: Record<string, unknown>, key: string): unknown {
  return source[key]
}

function stringAt(value: unknown, path: string): string {
  if (typeof value !== "string") return invalid()
  void path
  return value
}

function nonEmptyStringAt(value: unknown, path: string): string {
  const text = stringAt(value, path)
  if (text.length === 0) invalid()
  return text
}

function intAt(value: unknown, path: string, minimum = 0): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum) return invalid()
  void path
  return value
}

function nullableIntAt(value: unknown, path: string): number | null {
  return value === null ? null : intAt(value, path)
}

function boolAt(value: unknown, path: string): boolean {
  if (typeof value !== "boolean") return invalid()
  void path
  return value
}

function arrayAt(value: unknown, path: string): readonly unknown[] {
  if (!Array.isArray(value)) return invalid()
  void path
  return value
}

function literalAt<const Values extends readonly string[]>(
  value: unknown,
  values: Values,
  path: string,
): Values[number] {
  for (const candidate of values) if (value === candidate) return candidate
  return invalid()
}

function executionAt(value: unknown): ObservationExecution {
  const source = recordAt(value, "snapshot.execution")
  exactKeys(source, ["state", "claimed", "lastBusyAt", "lastIdleAt", "outcome"], "snapshot.execution")
  const outcome = field(source, "outcome")
  return {
    state: literalAt(field(source, "state"), ["idle", "starting", "running", "suspended"] as const, "snapshot.execution.state"),
    claimed: boolAt(field(source, "claimed"), "snapshot.execution.claimed"),
    lastBusyAt: nullableIntAt(field(source, "lastBusyAt"), "snapshot.execution.lastBusyAt"),
    lastIdleAt: nullableIntAt(field(source, "lastIdleAt"), "snapshot.execution.lastIdleAt"),
    outcome:
      outcome === null
        ? null
        : literalAt(outcome, ["succeeded", "failed", "interrupted"] as const, "snapshot.execution.outcome"),
  }
}

function formAt(value: unknown, requested: SessionID, index: number): ObservationForm {
  const source = recordAt(value, `snapshot.forms[${index}]`)
  exactKeys(source, ["id", "sessionID", "status"], `snapshot.forms[${index}]`)
  const formSessionID = nonEmptyStringAt(field(source, "sessionID"), `snapshot.forms[${index}].sessionID`)
  if (formSessionID !== requested) throw new DecodeError("session-mismatch")
  return {
    id: nonEmptyStringAt(field(source, "id"), `snapshot.forms[${index}].id`),
    sessionID: formSessionID,
    status: literalAt(field(source, "status"), ["pending"] as const, `snapshot.forms[${index}].status`),
  }
}

function retryAt(value: unknown): ObservationRetry {
  const source = recordAt(value, "snapshot.retry")
  exactKeys(source, ["attempt", "at", "errorType"], "snapshot.retry")
  return {
    attempt: intAt(field(source, "attempt"), "snapshot.retry.attempt", 1),
    at: intAt(field(source, "at"), "snapshot.retry.at"),
    errorType: nonEmptyStringAt(field(source, "errorType"), "snapshot.retry.errorType"),
  }
}

function inboxItemAt(value: unknown, index: number): ObservationInboxItem {
  const source = recordAt(value, `snapshot.inbox.items[${index}]`)
  exactKeys(source, ["id", "type", "delivery"], `snapshot.inbox.items[${index}]`)
  return {
    id: nonEmptyStringAt(field(source, "id"), `snapshot.inbox.items[${index}].id`),
    type: literalAt(
      field(source, "type"),
      ["user", "synthetic", "compaction", "move"] as const,
      `snapshot.inbox.items[${index}].type`,
    ),
    delivery: literalAt(
      field(source, "delivery"),
      ["steer", "queue"] as const,
      `snapshot.inbox.items[${index}].delivery`,
    ),
  }
}

function inboxAt(value: unknown): ObservationInbox {
  const source = recordAt(value, "snapshot.inbox")
  exactKeys(source, ["cursor", "ordinal", "items"], "snapshot.inbox")
  return {
    cursor: intAt(field(source, "cursor"), "snapshot.inbox.cursor"),
    ordinal: intAt(field(source, "ordinal"), "snapshot.inbox.ordinal", 1),
    items: arrayAt(field(source, "items"), "snapshot.inbox.items").map((item, index) =>
      inboxItemAt(item, index),
    ),
  }
}

function cursorAt(value: unknown): ObservationCursor {
  const source = recordAt(value, "snapshot.cursor")
  exactKeys(source, ["revision", "inbox"], "snapshot.cursor")
  return {
    revision: intAt(field(source, "revision"), "snapshot.cursor.revision"),
    inbox: intAt(field(source, "inbox"), "snapshot.cursor.inbox"),
  }
}

function coverageAt(value: unknown): ObservationCoverage {
  const source = recordAt(value, "snapshot.coverage")
  exactKeys(source, ["execution", "forms", "retry", "inbox"], "snapshot.coverage")
  const exact = (key: string): "exact" => {
    if (field(source, key) !== "exact") throw new DecodeError("coverage-unknown")
    return "exact"
  }
  const inbox = field(source, "inbox")
  if (inbox !== "exact" && inbox !== "live") throw new DecodeError("coverage-unknown")
  return {
    execution: exact("execution"),
    forms: exact("forms"),
    retry: exact("retry"),
    inbox,
  }
}

/** Strict allowlist: only metadata the watch layer may evaluate; no raw event. */
function decodeSnapshot(value: unknown, requested: SessionID): SessionObservationEvidence {
  const source = recordAt(value, "snapshot")
  const contractVersion = intAt(field(source, "contractVersion"), "snapshot.contractVersion")
  if (contractVersion !== 1) invalid()
  const boot = stringAt(field(source, "boot"), "snapshot.boot")
  const incarnation = stringAt(field(source, "incarnation"), "snapshot.incarnation")
  if (boot.length === 0 || incarnation.length === 0) throw new DecodeError("empty-fence")
  const observedAt = intAt(field(source, "observedAt"), "snapshot.observedAt")
  const available = boolAt(field(source, "available"), "snapshot.available")
  if (!available) {
    exactKeys(
      source,
      ["contractVersion", "boot", "incarnation", "observedAt", "available", "reason"],
      "snapshot",
    )
    return {
      kind: "unavailable",
      contractVersion: 1,
      boot,
      incarnation,
      observedAt,
      reason: literalAt(
        field(source, "reason"),
        ["session-missing", "cross-location", "unsupported"] as const,
        "snapshot.reason",
      ),
    }
  }

  exactKeys(
    source,
    [
      "contractVersion",
      "boot",
      "incarnation",
      "observedAt",
      "available",
      "location",
      "sessionID",
      "execution",
      "forms",
      "retry",
      "inbox",
      "cursor",
      "coverage",
    ],
    "snapshot",
  )

  const location = recordAt(field(source, "location"), "snapshot.location")
  exactKeys(location, ["directory"], "snapshot.location")
  const sessionID = nonEmptyStringAt(field(source, "sessionID"), "snapshot.sessionID")
  if (sessionID !== requested) throw new DecodeError("session-mismatch")
  const retryValue = field(source, "retry")
  const inbox = inboxAt(field(source, "inbox"))
  const cursor = cursorAt(field(source, "cursor"))
  if (cursor.inbox !== inbox.cursor) invalid()
  return {
    kind: "available",
    contractVersion: 1,
    boot,
    incarnation,
    observedAt,
    location: { directory: nonEmptyStringAt(field(location, "directory"), "snapshot.location.directory") },
    sessionID,
    execution: executionAt(field(source, "execution")),
    forms: arrayAt(field(source, "forms"), "snapshot.forms").map((form, index) =>
      formAt(form, requested, index),
    ),
    retry: retryValue === null ? null : retryAt(retryValue),
    inbox,
    cursor,
    coverage: coverageAt(field(source, "coverage")),
  }
}

function observationMethod(session: Plugin.Context["session"]): ObservationMethod | undefined {
  const candidate = (session as unknown as { readonly observe?: unknown }).observe
  if (typeof candidate !== "function") return undefined
  return (input) =>
    (candidate as (this: unknown, input: { readonly sessionID: string; readonly signal?: AbortSignal }) => Promise<unknown>).call(
      session,
      input,
    )
}

function narrowHandle(value: unknown): ObservedHandle | undefined {
  if (!isRecord(value)) return undefined
  let close: unknown
  try {
    close = value["close"]
  } catch {
    return undefined
  }
  if (typeof close !== "function") return undefined
  let snapshot: unknown
  try {
    snapshot = value["snapshot"]
  } catch {
    snapshot = undefined
  }
  return {
    snapshot,
    close: async () => {
      await close.call(value)
    },
  }
}

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true
}

function positive(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isSafeInteger(value) && value > 0 ? value : fallback
}

function unknown(reason: ObservationUnknownReason): SessionObservationUnknown {
  return { kind: "unknown", reason }
}

function safeReason(error: unknown): ObservationUnknownReason {
  return error instanceof DecodeError ? error.reason : "invalid-shape"
}

export function sessionObservation(
  session: Plugin.Context["session"],
  options: SessionObservationOptions = {},
): SessionObservationPort | undefined {
  const observe = observationMethod(session)
  if (observe === undefined) return undefined

  const timers = options.timers ?? systemTimers
  const openTimeoutMs = positive(options.openTimeoutMs, DEFAULT_OPEN_TIMEOUT_MS)
  const closeTimeoutMs = positive(options.closeTimeoutMs, DEFAULT_CLOSE_TIMEOUT_MS)
  const maxActive = positive(options.maxActive, DEFAULT_MAX_ACTIVE)

  let opening = 0
  let active = 0
  let opens = 0
  let closes = 0
  let quarantined: ObservationQuarantine | null = null

  const quarantine = (reason: ObservationQuarantine): void => {
    quarantined ??= reason
  }

  const timeout = (promise: Promise<void>, milliseconds: number): Promise<Race<void>> =>
    new Promise((resolve) => {
      let done = false
      let cancel = () => {}
      const finish = (result: Race<void>): void => {
        if (done) return
        done = true
        cancel()
        resolve(result)
      }
      cancel = timers.schedule(milliseconds, () => finish({ kind: "timeout" }))
      promise.then(
        () => finish({ kind: "value", value: undefined }),
        () => finish({ kind: "error" }),
      )
    })

  const raceOpen = (promise: Promise<unknown>, signal?: AbortSignal): Promise<Race<unknown>> =>
    new Promise((resolve) => {
      let done = false
      let cancel = () => {}
      const onAbort = (): void => finish({ kind: "aborted" })
      const finish = (result: Race<unknown>): void => {
        if (done) return
        done = true
        cancel()
        signal?.removeEventListener("abort", onAbort)
        resolve(result)
      }
      if (signal?.aborted === true) {
        finish({ kind: "aborted" })
        return
      }
      cancel = timers.schedule(openTimeoutMs, () => finish({ kind: "timeout" }))
      signal?.addEventListener("abort", onAbort, { once: true })
      promise.then(
        (value) => finish({ kind: "value", value }),
        () => finish({ kind: "error" }),
      )
    })

  const closeHandle = async (handle: ObservedHandle): Promise<{ ok: true } | { ok: false; reason: "close-failed" | "close-timeout" }> => {
    let closing: Promise<void>
    try {
      closing = Promise.resolve(handle.close())
    } catch {
      active -= 1
      closes += 1
      quarantine("close-failed")
      return { ok: false, reason: "close-failed" }
    }
    const raced = await timeout(Promise.resolve(closing), closeTimeoutMs)
    if (raced.kind === "timeout") {
      quarantine("close-timeout")
      closing.then(
        () => {
          active -= 1
          closes += 1
        },
        () => {
          active -= 1
          closes += 1
          quarantine("close-failed")
        },
      )
      return { ok: false, reason: "close-timeout" }
    }
    active -= 1
    closes += 1
    if (raced.kind === "error") {
      quarantine("close-failed")
      return { ok: false, reason: "close-failed" }
    }
    return { ok: true }
  }

  const closeLate = (promise: Promise<unknown>): void => {
    promise.then(
      (value) => {
        opening -= 1
        const handle = narrowHandle(value)
        if (handle === undefined) return
        opens += 1
        active += 1
        void closeHandle(handle)
      },
      () => {
        opening -= 1
      },
    )
  }

  return {
    async read(sessionID, readOptions = {}) {
      if (quarantined !== null) return unknown("quarantined")
      const signal = readOptions.signal
      if (isAborted(signal)) return unknown("aborted")
      if (opening + active >= maxActive) {
        quarantine("too-many-active")
        return unknown("busy")
      }

      opening += 1
      let openingPromise: Promise<unknown>
      try {
        openingPromise = Promise.resolve(observe({ sessionID, signal }))
      } catch {
        opening -= 1
        return unknown("open-failed")
      }

      const raced = await raceOpen(openingPromise, signal)
      if (raced.kind === "timeout") {
        quarantine("open-timeout")
        closeLate(openingPromise)
        return unknown("timeout")
      }
      if (raced.kind === "aborted") {
        closeLate(openingPromise)
        return unknown("aborted")
      }
      opening -= 1
      if (raced.kind === "error") return unknown("open-failed")
      const handle = narrowHandle(raced.value)
      if (handle === undefined) return unknown("invalid-shape")

      opens += 1
      active += 1
      let evidence: SessionObservationEvidence
      try {
        evidence = decodeSnapshot(handle.snapshot, sessionID)
      } catch (error) {
        evidence = unknown(safeReason(error))
      }
      const closed = await closeHandle(handle)
      if (!closed.ok) return unknown(closed.reason)
      return isAborted(signal) ? unknown("aborted") : evidence
    },

    diagnostics() {
      return {
        pending: opening + active,
        active,
        opens,
        closes,
        quarantined,
      }
    },
  }
}
