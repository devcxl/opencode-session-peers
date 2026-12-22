/**
 * Tracks the servers this probe run actually started.
 *
 * A server is confirmed stopped only when the process is gone **and** its port
 * is closed. A failed or timed-out stop stays tracked: the run must not start a
 * later phase on top of it, and the final cleanup must retry it. The ledger
 * never calls the stop function for a handle it did not track, so it cannot
 * touch a process from the live service or another run.
 */

export interface StopFacts {
  readonly stopped: boolean
  readonly portClosed: boolean
  readonly observed: string
}

export type StopFunction<T> = (handle: T) => Promise<StopFacts>

export type TrackState = "running" | "stopped" | "unconfirmed"

export interface TrackedHandle<T> {
  readonly phase: string
  readonly handle: T
  state: TrackState
  attempts: number
  last: StopFacts | null
}

export interface StopAttempt {
  /** True only when the process is gone and the port is closed. */
  readonly confirmed: boolean
  /** False when the handle was never added to this ledger; the stop function was not called. */
  readonly tracked: boolean
  readonly facts: StopFacts
}

const failureFacts = (error: unknown): StopFacts => ({
  stopped: false,
  portClosed: false,
  observed: `stop threw: ${error instanceof Error ? error.message : String(error)}`.slice(0, 240),
})

const untrackedFacts: StopFacts = {
  stopped: false,
  portClosed: false,
  observed: "handle was not tracked by this run",
}

/** Stops one phase and refuses to let the caller start the next phase on failure. */
export async function stopOrThrow<T>(ledger: InstanceLedger<T>, handle: T, phase: string): Promise<void> {
  const stopped = await ledger.stop(handle)
  if (!stopped.confirmed) throw new Error(`${phase} server did not stop: ${stopped.facts.observed}`)
}

export class InstanceLedger<T> {
  readonly records: TrackedHandle<T>[] = []

  constructor(private readonly stopHandle: StopFunction<T>) {}

  add(phase: string, handle: T): TrackedHandle<T> {
    const existing = this.find(handle)
    if (existing !== undefined) return existing
    const record: TrackedHandle<T> = {
      phase,
      handle,
      state: "running",
      attempts: 0,
      last: null,
    }
    this.records.push(record)
    return record
  }

  async stop(handle: T): Promise<StopAttempt> {
    const record = this.find(handle)
    if (record === undefined)
      return { confirmed: false, tracked: false, facts: untrackedFacts }
    if (record.state === "stopped")
      return { confirmed: true, tracked: true, facts: record.last ?? untrackedFacts }
    return await this.attempt(record)
  }

  get unconfirmed(): readonly TrackedHandle<T>[] {
    return this.records.filter((record) => record.state !== "stopped")
  }

  /**
   * One bounded retry over every still-unconfirmed tracked handle. Handles that
   * already stopped are skipped; untracked handles are unreachable here.
   */
  async stopUnconfirmed(): Promise<{ readonly confirmed: boolean; readonly records: readonly TrackedHandle<T>[] }> {
    for (const record of this.unconfirmed) await this.attempt(record)
    return { confirmed: this.unconfirmed.length === 0, records: this.records }
  }

  private find(handle: T): TrackedHandle<T> | undefined {
    return this.records.find((record) => record.handle === handle)
  }

  private async attempt(record: TrackedHandle<T>): Promise<StopAttempt> {
    record.attempts++
    let facts: StopFacts
    try {
      facts = await this.stopHandle(record.handle)
    } catch (error) {
      facts = failureFacts(error)
    }
    record.last = facts
    const confirmed = facts.stopped && facts.portClosed
    record.state = confirmed ? "stopped" : "unconfirmed"
    return { confirmed, tracked: true, facts }
  }
}
