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
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { WATCH_CORRECTION_TERMS, type WatchObservationView } from "../src/domain/watch.ts"
import {
  openWatchLedger,
  type ClaimCorrectionInput,
  type RecordCorrectionOutcomeInput,
  type ReserveCorrectionInput,
  type WatchLedger,
} from "../src/watch/ledger.ts"
import {
  createCorrectionExecutor,
  type CorrectionDeliveryOutcome,
  type CorrectionDeliveryRequest,
  type CorrectionExecutor,
  type CorrectionExecutorAuthority,
} from "../src/watch/executor.ts"
import { correctionGateWithVerifiedTuples } from "../src/watch/correction.ts"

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
): CorrectionExecutor {
  return createCorrectionExecutor({
    authority: authority(ledger),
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
})
