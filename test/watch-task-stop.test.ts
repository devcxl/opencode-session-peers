/**
 * One-task pause/drain tracer: service.control fences only that task, persists
 * one stopping barrier, and proves it without closing the activation or
 * stopping another task's observation.
 */

import { afterEach, describe, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { createHost } from "../src/host/index.ts"
import { createCorrectionExecutor } from "../src/watch/executor.ts"
import { createWatchObserver } from "../src/watch/observe.ts"
import { createTaskStopCoordinator, type TaskStopCoordinator } from "../src/watch/task-stop.ts"
import { createWatchApplication } from "../src/watch/service.ts"
import { correctionGateWithVerifiedTuples } from "../src/watch/correction.ts"
import { sessionAtLocation } from "../src/watch/access.ts"
import { openWatchLedger, type WatchLedger } from "../src/watch/ledger.ts"
import { fakeHost } from "./fake-host.ts"

const runtimeVersion = (() => {
  const db = new Database(":memory:")
  const row = db.query("SELECT sqlite_version() AS version").get() as { version: string }
  db.close()
  return row.version
})()
const safeRuntime = (() => {
  const left = runtimeVersion.split(".").map((part) => Number.parseInt(part, 10))
  const right = [3, 51, 3]
  for (let index = 0; index < 3; index += 1) {
    const a = left[index] ?? 0
    const b = right[index] ?? 0
    if (a !== b) return a > b
  }
  return true
})()
const describeStop = safeRuntime ? describe : describe.skip

const scratch: string[] = []
afterEach(() => {
  for (const directory of scratch.splice(0)) rmSync(directory, { recursive: true, force: true })
})

const TASK_A = "ses_task_a"
const TASK_B = "ses_task_b"
const TASK_C = "ses_task_c"
const WATCH_OPTIONS = {
  idleMs: 2_000,
  runningSilentMs: 10_000,
  waitOverdueMs: 60_000,
  tickMs: 1_000,
  correctionObservationMs: 5 * 60_000,
  correctionWindowMs: 20 * 60_000,
}

describeStop("one-task pause/drain", () => {
  test("task A fences and proves while task B keeps sampling and activation stays open", async () => {
    const state = mkdtempSync(join(tmpdir(), "session-peers-task-stop-"))
    scratch.push(state)
    const host = fakeHost({ sessions: [TASK_A, TASK_B, TASK_C], caller: TASK_A })
    const ports = createHost(host.context)
    const directory = ports.location.directory
    const path = join(state, "watch-ledger.sqlite3")
    let observer: ReturnType<typeof createWatchObserver> | undefined
    let coordinator: TaskStopCoordinator | undefined
    const app = createWatchApplication({
      ledgerPath: path,
      activationID: "activation-a",
      runtime: { appName: "opencode", appVersion: "2.3.0", platform: "linux", arch: "x64" },
      now: () => ports.scheduler.now(),
      sessionAtLocation: (sessionID) => sessionAtLocation(ports.sessions, sessionID, directory),
      observationFor: (taskID) => observer?.observationFor(taskID) ?? null,
      onTaskPaused: (task) => coordinator?.begin(task),
    })
    const authority = app.correctionAuthority()
    if (authority === undefined) throw new Error(`no authority: ${app.status().reason ?? "unknown"}`)
    const sent: unknown[] = []
    const executor = createCorrectionExecutor({
      authority,
      observationFor: (taskID) => observer?.observationFor(taskID) ?? null,
      refreshObservation: async (taskID) => (await observer?.refresh(taskID)) ?? null,
      sameLocation: async (sessionID) => sessionAtLocation(ports.sessions, sessionID, directory),
      runtime: () => ({
        appVersion: "2.3.0",
        platform: "linux",
        arch: "x64",
        sqliteVersion: "3.53.4",
        journalMode: "wal",
        synchronous: 2,
        busyTimeoutMs: 500,
        filesystem: "tmpfs",
      }),
      gate: correctionGateWithVerifiedTuples(["2.3.0/linux/x64"]),
      delivery: {
        async send(request) {
          sent.push(request)
          return { kind: "accepted", admissionID: "task-stop" }
        },
      },
      activationID: "activation-a",
      now: () => ports.scheduler.now(),
      warn: () => {},
    })
    const sampled = new Map<string, number>()
    observer = createWatchObserver({
      config: WATCH_OPTIONS,
      directory,
      sessions: ports.sessions,
      permissions: ports.permissions,
      events: ports.events,
      scheduler: ports.scheduler,
      store: app,
      asks: ports.storage.asks,
      replies: ports.storage.replies,
      onSample: (taskID) => {
        sampled.set(taskID, (sampled.get(taskID) ?? 0) + 1)
        executor.kick(taskID)
      },
      warn: () => {},
    })
    coordinator = createTaskStopCoordinator({ executor, observer, timeoutMs: 150 })
    observer.start()
    const ledgerResult = openWatchLedger({ path, busyTimeoutMs: 2_000, openAttempts: 20, now: () => host.now() })
    if (!ledgerResult.ok) throw new Error(`${ledgerResult.code}: ${ledgerResult.detail}`)
    const ledger: WatchLedger = ledgerResult.ledger
    try {
      const enroll = (sessionID: string, requestID: string) => {
        const enrolled = app.enroll({ callerSessionID: sessionID, requestID, goal: `goal ${sessionID}` })
        if (!enrolled.ok || enrolled.task === null) throw new Error(JSON.stringify(enrolled.failure))
        const began = app.report({
          callerSessionID: sessionID,
          taskID: enrolled.task.taskID,
          expectedVersion: enrolled.task.version,
          reportID: `${requestID}-begin`,
          kind: "begin",
          evidence: {},
        })
        if (!began.ok || began.task === null) throw new Error(JSON.stringify(began.failure))
        return began.task
      }
      const taskA = enroll(TASK_A, "task-a")
      const taskB = enroll(TASK_B, "task-b")
      const recordA = ledger.show({ taskID: taskA.taskID, sessionID: TASK_A })
      const recordB = ledger.show({ taskID: taskB.taskID, sessionID: TASK_B })
      if (!recordA.ok || recordA.value === null || !recordB.ok || recordB.value === null) {
        throw new Error("task records missing")
      }
      await host.advance(1_000)
      await host.advance(1_000)
      const beforeB = sampled.get(taskB.taskID) ?? 0

      const paused = app.control({
        callerSessionID: TASK_A,
        taskID: taskA.taskID,
        expectedVersion: taskA.version,
        operation: "pause",
      })
      if (!paused.ok || paused.task === null) throw new Error(JSON.stringify(paused.failure))
      expect(observer.observationFor(taskA.taskID)).toBeNull()
      expect(sent).toEqual([])

      const settled = await app.settled(2_000)
      expect(settled.drained).toBe(true)
      expect(app.isClosing()).toBe(false)
      expect(
        ledger.executorStopState({
          taskID: recordA.value.taskID,
          generation: recordA.value.generation,
          ownerActivation: recordA.value.ownerActivation,
        }),
      ).toMatchObject({ ok: true, value: { state: "quiesced" } })
      expect(
        ledger.executorStopState({
          taskID: recordB.value.taskID,
          generation: recordB.value.generation,
          ownerActivation: recordB.value.ownerActivation,
        }),
      ).toMatchObject({ ok: true, value: null })

      await host.advance(1_000)
      expect(sampled.get(taskB.taskID) ?? 0).toBeGreaterThan(beforeB)
      expect(observer.observationFor(taskB.taskID)).not.toBeNull()
      expect(observer.observationFor(taskA.taskID)).toBeNull()

      const repeated = app.control({
        callerSessionID: TASK_A,
        taskID: taskA.taskID,
        expectedVersion: paused.task.version,
        operation: "pause",
      })
      expect(repeated).toMatchObject({ ok: true, changed: false })
      await app.settled(2_000)
      expect(sent).toEqual([])
      expect(host.prompts).toEqual([])
      expect(host.generations).toEqual([])
      expect(host.interrupts).toEqual([])

      // A held sample past the bounded one-task timeout leaves the barrier in
      // "stopping"; it is never upgraded to proof from a later empty-looking map.
      const taskC = enroll(TASK_C, "task-c")
      const recordC = ledger.show({ taskID: taskC.taskID, sessionID: TASK_C })
      if (!recordC.ok || recordC.value === null) throw new Error("task C record missing")
      let release!: () => void
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      host.setSessionGate(TASK_C, gate)
      const baseC = host.lookups.filter((id) => id === TASK_C).length
      const advancing = host.advance(1_000)
      for (;;) {
        if (host.lookups.filter((id) => id === TASK_C).length > baseC) break
        await new Promise((resolve) => setTimeout(resolve, 1))
      }
      const pausedC = app.control({
        callerSessionID: TASK_C,
        taskID: taskC.taskID,
        expectedVersion: taskC.version,
        operation: "pause",
      })
      expect(pausedC.ok).toBe(true)
      await app.settled(1_000)
      expect(
        ledger.executorStopState({
          taskID: recordC.value.taskID,
          generation: recordC.value.generation,
          ownerActivation: recordC.value.ownerActivation,
        }),
      ).toMatchObject({ ok: true, value: { state: "stopping" } })
      expect(sent).toEqual([])
      release()
      await advancing
      expect(
        ledger.executorStopState({
          taskID: recordC.value.taskID,
          generation: recordC.value.generation,
          ownerActivation: recordC.value.ownerActivation,
        }),
      ).toMatchObject({ ok: true, value: { state: "stopping" } })
    } finally {
      await app.whenSettled()
      app.dispose()
      ledger.close()
    }
  })
})
