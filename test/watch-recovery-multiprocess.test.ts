/**
 * Real-process checks at the agreed ledger seam, not a host/runtime capability
 * claim. The parent releases two already-open workers at one IPC barrier.
 */
import { describe, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { spawn } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createInterface } from "node:readline"

import { openWatchLedger, type WatchLedger } from "../src/watch/ledger.ts"

const runtimeDB = new Database(":memory:")
const runtime = runtimeDB.query("SELECT sqlite_version() AS version").get() as { version: string }
runtimeDB.close()
const parts = runtime.version.split(".").map(Number)
const safe = parts[0]! > 3 || (parts[0] === 3 && (parts[1]! > 51 || (parts[1] === 51 && parts[2]! >= 3)))
const describeProcesses = safe ? describe : describe.skip
type Confirm = Parameters<WatchLedger["confirmRecovery"]>[0]

interface WorkerResult {
  readonly ok: boolean
  readonly code: string | null
}

function worker(path: string, confirm: Confirm) {
  const child = spawn(process.execPath, [join(import.meta.dir, "fixtures/watch-recovery-process.ts")], {
    cwd: import.meta.dir,
    stdio: ["pipe", "pipe", "pipe"],
    // No host discovery, inherited plugin configuration or provider credentials.
    env: { PATH: "/usr/bin:/bin", TMPDIR: tmpdir() },
  })
  const lines = createInterface({ input: child.stdout })
  let markReady!: (pid: number) => void
  let markResult!: (result: WorkerResult) => void
  let failReady!: (error: Error) => void
  let failResult!: (error: Error) => void
  const ready = new Promise<number>((resolve, reject) => { markReady = resolve; failReady = reject })
  const result = new Promise<WorkerResult>((resolve, reject) => { markResult = resolve; failResult = reject })
  // Killed-before-confirm is intentional; always attach rejection handlers.
  void ready.catch(() => {})
  void result.catch(() => {})
  const fail = (): void => {
    const error = new Error("isolated ledger worker failed")
    failReady(error)
    failResult(error)
  }
  const timer = setTimeout(() => { fail(); child.kill("SIGKILL") }, 8_000)
  child.on("error", fail)
  child.stderr.on("data", fail)
  lines.on("line", (line) => {
    try {
      const value = JSON.parse(line) as { kind: string; pid: number; ok: boolean; code: string | null }
      if (value.kind === "ready") markReady(value.pid)
      else if (value.kind === "result") markResult({ ok: value.ok, code: value.code })
      else fail()
    } catch { fail() }
  })
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    // close follows stdout drain and also fires when process creation fails.
    child.once("close", (code, signal) => {
      clearTimeout(timer)
      lines.close()
      fail()
      resolve({ code, signal })
    })
  })
  child.stdin.on("error", fail)
  child.stdin.write(`${JSON.stringify({ path, confirm })}\n`)
  return {
    ready,
    result,
    exited,
    confirm: () => child.stdin.end("confirm\n"),
    async stop() {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
      await exited
    },
  }
}

function open(path: string): WatchLedger {
  const opened = openWatchLedger({ path, busyTimeoutMs: 2_000, openAttempts: 20, now: () => 1_000 })
  if (!opened.ok) throw new Error(`${opened.code}: ${opened.detail}`)
  return opened.ledger
}

function seed(ledger: WatchLedger) {
  const enrolled = ledger.enroll({
    requestId: "multiprocess",
    initiatorSessionId: "ses_a",
    targetSessionId: "ses_a",
    goal: "preserve the original task",
    mode: "alert",
    ownerActivation: "old-owner",
  })
  if (!enrolled.ok) throw new Error(enrolled.code)
  const paused = ledger.control({
    taskId: enrolled.value.task.taskID,
    callerSessionId: "ses_a",
    expectedVersion: enrolled.value.task.version,
    operation: "pause",
  })
  if (!paused.ok) throw new Error(paused.code)
  const task = paused.value.task
  const stopping = ledger.beginExecutorStop({
    tasks: [{ taskID: task.taskID, generation: task.generation, ownerActivation: task.ownerActivation }],
    at: 1_000,
    inFlightAtStop: 0,
  })
  if (!stopping.ok) throw new Error(stopping.code)
  const stopped = ledger.completeExecutorStop({
    taskID: task.taskID,
    generation: task.generation,
    ownerActivation: task.ownerActivation,
    at: 1_000,
    inFlightAtStop: 0,
  })
  if (!stopped.ok) throw new Error(stopped.code)
  const binding = {
    taskId: task.taskID,
    callerSessionId: "ses_a",
    oldOwnerActivation: task.ownerActivation,
    oldGeneration: task.generation,
    expectedVersion: task.version,
    newOwnerActivation: "new-owner",
    targetSessionId: task.targetSessionID,
    directory: "/tmp/opencode/multiprocess",
    peerScope: "default",
    mode: "alert" as const,
    intent: "transfer-only" as const,
  }
  const prepared = ledger.prepareRecovery({ ...binding, at: 1_000 })
  if (!prepared.ok) throw new Error(prepared.code)
  const confirm: Confirm = {
    ...binding,
    challenge: prepared.value.challenge,
    termsDigest: prepared.value.termsDigest,
    at: 1_001,
  }
  return { task, confirm }
}

describeProcesses("recovery across real ledger processes", () => {
  test("two released processes consume one challenge only once and keep the paused task", async () => {
    const root = mkdtempSync(join(tmpdir(), "watch-recovery-process-"))
    const path = join(root, "watch-ledger.sqlite3")
    const ledger = open(path)
    const workers: ReturnType<typeof worker>[] = []
    try {
      const { task, confirm } = seed(ledger)
      workers.push(worker(path, confirm), worker(path, confirm))
      const pids = await Promise.all(workers.map((item) => item.ready))
      expect(new Set(pids).size).toBe(2)
      expect(pids).not.toContain(process.pid)
      for (const item of workers) item.confirm()
      const results = await Promise.all(workers.map((item) => item.result))
      expect(results.filter((item) => item.ok)).toHaveLength(1)
      expect(results.filter((item) => !item.ok)).toEqual([{ ok: false, code: "grant_expired" }])
      expect(await Promise.all(workers.map((item) => item.exited))).toEqual([
        { code: 0, signal: null }, { code: 0, signal: null },
      ])
      expect(ledger.show({ sessionID: "ses_a", taskID: task.taskID })).toMatchObject({
        ok: true,
        value: {
          taskID: task.taskID,
          goal: task.goal,
          targetSessionID: task.targetSessionID,
          watchState: "paused",
          generation: task.generation + 1,
          version: task.version + 1,
          ownerActivation: "new-owner",
          attemptsUsed: task.attemptsUsed,
        },
      })
      expect(ledger.recoveryAudit(task.taskID)).toMatchObject({
        ok: true, value: { oldOwnerActivation: "old-owner", newOwnerActivation: "new-owner" },
      })
    } finally {
      await Promise.all(workers.map((item) => item.stop()))
      ledger.close()
      rmSync(root, { recursive: true, force: true })
    }
  }, 15_000)

  test("SIGKILL before confirm leaves ownership and audit unchanged; reopen can consume the durable challenge", async () => {
    const root = mkdtempSync(join(tmpdir(), "watch-recovery-kill-"))
    const path = join(root, "watch-ledger.sqlite3")
    let ledger = open(path)
    const workers: ReturnType<typeof worker>[] = []
    try {
      const { task, confirm } = seed(ledger)
      const killed = worker(path, confirm)
      workers.push(killed)
      await killed.ready
      await killed.stop()
      expect(await killed.exited).toEqual({ code: null, signal: "SIGKILL" })
      ledger.close()
      ledger = open(path)
      expect(ledger.show({ sessionID: "ses_a", taskID: task.taskID })).toMatchObject({
        ok: true, value: { ownerActivation: "old-owner", generation: task.generation, version: task.version },
      })
      expect(ledger.recoveryAudit(task.taskID)).toEqual({ ok: true, value: null })
      const replacement = worker(path, confirm)
      workers.push(replacement)
      await replacement.ready
      replacement.confirm()
      expect(await replacement.result).toEqual({ ok: true, code: null })
      expect(await replacement.exited).toEqual({ code: 0, signal: null })
      expect(ledger.confirmRecovery(confirm)).toMatchObject({ ok: false, code: "grant_expired" })
    } finally {
      await Promise.all(workers.map((item) => item.stop()))
      ledger.close()
      rmSync(root, { recursive: true, force: true })
    }
  }, 15_000)
})
