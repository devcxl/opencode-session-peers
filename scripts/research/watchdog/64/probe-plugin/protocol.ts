/**
 * Pure wire shapes for the #64 read-only observation probe.
 *
 * The probe plugin runs inside the candidate host. It must return bounded,
 * metadata-only values to the external harness: no prompt text, no tool
 * arguments, no form answers, no credentials. These projections are therefore
 * strict allowlists, not `JSON.stringify(event)`.
 *
 * The same module is imported by the probe plugin, the harness and the pure
 * tests, so a wire-shape drift fails without starting a service.
 */

export const PROBE_RPC_ID = "session-peers.watchdog-64.probe.v1"

/** The contract this probe was written against. A different value is a hard failure. */
export const CONTRACT_VERSION = 1

export const JOURNAL_EVENT_TYPE = "session.observation.journal"

export const JOURNAL_OPS = ["enqueue", "deliver", "cancel", "delivery", "moved", "deleted"] as const
export type JournalOp = (typeof JOURNAL_OPS)[number]

export const INBOX_TYPES = ["user", "synthetic", "compaction", "move"] as const
export type InboxType = (typeof INBOX_TYPES)[number]

export const DELIVERIES = ["steer", "queue"] as const
export type Delivery = (typeof DELIVERIES)[number]

export const EXECUTION_STATES = ["idle", "starting", "running", "suspended"] as const
export type ExecutionState = (typeof EXECUTION_STATES)[number]

export const OUTCOMES = ["succeeded", "failed", "interrupted"] as const
export type Outcome = (typeof OUTCOMES)[number]

export const UNAVAILABLE_REASONS = ["session-missing", "cross-location", "unsupported"] as const
export type UnavailableReason = (typeof UNAVAILABLE_REASONS)[number]

export const BARRIERS = ["session.moved", "session.deleted"] as const
export type Barrier = (typeof BARRIERS)[number]

/** Observation `mode` the harness may ask the plugin to run. */
export const OBSERVATION_MODES = ["none", "iterate", "pre-aborted", "return-after-first"] as const
export type ObservationMode = (typeof OBSERVATION_MODES)[number]

/**
 * The metadata columns the journal tables are allowed to have. Any extra column
 * is a payload/retention regression the probe must reject.
 */
export const JOURNAL_COLUMNS = [
  "session_id",
  "ordinal",
  "seq",
  "event_id",
  "op",
  "inbox_id",
  "inbox_type",
  "delivery",
  "time_created",
] as const

export const JOURNAL_HEAD_COLUMNS = ["session_id", "ordinal", "seq", "version", "time_created"] as const

export interface Issue {
  readonly code: string
  readonly detail: string
}

export type Result<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly issue: Issue }

class ShapeError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message)
    this.name = "ShapeError"
  }
}

const shape = (path: string, expected: string): never => {
  throw new ShapeError("shape", `${path} must be ${expected}`)
}

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

function recordAt(value: unknown, path: string): Record<string, unknown> {
  if (!isRecord(value)) return shape(path, "an object")
  return value
}

function stringAt(value: unknown, path: string): string {
  if (typeof value !== "string") return shape(path, "a string")
  return value
}

function nonEmptyStringAt(value: unknown, path: string): string {
  const text = stringAt(value, path)
  if (text.length === 0) throw new ShapeError("shape", `${path} must not be empty`)
  return text
}

function intAt(value: unknown, path: string, minimum = 0): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum)
    return shape(path, `a safe integer >= ${minimum}`)
  return value
}

function boolAt(value: unknown, path: string): boolean {
  if (typeof value !== "boolean") return shape(path, "a boolean")
  return value
}

function literalAt<const Values extends readonly string[]>(
  value: unknown,
  values: Values,
  path: string,
): Values[number] {
  for (const candidate of values) if (value === candidate) return candidate
  return shape(path, values.join(" | "))
}

function arrayAt(value: unknown, path: string): readonly unknown[] {
  if (!Array.isArray(value)) return shape(path, "an array")
  return value
}

/** No payload/raw-host field may ride along on the metadata boundary. */
function assertExactKeys(source: Record<string, unknown>, allowed: readonly string[], path: string): void {
  const known = new Set(allowed)
  const unexpected = Object.keys(source).filter((key) => !known.has(key))
  if (unexpected.length > 0)
    throw new ShapeError("keys", `${path} has unexpected keys: ${unexpected.join(", ")}`)
  const missing = allowed.filter((key) => !(key in source))
  if (missing.length > 0) throw new ShapeError("keys", `${path} is missing keys: ${missing.join(", ")}`)
}

const field = (source: Record<string, unknown>, key: string) => source[key]

function project<T>(path: string, build: () => T): Result<T> {
  try {
    return { ok: true, value: build() }
  } catch (error) {
    if (error instanceof ShapeError) return { ok: false, issue: { code: error.code, detail: `${path}: ${error.message}` } }
    throw error
  }
}

/* ------------------------------------------------------------------------- */
/* Snapshot                                                                  */
/* ------------------------------------------------------------------------- */

export interface ExecutionView {
  readonly state: ExecutionState
  readonly claimed: boolean
  readonly lastBusyAt: number | null
  readonly lastIdleAt: number | null
  readonly outcome: Outcome | null
}

export interface FormWaitView {
  readonly id: string
  readonly sessionID: string
  readonly status: "pending"
}

export interface RetryView {
  readonly attempt: number
  readonly at: number
  readonly errorType: string
}

export interface InboxItemView {
  readonly id: string
  readonly type: InboxType
  readonly delivery: Delivery
}

export interface InboxView {
  readonly cursor: number
  readonly ordinal: number
  readonly items: readonly InboxItemView[]
}

export interface CursorView {
  readonly revision: number
  readonly inbox: number
}

export interface CoverageView {
  readonly execution: "exact"
  readonly forms: "exact"
  readonly retry: "exact"
  readonly inbox: "exact" | "live"
}

interface SnapshotBase {
  readonly contractVersion: 1
  readonly boot: string
  readonly incarnation: string
  readonly observedAt: number
}

export interface AvailableSnapshotView extends SnapshotBase {
  readonly available: true
  readonly location: { readonly directory: string }
  readonly sessionID: string
  readonly execution: ExecutionView
  readonly forms: readonly FormWaitView[]
  readonly retry: RetryView | null
  readonly inbox: InboxView
  readonly cursor: CursorView
  readonly coverage: CoverageView
}

export interface UnavailableSnapshotView extends SnapshotBase {
  readonly available: false
  readonly reason: UnavailableReason
}

export type SnapshotView = AvailableSnapshotView | UnavailableSnapshotView

function nullableInt(value: unknown, path: string): number | null {
  return value === null ? null : intAt(value, path)
}

function executionAt(value: unknown, path: string): ExecutionView {
  const source = recordAt(value, path)
  const outcome = field(source, "outcome")
  return {
    state: literalAt(field(source, "state"), EXECUTION_STATES, `${path}.state`),
    claimed: boolAt(field(source, "claimed"), `${path}.claimed`),
    lastBusyAt: nullableInt(field(source, "lastBusyAt"), `${path}.lastBusyAt`),
    lastIdleAt: nullableInt(field(source, "lastIdleAt"), `${path}.lastIdleAt`),
    outcome: outcome === null ? null : literalAt(outcome, OUTCOMES, `${path}.outcome`),
  }
}

function formAt(value: unknown, path: string): FormWaitView {
  const source = recordAt(value, path)
  return {
    id: nonEmptyStringAt(field(source, "id"), `${path}.id`),
    sessionID: nonEmptyStringAt(field(source, "sessionID"), `${path}.sessionID`),
    status: literalAt(field(source, "status"), ["pending"] as const, `${path}.status`),
  }
}

function retryAt(value: unknown, path: string): RetryView | null {
  if (value === null) return null
  const source = recordAt(value, path)
  return {
    attempt: intAt(field(source, "attempt"), `${path}.attempt`, 1),
    at: intAt(field(source, "at"), `${path}.at`),
    errorType: stringAt(field(source, "errorType"), `${path}.errorType`),
  }
}

function inboxItemAt(value: unknown, path: string): InboxItemView {
  const source = recordAt(value, path)
  return {
    id: nonEmptyStringAt(field(source, "id"), `${path}.id`),
    type: literalAt(field(source, "type"), INBOX_TYPES, `${path}.type`),
    delivery: literalAt(field(source, "delivery"), DELIVERIES, `${path}.delivery`),
  }
}

function inboxAt(value: unknown, path: string): InboxView {
  const source = recordAt(value, path)
  return {
    cursor: intAt(field(source, "cursor"), `${path}.cursor`),
    ordinal: intAt(field(source, "ordinal"), `${path}.ordinal`, 1),
    items: arrayAt(field(source, "items"), `${path}.items`).map((item, index) =>
      inboxItemAt(item, `${path}.items[${index}]`),
    ),
  }
}

function cursorAt(value: unknown, path: string): CursorView {
  const source = recordAt(value, path)
  return {
    revision: intAt(field(source, "revision"), `${path}.revision`),
    inbox: intAt(field(source, "inbox"), `${path}.inbox`),
  }
}

function coverageAt(value: unknown, path: string): CoverageView {
  const source = recordAt(value, path)
  return {
    execution: literalAt(field(source, "execution"), ["exact"] as const, `${path}.execution`),
    forms: literalAt(field(source, "forms"), ["exact"] as const, `${path}.forms`),
    retry: literalAt(field(source, "retry"), ["exact"] as const, `${path}.retry`),
    inbox: literalAt(field(source, "inbox"), ["exact", "live"] as const, `${path}.inbox`),
  }
}

function snapshotUnsafe(input: unknown): SnapshotView {
  const source = recordAt(input, "snapshot")
  const contractVersion = intAt(field(source, "contractVersion"), "snapshot.contractVersion")
  if (contractVersion !== CONTRACT_VERSION)
    throw new ShapeError("contract-version", `snapshot.contractVersion must be ${CONTRACT_VERSION}`)
  const base: SnapshotBase = {
    contractVersion: CONTRACT_VERSION,
    boot: stringAt(field(source, "boot"), "snapshot.boot"),
    incarnation: stringAt(field(source, "incarnation"), "snapshot.incarnation"),
    observedAt: intAt(field(source, "observedAt"), "snapshot.observedAt"),
  }
  if (!boolAt(field(source, "available"), "snapshot.available"))
    return {
      ...base,
      available: false,
      reason: literalAt(field(source, "reason"), UNAVAILABLE_REASONS, "snapshot.reason"),
    }
  const location = recordAt(field(source, "location"), "snapshot.location")
  return {
    ...base,
    available: true,
    location: { directory: nonEmptyStringAt(field(location, "directory"), "snapshot.location.directory") },
    sessionID: nonEmptyStringAt(field(source, "sessionID"), "snapshot.sessionID"),
    execution: executionAt(field(source, "execution"), "snapshot.execution"),
    forms: arrayAt(field(source, "forms"), "snapshot.forms").map((form, index) =>
      formAt(form, `snapshot.forms[${index}]`),
    ),
    retry: retryAt(field(source, "retry"), "snapshot.retry"),
    inbox: inboxAt(field(source, "inbox"), "snapshot.inbox"),
    cursor: cursorAt(field(source, "cursor"), "snapshot.cursor"),
    coverage: coverageAt(field(source, "coverage"), "snapshot.coverage"),
  }
}

export function projectSnapshot(input: unknown): Result<SnapshotView> {
  return project("snapshot", () => snapshotUnsafe(input))
}

/* ------------------------------------------------------------------------- */
/* Observation event                                                         */
/* ------------------------------------------------------------------------- */

export type EventCursorView =
  | { readonly kind: "transition"; readonly revision: number }
  | { readonly kind: "durable"; readonly seq: number }
  | { readonly kind: "barrier"; readonly event: Barrier }

export interface JournalView {
  readonly type: typeof JOURNAL_EVENT_TYPE
  readonly sessionID: string
  readonly seq: number
  readonly eventID: string
  readonly op: JournalOp
  readonly inboxID: string | null
  readonly inboxType: InboxType | null
  readonly delivery: Delivery | null
}

export interface ProbeEventView {
  readonly boot: string
  readonly incarnation: string
  readonly cursor: EventCursorView
  readonly type: string
  readonly eventID: string | null
  readonly journal: JournalView | null
}

function cursorViewAt(value: unknown): EventCursorView {
  const source = recordAt(value, "event.cursor")
  const kind = literalAt(field(source, "kind"), ["transition", "durable", "barrier"] as const, "event.cursor.kind")
  if (kind === "transition") {
    assertExactKeys(source, ["kind", "revision"], "event.cursor")
    return { kind, revision: intAt(field(source, "revision"), "event.cursor.revision") }
  }
  if (kind === "durable") {
    assertExactKeys(source, ["kind", "seq"], "event.cursor")
    return { kind, seq: intAt(field(source, "seq"), "event.cursor.seq") }
  }
  assertExactKeys(source, ["kind", "event"], "event.cursor")
  return { kind, event: literalAt(field(source, "event"), BARRIERS, "event.cursor.event") }
}

function nullableJournalDelivery(value: unknown, path: string): Delivery | null {
  return value === null ? null : literalAt(value, DELIVERIES, path)
}

function nullableJournalInboxType(value: unknown, path: string): InboxType | null {
  return value === null ? null : literalAt(value, INBOX_TYPES, path)
}

function journalViewAt(value: unknown): JournalView {
  const source = recordAt(value, "event")
  assertExactKeys(
    source,
    ["type", "sessionID", "seq", "eventID", "op", "inboxID", "inboxType", "delivery"],
    "event",
  )
  const inboxID = field(source, "inboxID")
  return {
    type: literalAt(field(source, "type"), [JOURNAL_EVENT_TYPE] as const, "event.type"),
    sessionID: nonEmptyStringAt(field(source, "sessionID"), "event.sessionID"),
    seq: intAt(field(source, "seq"), "event.seq"),
    eventID: nonEmptyStringAt(field(source, "eventID"), "event.eventID"),
    op: literalAt(field(source, "op"), JOURNAL_OPS, "event.op"),
    inboxID: inboxID === null ? null : nonEmptyStringAt(inboxID, "event.inboxID"),
    inboxType: nullableJournalInboxType(field(source, "inboxType"), "event.inboxType"),
    delivery: nullableJournalDelivery(field(source, "delivery"), "event.delivery"),
  }
}

function eventUnsafe(input: unknown): ProbeEventView {
  const source = recordAt(input, "event")
  const cursor = cursorViewAt(field(source, "cursor"))
  const event = recordAt(field(source, "event"), "event.event")
  const type = stringAt(field(event, "type"), "event.event.type")
  if (type === JOURNAL_EVENT_TYPE) {
    const journal = journalViewAt(event)
    if (journal.op === "moved" || journal.op === "deleted") {
      const expected = journal.op === "moved" ? "session.moved" : "session.deleted"
      if (cursor.kind !== "barrier" || cursor.event !== expected)
        throw new ShapeError("cursor", `journal op ${journal.op} must arrive as a ${expected} barrier`)
    } else {
      if (cursor.kind !== "durable")
        throw new ShapeError("cursor", `event.cursor must be durable for a journal event, got ${cursor.kind}`)
      if (cursor.seq !== journal.seq)
        throw new ShapeError("cursor", `event.cursor.seq ${cursor.seq} must equal journal seq ${journal.seq}`)
    }
    return {
      boot: stringAt(field(source, "boot"), "event.boot"),
      incarnation: stringAt(field(source, "incarnation"), "event.incarnation"),
      cursor,
      type,
      eventID: journal.eventID,
      journal,
    }
  }
  if (cursor.kind === "barrier" && type !== cursor.event)
    throw new ShapeError("cursor", `event.cursor.event ${cursor.event} must match event.type ${type}`)
  const id = field(event, "id")
  return {
    boot: stringAt(field(source, "boot"), "event.boot"),
    incarnation: stringAt(field(source, "incarnation"), "event.incarnation"),
    cursor,
    type,
    eventID: typeof id === "string" ? id : null,
    journal: null,
  }
}

/** Host raw boundary: only used on the event yielded by `ctx.session.observe`. */
export function projectEvent(input: unknown): Result<ProbeEventView> {
  return project("event", () => eventUnsafe(input))
}

/**
 * Plugin-to-harness metadata boundary. The probe plugin already flattened the
 * host event through `projectEvent`; re-running the raw-host reader here would
 * require `{ event: ... }` again and is a double-projection bug. This reader
 * validates the flattened allowlist and rejects any raw payload/extra key.
 */
function eventMetadataUnsafe(input: unknown): ProbeEventView {
  const source = recordAt(input, "event")
  assertExactKeys(source, ["boot", "incarnation", "cursor", "type", "eventID", "journal"], "event")
  const cursor = cursorViewAt(field(source, "cursor"))
  const type = stringAt(field(source, "type"), "event.type")
  const rawEventID = field(source, "eventID")
  const eventID = rawEventID === null ? null : nonEmptyStringAt(rawEventID, "event.eventID")
  const rawJournal = field(source, "journal")
  if (rawJournal === null) {
    if (cursor.kind === "barrier" && type !== cursor.event)
      throw new ShapeError("cursor", `event.cursor.event ${cursor.event} must match event.type ${type}`)
    return {
      boot: stringAt(field(source, "boot"), "event.boot"),
      incarnation: stringAt(field(source, "incarnation"), "event.incarnation"),
      cursor,
      type,
      eventID,
      journal: null,
    }
  }
  const journal = journalViewAt(rawJournal)
  if (journal.type !== type)
    throw new ShapeError("type", `event.type ${type} must equal journal.type ${journal.type}`)
  if (journal.eventID !== eventID)
    throw new ShapeError("event-id", `event.eventID ${eventID ?? "null"} must equal journal.eventID ${journal.eventID}`)
  if (journal.op === "moved" || journal.op === "deleted") {
    const expected = journal.op === "moved" ? "session.moved" : "session.deleted"
    if (cursor.kind !== "barrier" || cursor.event !== expected)
      throw new ShapeError("cursor", `journal op ${journal.op} must arrive as a ${expected} barrier`)
  } else {
    if (cursor.kind !== "durable")
      throw new ShapeError("cursor", `event.cursor must be durable for a journal event, got ${cursor.kind}`)
    if (cursor.seq !== journal.seq)
      throw new ShapeError("cursor", `event.cursor.seq ${cursor.seq} must equal journal seq ${journal.seq}`)
  }
  return {
    boot: stringAt(field(source, "boot"), "event.boot"),
    incarnation: stringAt(field(source, "incarnation"), "event.incarnation"),
    cursor,
    type,
    eventID,
    journal,
  }
}

export function projectEventMetadata(input: unknown): Result<ProbeEventView> {
  return project("event", () => eventMetadataUnsafe(input))
}

/* ------------------------------------------------------------------------- */
/* Probe RPC results                                                         */
/* ------------------------------------------------------------------------- */

export interface ErrorView {
  readonly tag: string
  readonly reason: string | null
}

export interface HelloView {
  readonly pluginID: string
  readonly version: string
  readonly channel: string | null
  readonly directory: string
  readonly pid: number
}

export function projectHello(input: unknown): Result<HelloView> {
  return project("hello", () => {
    const source = recordAt(input, "hello")
    const channel = field(source, "channel")
    return {
      pluginID: nonEmptyStringAt(field(source, "pluginID"), "hello.pluginID"),
      version: nonEmptyStringAt(field(source, "version"), "hello.version"),
      channel: channel === null ? null : stringAt(channel, "hello.channel"),
      directory: nonEmptyStringAt(field(source, "directory"), "hello.directory"),
      pid: intAt(field(source, "pid"), "hello.pid", 1),
    }
  })
}

export type StartView =
  | {
      readonly started: true
      readonly observationID: string
      readonly snapshot: Result<SnapshotView>
      readonly abortedBefore: boolean
    }
  | { readonly started: false; readonly observationID: string; readonly error: ErrorView }

function errorAt(value: unknown, path: string): ErrorView {
  const source = recordAt(value, path)
  const reason = field(source, "reason")
  return {
    tag: stringAt(field(source, "tag"), `${path}.tag`),
    reason: reason === null ? null : stringAt(reason, `${path}.reason`),
  }
}

export function projectStart(input: unknown): Result<StartView> {
  return project("start", () => {
    const source = recordAt(input, "start")
    const observationID = nonEmptyStringAt(field(source, "observationID"), "start.observationID")
    const started = boolAt(field(source, "started"), "start.started")
    if (!started) return { started: false, observationID, error: errorAt(field(source, "error"), "start.error") }
    const rawSnapshot = recordAt(field(source, "snapshot"), "start.snapshot")
    const ok = boolAt(field(rawSnapshot, "ok"), "start.snapshot.ok")
    const snapshot: Result<SnapshotView> = ok
      ? projectSnapshot(field(rawSnapshot, "value"))
      : {
          ok: false,
          issue: (() => {
            const issue = recordAt(field(rawSnapshot, "issue"), "start.snapshot.issue")
            return {
              code: stringAt(field(issue, "code"), "start.snapshot.issue.code"),
              detail: stringAt(field(issue, "detail"), "start.snapshot.issue.detail"),
            }
          })(),
        }
    return {
      started: true,
      observationID,
      snapshot,
      abortedBefore: boolAt(field(source, "abortedBefore"), "start.abortedBefore"),
    }
  })
}

export interface ReadView {
  readonly events: readonly ProbeEventView[]
  readonly next: number
  readonly count: number
  readonly done: boolean
  readonly closed: boolean
  readonly returned: boolean
  readonly error: ErrorView | null
}

export function projectRead(input: unknown): Result<ReadView> {
  return project("read", () => {
    const source = recordAt(input, "read")
    const error = field(source, "error")
    return {
      events: arrayAt(field(source, "events"), "read.events").map((event, index) => {
        const projected = projectEventMetadata(event)
        if (!projected.ok)
          throw new ShapeError(projected.issue.code, `read.events[${index}]: ${projected.issue.detail}`)
        return projected.value
      }),
      next: intAt(field(source, "next"), "read.next"),
      count: intAt(field(source, "count"), "read.count"),
      done: boolAt(field(source, "done"), "read.done"),
      closed: boolAt(field(source, "closed"), "read.closed"),
      returned: boolAt(field(source, "returned"), "read.returned"),
      error: error === null ? null : errorAt(error, "read.error"),
    }
  })
}

export interface CloseView {
  readonly closed: boolean
  readonly already: boolean
  readonly error: ErrorView | null
}

export function projectClose(input: unknown): Result<CloseView> {
  return project("close", () => {
    const source = recordAt(input, "close")
    const closed = boolAt(field(source, "closed"), "close.closed")
    const already = boolAt(field(source, "already"), "close.already")
    const error = field(source, "error")
    return { closed, already, error: error === null ? null : errorAt(error, "close.error") }
  })
}

/* ------------------------------------------------------------------------- */
/* Pure continuity checks                                                    */
/* ------------------------------------------------------------------------- */

export interface JournalRowView {
  readonly ordinal: number
  readonly seq: number
  readonly event_id: string
  readonly op: string
  readonly inbox_id: string | null
  readonly inbox_type: string | null
  readonly delivery: string | null
}

export interface JournalHeadView {
  readonly ordinal: number
  readonly seq: number
  readonly version: number
}

const issue = (code: string, detail: string): Issue => ({ code, detail })

/**
 * Verifies a complete journal (rows from ordinal 1) against its head. A page
 * read in the middle is not a complete journal; use `eventOrderIssue` for the
 * observed stream and this function for the harness's own DB sentinel.
 */
export function journalIntegrityIssue(
  rows: readonly JournalRowView[],
  head: JournalHeadView | null,
): Issue | null {
  let previousSeq = -1
  const eventIDs = new Set<string>()
  for (let index = 0; index < rows.length; index++) {
    const row = rows[index]!
    if (!Number.isSafeInteger(row.ordinal) || row.ordinal !== index + 1)
      return issue("ordinal", `row ${index} has ordinal ${row.ordinal}, expected ${index + 1}`)
    if (!Number.isSafeInteger(row.seq) || row.seq <= previousSeq)
      return issue("seq", `row ${row.ordinal} seq ${row.seq} is not greater than ${previousSeq}`)
    if (row.event_id.length === 0) return issue("event-id", `row ${row.ordinal} has an empty event id`)
    if (eventIDs.has(row.event_id)) return issue("event-id", `duplicate event id ${row.event_id}`)
    eventIDs.add(row.event_id)
    previousSeq = row.seq
  }
  const last = rows[rows.length - 1]
  if (last === undefined) {
    if (head === null) return null
    return issue("head", `head ordinal ${head.ordinal} exists without journal rows`)
  }
  if (head === null) return issue("head", `journal has ${rows.length} rows but no head`)
  if (head.version !== 1) return issue("head", `head version ${head.version} is not 1`)
  if (head.ordinal !== last.ordinal)
    return issue("head", `head ordinal ${head.ordinal} does not match last row ${last.ordinal}`)
  if (head.seq !== last.seq) return issue("head", `head seq ${head.seq} does not match last row ${last.seq}`)
  return null
}

/** The observed journal stream must be strictly ordered by durable seq. */
export function eventOrderIssue(events: readonly ProbeEventView[]): Issue | null {
  let previousSeq = -1
  for (const event of events) {
    const journal = event.journal
    if (journal === null) continue
    if (journal.op === "moved" || journal.op === "deleted") {
      if (event.cursor.kind !== "barrier")
        return issue("cursor", `journal op ${journal.op} arrived without a barrier cursor`)
      if (journal.seq <= previousSeq)
        return issue("seq", `journal seq ${journal.seq} is not greater than ${previousSeq}`)
      previousSeq = journal.seq
      continue
    }
    if (event.cursor.kind !== "durable")
      return issue("cursor", `journal op ${journal.op} arrived without a durable cursor`)
    if (event.cursor.seq <= previousSeq)
      return issue("seq", `journal seq ${event.cursor.seq} is not greater than ${previousSeq}`)
    previousSeq = event.cursor.seq
  }
  return null
}

/** Every observed journal event must equal its persisted row, field by field. */
export function journalRowIssue(row: JournalRowView, event: ProbeEventView): Issue | null {
  const journal = event.journal
  if (journal === null) return issue("journal", "observed event is not a journal event")
  if (row.seq !== journal.seq) return issue("seq", `row seq ${row.seq} != event seq ${journal.seq}`)
  if (row.event_id !== journal.eventID) return issue("event-id", `row event id ${row.event_id} != ${journal.eventID}`)
  if (row.op !== journal.op) return issue("op", `row op ${row.op} != ${journal.op}`)
  if (row.inbox_id !== journal.inboxID) return issue("inbox-id", `row inbox id ${row.inbox_id} != ${journal.inboxID}`)
  if (row.inbox_type !== journal.inboxType)
    return issue("inbox-type", `row inbox type ${row.inbox_type} != ${journal.inboxType}`)
  if (row.delivery !== journal.delivery) return issue("delivery", `row delivery ${row.delivery} != ${journal.delivery}`)
  return null
}

/** Rejects any journal column outside the metadata allowlist, including payload additions. */
export function metadataColumnsIssue(columns: readonly string[]): Issue | null {
  const expected: string[] = [...JOURNAL_COLUMNS].sort()
  const actual: string[] = [...new Set(columns)].sort()
  if (actual.length !== columns.length) return issue("columns", "journal table has duplicate column names")
  const unexpected = actual.filter((column) => !expected.includes(column))
  const missing = expected.filter((column) => !actual.includes(column))
  if (unexpected.length === 0 && missing.length === 0) return null
  return issue(
    "columns",
    `unexpected [${unexpected.join(", ")}], missing [${missing.join(", ")}]`,
  )
}

/** Recursively checks bounded probe output for a sentinel that must never leak. */
export function containsSentinel(value: unknown, sentinel: string, depth = 0): boolean {
  if (sentinel.length === 0) return false
  if (depth > 20) return true
  if (typeof value === "string") return value.includes(sentinel)
  if (Array.isArray(value)) return value.some((item) => containsSentinel(item, sentinel, depth + 1))
  if (isRecord(value)) {
    for (const item of Object.values(value)) if (containsSentinel(item, sentinel, depth + 1)) return true
  }
  return false
}
