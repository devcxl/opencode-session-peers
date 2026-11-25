/**
 * Private W8 research plugin for the candidate `ctx.session.observePermissions`
 * API. It is not a production entry: it exposes a private RPC with safe
 * snapshot/event projections, an in-memory handle registry and bounded cleanup.
 *
 * It never prompts, generates, grants, corrects, reads credentials or logs
 * messages/resources/nonces. The handle is the only shared object; only safe
 * allowlisted fields leave this plugin.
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

type HandleStatus = "watching" | "ended" | "overflow" | "error" | "closed" | "close-timeout"

interface HandleRecord {
  readonly id: string
  readonly sessionID: string
  readonly snapshot: SafeSnapshot
  readonly events: SafeEvent[]
  readonly controller: AbortController
  readonly handle: PermissionObservationHandle
  iterator: AsyncIterator<unknown> | null
  status: HandleStatus
  failure: SafeStreamFailure | null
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
  const session = context.session as unknown as PermissionObservationSession
  const portAvailable = typeof session.observePermissions === "function"
  const handles = new Map<string, HandleRecord>()

  const closeRecord = async (record: HandleRecord): Promise<boolean> => {
    record.controller.abort()
    const iterator = record.iterator
    if (iterator !== null && typeof iterator.return === "function") {
      void Promise.resolve()
        .then(() => iterator.return!())
        .catch(() => undefined)
    }
    const closed = await settleWithin(Promise.resolve().then(() => record.handle.close()), closeTimeoutMs)
    record.status = closed ? "closed" : "close-timeout"
    return closed
  }

  const pump = (record: HandleRecord): void => {
    void (async () => {
      try {
        for (;;) {
          const next = await record.iterator!.next()
          if (record.status !== "watching") return
          if (next.done === true) {
            record.status = "ended"
            return
          }
          if (record.events.length >= bufferLimit) {
            record.status = "overflow"
            return
          }
          record.events.push(decodePermissionEvent(next.value))
        }
      } catch (error) {
        record.failure = decodeStreamFailure(error)
        record.status = record.failure.kind === "overflow" ? "overflow" : "error"
      }
    })()
  }

  const cleanup = async (): Promise<void> => {
    for (const record of [...handles.values()]) {
      await closeRecord(record)
      handles.delete(record.id)
    }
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
          limits: { bufferLimit, openTimeoutMs, closeTimeoutMs },
        }
      } catch {
        return { ok: false, reason: "invalid-input" }
      }
    },

    async open(input: unknown) {
      try {
        const source = inputRecord(input, ["sessionID"])
        const sessionID = requiredString(source, "sessionID")
        if (!portAvailable) return { ok: false, blocked: "unsupported", snapshot: null }
        if (handles.size >= 2) return { ok: false, blocked: "too-many-handles", snapshot: null }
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
        const snapshot = decodePermissionSnapshot(handle.snapshot)
        if (snapshot.kind === "garbled") {
          controller.abort()
          await settleWithin(Promise.resolve().then(() => handle!.close()), closeTimeoutMs)
          return { ok: false, blocked: "garbled-snapshot", snapshot }
        }
        if (!isAsyncIterable(handle.events)) {
          controller.abort()
          await settleWithin(Promise.resolve().then(() => handle.close()), closeTimeoutMs)
          return { ok: false, blocked: "missing-events", snapshot }
        }
        const record: HandleRecord = {
          id: randomUUID(),
          sessionID,
          snapshot,
          events: [],
          controller,
          handle,
          iterator: handle.events[Symbol.asyncIterator](),
          status: "watching",
          failure: null,
        }
        handles.set(record.id, record)
        pump(record)
        return { ok: true, handleID: record.id, snapshot, contractVersion: 1 }
      } catch {
        return { ok: false, reason: "invalid-input" }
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
        if (record === undefined) return { ok: true, handleID, closed: false, status: "unknown" }
        handles.delete(handleID)
        const closed = await closeRecord(record)
        return { ok: true, handleID, closed, status: record.status }
      } catch {
        return { ok: false, reason: "invalid-input" }
      }
    },
  }

  const registration = await context.rpc.register(definition, handlers)
  return async () => {
    await cleanup()
    await registration.dispose()
  }
}

export default {
  id: "session-peers-watchdog-64-permission-read",
  setup: (context: Plugin.Context) => setupPermissionRead(context),
} satisfies Plugin.Plugin
