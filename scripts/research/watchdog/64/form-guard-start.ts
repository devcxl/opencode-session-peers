/**
 * W10-specific tracked spawn adapter. The handle is returned immediately after
 * spawn so the caller can register it in the ledger before waiting for boot.
 */

import { spawn, type ChildProcess } from "node:child_process"
import { closeSync, existsSync, openSync, readFileSync } from "node:fs"

import {
  instanceEnvironment,
  isAlive as harnessIsAlive,
  isPortOpen as harnessIsPortOpen,
  pickFreePort as harnessPickFreePort,
  sleep as harnessSleep,
  waitForBoot as harnessWaitForBoot,
  type InstanceHandle,
  type StopOutcome,
} from "../../../harness/instance.ts"
import type { ScratchLayout } from "../../../harness/paths.ts"
import { InstanceLedger, type TrackState, type TrackedHandle } from "./cleanup.ts"

export interface FormGuardStartOptions {
  readonly layout: ScratchLayout
  readonly password: string
  readonly opencodeBin: string
  readonly bootTimeoutMs: number
  readonly env: NodeJS.ProcessEnv
}

export interface FormGuardStartDeps {
  readonly pickPort: () => Promise<number>
  readonly spawn: typeof spawn
  readonly waitBoot: typeof harnessWaitForBoot
  readonly exists: (path: string) => boolean
  readonly isAlive: (pid: number) => boolean
  readonly isPortOpen: (port: number) => Promise<boolean>
  readonly sleep: (ms: number) => Promise<void>
}

const defaults: FormGuardStartDeps = {
  pickPort: harnessPickFreePort,
  spawn,
  waitBoot: harnessWaitForBoot,
  exists: existsSync,
  isAlive: harnessIsAlive,
  isPortOpen: harnessIsPortOpen,
  sleep: harnessSleep,
}

const HOSTNAME = "127.0.0.1"
const STOP_GRACE_MS = 10_000
const KILL_GRACE_MS = 2_000

export type FormGuardSpawnCode = "spawn-failed" | "spawn-no-pid" | "spawn-error"

export class FormGuardSpawnError extends Error {
  constructor(
    readonly code: FormGuardSpawnCode,
    message: string,
  ) {
    super(message)
    this.name = "FormGuardSpawnError"
  }
}

function signalGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal)
  } catch {
    try {
      process.kill(pid, signal)
    } catch {
      // Already gone; the caller re-checks liveness.
    }
  }
}

async function waitGone(pid: number, timeoutMs: number, deps: FormGuardStartDeps): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!deps.isAlive(pid)) return true
    await deps.sleep(50)
  }
  return !deps.isAlive(pid)
}

export async function stopFormGuardInstance(
  pid: number,
  port: number,
  deps: FormGuardStartDeps = defaults,
): Promise<StopOutcome> {
  const observations: string[] = []
  let stopped = !deps.isAlive(pid)
  if (!stopped) {
    signalGroup(pid, "SIGTERM")
    stopped = await waitGone(pid, STOP_GRACE_MS, deps)
    observations.push(stopped ? "stopped after SIGTERM" : `still alive after SIGTERM + ${STOP_GRACE_MS} ms`)
  }
  if (!stopped) {
    signalGroup(pid, "SIGKILL")
    stopped = await waitGone(pid, KILL_GRACE_MS, deps)
    observations.push(stopped ? "stopped after SIGKILL" : "survived SIGKILL")
  }
  const portClosed = !(await deps.isPortOpen(port))
  if (!portClosed) observations.push(`port ${port} still accepts connections`)
  return { stopped, portClosed, observed: observations.join("; ") || "no process to stop" }
}

export interface FormGuardSpawned {
  readonly handle: InstanceHandle
  readonly child: ChildProcess
  /** Any asynchronous `error` emitted by the child, captured so it cannot crash the runner. */
  readonly spawnError: () => Error | null
}

export interface TrackedStopSnapshot {
  /** True only when the process is gone and the port is closed. */
  readonly confirmed: boolean
  readonly state: TrackState
  readonly stopped: boolean
  readonly portClosed: boolean
  readonly observed: string
}

export interface TrackedCleanupResult {
  readonly tracked: boolean
  readonly confirmed: boolean
  /** One entry per stop attempt made by this helper, in order. */
  readonly rounds: readonly TrackedStopSnapshot[]
}

const trackState = (record: TrackedHandle<InstanceHandle>): TrackedStopSnapshot => ({
  confirmed: record.state === "stopped",
  state: record.state,
  stopped: record.last?.stopped ?? false,
  portClosed: record.last?.portClosed ?? false,
  observed: record.last?.observed ?? "not stopped",
})

/**
 * Final cleanup for one phase already registered in the ledger. It retries the
 * same tracked handle at most once when the first stop is unconfirmed, keeps a
 * snapshot of every round, and never reaches a handle this run did not track.
 */
export async function cleanupTrackedPhase(
  ledger: InstanceLedger<InstanceHandle>,
  phase = "candidate",
): Promise<TrackedCleanupResult> {
  const record = ledger.records.find((entry) => entry.phase === phase)
  if (record === undefined) return { tracked: false, confirmed: false, rounds: [] }
  const rounds: TrackedStopSnapshot[] = []
  let result = await ledger.stop(record.handle)
  rounds.push(trackState(record))
  if (!result.confirmed) {
    result = await ledger.stop(record.handle)
    rounds.push(trackState(record))
  }
  return { tracked: true, confirmed: result.confirmed, rounds }
}

export async function spawnFormGuardInstance(
  options: FormGuardStartOptions,
  deps: FormGuardStartDeps = defaults,
): Promise<FormGuardSpawned> {
  const port = await deps.pickPort()
  const url = `http://${HOSTNAME}:${port}`
  const logFd = openSync(options.layout.serverLog, "a")
  let child: ChildProcess
  try {
    child = deps.spawn(
      options.opencodeBin,
      ["serve", "--hostname", HOSTNAME, "--port", String(port), "--print-logs", "--log-level", "info"],
      {
        cwd: options.layout.root,
        env: instanceEnvironment(options.layout, options.password, options.env),
        stdio: ["ignore", logFd, logFd],
        detached: true,
      },
    )
  } catch (error) {
    throw new FormGuardSpawnError("spawn-failed", error instanceof Error ? error.message : "spawn threw")
  } finally {
    closeSync(logFd)
  }
  let spawnError: Error | null = null
  const watchable = child as ChildProcess & {
    on?: (event: "error", listener: (error: Error) => void) => unknown
  }
  if (typeof watchable.on === "function") {
    watchable.on("error", (error) => {
      spawnError = error
    })
  }
  const pid = child.pid
  if (pid === undefined) {
    throw new FormGuardSpawnError(
      spawnError === null ? "spawn-no-pid" : "spawn-error",
      spawnError === null ? "spawn returned no pid" : "spawn emitted an error before returning a pid",
    )
  }
  const handle: InstanceHandle = {
    pid,
    port,
    url,
    password: options.password,
    layout: options.layout,
    log: () => {
      try {
        return readFileSync(options.layout.serverLog, "utf8")
      } catch {
        return ""
      }
    },
    stop: () => stopFormGuardInstance(pid, port, deps),
  }
  return { handle, child, spawnError: () => spawnError }
}

export async function awaitFormGuardBoot(
  spawned: FormGuardSpawned,
  bootTimeoutMs: number,
  deps: FormGuardStartDeps = defaults,
): Promise<void> {
  if (spawned.spawnError() !== null) throw new FormGuardSpawnError("spawn-error", "spawn emitted an error")
  try {
    await deps.waitBoot({
      url: spawned.handle.url,
      password: spawned.handle.password,
      child: spawned.child,
      bootTimeoutMs,
      log: spawned.handle.log,
    })
  } catch (error) {
    if (spawned.spawnError() !== null) throw new FormGuardSpawnError("spawn-error", "spawn emitted an error")
    throw error
  }
  if (spawned.spawnError() !== null) throw new FormGuardSpawnError("spawn-error", "spawn emitted an error")
  if (!deps.exists(spawned.handle.layout.database)) throw new Error("database-missing")
}
