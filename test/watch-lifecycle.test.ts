/**
 * Lifecycle stop/quiescence first pass.
 *
 * These tests pin the old executor's synchronous stopping entry and the
 * evidence report it may produce. A timeout is not quiescence; an accepted
 * attempt without a receipt is not clear; a queued kick after stopping never
 * reserves or sends.
 */

import { afterEach, describe, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import { WATCH_CORRECTION_TERMS, type WatchObservationView } from "../src/domain/watch.ts"
import {
  openWatchLedger,
  type ClaimCorrectionInput,
  type RecordCorrectionOutcomeInput,
  type ReserveCorrectionInput,
  type WatchLedger,
} from "../src/watch/ledger.ts"
import type { SessionLookup, SessionRecord } from "../src/host/session.ts"
import {
  createCorrectionExecutor,
  type CorrectionDeliveryOutcome,
  type CorrectionDeliveryRequest,
  type CorrectionExecutor,
  type CorrectionExecutorAuthority,
} from "../src/watch/executor.ts"
import { correctionGateWithVerifiedTuples } from "../src/watch/correction.ts"
import { createWatchApplication } from "../src/watch/service.ts"
import { createWatchObserver } from "../src/watch/observe.ts"
import type { DelegationAuthority } from "../src/watch/delegation-authority.ts"
import { fakePluginStorage, fakeStorage } from "./fake-storage.ts"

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
const describeLifecycle = safeRuntime ? describe : describe.skip

const scratch: string[] = []
afterEach(() => {
  for (const directory of scratch.splice(0)) rmSync(directory, { recursive: true, force: true })
})

function open(clock: { value: number }): WatchLedger {
  const directory = mkdtempSync(join(tmpdir(), "session-peers-lifecycle-"))
  scratch.push(directory)
  const opened = openWatchLedger({
    path: join(directory, "watch-ledger.sqlite3"),
    busyTimeoutMs: 2_000,
    openAttempts: 20,
    now: () => clock.value,
  })
  if (!opened.ok) throw new Error(`${opened.code}: ${opened.detail}`)
  return opened.ledger
}

function seed(ledger: WatchLedger, clock: { value: number }): { taskID: string; generation: number } {
  const enrolled = ledger.enroll({
    requestId: "lifecycle-task",
    initiatorSessionId: "ses_a",
    targetSessionId: "ses_a",
    goal: "ship the lifecycle slice",
    mode: "alert",
    ownerActivation: "activation-a",
  })
  if (!enrolled.ok) throw new Error(enrolled.code)
  let task = enrolled.value.task
  const began = ledger.report({
    taskId: task.taskID,
    callerSessionId: "ses_a",
    expectedVersion: task.version,
    reportId: "lifecycle-begin",
    kind: "begin",
    evidence: {},
  })
  if (!began.ok) throw new Error(began.code)
  task = began.value.task
  const prepared = ledger.prepareCorrectionGrant({
    taskId: task.taskID,
    callerSessionId: "ses_a",
    ownerActivation: "activation-a",
    expectedVersion: task.version,
    reviewSummary: WATCH_CORRECTION_TERMS,
    deployment: "single-host-same-location",
    at: clock.value,
  })
  if (!prepared.ok) throw new Error(`${prepared.code}: ${prepared.detail}`)
  const confirmed = ledger.confirmCorrectionGrant({
    challenge: prepared.value.challenge,
    taskId: task.taskID,
    callerSessionId: "ses_a",
    ownerActivation: "activation-a",
    expectedVersion: prepared.value.expectedVersion,
    generation: prepared.value.generation,
    termsDigest: prepared.value.termsDigest,
    deployment: "single-host-same-location",
    at: clock.value,
  })
  if (!confirmed.ok) throw new Error(`${confirmed.code}: ${confirmed.detail}`)
  return { taskID: confirmed.value.task.taskID, generation: confirmed.value.task.generation }
}

function authority(ledger: WatchLedger): CorrectionExecutorAuthority {
  return {
    liveTasks() {
      const listed = ledger.listActive()
      return listed.ok ? listed.value : []
    },
    stopInventory() {
      const listed = ledger.listOwned("activation-a")
      return listed.ok
        ? { ok: true as const, tasks: listed.value }
        : { ok: false as const, reason: listed.code }
    },
    beginExecutorStop(input) {
      return ledger.beginExecutorStop(input)
    },
    completeExecutorStop(input) {
      return ledger.completeExecutorStop(input)
    },
    snapshot(taskID) {
      const snapshot = ledger.correction(taskID)
      return snapshot.ok ? snapshot.value : undefined
    },
    isDelegatedTask(taskID) {
      const link = ledger.delegatedTaskLink(taskID)
      return !link.ok || link.value !== null
    },
    reserve(input: ReserveCorrectionInput) {
      return ledger.reserveCorrection(input)
    },
    claim(input: ClaimCorrectionInput) {
      return ledger.claimCorrection(input)
    },
    outcome(input: RecordCorrectionOutcomeInput) {
      return ledger.recordCorrectionOutcome(input)
    },
    abort(input) {
      return ledger.abortCorrection(input)
    },
    onChanged() {},
  }
}

function observation(): WatchObservationView {
  return {
    state: "idle-candidate",
    reason: null,
    observedAt: 2_000,
    baselineAt: 1_000,
    idleSince: 1_000,
    trusted: true,
    waits: [],
    waitsPartial: false,
    waitsTruncated: false,
    effective: { idleMs: 120_000, runningSilentMs: 600_000, waitOverdueMs: 1_800_000 },
  }
}

const runtime = {
  appVersion: "2.3.0",
  platform: "linux",
  arch: "x64",
  sqliteVersion: "3.53.4",
  journalMode: "wal",
  synchronous: 2,
  busyTimeoutMs: 500,
  filesystem: "tmpfs",
} as const

function makeExecutor(
  ledger: WatchLedger,
  clock: { value: number },
  sent: CorrectionDeliveryRequest[],
  send: (request: CorrectionDeliveryRequest) => Promise<CorrectionDeliveryOutcome>,
  gateOverride?: (input: Parameters<ReturnType<typeof correctionGateWithVerifiedTuples>>[0]) => ReturnType<ReturnType<typeof correctionGateWithVerifiedTuples>>,
  authorityOverride?: CorrectionExecutorAuthority,
): CorrectionExecutor {
  return createCorrectionExecutor({
    authority: authorityOverride ?? authority(ledger),
    observationFor: () => observation(),
    sameLocation: async () => true,
    runtime: () => runtime,
    ...(gateOverride === undefined
      ? { gate: correctionGateWithVerifiedTuples(["2.3.0/linux/x64"]) }
      : { gate: gateOverride }),
    delivery: {
      async send(request) {
        sent.push(request)
        return send(request)
      },
    },
    activationID: "activation-a",
    now: () => clock.value,
    warn: () => {},
  })
}

async function attempts(ledger: WatchLedger, taskID: string) {
  const snapshot = ledger.correction(taskID)
  if (!snapshot.ok) throw new Error(snapshot.code)
  return snapshot.value.attempts
}

describeLifecycle("executor lifecycle", () => {
  test("a synchronous stop inside the gate prevents the reservation entirely", async () => {
    const clock = { value: 1_000 }
    const ledger = open(clock)
    try {
      const task = seed(ledger, clock)
      const sent: CorrectionDeliveryRequest[] = []
      let executor: CorrectionExecutor | undefined
      const base = correctionGateWithVerifiedTuples(["2.3.0/linux/x64"])
      const gate = (input: Parameters<typeof base>[0]) => {
        const result = base(input)
        if (result.eligible) executor?.beginStopping()
        return result
      }
      executor = makeExecutor(ledger, clock, sent, async () => ({ kind: "accepted", admissionID: "must-not" }), gate)
      executor.kick(task.taskID)
      await executor.settle()
      expect(sent).toHaveLength(0)
      expect(await attempts(ledger, task.taskID)).toHaveLength(0)
      const report = await executor.close({ timeoutMs: 1_000 })
      expect(report).toMatchObject({ stopped: true, drained: true, timedOut: false, quiesced: true })
    } finally {
      ledger.close()
    }
  })

  test("close drains a rejected in-flight delivery and reports a clear task", async () => {
    const clock = { value: 1_000 }
    const ledger = open(clock)
    try {
      const task = seed(ledger, clock)
      const sent: CorrectionDeliveryRequest[] = []
      let release: (() => void) | undefined
      const hold = new Promise<void>((resolve) => {
        release = resolve
      })
      const executor = makeExecutor(ledger, clock, sent, async () => {
        await hold
        return { kind: "rejected", reason: "host refused" }
      })
      executor.kick(task.taskID)
      while (sent.length === 0) await new Promise((resolve) => setTimeout(resolve, 0))
      const closing = executor.close({ timeoutMs: 1_000 })
      release?.()
      const report = await closing
      expect(report).toMatchObject({
        stopped: true,
        drained: true,
        timedOut: false,
        quiesced: true,
        inFlightAtStop: 1,
        tasks: [
          {
            taskID: task.taskID,
            generation: task.generation,
            ownerActivation: "activation-a",
            status: "clear",
            openAttempts: [],
          },
        ],
      })
      expect(await attempts(ledger, task.taskID)).toHaveLength(1)
    } finally {
      ledger.close()
    }
  })

  test("an accepted attempt without a receipt is pending, not quiesced", async () => {
    const clock = { value: 1_000 }
    const ledger = open(clock)
    try {
      const task = seed(ledger, clock)
      const sent: CorrectionDeliveryRequest[] = []
      const executor = makeExecutor(ledger, clock, sent, async () => ({
        kind: "accepted",
        admissionID: "accepted-no-receipt",
      }))
      executor.kick(task.taskID)
      await executor.settle()
      const report = await executor.close({ timeoutMs: 1_000 })
      expect(report.quiesced).toBe(false)
      expect(report.tasks[0]).toMatchObject({
        taskID: task.taskID,
        status: "pending",
        openAttempts: [{ ordinal: 1, phase: "accepted" }],
      })
      expect(await attempts(ledger, task.taskID)).toHaveLength(1)
    } finally {
      ledger.close()
    }
  })

  test("a bounded close timeout does not claim quiescence and never sends again", async () => {
    const clock = { value: 1_000 }
    const ledger = open(clock)
    try {
      const task = seed(ledger, clock)
      const sent: CorrectionDeliveryRequest[] = []
      let release: (() => void) | undefined
      const hold = new Promise<void>((resolve) => {
        release = resolve
      })
      const executor = makeExecutor(ledger, clock, sent, async () => {
        await hold
        return { kind: "accepted", admissionID: "late-after-timeout" }
      })
      executor.kick(task.taskID)
      while (sent.length === 0) await new Promise((resolve) => setTimeout(resolve, 0))
      const report = await executor.close({ timeoutMs: 20 })
      expect(report).toMatchObject({
        stopped: true,
        drained: false,
        timedOut: true,
        quiesced: false,
        inFlightAtStop: 1,
      })
      expect(report.reason).toContain("timed out")
      expect(await attempts(ledger, task.taskID)).toHaveLength(1)
      release?.()
      await executor.settle()
      expect(sent).toHaveLength(1)
      expect((await attempts(ledger, task.taskID))[0]).toMatchObject({ phase: "accepted" })
    } finally {
      ledger.close()
    }
  })

  test("stopping clears queued work while one in-flight call drains", async () => {
    const clock = { value: 1_000 }
    const ledger = open(clock)
    try {
      const task = seed(ledger, clock)
      const sent: CorrectionDeliveryRequest[] = []
      let release: (() => void) | undefined
      const hold = new Promise<void>((resolve) => {
        release = resolve
      })
      const executor = makeExecutor(ledger, clock, sent, async () => {
        await hold
        return { kind: "accepted", admissionID: "queued-once" }
      })
      executor.kick(task.taskID)
      while (sent.length === 0) await new Promise((resolve) => setTimeout(resolve, 0))
      executor.kick(task.taskID)
      executor.beginStopping()
      release?.()
      await executor.settle()
      expect(sent).toHaveLength(1)
      expect(await attempts(ledger, task.taskID)).toHaveLength(1)
    } finally {
      ledger.close()
    }
  })

  test("a late observer error after dispose does not resolve an alert", async () => {
    const clock = { value: 1_000 }
    const directory = mkdtempSync(join(tmpdir(), "session-peers-observer-stop-"))
    scratch.push(directory)
    const app = createWatchApplication({
      ledgerPath: join(directory, "watch-ledger.sqlite3"),
      activationID: "activation-a",
      runtime: { appName: "opencode", appVersion: "2.3.0", platform: "linux", arch: "x64" },
      now: () => clock.value,
    })
    try {
      const enrolled = app.enroll({ callerSessionID: "ses_a", requestID: "observer-stop", goal: "observer stop" })
      if (!enrolled.ok || enrolled.task === null) throw new Error("enroll failed")
      const taskID = enrolled.task.taskID
      const began = app.report({
        callerSessionID: "ses_a",
        taskID,
        expectedVersion: enrolled.task.version,
        reportID: "observer-stop-begin",
        kind: "begin",
        evidence: {},
      })
      if (!began.ok) throw new Error("begin failed")
      const alert = app.upsertAlert({
        taskId: taskID,
        dedupeKey: "idle",
        kind: "idle",
        summary: "idle",
        reason: "test",
        at: 1_000,
      })
      if (alert === undefined) throw new Error("alert failed")

      let calls = 0
      let started: (() => void) | undefined
      let release: (() => void) | undefined
      const startedGate = new Promise<void>((resolve) => {
        started = resolve
      })
      const releaseGate = new Promise<void>((resolve) => {
        release = resolve
      })
      const session: SessionRecord = { id: "ses_a", directory, projectID: "proj" }
      const sessions: SessionLookup = {
        async get() {
          calls += 1
          if (calls === 1) {
            started?.()
            await releaseGate
          } else {
            throw new Error("Session.NotFoundError")
          }
          return session
        },
        async prompt() {},
        async toolCalls() {
          return []
        },
      }
      const storage = fakePluginStorage(fakeStorage())
      const observer = createWatchObserver({
        config: {
          idleMs: 1_000,
          runningSilentMs: 5_000,
          waitOverdueMs: 60_000,
          tickMs: 1_000,
          correctionObservationMs: 300_000,
          correctionWindowMs: 1_200_000,
        },
        directory,
        sessions,
        permissions: { list: async () => [] },
        events: {
          subscribe() {
            return {
              async *[Symbol.asyncIterator]() {
                // no events
              },
            }
          },
        },
        scheduler: {
          now: () => clock.value,
          every: () => ({ dispose() {} }),
        },
        store: app,
        asks: storage.asks,
        replies: storage.replies,
        warn: () => {},
      })
      const refreshing = observer.refresh(taskID)
      await startedGate
      observer.dispose()
      release?.()
      await refreshing
      await observer.settled(1_000)
      const alerts = app.alertsFor(taskID)
      expect(alerts.items[0]).toMatchObject({ kind: "idle", resolvedAt: null })
    } finally {
      app.dispose()
    }
  })

  test("service closing waits for a delayed delegation fact lookup", async () => {
    const clock = { value: 1_000 }
    const directory = mkdtempSync(join(tmpdir(), "session-peers-service-stop-"))
    scratch.push(directory)
    let started: (() => void) | undefined
    const startedGate = new Promise<void>((resolve) => {
      started = resolve
    })
    let release: (() => void) | undefined
    const releaseGate = new Promise<void>((resolve) => {
      release = resolve
    })
    const parent: SessionRecord = { id: "ses_parent", directory, projectID: "proj" }
    const child: SessionRecord = { id: "ses_child", parentID: "ses_parent", directory, projectID: "proj" }
    const authority: DelegationAuthority = {
      async check() {
        return {
          required: false,
          allowed: true,
          stopReason: null,
          missingEvidence: null,
          gates: [],
          taskID: "",
          targetSessionID: "",
          taskVersion: null,
          generation: null,
          parentTaskID: null,
          parentVersion: null,
          grantID: null,
          grantVersion: null,
          scopeSource: "unknown",
          checkedAt: clock.value,
        }
      },
      async facts(sessionID) {
        started?.()
        await releaseGate
        return {
          session: sessionID === "ses_parent" ? parent : child,
          scope: { scope: "default", source: "recorded" },
        }
      },
    }
    const app = createWatchApplication({
      ledgerPath: join(directory, "watch-ledger.sqlite3"),
      activationID: "activation-a",
      runtime: { appName: "opencode", appVersion: "2.3.0", platform: "linux", arch: "x64" },
      now: () => clock.value,
      delegation: authority,
    })
    try {
      const enrolled = app.enroll({ callerSessionID: "ses_parent", requestID: "service-stop", goal: "parent" })
      if (!enrolled.ok || enrolled.task === null) throw new Error("enroll failed")
      const preparing = app.prepareDelegationGrant({
        callerSessionID: "ses_parent",
        parentTaskID: enrolled.task.taskID,
        expectedVersion: enrolled.task.version,
        targetSessionID: "ses_child",
        mode: "alert",
      })
      await startedGate
      app.beginClosing()
      let serviceSettled = false
      const settled = app.settled(1_000).then((result) => {
        serviceSettled = true
        return result
      })
      await new Promise((resolve) => setTimeout(resolve, 10))
      expect(serviceSettled).toBe(false)
      release?.()
      const prepared = await preparing
      expect(prepared.ok).toBe(false)
      expect(prepared.challenge).toBeNull()
      expect(await settled).toMatchObject({ drained: true, timedOut: false, pending: 0 })
    } finally {
      app.dispose()
    }
  })

  test("an unavailable inventory is never an empty quiescence proof", async () => {
    const clock = { value: 1_000 }
    const ledger = open(clock)
    try {
      const base = authority(ledger)
      const executor = makeExecutor(
        ledger,
        clock,
        [],
        async () => ({ kind: "rejected", reason: "never called" }),
        undefined,
        { ...base, stopInventory: () => ({ ok: false, reason: "ledger unavailable" }) },
      )
      const report = await executor.close({ timeoutMs: 100 })
      expect(report).toMatchObject({
        drained: true,
        inventory: "unavailable",
        barrier: "unavailable",
        quiesced: false,
        proof: "none",
      })
      expect(report.reason).toContain("ledger unavailable")
    } finally {
      ledger.close()
    }
  })

  test("an ended task with an accepted unreceipted attempt is pending, with real binding", async () => {
    const clock = { value: 1_000 }
    const ledger = open(clock)
    try {
      const task = seed(ledger, clock)
      let current = ledger.show({ taskID: task.taskID, sessionID: "ses_a" })
      if (!current.ok || current.value === null) throw new Error("task missing")
      const reserved = ledger.reserveCorrection({
        taskId: task.taskID,
        callerSessionId: "ses_a",
        ownerActivation: "activation-a",
        expectedVersion: current.value.version,
        generation: task.generation,
        reservationId: "ended-reservation",
        at: 2_000,
      })
      if (!reserved.ok) throw new Error(reserved.code)
      const claimed = ledger.claimCorrection({
        taskId: task.taskID,
        reservationId: "ended-reservation",
        ownerActivation: "activation-a",
        expectedVersion: reserved.value.task.version,
        generation: task.generation,
        at: 2_001,
      })
      if (!claimed.ok) throw new Error(claimed.code)
      const accepted = ledger.recordCorrectionOutcome({
        taskId: task.taskID,
        reservationId: "ended-reservation",
        ownerActivation: "activation-a",
        outcome: "accepted",
        admissionID: "ended-admission",
        at: 2_002,
      })
      if (!accepted.ok) throw new Error(accepted.code)
      current = ledger.show({ taskID: task.taskID, sessionID: "ses_a" })
      if (!current.ok || current.value === null) throw new Error("task missing")
      const ended = ledger.control({
        taskId: task.taskID,
        callerSessionId: "ses_a",
        expectedVersion: current.value.version,
        operation: "end",
      })
      if (!ended.ok) throw new Error(ended.code)

      const executor = makeExecutor(ledger, clock, [], async () => ({ kind: "rejected", reason: "never called" }))
      const report = await executor.close({ timeoutMs: 100 })
      expect(report.quiesced).toBe(false)
      expect(report.tasks[0]).toMatchObject({
        taskID: task.taskID,
        generation: task.generation,
        ownerActivation: "activation-a",
        status: "pending",
        openAttempts: [{ ordinal: 1, phase: "accepted" }],
      })
    } finally {
      ledger.close()
    }
  })

  test("a genuinely empty owned inventory may be quiesced without a task proof", async () => {
    const clock = { value: 1_000 }
    const ledger = open(clock)
    try {
      const executor = makeExecutor(ledger, clock, [], async () => ({ kind: "rejected", reason: "never called" }))
      const report = await executor.close({ timeoutMs: 100 })
      expect(report).toMatchObject({
        drained: true,
        inventory: "available",
        barrier: "stored",
        quiesced: true,
        proof: "empty",
        tasks: [],
      })
    } finally {
      ledger.close()
    }
  })

  test("a persisted stopping barrier blocks reserve, claim and continuation", () => {
    for (const phase of ["reserve", "claim", "receipt"] as const) {
      const clock = { value: 1_000 }
      const ledger = open(clock)
      try {
        const task = seed(ledger, clock)
        let reservationID = ""
        let correlation = ""
        if (phase !== "reserve") {
          const current = ledger.show({ taskID: task.taskID, sessionID: "ses_a" })
          if (!current.ok || current.value === null) throw new Error("task missing")
          reservationID = `${phase}-reservation`
          const reserved = ledger.reserveCorrection({
            taskId: task.taskID,
            callerSessionId: "ses_a",
            ownerActivation: "activation-a",
            expectedVersion: current.value.version,
            generation: task.generation,
            reservationId: reservationID,
            at: 2_000,
          })
          if (!reserved.ok) throw new Error(reserved.code)
          if (phase === "receipt") {
            const claimed = ledger.claimCorrection({
              taskId: task.taskID,
              reservationId: reservationID,
              ownerActivation: "activation-a",
              expectedVersion: reserved.value.task.version,
              generation: task.generation,
              at: 2_001,
            })
            if (!claimed.ok) throw new Error(claimed.code)
            correlation = claimed.value.correlation
          }
        }
        const stop = ledger.beginExecutorStop({
          tasks: [{ taskID: task.taskID, generation: task.generation, ownerActivation: "activation-a" }],
          at: 2_002,
          inFlightAtStop: 0,
        })
        expect(stop.ok).toBe(true)

        if (phase === "reserve") {
          const current = ledger.show({ taskID: task.taskID, sessionID: "ses_a" })
          if (!current.ok || current.value === null) throw new Error("task missing")
          const denied = ledger.reserveCorrection({
            taskId: task.taskID,
            callerSessionId: "ses_a",
            ownerActivation: "activation-a",
            expectedVersion: current.value.version,
            generation: task.generation,
            reservationId: "blocked-reservation",
            at: 2_003,
          })
          expect(denied).toMatchObject({ ok: false, code: "not_granted" })
        } else if (phase === "claim") {
          const current = ledger.show({ taskID: task.taskID, sessionID: "ses_a" })
          if (!current.ok || current.value === null) throw new Error("task missing")
          const denied = ledger.claimCorrection({
            taskId: task.taskID,
            reservationId: reservationID,
            ownerActivation: "activation-a",
            expectedVersion: current.value.version,
            generation: task.generation,
            at: 2_003,
          })
          expect(denied).toMatchObject({ ok: false, code: "not_granted" })
        } else {
          const receipt = ledger.recordCorrectionReceipt({
            taskId: task.taskID,
            reservationId: reservationID,
            callerSessionId: "ses_a",
            currentActivationId: "activation-a",
            correlation,
            at: 2_003,
          })
          expect(receipt).toMatchObject({
            ok: true,
            value: { continuePermit: false, seen: true, refusalReason: "executor-stopping" },
          })
        }
      } finally {
        ledger.close()
      }
    }
  })

  test("a schema-10 ledger migrates to 11 in one transaction and keeps history", () => {
    const clock = { value: 1_000 }
    const ledger = open(clock)
    const path = ledger.path
    let taskID = ""
    try {
      const task = seed(ledger, clock)
      taskID = task.taskID
      const current = ledger.show({ taskID: task.taskID, sessionID: "ses_a" })
      if (!current.ok || current.value === null) throw new Error("task missing")
      const reserved = ledger.reserveCorrection({
        taskId: task.taskID,
        callerSessionId: "ses_a",
        ownerActivation: "activation-a",
        expectedVersion: current.value.version,
        generation: task.generation,
        reservationId: "migration-reservation",
        at: 2_000,
      })
      if (!reserved.ok) throw new Error(`${reserved.code}: ${reserved.detail}`)
      expect(ledger.correction(task.taskID)).toMatchObject({
        ok: true,
        value: { attempts: [{ reservationID: "migration-reservation" }] },
      })
    } finally {
      ledger.close()
    }

    const raw = new Database(path)
    raw.run("DROP TABLE watch_executor_stops")
    raw.run("UPDATE meta SET value = '10' WHERE key = 'schema_version'")
    raw.close()
    const anchorPath = join(dirname(path), "watch-ledger.identity.json")
    const anchor = JSON.parse(readFileSync(anchorPath, "utf8")) as Record<string, unknown>
    writeFileSync(anchorPath, `${JSON.stringify({ ...anchor, schemaVersion: 10 })}\n`, { mode: 0o600 })

    const migrated = openWatchLedger({ path, busyTimeoutMs: 2_000, openAttempts: 20, now: () => clock.value })
    if (!migrated.ok) throw new Error(`${migrated.code}: ${migrated.detail}`)
    try {
      const task = migrated.ledger.show({ taskID, sessionID: "ses_a" })
      expect(task).toMatchObject({ ok: true, value: { goal: "ship the lifecycle slice" } })
      const correction = migrated.ledger.correction(taskID)
      expect(correction).toMatchObject({
        ok: true,
        value: {
          grant: { state: "granted" },
          attempts: [{ reservationID: "migration-reservation", phase: "reserved" }],
        },
      })
      const inspect = new Database(path)
      const table = inspect
        .query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'watch_executor_stops'")
        .get() as { name: string } | null
      expect(table?.name).toBe("watch_executor_stops")
      inspect.close()
    } finally {
      migrated.ledger.close()
    }
  })
})
