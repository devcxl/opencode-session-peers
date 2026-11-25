/**
 * W8 offline tests for the private permission-read research plugin and its safe
 * journal verdicts. No host is started; every snapshot/event is synthetic.
 */

import { afterEach, describe, expect, test } from "bun:test"

import type { Plugin } from "@opencode/plugin"

import {
  decodePermissionEvent,
  decodePermissionSnapshot,
  decodeStreamFailure,
  type SafeSnapshot,
} from "../scripts/research/watchdog-64/permission-read-contract.ts"
import {
  foldPermissionEvents,
  initialVerdict,
  mayClaimClear,
  readyForEmptyJournalExperiment,
} from "../scripts/research/watchdog-64/permission-read-facts.ts"
import {
  PERMISSION_READ_RPC_ID,
  setupPermissionRead,
} from "../scripts/research/watchdog-64/permission-read-plugin.ts"

const KEY_A = "a".repeat(32)
const KEY_B = "b".repeat(32)
const SECRET = "HARNESS_W8_SECRET"

const tick = async (): Promise<void> => {
  await new Promise((resolve) => setTimeout(resolve, 0))
}

function snapshot(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    contractVersion: 1,
    boot: "boot-w8",
    incarnation: "incarnation-w8",
    observedAt: 10,
    available: true,
    location: { directory: "/tmp/opencode/w8-fake" },
    sessionID: "ses_w8",
    revision: 0,
    permission: {
      cursor: 1,
      state: "unknown",
      open: [],
      coverage: { snapshot: "shared-database", stream: "process", unrecordedWriters: "unknown" },
    },
    ...overrides,
  }
}

function pendingSnapshot(key = KEY_A): Record<string, unknown> {
  return snapshot({
    permission: {
      cursor: 2,
      state: "pending",
      open: [{ waitKey: key, openedAt: 5, owner: "current" }],
      coverage: { snapshot: "shared-database", stream: "process", unrecordedWriters: "unknown" },
    },
  })
}

function journalEvent(
  ordinal: number,
  op: "open" | "close",
  waitKey: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    boot: "boot-w8",
    incarnation: "incarnation-w8",
    cursor: { kind: "permission", ordinal },
    event: {
      type: "session.permission.journal",
      sessionID: "ses_w8",
      ordinal,
      op,
      waitKey,
      at: ordinal,
      ...extra,
    },
  }
}

function decodeEvent(value: Record<string, unknown>) {
  return decodePermissionEvent(value)
}

interface Queue {
  readonly events: AsyncIterable<unknown>
  push(value: unknown): void
  end(): void
  fail(error: unknown): void
}

function eventQueue(): Queue {
  const values: unknown[] = []
  const waiters: Array<{
    resolve: (value: IteratorResult<unknown>) => void
    reject: (error: unknown) => void
  }> = []
  let done = false
  let failure: unknown = null
  const flush = (): void => {
    while (waiters.length > 0) {
      const waiter = waiters.shift()!
      if (values.length > 0) {
        waiter.resolve({ value: values.shift(), done: false })
      } else if (failure !== null) {
        const error = failure
        failure = null
        waiter.reject(error)
      } else if (done) {
        waiter.resolve({ value: undefined, done: true })
      } else {
        waiters.unshift(waiter)
        return
      }
    }
  }
  return {
    events: {
      [Symbol.asyncIterator]() {
        return {
          next: () =>
            new Promise<IteratorResult<unknown>>((resolve, reject) => {
              if (values.length > 0) resolve({ value: values.shift(), done: false })
              else if (failure !== null) {
                const error = failure
                failure = null
                reject(error)
              } else if (done) resolve({ value: undefined, done: true })
              else waiters.push({ resolve, reject })
            }),
          return: async () => {
            done = true
            flush()
            return { value: undefined, done: true }
          },
        }
      },
    },
    push(value) {
      values.push(value)
      flush()
    },
    end() {
      done = true
      flush()
    },
    fail(error) {
      failure = error
      flush()
    },
  }
}

interface FakeHandle {
  readonly handle: {
    readonly snapshot: unknown
    readonly events: AsyncIterable<unknown>
    close(): Promise<void>
  }
  readonly queue: Queue
  readonly closed: () => number
  readonly signal: () => AbortSignal | undefined
}

function fakeHandle(
  snapshotValue: unknown,
  options: {
    readonly closeHangsOnce?: boolean
    readonly noEvents?: boolean
    readonly closeThrows?: boolean
    readonly eventsThrows?: boolean
  } = {},
): FakeHandle {
  const queue = eventQueue()
  let closed = 0
  let signal: AbortSignal | undefined
  const base = {
    snapshot: snapshotValue,
    async close() {
      closed += 1
      if (options.closeHangsOnce === true && closed === 1) await new Promise(() => undefined)
      if (options.closeThrows === true) throw new Error(SECRET)
      queue.end()
    },
  }
  const handle = options.eventsThrows === true
    ? {
        ...base,
        get events(): AsyncIterable<unknown> {
          throw new Error(SECRET)
        },
      }
    : options.noEvents === true
      ? base
      : { ...base, events: queue.events }
  return {
    handle: handle as FakeHandle["handle"],
    queue,
    closed: () => closed,
    signal: () => signal,
  }
}

function fakePort(
  fake: FakeHandle,
  options: { readonly openHangs?: boolean; readonly openDelayMs?: number; readonly openGate?: boolean } = {},
): {
  readonly session: Record<string, unknown>
  readonly signal: () => AbortSignal | undefined
  readonly started: Promise<void>
  readonly release: () => void
  readonly calls: () => number
} {
  let signal: AbortSignal | undefined
  let calls = 0
  let startedResolve!: () => void
  let releaseResolve!: () => void
  const started = new Promise<void>((resolve) => {
    startedResolve = resolve
  })
  const gate = new Promise<void>((resolve) => {
    releaseResolve = resolve
  })
  return {
    session: {
      observePermissions: async (input: { readonly sessionID: string; readonly signal?: AbortSignal }) => {
        calls += 1
        signal = input.signal
        startedResolve()
        if (options.openGate === true) await gate
        if (options.openHangs === true) await new Promise(() => undefined)
        if (options.openDelayMs !== undefined) await new Promise((resolve) => setTimeout(resolve, options.openDelayMs))
        return fake.handle
      },
    },
    signal: () => signal,
    started,
    release: () => releaseResolve(),
    calls: () => calls,
  }
}

async function start(
  port: Record<string, unknown> | undefined,
  options?: Record<string, unknown>,
): Promise<{
  readonly handlers: Record<string, (input: unknown) => Promise<unknown>>
  readonly cleanup: () => Promise<void>
  readonly definition: unknown
}> {
  const surfaces: Array<{ definition: unknown; handlers: Record<string, (input: unknown) => Promise<unknown>> }> = []
  const context = {
    options,
    location: { directory: "/tmp/opencode/w8-fake", project: { id: "project-w8" } },
    session: port ?? {},
    rpc: {
      register: async (definition: unknown, handlers: Record<string, (input: unknown) => Promise<unknown>>) => {
        surfaces.push({ definition, handlers })
        return { dispose: async () => undefined }
      },
    },
  } as unknown as Plugin.Context
  const cleanup = await setupPermissionRead(context)
  const surface = surfaces[0]
  if (surface === undefined) throw new Error("no RPC surface")
  return { handlers: surface.handlers, cleanup, definition: surface.definition }
}

const handleOf = (value: unknown): Record<string, unknown> => value as Record<string, unknown>

afterEach(async () => {
  // Each test owns and closes its handles; this guard catches accidental leaks
  // only by making unresolved fake timers impossible.
  await tick()
})

describe("the safe permission observation contract", () => {
  test("an empty journal is unknown, never clear", () => {
    const decoded = decodePermissionSnapshot(snapshot())
    expect(decoded.kind).toBe("available")
    const initial = initialVerdict(decoded)
    expect(initial.verdict).toBe("initial-unknown")
    expect(initial.state).toBe("unknown")
    expect(initial.claimsClear).toBe(false)
    expect(mayClaimClear(initial)).toBe(false)
  })

  test("a journaled open is pending and a close returns to unknown", () => {
    const decoded = decodePermissionSnapshot(snapshot())
    const open = decodeEvent(journalEvent(1, "open", KEY_A))
    const closed = decodeEvent(journalEvent(2, "close", KEY_A))
    const pending = foldPermissionEvents({ snapshot: decoded, events: [open], stream: "watching" })
    expect(pending.verdict).toBe("pending")
    expect(pending.state).toBe("pending")
    expect(pending.openKeys).toEqual([KEY_A])
    expect(pending.claimsClear).toBe(false)
    const afterClose = foldPermissionEvents({
      snapshot: decoded,
      events: [open, closed],
      stream: "watching",
    })
    expect(afterClose.verdict).toBe("unknown")
    expect(afterClose.state).toBe("unknown")
    expect(afterClose.closedKeys).toEqual([KEY_A])
    expect(afterClose.claimsClear).toBe(false)
  })

  test("a snapshot pending open is paired by a later close", () => {
    const decoded = decodePermissionSnapshot(pendingSnapshot())
    const close = decodeEvent(journalEvent(2, "close", KEY_A))
    const result = foldPermissionEvents({ snapshot: decoded, events: [close], stream: "watching" })
    expect(result.verdict).toBe("unknown")
    expect(result.closedKeys).toEqual([KEY_A])
  })

  test("snapshot unavailable and garbled are blocked, not clear", () => {
    const unavailable = decodePermissionSnapshot({
      contractVersion: 1,
      boot: "b",
      incarnation: "i",
      observedAt: 1,
      available: false,
      reason: "cross-location",
    })
    expect(unavailable.kind).toBe("unavailable")
    expect(initialVerdict(unavailable).verdict).toBe("unavailable")
    expect(initialVerdict(unavailable).claimsClear).toBe(false)
    expect(decodePermissionSnapshot({ available: true }).kind).toBe("garbled")
    expect(readyForEmptyJournalExperiment({ portAvailable: false, snapshot: null })).toMatchObject({
      experimentReady: false,
      verdict: "unsupported",
    })
    expect(readyForEmptyJournalExperiment({ portAvailable: true, snapshot: null })).toMatchObject({
      experimentReady: false,
      verdict: "garbled",
    })
    expect(
      readyForEmptyJournalExperiment({
        portAvailable: true,
        snapshot: decodePermissionSnapshot(snapshot()),
      }),
    ).toMatchObject({ experimentReady: true, verdict: "initial-unknown" })
    expect(
      readyForEmptyJournalExperiment({
        portAvailable: true,
        snapshot: decodePermissionSnapshot(pendingSnapshot()),
      }),
    ).toMatchObject({ experimentReady: false, verdict: "initial-pending" })
  })

  test("only safe event fields leave the decoder; raw message/resource/nonce are dropped", () => {
    const decoded = decodeEvent(
      journalEvent(1, "open", KEY_A, {
        message: SECRET,
        resource: SECRET,
        nonce: SECRET,
        action: SECRET,
      }),
    )
    expect(decoded).toEqual({
      kind: "journal",
      boot: "boot-w8",
      incarnation: "incarnation-w8",
      sessionID: "ses_w8",
      ordinal: 1,
      op: "open",
      waitKey: KEY_A,
      at: 1,
    })
    expect(JSON.stringify(decoded)).not.toContain(SECRET)
    const barrier = decodePermissionEvent({
      boot: "boot-w8",
      incarnation: "incarnation-w8",
      cursor: { kind: "barrier", event: "session.deleted" },
      event: { secret: SECRET },
    })
    expect(barrier).toEqual({
      kind: "barrier",
      boot: "boot-w8",
      incarnation: "incarnation-w8",
      event: "session.deleted",
    })
    expect(JSON.stringify(barrier)).not.toContain(SECRET)
  })

  test("stream failure classification does not echo a raw message", () => {
    const overflow = decodeStreamFailure({ _tag: "SessionPermissionObservation.OverflowError", limit: 4, message: SECRET })
    expect(overflow).toEqual({ kind: "overflow", limit: 4 })
    const ended = decodeStreamFailure({ _tag: "SessionPermissionObservation.EndedError", reason: "journal continuity gap", message: SECRET })
    expect(ended).toEqual({ kind: "ended", reason: "journal continuity gap" })
    const error = decodeStreamFailure(new Error(SECRET))
    expect(error.kind).toBe("error")
    expect(JSON.stringify(error)).not.toContain(SECRET)

    const forgedEnded = decodeStreamFailure({
      _tag: "SessionPermissionObservation.EndedError",
      reason: SECRET,
      message: SECRET,
    })
    expect(forgedEnded).toEqual({ kind: "ended", reason: "journal-ended" })
    expect(JSON.stringify(forgedEnded)).not.toContain(SECRET)
    const forgedTag = decodeStreamFailure({ _tag: SECRET, name: SECRET, message: SECRET })
    expect(forgedTag).toEqual({ kind: "error", tag: "unknown" })
    expect(JSON.stringify(forgedTag)).not.toContain(SECRET)
  })
})

describe("the journal fold", () => {
  const empty = decodePermissionSnapshot(snapshot())

  test("ordering, gaps, duplicate opens and close-without-open are invalid", () => {
    expect(
      foldPermissionEvents({
        snapshot: empty,
        events: [decodeEvent(journalEvent(2, "open", KEY_A))],
        stream: "watching",
      }).verdict,
    ).toBe("invalid")
    expect(
      foldPermissionEvents({
        snapshot: empty,
        events: [
          decodeEvent(journalEvent(1, "open", KEY_A)),
          decodeEvent(journalEvent(2, "open", KEY_A)),
        ],
        stream: "watching",
      }).verdict,
    ).toBe("invalid")
    expect(
      foldPermissionEvents({
        snapshot: empty,
        events: [decodeEvent(journalEvent(1, "close", KEY_A))],
        stream: "watching",
      }).verdict,
    ).toBe("invalid")
    expect(
      foldPermissionEvents({
        snapshot: empty,
        events: [decodeEvent(journalEvent(1, "open", KEY_B))],
        stream: "watching",
      }).openKeys,
    ).toEqual([KEY_B])
  })

  test("incarnation, session and barrier violations are not clear", () => {
    const wrongIncarnation = decodeEvent({
      ...journalEvent(1, "open", KEY_A),
      incarnation: "other-incarnation",
    })
    expect(foldPermissionEvents({ snapshot: empty, events: [wrongIncarnation], stream: "watching" }).verdict).toBe(
      "invalid",
    )
    const wrongSession = decodeEvent(journalEvent(1, "open", KEY_A, { sessionID: "ses_other" }))
    expect(foldPermissionEvents({ snapshot: empty, events: [wrongSession], stream: "watching" }).verdict).toBe("invalid")
    const barrier = decodePermissionEvent({
      boot: "boot-w8",
      incarnation: "incarnation-w8",
      cursor: { kind: "barrier", event: "session.moved" },
      event: {},
    })
    expect(foldPermissionEvents({ snapshot: empty, events: [barrier], stream: "watching" }).verdict).toBe("barrier")
  })

  test("stream end, overflow, error, abort and timeout are incomplete and never clear", () => {
    for (const stream of ["ended", "overflow", "error", "aborted", "timed-out"] as const) {
      const result = foldPermissionEvents({ snapshot: empty, events: [], stream })
      expect(result.verdict).toBe("incomplete")
      expect(result.claimsClear).toBe(false)
      expect(mayClaimClear(result)).toBe(false)
    }
  })

  test("the unknown writer coverage remains unknown even after a close", () => {
    const result = foldPermissionEvents({
      snapshot: empty,
      events: [decodeEvent(journalEvent(1, "open", KEY_A)), decodeEvent(journalEvent(2, "close", KEY_A))],
      stream: "closed",
    })
    expect(result.verdict).toBe("unknown")
    expect(result.claimsClear).toBe(false)
    expect(result.reason).toContain("unrecorded writers")
  })
})

describe("the private permission-read plugin", () => {
  test("a missing port is blocked and hello reports no port", async () => {
    const { handlers, cleanup } = await start(undefined)
    try {
      expect(handleOf(await handlers.hello!({})).portAvailable).toBe(false)
      expect(await handlers.open!({ sessionID: "ses_w8" })).toMatchObject({ ok: false, blocked: "unsupported" })
    } finally {
      await cleanup()
    }
  })

  test("snapshot unknown, open pending and close unknown through the RPC", async () => {
    const fake = fakeHandle(snapshot())
    const port = fakePort(fake)
    const { handlers, cleanup, definition } = await start(port.session)
    try {
      expect(JSON.stringify(definition)).toContain(PERMISSION_READ_RPC_ID)
      const opened = handleOf(await handlers.open!({ sessionID: "ses_w8" }))
      expect(opened.ok).toBe(true)
      const handleID = opened.handleID as string
      expect(opened.snapshot).toMatchObject({ kind: "available", permission: { state: "unknown" } })
      fake.queue.push(journalEvent(1, "open", KEY_A))
      await tick()
      const first = handleOf(await handlers.drain!({ handleID }))
      expect(first.status).toBe("watching")
      expect(first.events).toEqual([
        {
          kind: "journal",
          boot: "boot-w8",
          incarnation: "incarnation-w8",
          sessionID: "ses_w8",
          ordinal: 1,
          op: "open",
          waitKey: KEY_A,
          at: 1,
        },
      ])
      fake.queue.push(journalEvent(2, "close", KEY_A))
      await tick()
      const second = handleOf(await handlers.drain!({ handleID }))
      expect(second.events).toEqual([
        {
          kind: "journal",
          boot: "boot-w8",
          incarnation: "incarnation-w8",
          sessionID: "ses_w8",
          ordinal: 2,
          op: "close",
          waitKey: KEY_A,
          at: 2,
        },
      ])
      expect(handleOf(await handlers.close!({ handleID }))).toMatchObject({ ok: true, closed: true })
      expect(fake.closed()).toBe(1)
      expect(port.signal()?.aborted).toBe(true)
    } finally {
      await cleanup()
    }
  })

  test("a garbled snapshot is blocked and the handle is closed", async () => {
    const fake = fakeHandle({ available: true })
    const port = fakePort(fake)
    const { handlers, cleanup } = await start(port.session)
    try {
      const result = handleOf(await handlers.open!({ sessionID: "ses_w8" }))
      expect(result.ok).toBe(false)
      expect(result.blocked).toBe("garbled-snapshot")
      expect(fake.closed()).toBe(1)
    } finally {
      await cleanup()
    }
  })

  test("an unavailable snapshot is blocked and the handle is closed", async () => {
    const fake = fakeHandle({
      contractVersion: 1,
      boot: "boot-w8",
      incarnation: "incarnation-w8",
      observedAt: 1,
      available: false,
      reason: "session-missing",
    })
    const port = fakePort(fake)
    const { handlers, cleanup } = await start(port.session)
    try {
      const result = handleOf(await handlers.open!({ sessionID: "ses_w8" }))
      expect(result.ok).toBe(false)
      expect(result.blocked).toBe("snapshot-unavailable")
      expect(result.closed).toBe(true)
      expect(fake.closed()).toBe(1)
    } finally {
      await cleanup()
    }
  })

  test("wrong session or location and missing fields are blocked and closed", async () => {
    for (const [value, blocked] of [
      [snapshot({ sessionID: "ses_other" }), "session-mismatch"],
      [snapshot({ location: { directory: "/other" } }), "location-mismatch"],
      [snapshot({ sessionID: undefined }), "garbled-snapshot"],
    ] as const) {
      const fake = fakeHandle(value)
      const port = fakePort(fake)
      const { handlers, cleanup } = await start(port.session)
      try {
        const result = handleOf(await handlers.open!({ sessionID: "ses_w8" }))
        expect(result.ok).toBe(false)
        expect(result.blocked).toBe(blocked)
        expect(fake.closed()).toBe(1)
      } finally {
        await cleanup()
      }
    }
  })

  test("three concurrent opens reserve at most two slots", async () => {
    const fake = fakeHandle(snapshot())
    const port = fakePort(fake)
    const { handlers, cleanup } = await start(port.session)
    try {
      const results = await Promise.all([
        handlers.open!({ sessionID: "ses_w8" }),
        handlers.open!({ sessionID: "ses_w8" }),
        handlers.open!({ sessionID: "ses_w8" }),
      ])
      const opened = results.map(handleOf).filter((result) => result.ok === true)
      const blocked = results.map(handleOf).filter((result) => result.ok === false)
      expect(opened).toHaveLength(2)
      expect(blocked).toHaveLength(1)
      expect(blocked[0]!.blocked).toBe("too-many-handles")
    } finally {
      await cleanup()
    }
  })

  test("cleanup rejects new opens and closes a late handle from an in-flight open", async () => {
    const fake = fakeHandle(snapshot())
    const port = fakePort(fake, { openGate: true })
    const { handlers, cleanup } = await start(port.session)
    const opening = handlers.open!({ sessionID: "ses_w8" })
    await port.started
    const cleanupPromise = cleanup()
    port.release()
    const result = handleOf(await opening)
    await cleanupPromise
    await tick()
    expect(result.ok).toBe(false)
    expect(result.blocked).toBe("closing")
    expect(fake.closed()).toBeGreaterThanOrEqual(1)
    const afterCleanup = handleOf(await handlers.open!({ sessionID: "ses_w8" }))
    expect(afterCleanup.blocked).toBe("closing")
  })

  test("an event iterator getter error is blocked and closes the handle", async () => {
    const fake = fakeHandle(snapshot(), { eventsThrows: true })
    const port = fakePort(fake)
    const { handlers, cleanup } = await start(port.session)
    try {
      const result = handleOf(await handlers.open!({ sessionID: "ses_w8" }))
      expect(result.ok).toBe(false)
      expect(result.blocked).toBe("events-error")
      await tick()
      expect(fake.closed()).toBeGreaterThanOrEqual(1)
    } finally {
      await cleanup()
    }
  })

  test("a stream failure is reported as incomplete, not clear, and the handle closes", async () => {
    const fake = fakeHandle(snapshot())
    const port = fakePort(fake)
    const { handlers, cleanup } = await start(port.session)
    try {
      const opened = handleOf(await handlers.open!({ sessionID: "ses_w8" }))
      fake.queue.fail(new Error(SECRET))
      await tick()
      await tick()
      await tick()
      const drained = handleOf(await handlers.drain!({ handleID: opened.handleID as string }))
      expect(drained.status).toBe("error")
      expect(drained.closeConfirmed).toBe(true)
      expect(fake.closed()).toBeGreaterThanOrEqual(1)
      expect(JSON.stringify(drained)).not.toContain(SECRET)
      const decoded = opened.snapshot as unknown as SafeSnapshot
      const folded = foldPermissionEvents({ snapshot: decoded, events: [], stream: "error" })
      expect(folded.verdict).toBe("incomplete")
      expect(folded.claimsClear).toBe(false)
    } finally {
      await cleanup()
    }
  })

  test("a bounded open timeout aborts and returns blocked", async () => {
    const fake = fakeHandle(snapshot())
    const port = fakePort(fake, { openHangs: true })
    const { handlers, cleanup } = await start(port.session, { openTimeoutMs: 50 })
    try {
      const started = Date.now()
      const result = handleOf(await handlers.open!({ sessionID: "ses_w8" }))
      expect(result.ok).toBe(false)
      expect(result.blocked).toBe("open-timeout")
      expect(Date.now() - started).toBeLessThan(500)
      expect(port.signal()?.aborted).toBe(true)
    } finally {
      await cleanup()
    }
  })

  test("a late open handle is closed after the bounded open timeout", async () => {
    const fake = fakeHandle(snapshot())
    const port = fakePort(fake, { openDelayMs: 120 })
    const { handlers, cleanup } = await start(port.session, { openTimeoutMs: 50 })
    try {
      const result = handleOf(await handlers.open!({ sessionID: "ses_w8" }))
      expect(result.blocked).toBe("open-timeout")
      await new Promise((resolve) => setTimeout(resolve, 150))
      expect(fake.closed()).toBeGreaterThanOrEqual(1)
    } finally {
      await cleanup()
    }
  })

  test("a bounded close timeout is reported and does not throw", async () => {
    const fake = fakeHandle(snapshot(), { closeHangsOnce: true })
    const port = fakePort(fake)
    const { handlers, cleanup } = await start(port.session, { closeTimeoutMs: 50 })
    try {
      const opened = handleOf(await handlers.open!({ sessionID: "ses_w8" }))
      const started = Date.now()
      const result = handleOf(await handlers.close!({ handleID: opened.handleID as string }))
      expect(result.closed).toBe(false)
      expect(result.status).toBe("close-timeout")
      expect(result.closeConfirmed).toBe(false)
      expect(Date.now() - started).toBeLessThan(500)
    } finally {
      await cleanup()
    }
  })

  test("buffer overflow is reported and never clear", async () => {
    const fake = fakeHandle(snapshot())
    const port = fakePort(fake)
    const { handlers, cleanup } = await start(port.session, { bufferLimit: 4 })
    try {
      const opened = handleOf(await handlers.open!({ sessionID: "ses_w8" }))
      for (let index = 1; index <= 6; index += 1) fake.queue.push(journalEvent(index, "open", KEY_A))
      await tick()
      await tick()
      await tick()
      const drained = handleOf(await handlers.drain!({ handleID: opened.handleID as string }))
      expect(drained.status).toBe("overflow")
      expect(drained.closeConfirmed).toBe(true)
      expect(fake.closed()).toBeGreaterThanOrEqual(1)
      const folded = foldPermissionEvents({
        snapshot: opened.snapshot as unknown as SafeSnapshot,
        events: [],
        stream: "overflow",
      })
      expect(folded.verdict).toBe("incomplete")
    } finally {
      await cleanup()
    }
  })

  test("ended and overflow pump termination close the host handle", async () => {
    for (const mode of ["ended", "overflow"] as const) {
      const fake = fakeHandle(snapshot())
      const port = fakePort(fake)
      const { handlers, cleanup } = await start(port.session, { bufferLimit: 4 })
      try {
        const opened = handleOf(await handlers.open!({ sessionID: "ses_w8" }))
        if (mode === "ended") fake.queue.end()
        else for (let index = 1; index <= 4; index += 1) fake.queue.push(journalEvent(index, "open", KEY_A))
        await tick()
        await tick()
        const drained = handleOf(await handlers.drain!({ handleID: opened.handleID as string }))
        expect(drained.status).toBe(mode)
        expect(drained.closeConfirmed).toBe(true)
        expect(fake.closed()).toBeGreaterThanOrEqual(1)
      } finally {
        await cleanup()
      }
    }
  })

  test("closing a pump-terminated handle preserves the terminal status and reports close confirmation", async () => {
    const fake = fakeHandle(snapshot())
    const port = fakePort(fake)
    const { handlers, cleanup } = await start(port.session)
    try {
      const opened = handleOf(await handlers.open!({ sessionID: "ses_w8" }))
      fake.queue.fail(new Error(SECRET))
      await tick()
      await tick()
      const closed = handleOf(await handlers.close!({ handleID: opened.handleID as string }))
      expect(closed.status).toBe("error")
      expect(closed.closed).toBe(true)
      expect(closed.closeConfirmed).toBe(true)
    } finally {
      await cleanup()
    }
  })

  test("safe projections drop raw snapshot and event extras", async () => {
    const fake = fakeHandle(
      snapshot({
        message: SECRET,
        action: SECRET,
        resource: SECRET,
        nonce: SECRET,
      }),
    )
    const port = fakePort(fake)
    const { handlers, cleanup } = await start(port.session)
    try {
      const opened = handleOf(await handlers.open!({ sessionID: "ses_w8" }))
      expect(JSON.stringify(opened)).not.toContain(SECRET)
      fake.queue.push(journalEvent(1, "open", KEY_A, { message: SECRET, resource: SECRET, nonce: SECRET }))
      await tick()
      const drained = handleOf(await handlers.drain!({ handleID: opened.handleID as string }))
      expect(JSON.stringify(drained)).not.toContain(SECRET)
    } finally {
      await cleanup()
    }
  })

  test("cleanup closes open handles and disposes the RPC", async () => {
    const fake = fakeHandle(snapshot())
    const port = fakePort(fake)
    const { handlers, cleanup } = await start(port.session)
    const opened = handleOf(await handlers.open!({ sessionID: "ses_w8" }))
    expect(opened.ok).toBe(true)
    await cleanup()
    expect(fake.closed()).toBeGreaterThanOrEqual(1)
    expect(port.signal()?.aborted).toBe(true)
  })
})
