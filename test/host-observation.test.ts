/**
 * The typed host observation port: decoder and lifetime.
 *
 * The fake host installs a controlled `session.observe`; these tests drive the
 * real `createHost`/`sessionObservation` wiring. They do not start a host or a
 * model. A read must open exactly one fresh handle, decode only metadata, close
 * it, and leave the real session location untouched. Timeouts are driven by a
 * fake timer, not sleeps.
 */

import { describe, expect, test } from "bun:test"

import { createHost } from "../src/host/index.ts"
import {
  sessionObservation,
  type ObservationTimers,
  type ObservationUnknownReason,
} from "../src/host/observation.ts"
import { fakeHost, type FakeObservationHandle } from "./fake-host.ts"

const REQUESTED = "ses_watchdog64_observation"
const OBSERVED_LOCATION = "/tmp/opencode/observed-real"
const SECRET = "WATCH64_ADAPTER_SECRET"

function snapshot(overrides: Readonly<Record<string, unknown>> = {}): Record<string, unknown> {
  return {
    contractVersion: 1,
    boot: "boot-a",
    incarnation: "incarnation-a",
    observedAt: 1_000,
    available: true,
    location: { directory: OBSERVED_LOCATION },
    sessionID: REQUESTED,
    execution: {
      state: "idle",
      claimed: false,
      lastBusyAt: null,
      lastIdleAt: null,
      outcome: null,
    },
    forms: [],
    retry: null,
    inbox: {
      cursor: 7,
      ordinal: 1,
      items: [{ id: "msg_1", type: "user", delivery: "queue" }],
    },
    cursor: { revision: 0, inbox: 7 },
    coverage: { execution: "exact", forms: "exact", retry: "exact", inbox: "exact" },
    ...overrides,
  }
}

function unavailable(reason: string): Record<string, unknown> {
  return {
    contractVersion: 1,
    boot: "boot-a",
    incarnation: "incarnation-a",
    observedAt: 1_000,
    available: false,
    reason,
  }
}

interface Deferred<T> {
  readonly promise: Promise<T>
  resolve(value: T): void
  reject(error: unknown): void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

interface FakeTimers {
  readonly timers: ObservationTimers
  fire(): void
  pending(): number
}

function fakeTimers(): FakeTimers {
  const entries: { active: boolean; readonly callback: () => void }[] = []
  return {
    timers: {
      schedule(_milliseconds, callback) {
        const entry = { active: true, callback }
        entries.push(entry)
        return () => {
          entry.active = false
        }
      },
    },
    fire() {
      for (const entry of [...entries]) {
        if (!entry.active) continue
        entry.active = false
        entry.callback()
      }
    },
    pending() {
      return entries.filter((entry) => entry.active).length
    },
  }
}

async function until(check: () => boolean, attempts = 32): Promise<void> {
  for (let index = 0; index < attempts; index++) {
    if (check()) return
    await Promise.resolve()
  }
}

function handle(snapshotValue: unknown, close: () => Promise<void>): FakeObservationHandle {
  return { snapshot: snapshotValue, close }
}

describe("host observation port installation", () => {
  test("is absent when the host has no session.observe method", () => {
    expect(createHost(fakeHost().context).sessionObservation).toBeUndefined()
  })

  test("is wired from the real host context when observe exists", async () => {
    let closes = 0
    const host = fakeHost({
      observation: async () => handle(snapshot(), async () => {
        closes += 1
      }),
    })
    const ports = createHost(host.context)
    expect(ports.sessionObservation).toBeDefined()
    const evidence = await ports.sessionObservation!.read(REQUESTED)
    expect(evidence).toMatchObject({
      kind: "available",
      sessionID: REQUESTED,
      location: { directory: OBSERVED_LOCATION },
    })
    expect(closes).toBe(1)
  })
})

describe("typed snapshot evidence", () => {
  test("keeps the reported real location and metadata without touching the stream", async () => {
    let closes = 0
    const eventAccess = { read: false }
    const observed = {
      ...snapshot({
        forms: [{ id: "frm_1", sessionID: REQUESTED, status: "pending" }],
        retry: { attempt: 2, at: 90, errorType: "rate_limit" },
      }),
    }
    const host = fakeHost({
      location: "/tmp/opencode/fake-scope",
      observation: async () =>
        ({
          get snapshot() {
            return observed
          },
          get events(): never {
            eventAccess.read = true
            throw new Error("the event stream must not be read")
          },
          close: async () => {
            closes += 1
          },
        }) satisfies FakeObservationHandle & { readonly events: never },
    })
    const ports = createHost(host.context)
    const evidence = await ports.sessionObservation!.read(REQUESTED)
    expect(evidence).toMatchObject({
      kind: "available",
      location: { directory: OBSERVED_LOCATION },
      sessionID: REQUESTED,
      execution: { state: "idle", claimed: false },
      forms: [{ id: "frm_1", sessionID: REQUESTED, status: "pending" }],
      retry: { attempt: 2, at: 90, errorType: "rate_limit" },
      inbox: {
        cursor: 7,
        ordinal: 1,
        items: [{ id: "msg_1", type: "user", delivery: "queue" }],
      },
      cursor: { revision: 0, inbox: 7 },
      coverage: { execution: "exact", forms: "exact", retry: "exact", inbox: "exact" },
    })
    expect(eventAccess.read).toBe(false)
    expect(closes).toBe(1)
    expect(host.prompts).toEqual([])
    expect(host.generations).toEqual([])
    expect(host.interrupts).toEqual([])
    expect(host.transcriptReads).toEqual([])
    expect(host.lookups).toEqual([])
  })

  test("preserves coverage.inbox live instead of rewriting it to exact", async () => {
    const host = fakeHost({
      observation: async () =>
        handle(snapshot({ coverage: { execution: "exact", forms: "exact", retry: "exact", inbox: "live" } }), async () => {}),
    })
    const evidence = await sessionObservation(host.context.session)!.read(REQUESTED)
    expect(evidence).toMatchObject({ kind: "available", coverage: { inbox: "live" } })
  })

  test("maps every host unavailable reason and closes", async () => {
    for (const reason of ["session-missing", "cross-location", "unsupported"] as const) {
      let closes = 0
      const host = fakeHost({
        observation: async () => handle(unavailable(reason), async () => {
          closes += 1
        }),
      })
      expect(await sessionObservation(host.context.session)!.read(REQUESTED)).toMatchObject({
        kind: "unavailable",
        reason,
      })
      expect(closes).toBe(1)
    }
  })

  test("preserves non-idle execution facts and inbox metadata", async () => {
    const host = fakeHost({
      observation: async () =>
        handle(
          snapshot({
            execution: {
              state: "running",
              claimed: true,
              lastBusyAt: 10,
              lastIdleAt: 5,
              outcome: "interrupted",
            },
            inbox: {
              cursor: 9,
              ordinal: 4,
              items: [{ id: "msg_move", type: "move", delivery: "steer" }],
            },
            cursor: { revision: 3, inbox: 9 },
          }),
          async () => {},
        ),
    })
    expect(await sessionObservation(host.context.session)!.read(REQUESTED)).toMatchObject({
      kind: "available",
      execution: {
        state: "running",
        claimed: true,
        lastBusyAt: 10,
        lastIdleAt: 5,
        outcome: "interrupted",
      },
      inbox: {
        cursor: 9,
        ordinal: 4,
        items: [{ id: "msg_move", type: "move", delivery: "steer" }],
      },
      cursor: { revision: 3, inbox: 9 },
    })
  })

  test("accepts an explicit unavailable snapshot and still closes", async () => {
    let closes = 0
    const host = fakeHost({
      observation: async () => handle(unavailable("session-missing"), async () => {
        closes += 1
      }),
    })
    const evidence = await sessionObservation(host.context.session)!.read(REQUESTED)
    expect(evidence).toEqual({
      kind: "unavailable",
      contractVersion: 1,
      boot: "boot-a",
      incarnation: "incarnation-a",
      observedAt: 1_000,
      reason: "session-missing",
    })
    expect(closes).toBe(1)
  })
})

describe("strict decoding", () => {
  test("two reads open and close two fresh handles; nothing is cached", async () => {
    let opens = 0
    let closes = 0
    const host = fakeHost({
      observation: async () => {
        opens += 1
        const observedAt = 1_000 + opens
        return handle(snapshot({ observedAt }), async () => {
          closes += 1
        })
      },
    })
    const port = sessionObservation(host.context.session)!
    const first = await port.read(REQUESTED)
    const second = await port.read(REQUESTED)
    expect(first).toMatchObject({ kind: "available", observedAt: 1_001 })
    expect(second).toMatchObject({ kind: "available", observedAt: 1_002 })
    expect(opens).toBe(2)
    expect(closes).toBe(2)
    expect(port.diagnostics()).toEqual({
      pending: 0,
      active: 0,
      opens: 2,
      closes: 2,
      quarantined: null,
    })
  })

  test("rejects wrong contract, extra keys and leaked payloads", async () => {
    const host = fakeHost({
      observation: async () => handle({ ...snapshot(), payload: SECRET }, async () => {}),
    })
    const port = sessionObservation(host.context.session)!
    const evidence = await port.read(REQUESTED)
    expect(evidence).toEqual({ kind: "unknown", reason: "invalid-shape" })
    expect(JSON.stringify(evidence)).not.toContain(SECRET)
  })

  test("rejects extra keys inside retry instead of returning an error body", async () => {
    const host = fakeHost({
      observation: async () =>
        handle(
          snapshot({ retry: { attempt: 1, at: 2, errorType: "failed", message: SECRET } }),
          async () => {},
        ),
    })
    const evidence = await sessionObservation(host.context.session)!.read(REQUESTED)
    expect(evidence).toEqual({ kind: "unknown", reason: "invalid-shape" })
    expect(JSON.stringify(evidence)).not.toContain(SECRET)
  })

  test("rejects a different session and a different form session", async () => {
    const sessionMismatch = fakeHost({
      observation: async () => handle(snapshot({ sessionID: "ses_other" }), async () => {}),
    })
    expect(await sessionObservation(sessionMismatch.context.session)!.read(REQUESTED)).toEqual({
      kind: "unknown",
      reason: "session-mismatch",
    })

    const formMismatch = fakeHost({
      observation: async () =>
        handle(snapshot({ forms: [{ id: "frm_1", sessionID: "ses_other", status: "pending" }] }), async () => {}),
    })
    expect(await sessionObservation(formMismatch.context.session)!.read(REQUESTED)).toEqual({
      kind: "unknown",
      reason: "session-mismatch",
    })
  })

  test("rejects empty fences, non-finite integers and unknown enums", async () => {
    const cases: readonly [Record<string, unknown>, ObservationUnknownReason][] = [
      [snapshot({ boot: "" }), "empty-fence"],
      [snapshot({ incarnation: "" }), "empty-fence"],
      [{ ...unavailable("session-missing"), boot: "" }, "empty-fence"],
      [snapshot({ observedAt: Number.NaN }), "invalid-shape"],
      [snapshot({ inbox: { cursor: -1, ordinal: 1, items: [] } }), "invalid-shape"],
      [snapshot({ execution: { state: "idle", claimed: false, lastBusyAt: 1.5, lastIdleAt: null, outcome: null } }), "invalid-shape"],
      [snapshot({ execution: { state: "paused", claimed: false, lastBusyAt: null, lastIdleAt: null, outcome: null } }), "invalid-shape"],
      [snapshot({ inbox: { cursor: 7, ordinal: 1, items: [{ id: "m", type: "scheduled", delivery: "queue" }] } }), "invalid-shape"],
      [snapshot({ coverage: { execution: "exact", forms: "exact", retry: "exact", inbox: "guess" } }), "coverage-unknown"],
      [snapshot({ cursor: { revision: 0, inbox: 8 } }), "invalid-shape"],
      [unavailable("not-a-reason"), "invalid-shape"],
    ]
    for (const [value, reason] of cases) {
      const host = fakeHost({ observation: async () => handle(value, async () => {}) })
      const evidence = await sessionObservation(host.context.session)!.read(REQUESTED)
      expect(evidence, reason).toEqual({ kind: "unknown", reason })
    }
  })

  test("closes the handle even when the snapshot is rejected", async () => {
    let closes = 0
    const host = fakeHost({
      observation: async () => handle(snapshot({ boot: "" }), async () => {
        closes += 1
      }),
    })
    expect(await sessionObservation(host.context.session)!.read(REQUESTED)).toEqual({
      kind: "unknown",
      reason: "empty-fence",
    })
    expect(closes).toBe(1)
  })

  test("rejects a non-finite retry time", async () => {
    const host = fakeHost({
      observation: async () => handle(snapshot({ retry: { attempt: 1, at: Number.POSITIVE_INFINITY, errorType: "x" } }), async () => {}),
    })
    expect(await sessionObservation(host.context.session)!.read(REQUESTED)).toEqual({
      kind: "unknown",
      reason: "invalid-shape",
    })
  })
})

describe("open and close lifetime", () => {
  test("a pre-aborted signal does not open", async () => {
    let opens = 0
    const host = fakeHost({
      observation: async () => {
        opens += 1
        return handle(snapshot(), async () => {})
      },
    })
    const controller = new AbortController()
    controller.abort()
    const port = sessionObservation(host.context.session)!
    expect(await port.read(REQUESTED, { signal: controller.signal })).toEqual({
      kind: "unknown",
      reason: "aborted",
    })
    expect(opens).toBe(0)
    expect(port.diagnostics()).toEqual({ pending: 0, active: 0, opens: 0, closes: 0, quarantined: null })
  })

  test("aborting a blocked open returns bounded and closes the late handle", async () => {
    const opened = deferred<FakeObservationHandle>()
    const closed = deferred<void>()
    const host = fakeHost({
      observation: async () => opened.promise,
    })
    const port = sessionObservation(host.context.session)!
    const controller = new AbortController()
    const reading = port.read(REQUESTED, { signal: controller.signal })
    await Promise.resolve()
    controller.abort()
    expect(await reading).toEqual({ kind: "unknown", reason: "aborted" })
    expect(port.diagnostics()).toMatchObject({ pending: 1, opens: 0, closes: 0 })
    opened.resolve(
      handle(snapshot(), async () => {
        closed.resolve()
      }),
    )
    await closed.promise
    await until(() => port.diagnostics().pending === 0)
    expect(port.diagnostics()).toMatchObject({ pending: 0, active: 0, opens: 1, closes: 1 })
  })

  test("an open timeout quarantines and later closes the late handle", async () => {
    const timers = fakeTimers()
    const opened = deferred<FakeObservationHandle>()
    const closed = deferred<void>()
    const host = fakeHost({ observation: async () => opened.promise })
    const port = sessionObservation(host.context.session, {
      timers: timers.timers,
      openTimeoutMs: 5,
      closeTimeoutMs: 5,
    })!
    const reading = port.read(REQUESTED)
    await Promise.resolve()
    expect(timers.pending()).toBe(1)
    timers.fire()
    expect(await reading).toEqual({ kind: "unknown", reason: "timeout" })
    expect(port.diagnostics()).toMatchObject({ pending: 1, quarantined: "open-timeout" })
    expect(await port.read(REQUESTED)).toEqual({ kind: "unknown", reason: "quarantined" })
    opened.resolve(
      handle(snapshot(), async () => {
        closed.resolve()
      }),
    )
    await closed.promise
    await until(() => port.diagnostics().pending === 0)
    expect(port.diagnostics()).toMatchObject({ pending: 0, opens: 1, closes: 1 })
  })

  test("a throwing observe is open-failed, not quarantined", async () => {
    let calls = 0
    const host = fakeHost({
      observation: async () => {
        calls += 1
        if (calls === 1) throw new Error("boom")
        return handle(snapshot(), async () => {})
      },
    })
    const port = sessionObservation(host.context.session)!
    expect(await port.read(REQUESTED)).toEqual({ kind: "unknown", reason: "open-failed" })
    expect(port.diagnostics()).toMatchObject({ pending: 0, quarantined: null })
    expect(await port.read(REQUESTED)).toMatchObject({ kind: "available" })
  })

  test("a close throw is unknown and quarantines the port", async () => {
    let opens = 0
    const host = fakeHost({
      observation: async () => {
        opens += 1
        return handle(snapshot(), async () => {
          throw new Error("close boom")
        })
      },
    })
    const port = sessionObservation(host.context.session)!
    expect(await port.read(REQUESTED)).toEqual({ kind: "unknown", reason: "close-failed" })
    expect(port.diagnostics()).toMatchObject({ pending: 0, quarantined: "close-failed" })
    expect(await port.read(REQUESTED)).toEqual({ kind: "unknown", reason: "quarantined" })
    expect(opens).toBe(1)
  })

  test("a close timeout returns bounded, quarantines, and tracks the real end", async () => {
    const timers = fakeTimers()
    const closeStarted = deferred<void>()
    const closeFinished = deferred<void>()
    const host = fakeHost({
      observation: async () =>
        handle(snapshot(), async () => {
          closeStarted.resolve()
          await closeFinished.promise
        }),
    })
    const port = sessionObservation(host.context.session, {
      timers: timers.timers,
      openTimeoutMs: 5,
      closeTimeoutMs: 5,
    })!
    const reading = port.read(REQUESTED)
    await closeStarted.promise
    timers.fire()
    expect(await reading).toEqual({ kind: "unknown", reason: "close-timeout" })
    expect(port.diagnostics()).toMatchObject({ pending: 1, active: 1, quarantined: "close-timeout" })
    expect(await port.read(REQUESTED)).toEqual({ kind: "unknown", reason: "quarantined" })
    closeFinished.resolve()
    await until(() => port.diagnostics().pending === 0)
    expect(port.diagnostics()).toMatchObject({ pending: 0, active: 0, opens: 1, closes: 1 })
  })

  test("a second concurrent read quarantines before opening a second handle", async () => {
    const opened = deferred<FakeObservationHandle>()
    const closed = deferred<void>()
    const host = fakeHost({ observation: async () => opened.promise })
    const port = sessionObservation(host.context.session, { maxActive: 1 })!
    const first = port.read(REQUESTED)
    await Promise.resolve()
    expect(await port.read(REQUESTED)).toEqual({ kind: "unknown", reason: "busy" })
    expect(port.diagnostics().quarantined).toBe("too-many-active")
    opened.resolve(
      handle(snapshot(), async () => {
        closed.resolve()
      }),
    )
    expect(await first).toMatchObject({ kind: "available" })
    await closed.promise
    await until(() => port.diagnostics().pending === 0)
    expect(await port.read(REQUESTED)).toEqual({ kind: "unknown", reason: "quarantined" })
  })
})
