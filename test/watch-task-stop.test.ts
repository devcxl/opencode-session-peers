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
import { createDelegationAuthority } from "../src/watch/delegation-authority.ts"
import { createWatchApplication } from "../src/watch/service.ts"
import { collectRecoveryEvidence } from "../src/watch/recovery-evidence.ts"
import { watchRecoveryRpc } from "../src/watch/recovery-rpc.ts"
import { readWatchRecoveryPayload } from "../src/watch/recovery-contract.ts"
import type { SessionObservationEvidence, SessionObservationPort } from "../src/host/observation.ts"
import type { PermissionLookup } from "../src/host/permission.ts"
import type { RecordStore } from "../src/host/storage.ts"
import type { AskRecord, ReplyRecord } from "../src/domain/types.ts"
import { correctionGateWithVerifiedTuples } from "../src/watch/correction.ts"
import { sessionAtLocation } from "../src/watch/access.ts"
import { openWatchLedger, type WatchLedger } from "../src/watch/ledger.ts"
import { fakeHost } from "./fake-host.ts"
import { WATCH_CORRECTION_TERMS } from "../src/domain/watch.ts"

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
const TASK_D = "ses_task_d"
const TASK_E = "ses_task_e"
const WATCH_OPTIONS = {
  idleMs: 2_000,
  runningSilentMs: 10_000,
  waitOverdueMs: 60_000,
  tickMs: 1_000,
  correctionObservationMs: 5 * 60_000,
  correctionWindowMs: 20 * 60_000,
}

function stableRecoveryEvidence(sessionID: string, directory: string) {
  return {
    kind: "stable" as const,
    sessionID,
    observedAt: 999,
    directory,
    contractVersion: 1 as const,
    boot: "boot-1",
    incarnation: "inc-1",
    revision: 1,
    inboxCursor: 1,
    inboxOrdinal: 1,
    coverage: { execution: "exact" as const, forms: "exact" as const, retry: "exact" as const, inbox: "exact" as const },
    execution: { state: "idle" as const, claimed: false, lastBusyAt: 900, lastIdleAt: 950, outcome: "succeeded" as const },
  }
}

describeStop("one-task pause/drain", () => {
  test("task A fences and proves while task B keeps sampling and activation stays open", async () => {
    const state = mkdtempSync(join(tmpdir(), "session-peers-task-stop-"))
    scratch.push(state)
    const host = fakeHost({ sessions: [TASK_A, TASK_B, TASK_C, TASK_D, TASK_E], caller: TASK_A })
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
    coordinator = createTaskStopCoordinator({ executor, observer, service: app, timeoutMs: 150 })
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
      const heldResume = await app.prepareRecovery({
        callerSessionID: TASK_C,
        taskID: recordC.value.taskID,
        expectedVersion: recordC.value.version,
        mode: "alert",
        intent: "resume-monitoring",
      })
      expect(heldResume).toMatchObject({ ok: false, challenge: null })
      expect(heldResume.failure?.reason).toContain("task stop is fencing")
      release()
      await advancing
      expect(
        ledger.executorStopState({
          taskID: recordC.value.taskID,
          generation: recordC.value.generation,
          ownerActivation: recordC.value.ownerActivation,
        }),
      ).toMatchObject({ ok: true, value: { state: "stopping" } })

      // A paused task still accepts a monotonic receipt for an already
      // accepted queue, but never a continue permit or a second send.
      const enrolledD = app.enroll({ callerSessionID: TASK_D, requestID: "task-d", goal: "receipt after pause" })
      if (!enrolledD.ok || enrolledD.task === null) throw new Error("task D enroll failed")
      const beganD = app.report({
        callerSessionID: TASK_D,
        taskID: enrolledD.task.taskID,
        expectedVersion: enrolledD.task.version,
        reportID: "task-d-begin",
        kind: "begin",
        evidence: {},
      })
      if (!beganD.ok || beganD.task === null) throw new Error("task D report failed")
      const taskDID = beganD.task.taskID
      const grantPrepared = ledger.prepareCorrectionGrant({
        taskId: taskDID,
        callerSessionId: TASK_D,
        ownerActivation: "activation-a",
        expectedVersion: beganD.task.version,
        reviewSummary: WATCH_CORRECTION_TERMS,
        deployment: "single-host-same-location",
        at: host.now(),
      })
      if (!grantPrepared.ok) throw new Error(`${grantPrepared.code}: ${grantPrepared.detail}`)
      const grantConfirmed = ledger.confirmCorrectionGrant({
        challenge: grantPrepared.value.challenge,
        taskId: taskDID,
        callerSessionId: TASK_D,
        ownerActivation: "activation-a",
        expectedVersion: grantPrepared.value.expectedVersion,
        generation: grantPrepared.value.generation,
        termsDigest: grantPrepared.value.termsDigest,
        deployment: "single-host-same-location",
        at: host.now(),
      })
      if (!grantConfirmed.ok) throw new Error(`${grantConfirmed.code}: ${grantConfirmed.detail}`)
      const reserved = ledger.reserveCorrection({
        taskId: taskDID,
        callerSessionId: TASK_D,
        ownerActivation: "activation-a",
        expectedVersion: grantConfirmed.value.task.version,
        generation: grantConfirmed.value.task.generation,
        reservationId: "task-d-attempt",
        at: host.now(),
      })
      if (!reserved.ok) throw new Error(`${reserved.code}: ${reserved.detail}`)
      const claimed = ledger.claimCorrection({
        taskId: taskDID,
        reservationId: "task-d-attempt",
        ownerActivation: "activation-a",
        expectedVersion: reserved.value.task.version,
        generation: grantConfirmed.value.task.generation,
        at: host.now(),
      })
      if (!claimed.ok) throw new Error(`${claimed.code}: ${claimed.detail}`)
      const accepted = ledger.recordCorrectionOutcome({
        taskId: taskDID,
        reservationId: "task-d-attempt",
        ownerActivation: "activation-a",
        outcome: "accepted",
        admissionID: "task-d-admission",
        at: host.now(),
      })
      if (!accepted.ok) throw new Error(`${accepted.code}: ${accepted.detail}`)
      expect(ledger.correction(taskDID)).toMatchObject({
        ok: true,
        value: { attempts: [{ reservationID: "task-d-attempt", phase: "accepted" }] },
      })
      const pausedD = app.control({
        callerSessionID: TASK_D,
        taskID: taskDID,
        expectedVersion: reserved.value.task.version,
        operation: "pause",
      })
      expect(pausedD.ok).toBe(true)
      if (!pausedD.ok || pausedD.task === null) throw new Error(JSON.stringify(pausedD.failure))
      const firstReceipt = await app.receipt({
        callerSessionID: TASK_D,
        taskID: taskDID,
        attemptID: "task-d-attempt",
        correlation: claimed.value.correlation,
      })
      expect(firstReceipt).toMatchObject({ ok: true, seen: true, duplicate: false, continuePermit: false })
      const duplicateReceipt = await app.receipt({
        callerSessionID: TASK_D,
        taskID: taskDID,
        attemptID: "task-d-attempt",
        correlation: claimed.value.correlation,
      })
      expect(duplicateReceipt).toMatchObject({ ok: true, seen: true, duplicate: true, continuePermit: false })
      expect(ledger.correction(taskDID)).toMatchObject({
        ok: true,
        value: { attempts: [{ reservationID: "task-d-attempt" }] },
      })
      const downgraded = app.downgradeGrant({
        callerSessionID: TASK_D,
        taskID: taskDID,
        expectedVersion: pausedD.task.version,
      })
      expect(downgraded.ok).toBe(true)
      expect(sent).toEqual([])

      // A relationship-read failure is unknown: the barrier may be stored but
      // no task proof may be finalized.
      const enrolledE = app.enroll({ callerSessionID: TASK_E, requestID: "task-e", goal: "unreadable related set" })
      if (!enrolledE.ok || enrolledE.task === null) throw new Error("task E enroll failed")
      const beganE = app.report({
        callerSessionID: TASK_E,
        taskID: enrolledE.task.taskID,
        expectedVersion: enrolledE.task.version,
        reportID: "task-e-begin",
        kind: "begin",
        evidence: {},
      })
      if (!beganE.ok || beganE.task === null) throw new Error("task E report failed")
      const recordE = ledger.show({ taskID: beganE.task.taskID, sessionID: TASK_E })
      if (!recordE.ok || recordE.value === null) throw new Error("task E record missing")
      const rawE = new Database(path)
      rawE.run("DROP TABLE watch_delegated_tasks")
      rawE.close()
      const pausedE = app.control({
        callerSessionID: TASK_E,
        taskID: beganE.task.taskID,
        expectedVersion: beganE.task.version,
        operation: "pause",
      })
      expect(pausedE.ok).toBe(true)
      await app.settled(1_000)
      expect(
        ledger.executorStopState({
          taskID: recordE.value.taskID,
          generation: recordE.value.generation,
          ownerActivation: recordE.value.ownerActivation,
        }),
      ).toMatchObject({ ok: true, value: { state: "stopping" } })
      const unknownRelationResume = await app.prepareRecovery({
        callerSessionID: TASK_E,
        taskID: recordE.value.taskID,
        expectedVersion: recordE.value.version,
        mode: "alert",
        intent: "resume-monitoring",
      })
      expect(unknownRelationResume).toMatchObject({ ok: false, challenge: null })
      expect(unknownRelationResume.failure?.reason).toContain("task stop is fencing")
    } finally {
      await app.whenSettled()
      observer?.dispose()
      app.dispose()
      ledger.close()
    }
  })

  test("a foreign activation cannot write the old owner's proof", async () => {
    const state = mkdtempSync(join(tmpdir(), "session-peers-task-stop-foreign-"))
    scratch.push(state)
    const host = fakeHost({ sessions: [TASK_A], caller: TASK_A })
    const ports = createHost(host.context)
    const directory = ports.location.directory
    const path = join(state, "watch-ledger.sqlite3")
    let observerA: ReturnType<typeof createWatchObserver> | undefined
    let observerB: ReturnType<typeof createWatchObserver> | undefined
    let coordinatorA: TaskStopCoordinator | undefined
    let coordinatorB: TaskStopCoordinator | undefined
    const appA = createWatchApplication({
      ledgerPath: path,
      activationID: "activation-a",
      runtime: { appName: "opencode", appVersion: "2.3.0", platform: "linux", arch: "x64" },
      now: () => ports.scheduler.now(),
      sessionAtLocation: (sessionID) => sessionAtLocation(ports.sessions, sessionID, directory),
      observationFor: (taskID) => observerA?.observationFor(taskID) ?? null,
    })
    const appB = createWatchApplication({
      ledgerPath: path,
      activationID: "activation-b",
      runtime: { appName: "opencode", appVersion: "2.3.0", platform: "linux", arch: "x64" },
      now: () => ports.scheduler.now(),
      sessionAtLocation: (sessionID) => sessionAtLocation(ports.sessions, sessionID, directory),
      observationFor: (taskID) => observerB?.observationFor(taskID) ?? null,
      onTaskPaused: (task) => coordinatorB?.begin(task),
      recoveryPort: () => ({
        async scope(sessionID) {
          return sessionID === TASK_A
            ? { directory, peerScope: "default", version: "scope-v1" }
            : null
        },
        async evidence(input) {
          return stableRecoveryEvidence(input.sessionID, directory)
        },
        async sessionFacts(sessionID) {
          return sessionID === TASK_A ? { parentID: null, directory } : null
        },
      }),
    })
    const authorityA = appA.correctionAuthority()
    const authorityB = appB.correctionAuthority()
    if (authorityA === undefined || authorityB === undefined) throw new Error("no authority")
    const executorFor = (authority: NonNullable<typeof authorityA>, activationID: string) =>
      createCorrectionExecutor({
        authority,
        observationFor: () => null,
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
        delivery: { async send() { return { kind: "accepted", admissionID: "foreign" } } },
        activationID,
        now: () => ports.scheduler.now(),
        warn: () => {},
      })
    const executorA = executorFor(authorityA, "activation-a")
    const executorB = executorFor(authorityB, "activation-b")
    observerA = createWatchObserver({
      config: WATCH_OPTIONS,
      directory,
      sessions: ports.sessions,
      permissions: ports.permissions,
      events: ports.events,
      scheduler: ports.scheduler,
      store: appA,
      asks: ports.storage.asks,
      replies: ports.storage.replies,
      warn: () => {},
    })
    observerB = createWatchObserver({
      config: WATCH_OPTIONS,
      directory,
      sessions: ports.sessions,
      permissions: ports.permissions,
      events: ports.events,
      scheduler: ports.scheduler,
      store: appB,
      asks: ports.storage.asks,
      replies: ports.storage.replies,
      warn: () => {},
    })
    coordinatorA = createTaskStopCoordinator({ executor: executorA, observer: observerA, service: appA, timeoutMs: 200 })
    coordinatorB = createTaskStopCoordinator({ executor: executorB, observer: observerB, service: appB, timeoutMs: 200 })
    const ledgerResult = openWatchLedger({ path, busyTimeoutMs: 2_000, openAttempts: 20, now: () => host.now() })
    if (!ledgerResult.ok) throw new Error(`${ledgerResult.code}: ${ledgerResult.detail}`)
    const ledger = ledgerResult.ledger
    try {
      const enrolled = appA.enroll({ callerSessionID: TASK_A, requestID: "foreign-task", goal: "foreign proof" })
      if (!enrolled.ok || enrolled.task === null) throw new Error("enroll failed")
      const began = appA.report({
        callerSessionID: TASK_A,
        taskID: enrolled.task.taskID,
        expectedVersion: enrolled.task.version,
        reportID: "foreign-begin",
        kind: "begin",
        evidence: {},
      })
      if (!began.ok || began.task === null) throw new Error("report failed")
      const taskID = began.task.taskID
      const record = ledger.show({ taskID, sessionID: TASK_A })
      if (!record.ok || record.value === null) throw new Error("record missing")

      const paused = appB.control({
        callerSessionID: TASK_A,
        taskID,
        expectedVersion: began.task.version,
        operation: "pause",
      })
      expect(paused.ok).toBe(true)
      await appB.settled(1_000)
      expect(
        ledger.executorStopState({
          taskID,
          generation: record.value.generation,
          ownerActivation: record.value.ownerActivation,
        }),
      ).toMatchObject({ ok: true, value: null })

      const drained = await coordinatorA.begin({ ...record.value, watchState: "paused" })
      expect(drained).toMatchObject({ quiesced: true, barrier: "stored" })
      expect(
        ledger.executorStopState({
          taskID,
          generation: record.value.generation,
          ownerActivation: record.value.ownerActivation,
        }),
      ).toMatchObject({ ok: true, value: { state: "quiesced" } })

      const view = await appB.viewRecovery({
        callerSessionID: TASK_A,
        taskID,
        mode: "limited-correction",
        intent: "transfer-only",
        deployment: "single-host-same-location",
      })
      expect(view).toMatchObject({ ok: true, challenge: null })
      const prepared = await appB.prepareRecovery({
        callerSessionID: TASK_A,
        taskID,
        expectedVersion: record.value.version + 1,
        mode: "limited-correction",
        intent: "transfer-only",
        deployment: "single-host-same-location",
      })
      if (!prepared.ok || prepared.challenge === null) throw new Error(JSON.stringify(prepared.failure))
      const confirmed = await appB.confirmRecovery({
        callerSessionID: TASK_A,
        taskID,
        expectedVersion: record.value.version + 1,
        challenge: prepared.challenge.challenge,
        termsDigest: prepared.challenge.termsDigest,
        mode: "limited-correction",
        intent: "transfer-only",
        deployment: "single-host-same-location",
      })
      if (!confirmed.ok || confirmed.task === null) throw new Error(JSON.stringify(confirmed.failure))
      expect(confirmed.task).toMatchObject({
        taskID,
        watchState: "paused",
        ownership: "this-instance",
        generation: record.value.generation + 1,
        attempts: { used: 0 },
      })
    } finally {
      observerA.dispose()
      observerB.dispose()
      appA.dispose()
      appB.dispose()
      ledger.close()
    }
  })

  test("a held delegated prepare keeps the task barrier at stopping", async () => {
    const state = mkdtempSync(join(tmpdir(), "session-peers-task-stop-held-op-"))
    scratch.push(state)
    const host = fakeHost({ sessions: [TASK_A, TASK_B], caller: TASK_A })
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
      delegation: (ledger) =>
        createDelegationAuthority({
          ledger,
          sessions: ports.sessions,
          scopeOf: async () => ({ scope: "default", source: "recorded" }),
          activationID: "activation-a",
          closing: () => false,
          now: () => ports.scheduler.now(),
        }),
    })
    const authority = app.correctionAuthority()
    if (authority === undefined) throw new Error("no authority")
    const executor = createCorrectionExecutor({
      authority,
      observationFor: () => null,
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
      delivery: { async send() { return { kind: "accepted", admissionID: "held" } } },
      activationID: "activation-a",
      now: () => ports.scheduler.now(),
      warn: () => {},
    })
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
      warn: () => {},
    })
    coordinator = createTaskStopCoordinator({ executor, observer, service: app, timeoutMs: 150 })
    const ledgerResult = openWatchLedger({ path, busyTimeoutMs: 2_000, openAttempts: 20, now: () => host.now() })
    if (!ledgerResult.ok) throw new Error(`${ledgerResult.code}: ${ledgerResult.detail}`)
    const ledger = ledgerResult.ledger
    try {
      const enrolled = app.enroll({ callerSessionID: TASK_A, requestID: "held-op", goal: "held op" })
      if (!enrolled.ok || enrolled.task === null) throw new Error("enroll failed")
      const began = app.report({
        callerSessionID: TASK_A,
        taskID: enrolled.task.taskID,
        expectedVersion: enrolled.task.version,
        reportID: "held-op-begin",
        kind: "begin",
        evidence: {},
      })
      if (!began.ok || began.task === null) throw new Error("report failed")
      const taskID = began.task.taskID
      const record = ledger.show({ taskID, sessionID: TASK_A })
      if (!record.ok || record.value === null) throw new Error("record missing")

      let release!: () => void
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      host.setSessionGate(TASK_B, gate)
      const base = host.lookups.filter((id) => id === TASK_B).length
      const pendingPrepare = app.prepareDelegationGrant({
        callerSessionID: TASK_A,
        parentTaskID: taskID,
        expectedVersion: began.task.version,
        targetSessionID: TASK_B,
        mode: "limited-correction",
        deployment: "single-host-same-location",
      })
      for (;;) {
        if (host.lookups.filter((id) => id === TASK_B).length > base) break
        await new Promise((resolve) => setTimeout(resolve, 1))
      }
      const paused = app.control({
        callerSessionID: TASK_A,
        taskID,
        expectedVersion: began.task.version,
        operation: "pause",
      })
      expect(paused.ok).toBe(true)
      await app.settled(1_000)
      expect(
        ledger.executorStopState({
          taskID,
          generation: record.value.generation,
          ownerActivation: record.value.ownerActivation,
        }),
      ).toMatchObject({ ok: true, value: { state: "stopping" } })
      release()
      await pendingPrepare
      expect(
        ledger.executorStopState({
          taskID,
          generation: record.value.generation,
          ownerActivation: record.value.ownerActivation,
        }),
      ).toMatchObject({ ok: true, value: { state: "stopping" } })
    } finally {
      observer.dispose()
      app.dispose()
      ledger.close()
    }
  })

  test("a failed stopping barrier never calls the task finalizer", async () => {
    const task = {
      taskID: "task-injected",
      initiatorSessionID: "ses_task_a",
      targetSessionID: "ses_task_a",
      goal: "injected",
      mode: "alert",
      watchState: "paused",
      taskState: "in-progress",
      version: 2,
      generation: 1,
      attemptsUsed: 0,
      ownerActivation: "activation-a",
      reportedWaits: [],
      createdAt: 1,
      updatedAt: 2,
    } as const
    let finalizeCalls = 0
    const coordinator = createTaskStopCoordinator({
      executor: {
        fenceTask: () => ({ barrier: "unavailable", reason: "injected begin failure" }),
        settleTask: async () => ({ drained: true, timedOut: false, pending: 0 }),
        finalizeTaskQuiescence: async () => {
          finalizeCalls += 1
          return { quiesced: true, reason: null }
        },
      },
      observer: {
        fenceTask: () => {},
        settleTask: async () => ({ drained: true, timedOut: false, pending: 0 }),
      },
      service: {
        fenceTaskForStop: () => ({ ok: true, reason: null }),
        settleTaskForStop: async () => ({ drained: true, timedOut: false, pending: 0 }),
      },
      timeoutMs: 50,
    })
    const report = await coordinator.begin(task)
    expect(report).toMatchObject({ barrier: "unavailable", quiesced: false })
    expect(finalizeCalls).toBe(0)
  })
  test("ordinary paused resume crosses the service fence, activates one new generation and leaves other tasks sampling", async () => {
    const state = mkdtempSync(join(tmpdir(), "session-peers-task-stop-resume-"))
    scratch.push(state)
    const host = fakeHost({ sessions: [TASK_A, TASK_B], caller: TASK_A })
    const ports = createHost(host.context)
    const directory = ports.location.directory
    const path = join(state, "watch-ledger.sqlite3")
    let observer: ReturnType<typeof createWatchObserver> | undefined
    let coordinator: TaskStopCoordinator | undefined
    let sameLocationA = 0
    const observation = (sessionID: string): SessionObservationEvidence => ({
      kind: "available",
      contractVersion: 1,
      boot: "boot-1",
      incarnation: "inc-1",
      observedAt: ports.scheduler.now(),
      location: { directory },
      sessionID,
      execution: {
        state: "idle",
        claimed: false,
        lastBusyAt: ports.scheduler.now(),
        lastIdleAt: ports.scheduler.now(),
        outcome: "succeeded",
      },
      forms: [],
      retry: null,
      inbox: { cursor: 1, ordinal: 1, items: [] },
      cursor: { revision: 1, inbox: 1 },
      coverage: { execution: "exact", forms: "exact", retry: "exact", inbox: "exact" },
    })
    const source = {
      observation: {
        async read(sessionID: string) {
          return observation(sessionID)
        },
        diagnostics: () => ({
          pending: 0,
          active: 0,
          opens: 0,
          closes: 0,
          quarantined: null,
        }),
      } as SessionObservationPort,
      permissions: { async list() { return [] } } as PermissionLookup,
      asks: {
        async list() { return [] },
        async read() { return undefined },
        async write() {},
        async remove() {},
      } as RecordStore<AskRecord>,
      replies: {
        async list() { return [] },
        async read() { return undefined },
        async write() {},
        async remove() {},
      } as RecordStore<ReplyRecord>,
    }
    const app = createWatchApplication({
      ledgerPath: path,
      activationID: "activation-a",
      runtime: { appName: "opencode", appVersion: "2.3.0", platform: "linux", arch: "x64" },
      now: () => ports.scheduler.now(),
      sessionAtLocation: (sessionID) => sessionAtLocation(ports.sessions, sessionID, directory),
      observationFor: (taskID) => observer?.observationFor(taskID) ?? null,
      onTaskPaused: (task) => coordinator?.begin(task),
      recoveryPort: () => ({
        async scope(sessionID) {
          return sessionID === TASK_A
            ? { directory, peerScope: "default", version: "scope-v1" }
            : null
        },
        async sessionFacts(sessionID) {
          return sessionID === TASK_A ? { parentID: null, directory } : null
        },
        async evidence({ sessionID }) {
          return collectRecoveryEvidence(source, sessionID, { now: () => ports.scheduler.now() })
        },
      }),
    })
    const authority = app.correctionAuthority()
    if (authority === undefined) throw new Error(`no authority: ${app.status().reason ?? "unknown"}`)
    const sent: unknown[] = []
    const executor = createCorrectionExecutor({
      authority,
      observationFor: (taskID) => observer?.observationFor(taskID) ?? null,
      refreshObservation: async (taskID) => (await observer?.refresh(taskID)) ?? null,
      sameLocation: async (sessionID) => {
        if (sessionID === TASK_A) sameLocationA += 1
        return sessionAtLocation(ports.sessions, sessionID, directory)
      },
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
          return { kind: "accepted", admissionID: "resume-must-not-send" }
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
    coordinator = createTaskStopCoordinator({ executor, observer, service: app, timeoutMs: 500 })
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
      const taskA = enroll(TASK_A, "resume-task-a")
      const taskB = enroll(TASK_B, "resume-task-b")
      const recordB = ledger.show({ taskID: taskB.taskID, sessionID: TASK_B })
      if (!recordB.ok || recordB.value === null) throw new Error("task B record missing")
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
      await app.settled(2_000)
      const recordA = ledger.show({ taskID: taskA.taskID, sessionID: TASK_A })
      if (!recordA.ok || recordA.value === null) throw new Error("task A record missing")
      expect(
        ledger.executorStopState({
          taskID: recordA.value.taskID,
          generation: recordA.value.generation,
          ownerActivation: recordA.value.ownerActivation,
        }),
      ).toMatchObject({ ok: true, value: { state: "quiesced" } })
      expect(observer.observationFor(taskA.taskID)).toBeNull()
      expect(observer.observationFor(taskB.taskID)).not.toBeNull()

      const beforeConfirmSamples = sampled.get(taskA.taskID) ?? 0
      const beforeConfirmSameLocation = sameLocationA
      const rpcDeps = { enabled: true, watch: app, sessions: ports.sessions, directory }
      const prepareInput = {
        operation: "prepare" as const,
        sessionID: TASK_A,
        branch: "ordinary" as const,
        taskID: recordA.value.taskID,
        expectedVersion: recordA.value.version,
        mode: "alert" as const,
        intent: "resume-monitoring" as const,
      }
      const prepared = await watchRecoveryRpc(rpcDeps, prepareInput)
      const preparedPayload = readWatchRecoveryPayload(prepared)
      if (preparedPayload === undefined) throw new Error("prepare payload did not decode")
      if (!preparedPayload.ok || preparedPayload.challenge === null) {
        throw new Error(JSON.stringify(preparedPayload.failure))
      }
      const nonce = preparedPayload.challenge.challenge
      expect(nonce.length).toBeGreaterThan(0)
      expect(ledger.recoveryChallenge(recordA.value.taskID)).toMatchObject({
        ok: true,
        value: { hostFence: { inboxOrdinal: 1 } },
      })
      expect(
        await watchRecoveryRpc(rpcDeps, { ...prepareInput, hostFence: {} }),
      ).toMatchObject({ ok: false, failure: { code: "E_WATCH_INVALID" } })
      const viewed = await watchRecoveryRpc(rpcDeps, {
        operation: "view",
        sessionID: TASK_A,
        branch: "ordinary",
        taskID: recordA.value.taskID,
        mode: "alert",
        intent: "resume-monitoring",
      })
      const viewedPayload = readWatchRecoveryPayload(viewed)
      if (viewedPayload === undefined) throw new Error("view payload did not decode")
      expect(viewedPayload.challenge).toBeNull()
      expect(JSON.stringify(viewedPayload)).not.toContain(nonce)

      const confirmed = await watchRecoveryRpc(rpcDeps, {
        operation: "confirm",
        sessionID: TASK_A,
        branch: "ordinary",
        taskID: recordA.value.taskID,
        expectedVersion: recordA.value.version,
        mode: "alert",
        intent: "resume-monitoring",
        challenge: nonce,
        termsDigest: preparedPayload.challenge.termsDigest,
      })
      const confirmedPayload = readWatchRecoveryPayload(confirmed)
      if (confirmedPayload === undefined) throw new Error("confirm payload did not decode")
      if (!confirmedPayload.ok || confirmedPayload.task === null) {
        throw new Error(JSON.stringify(confirmedPayload.failure))
      }
      expect(confirmedPayload.challenge).toBeNull()
      expect(JSON.stringify(confirmedPayload)).not.toContain(nonce)
      expect(confirmedPayload.task).toMatchObject({ watchState: "active", ownership: "this-instance" })
      expect(ledger.show({ taskID: recordA.value.taskID, sessionID: TASK_A })).toMatchObject({
        ok: true,
        value: {
          ownerActivation: "activation-a",
          generation: recordA.value.generation + 1,
          watchState: "active",
          attemptsUsed: 0,
        },
      })
      expect(ledger.recoveryAudit(recordA.value.taskID)).toMatchObject({
        ok: true,
        value: {
          intent: "resume-monitoring",
          newGeneration: recordA.value.generation + 1,
          hostFence: { inboxOrdinal: 1 },
        },
      })
      expect(
        ledger.executorStopState({
          taskID: recordA.value.taskID,
          generation: recordA.value.generation,
          ownerActivation: "activation-a",
        }),
      ).toMatchObject({ ok: true, value: { state: "quiesced" } })
      expect(observer.observationFor(taskA.taskID)).toBeNull()
      expect(sampled.get(taskA.taskID) ?? 0).toBe(beforeConfirmSamples)
      expect(sameLocationA).toBe(beforeConfirmSameLocation)
      const beforeSampling = sameLocationA
      await host.advance(1_000)
      expect(sampled.get(taskA.taskID) ?? 0).toBeGreaterThan(0)
      expect(sampled.get(taskB.taskID) ?? 0).toBeGreaterThan(beforeB)
      expect(sameLocationA).toBeGreaterThan(beforeSampling)
      expect(sent).toEqual([])
      expect(app.isClosing()).toBe(false)
      expect(
        ledger.executorStopState({
          taskID: recordB.value.taskID,
          generation: recordB.value.generation,
          ownerActivation: recordB.value.ownerActivation,
        }),
      ).toMatchObject({ ok: true, value: null })
      const lateProof = await executor.finalizeTaskQuiescence({
        taskID: recordA.value.taskID,
        ownerActivation: "activation-a",
        generation: recordA.value.generation,
        drained: true,
        timedOut: false,
      })
      expect(lateProof.quiesced).toBe(false)
      expect(host.prompts).toEqual([])
      expect(host.generations).toEqual([])
      expect(host.interrupts).toEqual([])
    } finally {
      await app.whenSettled()
      observer?.dispose()
      app.dispose()
      ledger.close()
    }
  })

  test("a paused delegated child recovers through its own root without the parent fence deadlock", async () => {
    const state = mkdtempSync(join(tmpdir(), "session-peers-root-fence-"))
    scratch.push(state)
    const parentSession = "ses_root_parent"
    const childSession = "ses_root_child"
    const childCSession = "ses_root_child_c"
    const host = fakeHost({ sessions: [parentSession, childSession, childCSession], caller: parentSession })
    const ports = createHost(host.context)
    const directory = ports.location.directory
    const path = join(state, "watch-ledger.sqlite3")
    let observer: ReturnType<typeof createWatchObserver> | undefined
    let coordinator: TaskStopCoordinator | undefined
    const observation = (sessionID: string): SessionObservationEvidence => ({
      kind: "available",
      contractVersion: 1,
      boot: "boot-child",
      incarnation: "inc-child",
      observedAt: ports.scheduler.now(),
      location: { directory },
      sessionID,
      execution: {
        state: "idle",
        claimed: false,
        lastBusyAt: ports.scheduler.now(),
        lastIdleAt: ports.scheduler.now(),
        outcome: "succeeded",
      },
      forms: [],
      retry: null,
      inbox: { cursor: 1, ordinal: 1, items: [] },
      cursor: { revision: 1, inbox: 1 },
      coverage: { execution: "exact", forms: "exact", retry: "exact", inbox: "exact" },
    })
    const evidenceSource = {
      observation: {
        async read(sessionID: string) { return observation(sessionID) },
        diagnostics: () => ({ pending: 0, active: 0, opens: 0, closes: 0, quarantined: null }),
      } as SessionObservationPort,
      permissions: { async list() { return [] } } as PermissionLookup,
      asks: {
        async list() { return [] },
        async read() { return undefined },
        async write() {},
        async remove() {},
      } as RecordStore<AskRecord>,
      replies: {
        async list() { return [] },
        async read() { return undefined },
        async write() {},
        async remove() {},
      } as RecordStore<ReplyRecord>,
    }
    const app = createWatchApplication({
      ledgerPath: path,
      activationID: "activation-a",
      runtime: { appName: "opencode", appVersion: "2.3.0", platform: "linux", arch: "x64" },
      now: () => ports.scheduler.now(),
      sessionAtLocation: (sessionID) => sessionAtLocation(ports.sessions, sessionID, directory),
      observationFor: (taskID) => observer?.observationFor(taskID) ?? null,
      onTaskPaused: (task) => coordinator?.begin(task),
      recoveryPort: () => ({
        async scope(sessionID) {
          return sessionID === parentSession || sessionID === childSession || sessionID === childCSession
            ? { directory, peerScope: "default", version: "scope-v1" }
            : null
        },
        async sessionFacts(sessionID) {
          if (sessionID === parentSession) return { parentID: null, directory }
          if (sessionID === childSession || sessionID === childCSession) {
            return { parentID: parentSession, directory }
          }
          return null
        },
        async evidence({ sessionID }) {
          return collectRecoveryEvidence(evidenceSource, sessionID, { now: () => ports.scheduler.now() })
        },
      }),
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
          return { kind: "accepted", admissionID: "must-not-send" }
        },
      },
      activationID: "activation-a",
      now: () => ports.scheduler.now(),
      warn: () => {},
    })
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
      warn: () => {},
    })
    coordinator = createTaskStopCoordinator({ executor, observer, service: app, timeoutMs: 1_000 })
    observer.start()
    const ledgerResult = openWatchLedger({ path, busyTimeoutMs: 2_000, openAttempts: 20, now: () => host.now() })
    if (!ledgerResult.ok) throw new Error(`${ledgerResult.code}: ${ledgerResult.detail}`)
    const ledger: WatchLedger = ledgerResult.ledger
    try {
      const parentEnrolled = app.enroll({
        callerSessionID: parentSession,
        requestID: "root-parent",
        goal: "parent goal",
        targetSessionID: parentSession,
      })
      if (!parentEnrolled.ok || parentEnrolled.task === null) {
        throw new Error(JSON.stringify(parentEnrolled.failure))
      }
      const parentBegan = app.report({
        callerSessionID: parentSession,
        taskID: parentEnrolled.task.taskID,
        expectedVersion: parentEnrolled.task.version,
        reportID: "root-parent-begin",
        kind: "begin",
        evidence: {},
      })
      if (!parentBegan.ok || parentBegan.task === null) throw new Error(JSON.stringify(parentBegan.failure))
      const parentRecord = ledger.show({ taskID: parentBegan.task.taskID, sessionID: parentSession })
      if (!parentRecord.ok || parentRecord.value === null) throw new Error("parent record missing")
      const grantPrepared = ledger.prepareDelegationGrant({
        taskId: parentRecord.value.taskID,
        callerSessionId: parentSession,
        ownerActivation: "activation-a",
        expectedVersion: parentRecord.value.version,
        targetSessionId: childSession,
        mode: "alert",
        scopeDirectory: directory,
        scopePeerScope: "default",
        at: host.now(),
      })
      if (!grantPrepared.ok) throw new Error(`${grantPrepared.code}: ${grantPrepared.detail}`)
      const grantConfirmed = ledger.confirmDelegationGrant({
        challenge: grantPrepared.value.challenge,
        taskId: parentRecord.value.taskID,
        callerSessionId: parentSession,
        ownerActivation: "activation-a",
        expectedVersion: grantPrepared.value.expectedVersion,
        generation: grantPrepared.value.generation,
        targetSessionId: grantPrepared.value.targetSessionID,
        mode: grantPrepared.value.mode,
        scopeDirectory: grantPrepared.value.scopeDirectory,
        scopePeerScope: grantPrepared.value.scopePeerScope,
        termsDigest: grantPrepared.value.termsDigest,
        at: host.now() + 1,
      })
      if (!grantConfirmed.ok) throw new Error(`${grantConfirmed.code}: ${grantConfirmed.detail}`)
      const childEnrolled = ledger.delegatedEnroll({
        requestId: "root-child",
        initiatorSessionId: parentSession,
        targetSessionId: childSession,
        parentTaskId: parentRecord.value.taskID,
        goal: "child goal",
        mode: "alert",
        ownerActivation: "activation-a",
        expectedVersion: parentRecord.value.version,
        grantId: grantConfirmed.value.grant.grantID,
        grantVersion: grantConfirmed.value.grant.version,
        verifiedParentId: parentSession,
        verifiedDirectory: directory,
        verifiedScope: "default",
        verifiedScopeSource: "recorded",
      })
      if (!childEnrolled.ok) throw new Error(`${childEnrolled.code}: ${childEnrolled.detail}`)
      const child = childEnrolled.value.task
      const paused = app.control({
        callerSessionID: parentSession,
        taskID: child.taskID,
        expectedVersion: child.version,
        operation: "pause",
      })
      if (!paused.ok) throw new Error(JSON.stringify(paused.failure))
      await app.settled(2_000)
      const childRecord = ledger.show({ taskID: child.taskID, sessionID: childSession })
      if (!childRecord.ok || childRecord.value === null) throw new Error("child record missing")
      expect(
        ledger.executorStopState({
          taskID: child.taskID,
          generation: childRecord.value.generation,
          ownerActivation: "activation-a",
        }),
      ).toMatchObject({ ok: true, value: { state: "quiesced" } })

      const prepared = await app.prepareDelegatedRecovery({
        callerSessionID: parentSession,
        parentTaskID: parentRecord.value.taskID,
        childTaskID: child.taskID,
        expectedVersion: childRecord.value.version,
        expectedParentVersion: parentRecord.value.version,
        mode: "alert",
        intent: "transfer-only",
      })
      // The same-owner transfer is a legal ledger refusal, not a fake success.
      expect(prepared).toMatchObject({ ok: false, challenge: null })
      expect(prepared.failure?.code).not.toBe("E_WATCH_UNSUPPORTED")
      expect(prepared.failure?.reason ?? "").not.toContain("fencing")
      expect(prepared.failure?.code).toBe("E_WATCH_INVALID_TRANSITION")
      // The ledger itself still refuses the same-owner transfer; the service
      // fence is not masking a fake success.
      expect(
        ledger.prepareDelegatedRecovery({
          taskId: child.taskID,
          callerSessionId: parentSession,
          oldOwnerActivation: "activation-a",
          oldGeneration: childRecord.value.generation,
          expectedVersion: childRecord.value.version,
          expectedParentVersion: parentRecord.value.version,
          newOwnerActivation: "activation-a",
          targetSessionId: childSession,
          directory,
          peerScope: "default",
          mode: "alert",
          intent: "transfer-only",
          at: host.now(),
        }),
      ).toMatchObject({ ok: false, code: "invalid_input" })

      // The actual S4a1 seam: real pause -> S2 collector -> typed child-rebind
      // RPC prepare/confirm for the same-owner paused child.
      const parentBeforeResume = ledger.show({ taskID: parentRecord.value.taskID, sessionID: parentSession })
      if (!parentBeforeResume.ok || parentBeforeResume.value === null) throw new Error("parent before resume missing")
      const rpcDeps = { enabled: true, watch: app, sessions: ports.sessions, directory }
      const resumePrepareInput = {
        operation: "prepare" as const,
        sessionID: parentSession,
        branch: "child-rebind" as const,
        parentTaskID: parentRecord.value.taskID,
        childTaskID: child.taskID,
        expectedVersion: childRecord.value.version,
        expectedParentVersion: parentBeforeResume.value.version,
        mode: "alert" as const,
        intent: "resume-monitoring" as const,
      }
      const viewedResume = await watchRecoveryRpc(rpcDeps, {
        operation: "view",
        sessionID: parentSession,
        branch: "child-rebind",
        parentTaskID: parentRecord.value.taskID,
        childTaskID: child.taskID,
        mode: "alert",
        intent: "resume-monitoring",
      })
      const viewedPayload = readWatchRecoveryPayload(viewedResume)
      if (viewedPayload === undefined) throw new Error("child view payload did not decode")
      expect(viewedPayload).toMatchObject({ challenge: null, missingEvidence: null })

      const preparedResume = await watchRecoveryRpc(rpcDeps, resumePrepareInput)
      const preparedPayload = readWatchRecoveryPayload(preparedResume)
      if (preparedPayload === undefined) throw new Error("child prepare payload did not decode")
      if (!preparedPayload.ok || preparedPayload.challenge === null) {
        throw new Error(JSON.stringify(preparedPayload.failure))
      }
      const childNonce = preparedPayload.challenge.challenge
      expect(
        await watchRecoveryRpc(rpcDeps, { ...resumePrepareInput, hostFence: {} }),
      ).toMatchObject({ ok: false, failure: { code: "E_WATCH_INVALID" } })
      const confirmedResume = await watchRecoveryRpc(rpcDeps, {
        operation: "confirm",
        sessionID: parentSession,
        branch: "child-rebind",
        parentTaskID: parentRecord.value.taskID,
        childTaskID: child.taskID,
        expectedVersion: childRecord.value.version,
        expectedParentVersion: parentBeforeResume.value.version,
        challenge: childNonce,
        termsDigest: preparedPayload.challenge.termsDigest,
        mode: "alert",
        intent: "resume-monitoring",
      })
      const confirmedPayload = readWatchRecoveryPayload(confirmedResume)
      if (confirmedPayload === undefined) throw new Error("child confirm payload did not decode")
      if (!confirmedPayload.ok || confirmedPayload.task === null) {
        throw new Error(JSON.stringify(confirmedPayload.failure))
      }
      expect(confirmedPayload.challenge).toBeNull()
      expect(JSON.stringify(confirmedPayload)).not.toContain(childNonce)
      expect(confirmedPayload.task).toMatchObject({ watchState: "active", ownership: "this-instance" })
      expect(ledger.show({ taskID: child.taskID, sessionID: childSession })).toMatchObject({
        ok: true,
        value: {
          ownerActivation: "activation-a",
          generation: childRecord.value.generation + 1,
          watchState: "active",
          attemptsUsed: 0,
        },
      })
      expect(ledger.show({ taskID: parentRecord.value.taskID, sessionID: parentSession })).toEqual(
        parentBeforeResume,
      )
      const childAuditDb = new Database(path)
      const childAudit = childAuditDb
        .query(
          "SELECT intent, host_inbox_ordinal FROM watch_delegated_recovery_audit WHERE task_id = ? ORDER BY confirmed_at DESC LIMIT 1",
        )
        .get(child.taskID) as { intent: string; host_inbox_ordinal: number }
      childAuditDb.close()
      expect(childAudit).toEqual({ intent: "resume-monitoring", host_inbox_ordinal: 1 })
      expect(observer.observationFor(child.taskID)).toBeNull()
      expect(sent).toEqual([])

      // A relation read failure keeps the primary fence but cannot finalize a
      // proof; a controlled retry restores the parent participant and drains.
      const parentCurrent = ledger.show({ taskID: parentRecord.value.taskID, sessionID: parentSession })
      if (!parentCurrent.ok || parentCurrent.value === null) throw new Error("parent current missing")
      const cGrantPrepared = ledger.prepareDelegationGrant({
        taskId: parentRecord.value.taskID,
        callerSessionId: parentSession,
        ownerActivation: "activation-a",
        expectedVersion: parentCurrent.value.version,
        targetSessionId: childCSession,
        mode: "alert",
        scopeDirectory: directory,
        scopePeerScope: "default",
        at: host.now() + 2,
      })
      if (!cGrantPrepared.ok) throw new Error(`${cGrantPrepared.code}: ${cGrantPrepared.detail}`)
      const cGrantConfirmed = ledger.confirmDelegationGrant({
        challenge: cGrantPrepared.value.challenge,
        taskId: parentRecord.value.taskID,
        callerSessionId: parentSession,
        ownerActivation: "activation-a",
        expectedVersion: cGrantPrepared.value.expectedVersion,
        generation: cGrantPrepared.value.generation,
        targetSessionId: cGrantPrepared.value.targetSessionID,
        mode: cGrantPrepared.value.mode,
        scopeDirectory: cGrantPrepared.value.scopeDirectory,
        scopePeerScope: cGrantPrepared.value.scopePeerScope,
        termsDigest: cGrantPrepared.value.termsDigest,
        at: host.now() + 3,
      })
      if (!cGrantConfirmed.ok) throw new Error(`${cGrantConfirmed.code}: ${cGrantConfirmed.detail}`)
      const cEnrolled = ledger.delegatedEnroll({
        requestId: "root-child-c",
        initiatorSessionId: parentSession,
        targetSessionId: childCSession,
        parentTaskId: parentRecord.value.taskID,
        goal: "child c goal",
        mode: "alert",
        ownerActivation: "activation-a",
        expectedVersion: parentCurrent.value.version,
        grantId: cGrantConfirmed.value.grant.grantID,
        grantVersion: cGrantConfirmed.value.grant.version,
        verifiedParentId: parentSession,
        verifiedDirectory: directory,
        verifiedScope: "default",
        verifiedScopeSource: "recorded",
      })
      if (!cEnrolled.ok) throw new Error(`${cEnrolled.code}: ${cEnrolled.detail}`)
      const raw = new Database(path)
      raw.run("ALTER TABLE watch_delegated_tasks RENAME TO watch_delegated_tasks_hidden")
      raw.close()
      const pausedC = app.control({
        callerSessionID: parentSession,
        taskID: cEnrolled.value.task.taskID,
        expectedVersion: cEnrolled.value.task.version,
        operation: "pause",
      })
      expect(pausedC.ok).toBe(true)
      await app.settled(1_000)
      const cRecord = ledger.show({ taskID: cEnrolled.value.task.taskID, sessionID: childCSession })
      if (!cRecord.ok || cRecord.value === null) throw new Error("child C record missing")
      expect(
        ledger.executorStopState({
          taskID: cRecord.value.taskID,
          generation: cRecord.value.generation,
          ownerActivation: "activation-a",
        }),
      ).toMatchObject({ ok: true, value: { state: "stopping" } })
      expect(await app.settleTaskForStop(cRecord.value.taskID)).toMatchObject({ drained: false })
      expect(
        await app.prepareDelegatedRecovery({
          callerSessionID: parentSession,
          parentTaskID: parentRecord.value.taskID,
          childTaskID: cRecord.value.taskID,
          expectedVersion: cRecord.value.version,
          expectedParentVersion: parentCurrent.value.version,
          mode: "alert",
          intent: "transfer-only",
        }),
      ).toMatchObject({ ok: false, challenge: null, failure: { code: "E_WATCH_UNSUPPORTED" } })
      expect(
        await app.prepareParentCascade({
          callerSessionID: parentSession,
          parentTaskID: parentRecord.value.taskID,
          expectedVersion: parentCurrent.value.version,
          mode: "alert",
          intent: "transfer-only",
        }),
      ).toMatchObject({ ok: false, challenge: null, failure: { code: "E_WATCH_UNSUPPORTED" } })

      const restore = new Database(path)
      restore.run("ALTER TABLE watch_delegated_tasks_hidden RENAME TO watch_delegated_tasks")
      restore.close()
      const retry = await coordinator!.begin(cRecord.value)
      expect(retry).toMatchObject({ quiesced: true, barrier: "stored" })
      expect(
        ledger.executorStopState({
          taskID: cRecord.value.taskID,
          generation: cRecord.value.generation,
          ownerActivation: "activation-a",
        }),
      ).toMatchObject({ ok: true, value: { state: "quiesced" } })
      const afterC = await app.prepareDelegatedRecovery({
        callerSessionID: parentSession,
        parentTaskID: parentRecord.value.taskID,
        childTaskID: cRecord.value.taskID,
        expectedVersion: cRecord.value.version,
        expectedParentVersion: parentCurrent.value.version,
        mode: "alert",
        intent: "transfer-only",
      })
      expect(afterC).toMatchObject({ ok: false, challenge: null })
      expect(afterC.failure?.reason ?? "").not.toContain("fencing")
    } finally {
      await app.whenSettled()
      observer?.dispose()
      app.dispose()
      ledger.close()
    }
  })

  test("root fences release only the changed root and keep a sibling parent fence", async () => {
    const state = mkdtempSync(join(tmpdir(), "session-peers-root-overlap-"))
    scratch.push(state)
    const parentSession = "ses_root_parent_b"
    const childA = "ses_root_child_a"
    const childB = "ses_root_child_b"
    const host = fakeHost({ sessions: [parentSession, childA, childB], caller: parentSession })
    const ports = createHost(host.context)
    const directory = ports.location.directory
    const path = join(state, "watch-ledger.sqlite3")
    const appA = createWatchApplication({
      ledgerPath: path,
      activationID: "activation-a",
      runtime: { appName: "opencode", appVersion: "2.3.0", platform: "linux", arch: "x64" },
      now: () => ports.scheduler.now(),
      sessionAtLocation: (sessionID) => sessionAtLocation(ports.sessions, sessionID, directory),
      recoveryPort: () => ({
        async scope(sessionID) {
          return sessionID === parentSession || sessionID === childA || sessionID === childB
            ? { directory, peerScope: "default", version: "scope-v1" }
            : null
        },
        async evidence(input) {
          return stableRecoveryEvidence(input.sessionID, directory)
        },
        async sessionFacts(sessionID) {
          if (sessionID === parentSession) return { parentID: null, directory }
          if (sessionID === childA || sessionID === childB) return { parentID: parentSession, directory }
          return null
        },
      }),
    })
    const ledgerResult = openWatchLedger({ path, busyTimeoutMs: 2_000, openAttempts: 20, now: () => host.now() })
    if (!ledgerResult.ok) throw new Error(`${ledgerResult.code}: ${ledgerResult.detail}`)
    const ledger: WatchLedger = ledgerResult.ledger
    try {
      const parentEnrolled = appA.enroll({
        callerSessionID: parentSession,
        requestID: "root-overlap-parent",
        goal: "parent goal",
        targetSessionID: parentSession,
      })
      if (!parentEnrolled.ok || parentEnrolled.task === null) throw new Error(JSON.stringify(parentEnrolled.failure))
      const parentRecord = ledger.show({ taskID: parentEnrolled.task.taskID, sessionID: parentSession })
      if (!parentRecord.ok || parentRecord.value === null) throw new Error("parent record missing")

      const delegateChild = (target: string, requestID: string, owner: string) => {
        const grantPrepared = ledger.prepareDelegationGrant({
          taskId: parentRecord.value!.taskID,
          callerSessionId: parentSession,
          ownerActivation: owner,
          expectedVersion: parentRecord.value!.version,
          targetSessionId: target,
          mode: "alert",
          scopeDirectory: directory,
          scopePeerScope: "default",
          at: host.now(),
        })
        if (!grantPrepared.ok) throw new Error(`${grantPrepared.code}: ${grantPrepared.detail}`)
        const grantConfirmed = ledger.confirmDelegationGrant({
          challenge: grantPrepared.value.challenge,
          taskId: parentRecord.value!.taskID,
          callerSessionId: parentSession,
          ownerActivation: owner,
          expectedVersion: grantPrepared.value.expectedVersion,
          generation: grantPrepared.value.generation,
          targetSessionId: grantPrepared.value.targetSessionID,
          mode: grantPrepared.value.mode,
          scopeDirectory: grantPrepared.value.scopeDirectory,
          scopePeerScope: grantPrepared.value.scopePeerScope,
          termsDigest: grantPrepared.value.termsDigest,
          at: host.now() + 1,
        })
        if (!grantConfirmed.ok) throw new Error(`${grantConfirmed.code}: ${grantConfirmed.detail}`)
        const child = ledger.delegatedEnroll({
          requestId: requestID,
          initiatorSessionId: parentSession,
          targetSessionId: target,
          parentTaskId: parentRecord.value!.taskID,
          goal: `child ${target}`,
          mode: "alert",
          ownerActivation: owner,
          expectedVersion: parentRecord.value!.version,
          grantId: grantConfirmed.value.grant.grantID,
          grantVersion: grantConfirmed.value.grant.version,
          verifiedParentId: parentSession,
          verifiedDirectory: directory,
          verifiedScope: "default",
          verifiedScopeSource: "recorded",
        })
        if (!child.ok) throw new Error(`${child.code}: ${child.detail}`)
        const paused = ledger.control({
          taskId: child.value.task.taskID,
          callerSessionId: parentSession,
          expectedVersion: child.value.task.version,
          operation: "pause",
        })
        if (!paused.ok) throw new Error(`${paused.code}: ${paused.detail}`)
        const stop = ledger.beginExecutorStop({
          tasks: [
            {
              taskID: child.value.task.taskID,
              generation: paused.value.task.generation,
              ownerActivation: owner,
            },
          ],
          at: host.now(),
          inFlightAtStop: 0,
        })
        if (!stop.ok) throw new Error(`${stop.code}: ${stop.detail}`)
        const closed = ledger.completeExecutorStop({
          taskID: child.value.task.taskID,
          generation: paused.value.task.generation,
          ownerActivation: owner,
          at: host.now(),
          inFlightAtStop: 0,
        })
        if (!closed.ok) throw new Error(`${closed.code}: ${closed.detail}`)
        return paused.value.task
      }

      const childATask = delegateChild(childA, "root-overlap-a", "activation-a")
      const childBTask = delegateChild(childB, "root-overlap-b", "activation-a")
      const fencedA = appA.fenceTaskForStop({
        taskID: childATask.taskID,
        ownerActivation: "activation-a",
        generation: childATask.generation,
      })
      const fencedB = appA.fenceTaskForStop({
        taskID: childBTask.taskID,
        ownerActivation: "activation-a",
        generation: childBTask.generation,
      })
      expect(fencedA.ok).toBe(true)
      expect(fencedB.ok).toBe(true)

      // Move the parent to activation-b through the real cascade transaction.
      const parentStop = ledger.beginExecutorStop({
        tasks: [
          {
            taskID: parentRecord.value.taskID,
            generation: parentRecord.value.generation,
            ownerActivation: "activation-a",
          },
        ],
        at: host.now(),
        inFlightAtStop: 0,
      })
      if (!parentStop.ok) throw new Error(`${parentStop.code}: ${parentStop.detail}`)
      const parentClosed = ledger.completeExecutorStop({
        taskID: parentRecord.value.taskID,
        generation: parentRecord.value.generation,
        ownerActivation: "activation-a",
        at: host.now(),
        inFlightAtStop: 0,
      })
      if (!parentClosed.ok) throw new Error(`${parentClosed.code}: ${parentClosed.detail}`)
      const cascadePrepared = ledger.prepareParentCascade({
        parentTaskId: parentRecord.value.taskID,
        callerSessionId: parentSession,
        oldOwnerActivation: "activation-a",
        oldGeneration: parentRecord.value.generation,
        expectedVersion: parentRecord.value.version,
        newOwnerActivation: "activation-b",
        targetSessionId: parentSession,
        directory,
        peerScope: "default",
        mode: "alert",
        intent: "transfer-only",
        at: host.now(),
      })
      if (!cascadePrepared.ok) throw new Error(`${cascadePrepared.code}: ${cascadePrepared.detail}`)
      const cascadeConfirmed = ledger.confirmParentCascade({
        parentTaskId: parentRecord.value.taskID,
        callerSessionId: parentSession,
        oldOwnerActivation: "activation-a",
        oldGeneration: parentRecord.value.generation,
        expectedVersion: parentRecord.value.version,
        newOwnerActivation: "activation-b",
        targetSessionId: parentSession,
        directory,
        peerScope: "default",
        mode: "alert",
        intent: "transfer-only",
        challenge: cascadePrepared.value.challenge,
        termsDigest: cascadePrepared.value.termsDigest,
        at: host.now() + 1,
      })
      if (!cascadeConfirmed.ok) throw new Error(`${cascadeConfirmed.code}: ${cascadeConfirmed.detail}`)
      const newParent = ledger.show({ taskID: parentRecord.value.taskID, sessionID: parentSession })
      if (!newParent.ok || newParent.value === null) throw new Error("new parent missing")
      expect(newParent.value).toMatchObject({ ownerActivation: "activation-b", watchState: "active" })

      // A new source for child A from the transferred parent; then a legal
      // cross-owner child rebind.
      const sourcePrepared = ledger.prepareDelegationGrant({
        taskId: parentRecord.value.taskID,
        callerSessionId: parentSession,
        ownerActivation: "activation-b",
        expectedVersion: newParent.value.version,
        targetSessionId: childA,
        mode: "limited-correction",
        scopeDirectory: directory,
        scopePeerScope: "default",
        deployment: "single-host-same-location",
        at: host.now() + 2,
      })
      if (!sourcePrepared.ok) throw new Error(`${sourcePrepared.code}: ${sourcePrepared.detail}`)
      const sourceConfirmed = ledger.confirmDelegationGrant({
        challenge: sourcePrepared.value.challenge,
        taskId: parentRecord.value.taskID,
        callerSessionId: parentSession,
        ownerActivation: "activation-b",
        expectedVersion: sourcePrepared.value.expectedVersion,
        generation: sourcePrepared.value.generation,
        targetSessionId: sourcePrepared.value.targetSessionID,
        mode: sourcePrepared.value.mode,
        scopeDirectory: sourcePrepared.value.scopeDirectory,
        scopePeerScope: sourcePrepared.value.scopePeerScope,
        deployment: "single-host-same-location",
        termsDigest: sourcePrepared.value.termsDigest,
        at: host.now() + 3,
      })
      if (!sourceConfirmed.ok) throw new Error(`${sourceConfirmed.code}: ${sourceConfirmed.detail}`)
      const childANow = ledger.show({ taskID: childATask.taskID, sessionID: childA })
      if (!childANow.ok || childANow.value === null) throw new Error("child A missing")
      const appB = createWatchApplication({
        ledgerPath: path,
        activationID: "activation-b",
        runtime: { appName: "opencode", appVersion: "2.3.0", platform: "linux", arch: "x64" },
        now: () => ports.scheduler.now(),
        sessionAtLocation: (sessionID) => sessionAtLocation(ports.sessions, sessionID, directory),
        recoveryPort: () => ({
          async scope(sessionID) {
            return sessionID === parentSession || sessionID === childA || sessionID === childB
              ? { directory, peerScope: "default", version: "scope-v1" }
              : null
          },
          async evidence(input) {
            return stableRecoveryEvidence(input.sessionID, directory)
          },
          async sessionFacts(sessionID) {
            if (sessionID === parentSession) return { parentID: null, directory }
            if (sessionID === childA || sessionID === childB) return { parentID: parentSession, directory }
            return null
          },
        }),
      })
      try {
        const preparedA = await appB.prepareDelegatedRecovery({
          callerSessionID: parentSession,
          parentTaskID: parentRecord.value.taskID,
          childTaskID: childATask.taskID,
          expectedVersion: childANow.value.version,
          expectedParentVersion: newParent.value.version,
          mode: "limited-correction",
          intent: "transfer-only",
          deployment: "single-host-same-location",
        })
        if (!preparedA.ok || preparedA.challenge === null) throw new Error(JSON.stringify(preparedA.failure))
        const confirmedA = await appB.confirmDelegatedRecovery({
          callerSessionID: parentSession,
          parentTaskID: parentRecord.value.taskID,
          childTaskID: childATask.taskID,
          expectedVersion: childANow.value.version,
          expectedParentVersion: newParent.value.version,
          challenge: preparedA.challenge.challenge,
          termsDigest: preparedA.challenge.termsDigest,
          mode: "limited-correction",
          intent: "transfer-only",
          deployment: "single-host-same-location",
        })
        if (!confirmedA.ok) throw new Error(JSON.stringify(confirmedA.failure))
        expect(ledger.show({ taskID: childATask.taskID, sessionID: childA })).toMatchObject({
          ok: true,
          value: { ownerActivation: "activation-b", generation: childANow.value.generation + 1, watchState: "paused" },
        })
      } finally {
        appB.dispose()
      }

      // appA's child-A root is stale now; it must not keep blocking A.
      const afterA = await appA.prepareDelegatedRecovery({
        callerSessionID: parentSession,
        parentTaskID: parentRecord.value.taskID,
        childTaskID: childATask.taskID,
        expectedVersion: childANow.value.version,
        expectedParentVersion: newParent.value.version,
        mode: "limited-correction",
        intent: "transfer-only",
        deployment: "single-host-same-location",
      })
      expect(afterA).toMatchObject({ ok: false, challenge: null })
      expect(afterA.failure?.reason ?? "").not.toContain("fencing")

      // Parent readiness now allows the child's own paused root; the ledger
      // still refuses because that child has no closed proof for its new binding.
      const cascadeAttempt = await appA.prepareParentCascade({
        callerSessionID: parentSession,
        parentTaskID: parentRecord.value.taskID,
        expectedVersion: newParent.value.version,
        mode: "limited-correction",
        intent: "transfer-only",
        deployment: "single-host-same-location",
      })
      expect(cascadeAttempt.ok).toBe(false)
      expect(cascadeAttempt.failure?.reason ?? "").not.toContain("fencing")
      expect(cascadeAttempt.failure?.code).toBe("E_WATCH_INVALID_TRANSITION")

      // A parent's own root blocks child B even though B's root is the only child root left.
      expect(
        appA.fenceTaskForStop({
          taskID: parentRecord.value.taskID,
          ownerActivation: "activation-b",
          generation: newParent.value.generation,
        }).ok,
      ).toBe(true)
      const childBWithParent = await appA.prepareDelegatedRecovery({
        callerSessionID: parentSession,
        parentTaskID: parentRecord.value.taskID,
        childTaskID: childBTask.taskID,
        expectedVersion: childBTask.version,
        expectedParentVersion: newParent.value.version,
        mode: "limited-correction",
        intent: "transfer-only",
        deployment: "single-host-same-location",
      })
      expect(childBWithParent).toMatchObject({ ok: false, challenge: null })
      expect(childBWithParent.failure?.reason ?? "").toContain("fencing")
    } finally {
      appA.dispose()
      ledger.close()
    }
  })

  test("a paused parent cascade resumes and releases its new parent binding", async () => {
    const state = mkdtempSync(join(tmpdir(), "session-peers-parent-cascade-resume-"))
    scratch.push(state)
    const parentSession = "ses_cascade_parent"
    const childASession = "ses_cascade_child_a"
    const childBSession = "ses_cascade_child_b"
    const foreignSession = "ses_cascade_foreign"
    const host = fakeHost({
      sessions: [
        { id: parentSession },
        { id: childASession, parentID: parentSession },
        { id: childBSession, parentID: parentSession },
        { id: foreignSession },
      ],
      caller: parentSession,
    })
    const ports = createHost(host.context)
    const directory = ports.location.directory
    const path = join(state, "watch-ledger.sqlite3")
    let observer: ReturnType<typeof createWatchObserver> | undefined
    let coordinator: TaskStopCoordinator | undefined
    const observation = (sessionID: string): SessionObservationEvidence => ({
      kind: "available",
      contractVersion: 1,
      boot: "boot-parent",
      incarnation: "inc-parent",
      observedAt: ports.scheduler.now(),
      location: { directory },
      sessionID,
      execution: {
        state: "idle",
        claimed: false,
        lastBusyAt: ports.scheduler.now(),
        lastIdleAt: ports.scheduler.now(),
        outcome: "succeeded",
      },
      forms: [],
      retry: null,
      inbox: { cursor: 1, ordinal: 4, items: [] },
      cursor: { revision: 1, inbox: 1 },
      coverage: { execution: "exact", forms: "exact", retry: "exact", inbox: "exact" },
    })
    const evidenceSource = {
      observation: {
        async read(sessionID: string) { return observation(sessionID) },
        diagnostics: () => ({ pending: 0, active: 0, opens: 0, closes: 0, quarantined: null }),
      } as SessionObservationPort,
      permissions: { async list() { return [] } } as PermissionLookup,
      asks: {
        async list() { return [] },
        async read() { return undefined },
        async write() {},
        async remove() {},
      } as RecordStore<AskRecord>,
      replies: {
        async list() { return [] },
        async read() { return undefined },
        async write() {},
        async remove() {},
      } as RecordStore<ReplyRecord>,
    }
    let evidenceGate: Promise<void> | undefined
    let evidenceStarted: (() => void) | undefined
    const app = createWatchApplication({
      ledgerPath: path,
      activationID: "activation-a",
      runtime: { appName: "opencode", appVersion: "2.3.0", platform: "linux", arch: "x64" },
      now: () => ports.scheduler.now(),
      sessionAtLocation: (sessionID) => sessionAtLocation(ports.sessions, sessionID, directory),
      observationFor: (taskID) => observer?.observationFor(taskID) ?? null,
      onTaskPaused: (task) => coordinator?.begin(task),
      delegation: (ledger) =>
        createDelegationAuthority({
          ledger,
          sessions: ports.sessions,
          scopeOf: async () => ({ scope: "default", source: "recorded" }),
          activationID: "activation-a",
          closing: () => false,
          now: () => ports.scheduler.now(),
        }),
      recoveryPort: () => ({
        async scope(sessionID) {
          return sessionID === parentSession || sessionID === childASession || sessionID === childBSession
            ? { directory, peerScope: "default", version: "scope-v1" }
            : null
        },
        async sessionFacts(sessionID) {
          if (sessionID === parentSession) return { parentID: null, directory }
          if (sessionID === childASession || sessionID === childBSession) {
            return { parentID: parentSession, directory }
          }
          return null
        },
        async evidence({ sessionID }) {
          evidenceStarted?.()
          evidenceStarted = undefined
          if (evidenceGate !== undefined) await evidenceGate
          return collectRecoveryEvidence(evidenceSource, sessionID, { now: () => ports.scheduler.now() })
        },
      }),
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
          return { kind: "accepted", admissionID: "must-not-send" }
        },
      },
      activationID: "activation-a",
      now: () => ports.scheduler.now(),
      warn: () => {},
    })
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
      warn: () => {},
    })
    coordinator = createTaskStopCoordinator({ executor, observer, service: app, timeoutMs: 1_000 })
    observer.start()
    const ledgerResult = openWatchLedger({ path, busyTimeoutMs: 2_000, openAttempts: 20, now: () => host.now() })
    if (!ledgerResult.ok) throw new Error(`${ledgerResult.code}: ${ledgerResult.detail}`)
    const ledger: WatchLedger = ledgerResult.ledger
    try {
      const enrolled = app.enroll({ callerSessionID: parentSession, requestID: "cascade-parent", goal: "parent goal" })
      if (!enrolled.ok || enrolled.task === null) throw new Error(JSON.stringify(enrolled.failure))
      const began = app.report({
        callerSessionID: parentSession,
        taskID: enrolled.task.taskID,
        expectedVersion: enrolled.task.version,
        reportID: "cascade-parent-begin",
        kind: "begin",
        evidence: {},
      })
      if (!began.ok || began.task === null) throw new Error(JSON.stringify(began.failure))
      const parentRecord = ledger.show({ taskID: began.task.taskID, sessionID: parentSession })
      if (!parentRecord.ok || parentRecord.value === null) throw new Error("parent record missing")

      const delegateChild = (target: string, requestID: string) => {
        const prepared = ledger.prepareDelegationGrant({
          taskId: parentRecord.value!.taskID,
          callerSessionId: parentSession,
          ownerActivation: "activation-a",
          expectedVersion: parentRecord.value!.version,
          targetSessionId: target,
          mode: "alert",
          scopeDirectory: directory,
          scopePeerScope: "default",
          at: host.now(),
        })
        if (!prepared.ok) throw new Error(`${prepared.code}: ${prepared.detail}`)
        const confirmed = ledger.confirmDelegationGrant({
          challenge: prepared.value.challenge,
          taskId: parentRecord.value!.taskID,
          callerSessionId: parentSession,
          ownerActivation: "activation-a",
          expectedVersion: prepared.value.expectedVersion,
          generation: prepared.value.generation,
          targetSessionId: prepared.value.targetSessionID,
          mode: prepared.value.mode,
          scopeDirectory: prepared.value.scopeDirectory,
          scopePeerScope: prepared.value.scopePeerScope,
          termsDigest: prepared.value.termsDigest,
          at: host.now() + 1,
        })
        if (!confirmed.ok) throw new Error(`${confirmed.code}: ${confirmed.detail}`)
        const child = ledger.delegatedEnroll({
          requestId: requestID,
          initiatorSessionId: parentSession,
          targetSessionId: target,
          parentTaskId: parentRecord.value!.taskID,
          goal: `goal ${target}`,
          mode: "alert",
          ownerActivation: "activation-a",
          expectedVersion: parentRecord.value!.version,
          grantId: confirmed.value.grant.grantID,
          grantVersion: confirmed.value.grant.version,
          verifiedParentId: parentSession,
          verifiedDirectory: directory,
          verifiedScope: "default",
          verifiedScopeSource: "recorded",
        })
        if (!child.ok) throw new Error(`${child.code}: ${child.detail}`)
        return child.value.task
      }
      const childA = delegateChild(childASession, "cascade-child-a")
      const childB = delegateChild(childBSession, "cascade-child-b")
      const foreignEnrolled = app.enroll({
        callerSessionID: foreignSession,
        requestID: "cascade-foreign",
        goal: "foreign ordinary goal",
      })
      if (!foreignEnrolled.ok || foreignEnrolled.task === null) {
        throw new Error(JSON.stringify(foreignEnrolled.failure))
      }
      const foreignRecord = ledger.show({ taskID: foreignEnrolled.task.taskID, sessionID: foreignSession })
      if (!foreignRecord.ok || foreignRecord.value === null) throw new Error("foreign record missing")

      for (const task of [parentRecord.value, childA, childB]) {
        const paused = app.control({
          callerSessionID: parentSession,
          taskID: task.taskID,
          expectedVersion: task.version,
          operation: "pause",
        })
        if (!paused.ok) throw new Error(JSON.stringify(paused.failure))
        await app.settled(2_000)
      }
      const pausedParent = ledger.show({ taskID: parentRecord.value.taskID, sessionID: parentSession })
      if (!pausedParent.ok || pausedParent.value === null) throw new Error("paused parent missing")
      expect(pausedParent.value.watchState).toBe("paused")

      const rpcDeps = { enabled: true, watch: app, sessions: ports.sessions, directory }
      const cascadeInput = {
        operation: "prepare" as const,
        sessionID: parentSession,
        branch: "parent-cascade" as const,
        parentTaskID: parentRecord.value.taskID,
        expectedVersion: pausedParent.value.version,
        mode: "alert" as const,
        intent: "resume-monitoring" as const,
      }
      const viewed = await watchRecoveryRpc(rpcDeps, { ...cascadeInput, operation: "view" })
      const viewedPayload = readWatchRecoveryPayload(viewed)
      if (viewedPayload === undefined) throw new Error("cascade view did not decode")
      expect(viewedPayload).toMatchObject({ challenge: null, missingEvidence: null })
      const prepared = await watchRecoveryRpc(rpcDeps, cascadeInput)
      const preparedPayload = readWatchRecoveryPayload(prepared)
      if (preparedPayload === undefined || preparedPayload.challenge === null) {
        throw new Error(JSON.stringify(preparedPayload?.failure))
      }
      const nonce = preparedPayload.challenge.challenge
      const confirmInput = {
        operation: "confirm" as const,
        sessionID: parentSession,
        branch: "parent-cascade" as const,
        parentTaskID: parentRecord.value.taskID,
        expectedVersion: pausedParent.value.version,
        challenge: nonce,
        termsDigest: preparedPayload.challenge.termsDigest,
        mode: "alert" as const,
        intent: "resume-monitoring" as const,
      }
      // A real tracked confirm holds on the fresh evidence await; a second
      // confirm is fenced while the first is in flight, and nothing is consumed.
      let releaseEvidence!: () => void
      evidenceGate = new Promise((resolve) => {
        releaseEvidence = resolve
      })
      const startedConfirm = new Promise<void>((resolve) => {
        evidenceStarted = resolve
      })
      const heldConfirm = watchRecoveryRpc(rpcDeps, confirmInput)
      await startedConfirm
      const fencedConfirm = await watchRecoveryRpc(rpcDeps, confirmInput)
      expect(fencedConfirm).toMatchObject({ ok: false, failure: { code: "E_WATCH_UNSUPPORTED" } })
      const fencedPrepare = await watchRecoveryRpc(rpcDeps, cascadeInput)
      expect(fencedPrepare).toMatchObject({ ok: false, failure: { code: "E_WATCH_UNSUPPORTED" } })

      // A repeat pause of an already-paused child keeps version/stop proof but
      // starts a new retry drain; the in-flight confirm must not treat the old
      // snapshot as still reviewed.
      const childBBefore = ledger.show({ taskID: childB.taskID, sessionID: childBSession })
      if (!childBBefore.ok || childBBefore.value === null) throw new Error("child B before retry missing")
      const repeatPause = app.control({
        callerSessionID: parentSession,
        taskID: childB.taskID,
        expectedVersion: childBBefore.value.version,
        operation: "pause",
      })
      if (!repeatPause.ok) throw new Error(JSON.stringify(repeatPause))
      expect(repeatPause).toMatchObject({ ok: true, task: null, changed: false })
      const childBRetry = ledger.show({ taskID: childB.taskID, sessionID: childBSession })
      if (!childBRetry.ok || childBRetry.value === null) throw new Error("child B retry record missing")
      expect(childBRetry.value.version).toBe(childBBefore.value.version)
      expect(
        ledger.executorStopState({
          taskID: childB.taskID,
          generation: childBBefore.value.generation,
          ownerActivation: childBBefore.value.ownerActivation,
        }),
      ).toMatchObject({ ok: true, value: { state: "quiesced" } })

      const stillPaused = ledger.show({ taskID: parentRecord.value.taskID, sessionID: parentSession })
      if (!stillPaused.ok || stillPaused.value === null) throw new Error("paused parent missing")
      expect(stillPaused.value.watchState).toBe("paused")
      const heldDb = new Database(path, { readonly: true })
      try {
        expect(
          heldDb.query("SELECT consumed_at FROM watch_parent_cascade_challenges WHERE challenge = ?").get(nonce),
        ).toEqual({ consumed_at: null })
      } finally {
        heldDb.close()
      }
      releaseEvidence()
      evidenceGate = undefined
      const refusedConfirm = readWatchRecoveryPayload(await heldConfirm)
      if (refusedConfirm === undefined || refusedConfirm.failure === null) {
        throw new Error("held confirm unexpectedly succeeded")
      }
      expect(refusedConfirm).toMatchObject({ ok: false, failure: { code: "E_WATCH_STALE" } })
      const refusedDb = new Database(path, { readonly: true })
      try {
        expect(
          refusedDb.query("SELECT consumed_at FROM watch_parent_cascade_challenges WHERE challenge = ?").get(nonce),
        ).toEqual({ consumed_at: null })
      } finally {
        refusedDb.close()
      }
      expect(
        ledger.show({ taskID: parentRecord.value.taskID, sessionID: parentSession }),
      ).toMatchObject({ ok: true, value: { watchState: "paused" } })
      const grantsBeforeReview = ledger.delegationGrantsFor(parentRecord.value.taskID)
      if (!grantsBeforeReview.ok) throw new Error(`${grantsBeforeReview.code}: ${grantsBeforeReview.detail}`)
      expect(grantsBeforeReview.value.every((grant) => grant.state === "granted")).toBe(true)

      // A late foreign root with unknown relations must also fail the final
      // duty review even though it shares no participant with this cascade.
      let releaseForeign!: () => void
      evidenceGate = new Promise((resolve) => {
        releaseForeign = resolve
      })
      const startedForeign = new Promise<void>((resolve) => {
        evidenceStarted = resolve
      })
      const heldForeignConfirm = watchRecoveryRpc(rpcDeps, confirmInput)
      await startedForeign
      const hiddenLinks = new Database(path)
      hiddenLinks.run("ALTER TABLE watch_delegated_tasks RENAME TO watch_delegated_tasks_race_hidden")
      hiddenLinks.close()
      const unknownForeign = app.fenceTaskForStop({
        taskID: foreignRecord.value.taskID,
        ownerActivation: "activation-a",
        generation: foreignRecord.value.generation,
      })
      expect(unknownForeign.ok).toBe(false)
      const restoredLinks = new Database(path)
      restoredLinks.run("ALTER TABLE watch_delegated_tasks_race_hidden RENAME TO watch_delegated_tasks")
      restoredLinks.close()
      releaseForeign()
      evidenceGate = undefined
      const foreignRefused = readWatchRecoveryPayload(await heldForeignConfirm)
      if (foreignRefused === undefined || foreignRefused.failure === null) {
        throw new Error("foreign unknown-root confirm unexpectedly succeeded")
      }
      expect(foreignRefused).toMatchObject({ ok: false, failure: { code: "E_WATCH_STALE" } })
      const foreignNonceDb = new Database(path, { readonly: true })
      try {
        expect(
          foreignNonceDb
            .query("SELECT consumed_at FROM watch_parent_cascade_challenges WHERE challenge = ?")
            .get(nonce),
        ).toEqual({ consumed_at: null })
      } finally {
        foreignNonceDb.close()
      }
      // A controlled retry rebuilds the foreign root as known, so it is proven
      // foreign and no longer blocks the reviewed parent set.
      expect(
        app.fenceTaskForStop({
          taskID: foreignRecord.value.taskID,
          ownerActivation: "activation-a",
          generation: foreignRecord.value.generation,
        }).ok,
      ).toBe(true)

      await app.settled(2_000)
      const retryPreparedRpc = await watchRecoveryRpc(rpcDeps, cascadeInput)
      const retryPrepared = readWatchRecoveryPayload(retryPreparedRpc)
      if (retryPrepared === undefined || retryPrepared.challenge === null) {
        throw new Error(JSON.stringify(retryPrepared?.failure))
      }
      const retryNonce = retryPrepared.challenge.challenge
      const confirmed = await watchRecoveryRpc(rpcDeps, {
        ...confirmInput,
        challenge: retryNonce,
        termsDigest: retryPrepared.challenge.termsDigest,
      })
      const confirmedPayload = readWatchRecoveryPayload(confirmed)
      if (confirmedPayload === undefined || confirmedPayload.task === null) {
        throw new Error(JSON.stringify(confirmedPayload?.failure))
      }
      expect(confirmedPayload.ok).toBe(true)
      expect(JSON.stringify(confirmedPayload)).not.toContain(retryNonce)
      const parentAfter = ledger.show({ taskID: parentRecord.value.taskID, sessionID: parentSession })
      if (!parentAfter.ok || parentAfter.value === null) throw new Error("parent after missing")
      expect(parentAfter.value).toMatchObject({
        ownerActivation: "activation-a",
        generation: pausedParent.value.generation + 1,
        watchState: "active",
      })
      for (const child of [childA, childB]) {
        const after = ledger.show({ taskID: child.taskID, sessionID: child.targetSessionID })
        if (!after.ok || after.value === null) throw new Error("child after missing")
        expect(after.value).toMatchObject({
          ownerActivation: "activation-a",
          generation: child.generation,
          watchState: "paused",
        })
      }
      const auditDb = new Database(path)
      const audit = auditDb
        .query("SELECT intent, host_inbox_ordinal FROM watch_parent_cascade_audit ORDER BY confirmed_at DESC LIMIT 1")
        .get() as { intent: string; host_inbox_ordinal: number }
      auditDb.close()
      expect(audit).toEqual({ intent: "resume-monitoring", host_inbox_ordinal: 4 })
      const oldParentProof = await executor.finalizeTaskQuiescence({
        taskID: parentRecord.value.taskID,
        ownerActivation: pausedParent.value.ownerActivation,
        generation: pausedParent.value.generation,
        drained: true,
        timedOut: false,
      })
      expect(oldParentProof).toMatchObject({
        quiesced: false,
        reason: "the task binding changed before proof",
      })
      const newParentFacts = ledger.recoveryFacts(parentRecord.value.taskID)
      expect(newParentFacts).toMatchObject({ ok: true, value: { stop: { state: "missing" } } })
      expect(observer.observationFor(parentRecord.value.taskID)).toBeNull()
      for (const child of [childA, childB]) {
        expect(observer.observationFor(child.taskID)).toBeNull()
      }
      expect(sent).toEqual([])

      // The committed cascade lets the new parent binding prepare and confirm
      // the source grant that child A's rebind needs.
      const grantPrepared = await app.prepareDelegationGrant({
        callerSessionID: parentSession,
        parentTaskID: parentRecord.value.taskID,
        expectedVersion: parentAfter.value.version,
        targetSessionID: childASession,
        mode: "alert",
      })
      if (!grantPrepared.ok || grantPrepared.challenge === null) {
        throw new Error(JSON.stringify(grantPrepared.failure))
      }
      const grantConfirmed = await app.confirmDelegationGrant({
        callerSessionID: parentSession,
        parentTaskID: parentRecord.value.taskID,
        expectedVersion: grantPrepared.challenge.expectedVersion,
        generation: grantPrepared.challenge.generation,
        targetSessionID: grantPrepared.challenge.targetSessionID,
        mode: grantPrepared.challenge.mode,
        scopeDirectory: grantPrepared.challenge.scopeDirectory,
        scopePeerScope: grantPrepared.challenge.scopePeerScope,
        termsDigest: grantPrepared.challenge.termsDigest,
        challenge: grantPrepared.challenge.challenge,
      })
      if (!grantConfirmed.ok) throw new Error(JSON.stringify(grantConfirmed.failure))

      const childANow = ledger.show({ taskID: childA.taskID, sessionID: childASession })
      if (!childANow.ok || childANow.value === null) throw new Error("child A missing")
      const rebindPrepared = await watchRecoveryRpc(rpcDeps, {
        operation: "prepare",
        sessionID: parentSession,
        branch: "child-rebind",
        parentTaskID: parentRecord.value.taskID,
        childTaskID: childA.taskID,
        expectedVersion: childANow.value.version,
        expectedParentVersion: parentAfter.value.version,
        mode: "alert",
        intent: "resume-monitoring",
      })
      const rebindPayload = readWatchRecoveryPayload(rebindPrepared)
      if (rebindPayload === undefined || rebindPayload.challenge === null) {
        throw new Error(JSON.stringify(rebindPayload?.failure))
      }
      const rebindConfirmed = await watchRecoveryRpc(rpcDeps, {
        operation: "confirm",
        sessionID: parentSession,
        branch: "child-rebind",
        parentTaskID: parentRecord.value.taskID,
        childTaskID: childA.taskID,
        expectedVersion: childANow.value.version,
        expectedParentVersion: parentAfter.value.version,
        challenge: rebindPayload.challenge.challenge,
        termsDigest: rebindPayload.challenge.termsDigest,
        mode: "alert",
        intent: "resume-monitoring",
      })
      const rebound = readWatchRecoveryPayload(rebindConfirmed)
      if (rebound === undefined || rebound.task === null) throw new Error(JSON.stringify(rebound?.failure))
      expect(rebound.ok).toBe(true)
      const childAAfter = ledger.show({ taskID: childA.taskID, sessionID: childASession })
      if (!childAAfter.ok || childAAfter.value === null) throw new Error("child A after missing")
      expect(childAAfter.value).toMatchObject({ generation: childANow.value.generation + 1, watchState: "active" })
      const childBAfter = ledger.show({ taskID: childB.taskID, sessionID: childBSession })
      if (!childBAfter.ok || childBAfter.value === null) throw new Error("child B after missing")
      expect(childBAfter.value).toMatchObject({ generation: childB.generation, watchState: "paused" })

      // Child B keeps its own root and stays fenced until its own recovery.
      const blocked = await app.prepareRecovery({
        callerSessionID: parentSession,
        taskID: childB.taskID,
        expectedVersion: childBAfter.value.version,
        mode: "alert",
        intent: "transfer-only",
      })
      expect(blocked).toMatchObject({ ok: false, challenge: null })
      expect(blocked.failure?.reason ?? "").toContain("task stop is fencing")
      expect(sent).toEqual([])

      // Unknown relation reads refuse the parent cascade before any mutation.
      const hidden = new Database(path)
      hidden.run("ALTER TABLE watch_delegated_tasks RENAME TO watch_delegated_tasks_hidden")
      hidden.close()
      const unknown = await app.prepareParentCascade({
        callerSessionID: parentSession,
        parentTaskID: parentRecord.value.taskID,
        expectedVersion: parentAfter.value.version,
        mode: "alert",
        intent: "resume-monitoring",
      })
      expect(unknown).toMatchObject({ ok: false, challenge: null, failure: { code: "E_WATCH_UNSUPPORTED" } })
      expect(unknown.failure?.reason ?? "").toContain("fencing")
      const restored = new Database(path)
      restored.run("ALTER TABLE watch_delegated_tasks_hidden RENAME TO watch_delegated_tasks")
      restored.close()

      // A new or retried child stop clears the cascade retirement and blocks
      // parent-origin operations again.
      expect(
        app.fenceTaskForStop({
          taskID: childB.taskID,
          ownerActivation: "activation-a",
          generation: childBAfter.value.generation,
        }).ok,
      ).toBe(true)
      const blockedParent = await app.prepareDelegationGrant({
        callerSessionID: parentSession,
        parentTaskID: parentRecord.value.taskID,
        expectedVersion: parentAfter.value.version,
        targetSessionID: childASession,
        mode: "alert",
      })
      expect(blockedParent).toMatchObject({ ok: false, challenge: null })
      expect(blockedParent.failure?.reason ?? "").toContain("task stop is fencing")

      app.dispose()
      const closingCascade = await app.prepareParentCascade({
        callerSessionID: parentSession,
        parentTaskID: parentRecord.value.taskID,
        expectedVersion: parentAfter.value.version,
        mode: "alert",
        intent: "resume-monitoring",
      })
      expect(closingCascade).toMatchObject({ ok: false, challenge: null, failure: { code: "E_WATCH_UNSUPPORTED" } })
      expect(closingCascade.failure?.reason ?? "").toContain("fencing")
    } finally {
      observer?.dispose()
      app.dispose()
      ledger.close()
    }
  })

})
