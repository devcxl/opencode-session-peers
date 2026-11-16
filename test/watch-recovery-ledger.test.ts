/**
 * Atomic recovery ledger: ordinary task forward, explicit new grant, refusal
 * of missing/stopping proof and one-winner confirmation with real SQLite.
 */

import { afterEach, describe, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { createHash } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import { WATCH_CORRECTION_TERMS, type WatchTaskRecord } from "../src/domain/watch.ts"
import { openWatchLedger, type WatchLedger } from "../src/watch/ledger.ts"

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
const describeRecovery = safeRuntime ? describe : describe.skip

const scratch: string[] = []
afterEach(() => {
  for (const directory of scratch.splice(0)) rmSync(directory, { recursive: true, force: true })
})

const OWNER = "activation-a"
const NEW_OWNER = "activation-b"
const DIRECTORY = "/tmp/opencode/recovery"
const SCOPE = "default"

function open(clock: { value: number }, path?: string): WatchLedger {
  const directory = mkdtempSync(join(tmpdir(), "session-peers-recovery-"))
  if (path === undefined) scratch.push(directory)
  const opened = openWatchLedger({
    path: path ?? join(directory, "watch-ledger.sqlite3"),
    busyTimeoutMs: 2_000,
    openAttempts: 20,
    now: () => clock.value,
  })
  if (!opened.ok) throw new Error(`${opened.code}: ${opened.detail}`)
  return opened.ledger
}

function seed(ledger: WatchLedger, clock: { value: number }, mode: "alert" | "limited-correction" = "alert"): WatchTaskRecord {
  const enrolled = ledger.enroll({
    requestId: `recovery-${mode}`,
    initiatorSessionId: "ses_a",
    targetSessionId: "ses_a",
    goal: "ship recovery",
    mode: "alert",
    ownerActivation: OWNER,
  })
  if (!enrolled.ok) throw new Error(enrolled.code)
  let task = enrolled.value.task
  const began = ledger.report({
    taskId: task.taskID,
    callerSessionId: "ses_a",
    expectedVersion: task.version,
    reportId: `recovery-begin-${mode}`,
    kind: "begin",
    evidence: {},
  })
  if (!began.ok) throw new Error(began.code)
  task = began.value.task
  if (mode === "limited-correction") {
    const prepared = ledger.prepareCorrectionGrant({
      taskId: task.taskID,
      callerSessionId: "ses_a",
      ownerActivation: OWNER,
      expectedVersion: task.version,
      reviewSummary: WATCH_CORRECTION_TERMS,
      deployment: "single-host-same-location",
      at: clock.value,
    })
    if (!prepared.ok) throw new Error(prepared.code)
    const confirmed = ledger.confirmCorrectionGrant({
      challenge: prepared.value.challenge,
      taskId: task.taskID,
      callerSessionId: "ses_a",
      ownerActivation: OWNER,
      expectedVersion: prepared.value.expectedVersion,
      generation: prepared.value.generation,
      termsDigest: prepared.value.termsDigest,
      deployment: "single-host-same-location",
      at: clock.value,
    })
    if (!confirmed.ok) throw new Error(confirmed.code)
    task = confirmed.value.task
  }
  return task
}

function quiesce(ledger: WatchLedger, task: WatchTaskRecord, clock: { value: number }): void {
  const began = ledger.beginExecutorStop({
    tasks: [{ taskID: task.taskID, generation: task.generation, ownerActivation: OWNER }],
    at: clock.value,
    inFlightAtStop: 0,
  })
  if (!began.ok) throw new Error(began.code)
  const completed = ledger.completeExecutorStop({
    taskID: task.taskID,
    generation: task.generation,
    ownerActivation: OWNER,
    at: clock.value,
    inFlightAtStop: 0,
  })
  if (!completed.ok) throw new Error(`${completed.code}: ${completed.detail}`)
}

function prepare(
  ledger: WatchLedger,
  task: WatchTaskRecord,
  mode: "alert" | "limited-correction",
  clock: { value: number },
  overrides: Record<string, unknown> = {},
) {
  return ledger.prepareRecovery({
    taskId: task.taskID,
    callerSessionId: "ses_a",
    oldOwnerActivation: OWNER,
    oldGeneration: task.generation,
    expectedVersion: task.version,
    newOwnerActivation: NEW_OWNER,
    targetSessionId: task.targetSessionID,
    directory: DIRECTORY,
    peerScope: SCOPE,
    mode,
    intent: "transfer-only" as const,
    ...(mode === "limited-correction"
      ? {
          deployment: "single-host-same-location" as const,
          hostContractVersion: 1,
          hostBootID: "boot-1",
          hostIncarnation: "inc-1",
          hostRevision: 1,
          hostInboxFrontier: 1,
          hostInboxCoverage: "exact" as const,
        }
      : {}),
    at: clock.value,
    ...overrides,
  })
}

function confirm(
  ledger: WatchLedger,
  task: WatchTaskRecord,
  mode: "alert" | "limited-correction",
  challenge: { challenge: string; expectedTaskVersion: number; termsDigest: string },
  clock: { value: number },
  overrides: Record<string, unknown> = {},
) {
  return ledger.confirmRecovery({
    challenge: challenge.challenge,
    taskId: task.taskID,
    callerSessionId: "ses_a",
    oldOwnerActivation: OWNER,
    oldGeneration: task.generation,
    expectedVersion: challenge.expectedTaskVersion,
    newOwnerActivation: NEW_OWNER,
    targetSessionId: task.targetSessionID,
    directory: DIRECTORY,
    peerScope: SCOPE,
    mode,
    intent: "transfer-only" as const,
    ...(mode === "limited-correction"
      ? {
          deployment: "single-host-same-location" as const,
          hostContractVersion: 1,
          hostBootID: "boot-1",
          hostIncarnation: "inc-1",
          hostRevision: 1,
          hostInboxFrontier: 1,
          hostInboxCoverage: "exact" as const,
        }
      : {}),
    termsDigest: challenge.termsDigest,
    at: clock.value,
    ...overrides,
  })
}

function delegationGrant(
  ledger: WatchLedger,
  parent: WatchTaskRecord,
  target: string,
  clock: { value: number },
): { readonly grantID: string; readonly version: number } {
  const prepared = ledger.prepareDelegationGrant({
    taskId: parent.taskID,
    callerSessionId: "ses_a",
    ownerActivation: OWNER,
    expectedVersion: parent.version,
    targetSessionId: target,
    mode: "alert",
    scopeDirectory: DIRECTORY,
    scopePeerScope: SCOPE,
    at: clock.value,
  })
  if (!prepared.ok) throw new Error(`${prepared.code}: ${prepared.detail}`)
  const confirmed = ledger.confirmDelegationGrant({
    challenge: prepared.value.challenge,
    taskId: parent.taskID,
    callerSessionId: "ses_a",
    ownerActivation: OWNER,
    expectedVersion: prepared.value.expectedVersion,
    generation: prepared.value.generation,
    targetSessionId: prepared.value.targetSessionID,
    mode: prepared.value.mode,
    scopeDirectory: prepared.value.scopeDirectory,
    scopePeerScope: prepared.value.scopePeerScope,
    termsDigest: prepared.value.termsDigest,
    at: clock.value + 1,
  })
  if (!confirmed.ok) throw new Error(`${confirmed.code}: ${confirmed.detail}`)
  return confirmed.value.grant
}

function delegatedChild(
  ledger: WatchLedger,
  parent: WatchTaskRecord,
  grant: { readonly grantID: string; readonly version: number },
  target: string,
  clock: { value: number },
): WatchTaskRecord {
  const enrolled = ledger.delegatedEnroll({
    requestId: `delegated-${target}`,
    initiatorSessionId: "ses_a",
    targetSessionId: target,
    parentTaskId: parent.taskID,
    goal: "delegated child work",
    mode: "alert",
    ownerActivation: OWNER,
    expectedVersion: parent.version,
    grantId: grant.grantID,
    grantVersion: grant.version,
    verifiedParentId: "ses_a",
    verifiedDirectory: DIRECTORY,
    verifiedScope: SCOPE,
    verifiedScopeSource: "recorded",
  })
  if (!enrolled.ok) throw new Error(`${enrolled.code}: ${enrolled.detail}`)
  return enrolled.value.task
}

describeRecovery("recovery ledger", () => {
  test("ordinary limited recovery keeps task identity/budget and signs a new grant", () => {
    const clock = { value: 1_000 }
    const ledger = open(clock)
    try {
      const task = seed(ledger, clock, "limited-correction")
      quiesce(ledger, task, clock)
      const oldGrant = ledger.correction(task.taskID)
      if (!oldGrant.ok || oldGrant.value.grant === null) throw new Error("old grant missing")
      const oldGrantID = oldGrant.value.grant.grantID
      const prepared = prepare(ledger, task, "limited-correction", clock)
      if (!prepared.ok) throw new Error(`${prepared.code}: ${prepared.detail}`)
      clock.value += 1
      const confirmed = confirm(ledger, task, "limited-correction", prepared.value, clock)
      if (!confirmed.ok) throw new Error(`${confirmed.code}: ${confirmed.detail}`)
      expect(confirmed.value.task).toMatchObject({
        taskID: task.taskID,
        goal: task.goal,
        targetSessionID: task.targetSessionID,
        ownerActivation: NEW_OWNER,
        generation: task.generation + 1,
        attemptsUsed: 0,
        watchState: "active",
      })
      expect(confirmed.value.audit).toMatchObject({
        oldOwnerActivation: OWNER,
        newOwnerActivation: NEW_OWNER,
        oldGeneration: task.generation,
        newGeneration: task.generation + 1,
        oldTaskVersion: task.version,
        newTaskVersion: task.version + 1,
        oldGrantID,
      })
      const grant = ledger.correction(task.taskID)
      expect(grant).toMatchObject({
        ok: true,
        value: {
          grant: {
            state: "granted",
            mode: "limited-correction",
            generation: task.generation + 1,
            scopeTargetSessionID: task.targetSessionID,
            deployment: "single-host-same-location",
          },
        },
      })
      if (!grant.ok || grant.value.grant === null) return
      expect(grant.value.grant.grantID).not.toBe(oldGrantID)
      expect(confirmed.value.audit.newGrantID).toBe(grant.value.grant.grantID)
      expect(grant.value.grant.confirmationID).toBe(confirmed.value.audit.challengeRef)
      expect(confirmed.value.audit.hostFence).toMatchObject({
        contractVersion: 1,
        bootID: "boot-1",
        incarnation: "inc-1",
        revision: 1,
        inboxFrontier: 1,
      })

      const renewed = ledger.reserveCorrection({
        taskId: task.taskID,
        callerSessionId: "ses_a",
        ownerActivation: NEW_OWNER,
        expectedVersion: confirmed.value.task.version,
        generation: confirmed.value.task.generation,
        reservationId: "new-owner-reservation",
        at: clock.value + 1,
      })
      expect(renewed.ok).toBe(true)
      const oldOwner = ledger.reserveCorrection({
        taskId: task.taskID,
        callerSessionId: "ses_a",
        ownerActivation: OWNER,
        expectedVersion: confirmed.value.task.version,
        generation: confirmed.value.task.generation,
        reservationId: "old-owner-reservation",
        at: clock.value + 1,
      })
      expect(oldOwner.ok).toBe(false)
    } finally {
      ledger.close()
    }
  })

  test("alert-only recovery revokes the old grant and signs no new correction grant", () => {
    const clock = { value: 1_000 }
    const ledger = open(clock)
    try {
      const task = seed(ledger, clock, "limited-correction")
      quiesce(ledger, task, clock)
      const prepared = prepare(ledger, task, "alert", clock)
      if (!prepared.ok) throw new Error(`${prepared.code}: ${prepared.detail}`)
      clock.value += 1
      const confirmed = confirm(ledger, task, "alert", prepared.value, clock)
      if (!confirmed.ok) throw new Error(`${confirmed.code}: ${confirmed.detail}`)
      expect(confirmed.value.task.mode).toBe("alert")
      expect(confirmed.value.audit.newGrantID).toBeNull()
      const grant = ledger.correction(task.taskID)
      expect(grant).toMatchObject({ ok: true, value: { grant: { state: "revoked" } } })
    } finally {
      ledger.close()
    }
  })

  test("missing/stopping proof, wrong binding and stale version never prepare", () => {
    const clock = { value: 1_000 }
    const ledger = open(clock)
    try {
      const task = seed(ledger, clock)
      expect(prepare(ledger, task, "alert", clock)).toMatchObject({ ok: false, code: "not_claimable" })

      ledger.beginExecutorStop({
        tasks: [{ taskID: task.taskID, generation: task.generation, ownerActivation: OWNER }],
        at: clock.value,
        inFlightAtStop: 0,
      })
      expect(prepare(ledger, task, "alert", clock)).toMatchObject({ ok: false, code: "not_claimable" })
      expect(
        prepare(ledger, task, "alert", clock, { oldOwnerActivation: "activation-other" }),
      ).toMatchObject({ ok: false, code: "stale_owner" })
      expect(
        prepare(ledger, task, "alert", clock, { oldGeneration: task.generation + 1 }),
      ).toMatchObject({ ok: false, code: "stale_generation" })
      expect(
        prepare(ledger, task, "alert", clock, { expectedVersion: task.version + 1 }),
      ).toMatchObject({ ok: false, code: "stale_version" })
    } finally {
      ledger.close()
    }
  })

  test("a changed terms digest or a second confirmation cannot win twice", () => {
    const clock = { value: 1_000 }
    const directory = mkdtempSync(join(tmpdir(), "session-peers-recovery-concurrent-"))
    scratch.push(directory)
    const path = join(directory, "watch-ledger.sqlite3")
    const first = open(clock, path)
    const second = open(clock, path)
    try {
      const task = seed(first, clock)
      quiesce(first, task, clock)
      const prepared = prepare(first, task, "alert", clock)
      if (!prepared.ok) throw new Error(prepared.code)
      clock.value += 1
      const wrong = confirm(first, task, "alert", { ...prepared.value, termsDigest: "changed" }, clock)
      expect(wrong).toMatchObject({ ok: false })
      const won = confirm(first, task, "alert", prepared.value, clock)
      expect(won.ok).toBe(true)
      const lost = confirm(second, task, "alert", prepared.value, clock)
      expect(lost).toMatchObject({ ok: false, code: "grant_expired" })
    } finally {
      first.close()
      second.close()
    }
  })

  test("schema 11 migrates to 12 additively and keeps task/grant/stop history", () => {
    const clock = { value: 1_000 }
    const ledger = open(clock)
    const path = ledger.path
    let taskID = ""
    try {
      const task = seed(ledger, clock, "limited-correction")
      taskID = task.taskID
      quiesce(ledger, task, clock)
    } finally {
      ledger.close()
    }
    const raw = new Database(path)
    raw.run("DROP TABLE watch_recovery_challenges")
    raw.run("DROP TABLE watch_recovery_audit")
    raw.run("UPDATE meta SET value = '11' WHERE key = 'schema_version'")
    raw.close()
    const anchorPath = join(dirname(path), "watch-ledger.identity.json")
    const anchor = JSON.parse(readFileSync(anchorPath, "utf8")) as Record<string, unknown>
    writeFileSync(anchorPath, `${JSON.stringify({ ...anchor, schemaVersion: 11 })}\n`, { mode: 0o600 })
    const reopened = openWatchLedger({ path, busyTimeoutMs: 2_000, openAttempts: 20, now: () => clock.value })
    if (!reopened.ok) throw new Error(`${reopened.code}: ${reopened.detail}`)
    try {
      expect(reopened.ledger.show({ taskID, sessionID: "ses_a" })).toMatchObject({
        ok: true,
        value: { goal: "ship recovery" },
      })
      expect(reopened.ledger.correction(taskID)).toMatchObject({
        ok: true,
        value: { grant: { state: "granted" } },
      })
      expect(reopened.ledger.executorStopState({ taskID, generation: 1, ownerActivation: OWNER })).toMatchObject({
        ok: true,
        value: { state: "quiesced" },
      })
      const inspect = new Database(path)
      const tables = inspect
        .query(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('watch_recovery_challenges','watch_recovery_audit') ORDER BY name",
        )
        .all() as Array<{ name: string }>
      inspect.close()
      expect(tables.map((row) => row.name)).toEqual(["watch_recovery_audit", "watch_recovery_challenges"])
    } finally {
      reopened.ledger.close()
    }
  })

  test("transfer-only preserves a paused task and changes only owner/generation", () => {
    const clock = { value: 1_000 }
    const ledger = open(clock)
    try {
      let task = seed(ledger, clock)
      const paused = ledger.control({
        taskId: task.taskID,
        callerSessionId: "ses_a",
        expectedVersion: task.version,
        operation: "pause",
      })
      if (!paused.ok) throw new Error(`${paused.code}: ${paused.detail}`)
      task = paused.value.task
      quiesce(ledger, task, clock)
      const prepared = prepare(ledger, task, "alert", clock)
      if (!prepared.ok) throw new Error(`${prepared.code}: ${prepared.detail}`)
      expect(prepared.value.intent).toBe("transfer-only")
      clock.value += 1
      const confirmed = confirm(ledger, task, "alert", prepared.value, clock)
      if (!confirmed.ok) throw new Error(`${confirmed.code}: ${confirmed.detail}`)
      expect(confirmed.value.task).toMatchObject({
        taskID: task.taskID,
        watchState: "paused",
        ownerActivation: NEW_OWNER,
        generation: task.generation + 1,
        attemptsUsed: 0,
      })
      expect(confirmed.value.audit.intent).toBe("transfer-only")
      expect(confirmed.value.audit.hostFence).toBeNull()
    } finally {
      ledger.close()
    }
  })

  test("resume-monitoring is refused until the verified baseline exists", () => {
    const clock = { value: 1_000 }
    const ledger = open(clock)
    try {
      const task = seed(ledger, clock)
      quiesce(ledger, task, clock)
      expect(
        prepare(ledger, task, "alert", clock, { intent: "resume-monitoring" }),
      ).toMatchObject({ ok: false, code: "recovery_evidence_missing" })
      expect(prepare(ledger, task, "alert", clock, { intent: "force" })).toMatchObject({
        ok: false,
        code: "invalid_input",
      })
    } finally {
      ledger.close()
    }
  })

  test("a delegated child and a parent with live delegation links cannot use ordinary recovery", () => {
    const clock = { value: 1_000 }
    const ledger = open(clock)
    try {
      const parent = seed(ledger, clock)
      quiesce(ledger, parent, clock)
      const grant = delegationGrant(ledger, parent, "ses_child", clock)
      const child = delegatedChild(ledger, parent, grant, "ses_child", clock)

      expect(prepare(ledger, child, "alert", clock)).toMatchObject({
        ok: false,
        code: "invalid_transition",
      })
      expect(prepare(ledger, parent, "alert", clock)).toMatchObject({
        ok: false,
        code: "invalid_transition",
      })
    } finally {
      ledger.close()
    }
  })

  test("a child/source link added after prepare blocks confirm without changing the task", () => {
    const clock = { value: 1_000 }
    const ledger = open(clock)
    try {
      const parent = seed(ledger, clock)
      quiesce(ledger, parent, clock)
      const prepared = prepare(ledger, parent, "alert", clock)
      if (!prepared.ok) throw new Error(`${prepared.code}: ${prepared.detail}`)
      const grant = delegationGrant(ledger, parent, "ses_child_late", clock)
      delegatedChild(ledger, parent, grant, "ses_child_late", clock)
      clock.value += 1
      const refused = confirm(ledger, parent, "alert", prepared.value, clock)
      expect(refused).toMatchObject({ ok: false, code: "invalid_transition" })
      expect(ledger.show({ taskID: parent.taskID, sessionID: "ses_a" })).toMatchObject({
        ok: true,
        value: { ownerActivation: OWNER, generation: parent.generation, version: parent.version, attemptsUsed: 0 },
      })
      expect(ledger.recoveryAudit(parent.taskID)).toMatchObject({ ok: true, value: null })
    } finally {
      ledger.close()
    }
  })

  test("the audit keeps only a challenge reference, never the raw nonce", () => {
    const clock = { value: 1_000 }
    const ledger = open(clock)
    try {
      const task = seed(ledger, clock)
      quiesce(ledger, task, clock)
      const prepared = prepare(ledger, task, "alert", clock)
      if (!prepared.ok) throw new Error(`${prepared.code}: ${prepared.detail}`)
      clock.value += 1
      const confirmed = confirm(ledger, task, "alert", prepared.value, clock)
      if (!confirmed.ok) throw new Error(`${confirmed.code}: ${confirmed.detail}`)
      const expectedRef = createHash("sha256").update(prepared.value.challenge).digest("hex")
      expect(confirmed.value.audit.challengeRef).toBe(expectedRef)
      expect(JSON.stringify(confirmed.value.audit)).not.toContain(prepared.value.challenge)
      const raw = new Database(ledger.path)
      const rows = raw.query("SELECT * FROM watch_recovery_audit").all()
      const stored = raw.query("SELECT * FROM watch_recovery_challenges").all()
      raw.close()
      expect(JSON.stringify(rows)).not.toContain(prepared.value.challenge)
      expect(JSON.stringify(stored)).toContain(prepared.value.challenge)
    } finally {
      ledger.close()
    }
  })

  test("the host fence is strictly non-empty/non-negative and bound to the terms", () => {
    const clock = { value: 1_000 }
    const ledger = open(clock)
    try {
      const task = seed(ledger, clock)
      quiesce(ledger, task, clock)
      expect(
        prepare(ledger, task, "limited-correction", clock, { hostBootID: "" }),
      ).toMatchObject({ ok: false, code: "invalid_input" })
      expect(
        prepare(ledger, task, "limited-correction", clock, { hostRevision: -1 }),
      ).toMatchObject({ ok: false, code: "invalid_input" })
      expect(
        prepare(ledger, task, "limited-correction", clock, { hostInboxFrontier: Number.NaN }),
      ).toMatchObject({ ok: false, code: "invalid_input" })
      expect(
        prepare(ledger, task, "limited-correction", clock, { hostInboxFrontier: undefined }),
      ).toMatchObject({ ok: false, code: "invalid_input" })
      expect(
        prepare(ledger, task, "limited-correction", clock, { hostInboxCoverage: "live" }),
      ).toMatchObject({ ok: false, code: "invalid_input" })
      expect(
        prepare(ledger, task, "alert", clock, { hostBootID: "boot-1" }),
      ).toMatchObject({ ok: false, code: "invalid_input" })

      const prepared = prepare(ledger, task, "limited-correction", clock)
      if (!prepared.ok) throw new Error(`${prepared.code}: ${prepared.detail}`)
      expect(prepared.value.hostFence).toMatchObject({
        contractVersion: 1,
        bootID: "boot-1",
        incarnation: "inc-1",
        revision: 1,
        inboxFrontier: 1,
        inboxCoverage: "exact",
      })
      clock.value += 1
      const changedFence = confirm(ledger, task, "limited-correction", prepared.value, clock, {
        hostInboxFrontier: 2,
      })
      expect(changedFence).toMatchObject({ ok: false, code: "not_granted" })
      const changedIntent = confirm(ledger, task, "limited-correction", prepared.value, clock, {
        intent: "resume-monitoring",
      })
      expect(changedIntent).toMatchObject({ ok: false, code: "recovery_evidence_missing" })
    } finally {
      ledger.close()
    }
  })

  test("the new owner must be explicit and limited recovery needs its full review", () => {
    const clock = { value: 1_000 }
    const ledger = open(clock)
    try {
      const task = seed(ledger, clock)
      quiesce(ledger, task, clock)
      expect(
        prepare(ledger, task, "limited-correction", clock),
      ).toMatchObject({ ok: true })
      expect(
        prepare(ledger, task, "limited-correction", clock, {
          newOwnerActivation: OWNER,
        }),
      ).toMatchObject({ ok: false, code: "invalid_input" })
      expect(
        prepare(ledger, task, "limited-correction", clock, {
          deployment: undefined,
        }),
      ).toMatchObject({ ok: false, code: "invalid_input" })
      expect(
        prepare(ledger, task, "limited-correction", clock, {
          hostBootID: undefined,
        }),
      ).toMatchObject({ ok: false, code: "invalid_input" })
    } finally {
      ledger.close()
    }
  })
})
