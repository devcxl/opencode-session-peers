/**
 * Private W8 research plugin for the candidate `ctx.session.observePermissions`
 * API. It is not a production entry: it exposes a private RPC with safe
 * snapshot/event projections, an in-memory handle registry and bounded cleanup.
 *
 * It never prompts, generates, grants, corrects, reads credentials or logs
 * messages/resources/nonces. Only safe allowlisted fields leave this plugin.
 */

import { randomUUID } from "node:crypto"

import type { Plugin } from "@opencode/plugin"

import {
  decodePermissionEvent,
  decodePermissionSnapshot,
  decodeStreamFailure,
  isAsyncIterable,
  type SafeEvent,
  type SafeSnapshot,
  type SafeStreamFailure,
} from "./permission-read-contract.ts"

export const PERMISSION_READ_RPC_ID = "session-peers.watchdog-64.permission-read.v1"

const DEFAULT_BUFFER_LIMIT = 64
const MAX_BUFFER_LIMIT = 256
const DEFAULT_OPEN_TIMEOUT_MS = 2_000
const DEFAULT_CLOSE_TIMEOUT_MS = 2_000
const MAX_HANDLES = 2

interface PermissionObservationHandle {
  readonly snapshot: unknown
  readonly events: AsyncIterable<unknown>
  readonly close: () => Promise<void>
}

interface PermissionObservationSession {
  observePermissions?: (input: {
    readonly sessionID: string
    readonly signal?: AbortSignal
  }) => Promise<PermissionObservationHandle>
}

type HandleStatus = "watching" | "closing" | "ended" | "overflow" | "error" | "closed" | "close-timeout"

interface HandleRecord {
  readonly id: string
  readonly sessionID: string
  readonly snapshot: SafeSnapshot
  readonly events: SafeEvent[]
  readonly controller: AbortController
  readonly handle: PermissionObservationHandle
  readonly iterator: AsyncIterator<unknown>
  status: HandleStatus
  failure: SafeStreamFailure | null
  closeConfirmed: boolean | null
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

function boundedInteger(value: unknown, fallback: number, minimum: number, maximum: number): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= minimum && value <= maximum
    ? value
    : fallback
}

function inputRecord(value: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (value === undefined) return {}
  if (!isRecord(value)) throw new Error("input must be an object")
  const known = new Set(allowed)
  for (const key of Object.keys(value)) if (!known.has(key)) throw new Error("unexpected input key")
  return value
}

function requiredString(source: Record<string, unknown>, key: string): string {
  const value = source[key]
  if (typeof value !== "string" || value.length === 0) throw new Error(`${key} must be a non-empty string`)
  return value
}

async function settleWithin(promise: Promise<unknown>, timeoutMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), Math.max(1, Math.trunc(timeoutMs)))
  })
  try {
    return await Promise.race([promise.then(() => true).catch(() => false), timeout])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

export async function setupPermissionRead(context: Plugin.Context): Promise<() => Promise<void>> {
  const options = isRecord(context.options) ? context.options : {}
  const bufferLimit = boundedInteger(options["bufferLimit"], DEFAULT_BUFFER_LIMIT, 4, MAX_BUFFER_LIMIT)
  const openTimeoutMs = boundedInteger(options["openTimeoutMs"], DEFAULT_OPEN_TIMEOUT_MS, 20, 10_000)
  const closeTimeoutMs = boundedInteger(options["closeTimeoutMs"], DEFAULT_CLOSE_TIMEOUT_MS, 20, 10_000)
  const locationDirectory =
    typeof context.location?.directory === "string" ? context.location.directory : ""
  const session = context.session as unknown as PermissionObservationSession
  const portAvailable = typeof session.observePermissions === "function"
  const handles = new Map<string, HandleRecord>()
  let inFlight = 0
  let closing = false

  const closeHandle = async (record: HandleRecord): Promise<boolean> => {
    record.controller.abort()
    if (typeof record.iterator.return === "function") {
      void Promise.resolve()
        .then(() => record.iterator.return!())
        .catch(() => undefined)
    }
    const closed = await settleWithin(
      Promise.resolve().then(() => record.handle.close()),
      closeTimeoutMs,
    )
    record.closeConfirmed = closed
    return closed
  }

  const closeAfterPump = (record: HandleRecord): void => {
    void closeHandle(record).catch(() => {
      record.closeConfirmed = false
    })
  }

  const pump = (record: HandleRecord): void => {
    void (async () => {
      try {
        for (;;) {
          const next = await record.iterator.next()
          if (record.status !== "watching") return
          if (next.done === true) {
            record.status = "ended"
            closeAfterPump(record)
            return
          }
          if (record.events.length >= bufferLimit) {
            record.status = "overflow"
            closeAfterPump(record)
            return
          }
          record.events.push(decodePermissionEvent(next.value))
          if (record.events.length >= bufferLimit) {
            record.status = "overflow"
            closeAfterPump(record)
            return
          }
        }
      } catch (error) {
        record.failure = decodeStreamFailure(error)
        record.status = record.failure.kind === "overflow" ? "overflow" : "error"
        closeAfterPump(record)
      }
    })()
  }

  const definition = {
    id: PERMISSION_READ_RPC_ID,
    methods: {
      hello: { input: { type: "object", additionalProperties: true }, output: { type: "object", additionalProperties: true } },
      open: { input: { type: "object", additionalProperties: true }, output: { type: "object", additionalProperties: true } },
      drain: { input: { type: "object", additionalProperties: true }, output: { type: "object", additionalProperties: true } },
      close: { input: { type: "object", additionalProperties: true }, output: { type: "object", additionalProperties: true } },
    },
    events: {},
  } as const

  const handlers: {
    hello(input: unknown): Promise<unknown>
    open(input: unknown): Promise<unknown>
    drain(input: unknown): Promise<unknown>
    close(input: unknown): Promise<unknown>
  } = {
    async hello(input: unknown) {
      try {
        inputRecord(input, [])
        return {
          ok: true,
          rpcID: PERMISSION_READ_RPC_ID,
          contractVersion: 1,
          portAvailable,
          limits: { bufferLimit, openTimeoutMs, closeTimeoutMs, maxHandles: MAX_HANDLES },
        }
      } catch {
        return { ok: false, reason: "invalid-input" }
      }
    },

    async open(input: unknown) {
      let releaseSlot: (() => void) | null = null
      try {
        const source = inputRecord(input, ["sessionID"])
        const sessionID = requiredString(source, "sessionID")
        if (!portAvailable) return { ok: false, blocked: "unsupported", snapshot: null }
        if (closing) return { ok: false, blocked: "closing", snapshot: null }
        if (handles.size + inFlight >= MAX_HANDLES) {
          return { ok: false, blocked: "too-many-handles", snapshot: null }
        }
        // Reserve the bounded slot synchronously before the first await. Three
        // concurrent calls cannot all pass the limit.
        inFlight += 1
        let slotHeld = true
        releaseSlot = () => {
          if (!slotHeld) return
          slotHeld = false
          inFlight -= 1
        }

        const controller = new AbortController()
        let timedOut = false
        const opening = Promise.resolve().then(() =>
          session.observePermissions!({ sessionID, signal: controller.signal }),
        )
        const closeLate = (late: PermissionObservationHandle | null | undefined): void => {
          if (late === null || late === undefined) return
          void settleWithin(
            Promise.resolve().then(() => late.close()),
            closeTimeoutMs,
          )
        }
        let handle: PermissionObservationHandle | null = null
        try {
          let timer: ReturnType<typeof setTimeout> | undefined
          const timeout = new Promise<null>((resolve) => {
            timer = setTimeout(() => {
              timedOut = true
              resolve(null)
            }, openTimeoutMs)
          })
          const opened = await Promise.race([opening, timeout])
          if (timer !== undefined) clearTimeout(timer)
          handle = opened ?? null
        } catch {
          controller.abort()
          return { ok: false, blocked: "open-error", snapshot: null }
        }
        if (timedOut) {
          controller.abort()
          // A handle that arrives after the bound must still be closed.
          void opening.then((late) => closeLate(late)).catch(() => undefined)
          return { ok: false, blocked: "open-timeout", snapshot: null }
        }
        if (handle === null) {
          controller.abort()
          return { ok: false, blocked: "open-error", snapshot: null }
        }
        if (closing) {
          controller.abort()
          closeLate(handle)
          return { ok: false, blocked: "closing", snapshot: null }
        }
        if (typeof handle.close !== "function") {
          controller.abort()
          return { ok: false, blocked: "invalid-handle", snapshot: null }
        }
        let rawSnapshot: unknown
        try {
          rawSnapshot = handle.snapshot
        } catch {
          controller.abort()
          closeLate(handle)
          return { ok: false, blocked: "snapshot-error", snapshot: null }
        }
        const snapshot = decodePermissionSnapshot(rawSnapshot)
        if (snapshot.kind !== "available") {
          controller.abort()
          const closed = await settleWithin(
            Promise.resolve().then(() => handle!.close()),
            closeTimeoutMs,
          )
          return {
            ok: false,
            blocked: snapshot.kind === "unavailable" ? "snapshot-unavailable" : "garbled-snapshot",
            snapshot,
            closed,
          }
        }
        if (snapshot.sessionID !== sessionID) {
          controller.abort()
          const closed = await settleWithin(
            Promise.resolve().then(() => handle.close()),
            closeTimeoutMs,
          )
          return { ok: false, blocked: "session-mismatch", snapshot, closed }
        }
        if (locationDirectory.length === 0 || snapshot.directory !== locationDirectory) {
          controller.abort()
          const closed = await settleWithin(
            Promise.resolve().then(() => handle.close()),
            closeTimeoutMs,
          )
          return { ok: false, blocked: "location-mismatch", snapshot, closed }
        }
        let iterator: AsyncIterator<unknown>
        try {
          if (!isAsyncIterable(handle.events)) {
            controller.abort()
            const closed = await settleWithin(
              Promise.resolve().then(() => handle.close()),
              closeTimeoutMs,
            )
            return { ok: false, blocked: "missing-events", snapshot, closed }
          }
          iterator = handle.events[Symbol.asyncIterator]()
        } catch {
          controller.abort()
          closeLate(handle)
          return { ok: false, blocked: "events-error", snapshot }
        }
        if (closing) {
          controller.abort()
          closeLate(handle)
          return { ok: false, blocked: "closing", snapshot }
        }
        const record: HandleRecord = {
          id: randomUUID(),
          sessionID,
          snapshot,
          events: [],
          controller,
          handle,
          iterator,
          status: "watching",
          failure: null,
          closeConfirmed: null,
        }
        handles.set(record.id, record)
        releaseSlot()
        pump(record)
        return { ok: true, handleID: record.id, snapshot, contractVersion: 1 }
      } catch {
        return { ok: false, reason: "invalid-input" }
      } finally {
        releaseSlot?.()
      }
    },

    async drain(input: unknown) {
      try {
        const source = inputRecord(input, ["handleID", "maxEvents"])
        const handleID = requiredString(source, "handleID")
        const maxEvents =
          source["maxEvents"] === undefined
            ? bufferLimit
            : boundedInteger(source["maxEvents"], bufferLimit, 1, bufferLimit)
        const record = handles.get(handleID)
        if (record === undefined) return { ok: false, reason: "unknown-handle" }
        return {
          ok: true,
          handleID,
          snapshot: record.snapshot,
          events: record.events.splice(0, maxEvents),
          status: record.status,
          failure: record.failure,
          closeConfirmed: record.closeConfirmed,
        }
      } catch {
        return { ok: false, reason: "invalid-input" }
      }
    },

    async close(input: unknown) {
      try {
        const source = inputRecord(input, ["handleID"])
        const handleID = requiredString(source, "handleID")
        const record = handles.get(handleID)
        if (record === undefined) return { ok: true, handleID, closed: false, status: "unknown", closeConfirmed: null }
        handles.delete(handleID)
        if (record.status === "watching") record.status = "closing"
        const closed = await closeHandle(record)
        if (record.status === "closing") record.status = closed ? "closed" : "close-timeout"
        return { ok: true, handleID, closed, status: record.status, closeConfirmed: closed }
      } catch {
        return { ok: false, reason: "invalid-input" }
      }
    },
  }

  const registration = await context.rpc.register(definition, handlers)
  return async () => {
    closing = true
    for (const record of [...handles.values()]) {
      await closeHandle(record)
      handles.delete(record.id)
    }
    await registration.dispose()
  }
}

export default {
  id: "session-peers-watchdog-64-permission-read",
  setup: (context: Plugin.Context) => setupPermissionRead(context),
} satisfies Plugin.Plugin
