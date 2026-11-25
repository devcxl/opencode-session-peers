/**
 * The controlled recovery RPC boundary: external fields stay narrow, the new
 * owner is this activation, and the nonce appears only in prepare.
 */

import { afterEach, describe, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import type { SessionLookup, SessionRecord } from "../src/host/session.ts"
import type { WatchTaskRecord } from "../src/domain/watch.ts"
import { openWatchLedger, type WatchLedger } from "../src/watch/ledger.ts"
import { readWatchRecoveryPayload } from "../src/watch/recovery-contract.ts"
import { watchRecoveryRpc } from "../src/watch/recovery-rpc.ts"
import { createWatchApplication, type WatchApplication } from "../src/watch/service.ts"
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
const describeRpc = safeRuntime ? describe : describe.skip

const scratch: string[] = []
afterEach(() => {
  for (const directory of scratch.splice(0)) rmSync(directory, { recursive: true, force: true })
})

const TARGET = "ses_target"
const OLD_OWNER = "act-old"
const NEW_OWNER = "act-new"
const DIRECTORY = "/tmp/opencode/recovery-rpc"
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
  readonly sessions: SessionLookup
  readonly clock: { value: number }
  readonly close: () => void
}

function harness(options: { readonly evidence?: RecoveryEvidence } = {}): Harness {
  const directory = mkdtempSync(join(tmpdir(), "session-peers-recovery-rpc-"))
  scratch.push(directory)
  const path = join(directory, "watch-ledger.sqlite3")
  const clock = { value: 1_000 }
  const opened = openWatchLedger({ path, busyTimeoutMs: 2_000, openAttempts: 20, now: () => clock.value })
  if (!opened.ok) throw new Error(`${opened.code}: ${opened.detail}`)
  const sessions: SessionLookup = {
    async get(sessionID) {
      if (sessionID !== TARGET) throw new Error("Session.NotFoundError")
      const session: SessionRecord = { id: TARGET, directory: DIRECTORY, projectID: "proj" }
      return session
    },
    async prompt() {
      throw new Error("the recovery channel must not prompt")
    },
    async toolCalls() {
      throw new Error("the recovery channel must not read a transcript")
    },
  }
  const app = createWatchApplication({
    ledgerPath: path,
    activationID: NEW_OWNER,
    now: () => clock.value,
    recoveryPort: () => ({
      async scope(sessionID) {
        return sessionID === TARGET ? { directory: DIRECTORY, peerScope: SCOPE } : null
      },
      ...(options.evidence === undefined
        ? {}
        : { async evidence() { return options.evidence! } }),
    }),
  })
  return {
    ledger: opened.ledger,
    app,
    sessions,
    clock,
    close() {
      app.dispose()
      opened.ledger.close()
    },
  }
}

function seed(ledger: WatchLedger): WatchTaskRecord {
  const enrolled = ledger.enroll({
    requestId: "recovery-rpc-task",
    initiatorSessionId: TARGET,
    targetSessionId: TARGET,
    goal: "ship the rpc task",
    mode: "alert",
    ownerActivation: OLD_OWNER,
  })
  if (!enrolled.ok) throw new Error(`${enrolled.code}: ${enrolled.detail}`)
  const began = ledger.report({
    taskId: enrolled.value.task.taskID,
    callerSessionId: TARGET,
    expectedVersion: enrolled.value.task.version,
    reportId: "recovery-rpc-begin",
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

function rpc(h: Harness, input: unknown) {
  return watchRecoveryRpc(
    {
      enabled: true,
      watch: h.app,
      sessions: h.sessions,
      directory: DIRECTORY,
    },
    input,
  )
}

describeRpc("recovery RPC", () => {
  test("view shows the review without a nonce; prepare/confirm keep the same task", async () => {
    const h = harness({ evidence: evidence() })
    try {
      const task = seed(h.ledger)
      quiesce(h.ledger, task, h.clock)
      const view = await rpc(h, {
        operation: "view",
        sessionID: TARGET,
        taskID: task.taskID,
        mode: "limited-correction",
        intent: "transfer-only",
        deployment: "single-host-same-location",
      })
      expect(view).toMatchObject({
        ok: true,
        challenge: null,
        missingEvidence: null,
        review: {
          newOwnerActivation: NEW_OWNER,
          newOwnerDescription: "this plugin instance at this location",
          intent: "transfer-only",
        },
      })
      expect(readWatchRecoveryPayload(view)).toBeDefined()

      const prepared = await rpc(h, {
        operation: "prepare",
        sessionID: TARGET,
        taskID: task.taskID,
        expectedVersion: task.version,
        mode: "limited-correction",
        intent: "transfer-only",
        deployment: "single-host-same-location",
      })
      if (!prepared.ok || prepared.challenge === null) throw new Error(JSON.stringify(prepared.failure))
      expect(prepared.challenge.newOwnerActivation).toBe(NEW_OWNER)
      expect(prepared.challenge.targetSessionID).toBe(task.targetSessionID)
      expect(readWatchRecoveryPayload(prepared)).toBeDefined()

      const viewAfter = await rpc(h, {
        operation: "view",
        sessionID: TARGET,
        taskID: task.taskID,
        mode: "limited-correction",
        intent: "transfer-only",
        deployment: "single-host-same-location",
      })
      expect(viewAfter.challenge).toBeNull()
      expect(JSON.stringify(viewAfter)).not.toContain(prepared.challenge.challenge)

      const confirmed = await rpc(h, {
        operation: "confirm",
        sessionID: TARGET,
        taskID: task.taskID,
        expectedVersion: task.version,
        challenge: prepared.challenge.challenge,
        termsDigest: prepared.challenge.termsDigest,
        mode: "limited-correction",
        intent: "transfer-only",
        deployment: "single-host-same-location",
      })
      if (!confirmed.ok || confirmed.task === null) throw new Error(JSON.stringify(confirmed.failure))
      expect(confirmed.task).toMatchObject({
        taskID: task.taskID,
        generation: task.generation + 1,
        ownership: "this-instance",
      })
      expect(confirmed.challenge).toBeNull()
      expect(readWatchRecoveryPayload(confirmed)).toBeDefined()
    } finally {
      h.close()
    }
  })

  test("alert transfer-only is refused at the RPC boundary without a challenge", async () => {
    const h = harness()
    try {
      const task = seed(h.ledger)
      quiesce(h.ledger, task, h.clock)
      const view = await rpc(h, {
        operation: "view",
        sessionID: TARGET,
        taskID: task.taskID,
        mode: "alert",
        intent: "transfer-only",
      })
      expect(view).toMatchObject({
        ok: true,
        challenge: null,
        missingEvidence: "requires a trusted wait-ownership proof that excludes a new pending wait",
        review: { resultingWatchState: null },
      })
      const prepared = await rpc(h, {
        operation: "prepare",
        sessionID: TARGET,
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
      const raw = new Database(h.ledger.path)
      const rows = raw.query("SELECT COUNT(*) AS n FROM watch_recovery_challenges").get() as { n: number }
      raw.close()
      expect(rows.n).toBe(0)
      expect(h.ledger.show({ sessionID: TARGET, taskID: task.taskID })).toMatchObject({
        ok: true,
        value: { ownerActivation: OLD_OWNER, generation: task.generation, version: task.version },
      })
    } finally {
      h.close()
    }
  })

  test("unknown or model-supplied authority fields are refused before any challenge", async () => {
    const h = harness()
    try {
      const task = seed(h.ledger)
      quiesce(h.ledger, task, h.clock)
      const forbidden: Record<string, unknown> = {
        newOwnerActivation: "attacker",
        newOwner: "attacker",
        location: "/tmp/elsewhere",
        peerScope: "other",
        hostFence: {},
        trusted: true,
        gap: false,
        allowed: true,
        force: true,
        stopProof: {},
        confirm: true,
        userConsent: true,
        consumed: true,
        generation: task.generation,
      }
      for (const [key, value] of Object.entries(forbidden)) {
        const refused = await rpc(h, {
          operation: "prepare",
          sessionID: TARGET,
          taskID: task.taskID,
          expectedVersion: task.version,
          mode: "alert",
          intent: "transfer-only",
          [key]: value,
        })
        expect(refused).toMatchObject({ ok: false, challenge: null, failure: { code: "E_WATCH_INVALID" } })
        expect(refused.failure?.reason).toContain(key)
      }
      const raw = new Database(h.ledger.path)
      const rows = raw.query("SELECT COUNT(*) AS n FROM watch_recovery_challenges").get() as { n: number }
      raw.close()
      expect(rows.n).toBe(0)
    } finally {
      h.close()
    }
  })

  test("disabled, unknown session and resume-monitoring are refused without a challenge", async () => {
    const h = harness()
    try {
      const task = seed(h.ledger)
      quiesce(h.ledger, task, h.clock)
      const disabled = await watchRecoveryRpc(
        { enabled: false, watch: h.app, sessions: h.sessions, directory: DIRECTORY },
        {
          operation: "prepare",
          sessionID: TARGET,
          taskID: task.taskID,
          expectedVersion: task.version,
          mode: "alert",
          intent: "transfer-only",
        },
      )
      expect(disabled).toMatchObject({ ok: false, failure: { code: "E_WATCH_DISABLED" } })

      const unknown = await rpc(h, {
        operation: "prepare",
        sessionID: "ses_other",
        taskID: task.taskID,
        expectedVersion: task.version,
        mode: "alert",
        intent: "transfer-only",
      })
      expect(unknown).toMatchObject({ ok: false, failure: { code: "E_WATCH_NOT_FOUND" } })

      const resume = await rpc(h, {
        operation: "prepare",
        sessionID: TARGET,
        taskID: task.taskID,
        expectedVersion: task.version,
        mode: "alert",
        intent: "resume-monitoring",
      })
      expect(resume).toMatchObject({
        ok: false,
        challenge: null,
        failure: { code: "E_WATCH_UNSUPPORTED" },
      })
    } finally {
      h.close()
    }
  })

  test("a fresh scope recheck can refuse a moved/unknown caller", async () => {
    const h = harness()
    try {
      const task = seed(h.ledger)
      quiesce(h.ledger, task, h.clock)
      const moved = await watchRecoveryRpc(
        {
          enabled: true,
          watch: h.app,
          sessions: h.sessions,
          directory: DIRECTORY,
          scopeFor: async () => null,
        },
        {
          operation: "view",
          sessionID: TARGET,
          taskID: task.taskID,
          mode: "alert",
          intent: "transfer-only",
        },
      )
      expect(moved).toMatchObject({ ok: false, failure: { code: "E_WATCH_NOT_FOUND" } })
      const elsewhere = await watchRecoveryRpc(
        {
          enabled: true,
          watch: h.app,
          sessions: h.sessions,
          directory: DIRECTORY,
          scopeFor: async () => ({ directory: "/tmp/opencode/elsewhere", peerScope: SCOPE }),
        },
        {
          operation: "view",
          sessionID: TARGET,
          taskID: task.taskID,
          mode: "alert",
          intent: "transfer-only",
        },
      )
      expect(elsewhere).toMatchObject({ ok: false, failure: { code: "E_WATCH_NOT_FOUND" } })
    } finally {
      h.close()
    }
  })
})
