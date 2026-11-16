/**
 * Internal shutdown coordination: provisional executor drain is not global
 * quiescence. Proof is written only after observer/service/executor all settle;
 * on timeout the ledger is retained and released after late work ends.
 */

import { describe, expect, test } from "bun:test"

import { coordinateWatchShutdown } from "../src/watch/shutdown.ts"
import type { ExecutorStopReport } from "../src/watch/executor.ts"

function report(overrides: Partial<ExecutorStopReport> = {}): ExecutorStopReport {
  return {
    stopped: true,
    drained: true,
    timedOut: false,
    quiesced: false,
    inFlightAtStop: 0,
    inventory: "available",
    barrier: "stored",
    proof: "none",
    tasks: [],
    reason: null,
    ...overrides,
  }
}

describe("shutdown coordinator", () => {
  test("does not finalize while the service is still pending, then releases after late settle", async () => {
    let finalizeCalls = 0
    let release: (() => void) | undefined
    const late = new Promise<void>((resolve) => {
      release = resolve
    })
    let disposed = 0
    const result = await coordinateWatchShutdown({
      executor: {
        close: async () => report(),
        finalizeQuiescence: async () => {
          finalizeCalls += 1
          return report({ quiesced: true, proof: "empty" })
        },
        whenSettled: async () => late,
      },
      observer: {
        settled: async () => ({ drained: true, timedOut: false, pending: 0 }),
        whenSettled: async () => {},
        dispose() {},
      },
      watch: {
        settled: async () => ({ drained: false, timedOut: true, pending: 1 }),
        whenSettled: async () => late,
        dispose() {},
      },
      disposeLedger: () => {
        disposed += 1
      },
      timeoutMs: 1,
    })
    expect(result.outcome).toBe("retained")
    expect(finalizeCalls).toBe(0)
    expect(disposed).toBe(0)
    release?.()
    expect(await result.cleanup).toEqual({ settled: true, released: true })
    expect(disposed).toBe(1)
  })

  test("a fully drained chain finalizes once and releases once", async () => {
    let finalizeCalls = 0
    let disposed = 0
    const result = await coordinateWatchShutdown({
      executor: {
        close: async () => report(),
        finalizeQuiescence: async () => {
          finalizeCalls += 1
          return report({ quiesced: true, proof: "stored" })
        },
        whenSettled: async () => {},
      },
      observer: {
        settled: async () => ({ drained: true, timedOut: false, pending: 0 }),
        whenSettled: async () => {},
        dispose() {},
      },
      watch: {
        settled: async () => ({ drained: true, timedOut: false, pending: 0 }),
        whenSettled: async () => {},
        dispose() {},
      },
      disposeLedger: () => {
        disposed += 1
      },
      timeoutMs: 1_000,
    })
    expect(result.outcome).toBe("drained")
    expect(result.report).toMatchObject({ quiesced: true, proof: "stored" })
    expect(finalizeCalls).toBe(1)
    expect(disposed).toBe(1)
    expect(await result.cleanup).toEqual({ settled: true, released: true })
  })
})
