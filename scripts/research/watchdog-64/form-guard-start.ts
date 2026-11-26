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
} from "../../harness/instance.ts"
import type { ScratchLayout } from "../../harness/paths.ts"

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
  } finally {
    closeSync(logFd)
  }
  const pid = child.pid
  if (pid === undefined) throw new Error("spawn-no-pid")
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
  return { handle, child }
}

export async function awaitFormGuardBoot(
  spawned: FormGuardSpawned,
  bootTimeoutMs: number,
  deps: FormGuardStartDeps = defaults,
): Promise<void> {
  await deps.waitBoot({
    url: spawned.handle.url,
    password: spawned.handle.password,
    child: spawned.child,
    bootTimeoutMs,
    log: spawned.handle.log,
  })
  if (!deps.exists(spawned.handle.layout.database)) throw new Error("database-missing")
}
