/**
 * The internal shutdown coordinator.
 *
 * The executor's close is only a provisional local drain. Global quiescence is
 * a shutdown fact: only after executor, observer and application have all
 * settled may the ledger write its proof. If the bounded wait times out, the
 * coordinator keeps the ledger open in the background until every tracked
 * promise really ends; it still writes no proof and never blocks the host
 * unload on an unbounded await.
 */

import type { ExecutorStopReport } from "./executor.ts"

export interface ShutdownSettled {
  readonly drained: boolean
  readonly timedOut: boolean
  readonly pending: number
}

export interface ShutdownExecutor {
  close(options?: { readonly timeoutMs?: number }): Promise<ExecutorStopReport>
  finalizeQuiescence(input: { readonly allDrained: boolean }): Promise<ExecutorStopReport>
  whenSettled(): Promise<void>
}

export interface ShutdownParticipant {
  settled(timeoutMs?: number): Promise<ShutdownSettled>
  whenSettled(): Promise<void>
  dispose(): void
}

export interface ShutdownOptions {
  readonly executor?: ShutdownExecutor
  readonly observer?: ShutdownParticipant
  readonly watch?: ShutdownParticipant
  readonly timeoutMs?: number
  /** Close the ledger exactly once; the caller supplies the actual handle. */
  readonly disposeLedger: () => void
  readonly warn?: (message: string) => void
}

export interface ShutdownCleanup {
  /** All real in-flight work ended and the ledger was released. */
  readonly settled: boolean
  readonly released: boolean
}

export interface ShutdownResult {
  readonly outcome: "drained" | "retained"
  readonly report: ExecutorStopReport | undefined
  /** Resolves only after late work ends; no proof is written in the retained case. */
  readonly cleanup: Promise<ShutdownCleanup>
}

export async function coordinateWatchShutdown(options: ShutdownOptions): Promise<ShutdownResult> {
  const timeoutMs = options.timeoutMs ?? 10_000
  let released = false
  const release = (): void => {
    if (released) return
    released = true
    options.disposeLedger()
  }

  const [stop, observerSettled, serviceSettled] = await Promise.all([
    options.executor?.close({ timeoutMs }),
    options.observer?.settled(timeoutMs),
    options.watch?.settled(timeoutMs),
  ])
  const drained =
    (stop === undefined || stop.drained) &&
    (observerSettled === undefined || observerSettled.drained) &&
    (serviceSettled === undefined || serviceSettled.drained)

  let report = stop
  if (drained && options.executor !== undefined) {
    try {
      report = await options.executor.finalizeQuiescence({ allDrained: true })
    } catch {
      options.warn?.("the executor quiescence finalizer failed; no proof was reported")
    }
  }
  if (drained) {
    release()
    return {
      outcome: "drained",
      report,
      cleanup: Promise.resolve({ settled: true, released: true }),
    }
  }

  const cleanup = Promise.allSettled([
    options.executor?.whenSettled(),
    options.observer?.whenSettled(),
    options.watch?.whenSettled(),
  ]).then(() => {
    // Late accepted/unknown facts were allowed to land; no proof is created.
    release()
    return { settled: true, released: true }
  })
  return { outcome: "retained", report, cleanup }
}
