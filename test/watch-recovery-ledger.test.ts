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
import { migrateSchema11To12, migrateSchema12To13, openWatchLedger, type WatchLedger } from "../src/watch/ledger.ts"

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
  let file = path
  if (file === undefined) {
    const directory = mkdtempSync(join(tmpdir(), "session-peers-recovery-"))
    scratch.push(directory)
    file = join(directory, "watch-ledger.sqlite3")
  }
  const opened = openWatchLedger({
    path: file,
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

function reportWait(
  ledger: WatchLedger,
  task: WatchTaskRecord,
  waitID: string,
  reportID: string,
  waitUntil?: number,
): WatchTaskRecord {
  const reported = ledger.report({
    taskId: task.taskID,
    callerSessionId: "ses_a",
    expectedVersion: task.version,
    reportId: reportID,
    kind: "waiting",
    evidence: {
      waitKind: "human",
      waitFor: "a reply",
      reason: "waiting for the user",
      reference: `ref-${waitID}`,
      waitID,
      ...(waitUntil === undefined ? {} : { waitUntil }),
    },
  })
  if (!reported.ok) throw new Error(`${reported.code}: ${reported.detail}`)
  return reported.value.task
}

function clearWait(
  ledger: WatchLedger,
  task: WatchTaskRecord,
  waitID: string,
  reportID: string,
): WatchTaskRecord {
  const cleared = ledger.report({
    taskId: task.taskID,
    callerSessionId: "ses_a",
    expectedVersion: task.version,
    reportId: reportID,
    kind: "progress",
    evidence: {
      summary: "reply arrived",
      reference: "ref-clear",
      clearsWaitID: waitID,
      clearEvidence: "the user replied",
    },
  })
  if (!cleared.ok) throw new Error(`${cleared.code}: ${cleared.detail}`)
  return cleared.value.task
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
          hostInboxOrdinal: 8,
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
          hostInboxOrdinal: 8,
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

function downgradeToSchema12(path: string): void {
  const raw = new Database(path)
  raw.run("ALTER TABLE watch_recovery_challenges DROP COLUMN host_inbox_ordinal")
  raw.run("ALTER TABLE watch_recovery_audit DROP COLUMN host_inbox_ordinal")
  raw.run("ALTER TABLE watch_delegated_recovery_challenges DROP COLUMN host_inbox_ordinal")
  raw.run("ALTER TABLE watch_parent_cascade_challenges DROP COLUMN host_inbox_ordinal")
  for (const table of ["watch_delegated_recovery_audit", "watch_parent_cascade_audit"]) {
    for (const column of [
      "host_inbox_ordinal",
      "host_inbox_coverage",
      "host_inbox_frontier",
      "host_revision",
      "host_incarnation",
      "host_boot_id",
      "host_contract_version",
    ]) {
      raw.run(`ALTER TABLE ${table} DROP COLUMN ${column}`)
    }
  }
  raw.run("UPDATE meta SET value = '12' WHERE key = 'schema_version'")
  raw.close()
  const anchorPath = join(dirname(path), "watch-ledger.identity.json")
  const anchor = JSON.parse(readFileSync(anchorPath, "utf8")) as Record<string, unknown>
  writeFileSync(anchorPath, `${JSON.stringify({ ...anchor, schemaVersion: 12 })}\n`, { mode: 0o600 })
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
    for (const table of [
      "watch_parent_cascade_audit_children",
      "watch_parent_cascade_audit",
      "watch_parent_cascade_grants",
      "watch_parent_cascade_children",
      "watch_parent_cascade_challenges",
      "watch_delegated_recovery_audit",
      "watch_delegated_recovery_challenges",
      "watch_recovery_audit",
      "watch_recovery_challenges",
    ]) {
      raw.run(`DROP TABLE IF EXISTS ${table}`)
    }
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

  test("ordinary resume requires a host fence and a valid paused same-owner path", () => {
    const clock = { value: 1_000 }
    const ledger = open(clock)
    try {
      const task = seed(ledger, clock)
      quiesce(ledger, task, clock)
      expect(
        prepare(ledger, task, "alert", clock, { intent: "resume-monitoring" }),
      ).toMatchObject({ ok: false, code: "invalid_input" })
      // A cross-owner resume of an active task keeps the existing baseline
      // rules; it is not restricted by the same-owner paused rule.
      expect(
        prepare(ledger, task, "alert", clock, {
          intent: "resume-monitoring",
          hostContractVersion: 1,
          hostBootID: "boot-1",
          hostIncarnation: "inc-1",
          hostRevision: 1,
          hostInboxFrontier: 1,
          hostInboxOrdinal: 8,
          hostInboxCoverage: "exact",
        }),
      ).toMatchObject({ ok: true })
      expect(
        prepare(ledger, task, "alert", clock, {
          intent: "resume-monitoring",
          newOwnerActivation: OWNER,
          hostContractVersion: 1,
          hostBootID: "boot-1",
          hostIncarnation: "inc-1",
          hostRevision: 1,
          hostInboxFrontier: 1,
          hostInboxOrdinal: 8,
          hostInboxCoverage: "exact",
        }),
      ).toMatchObject({ ok: false, code: "invalid_transition" })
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
        inboxOrdinal: 8,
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
      expect(changedIntent).toMatchObject({ ok: false, code: "grant_expired" })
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

  test("limited recovery persists the ordinal across reopen and refuses an ordinal-only change", () => {
    const clock = { value: 1_000 }
    const first = open(clock)
    const path = first.path
    let task: WatchTaskRecord
    try {
      task = seed(first, clock, "limited-correction")
      quiesce(first, task, clock)
    } finally {
      first.close()
    }

    const preparing = open(clock, path)
    let prepared: Awaited<ReturnType<WatchLedger["prepareRecovery"]>>
    try {
      prepared = prepare(preparing, task, "limited-correction", clock, { hostInboxOrdinal: 8 })
      expect(prepared).toMatchObject({ ok: true })
    } finally {
      preparing.close()
    }
    if (!prepared.ok) throw new Error(`${prepared.code}: ${prepared.detail}`)
    expect(prepared.value.hostFence).toMatchObject({ inboxFrontier: 1, inboxOrdinal: 8 })
    const challengeID = prepared.value.challenge

    const confirming = open(clock, path)
    try {
      clock.value += 1
      const beforeTask = confirming.show({ taskID: task.taskID, sessionID: "ses_a" })
      const beforeGrant = confirming.correction(task.taskID)
      const refused = confirm(confirming, task, "limited-correction", prepared.value, clock, {
        hostInboxOrdinal: 9,
      })
      expect(refused).toMatchObject({ ok: false, code: "not_granted" })

      const raw = new Database(path)
      const challenge = raw
        .query("SELECT consumed_at, host_inbox_ordinal FROM watch_recovery_challenges WHERE challenge = ?")
        .get(challengeID) as { consumed_at: number | null; host_inbox_ordinal: number }
      raw.close()
      expect(challenge).toEqual({ consumed_at: null, host_inbox_ordinal: 8 })
      expect(confirming.show({ taskID: task.taskID, sessionID: "ses_a" })).toEqual(beforeTask)
      expect(confirming.correction(task.taskID)).toEqual(beforeGrant)

      clock.value += 1
      const confirmed = confirm(confirming, task, "limited-correction", prepared.value, clock)
      if (!confirmed.ok) throw new Error(`${confirmed.code}: ${confirmed.detail}`)
      expect(confirmed.value.audit.hostFence).toMatchObject({ inboxOrdinal: 8 })
      const auditDb = new Database(path)
      const audit = auditDb
        .query(
          "SELECT host_contract_version, host_boot_id, host_inbox_frontier, host_inbox_ordinal FROM watch_recovery_audit WHERE task_id = ?",
        )
        .get(task.taskID) as Record<string, unknown>
      auditDb.close()
      expect(audit).toEqual({
        host_contract_version: 1,
        host_boot_id: "boot-1",
        host_inbox_frontier: 1,
        host_inbox_ordinal: 8,
      })
    } finally {
      confirming.close()
    }

    const reopened = open(clock, path)
    try {
      expect(reopened.recoveryAudit(task.taskID)).toMatchObject({
        ok: true,
        value: { hostFence: { inboxOrdinal: 8, inboxFrontier: 1 } },
      })
    } finally {
      reopened.close()
    }
  })

  test("the ordinal is required, non-negative and safe, and alert recovery has none", () => {
    const clock = { value: 1_000 }
    const ledger = open(clock)
    try {
      const task = seed(ledger, clock)
      quiesce(ledger, task, clock)
      for (const value of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, undefined]) {
        expect(
          prepare(ledger, task, "limited-correction", clock, { hostInboxOrdinal: value }),
          String(value),
        ).toMatchObject({ ok: false, code: "invalid_input" })
      }
      expect(prepare(ledger, task, "limited-correction", clock, { hostInboxOrdinal: 0 })).toMatchObject({
        ok: true,
      })
      expect(prepare(ledger, task, "alert", clock, { hostInboxOrdinal: 8 })).toMatchObject({
        ok: false,
        code: "invalid_input",
      })
      expect(prepare(ledger, task, "alert", clock, { hostInboxCoverage: "exact" })).toMatchObject({
        ok: false,
        code: "invalid_input",
      })
    } finally {
      ledger.close()
    }
  })

  test("schema 12 migrates to 13 additively and keeps task/grant/stop/audit history", () => {
    const clock = { value: 1_000 }
    const ledger = open(clock)
    const path = ledger.path
    let taskID = ""
    let termsDigest = ""
    try {
      const task = seed(ledger, clock, "limited-correction")
      taskID = task.taskID
      quiesce(ledger, task, clock)
      const prepared = prepare(ledger, task, "limited-correction", clock, { hostInboxOrdinal: 8 })
      if (!prepared.ok) throw new Error(`${prepared.code}: ${prepared.detail}`)
      termsDigest = prepared.value.termsDigest
      clock.value += 1
      const confirmed = confirm(ledger, task, "limited-correction", prepared.value, clock)
      if (!confirmed.ok) throw new Error(`${confirmed.code}: ${confirmed.detail}`)
    } finally {
      ledger.close()
    }

    downgradeToSchema12(path)
    const reopened = open(clock, path)
    try {
      expect(reopened.show({ taskID, sessionID: "ses_a" })).toMatchObject({
        ok: true,
        value: { ownerActivation: NEW_OWNER, generation: 2, attemptsUsed: 0 },
      })
      expect(reopened.correction(taskID)).toMatchObject({
        ok: true,
        value: { grant: { state: "granted", generation: 2 } },
      })
      expect(reopened.executorStopState({ taskID, generation: 1, ownerActivation: OWNER })).toMatchObject({
        ok: true,
        value: { state: "quiesced" },
      })
      expect(reopened.recoveryAudit(taskID)).toMatchObject({
        ok: true,
        value: {
          termsDigest,
          hostFence: {
            contractVersion: 1,
            bootID: "boot-1",
            incarnation: "inc-1",
            revision: 1,
            inboxFrontier: 1,
            inboxOrdinal: null,
            inboxCoverage: "exact",
          },
        },
      })
      const inspect = new Database(path)
      const version = inspect.query("SELECT value FROM meta WHERE key = 'schema_version'").get() as {
        value: string
      }
      const columns = (
        inspect.query("PRAGMA table_info(watch_recovery_audit)").all() as Array<{ name: string }>
      ).map((row) => row.name)
      inspect.close()
      expect(version.value).toBe("13")
      expect(columns).toContain("host_inbox_ordinal")
    } finally {
      reopened.close()
    }

    const again = open(clock, path)
    try {
      expect(again.recoveryAudit(taskID)).toMatchObject({
        ok: true,
        value: { hostFence: { inboxOrdinal: null } },
      })
    } finally {
      again.close()
    }
  })

  test("a schema-12 limited challenge without an ordinal is refused and can be reviewed again", () => {
    const clock = { value: 1_000 }
    const first = open(clock)
    const path = first.path
    let taskID = ""
    let oldChallenge = ""
    try {
      const task = seed(first, clock, "limited-correction")
      taskID = task.taskID
      quiesce(first, task, clock)
      const prepared = prepare(first, task, "limited-correction", clock, { hostInboxOrdinal: 8 })
      if (!prepared.ok) throw new Error(`${prepared.code}: ${prepared.detail}`)
      oldChallenge = prepared.value.challenge
    } finally {
      first.close()
    }

    downgradeToSchema12(path)
    const reopened = open(clock, path)
    try {
      const shown = reopened.show({ taskID, sessionID: "ses_a" })
      if (!shown.ok || shown.value === null) throw new Error("task missing")
      const task = shown.value
      const before = reopened.show({ taskID, sessionID: "ses_a" })
      const beforeGrant = reopened.correction(taskID)
      clock.value += 1
      const refused = reopened.confirmRecovery({
        challenge: oldChallenge,
        taskId: taskID,
        callerSessionId: "ses_a",
        oldOwnerActivation: OWNER,
        oldGeneration: task.generation,
        expectedVersion: task.version,
        newOwnerActivation: NEW_OWNER,
        targetSessionId: task.targetSessionID,
        directory: DIRECTORY,
        peerScope: SCOPE,
        mode: "limited-correction",
        intent: "transfer-only",
        deployment: "single-host-same-location",
        termsDigest: "stale-legacy-digest",
        hostContractVersion: 1,
        hostBootID: "boot-1",
        hostIncarnation: "inc-1",
        hostRevision: 1,
        hostInboxFrontier: 1,
        hostInboxOrdinal: 8,
        hostInboxCoverage: "exact",
        at: clock.value,
      })
      // Fails at the stored-fence check, before terms or any mutation.
      expect(refused).toMatchObject({ ok: false, code: "not_granted" })
      const inspect = new Database(path)
      const row = inspect
        .query("SELECT consumed_at, host_inbox_ordinal FROM watch_recovery_challenges WHERE challenge = ?")
        .get(oldChallenge) as { consumed_at: number | null; host_inbox_ordinal: number | null }
      inspect.close()
      expect(row).toEqual({ consumed_at: null, host_inbox_ordinal: null })
      expect(reopened.show({ taskID, sessionID: "ses_a" })).toEqual(before)
      expect(reopened.correction(taskID)).toEqual(beforeGrant)

      const prepared = prepare(reopened, task, "limited-correction", clock, { hostInboxOrdinal: 8 })
      if (!prepared.ok) throw new Error(`${prepared.code}: ${prepared.detail}`)
      const supersededDb = new Database(path)
      const superseded = supersededDb
        .query("SELECT consumed_at FROM watch_recovery_challenges WHERE challenge = ?")
        .get(oldChallenge) as { consumed_at: number | null }
      supersededDb.close()
      expect(superseded.consumed_at).not.toBeNull()
      clock.value += 1
      const confirmed = confirm(reopened, task, "limited-correction", prepared.value, clock)
      expect(confirmed.ok).toBe(true)
    } finally {
      reopened.close()
    }
  })

  test("a schema-12 alert challenge keeps its digest and still confirms after 12→13", () => {
    const clock = { value: 1_000 }
    const first = open(clock)
    const path = first.path
    let prepared: { challenge: string; termsDigest: string; expectedTaskVersion: number }
    let task: WatchTaskRecord
    try {
      task = seed(first, clock)
      quiesce(first, task, clock)
      const alert = prepare(first, task, "alert", clock)
      if (!alert.ok) throw new Error(`${alert.code}: ${alert.detail}`)
      prepared = alert.value
    } finally {
      first.close()
    }

    downgradeToSchema12(path)
    const reopened = open(clock, path)
    try {
      expect(reopened.recoveryChallenge(task.taskID)).toMatchObject({
        ok: true,
        value: { hostFence: null, termsDigest: prepared.termsDigest },
      })
      clock.value += 1
      const confirmed = confirm(reopened, task, "alert", prepared, clock)
      if (!confirmed.ok) throw new Error(`${confirmed.code}: ${confirmed.detail}`)
      expect(confirmed.value.audit.hostFence).toBeNull()
    } finally {
      reopened.close()
    }
  })

  test("the 12→13 migration refuses a changed identity, rolls back a failed ALTER and never downgrades", () => {
    const clock = { value: 1_000 }
    const ledger = open(clock)
    const path = ledger.path
    let ledgerID = ""
    try {
      ledgerID = ledger.ledgerId
      seed(ledger, clock)
    } finally {
      ledger.close()
    }

    downgradeToSchema12(path)
    const wrong = new Database(path)
    expect(() =>
      migrateSchema12To13(wrong, {
        ledgerId: "foreign-ledger",
        canonicalPath: path,
        protocolVersion: 1,
      }),
    ).toThrow()
    const afterWrong = wrong.query("SELECT value FROM meta WHERE key = 'schema_version'").get() as {
      value: string
    }
    const wrongColumns = (
      wrong.query("PRAGMA table_info(watch_recovery_challenges)").all() as Array<{ name: string }>
    ).map((row) => row.name)
    wrong.close()
    expect(afterWrong.value).toBe("12")
    expect(wrongColumns).not.toContain("host_inbox_ordinal")

    // A partially applied external ALTER makes the last step fail. The whole
    // immediate transaction must roll back, not leave half of schema 13.
    const partial = new Database(path)
    partial.run("ALTER TABLE watch_parent_cascade_audit ADD COLUMN host_inbox_coverage TEXT")
    partial.close()
    const failed = openWatchLedger({ path, busyTimeoutMs: 2_000, openAttempts: 1, now: () => clock.value })
    expect(failed.ok).toBe(false)
    const rolledBack = new Database(path)
    const afterFailure = rolledBack.query("SELECT value FROM meta WHERE key = 'schema_version'").get() as {
      value: string
    }
    const challengeColumns = (
      rolledBack.query("PRAGMA table_info(watch_recovery_challenges)").all() as Array<{ name: string }>
    ).map((row) => row.name)
    rolledBack.close()
    expect(afterFailure.value).toBe("12")
    expect(challengeColumns).not.toContain("host_inbox_ordinal")

    const migrated = new Database(path)
    expect(() =>
      migrateSchema12To13(migrated, {
        ledgerId: ledgerID,
        canonicalPath: path,
        protocolVersion: 1,
      }),
    ).toThrow()
    // The pre-added external column still blocks the fixed migration; remove it
    // and prove the same call then completes exactly once.
    migrated.run("ALTER TABLE watch_parent_cascade_audit DROP COLUMN host_inbox_coverage")
    migrateSchema12To13(migrated, { ledgerId: ledgerID, canonicalPath: path, protocolVersion: 1 })
    const version = migrated.query("SELECT value FROM meta WHERE key = 'schema_version'").get() as {
      value: string
    }
    expect(version.value).toBe("13")
    // Calling older/newer migrations on a 13 database never downgrades.
    expect(() =>
      migrateSchema11To12(migrated, { ledgerId: ledgerID, canonicalPath: path, protocolVersion: 1 }),
    ).not.toThrow()
    expect(() =>
      migrateSchema12To13(migrated, { ledgerId: ledgerID, canonicalPath: path, protocolVersion: 1 }),
    ).not.toThrow()
    const still = migrated.query("SELECT value FROM meta WHERE key = 'schema_version'").get() as {
      value: string
    }
    migrated.close()
    expect(still.value).toBe("13")
  })

  test("a future schema is refused before any mutation", () => {
    const clock = { value: 1_000 }
    const ledger = open(clock)
    const path = ledger.path
    try {
      seed(ledger, clock)
    } finally {
      ledger.close()
    }
    downgradeToSchema12(path)
    const raw = new Database(path)
    raw.run("UPDATE meta SET value = '14' WHERE key = 'schema_version'")
    raw.close()
    const refused = openWatchLedger({ path, busyTimeoutMs: 2_000, openAttempts: 1, now: () => clock.value })
    expect(refused).toMatchObject({ ok: false, code: "unsupported_schema" })
    const inspect = new Database(path)
    const version = inspect.query("SELECT value FROM meta WHERE key = 'schema_version'").get() as {
      value: string
    }
    const columns = (
      inspect.query("PRAGMA table_info(watch_recovery_challenges)").all() as Array<{ name: string }>
    ).map((row) => row.name)
    inspect.close()
    expect(version.value).toBe("14")
    expect(columns).not.toContain("host_inbox_ordinal")
  })

  test("same-activation paused resume activates the new generation and refuses a changed fence", () => {
    const clock = { value: 1_000 }
    const ledger = open(clock)
    try {
      const task = seed(ledger, clock)
      const paused = ledger.control({
        taskId: task.taskID,
        callerSessionId: "ses_a",
        expectedVersion: task.version,
        operation: "pause",
      })
      if (!paused.ok) throw new Error(`${paused.code}: ${paused.detail}`)
      quiesce(ledger, paused.value.task, clock)
      const host = {
        intent: "resume-monitoring",
        newOwnerActivation: OWNER,
        hostContractVersion: 1,
        hostBootID: "boot-1",
        hostIncarnation: "inc-1",
        hostRevision: 1,
        hostInboxFrontier: 1,
        hostInboxOrdinal: 8,
        hostInboxCoverage: "exact",
      }
      const prepared = prepare(ledger, paused.value.task, "alert", clock, host)
      if (!prepared.ok) throw new Error(`${prepared.code}: ${prepared.detail}`)
      expect(prepared.value).toMatchObject({
        intent: "resume-monitoring",
        mode: "alert",
        hostFence: { inboxOrdinal: 8 },
      })
      const rawBeforeDb = new Database(ledger.path)
      const rawBefore = rawBeforeDb
        .query("SELECT attempts_used, created_at FROM watch_tasks WHERE task_id = ?")
        .get(task.taskID) as { attempts_used: number; created_at: number }
      rawBeforeDb.close()
      const before = ledger.show({ taskID: task.taskID, sessionID: "ses_a" })
      clock.value += 1
      const changed = confirm(ledger, paused.value.task, "alert", prepared.value, clock, {
        ...host,
        hostInboxOrdinal: 9,
      })
      expect(changed).toMatchObject({ ok: false, code: "not_granted" })
      const raw = new Database(ledger.path)
      const row = raw
        .query("SELECT consumed_at FROM watch_recovery_challenges WHERE challenge = ?")
        .get(prepared.value.challenge) as { consumed_at: number | null }
      raw.close()
      expect(row.consumed_at).toBeNull()
      expect(ledger.show({ taskID: task.taskID, sessionID: "ses_a" })).toEqual(before)

      clock.value += 1
      const confirmed = confirm(ledger, paused.value.task, "alert", prepared.value, clock, host)
      if (!confirmed.ok) throw new Error(`${confirmed.code}: ${confirmed.detail}`)
      expect(confirmed.value.task).toMatchObject({
        taskID: task.taskID,
        watchState: "active",
        ownerActivation: OWNER,
        generation: paused.value.task.generation + 1,
        attemptsUsed: 0,
        mode: "alert",
      })
      expect(confirmed.value.audit).toMatchObject({
        intent: "resume-monitoring",
        oldOwnerActivation: OWNER,
        newOwnerActivation: OWNER,
        oldGeneration: paused.value.task.generation,
        newGeneration: paused.value.task.generation + 1,
        hostFence: { inboxOrdinal: 8 },
      })
      expect(
        ledger.executorStopState({
          taskID: task.taskID,
          generation: paused.value.task.generation,
          ownerActivation: OWNER,
        }),
      ).toMatchObject({ ok: true, value: { state: "quiesced" } })
      const rawAfterDb = new Database(ledger.path)
      const rawAfter = rawAfterDb
        .query("SELECT attempts_used, created_at FROM watch_tasks WHERE task_id = ?")
        .get(task.taskID) as { attempts_used: number; created_at: number }
      rawAfterDb.close()
      expect(rawAfter).toEqual(rawBefore)
    } finally {
      ledger.close()
    }
  })

  test("cross-owner active resume keeps the active state and changes owner/generation only", () => {
    const clock = { value: 1_000 }
    const ledger = open(clock)
    try {
      const task = seed(ledger, clock)
      quiesce(ledger, task, clock)
      const host = {
        intent: "resume-monitoring",
        hostContractVersion: 1,
        hostBootID: "boot-1",
        hostIncarnation: "inc-1",
        hostRevision: 1,
        hostInboxFrontier: 1,
        hostInboxOrdinal: 8,
        hostInboxCoverage: "exact",
      }
      const prepared = prepare(ledger, task, "alert", clock, host)
      if (!prepared.ok) throw new Error(`${prepared.code}: ${prepared.detail}`)
      clock.value += 1
      const confirmed = confirm(ledger, task, "alert", prepared.value, clock, host)
      if (!confirmed.ok) throw new Error(`${confirmed.code}: ${confirmed.detail}`)
      expect(confirmed.value.task).toMatchObject({
        watchState: "active",
        ownerActivation: NEW_OWNER,
        generation: task.generation + 1,
        attemptsUsed: 0,
      })
      expect(confirmed.value.audit.intent).toBe("resume-monitoring")
      expect(confirmed.value.audit.newGeneration).toBe(task.generation + 1)
    } finally {
      ledger.close()
    }
  })

  test("limited resume signs a new-generation grant; alert resume only revokes", () => {
    const clock = { value: 1_000 }
    const limited = open(clock)
    try {
      const task = seed(limited, clock, "limited-correction")
      const old = limited.correction(task.taskID)
      if (!old.ok || old.value.grant === null) throw new Error("old grant missing")
      const paused = limited.control({
        taskId: task.taskID,
        callerSessionId: "ses_a",
        expectedVersion: task.version,
        operation: "pause",
      })
      if (!paused.ok) throw new Error(`${paused.code}: ${paused.detail}`)
      quiesce(limited, paused.value.task, clock)
      const host = {
        intent: "resume-monitoring",
        deployment: "single-host-same-location",
        newOwnerActivation: OWNER,
        hostContractVersion: 1,
        hostBootID: "boot-1",
        hostIncarnation: "inc-1",
        hostRevision: 1,
        hostInboxFrontier: 1,
        hostInboxOrdinal: 8,
        hostInboxCoverage: "exact",
      }
      const prepared = prepare(limited, paused.value.task, "limited-correction", clock, host)
      if (!prepared.ok) throw new Error(`${prepared.code}: ${prepared.detail}`)
      clock.value += 1
      const confirmed = confirm(limited, paused.value.task, "limited-correction", prepared.value, clock, host)
      if (!confirmed.ok) throw new Error(`${confirmed.code}: ${confirmed.detail}`)
      expect(confirmed.value.task).toMatchObject({
        watchState: "active",
        ownerActivation: OWNER,
        generation: paused.value.task.generation + 1,
        attemptsUsed: 0,
        mode: "limited-correction",
      })
      const grant = limited.correction(task.taskID)
      if (!grant.ok || grant.value.grant === null) throw new Error("new grant missing")
      expect(grant.value.grant).toMatchObject({
        state: "granted",
        generation: paused.value.task.generation + 1,
        confirmationID: confirmed.value.audit.challengeRef,
      })
      expect(grant.value.grant.grantID).not.toBe(old.value.grant.grantID)
      expect(confirmed.value.audit.oldGrantID).toBe(old.value.grant.grantID)
      expect(confirmed.value.audit.newGrantID).toBe(grant.value.grant.grantID)
    } finally {
      limited.close()
    }

    const alert = open({ value: 1_000 })
    try {
      const task = seed(alert, { value: 1_000 }, "limited-correction")
      const old = alert.correction(task.taskID)
      if (!old.ok || old.value.grant === null) throw new Error("old grant missing")
      const paused = alert.control({
        taskId: task.taskID,
        callerSessionId: "ses_a",
        expectedVersion: task.version,
        operation: "pause",
      })
      if (!paused.ok) throw new Error(`${paused.code}: ${paused.detail}`)
      quiesce(alert, paused.value.task, { value: 1_000 })
      const host = {
        intent: "resume-monitoring",
        newOwnerActivation: OWNER,
        hostContractVersion: 1,
        hostBootID: "boot-1",
        hostIncarnation: "inc-1",
        hostRevision: 1,
        hostInboxFrontier: 1,
        hostInboxOrdinal: 8,
        hostInboxCoverage: "exact",
      }
      const prepared = prepare(alert, paused.value.task, "alert", { value: 1_000 }, host)
      if (!prepared.ok) throw new Error(`${prepared.code}: ${prepared.detail}`)
      const confirmed = confirm(alert, paused.value.task, "alert", prepared.value, { value: 1_000 }, host)
      if (!confirmed.ok) throw new Error(`${confirmed.code}: ${confirmed.detail}`)
      expect(confirmed.value.audit.newGrantID).toBeNull()
      expect(alert.correction(task.taskID)).toMatchObject({
        ok: true,
        value: { grant: { state: "revoked" } },
      })
    } finally {
      alert.close()
    }
  })

  test("resume refuses a missing/stopping stop and a second confirmation", () => {
    const clock = { value: 1_000 }
    const ledger = open(clock)
    try {
      const task = seed(ledger, clock)
      const paused = ledger.control({
        taskId: task.taskID,
        callerSessionId: "ses_a",
        expectedVersion: task.version,
        operation: "pause",
      })
      if (!paused.ok) throw new Error(`${paused.code}: ${paused.detail}`)
      const host = {
        intent: "resume-monitoring",
        newOwnerActivation: OWNER,
        hostContractVersion: 1,
        hostBootID: "boot-1",
        hostIncarnation: "inc-1",
        hostRevision: 1,
        hostInboxFrontier: 1,
        hostInboxOrdinal: 8,
        hostInboxCoverage: "exact",
      }
      expect(prepare(ledger, paused.value.task, "alert", clock, host)).toMatchObject({
        ok: false,
        code: "not_claimable",
      })
      ledger.beginExecutorStop({
        tasks: [
          {
            taskID: task.taskID,
            generation: paused.value.task.generation,
            ownerActivation: OWNER,
          },
        ],
        at: clock.value,
        inFlightAtStop: 0,
      })
      expect(prepare(ledger, paused.value.task, "alert", clock, host)).toMatchObject({
        ok: false,
        code: "not_claimable",
      })
      quiesce(ledger, paused.value.task, clock)
      const prepared = prepare(ledger, paused.value.task, "alert", clock, host)
      if (!prepared.ok) throw new Error(`${prepared.code}: ${prepared.detail}`)
      clock.value += 1
      expect(confirm(ledger, paused.value.task, "alert", prepared.value, clock, host).ok).toBe(true)
      clock.value += 1
      expect(confirm(ledger, paused.value.task, "alert", prepared.value, clock, host)).toMatchObject({
        ok: false,
        code: "grant_expired",
      })
    } finally {
      ledger.close()
    }
  })

  test("cross-owner paused resume and an explicit alert→limited resume both activate once", () => {
    const clock = { value: 1_000 }
    const ledger = open(clock)
    try {
      const task = seed(ledger, clock)
      const paused = ledger.control({
        taskId: task.taskID,
        callerSessionId: "ses_a",
        expectedVersion: task.version,
        operation: "pause",
      })
      if (!paused.ok) throw new Error(`${paused.code}: ${paused.detail}`)
      quiesce(ledger, paused.value.task, clock)
      const host = {
        intent: "resume-monitoring",
        hostContractVersion: 1,
        hostBootID: "boot-1",
        hostIncarnation: "inc-1",
        hostRevision: 1,
        hostInboxFrontier: 1,
        hostInboxOrdinal: 8,
        hostInboxCoverage: "exact",
      }
      const prepared = prepare(ledger, paused.value.task, "alert", clock, host)
      if (!prepared.ok) throw new Error(`${prepared.code}: ${prepared.detail}`)
      clock.value += 1
      const confirmed = confirm(ledger, paused.value.task, "alert", prepared.value, clock, host)
      if (!confirmed.ok) throw new Error(`${confirmed.code}: ${confirmed.detail}`)
      expect(confirmed.value.task).toMatchObject({
        watchState: "active",
        ownerActivation: NEW_OWNER,
        generation: paused.value.task.generation + 1,
      })
    } finally {
      ledger.close()
    }

    const limitedClock = { value: 1_000 }
    const limited = open(limitedClock)
    try {
      const task = seed(limited, limitedClock)
      const paused = limited.control({
        taskId: task.taskID,
        callerSessionId: "ses_a",
        expectedVersion: task.version,
        operation: "pause",
      })
      if (!paused.ok) throw new Error(`${paused.code}: ${paused.detail}`)
      quiesce(limited, paused.value.task, limitedClock)
      const host = {
        intent: "resume-monitoring",
        deployment: "single-host-same-location",
        newOwnerActivation: OWNER,
        hostContractVersion: 1,
        hostBootID: "boot-1",
        hostIncarnation: "inc-1",
        hostRevision: 1,
        hostInboxFrontier: 1,
        hostInboxOrdinal: 8,
        hostInboxCoverage: "exact",
      }
      const prepared = prepare(limited, paused.value.task, "limited-correction", limitedClock, host)
      if (!prepared.ok) throw new Error(`${prepared.code}: ${prepared.detail}`)
      limitedClock.value += 1
      const confirmed = confirm(
        limited,
        paused.value.task,
        "limited-correction",
        prepared.value,
        limitedClock,
        host,
      )
      if (!confirmed.ok) throw new Error(`${confirmed.code}: ${confirmed.detail}`)
      expect(confirmed.value.task).toMatchObject({
        watchState: "active",
        ownerActivation: OWNER,
        generation: paused.value.task.generation + 1,
        mode: "limited-correction",
      })
      const grant = limited.correction(task.taskID)
      if (!grant.ok || grant.value.grant === null) throw new Error("new grant missing")
      expect(grant.value.grant).toMatchObject({
        state: "granted",
        generation: paused.value.task.generation + 1,
        confirmationID: confirmed.value.audit.challengeRef,
      })
    } finally {
      limited.close()
    }
  })

  test("resume refuses an uncleared reported wait and succeeds only after its matching clear", () => {
    const clock = { value: 1_000 }
    const ledger = open(clock)
    try {
      let task = seed(ledger, clock)
      task = reportWait(ledger, task, "wait-1", "wait-report-1")
      const paused = ledger.control({
        taskId: task.taskID,
        callerSessionId: "ses_a",
        expectedVersion: task.version,
        operation: "pause",
      })
      if (!paused.ok) throw new Error(`${paused.code}: ${paused.detail}`)
      quiesce(ledger, paused.value.task, clock)
      const host = {
        intent: "resume-monitoring",
        newOwnerActivation: OWNER,
        hostContractVersion: 1,
        hostBootID: "boot-1",
        hostIncarnation: "inc-1",
        hostRevision: 1,
        hostInboxFrontier: 1,
        hostInboxOrdinal: 8,
        hostInboxCoverage: "exact",
      }
      expect(prepare(ledger, paused.value.task, "alert", clock, host)).toMatchObject({
        ok: false,
        code: "invalid_transition",
      })
      expect(ledger.show({ taskID: task.taskID, sessionID: "ses_a" })).toMatchObject({
        ok: true,
        value: { watchState: "paused", version: paused.value.task.version },
      })

      // A later report reports the same wait as expired, but it stays open.
      task = reportWait(ledger, paused.value.task, "wait-1", "wait-report-expired", 1)
      expect(prepare(ledger, task, "alert", clock, host)).toMatchObject({
        ok: false,
        code: "invalid_transition",
      })

      task = clearWait(ledger, task, "wait-1", "wait-clear-1")
      const prepared = prepare(ledger, task, "alert", clock, host)
      if (!prepared.ok) throw new Error(`${prepared.code}: ${prepared.detail}`)
      clock.value += 1
      const confirmed = confirm(ledger, task, "alert", prepared.value, clock, host)
      if (!confirmed.ok) throw new Error(`${confirmed.code}: ${confirmed.detail}`)
      expect(confirmed.value.task).toMatchObject({
        watchState: "active",
        ownerActivation: OWNER,
        generation: task.generation + 1,
      })
      expect(ledger.recoveryAudit(task.taskID)).toMatchObject({
        ok: true,
        value: { intent: "resume-monitoring" },
      })
    } finally {
      ledger.close()
    }
  })

  test("a wait reported after resume prepare changes the version and blocks confirm without consuming", () => {
    const clock = { value: 1_000 }
    const ledger = open(clock)
    try {
      const task = seed(ledger, clock)
      const paused = ledger.control({
        taskId: task.taskID,
        callerSessionId: "ses_a",
        expectedVersion: task.version,
        operation: "pause",
      })
      if (!paused.ok) throw new Error(`${paused.code}: ${paused.detail}`)
      quiesce(ledger, paused.value.task, clock)
      const host = {
        intent: "resume-monitoring",
        newOwnerActivation: OWNER,
        hostContractVersion: 1,
        hostBootID: "boot-1",
        hostIncarnation: "inc-1",
        hostRevision: 1,
        hostInboxFrontier: 1,
        hostInboxOrdinal: 8,
        hostInboxCoverage: "exact",
      }
      const prepared = prepare(ledger, paused.value.task, "alert", clock, host)
      if (!prepared.ok) throw new Error(`${prepared.code}: ${prepared.detail}`)
      const changed = reportWait(ledger, paused.value.task, "wait-after-prepare", "wait-after-prepare")
      const refused = confirm(ledger, changed, "alert", prepared.value, clock, host)
      expect(refused).toMatchObject({ ok: false, code: "stale_version" })
      const raw = new Database(ledger.path)
      const row = raw
        .query("SELECT consumed_at FROM watch_recovery_challenges WHERE challenge = ?")
        .get(prepared.value.challenge) as { consumed_at: number | null }
      raw.close()
      expect(row.consumed_at).toBeNull()
      expect(ledger.show({ taskID: task.taskID, sessionID: "ses_a" })).toMatchObject({
        ok: true,
        value: { watchState: "paused", version: changed.version },
      })
    } finally {
      ledger.close()
    }
  })

  test("resume keeps three spent attempts and their episode/timing rows", () => {
    const clock = { value: 1_000 }
    const ledger = open(clock)
    try {
      let task = seed(ledger, clock, "limited-correction")
      const policy = { observationMs: 10, windowMs: 10_000 }
      for (let index = 1; index <= 3; index += 1) {
        const reserved = ledger.reserveCorrection({
          taskId: task.taskID,
          callerSessionId: "ses_a",
          ownerActivation: OWNER,
          expectedVersion: task.version,
          generation: task.generation,
          reservationId: `resume-budget-${index}`,
          at: clock.value,
          policy,
        })
        if (!reserved.ok) throw new Error(`${reserved.code}: ${reserved.detail}`)
        task = reserved.value.task
        const aborted = ledger.abortCorrection({
          taskId: task.taskID,
          reservationId: `resume-budget-${index}`,
          ownerActivation: OWNER,
          expectedVersion: task.version,
          generation: task.generation,
          at: clock.value,
        })
        if (!aborted.ok) throw new Error(`${aborted.code}: ${aborted.detail}`)
        clock.value += policy.observationMs + 1
      }
      expect(task.attemptsUsed).toBe(3)
      const before = ledger.correction(task.taskID)
      if (!before.ok) throw new Error(`${before.code}: ${before.detail}`)
      const attemptsBefore = before.value.attempts

      const paused = ledger.control({
        taskId: task.taskID,
        callerSessionId: "ses_a",
        expectedVersion: task.version,
        operation: "pause",
      })
      if (!paused.ok) throw new Error(`${paused.code}: ${paused.detail}`)
      quiesce(ledger, paused.value.task, clock)
      const host = {
        intent: "resume-monitoring",
        deployment: "single-host-same-location",
        newOwnerActivation: OWNER,
        hostContractVersion: 1,
        hostBootID: "boot-1",
        hostIncarnation: "inc-1",
        hostRevision: 1,
        hostInboxFrontier: 1,
        hostInboxOrdinal: 8,
        hostInboxCoverage: "exact",
      }
      const prepared = prepare(ledger, paused.value.task, "limited-correction", clock, host)
      if (!prepared.ok) throw new Error(`${prepared.code}: ${prepared.detail}`)
      clock.value += 1
      const confirmed = confirm(ledger, paused.value.task, "limited-correction", prepared.value, clock, host)
      if (!confirmed.ok) throw new Error(`${confirmed.code}: ${confirmed.detail}`)
      expect(confirmed.value.task.attemptsUsed).toBe(3)
      const after = ledger.correction(task.taskID)
      if (!after.ok) throw new Error(`${after.code}: ${after.detail}`)
      expect(after.value.attempts).toEqual(attemptsBefore)
      const fourth = ledger.reserveCorrection({
        taskId: task.taskID,
        callerSessionId: "ses_a",
        ownerActivation: OWNER,
        expectedVersion: confirmed.value.task.version,
        generation: confirmed.value.task.generation,
        reservationId: "resume-budget-4",
        at: clock.value + 1,
        policy,
      })
      expect(fourth).toMatchObject({ ok: false, code: "attempt_limit" })
    } finally {
      ledger.close()
    }
  })

})
