/**
 * The controlled recovery service path, with a real ledger and a fake internal
 * scope/observation port. The model tool never reaches these methods.
 */

import { afterEach, describe, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { createHash } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  WATCH_CORRECTION_TERMS,
  type WatchObservationView,
  type WatchTaskRecord,
} from "../src/domain/watch.ts"
import { openWatchLedger, type WatchLedger } from "../src/watch/ledger.ts"
import {
  createWatchApplication,
  type WatchApplication,
  type WatchRecoveryPort,
} from "../src/watch/service.ts"
import type { RecoveryEvidence, RecoveryEvidenceStable } from "../src/watch/recovery-evidence.ts"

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
const describeService = safeRuntime ? describe : describe.skip

const scratch: string[] = []
afterEach(() => {
  for (const directory of scratch.splice(0)) rmSync(directory, { recursive: true, force: true })
})

const TARGET = "ses_target"
const OLD_OWNER = "act-old"
const NEW_OWNER = "act-new"
const NOTICE_OWNER = "act-notice"
const DIRECTORY = "/tmp/opencode/recovery-service"
const SCOPE = "project-a"

function evidence(overrides: Partial<RecoveryEvidenceStable> = {}): RecoveryEvidence {
  return {
    kind: "stable",
    sessionID: TARGET,
    observedAt: 999,
    directory: DIRECTORY,
    contractVersion: 1,
    boot: "boot-1",
    incarnation: "inc-1",
    revision: 1,
    inboxCursor: 1,
    inboxOrdinal: 1,
    coverage: { execution: "exact", forms: "exact", retry: "exact", inbox: "exact" },
    execution: { state: "idle", claimed: false, lastBusyAt: 900, lastIdleAt: 950, outcome: "succeeded" },
    ...overrides,
  }
}

interface Harness {
  readonly ledger: WatchLedger
  readonly app: WatchApplication
  readonly clock: { value: number }
  readonly changes: { value: number }
  readonly evidenceCalls: { value: number }
  readonly close: () => void
}

interface HarnessOptions {
  readonly evidence?: RecoveryEvidence | (() => RecoveryEvidence)
  readonly scopeVersion?: string
  readonly scopeAfterObserve?: { readonly directory: string; readonly peerScope: string; readonly version?: string } | null
  readonly onScope?: (call: number) => Promise<void>
  readonly onObserve?: () => Promise<void>
  readonly activationID?: string
}

function harness(options: HarnessOptions = {}): Harness {
  const directory = mkdtempSync(join(tmpdir(), "session-peers-recovery-service-"))
  scratch.push(directory)
  const path = join(directory, "watch-ledger.sqlite3")
  const clock = { value: 1_000 }
  const opened = openWatchLedger({ path, busyTimeoutMs: 2_000, openAttempts: 20, now: () => clock.value })
  if (!opened.ok) throw new Error(`${opened.code}: ${opened.detail}`)
  let scopeCalls = 0
  const evidenceCalls = { value: 0 }
  const port: WatchRecoveryPort = {
    async scope(sessionID) {
      scopeCalls += 1
      await options.onScope?.(scopeCalls)
      if (sessionID !== TARGET) return null
      if (scopeCalls > 1 && options.scopeAfterObserve !== undefined) {
        return options.scopeAfterObserve
      }
      return {
        directory: DIRECTORY,
        peerScope: SCOPE,
        ...(options.scopeVersion === undefined ? {} : { version: options.scopeVersion }),
      }
    },
    ...(options.evidence === undefined
      ? {}
      : {
          async evidence() {
            evidenceCalls.value += 1
            await options.onObserve?.()
            return typeof options.evidence === "function" ? options.evidence() : options.evidence!
          },
        }),
  }
  const changes = { value: 0 }
  const app = createWatchApplication({
    ledgerPath: path,
    activationID: options.activationID ?? NEW_OWNER,
    now: () => clock.value,
    onChanged: () => {
      changes.value += 1
    },
    recoveryPort: () => port,
  })
  return {
    ledger: opened.ledger,
    app,
    clock,
    changes,
    evidenceCalls,
    close() {
      app.dispose()
      opened.ledger.close()
    },
  }
}

function seed(ledger: WatchLedger): WatchTaskRecord {
  const enrolled = ledger.enroll({
    requestId: "recovery-service-task",
    initiatorSessionId: TARGET,
    targetSessionId: TARGET,
    goal: "ship the recovered task",
    mode: "alert",
    ownerActivation: OLD_OWNER,
  })
  if (!enrolled.ok) throw new Error(`${enrolled.code}: ${enrolled.detail}`)
  const began = ledger.report({
    taskId: enrolled.value.task.taskID,
    callerSessionId: TARGET,
    expectedVersion: enrolled.value.task.version,
    reportId: "recovery-service-begin",
    kind: "begin",
    evidence: {},
  })
  if (!began.ok) throw new Error(`${began.code}: ${began.detail}`)
  return began.value.task
}

function quiesce(ledger: WatchLedger, task: WatchTaskRecord, clock: { value: number }): void {
  const began = ledger.beginExecutorStop({
    tasks: [{ taskID: task.taskID, generation: task.generation, ownerActivation: OLD_OWNER }],
    at: clock.value,
    inFlightAtStop: 0,
  })
  if (!began.ok) throw new Error(`${began.code}: ${began.detail}`)
  const completed = ledger.completeExecutorStop({
    taskID: task.taskID,
    generation: task.generation,
    ownerActivation: OLD_OWNER,
    at: clock.value,
    inFlightAtStop: 0,
  })
  if (!completed.ok) throw new Error(`${completed.code}: ${completed.detail}`)
}

describeService("recovery service", () => {
  test("view reports missing facts and never issues a nonce or mutation", async () => {
    const h = harness()
    try {
      const task = seed(h.ledger)
      const before = await h.app.viewRecovery({
        callerSessionID: TARGET,
        taskID: task.taskID,
        mode: "alert",
        intent: "transfer-only",
      })
      expect(before.ok).toBe(true)
      expect(before.challenge).toBeNull()
      expect(before.missingEvidence).toBe("requires a persisted quiesced stop record")
      expect(before.review).toMatchObject({ newOwnerActivation: NEW_OWNER, intent: "transfer-only" })
      expect(h.ledger.show({ sessionID: TARGET, taskID: task.taskID })).toMatchObject({
        ok: true,
        value: { ownerActivation: OLD_OWNER, generation: task.generation, version: task.version },
      })
      expect(h.ledger.recoveryAudit(task.taskID)).toMatchObject({ ok: true, value: null })

      quiesce(h.ledger, task, h.clock)
      const ready = await h.app.viewRecovery({
        callerSessionID: TARGET,
        taskID: task.taskID,
        mode: "alert",
        intent: "transfer-only",
      })
      expect(ready).toMatchObject({
        ok: true,
        challenge: null,
        missingEvidence: "requires a trusted wait-ownership proof that excludes a new pending wait",
        review: { resultingWatchState: null },
      })
      const refused = await h.app.prepareRecovery({
        callerSessionID: TARGET,
        taskID: task.taskID,
        expectedVersion: task.version,
        mode: "alert",
        intent: "transfer-only",
      })
      expect(refused).toMatchObject({
        ok: false,
        challenge: null,
        failure: { code: "E_WATCH_UNSUPPORTED" },
      })
      const raw = new Database(h.ledger.path)
      const challenges = raw.query("SELECT COUNT(*) AS n FROM watch_recovery_challenges").get() as { n: number }
      raw.close()
      expect(challenges.n).toBe(0)
    } finally {
      h.close()
    }
  })

  test("prepare/confirm keep identity and budget, revoke old grant and hide the nonce", async () => {
    const h = harness({ evidence: evidence() })
    try {
      const task = seed(h.ledger)
      quiesce(h.ledger, task, h.clock)
      const prepared = await h.app.prepareRecovery({
        callerSessionID: TARGET,
        taskID: task.taskID,
        expectedVersion: task.version,
        mode: "limited-correction",
        intent: "transfer-only",
        deployment: "single-host-same-location",
      })
      if (!prepared.ok || prepared.challenge === null) throw new Error(JSON.stringify(prepared.failure))
      const nonce = prepared.challenge.challenge
      expect(nonce.length).toBeGreaterThan(0)
      expect(prepared.review).toMatchObject({
        newOwnerActivation: NEW_OWNER,
        newOwnerDescription: "this plugin instance at this location",
        resultingWatchState: "active",
      })

      const view = await h.app.viewRecovery({
        callerSessionID: TARGET,
        taskID: task.taskID,
        mode: "limited-correction",
        intent: "transfer-only",
        deployment: "single-host-same-location",
      })
      expect(view.challenge).toBeNull()
      expect(JSON.stringify(view)).not.toContain(nonce)

      const wrong = await h.app.confirmRecovery({
        callerSessionID: TARGET,
        taskID: task.taskID,
        expectedVersion: task.version,
        challenge: nonce,
        termsDigest: "changed",
        mode: "limited-correction",
        intent: "transfer-only",
        deployment: "single-host-same-location",
      })
      expect(wrong).toMatchObject({ ok: false, failure: { code: "E_WATCH_STALE" } })

      await Promise.resolve()
      const confirmed = await h.app.confirmRecovery({
        callerSessionID: TARGET,
        taskID: task.taskID,
        expectedVersion: task.version,
        challenge: nonce,
        termsDigest: prepared.challenge.termsDigest,
        mode: "limited-correction",
        intent: "transfer-only",
        deployment: "single-host-same-location",
      })
      if (!confirmed.ok || confirmed.task === null) throw new Error(JSON.stringify(confirmed.failure))
      expect(confirmed.task).toMatchObject({
        taskID: task.taskID,
        goal: task.goal,
        targetSessionID: task.targetSessionID,
        ownership: "this-instance",
        generation: task.generation + 1,
        attempts: { used: 0, limit: 3 },
        watchState: "active",
      })
      expect(h.ledger.show({ sessionID: TARGET, taskID: task.taskID })).toMatchObject({
        ok: true,
        value: { ownerActivation: NEW_OWNER },
      })
      expect(h.changes.value).toBe(1)
      const audit = h.ledger.recoveryAudit(task.taskID)
      if (!audit.ok || audit.value === null) throw new Error("audit missing")
      expect(audit.value.challengeRef).toBe(
        createHash("sha256").update(nonce).digest("hex"),
      )
      expect(JSON.stringify(audit.value)).not.toContain(nonce)
      const raw = new Database(h.ledger.path)
      const auditRows = raw.query("SELECT * FROM watch_recovery_audit").all()
      const challengeRows = raw.query("SELECT * FROM watch_recovery_challenges").all()
      raw.close()
      expect(JSON.stringify(auditRows)).not.toContain(nonce)
      expect(JSON.stringify(challengeRows)).toContain(nonce)
    } finally {
      h.close()
    }
  })

  test("an already prepared alert transfer-only challenge is refused without consumption or mutation", async () => {
    const h = harness({ evidence: evidence() })
    try {
      const task = seed(h.ledger)
      quiesce(h.ledger, task, h.clock)
      const prepared = h.ledger.prepareRecovery({
        taskId: task.taskID,
        callerSessionId: TARGET,
        oldOwnerActivation: task.ownerActivation,
        oldGeneration: task.generation,
        expectedVersion: task.version,
        newOwnerActivation: NEW_OWNER,
        targetSessionId: task.targetSessionID,
        directory: DIRECTORY,
        peerScope: SCOPE,
        mode: "alert",
        intent: "transfer-only",
        at: h.clock.value,
      })
      if (!prepared.ok) throw new Error(`${prepared.code}: ${prepared.detail}`)
      const before = h.ledger.show({ sessionID: TARGET, taskID: task.taskID })
      const grantBefore = h.ledger.correction(task.taskID)
      const auditBefore = h.ledger.recoveryAudit(task.taskID)
      const factsBefore = h.ledger.recoveryFacts(task.taskID)
      const refused = await h.app.confirmRecovery({
        callerSessionID: TARGET,
        taskID: task.taskID,
        expectedVersion: task.version,
        challenge: prepared.value.challenge,
        termsDigest: prepared.value.termsDigest,
        mode: "alert",
        intent: "transfer-only",
      })
      expect(refused).toMatchObject({
        ok: false,
        challenge: null,
        failure: { code: "E_WATCH_UNSUPPORTED" },
      })
      expect(refused.missingEvidence).toBe(
        "requires a trusted wait-ownership proof that excludes a new pending wait",
      )
      const raw = new Database(h.ledger.path)
      const row = raw
        .query("SELECT consumed_at FROM watch_recovery_challenges WHERE challenge = ?")
        .get(prepared.value.challenge) as { consumed_at: number | null }
      raw.close()
      expect(row.consumed_at).toBeNull()
      expect(h.ledger.show({ sessionID: TARGET, taskID: task.taskID })).toEqual(before)
      expect(h.ledger.correction(task.taskID)).toEqual(grantBefore)
      expect(h.ledger.recoveryAudit(task.taskID)).toEqual(auditBefore)
      expect(h.ledger.recoveryFacts(task.taskID)).toEqual(factsBefore)
      expect(h.evidenceCalls.value).toBe(0)
    } finally {
      h.close()
    }
  })

  test("limited transfer-only preserves paused and resume-monitoring stays unavailable", async () => {
    const h = harness({ evidence: evidence() })
    try {
      let task = seed(h.ledger)
      const paused = h.ledger.control({
        taskId: task.taskID,
        callerSessionId: TARGET,
        expectedVersion: task.version,
        operation: "pause",
      })
      if (!paused.ok) throw new Error(paused.code)
      task = paused.value.task
      quiesce(h.ledger, task, h.clock)
      const prepared = await h.app.prepareRecovery({
        callerSessionID: TARGET,
        taskID: task.taskID,
        expectedVersion: task.version,
        mode: "limited-correction",
        intent: "transfer-only",
        deployment: "single-host-same-location",
      })
      if (!prepared.ok || prepared.challenge === null) throw new Error(JSON.stringify(prepared.failure))
      const confirmed = await h.app.confirmRecovery({
        callerSessionID: TARGET,
        taskID: task.taskID,
        expectedVersion: task.version,
        challenge: prepared.challenge.challenge,
        termsDigest: prepared.challenge.termsDigest,
        mode: "limited-correction",
        intent: "transfer-only",
        deployment: "single-host-same-location",
      })
      if (!confirmed.ok || confirmed.task === null) throw new Error(JSON.stringify(confirmed.failure))
      expect(confirmed.task).toMatchObject({ watchState: "paused", ownership: "this-instance" })
      expect(h.ledger.show({ sessionID: TARGET, taskID: task.taskID })).toMatchObject({
        ok: true,
        value: { ownerActivation: NEW_OWNER, watchState: "paused" },
      })

      const view = await h.app.viewRecovery({
        callerSessionID: TARGET,
        taskID: task.taskID,
        mode: "alert",
        intent: "resume-monitoring",
      })
      expect(view).toMatchObject({
        ok: true,
        challenge: null,
        failure: null,
      })
      expect(view.missingEvidence).toContain("quiesced stop record")
      const refused = await h.app.prepareRecovery({
        callerSessionID: TARGET,
        taskID: task.taskID,
        expectedVersion: confirmed.task.version,
        mode: "alert",
        intent: "resume-monitoring",
      })
      expect(refused).toMatchObject({
        ok: false,
        challenge: null,
        failure: { code: "E_WATCH_INVALID_TRANSITION" },
      })
    } finally {
      h.close()
    }
  })

  test("limited needs a verified exact observation; live coverage is refused", async () => {
    const noObservation = harness()
    try {
      const task = seed(noObservation.ledger)
      quiesce(noObservation.ledger, task, noObservation.clock)
      const unavailable = await noObservation.app.prepareRecovery({
        callerSessionID: TARGET,
        taskID: task.taskID,
        expectedVersion: task.version,
        mode: "limited-correction",
        intent: "transfer-only",
        deployment: "single-host-same-location",
      })
      expect(unavailable).toMatchObject({
        ok: false,
        failure: { code: "E_WATCH_UNSUPPORTED" },
      })
      expect(unavailable.missingEvidence).toContain("fresh typed evidence")
    } finally {
      noObservation.close()
    }

    const live = harness({ evidence: evidence({ coverage: { execution: "exact", forms: "exact", retry: "exact", inbox: "live" } }) })
    try {
      const task = seed(live.ledger)
      quiesce(live.ledger, task, live.clock)
      const refused = await live.app.prepareRecovery({
        callerSessionID: TARGET,
        taskID: task.taskID,
        expectedVersion: task.version,
        mode: "limited-correction",
        intent: "transfer-only",
        deployment: "single-host-same-location",
      })
      expect(refused).toMatchObject({ ok: false, failure: { code: "E_WATCH_UNSUPPORTED" } })
      expect(refused.missingEvidence).toContain("host observation")
    } finally {
      live.close()
    }

    const exact = harness({ evidence: evidence({ inboxCursor: 4, inboxOrdinal: 3 }) })
    try {
      const task = seed(exact.ledger)
      quiesce(exact.ledger, task, exact.clock)
      const prepared = await exact.app.prepareRecovery({
        callerSessionID: TARGET,
        taskID: task.taskID,
        expectedVersion: task.version,
        mode: "limited-correction",
        intent: "transfer-only",
        deployment: "single-host-same-location",
      })
      if (!prepared.ok || prepared.challenge === null) throw new Error(JSON.stringify(prepared.failure))
      expect(prepared.challenge.hostFence).toMatchObject({ inboxFrontier: 4, inboxOrdinal: 3 })
      const confirmed = await exact.app.confirmRecovery({
        callerSessionID: TARGET,
        taskID: task.taskID,
        expectedVersion: task.version,
        challenge: prepared.challenge.challenge,
        termsDigest: prepared.challenge.termsDigest,
        mode: "limited-correction",
        intent: "transfer-only",
        deployment: "single-host-same-location",
      })
      if (!confirmed.ok || confirmed.task === null) throw new Error(JSON.stringify(confirmed.failure))
      expect(exact.ledger.recoveryAudit(task.taskID)).toMatchObject({
        ok: true,
        value: { hostFence: { inboxFrontier: 4, inboxOrdinal: 3 } },
      })
      expect(confirmed.task).toMatchObject({
        mode: "limited-correction",
        ownership: "this-instance",
        generation: task.generation + 1,
      })
      expect(exact.ledger.show({ sessionID: TARGET, taskID: task.taskID })).toMatchObject({
        ok: true,
        value: { ownerActivation: NEW_OWNER },
      })
      const grant = exact.ledger.correction(task.taskID)
      expect(grant).toMatchObject({
        ok: true,
        value: {
          grant: {
            state: "granted",
            mode: "limited-correction",
            generation: task.generation + 1,
            scopeTargetSessionID: task.targetSessionID,
          },
        },
      })
      const audit = exact.ledger.recoveryAudit(task.taskID)
      if (!audit.ok || audit.value === null) throw new Error("audit missing")
      if (!grant.ok || grant.value.grant === null) throw new Error("grant missing")
      expect(grant.value.grant.confirmationID).toBe(audit.value.challengeRef)
    } finally {
      exact.close()
    }
  })

  test("a scope change during observe refuses prepare without issuing a challenge", async () => {
    const h = harness({
      evidence: evidence(),
      scopeVersion: "v1",
      scopeAfterObserve: { directory: DIRECTORY, peerScope: SCOPE, version: "v2" },
    })
    try {
      const task = seed(h.ledger)
      quiesce(h.ledger, task, h.clock)
      const prepared = await h.app.prepareRecovery({
        callerSessionID: TARGET,
        taskID: task.taskID,
        expectedVersion: task.version,
        mode: "alert",
        intent: "transfer-only",
      })
      expect(prepared).toMatchObject({
        ok: false,
        challenge: null,
        failure: { code: "E_WATCH_STALE", detail: "scope-changed" },
      })
      const raw = new Database(h.ledger.path)
      const rows = raw.query("SELECT COUNT(*) AS n FROM watch_recovery_challenges").get() as { n: number }
      raw.close()
      expect(rows.n).toBe(0)
      expect(h.ledger.show({ taskID: task.taskID, sessionID: TARGET })).toMatchObject({
        ok: true,
        value: { ownerActivation: OLD_OWNER, generation: task.generation },
      })
    } finally {
      h.close()
    }
  })

  test("a task binding change during the scope await is stale", async () => {
    let release!: () => void
    let entered!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const observed = new Promise<void>((resolve) => {
      entered = resolve
    })
    const h = harness({
      onScope: async (call) => {
        if (call === 1) {
          entered()
          await gate
        }
      },
    })
    try {
      const task = seed(h.ledger)
      quiesce(h.ledger, task, h.clock)
      const pending = h.app.prepareRecovery({
        callerSessionID: TARGET,
        taskID: task.taskID,
        expectedVersion: task.version,
        mode: "alert",
        intent: "transfer-only",
      })
      await observed
      const raw = new Database(h.ledger.path)
      raw.run("UPDATE watch_tasks SET owner_activation = 'act-other', version = version + 1 WHERE task_id = ?", [
        task.taskID,
      ])
      raw.close()
      release()
      const result = await pending
      expect(result).toMatchObject({
        ok: false,
        challenge: null,
        failure: { code: "E_WATCH_STALE", detail: "binding-changed" },
      })
      const audit = h.ledger.recoveryAudit(task.taskID)
      expect(audit).toMatchObject({ ok: true, value: null })
    } finally {
      h.close()
    }
  })

  test("beginClosing during observe refuses and settled tracks the real call", async () => {
    let release!: () => void
    let entered!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const observed = new Promise<void>((resolve) => {
      entered = resolve
    })
    const h = harness({
      onScope: async () => {
        entered()
        await gate
      },
    })
    try {
      const task = seed(h.ledger)
      quiesce(h.ledger, task, h.clock)
      const pending = h.app.prepareRecovery({
        callerSessionID: TARGET,
        taskID: task.taskID,
        expectedVersion: task.version,
        mode: "alert",
        intent: "transfer-only",
      })
      await observed
      const during = await h.app.settled(10)
      expect(during).toMatchObject({ drained: false, timedOut: true })
      expect(during.pending).toBeGreaterThan(0)
      h.app.beginClosing()
      release()
      const result = await pending
      expect(result).toMatchObject({ ok: false, challenge: null, failure: { code: "E_WATCH_UNAVAILABLE" } })
      const after = await h.app.settled(100)
      expect(after).toMatchObject({ drained: true, timedOut: false, pending: 0 })
    } finally {
      h.close()
    }
  })

  test("the same activation cannot name itself as the new owner", async () => {
    const h = harness({ activationID: OLD_OWNER })
    try {
      const task = seed(h.ledger)
      quiesce(h.ledger, task, h.clock)
      const prepared = await h.app.prepareRecovery({
        callerSessionID: TARGET,
        taskID: task.taskID,
        expectedVersion: task.version,
        mode: "alert",
        intent: "transfer-only",
      })
      expect(prepared).toMatchObject({
        ok: false,
        challenge: null,
        failure: { code: "E_WATCH_INVALID" },
      })
    } finally {
      h.close()
    }
  })

  test("a task version change during the observe await is stale", async () => {
    let release!: () => void
    let entered!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const observed = new Promise<void>((resolve) => {
      entered = resolve
    })
    const h = harness({
      onScope: async () => {
        entered()
        await gate
      },
    })
    try {
      const task = seed(h.ledger)
      quiesce(h.ledger, task, h.clock)
      const pending = h.app.prepareRecovery({
        callerSessionID: TARGET,
        taskID: task.taskID,
        expectedVersion: task.version,
        mode: "alert",
        intent: "transfer-only",
      })
      await observed
      const raw = new Database(h.ledger.path)
      raw.run("UPDATE watch_tasks SET version = version + 1 WHERE task_id = ?", [task.taskID])
      raw.close()
      release()
      const result = await pending
      expect(result).toMatchObject({ ok: false, challenge: null, failure: { code: "E_WATCH_STALE" } })
      const challenges = new Database(h.ledger.path)
        .query("SELECT COUNT(*) AS n FROM watch_recovery_challenges")
        .get() as { n: number }
      expect(challenges.n).toBe(0)
    } finally {
      h.close()
    }
  })

  test("a disappearing scope version token is stale, not a value-only match", async () => {
    const h = harness({
      evidence: evidence(),
      scopeVersion: "v1",
      scopeAfterObserve: { directory: DIRECTORY, peerScope: SCOPE },
    })
    try {
      const task = seed(h.ledger)
      quiesce(h.ledger, task, h.clock)
      const prepared = await h.app.prepareRecovery({
        callerSessionID: TARGET,
        taskID: task.taskID,
        expectedVersion: task.version,
        mode: "alert",
        intent: "transfer-only",
      })
      expect(prepared).toMatchObject({
        ok: false,
        challenge: null,
        failure: { code: "E_WATCH_STALE", detail: "scope-changed" },
      })
    } finally {
      h.close()
    }
  })

  test("alert transfer-only is refused without opening fresh evidence, while limited reports wait facts", async () => {
    const alertHarness = harness({ evidence: evidence() })
    try {
      const task = seed(alertHarness.ledger)
      quiesce(alertHarness.ledger, task, alertHarness.clock)
      const prepared = await alertHarness.app.prepareRecovery({
        callerSessionID: TARGET,
        taskID: task.taskID,
        expectedVersion: task.version,
        mode: "alert",
        intent: "transfer-only",
      })
      expect(prepared).toMatchObject({
        ok: false,
        challenge: null,
        failure: { code: "E_WATCH_UNSUPPORTED" },
      })
      expect(prepared.missingEvidence).toContain("trusted wait-ownership proof")
      expect(alertHarness.evidenceCalls.value).toBe(0)
    } finally {
      alertHarness.close()
    }

    const pending = harness({ evidence: { kind: "missing", reason: "permission-pending", detail: null } })
    try {
      const task = seed(pending.ledger)
      quiesce(pending.ledger, task, pending.clock)
      const prepared = await pending.app.prepareRecovery({
        callerSessionID: TARGET,
        taskID: task.taskID,
        expectedVersion: task.version,
        mode: "limited-correction",
        intent: "transfer-only",
        deployment: "single-host-same-location",
      })
      expect(prepared).toMatchObject({
        ok: false,
        challenge: null,
        missingEvidence: "permission-pending",
      })
    } finally {
      pending.close()
    }

    const wrongLocation = harness({ evidence: evidence({ directory: "/tmp/opencode/other" }) })
    try {
      const task = seed(wrongLocation.ledger)
      quiesce(wrongLocation.ledger, task, wrongLocation.clock)
      const prepared = await wrongLocation.app.prepareRecovery({
        callerSessionID: TARGET,
        taskID: task.taskID,
        expectedVersion: task.version,
        mode: "limited-correction",
        intent: "transfer-only",
        deployment: "single-host-same-location",
      })
      expect(prepared).toMatchObject({ ok: false, challenge: null })
    } finally {
      wrongLocation.close()
    }
  })
  test("a changed evidence ordinal refuses confirm without consuming or changing the task", async () => {
    const mutable = evidence({ inboxCursor: 4, inboxOrdinal: 3 }) as RecoveryEvidenceStable & {
      inboxOrdinal: number
    }
    const h = harness({ evidence: mutable })
    try {
      const task = seed(h.ledger)
      quiesce(h.ledger, task, h.clock)
      const prepared = await h.app.prepareRecovery({
        callerSessionID: TARGET,
        taskID: task.taskID,
        expectedVersion: task.version,
        mode: "limited-correction",
        intent: "transfer-only",
        deployment: "single-host-same-location",
      })
      if (!prepared.ok || prepared.challenge === null) throw new Error(JSON.stringify(prepared.failure))
      const before = h.ledger.show({ taskID: task.taskID, sessionID: TARGET })
      mutable.inboxOrdinal = 4
      const refused = await h.app.confirmRecovery({
        callerSessionID: TARGET,
        taskID: task.taskID,
        expectedVersion: task.version,
        challenge: prepared.challenge.challenge,
        termsDigest: prepared.challenge.termsDigest,
        mode: "limited-correction",
        intent: "transfer-only",
        deployment: "single-host-same-location",
      })
      expect(refused).toMatchObject({
        ok: false,
        failure: { code: "E_WATCH_STALE", detail: "terms-mismatch" },
      })
      const raw = new Database(h.ledger.path)
      const row = raw
        .query("SELECT consumed_at FROM watch_recovery_challenges WHERE challenge = ?")
        .get(prepared.challenge.challenge) as { consumed_at: number | null }
      raw.close()
      expect(row.consumed_at).toBeNull()
      expect(h.ledger.show({ taskID: task.taskID, sessionID: TARGET })).toEqual(before)

      mutable.inboxOrdinal = 3
      const confirmed = await h.app.confirmRecovery({
        callerSessionID: TARGET,
        taskID: task.taskID,
        expectedVersion: task.version,
        challenge: prepared.challenge.challenge,
        termsDigest: prepared.challenge.termsDigest,
        mode: "limited-correction",
        intent: "transfer-only",
        deployment: "single-host-same-location",
      })
      expect(confirmed.ok).toBe(true)
    } finally {
      h.close()
    }
  })

  test("same-activation paused resume activates the new generation with two fresh evidence reads", async () => {
    const h = harness({ evidence: evidence({ inboxCursor: 4, inboxOrdinal: 3 }), activationID: OLD_OWNER })
    try {
      let task = seed(h.ledger)
      const paused = h.ledger.control({
        taskId: task.taskID,
        callerSessionId: TARGET,
        expectedVersion: task.version,
        operation: "pause",
      })
      if (!paused.ok || paused.value.task === null) throw new Error(JSON.stringify(paused))
      task = paused.value.task
      quiesce(h.ledger, task, h.clock)
      const view = await h.app.viewRecovery({
        callerSessionID: TARGET,
        taskID: task.taskID,
        mode: "alert",
        intent: "resume-monitoring",
      })
      expect(view).toMatchObject({
        ok: true,
        challenge: null,
        missingEvidence: null,
        failure: null,
      })
      const prepared = await h.app.prepareRecovery({
        callerSessionID: TARGET,
        taskID: task.taskID,
        expectedVersion: task.version,
        mode: "alert",
        intent: "resume-monitoring",
      })
      if (!prepared.ok || prepared.challenge === null) throw new Error(JSON.stringify(prepared.failure))
      expect(prepared.challenge).toMatchObject({
        intent: "resume-monitoring",
        mode: "alert",
        hostFence: { inboxFrontier: 4, inboxOrdinal: 3 },
      })
      expect(prepared.challenge.deployment).toBeUndefined()
      const confirmed = await h.app.confirmRecovery({
        callerSessionID: TARGET,
        taskID: task.taskID,
        expectedVersion: task.version,
        challenge: prepared.challenge.challenge,
        termsDigest: prepared.challenge.termsDigest,
        mode: "alert",
        intent: "resume-monitoring",
      })
      if (!confirmed.ok || confirmed.task === null) throw new Error(JSON.stringify(confirmed.failure))
      expect(confirmed.task).toMatchObject({
        watchState: "active",
        mode: "alert",
        ownership: "this-instance",
      })
      expect(h.ledger.show({ taskID: task.taskID, sessionID: TARGET })).toMatchObject({
        ok: true,
        value: {
          ownerActivation: OLD_OWNER,
          generation: task.generation + 1,
          watchState: "active",
          attemptsUsed: 0,
        },
      })
      expect(h.ledger.recoveryAudit(task.taskID)).toMatchObject({
        ok: true,
        value: {
          intent: "resume-monitoring",
          newGeneration: task.generation + 1,
          hostFence: { inboxOrdinal: 3 },
        },
      })
      expect(h.evidenceCalls.value).toBe(3)
    } finally {
      h.close()
    }
  })

  test("cross-owner active resume is allowed; same-owner active resume and transfer are refused", async () => {
    const cross = harness({ evidence: evidence({ inboxCursor: 4, inboxOrdinal: 3 }), activationID: NEW_OWNER })
    try {
      const task = seed(cross.ledger)
      quiesce(cross.ledger, task, cross.clock)
      const prepared = await cross.app.prepareRecovery({
        callerSessionID: TARGET,
        taskID: task.taskID,
        expectedVersion: task.version,
        mode: "alert",
        intent: "resume-monitoring",
      })
      if (!prepared.ok || prepared.challenge === null) throw new Error(JSON.stringify(prepared.failure))
      const confirmed = await cross.app.confirmRecovery({
        callerSessionID: TARGET,
        taskID: task.taskID,
        expectedVersion: task.version,
        challenge: prepared.challenge.challenge,
        termsDigest: prepared.challenge.termsDigest,
        mode: "alert",
        intent: "resume-monitoring",
      })
      expect(confirmed.ok).toBe(true)
      expect(cross.ledger.show({ taskID: task.taskID, sessionID: TARGET })).toMatchObject({
        ok: true,
        value: { ownerActivation: NEW_OWNER, generation: task.generation + 1, watchState: "active" },
      })
    } finally {
      cross.close()
    }

    const same = harness({ evidence: evidence(), activationID: OLD_OWNER })
    try {
      const task = seed(same.ledger)
      quiesce(same.ledger, task, same.clock)
      expect(
        await same.app.prepareRecovery({
          callerSessionID: TARGET,
          taskID: task.taskID,
          expectedVersion: task.version,
          mode: "alert",
          intent: "resume-monitoring",
        }),
      ).toMatchObject({ ok: false, challenge: null, failure: { code: "E_WATCH_INVALID_TRANSITION" } })
      expect(
        await same.app.prepareRecovery({
          callerSessionID: TARGET,
          taskID: task.taskID,
          expectedVersion: task.version,
          mode: "alert",
          intent: "transfer-only",
        }),
      ).toMatchObject({ ok: false, challenge: null, failure: { code: "E_WATCH_INVALID" } })
    } finally {
      same.close()
    }
  })

  test("a changed resume ordinal refuses confirm without consuming or changing the task", async () => {
    const mutable = evidence({ inboxCursor: 4, inboxOrdinal: 3 }) as RecoveryEvidenceStable & {
      inboxOrdinal: number
    }
    const h = harness({ evidence: mutable, activationID: OLD_OWNER })
    try {
      let task = seed(h.ledger)
      const paused = h.ledger.control({
        taskId: task.taskID,
        callerSessionId: TARGET,
        expectedVersion: task.version,
        operation: "pause",
      })
      if (!paused.ok || paused.value.task === null) throw new Error(JSON.stringify(paused))
      task = paused.value.task
      quiesce(h.ledger, task, h.clock)
      const prepared = await h.app.prepareRecovery({
        callerSessionID: TARGET,
        taskID: task.taskID,
        expectedVersion: task.version,
        mode: "alert",
        intent: "resume-monitoring",
      })
      if (!prepared.ok || prepared.challenge === null) throw new Error(JSON.stringify(prepared.failure))
      const before = h.ledger.show({ taskID: task.taskID, sessionID: TARGET })
      mutable.inboxOrdinal = 4
      const refused = await h.app.confirmRecovery({
        callerSessionID: TARGET,
        taskID: task.taskID,
        expectedVersion: task.version,
        challenge: prepared.challenge.challenge,
        termsDigest: prepared.challenge.termsDigest,
        mode: "alert",
        intent: "resume-monitoring",
      })
      expect(refused).toMatchObject({ ok: false, failure: { code: "E_WATCH_STALE" } })
      const raw = new Database(h.ledger.path)
      const row = raw
        .query("SELECT consumed_at FROM watch_recovery_challenges WHERE challenge = ?")
        .get(prepared.challenge.challenge) as { consumed_at: number | null }
      raw.close()
      expect(row.consumed_at).toBeNull()
      expect(h.ledger.show({ taskID: task.taskID, sessionID: TARGET })).toEqual(before)
      mutable.inboxOrdinal = 3
      const confirmed = await h.app.confirmRecovery({
        callerSessionID: TARGET,
        taskID: task.taskID,
        expectedVersion: task.version,
        challenge: prepared.challenge.challenge,
        termsDigest: prepared.challenge.termsDigest,
        mode: "alert",
        intent: "resume-monitoring",
      })
      expect(confirmed.ok).toBe(true)
    } finally {
      h.close()
    }
  })

  test("resume confirm refuses changed boot/scope and a pending wait without consuming", async () => {
    let current: RecoveryEvidence = evidence({ inboxCursor: 4, inboxOrdinal: 3 })
    const h = harness({ evidence: () => current, activationID: OLD_OWNER })
    try {
      let task = seed(h.ledger)
      const paused = h.ledger.control({
        taskId: task.taskID,
        callerSessionId: TARGET,
        expectedVersion: task.version,
        operation: "pause",
      })
      if (!paused.ok || paused.value.task === null) throw new Error(JSON.stringify(paused))
      task = paused.value.task
      quiesce(h.ledger, task, h.clock)
      const prepared = await h.app.prepareRecovery({
        callerSessionID: TARGET,
        taskID: task.taskID,
        expectedVersion: task.version,
        mode: "alert",
        intent: "resume-monitoring",
      })
      if (!prepared.ok || prepared.challenge === null) throw new Error(JSON.stringify(prepared.failure))
      const before = h.ledger.show({ taskID: task.taskID, sessionID: TARGET })
      const assertUnconsumed = () => {
        const raw = new Database(h.ledger.path)
        const row = raw
          .query("SELECT consumed_at FROM watch_recovery_challenges WHERE challenge = ?")
          .get(prepared.challenge!.challenge) as { consumed_at: number | null }
        raw.close()
        expect(row.consumed_at).toBeNull()
        expect(h.ledger.show({ taskID: task.taskID, sessionID: TARGET })).toEqual(before)
      }

      current = evidence({ inboxCursor: 4, inboxOrdinal: 3, boot: "boot-2" })
      expect(
        await h.app.confirmRecovery({
          callerSessionID: TARGET,
          taskID: task.taskID,
          expectedVersion: task.version,
          challenge: prepared.challenge.challenge,
          termsDigest: prepared.challenge.termsDigest,
          mode: "alert",
          intent: "resume-monitoring",
        }),
      ).toMatchObject({ ok: false, challenge: null, failure: { code: "E_WATCH_STALE" } })
      assertUnconsumed()

      current = evidence({ inboxCursor: 4, inboxOrdinal: 3, directory: "/tmp/opencode/other" })
      expect(
        await h.app.confirmRecovery({
          callerSessionID: TARGET,
          taskID: task.taskID,
          expectedVersion: task.version,
          challenge: prepared.challenge.challenge,
          termsDigest: prepared.challenge.termsDigest,
          mode: "alert",
          intent: "resume-monitoring",
        }),
      ).toMatchObject({ ok: false, challenge: null })
      assertUnconsumed()

      current = { kind: "missing", reason: "permission-pending", detail: null }
      expect(
        await h.app.confirmRecovery({
          callerSessionID: TARGET,
          taskID: task.taskID,
          expectedVersion: task.version,
          challenge: prepared.challenge.challenge,
          termsDigest: prepared.challenge.termsDigest,
          mode: "alert",
          intent: "resume-monitoring",
        }),
      ).toMatchObject({ ok: false, challenge: null, failure: { code: "E_WATCH_UNSUPPORTED" } })
      expect(
        await h.app.confirmRecovery({
          callerSessionID: TARGET,
          taskID: task.taskID,
          expectedVersion: task.version,
          challenge: prepared.challenge.challenge,
          termsDigest: prepared.challenge.termsDigest,
          mode: "alert",
          intent: "resume-monitoring",
        }),
      ).toMatchObject({ missingEvidence: "permission-pending" })
      assertUnconsumed()

      current = evidence({ inboxCursor: 4, inboxOrdinal: 3 })
      const confirmed = await h.app.confirmRecovery({
        callerSessionID: TARGET,
        taskID: task.taskID,
        expectedVersion: task.version,
        challenge: prepared.challenge.challenge,
        termsDigest: prepared.challenge.termsDigest,
        mode: "alert",
        intent: "resume-monitoring",
      })
      expect(confirmed.ok).toBe(true)
    } finally {
      h.close()
    }
  })

  test("a resume prepared before closing is refused after closing without consuming", async () => {
    const h = harness({ evidence: evidence(), activationID: OLD_OWNER })
    try {
      let task = seed(h.ledger)
      const paused = h.ledger.control({
        taskId: task.taskID,
        callerSessionId: TARGET,
        expectedVersion: task.version,
        operation: "pause",
      })
      if (!paused.ok || paused.value.task === null) throw new Error(JSON.stringify(paused))
      task = paused.value.task
      quiesce(h.ledger, task, h.clock)
      const prepared = await h.app.prepareRecovery({
        callerSessionID: TARGET,
        taskID: task.taskID,
        expectedVersion: task.version,
        mode: "alert",
        intent: "resume-monitoring",
      })
      if (!prepared.ok || prepared.challenge === null) throw new Error(JSON.stringify(prepared.failure))
      const before = h.ledger.show({ taskID: task.taskID, sessionID: TARGET })
      h.app.beginClosing()
      const refused = await h.app.confirmRecovery({
        callerSessionID: TARGET,
        taskID: task.taskID,
        expectedVersion: task.version,
        challenge: prepared.challenge.challenge,
        termsDigest: prepared.challenge.termsDigest,
        mode: "alert",
        intent: "resume-monitoring",
      })
      expect(refused).toMatchObject({ ok: false, failure: { code: "E_WATCH_UNAVAILABLE" } })
      const raw = new Database(h.ledger.path)
      const row = raw
        .query("SELECT consumed_at FROM watch_recovery_challenges WHERE challenge = ?")
        .get(prepared.challenge.challenge) as { consumed_at: number | null }
      raw.close()
      expect(row.consumed_at).toBeNull()
      expect(h.ledger.show({ taskID: task.taskID, sessionID: TARGET })).toEqual(before)
    } finally {
      h.close()
    }
  })

  test("without a production evidence port ordinary resume stays unsupported", async () => {
    const h = harness({ activationID: OLD_OWNER })
    try {
      let task = seed(h.ledger)
      const paused = h.ledger.control({
        taskId: task.taskID,
        callerSessionId: TARGET,
        expectedVersion: task.version,
        operation: "pause",
      })
      if (!paused.ok || paused.value.task === null) throw new Error(JSON.stringify(paused))
      task = paused.value.task
      quiesce(h.ledger, task, h.clock)
      const refused = await h.app.prepareRecovery({
        callerSessionID: TARGET,
        taskID: task.taskID,
        expectedVersion: task.version,
        mode: "alert",
        intent: "resume-monitoring",
      })
      expect(refused).toMatchObject({
        ok: false,
        challenge: null,
        failure: { code: "E_WATCH_UNSUPPORTED" },
      })
      expect(refused.missingEvidence).toContain("host observation")
      expect(h.ledger.show({ taskID: task.taskID, sessionID: TARGET })).toMatchObject({
        ok: true,
        value: { watchState: "paused", ownerActivation: OLD_OWNER },
      })
    } finally {
      h.close()
    }
  })

  test("resume preserves typed missing waits and refuses an uncleared reported wait", async () => {
    let current: RecoveryEvidence = evidence({ inboxCursor: 4, inboxOrdinal: 3 })
    const h = harness({ evidence: () => current, activationID: OLD_OWNER })
    try {
      let task = seed(h.ledger)
      const paused = h.ledger.control({
        taskId: task.taskID,
        callerSessionId: TARGET,
        expectedVersion: task.version,
        operation: "pause",
      })
      if (!paused.ok || paused.value.task === null) throw new Error(JSON.stringify(paused))
      task = paused.value.task
      quiesce(h.ledger, task, h.clock)
      current = { kind: "missing", reason: "ask-pending", detail: null }
      const typedView = await h.app.viewRecovery({
        callerSessionID: TARGET,
        taskID: task.taskID,
        mode: "alert",
        intent: "resume-monitoring",
      })
      expect(typedView.missingEvidence).toBe("ask-pending")
      const typedPrepare = await h.app.prepareRecovery({
        callerSessionID: TARGET,
        taskID: task.taskID,
        expectedVersion: task.version,
        mode: "alert",
        intent: "resume-monitoring",
      })
      expect(typedPrepare).toMatchObject({
        ok: false,
        challenge: null,
        failure: { code: "E_WATCH_UNSUPPORTED" },
        missingEvidence: "ask-pending",
      })

      current = evidence({ inboxCursor: 4, inboxOrdinal: 3 })
      const reported = h.ledger.report({
        taskId: task.taskID,
        callerSessionId: TARGET,
        expectedVersion: task.version,
        reportId: "service-wait-1",
        kind: "waiting",
        evidence: {
          waitKind: "human",
          waitFor: "a reply",
          reason: "waiting for the user",
          reference: "ref-service-wait",
          waitID: "service-wait-1",
        },
      })
      if (!reported.ok) throw new Error(`${reported.code}: ${reported.detail}`)
      task = reported.value.task
      const waitView = await h.app.viewRecovery({
        callerSessionID: TARGET,
        taskID: task.taskID,
        mode: "alert",
        intent: "resume-monitoring",
      })
      expect(waitView.missingEvidence).toContain("uncleared reported wait")
      const waitPrepare = await h.app.prepareRecovery({
        callerSessionID: TARGET,
        taskID: task.taskID,
        expectedVersion: task.version,
        mode: "alert",
        intent: "resume-monitoring",
      })
      expect(waitPrepare).toMatchObject({
        ok: false,
        challenge: null,
        failure: { code: "E_WATCH_INVALID_TRANSITION" },
      })
      expect(waitPrepare.failure?.reason).toContain("uncleared reported wait")

      const cleared = h.ledger.report({
        taskId: task.taskID,
        callerSessionId: TARGET,
        expectedVersion: task.version,
        reportId: "service-wait-clear",
        kind: "progress",
        evidence: {
          summary: "reply arrived",
          reference: "ref-service-clear",
          clearsWaitID: "service-wait-1",
          clearEvidence: "the user replied",
        },
      })
      if (!cleared.ok) throw new Error(`${cleared.code}: ${cleared.detail}`)
      task = cleared.value.task
      const prepared = await h.app.prepareRecovery({
        callerSessionID: TARGET,
        taskID: task.taskID,
        expectedVersion: task.version,
        mode: "alert",
        intent: "resume-monitoring",
      })
      if (!prepared.ok || prepared.challenge === null) throw new Error(JSON.stringify(prepared.failure))
      const confirmed = await h.app.confirmRecovery({
        callerSessionID: TARGET,
        taskID: task.taskID,
        expectedVersion: task.version,
        challenge: prepared.challenge.challenge,
        termsDigest: prepared.challenge.termsDigest,
        mode: "alert",
        intent: "resume-monitoring",
      })
      expect(confirmed.ok).toBe(true)
    } finally {
      h.close()
    }
  })

  test("protocol notice names direct/model-facing limits on a ready task (synthetic observation)", async () => {
    const directory = mkdtempSync(join(tmpdir(), "session-peers-notice-"))
    scratch.push(directory)
    const path = join(directory, "watch-ledger.sqlite3")
    const clock = { value: 1_000 }
    const opened = openWatchLedger({ path, busyTimeoutMs: 2_000, openAttempts: 20, now: () => clock.value })
    if (!opened.ok) throw new Error(`${opened.code}: ${opened.detail}`)
    const ledger = opened.ledger
    const goal = "ready notice goal stays private"
    const observation: WatchObservationView = {
      state: "idle-candidate",
      reason: null,
      observedAt: 1_000,
      baselineAt: 0,
      idleSince: 0,
      trusted: true,
      waits: [],
      waitsPartial: false,
      waitsTruncated: false,
      effective: { idleMs: 120_000, runningSilentMs: 600_000, waitOverdueMs: 1_800_000 },
    }
    let app: WatchApplication | undefined
    try {
      const enrolled = ledger.enroll({
        requestId: "notice-ready",
        initiatorSessionId: TARGET,
        targetSessionId: TARGET,
        goal,
        mode: "alert",
        ownerActivation: NOTICE_OWNER,
      })
      if (!enrolled.ok) throw new Error(`${enrolled.code}: ${enrolled.detail}`)
      const began = ledger.report({
        taskId: enrolled.value.task.taskID,
        callerSessionId: TARGET,
        expectedVersion: enrolled.value.task.version,
        reportId: "notice-begin",
        kind: "begin",
        evidence: {},
      })
      if (!began.ok) throw new Error(`${began.code}: ${began.detail}`)
      const prepared = ledger.prepareCorrectionGrant({
        taskId: enrolled.value.task.taskID,
        callerSessionId: TARGET,
        ownerActivation: NOTICE_OWNER,
        expectedVersion: began.value.task.version,
        reviewSummary: WATCH_CORRECTION_TERMS,
        deployment: "single-host-same-location",
        at: clock.value,
      })
      if (!prepared.ok) throw new Error(`${prepared.code}: ${prepared.detail}`)
      const nonce = prepared.value.challenge
      const confirmed = ledger.confirmCorrectionGrant({
        challenge: nonce,
        taskId: enrolled.value.task.taskID,
        callerSessionId: TARGET,
        ownerActivation: NOTICE_OWNER,
        expectedVersion: prepared.value.expectedVersion,
        generation: prepared.value.generation,
        termsDigest: prepared.value.termsDigest,
        deployment: "single-host-same-location",
        at: clock.value,
      })
      if (!confirmed.ok) throw new Error(`${confirmed.code}: ${confirmed.detail}`)

      // Synthetic trusted idle observation through the existing injection; this
      // is not a real-host probe and does not claim host support.
      app = createWatchApplication({
        ledgerPath: path,
        activationID: NOTICE_OWNER,
        now: () => clock.value,
        runtime: {
          appName: "opencode",
          appVersion: "2.3.0-watchdog-location.1",
          platform: "linux",
          arch: "x64",
        },
        sessionAtLocation: async (sessionID) => sessionID === TARGET,
        observationFor: () => observation,
      })
      const notice = await app.notificationFor(TARGET)
      if (notice === undefined) throw new Error("the ready task produced no protocol notice")
      expect(notice).toContain("Automatic correction: ready")
      expect(notice).toContain("direct/model-facing transfer or resume actions remain unavailable")
      expect(notice).toContain("A human may review a separate controlled recovery path")
      expect(notice).not.toContain(goal)
      expect(notice).not.toContain(nonce)
    } finally {
      app?.dispose()
      ledger.close()
    }
  })

  test("a non-ready protocol notice names the actual closed gate instead of blaming the runtime alone", async () => {
    const directory = mkdtempSync(join(tmpdir(), "session-peers-notice-closed-"))
    scratch.push(directory)
    const path = join(directory, "watch-ledger.sqlite3")
    const clock = { value: 1_000 }
    const opened = openWatchLedger({ path, busyTimeoutMs: 2_000, openAttempts: 20, now: () => clock.value })
    if (!opened.ok) throw new Error(`${opened.code}: ${opened.detail}`)
    const ledger = opened.ledger
    const goal = "closed notice goal stays private"
    let app: WatchApplication | undefined
    try {
      const enrolled = ledger.enroll({
        requestId: "notice-closed",
        initiatorSessionId: TARGET,
        targetSessionId: TARGET,
        goal,
        mode: "alert",
        ownerActivation: NOTICE_OWNER,
      })
      if (!enrolled.ok) throw new Error(`${enrolled.code}: ${enrolled.detail}`)

      app = createWatchApplication({
        ledgerPath: path,
        activationID: NOTICE_OWNER,
        now: () => clock.value,
        runtime: {
          appName: "opencode",
          appVersion: "2.3.0-watchdog-location.1",
          platform: "linux",
          arch: "x64",
        },
        sessionAtLocation: async (sessionID) => sessionID === TARGET,
      })
      const notice = await app.notificationFor(TARGET)
      if (notice === undefined) throw new Error("the closed task produced no protocol notice")
      // The first closed gate here is the missing grant, not the runtime; the
      // notice must keep that concrete cause instead of naming runtime alone.
      expect(notice).toContain("Automatic correction: unavailable; no active limited-correction grant")
      expect(notice).toContain("Stop: grant-missing (no active limited-correction grant)")
      expect(notice).toContain("no queue is sent at this time")
      expect(notice).toContain("runtime gates and the task's safety gates (grant, attempts, task state, waits/observation)")
      expect(notice).toContain("The correction reason above and any stop detail carry the specific cause")
      expect(notice).not.toContain("this is a verified-runtime/protocol gate")
      expect(notice).not.toContain("missing code path")
      expect(notice).not.toContain(goal)
    } finally {
      app?.dispose()
      ledger.close()
    }
  })
})
