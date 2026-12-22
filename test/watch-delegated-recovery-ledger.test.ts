/**
 * Delegated recovery ledger: parent cascade and child same-task rebind.
 * Real SQLite; no RPC/model surface is involved.
 */

import { afterEach, describe, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import { WATCH_CORRECTION_TERMS, type WatchTaskRecord } from "../src/domain/watch.ts"
import { correctionTermsDigestFor } from "../src/watch/correction-terms.ts"
import { DELEGATED_RECOVERY_DDL_V13 } from "../src/watch/ledger-delegated-recovery.ts"
import { migrateSchema13To14, openWatchLedger, type WatchLedger } from "../src/watch/ledger.ts"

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
const describeLedger = safeRuntime ? describe : describe.skip

const scratch: string[] = []
afterEach(() => {
  for (const directory of scratch.splice(0)) rmSync(directory, { recursive: true, force: true })
})

const PARENT = "ses_parent"
const CHILD_A = "ses_child-a"
const CHILD_B = "ses_child-b"
const DIRECTORY = "/tmp/opencode/delegated-recovery"
const SCOPE = "project-a"
const OLD_OWNER = "act-old"
const NEW_OWNER = "act-new"

function open(clock: { value: number }, path?: string): WatchLedger {
  let file = path
  if (file === undefined) {
    const directory = mkdtempSync(join(tmpdir(), "session-peers-delegated-recovery-"))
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

function enrollParent(
  ledger: WatchLedger,
  clock: { value: number },
  requestId = "delegated-recovery-parent",
): WatchTaskRecord {
  const enrolled = ledger.enroll({
    requestId,
    initiatorSessionId: PARENT,
    targetSessionId: PARENT,
    goal: "ship the parent task",
    mode: "alert",
    ownerActivation: OLD_OWNER,
  })
  if (!enrolled.ok) throw new Error(`${enrolled.code}: ${enrolled.detail}`)
  return enrolled.value.task
}

function grant(
  ledger: WatchLedger,
  parent: WatchTaskRecord,
  target: string,
  clock: { value: number },
  mode: "alert" | "limited-correction" = "limited-correction",
): { readonly grantID: string; readonly version: number } {
  const prepared = ledger.prepareDelegationGrant({
    taskId: parent.taskID,
    callerSessionId: PARENT,
    ownerActivation: OLD_OWNER,
    expectedVersion: parent.version,
    targetSessionId: target,
    mode,
    scopeDirectory: DIRECTORY,
    scopePeerScope: SCOPE,
    ...(mode === "limited-correction"
      ? { deployment: "single-host-same-location" as const }
      : {}),
    at: clock.value,
  })
  if (!prepared.ok) throw new Error(`${prepared.code}: ${prepared.detail}`)
  const confirmed = ledger.confirmDelegationGrant({
    challenge: prepared.value.challenge,
    taskId: parent.taskID,
    callerSessionId: PARENT,
    ownerActivation: OLD_OWNER,
    expectedVersion: prepared.value.expectedVersion,
    generation: prepared.value.generation,
    targetSessionId: prepared.value.targetSessionID,
    mode: prepared.value.mode,
    scopeDirectory: prepared.value.scopeDirectory,
    scopePeerScope: prepared.value.scopePeerScope,
    termsDigest: prepared.value.termsDigest,
    ...(prepared.value.deployment === undefined ? {} : { deployment: prepared.value.deployment }),
    at: clock.value + 1,
  })
  if (!confirmed.ok) throw new Error(`${confirmed.code}: ${confirmed.detail}`)
  return confirmed.value.grant
}

function enrollChild(
  ledger: WatchLedger,
  parent: WatchTaskRecord,
  source: { readonly grantID: string; readonly version: number },
  target: string,
  clock: { value: number },
  mode: "alert" | "limited-correction" = "limited-correction",
): WatchTaskRecord {
  const enrolled = ledger.delegatedEnroll({
    requestId: `delegated-recovery-child-${target}`,
    initiatorSessionId: PARENT,
    targetSessionId: target,
    parentTaskId: parent.taskID,
    goal: `deliver ${target}`,
    mode,
    ownerActivation: OLD_OWNER,
    expectedVersion: parent.version,
    grantId: source.grantID,
    grantVersion: source.version,
    verifiedParentId: PARENT,
    verifiedDirectory: DIRECTORY,
    verifiedScope: SCOPE,
    verifiedScopeSource: "recorded",
  })
  if (!enrolled.ok) throw new Error(`${enrolled.code}: ${enrolled.detail}`)
  return enrolled.value.task
}

function quiesce(
  ledger: WatchLedger,
  task: WatchTaskRecord,
  clock: { value: number },
  owner = OLD_OWNER,
): void {
  const began = ledger.beginExecutorStop({
    tasks: [{ taskID: task.taskID, generation: task.generation, ownerActivation: owner }],
    at: clock.value,
    inFlightAtStop: 0,
  })
  if (!began.ok) throw new Error(`${began.code}: ${began.detail}`)
  const completed = ledger.completeExecutorStop({
    taskID: task.taskID,
    generation: task.generation,
    ownerActivation: owner,
    at: clock.value,
    inFlightAtStop: 0,
  })
  if (!completed.ok) throw new Error(`${completed.code}: ${completed.detail}`)
}

function current(ledger: WatchLedger, task: WatchTaskRecord): WatchTaskRecord {
  const shown = ledger.show({ taskID: task.taskID, sessionID: PARENT })
  if (!shown.ok || shown.value === null) throw new Error("task missing")
  return shown.value
}


function pausedCascade(
  ledger: WatchLedger,
  clock: { value: number },
  children: readonly string[] = [CHILD_A, CHILD_B],
  mode: "alert" | "limited-correction" = "alert",
): {
  readonly parent: WatchTaskRecord
  readonly children: readonly WatchTaskRecord[]
  readonly mode: "alert" | "limited-correction"
} {
  const parent = enrollParent(ledger, clock, `parent-resume-${children.join("-")}`)
  const childTasks = children.map((target) => {
    const source = grant(ledger, parent, target, clock, mode)
    return enrollChild(ledger, parent, source, target, clock, mode)
  })
  const pause = (task: WatchTaskRecord): WatchTaskRecord => {
    const paused = ledger.control({
      taskId: task.taskID,
      callerSessionId: PARENT,
      expectedVersion: task.version,
      operation: "pause",
    })
    if (!paused.ok) throw new Error(`${paused.code}: ${paused.detail}`)
    quiesce(ledger, paused.value.task, clock)
    return paused.value.task
  }
  return { parent: pause(parent), children: childTasks.map(pause), mode }
}

function cascadeResumeHost(ordinal = 4) {
  return {
    intent: "resume-monitoring",
    mode: "alert",
    hostContractVersion: 1,
    hostBootID: "boot-parent",
    hostIncarnation: "inc-parent",
    hostRevision: 2,
    hostInboxFrontier: 3,
    hostInboxOrdinal: ordinal,
    hostInboxCoverage: "exact",
  }
}

function prepareCascade(
  ledger: WatchLedger,
  parent: WatchTaskRecord,
  clock: { value: number },
  overrides: Record<string, unknown> = {},
) {
  return ledger.prepareParentCascade({
    parentTaskId: parent.taskID,
    callerSessionId: PARENT,
    oldOwnerActivation: OLD_OWNER,
    oldGeneration: parent.generation,
    expectedVersion: parent.version,
    newOwnerActivation: NEW_OWNER,
    targetSessionId: parent.targetSessionID,
    directory: DIRECTORY,
    peerScope: SCOPE,
    mode: "alert",
    intent: "transfer-only",
    at: clock.value,
    ...overrides,
  })
}

function confirmCascade(
  ledger: WatchLedger,
  parent: WatchTaskRecord,
  challenge: { challenge: string; termsDigest: string },
  clock: { value: number },
  overrides: Record<string, unknown> = {},
) {
  return ledger.confirmParentCascade({
    parentTaskId: parent.taskID,
    callerSessionId: PARENT,
    oldOwnerActivation: OLD_OWNER,
    oldGeneration: parent.generation,
    expectedVersion: parent.version,
    newOwnerActivation: NEW_OWNER,
    targetSessionId: parent.targetSessionID,
    directory: DIRECTORY,
    peerScope: SCOPE,
    mode: "alert",
    intent: "transfer-only",
    challenge: challenge.challenge,
    termsDigest: challenge.termsDigest,
    at: clock.value + 1,
    ...overrides,
  })
}

function prepareChildRebind(
  ledger: WatchLedger,
  child: WatchTaskRecord,
  parent: WatchTaskRecord,
  clock: { value: number },
  overrides: Record<string, unknown> = {},
) {
  return ledger.prepareDelegatedRecovery({
    taskId: child.taskID,
    callerSessionId: PARENT,
    oldOwnerActivation: child.ownerActivation,
    oldGeneration: child.generation,
    expectedVersion: child.version,
    expectedParentVersion: parent.version,
    newOwnerActivation: parent.ownerActivation,
    targetSessionId: child.targetSessionID,
    directory: DIRECTORY,
    peerScope: SCOPE,
    mode: "alert",
    intent: "transfer-only",
    at: clock.value,
    ...overrides,
  })
}

function confirmChildRebind(
  ledger: WatchLedger,
  child: WatchTaskRecord,
  parent: WatchTaskRecord,
  challenge: { challenge: string; termsDigest: string },
  clock: { value: number },
  overrides: Record<string, unknown> = {},
) {
  return ledger.confirmDelegatedRecovery({
    taskId: child.taskID,
    callerSessionId: PARENT,
    oldOwnerActivation: child.ownerActivation,
    oldGeneration: child.generation,
    expectedVersion: child.version,
    expectedParentVersion: parent.version,
    newOwnerActivation: parent.ownerActivation,
    targetSessionId: child.targetSessionID,
    directory: DIRECTORY,
    peerScope: SCOPE,
    mode: "alert",
    intent: "transfer-only",
    challenge: challenge.challenge,
    termsDigest: challenge.termsDigest,
    at: clock.value + 1,
    ...overrides,
  })
}

function cascadedChild(
  ledger: WatchLedger,
  clock: { value: number },
): { readonly parent: WatchTaskRecord; readonly child: WatchTaskRecord; readonly source: { readonly grantID: string; readonly version: number } } {
  const parent = enrollParent(ledger, clock)
  const oldSource = grant(ledger, parent, CHILD_A, clock)
  const child = enrollChild(ledger, parent, oldSource, CHILD_A, clock)
  quiesce(ledger, parent, clock)
  quiesce(ledger, child, clock)
  const cascade = prepareCascade(ledger, current(ledger, parent), clock)
  if (!cascade.ok) throw new Error(`${cascade.code}: ${cascade.detail}`)
  clock.value += 1
  const confirmedCascade = confirmCascade(ledger, current(ledger, parent), cascade.value, clock)
  if (!confirmedCascade.ok) throw new Error(`${confirmedCascade.code}: ${confirmedCascade.detail}`)
  const newParent = current(ledger, parent)
  const prepared = ledger.prepareDelegationGrant({
    taskId: newParent.taskID,
    callerSessionId: PARENT,
    ownerActivation: NEW_OWNER,
    expectedVersion: newParent.version,
    targetSessionId: CHILD_A,
    mode: "limited-correction",
    scopeDirectory: DIRECTORY,
    scopePeerScope: SCOPE,
    deployment: "single-host-same-location",
    at: clock.value,
  })
  if (!prepared.ok) throw new Error(`${prepared.code}: ${prepared.detail}`)
  const confirmed = ledger.confirmDelegationGrant({
    challenge: prepared.value.challenge,
    taskId: newParent.taskID,
    callerSessionId: PARENT,
    ownerActivation: NEW_OWNER,
    expectedVersion: prepared.value.expectedVersion,
    generation: prepared.value.generation,
    targetSessionId: prepared.value.targetSessionID,
    mode: prepared.value.mode,
    scopeDirectory: prepared.value.scopeDirectory,
    scopePeerScope: prepared.value.scopePeerScope,
    termsDigest: prepared.value.termsDigest,
    deployment: "single-host-same-location",
    at: clock.value + 1,
  })
  if (!confirmed.ok) throw new Error(`${confirmed.code}: ${confirmed.detail}`)
  return { parent: current(ledger, parent), child: current(ledger, child), source: confirmed.value.grant }
}



/**
 * Test-only proxy: fail the first `PRAGMA foreign_keys` read after the
 * migration disabled enforcement. Everything else runs on the real Database.
 */
function failFirstForeignKeysRead(db: Database): Database {
  let failed = false
  return new Proxy(db, {
    get(target, property) {
      if (property === "query") {
        return (sql: string, ...args: unknown[]) => {
          const statement = (target.query as (sql: string, ...rest: unknown[]) => unknown)(sql, ...args)
          if (failed || !sql.includes("PRAGMA foreign_keys")) return statement
          return new Proxy(statement as object, {
            get(inner, innerProperty) {
              if (innerProperty === "get") {
                return () => {
                  failed = true
                  throw new Error("injected foreign_keys read failure")
                }
              }
              return Reflect.get(inner, innerProperty, inner)
            },
          })
        }
      }
      const value = Reflect.get(target, property, target)
      return typeof value === "function" ? Function.prototype.bind.call(value, target) : value
    },
  }) as unknown as Database
}


const GUARD_INDEXES = [
  {
    name: "one_open_delegated_recovery_challenge",
    table: "watch_delegated_recovery_challenges",
    column: "task_id",
  },
  {
    name: "one_open_parent_cascade_challenge",
    table: "watch_parent_cascade_challenges",
    column: "parent_task_id",
  },
] as const

function downgradeToSchema13(path: string): void {
  const raw = new Database(path)
  const tables = [
    "watch_delegated_recovery_challenges",
    "watch_delegated_recovery_audit",
    "watch_parent_cascade_challenges",
    "watch_parent_cascade_audit",
  ] as const
  raw.run("PRAGMA foreign_keys = OFF")
  for (const table of tables) raw.run(`CREATE TABLE ${table}__v13_backup AS SELECT * FROM ${table}`)
  for (const table of tables) raw.run(`DROP TABLE ${table}`)
  raw.run(DELEGATED_RECOVERY_DDL_V13)
  for (const table of tables) {
    raw.run(`INSERT INTO ${table} SELECT * FROM ${table}__v13_backup`)
    raw.run(`DROP TABLE ${table}__v13_backup`)
  }
  raw.run("PRAGMA foreign_keys = ON")
  raw.run("UPDATE meta SET value = '13' WHERE key = 'schema_version'")
  raw.close()
  const anchorPath = join(dirname(path), "watch-ledger.identity.json")
  const anchor = JSON.parse(readFileSync(anchorPath, "utf8")) as Record<string, unknown>
  writeFileSync(anchorPath, `${JSON.stringify({ ...anchor, schemaVersion: 13 })}\n`, { mode: 0o600 })
}

describeLedger("delegated recovery ledger", () => {
  test("a fully quiesced parent cascade revokes source/derived grants and pauses unchanged children", () => {
    const clock = { value: 1_000 }
    const ledger = open(clock)
    try {
      const parent = enrollParent(ledger, clock)
      const grantA = grant(ledger, parent, CHILD_A, clock)
      const grantB = grant(ledger, parent, CHILD_B, clock)
      const childA = enrollChild(ledger, parent, grantA, CHILD_A, clock)
      const childB = enrollChild(ledger, parent, grantB, CHILD_B, clock)
      quiesce(ledger, parent, clock)
      quiesce(ledger, childA, clock)
      quiesce(ledger, childB, clock)

      const prepared = prepareCascade(ledger, current(ledger, parent), clock)
      if (!prepared.ok) throw new Error(`${prepared.code}: ${prepared.detail}`)
      expect(prepared.value.children.map((child) => child.taskID).sort()).toEqual(
        [childA.taskID, childB.taskID].sort(),
      )
      expect(prepared.value.sourceGrants).toHaveLength(2)
      const nonce = prepared.value.challenge
      clock.value += 1
      const confirmed = confirmCascade(ledger, current(ledger, parent), prepared.value, clock)
      if (!confirmed.ok) throw new Error(`${confirmed.code}: ${confirmed.detail}`)

      expect(confirmed.value.parent).toMatchObject({
        taskID: parent.taskID,
        goal: parent.goal,
        targetSessionID: parent.targetSessionID,
        ownerActivation: NEW_OWNER,
        generation: parent.generation + 1,
      })
      for (const child of [childA, childB]) {
        const after = current(ledger, child)
        expect(after).toMatchObject({
          taskID: child.taskID,
          goal: child.goal,
          targetSessionID: child.targetSessionID,
          ownerActivation: OLD_OWNER,
          generation: child.generation,
          watchState: "paused",
          attemptsUsed: 0,
        })
        expect(after.version).toBe(child.version + 1)
        expect(ledger.correction(child.taskID)).toMatchObject({
          ok: true,
          value: { grant: { state: "revoked" } },
        })
      }
      for (const target of [CHILD_A, CHILD_B]) {
        const source = ledger.delegationGrantFor({ parentTaskID: parent.taskID, targetSessionID: target })
        expect(source).toMatchObject({ ok: true, value: { state: "revoked", version: 2 } })
      }
      expect(confirmed.value.audit.children).toHaveLength(2)
      expect(confirmed.value.audit.hostFence).toBeNull()
      expect(JSON.stringify(confirmed.value.audit)).not.toContain(nonce)
      const raw = new Database(ledger.path)
      const challengeRows = raw.query("SELECT * FROM watch_parent_cascade_challenges").all()
      raw.close()
      expect(JSON.stringify(challengeRows)).toContain(nonce)
      expect(JSON.stringify(confirmed.value.audit)).toContain(
        confirmed.value.audit.challengeRef,
      )
    } finally {
      ledger.close()
    }
  })

  test("a new explicit parent source lets the original child task rebind without a budget reset", () => {
    const clock = { value: 1_000 }
    const ledger = open(clock)
    try {
      const parent = enrollParent(ledger, clock)
      const source = grant(ledger, parent, CHILD_A, clock)
      const child = enrollChild(ledger, parent, source, CHILD_A, clock)
      quiesce(ledger, parent, clock)
      quiesce(ledger, child, clock)
      const cascade = prepareCascade(ledger, current(ledger, parent), clock)
      if (!cascade.ok) throw new Error(`${cascade.code}: ${cascade.detail}`)
      clock.value += 1
      const confirmedCascade = confirmCascade(ledger, current(ledger, parent), cascade.value, clock)
      if (!confirmedCascade.ok) throw new Error(`${confirmedCascade.code}: ${confirmedCascade.detail}`)

      const newParent = current(ledger, parent)
      const newSourcePrepared = ledger.prepareDelegationGrant({
        taskId: newParent.taskID,
        callerSessionId: PARENT,
        ownerActivation: NEW_OWNER,
        expectedVersion: newParent.version,
        targetSessionId: CHILD_A,
        mode: "limited-correction",
        scopeDirectory: DIRECTORY,
        scopePeerScope: SCOPE,
        deployment: "single-host-same-location",
        at: clock.value,
      })
      if (!newSourcePrepared.ok) throw new Error(`${newSourcePrepared.code}: ${newSourcePrepared.detail}`)
      const newSource = ledger.confirmDelegationGrant({
        challenge: newSourcePrepared.value.challenge,
        taskId: newParent.taskID,
        callerSessionId: PARENT,
        ownerActivation: NEW_OWNER,
        expectedVersion: newSourcePrepared.value.expectedVersion,
        generation: newSourcePrepared.value.generation,
        targetSessionId: newSourcePrepared.value.targetSessionID,
        mode: newSourcePrepared.value.mode,
        scopeDirectory: newSourcePrepared.value.scopeDirectory,
        scopePeerScope: newSourcePrepared.value.scopePeerScope,
        termsDigest: newSourcePrepared.value.termsDigest,
        deployment: "single-host-same-location",
        at: clock.value + 1,
      })
      if (!newSource.ok) throw new Error(`${newSource.code}: ${newSource.detail}`)

      const pausedChild = current(ledger, child)
      const prepared = prepareChildRebind(ledger, pausedChild, newParent, clock)
      if (!prepared.ok) throw new Error(`${prepared.code}: ${prepared.detail}`)
      expect(prepared.value.newOwnerActivation).toBe(NEW_OWNER)
      expect(prepared.value.sourceGrantID).toBe(newSource.value.grant.grantID)
      const nonce = prepared.value.challenge
      clock.value += 1
      const confirmed = confirmChildRebind(ledger, pausedChild, newParent, prepared.value, clock)
      if (!confirmed.ok) throw new Error(`${confirmed.code}: ${confirmed.detail}`)
      expect(confirmed.value.task).toMatchObject({
        taskID: child.taskID,
        goal: child.goal,
        targetSessionID: child.targetSessionID,
        ownerActivation: NEW_OWNER,
        generation: child.generation + 1,
        watchState: "paused",
        attemptsUsed: 0,
      })
      const link = ledger.delegatedTaskLink(child.taskID)
      expect(link).toMatchObject({
        ok: true,
        value: {
          grantID: newSource.value.grant.grantID,
          grantVersion: newSource.value.grant.version,
          parentTaskID: parent.taskID,
          targetSessionID: CHILD_A,
        },
      })
      expect(JSON.stringify(confirmed.value.audit)).not.toContain(nonce)
    } finally {
      ledger.close()
    }
  })

  test("a child pending/missing proof refuses the parent cascade", () => {
    const clock = { value: 1_000 }
    const ledger = open(clock)
    try {
      const parent = enrollParent(ledger, clock)
      const source = grant(ledger, parent, CHILD_A, clock)
      const child = enrollChild(ledger, parent, source, CHILD_A, clock)
      const began = ledger.report({
        taskId: child.taskID,
        callerSessionId: CHILD_A,
        expectedVersion: child.version,
        reportId: "delegated-recovery-child-begin",
        kind: "begin",
        evidence: {},
      })
      if (!began.ok) throw new Error(`${began.code}: ${began.detail}`)
      quiesce(ledger, parent, clock)
      expect(prepareCascade(ledger, current(ledger, parent), clock)).toMatchObject({
        ok: false,
        code: "not_claimable",
      })

      const reserved = ledger.reserveCorrection({
        taskId: child.taskID,
        callerSessionId: PARENT,
        ownerActivation: OLD_OWNER,
        expectedVersion: current(ledger, child).version,
        generation: child.generation,
        reservationId: "delegated-recovery-pending",
        at: clock.value,
      })
      if (!reserved.ok) throw new Error(`${reserved.code}: ${reserved.detail}`)
      expect(prepareCascade(ledger, current(ledger, parent), clock)).toMatchObject({
        ok: false,
      })
    } finally {
      ledger.close()
    }
  })

  test("a late child/source/parent change after prepare is stale and mutates nothing", () => {
    const clock = { value: 1_000 }
    const ledger = open(clock)
    try {
      const parent = enrollParent(ledger, clock)
      const sourceA = grant(ledger, parent, CHILD_A, clock)
      const childA = enrollChild(ledger, parent, sourceA, CHILD_A, clock)
      quiesce(ledger, parent, clock)
      quiesce(ledger, childA, clock)
      const prepared = prepareCascade(ledger, current(ledger, parent), clock)
      if (!prepared.ok) throw new Error(`${prepared.code}: ${prepared.detail}`)

      // A new child after prepare widens the affected set.
      const sourceB = grant(ledger, parent, CHILD_B, clock)
      const childB = enrollChild(ledger, parent, sourceB, CHILD_B, clock)
      quiesce(ledger, childB, clock)
      clock.value += 1
      expect(confirmCascade(ledger, current(ledger, parent), prepared.value, clock)).toMatchObject({
        ok: false,
        code: "stale_version",
      })
      expect(current(ledger, parent).ownerActivation).toBe(OLD_OWNER)
      expect(current(ledger, childA).watchState).toBe("active")

      // A parent version change alone is stale too.
      const prepared2 = prepareCascade(ledger, current(ledger, parent), clock)
      if (!prepared2.ok) throw new Error(`${prepared2.code}: ${prepared2.detail}`)
      const paused = ledger.control({
        taskId: parent.taskID,
        callerSessionId: PARENT,
        expectedVersion: current(ledger, parent).version,
        operation: "pause",
      })
      expect(paused.ok).toBe(true)
      clock.value += 1
      expect(confirmCascade(ledger, current(ledger, parent), prepared2.value, clock).ok).toBe(false)
      expect(current(ledger, parent).ownerActivation).toBe(OLD_OWNER)
    } finally {
      ledger.close()
    }
  })

  test("ordinary recovery still refuses a delegated child and source parent", () => {
    const clock = { value: 1_000 }
    const ledger = open(clock)
    try {
      const parent = enrollParent(ledger, clock)
      const source = grant(ledger, parent, CHILD_A, clock)
      const child = enrollChild(ledger, parent, source, CHILD_A, clock)
      quiesce(ledger, parent, clock)
      quiesce(ledger, child, clock)
      const prepare = (task: WatchTaskRecord) =>
        ledger.prepareRecovery({
          taskId: task.taskID,
          callerSessionId: PARENT,
          oldOwnerActivation: OLD_OWNER,
          oldGeneration: task.generation,
          expectedVersion: task.version,
          newOwnerActivation: NEW_OWNER,
          targetSessionId: task.targetSessionID,
          directory: DIRECTORY,
          peerScope: SCOPE,
          mode: "alert",
          intent: "transfer-only",
          at: clock.value,
        })
      expect(prepare(current(ledger, child))).toMatchObject({ ok: false, code: "invalid_transition" })
      expect(prepare(current(ledger, parent))).toMatchObject({ ok: false, code: "invalid_transition" })
    } finally {
      ledger.close()
    }
  })

  test("child rebind refuses a wrong parent owner/target/scope, wider mode and stale parent/source", () => {
    const clock = { value: 1_000 }
    const ledger = open(clock)
    try {
      const setup = cascadedChild(ledger, clock)
      const { parent, child } = setup
      const currentParent = current(ledger, parent)
      const currentChild = current(ledger, child)

      expect(
        prepareChildRebind(ledger, currentChild, currentParent, clock, {
          newOwnerActivation: "act-other",
        }),
      ).toMatchObject({ ok: false, code: "stale_owner" })
      expect(
        prepareChildRebind(ledger, current(ledger, child), current(ledger, parent), clock, {
          targetSessionId: CHILD_B,
        }),
      ).toMatchObject({ ok: false, code: "invalid_input" })
      expect(
        prepareChildRebind(ledger, current(ledger, child), current(ledger, parent), clock, {
          peerScope: "other-scope",
        }),
      ).toMatchObject({ ok: false, code: "invalid_input" })
      expect(
        prepareChildRebind(ledger, current(ledger, child), current(ledger, parent), clock, {
          mode: "alert",
          hostBootID: "unexpected",
        }),
      ).toMatchObject({ ok: false, code: "invalid_input" })
      expect(
        prepareChildRebind(ledger, current(ledger, child), current(ledger, parent), clock, {
          mode: "alert",
          intent: "resume-monitoring",
        }),
      ).toMatchObject({ ok: false, code: "invalid_input" })

      const prepared = prepareChildRebind(ledger, current(ledger, child), current(ledger, parent), clock)
      if (!prepared.ok) throw new Error(`${prepared.code}: ${prepared.detail}`)
      const parentPaused = ledger.control({
        taskId: parent.taskID,
        callerSessionId: PARENT,
        expectedVersion: current(ledger, parent).version,
        operation: "pause",
      })
      expect(parentPaused.ok).toBe(true)
      clock.value += 1
      expect(confirmChildRebind(ledger, current(ledger, child), current(ledger, parent), prepared.value, clock).ok).toBe(false)
      expect(current(ledger, child).ownerActivation).toBe(OLD_OWNER)
    } finally {
      ledger.close()
    }
  })

  test("a source grant version change after child prepare refuses confirmation", () => {
    const clock = { value: 1_000 }
    const ledger = open(clock)
    try {
      const setup = cascadedChild(ledger, clock)
      const { parent, child } = setup
      const prepared = prepareChildRebind(ledger, current(ledger, child), current(ledger, parent), clock)
      if (!prepared.ok) throw new Error(`${prepared.code}: ${prepared.detail}`)
      const revoked = ledger.revokeDelegationGrant({
        parentTaskId: parent.taskID,
        targetSessionId: CHILD_A,
        callerSessionId: PARENT,
        ownerActivation: NEW_OWNER,
        expectedVersion: current(ledger, parent).version,
        at: clock.value,
      })
      expect(revoked.ok).toBe(true)
      clock.value += 1
      expect(confirmChildRebind(ledger, current(ledger, child), current(ledger, parent), prepared.value, clock).ok).toBe(false)
      expect(current(ledger, child).ownerActivation).toBe(OLD_OWNER)
    } finally {
      ledger.close()
    }
  })

  test("a second ledger cannot confirm the same child challenge twice", () => {
    const clock = { value: 1_000 }
    const ledger = open(clock)
    const second = (() => {
      const opened = openWatchLedger({
        path: ledger.path,
        busyTimeoutMs: 2_000,
        openAttempts: 20,
        now: () => clock.value,
      })
      if (!opened.ok) throw new Error(`${opened.code}: ${opened.detail}`)
      return opened.ledger
    })()
    try {
      const setup = cascadedChild(ledger, clock)
      const { parent, child } = setup
      const prepared = prepareChildRebind(ledger, current(ledger, child), current(ledger, parent), clock)
      if (!prepared.ok) throw new Error(`${prepared.code}: ${prepared.detail}`)
      clock.value += 1
      const won = confirmChildRebind(ledger, current(ledger, child), current(ledger, parent), prepared.value, clock)
      expect(won.ok).toBe(true)
      const lost = confirmChildRebind(second, current(second, child), current(second, parent), prepared.value, clock)
      expect(lost).toMatchObject({ ok: false, code: "grant_expired" })
    } finally {
      second.close()
      ledger.close()
    }
  })

  test("limited child rebind signs a new source-bound derived grant", () => {
    const clock = { value: 1_000 }
    const ledger = open(clock)
    try {
      const setup = cascadedChild(ledger, clock)
      const child = current(ledger, setup.child)
      const parent = current(ledger, setup.parent)
      const fence = {
        mode: "limited-correction" as const,
        deployment: "single-host-same-location" as const,
        hostContractVersion: 1,
        hostBootID: "boot-1",
        hostIncarnation: "inc-1",
        hostRevision: 1,
        hostInboxFrontier: 1,
        hostInboxOrdinal: 1,
        hostInboxCoverage: "exact" as const,
      }
      const prepared = prepareChildRebind(ledger, child, parent, clock, fence)
      if (!prepared.ok) throw new Error(`${prepared.code}: ${prepared.detail}`)
      clock.value += 1
      const confirmed = confirmChildRebind(ledger, child, parent, prepared.value, clock, fence)
      if (!confirmed.ok) throw new Error(`${confirmed.code}: ${confirmed.detail}`)
      expect(confirmed.value.task).toMatchObject({
        ownerActivation: NEW_OWNER,
        generation: child.generation + 1,
        mode: "limited-correction",
        watchState: "paused",
      })
      const grant = ledger.correction(child.taskID)
      expect(grant).toMatchObject({
        ok: true,
        value: {
          grant: {
            state: "granted",
            mode: "limited-correction",
            generation: child.generation + 1,
          },
        },
      })
      const raw = new Database(ledger.path)
      const row = raw
        .query("SELECT source_delegation_grant_id, source_delegation_grant_version FROM watch_correction_grants WHERE task_id = ?")
        .get(child.taskID) as { source_delegation_grant_id: string; source_delegation_grant_version: number }
      raw.close()
      expect(row.source_delegation_grant_id).toBe(setup.source.grantID)
      expect(row.source_delegation_grant_version).toBe(setup.source.version)
      const reviewDb = new Database(ledger.path)
      const reviewRow = reviewDb
        .query("SELECT review_summary FROM watch_correction_grants WHERE task_id = ?")
        .get(child.taskID) as { review_summary: string }
      reviewDb.close()
      expect(reviewRow.review_summary).toBe(WATCH_CORRECTION_TERMS)
    } finally {
      ledger.close()
    }
  })

  test("schema 11 migrates additively to the delegated recovery tables", () => {
    const clock = { value: 1_000 }
    const ledger = open(clock)
    const path = ledger.path
    try {
      enrollParent(ledger, clock)
    } finally {
      ledger.close()
    }
    const raw = new Database(path)
    for (const table of [
      "watch_recovery_audit",
      "watch_recovery_challenges",
      "watch_parent_cascade_audit_children",
      "watch_parent_cascade_audit",
      "watch_parent_cascade_grants",
      "watch_parent_cascade_children",
      "watch_parent_cascade_challenges",
      "watch_delegated_recovery_audit",
      "watch_delegated_recovery_challenges",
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
      expect(reopened.ledger.listOwned(OLD_OWNER)).toMatchObject({ ok: true })
      const inspect = new Database(path)
      const tables = inspect
        .query(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'watch_%cascade%' OR name LIKE 'watch_delegated_recovery%' ORDER BY name",
        )
        .all() as Array<{ name: string }>
      inspect.close()
      expect(tables.map((row) => row.name)).toEqual(
        expect.arrayContaining([
          "watch_delegated_recovery_audit",
          "watch_delegated_recovery_challenges",
          "watch_parent_cascade_audit",
          "watch_parent_cascade_audit_children",
          "watch_parent_cascade_challenges",
          "watch_parent_cascade_children",
          "watch_parent_cascade_grants",
        ]),
      )
    } finally {
      reopened.ledger.close()
    }
  })

  test("a limited parent cascade signs the parent's own new correction grant", () => {
    const clock = { value: 1_000 }
    const ledger = open(clock)
    try {
      const parent = enrollParent(ledger, clock)
      const source = grant(ledger, parent, CHILD_A, clock)
      const child = enrollChild(ledger, parent, source, CHILD_A, clock)
      quiesce(ledger, parent, clock)
      quiesce(ledger, child, clock)
      const fence = {
        mode: "limited-correction" as const,
        deployment: "single-host-same-location" as const,
        hostContractVersion: 1,
        hostBootID: "boot-1",
        hostIncarnation: "inc-1",
        hostRevision: 1,
        hostInboxFrontier: 1,
        hostInboxOrdinal: 1,
        hostInboxCoverage: "exact" as const,
      }
      const prepared = prepareCascade(ledger, current(ledger, parent), clock, fence)
      if (!prepared.ok) throw new Error(`${prepared.code}: ${prepared.detail}`)
      clock.value += 1
      const confirmed = confirmCascade(ledger, current(ledger, parent), prepared.value, clock, fence)
      if (!confirmed.ok) throw new Error(`${confirmed.code}: ${confirmed.detail}`)
      expect(confirmed.value.parent).toMatchObject({
        ownerActivation: NEW_OWNER,
        generation: parent.generation + 1,
        mode: "limited-correction",
      })
      expect(ledger.correction(parent.taskID)).toMatchObject({
        ok: true,
        value: {
          grant: {
            state: "granted",
            mode: "limited-correction",
            generation: parent.generation + 1,
          },
        },
      })
    } finally {
      ledger.close()
    }
  })

  test("alert cascade revokes an old parent correction grant; limited signs a canonical new one", () => {
    const clock = { value: 1_000 }
    const ledger = open(clock)
    try {
      const parent = enrollParent(ledger, clock)
      const oldGrantPrepared = ledger.prepareCorrectionGrant({
        taskId: parent.taskID,
        callerSessionId: PARENT,
        ownerActivation: OLD_OWNER,
        expectedVersion: parent.version,
        reviewSummary: WATCH_CORRECTION_TERMS,
        deployment: "single-host-same-location",
        at: clock.value,
      })
      if (!oldGrantPrepared.ok) throw new Error(`${oldGrantPrepared.code}: ${oldGrantPrepared.detail}`)
      const oldGrant = ledger.confirmCorrectionGrant({
        challenge: oldGrantPrepared.value.challenge,
        taskId: parent.taskID,
        callerSessionId: PARENT,
        ownerActivation: OLD_OWNER,
        expectedVersion: oldGrantPrepared.value.expectedVersion,
        generation: oldGrantPrepared.value.generation,
        termsDigest: oldGrantPrepared.value.termsDigest,
        deployment: "single-host-same-location",
        at: clock.value + 1,
      })
      if (!oldGrant.ok) throw new Error(`${oldGrant.code}: ${oldGrant.detail}`)
      const grantID = oldGrant.value.grant.grantID
      const afterGrant = current(ledger, parent)
      const source = grant(ledger, afterGrant, CHILD_A, clock)
      const child = enrollChild(ledger, afterGrant, source, CHILD_A, clock)
      quiesce(ledger, parent, clock)
      quiesce(ledger, child, clock)
      const prepared = prepareCascade(ledger, current(ledger, parent), clock)
      if (!prepared.ok) throw new Error(`${prepared.code}: ${prepared.detail}`)
      clock.value += 1
      const confirmed = confirmCascade(ledger, current(ledger, parent), prepared.value, clock)
      if (!confirmed.ok) throw new Error(`${confirmed.code}: ${confirmed.detail}`)
      expect(ledger.correction(parent.taskID)).toMatchObject({
        ok: true,
        value: { grant: { state: "revoked" } },
      })
      expect(confirmed.value.audit).toMatchObject({
        oldParentGrantID: grantID,
        oldParentGrantVersion: 1,
        newParentGrantID: null,
        newParentGrantVersion: null,
      })
    } finally {
      ledger.close()
    }

    const limitedClock = { value: 1_000 }
    const limitedLedger = open(limitedClock)
    try {
      const parent = enrollParent(limitedLedger, limitedClock)
      const source = grant(limitedLedger, parent, CHILD_A, limitedClock)
      const child = enrollChild(limitedLedger, parent, source, CHILD_A, limitedClock)
      quiesce(limitedLedger, parent, limitedClock)
      quiesce(limitedLedger, child, limitedClock)
      const fence = {
        mode: "limited-correction" as const,
        deployment: "single-host-same-location" as const,
        hostContractVersion: 1,
        hostBootID: "boot-1",
        hostIncarnation: "inc-1",
        hostRevision: 1,
        hostInboxFrontier: 1,
        hostInboxOrdinal: 1,
        hostInboxCoverage: "exact" as const,
      }
      const prepared = prepareCascade(limitedLedger, current(limitedLedger, parent), limitedClock, fence)
      if (!prepared.ok) throw new Error(`${prepared.code}: ${prepared.detail}`)
      limitedClock.value += 1
      const confirmed = confirmCascade(
        limitedLedger,
        current(limitedLedger, parent),
        prepared.value,
        limitedClock,
        fence,
      )
      if (!confirmed.ok) throw new Error(`${confirmed.code}: ${confirmed.detail}`)
      const grantSnapshot = limitedLedger.correction(parent.taskID)
      if (!grantSnapshot.ok || grantSnapshot.value.grant === null) throw new Error("grant missing")
      expect(grantSnapshot.value.grant.reviewSummary).toBe(WATCH_CORRECTION_TERMS)
      expect(confirmed.value.audit).toMatchObject({
        oldParentGrantID: null,
        newParentGrantID: grantSnapshot.value.grant.grantID,
      })
      const raw = new Database(limitedLedger.path)
      const row = raw
        .query("SELECT review_summary, terms_digest FROM watch_correction_grants WHERE task_id = ?")
        .get(parent.taskID) as { review_summary: string; terms_digest: string }
      raw.close()
      expect(row.review_summary).toBe(WATCH_CORRECTION_TERMS)
      expect(row.terms_digest).toBe(
        correctionTermsDigestFor({
          initiatorSessionID: parent.initiatorSessionID,
          targetSessionID: parent.targetSessionID,
          goal: parent.goal,
          generation: parent.generation + 1,
          deployment: "single-host-same-location",
        }),
      )
    } finally {
      limitedLedger.close()
    }
  })

  test("a source-only parent cascade is valid; a child added after prepare is stale", () => {
    const clock = { value: 1_000 }
    const ledger = open(clock)
    try {
      const parent = enrollParent(ledger, clock)
      const source = grant(ledger, parent, CHILD_A, clock)
      quiesce(ledger, parent, clock)
      const prepared = prepareCascade(ledger, current(ledger, parent), clock)
      if (!prepared.ok) throw new Error(`${prepared.code}: ${prepared.detail}`)
      expect(prepared.value.children).toEqual([])
      expect(prepared.value.sourceGrants).toEqual([
        { grantID: source.grantID, version: source.version, targetSessionID: CHILD_A, mode: "limited-correction" },
      ])

      const child = enrollChild(ledger, parent, source, CHILD_A, clock)
      quiesce(ledger, child, clock)
      clock.value += 1
      expect(confirmCascade(ledger, current(ledger, parent), prepared.value, clock)).toMatchObject({
        ok: false,
        code: "stale_version",
      })
      expect(current(ledger, parent).ownerActivation).toBe(OLD_OWNER)
      expect(ledger.delegationGrantFor({ parentTaskID: parent.taskID, targetSessionID: CHILD_A })).toMatchObject({
        ok: true,
        value: { state: "granted", version: source.version },
      })
    } finally {
      ledger.close()
    }
  })

  test("terminal completed and ended children do not block a safe parent cascade", () => {
    for (const terminal of ["completed", "ended"] as const) {
      const clock = { value: 1_000 }
      const ledger = open(clock)
      try {
        const parent = enrollParent(ledger, clock, `terminal-parent-${terminal}`)
        const source = grant(ledger, parent, CHILD_A, clock)
        const child = enrollChild(ledger, parent, source, CHILD_A, clock, "alert")
        quiesce(ledger, parent, clock)
        quiesce(ledger, child, clock)
        if (terminal === "completed") {
          const reported = ledger.report({
            taskId: child.taskID,
            callerSessionId: CHILD_A,
            expectedVersion: current(ledger, child).version,
            reportId: `terminal-completed-${parent.taskID}`,
            kind: "completed",
            evidence: { summary: "finished", reference: "terminal-child" },
          })
          if (!reported.ok) throw new Error(`${reported.code}: ${reported.detail}`)
        } else {
          const ended = ledger.control({
            taskId: child.taskID,
            callerSessionId: PARENT,
            expectedVersion: current(ledger, child).version,
            operation: "end",
          })
          if (!ended.ok) throw new Error(`${ended.code}: ${ended.detail}`)
        }
        const terminalChild = current(ledger, child)
        const prepared = prepareCascade(ledger, current(ledger, parent), clock)
        if (!prepared.ok) throw new Error(`${prepared.code}: ${prepared.detail}`)
        clock.value += 1
        const confirmed = confirmCascade(ledger, current(ledger, parent), prepared.value, clock)
        if (!confirmed.ok) throw new Error(`${confirmed.code}: ${confirmed.detail}`)
        const after = current(ledger, child)
        expect(after).toMatchObject({
          taskID: child.taskID,
          goal: child.goal,
          watchState: terminalChild.watchState,
          taskState: terminalChild.taskState,
          ownerActivation: OLD_OWNER,
          generation: child.generation,
          attemptsUsed: 0,
          version: terminalChild.version,
        })
        expect(after.watchState).not.toBe("paused")
      } finally {
        ledger.close()
      }
    }
  })

  test("a terminal state change after prepare is stale", () => {
    const clock = { value: 1_000 }
    const ledger = open(clock)
    try {
      const parent = enrollParent(ledger, clock)
      const source = grant(ledger, parent, CHILD_A, clock)
      const child = enrollChild(ledger, parent, source, CHILD_A, clock, "alert")
      quiesce(ledger, parent, clock)
      quiesce(ledger, child, clock)
      const prepared = prepareCascade(ledger, current(ledger, parent), clock)
      if (!prepared.ok) throw new Error(`${prepared.code}: ${prepared.detail}`)
      const ended = ledger.control({
        taskId: child.taskID,
        callerSessionId: PARENT,
        expectedVersion: current(ledger, child).version,
        operation: "end",
      })
      expect(ended.ok).toBe(true)
      clock.value += 1
      expect(confirmCascade(ledger, current(ledger, parent), prepared.value, clock)).toMatchObject({
        ok: false,
        code: "stale_version",
      })
      expect(current(ledger, parent).ownerActivation).toBe(OLD_OWNER)
    } finally {
      ledger.close()
    }
  })

  test("a terminal child with a pending attempt still refuses the cascade", () => {
    const clock = { value: 1_000 }
    const ledger = open(clock)
    try {
      const parent = enrollParent(ledger, clock, "terminal-pending-parent")
      const source = grant(ledger, parent, CHILD_A, clock)
      const child = enrollChild(ledger, parent, source, CHILD_A, clock)
      const began = ledger.report({
        taskId: child.taskID,
        callerSessionId: CHILD_A,
        expectedVersion: child.version,
        reportId: "terminal-pending-begin",
        kind: "begin",
        evidence: {},
      })
      if (!began.ok) throw new Error(`${began.code}: ${began.detail}`)
      const reserved = ledger.reserveCorrection({
        taskId: child.taskID,
        callerSessionId: PARENT,
        ownerActivation: OLD_OWNER,
        expectedVersion: current(ledger, child).version,
        generation: child.generation,
        reservationId: "terminal-pending-reservation",
        at: clock.value,
      })
      if (!reserved.ok) throw new Error(`${reserved.code}: ${reserved.detail}`)
      const ended = ledger.control({
        taskId: child.taskID,
        callerSessionId: PARENT,
        expectedVersion: current(ledger, child).version,
        operation: "end",
      })
      expect(ended.ok).toBe(true)
      quiesce(ledger, parent, clock)
      const prepared = prepareCascade(ledger, current(ledger, parent), clock)
      expect(prepared.ok).toBe(false)
      expect(current(ledger, parent).ownerActivation).toBe(OLD_OWNER)
    } finally {
      ledger.close()
    }
  })

  test("a source-only parent with no enrolled child can cascade and revoke the source", () => {
    const clock = { value: 1_000 }
    const ledger = open(clock)
    try {
      const parent = enrollParent(ledger, clock, "source-only-parent")
      const source = grant(ledger, parent, CHILD_A, clock)
      quiesce(ledger, parent, clock)
      const prepared = prepareCascade(ledger, current(ledger, parent), clock)
      if (!prepared.ok) throw new Error(`${prepared.code}: ${prepared.detail}`)
      expect(prepared.value.children).toEqual([])
      clock.value += 1
      const confirmed = confirmCascade(ledger, current(ledger, parent), prepared.value, clock)
      if (!confirmed.ok) throw new Error(`${confirmed.code}: ${confirmed.detail}`)
      expect(confirmed.value.parent).toMatchObject({
        ownerActivation: NEW_OWNER,
        generation: parent.generation + 1,
      })
      expect(confirmed.value.audit.children).toEqual([])
      expect(ledger.delegationGrantFor({ parentTaskID: parent.taskID, targetSessionID: CHILD_A })).toMatchObject({
        ok: true,
        value: { state: "revoked", version: source.version + 1 },
      })
      expect(ledger.delegationGrantsFor(parent.taskID)).toMatchObject({
        ok: true,
        value: [{ state: "revoked" }],
      })
    } finally {
      ledger.close()
    }
  })

  test("limited child rebind persists the ordinal across reopen and refuses an ordinal-only change", () => {
    const clock = { value: 1_000 }
    const first = open(clock)
    const path = first.path
    const setup = cascadedChild(first, clock)
    const fence = {
      mode: "limited-correction" as const,
      deployment: "single-host-same-location" as const,
      hostContractVersion: 1,
      hostBootID: "boot-1",
      hostIncarnation: "inc-1",
      hostRevision: 1,
      hostInboxFrontier: 1,
      hostInboxOrdinal: 4,
      hostInboxCoverage: "exact" as const,
    }
    let prepared: Awaited<ReturnType<WatchLedger["prepareDelegatedRecovery"]>>
    try {
      for (const hostInboxOrdinal of [-1, 1.5, Number.NaN, undefined]) {
        expect(
          prepareChildRebind(first, current(first, setup.child), current(first, setup.parent), clock, {
            ...fence,
            hostInboxOrdinal,
          }),
          String(hostInboxOrdinal),
        ).toMatchObject({ ok: false, code: "invalid_input" })
      }
      prepared = prepareChildRebind(first, current(first, setup.child), current(first, setup.parent), clock, fence)
      if (!prepared.ok) throw new Error(`${prepared.code}: ${prepared.detail}`)
      expect(prepared.value.hostFence).toMatchObject({ inboxOrdinal: 4 })
    } finally {
      first.close()
    }
    if (!prepared.ok) throw new Error("prepare failed")

    const reopened = open(clock, path)
    try {
      const child = current(reopened, setup.child)
      const parent = current(reopened, setup.parent)
      const beforeChild = reopened.show({ taskID: child.taskID, sessionID: PARENT })
      const beforeParent = reopened.show({ taskID: parent.taskID, sessionID: PARENT })
      const beforeGrant = reopened.correction(child.taskID)
      clock.value += 1
      const refused = confirmChildRebind(reopened, child, parent, prepared.value, clock, {
        ...fence,
        hostInboxOrdinal: 5,
      })
      expect(refused).toMatchObject({ ok: false, code: "not_granted" })
      const raw = new Database(path)
      const row = raw
        .query("SELECT consumed_at, host_inbox_ordinal FROM watch_delegated_recovery_challenges WHERE challenge = ?")
        .get(prepared.value.challenge) as { consumed_at: number | null; host_inbox_ordinal: number }
      raw.close()
      expect(row).toEqual({ consumed_at: null, host_inbox_ordinal: 4 })
      expect(reopened.show({ taskID: child.taskID, sessionID: PARENT })).toEqual(beforeChild)
      expect(reopened.show({ taskID: parent.taskID, sessionID: PARENT })).toEqual(beforeParent)
      expect(reopened.correction(child.taskID)).toEqual(beforeGrant)

      clock.value += 1
      const confirmed = confirmChildRebind(reopened, child, parent, prepared.value, clock, fence)
      if (!confirmed.ok) throw new Error(`${confirmed.code}: ${confirmed.detail}`)
      expect(confirmed.value.audit.hostFence).toMatchObject({ inboxOrdinal: 4 })
      const auditDb = new Database(path)
      const audit = auditDb
        .query("SELECT host_contract_version, host_inbox_frontier, host_inbox_ordinal FROM watch_delegated_recovery_audit")
        .get() as Record<string, unknown>
      auditDb.close()
      expect(audit).toEqual({
        host_contract_version: 1,
        host_inbox_frontier: 1,
        host_inbox_ordinal: 4,
      })
    } finally {
      reopened.close()
    }
  })

  test("limited parent cascade persists the ordinal across reopen and refuses an ordinal-only change", () => {
    const clock = { value: 1_000 }
    const first = open(clock)
    const path = first.path
    let parent: WatchTaskRecord
    let child: WatchTaskRecord
    let source: { readonly grantID: string; readonly version: number }
    try {
      parent = enrollParent(first, clock)
      source = grant(first, parent, CHILD_A, clock)
      child = enrollChild(first, parent, source, CHILD_A, clock)
      quiesce(first, parent, clock)
      quiesce(first, child, clock)
    } finally {
      first.close()
    }

    const fence = {
      mode: "limited-correction" as const,
      deployment: "single-host-same-location" as const,
      hostContractVersion: 1,
      hostBootID: "boot-1",
      hostIncarnation: "inc-1",
      hostRevision: 1,
      hostInboxFrontier: 1,
      hostInboxOrdinal: 6,
      hostInboxCoverage: "exact" as const,
    }
    const preparing = open(clock, path)
    let prepared: Awaited<ReturnType<WatchLedger["prepareParentCascade"]>>
    try {
      for (const hostInboxOrdinal of [-1, 1.5, Number.NaN, undefined]) {
        expect(
          prepareCascade(preparing, current(preparing, parent), clock, { ...fence, hostInboxOrdinal }),
          String(hostInboxOrdinal),
        ).toMatchObject({ ok: false, code: "invalid_input" })
      }
      prepared = prepareCascade(preparing, current(preparing, parent), clock, fence)
      if (!prepared.ok) throw new Error(`${prepared.code}: ${prepared.detail}`)
      expect(prepared.value.hostFence).toMatchObject({ inboxOrdinal: 6 })
    } finally {
      preparing.close()
    }
    if (!prepared.ok) throw new Error("prepare failed")

    const reopened = open(clock, path)
    try {
      const parentNow = current(reopened, parent)
      const childNow = current(reopened, child)
      const beforeParent = reopened.show({ taskID: parent.taskID, sessionID: PARENT })
      const beforeChild = reopened.show({ taskID: child.taskID, sessionID: PARENT })
      const beforeSource = reopened.delegationGrantFor({ parentTaskID: parent.taskID, targetSessionID: CHILD_A })
      clock.value += 1
      const refused = confirmCascade(reopened, parentNow, prepared.value, clock, {
        ...fence,
        hostInboxOrdinal: 7,
      })
      expect(refused).toMatchObject({ ok: false, code: "not_granted" })
      const raw = new Database(path)
      const row = raw
        .query("SELECT consumed_at, host_inbox_ordinal FROM watch_parent_cascade_challenges WHERE challenge = ?")
        .get(prepared.value.challenge) as { consumed_at: number | null; host_inbox_ordinal: number }
      raw.close()
      expect(row).toEqual({ consumed_at: null, host_inbox_ordinal: 6 })
      expect(reopened.show({ taskID: parent.taskID, sessionID: PARENT })).toEqual(beforeParent)
      expect(reopened.show({ taskID: child.taskID, sessionID: PARENT })).toEqual(beforeChild)
      expect(reopened.delegationGrantFor({ parentTaskID: parent.taskID, targetSessionID: CHILD_A })).toEqual(
        beforeSource,
      )

      clock.value += 1
      const confirmed = confirmCascade(reopened, parentNow, prepared.value, clock, fence)
      if (!confirmed.ok) throw new Error(`${confirmed.code}: ${confirmed.detail}`)
      expect(confirmed.value.audit.hostFence).toMatchObject({ inboxOrdinal: 6 })
      expect(confirmed.value.audit.children[0]).toMatchObject({ taskStateBefore: childNow.taskState })
      const auditDb = new Database(path)
      const audit = auditDb
        .query("SELECT host_contract_version, host_inbox_ordinal FROM watch_parent_cascade_audit")
        .get() as Record<string, unknown>
      auditDb.close()
      expect(audit).toEqual({ host_contract_version: 1, host_inbox_ordinal: 6 })
    } finally {
      reopened.close()
    }
  })

  test("same-owner paused child resume activates its own new generation with host evidence", () => {
    const clock = { value: 1_000 }
    const ledger = open(clock)
    try {
      const parent = enrollParent(ledger, clock, "child-resume-parent")
      const source = grant(ledger, parent, CHILD_A, clock, "alert")
      const child = enrollChild(ledger, parent, source, CHILD_A, clock, "alert")
      const paused = ledger.control({
        taskId: child.taskID,
        callerSessionId: PARENT,
        expectedVersion: child.version,
        operation: "pause",
      })
      if (!paused.ok) throw new Error(`${paused.code}: ${paused.detail}`)
      quiesce(ledger, paused.value.task, clock)
      const host = {
        intent: "resume-monitoring",
        mode: "alert",
        hostContractVersion: 1,
        hostBootID: "boot-child",
        hostIncarnation: "inc-child",
        hostRevision: 2,
        hostInboxFrontier: 3,
        hostInboxOrdinal: 4,
        hostInboxCoverage: "exact",
      }
      const parentBefore = current(ledger, parent)
      const prepared = prepareChildRebind(
        ledger,
        current(ledger, paused.value.task),
        parentBefore,
        clock,
        host,
      )
      if (!prepared.ok) throw new Error(`${prepared.code}: ${prepared.detail}`)
      expect(prepared.value).toMatchObject({
        intent: "resume-monitoring",
        mode: "alert",
        hostFence: { inboxFrontier: 3, inboxOrdinal: 4 },
      })
      clock.value += 1
      const confirmed = confirmChildRebind(
        ledger,
        current(ledger, paused.value.task),
        parentBefore,
        prepared.value,
        clock,
        host,
      )
      if (!confirmed.ok) throw new Error(`${confirmed.code}: ${confirmed.detail}`)
      expect(confirmed.value.task).toMatchObject({
        taskID: child.taskID,
        ownerActivation: OLD_OWNER,
        generation: paused.value.task.generation + 1,
        watchState: "active",
        attemptsUsed: 0,
      })
      expect(confirmed.value.audit).toMatchObject({
        intent: "resume-monitoring",
        newGeneration: paused.value.task.generation + 1,
        hostFence: { inboxOrdinal: 4 },
      })
      expect(current(ledger, parent)).toEqual(parentBefore)
    } finally {
      ledger.close()
    }
  })

  test("schema 13 migrates four delegated tables to 14 with history, legacy NULL and canonical FKs", () => {
    const clock = { value: 1_000 }
    const ledger = open(clock)
    const path = ledger.path
    let parentID = ""
    let childID = ""
    let cascadeAuditCount = 0
    let cascadeChildRows = 0
    let cascadeGrantRows = 0
    let cascadeAuditChildRows = 0
    let childAuditCount = 0
    try {
      const setup = cascadedChild(ledger, clock)
      parentID = setup.parent.taskID
      childID = setup.child.taskID
      const prepared = prepareChildRebind(ledger, current(ledger, setup.child), current(ledger, setup.parent), clock)
      if (!prepared.ok) throw new Error(`${prepared.code}: ${prepared.detail}`)
      clock.value += 1
      const confirmed = confirmChildRebind(
        ledger,
        current(ledger, setup.child),
        current(ledger, setup.parent),
        prepared.value,
        clock,
      )
      if (!confirmed.ok) throw new Error(`${confirmed.code}: ${confirmed.detail}`)
      const inspect = new Database(path)
      cascadeAuditCount = (inspect.query("SELECT COUNT(*) AS n FROM watch_parent_cascade_audit").get() as { n: number }).n
      cascadeChildRows = (inspect.query("SELECT COUNT(*) AS n FROM watch_parent_cascade_children").get() as { n: number }).n
      cascadeGrantRows = (inspect.query("SELECT COUNT(*) AS n FROM watch_parent_cascade_grants").get() as { n: number }).n
      cascadeAuditChildRows = (inspect.query("SELECT COUNT(*) AS n FROM watch_parent_cascade_audit_children").get() as { n: number }).n
      childAuditCount = (inspect.query("SELECT COUNT(*) AS n FROM watch_delegated_recovery_audit").get() as { n: number }).n
      inspect.close()
    } finally {
      ledger.close()
    }

    downgradeToSchema13(path)
    const legacy = new Database(path)
    legacy.run(
      `INSERT INTO watch_delegated_recovery_challenges (
        challenge, task_id, caller_session_id, old_owner_activation, old_generation,
        expected_task_version, parent_task_id, parent_session_id, parent_owner_activation,
        parent_generation, expected_parent_version, new_owner_activation,
        source_grant_id, source_grant_version, source_grant_mode, target_session_id,
        scope_directory, scope_peer_scope, mode, intent, deployment_statement,
        terms_digest, review_summary, host_contract_version, host_boot_id, host_incarnation,
        host_revision, host_inbox_frontier, host_inbox_ordinal, host_inbox_coverage,
        created_at, expires_at, consumed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        "legacy-limited-null-ordinal",
        childID,
        PARENT,
        OLD_OWNER,
        1,
        1,
        parentID,
        PARENT,
        NEW_OWNER,
        1,
        1,
        NEW_OWNER,
        "legacy-source",
        1,
        "limited-correction",
        CHILD_A,
        DIRECTORY,
        SCOPE,
        "limited-correction",
        "transfer-only",
        "single-host-same-location",
        "legacy-terms",
        "legacy-review",
        1,
        "legacy-boot",
        "legacy-inc",
        1,
        1,
        null,
        "exact",
        1,
        999_999,
        1,
      ],
    )
    legacy.run(
      `INSERT INTO watch_delegated_recovery_challenges (
        challenge, task_id, caller_session_id, old_owner_activation, old_generation,
        expected_task_version, parent_task_id, parent_session_id, parent_owner_activation,
        parent_generation, expected_parent_version, new_owner_activation,
        source_grant_id, source_grant_version, source_grant_mode, target_session_id,
        scope_directory, scope_peer_scope, mode, intent, deployment_statement,
        terms_digest, review_summary, host_contract_version, host_boot_id, host_incarnation,
        host_revision, host_inbox_frontier, host_inbox_ordinal, host_inbox_coverage,
        created_at, expires_at, consumed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, NULL, NULL, NULL, NULL, NULL, NULL, NULL, ?, ?, NULL)`,
      [
        "legacy-alert-open",
        childID,
        PARENT,
        OLD_OWNER,
        1,
        1,
        parentID,
        PARENT,
        NEW_OWNER,
        1,
        1,
        NEW_OWNER,
        "legacy-source",
        1,
        "alert",
        CHILD_A,
        DIRECTORY,
        SCOPE,
        "alert",
        "transfer-only",
        "legacy-alert-terms",
        "legacy-alert-review",
        2,
        999_999,
      ],
    )
    legacy.close()

    const reopened = openWatchLedger({ path, busyTimeoutMs: 2_000, openAttempts: 20, now: () => clock.value })
    if (!reopened.ok) throw new Error(`${reopened.code}: ${reopened.detail}`)
    try {
      const inspect = new Database(path)
      const version = inspect.query("SELECT value FROM meta WHERE key = 'schema_version'").get() as {
        value: string
      }
      expect(version.value).toBe("14")
      for (const table of [
        "watch_delegated_recovery_challenges",
        "watch_delegated_recovery_audit",
        "watch_parent_cascade_challenges",
        "watch_parent_cascade_audit",
      ]) {
        const row = inspect
          .query("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?")
          .get(table) as { sql: string }
        expect(row.sql).toContain("resume-monitoring")
      }
      expect(cascadeAuditCount).toBeGreaterThan(0)
      expect(cascadeAuditChildRows).toBeGreaterThan(0)
      for (const [table, expected] of [
        ["watch_parent_cascade_children", cascadeChildRows],
        ["watch_parent_cascade_grants", cascadeGrantRows],
        ["watch_parent_cascade_audit_children", cascadeAuditChildRows],
      ] as const) {
        expect(
          (inspect.query(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n,
          table,
        ).toBe(expected)
      }
      expect(
        (inspect.query("SELECT COUNT(*) AS n FROM watch_parent_cascade_audit").get() as { n: number }).n,
      ).toBe(cascadeAuditCount)
      expect(
        (inspect.query("SELECT COUNT(*) AS n FROM watch_delegated_recovery_audit").get() as { n: number }).n,
      ).toBe(childAuditCount)
      const legacyRow = inspect
        .query(
          "SELECT host_inbox_ordinal, intent FROM watch_delegated_recovery_challenges WHERE challenge = 'legacy-limited-null-ordinal'",
        )
        .get() as { host_inbox_ordinal: number | null; intent: string }
      expect(legacyRow).toEqual({ host_inbox_ordinal: null, intent: "transfer-only" })
      const legacyAlert = inspect
        .query(
          "SELECT challenge, terms_digest, consumed_at FROM watch_delegated_recovery_challenges WHERE challenge = 'legacy-alert-open'",
        )
        .get() as { challenge: string; terms_digest: string; consumed_at: number | null }
      expect(legacyAlert).toEqual({
        challenge: "legacy-alert-open",
        terms_digest: "legacy-alert-terms",
        consumed_at: null,
      })
      expect(inspect.query("PRAGMA foreign_key_check").all()).toEqual([])
      for (const [table, expected] of [
        ["watch_parent_cascade_children", "watch_parent_cascade_challenges"],
        ["watch_parent_cascade_grants", "watch_parent_cascade_challenges"],
        ["watch_parent_cascade_audit_children", "watch_parent_cascade_audit"],
      ] as const) {
        const fks = inspect.query(`PRAGMA foreign_key_list(${table})`).all() as Array<{ table: string }>
        expect(fks.some((fk) => fk.table === expected), table).toBe(true)
      }
      inspect.close()
    } finally {
      reopened.ledger.close()
    }

    const again = openWatchLedger({ path, busyTimeoutMs: 2_000, openAttempts: 20, now: () => clock.value })
    if (!again.ok) throw new Error(`${again.code}: ${again.detail}`)
    try {
      expect(again.ledger.show({ taskID: parentID, sessionID: PARENT })).toMatchObject({ ok: true })
    } finally {
      again.ledger.close()
    }
  })

  test("schema 14 refuses an unmanaged index before rebuilding and stays at 13", () => {
    const clock = { value: 1_000 }
    const ledger = open(clock)
    const path = ledger.path
    try {
      enrollParent(ledger, clock)
    } finally {
      ledger.close()
    }
    downgradeToSchema13(path)
    const raw = new Database(path)
    raw.run("CREATE INDEX extra_delegated_challenge_index ON watch_delegated_recovery_challenges(task_id)")
    raw.close()
    const refused = openWatchLedger({ path, busyTimeoutMs: 2_000, openAttempts: 1, now: () => clock.value })
    expect(refused).toMatchObject({ ok: false, code: "unsupported_schema" })
    const inspect = new Database(path)
    const version = inspect.query("SELECT value FROM meta WHERE key = 'schema_version'").get() as {
      value: string
    }
    const sql = inspect
      .query("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'watch_delegated_recovery_challenges'")
      .get() as { sql: string }
    inspect.close()
    expect(version.value).toBe("13")
    expect(sql.sql).not.toContain("resume-monitoring")

    const cleanup = new Database(path)
    cleanup.run("DROP INDEX extra_delegated_challenge_index")
    cleanup.close()
    const reopened = openWatchLedger({ path, busyTimeoutMs: 2_000, openAttempts: 20, now: () => clock.value })
    if (!reopened.ok) throw new Error(`${reopened.code}: ${reopened.detail}`)
    reopened.ledger.close()
  })

  test("cross-owner paused child resume activates with the parent's host fence neutral", () => {
    const clock = { value: 1_000 }
    const ledger = open(clock)
    try {
      const setup = cascadedChild(ledger, clock)
      const host = {
        intent: "resume-monitoring",
        mode: "alert",
        hostContractVersion: 1,
        hostBootID: "boot-child",
        hostIncarnation: "inc-child",
        hostRevision: 2,
        hostInboxFrontier: 3,
        hostInboxOrdinal: 4,
        hostInboxCoverage: "exact",
      }
      const child = current(ledger, setup.child)
      const parent = current(ledger, setup.parent)
      const prepared = prepareChildRebind(ledger, child, parent, clock, host)
      if (!prepared.ok) throw new Error(`${prepared.code}: ${prepared.detail}`)
      clock.value += 1
      const confirmed = confirmChildRebind(ledger, child, parent, prepared.value, clock, host)
      if (!confirmed.ok) throw new Error(`${confirmed.code}: ${confirmed.detail}`)
      expect(confirmed.value.task).toMatchObject({
        ownerActivation: NEW_OWNER,
        generation: child.generation + 1,
        watchState: "active",
      })
      expect(confirmed.value.audit).toMatchObject({
        intent: "resume-monitoring",
        hostFence: { inboxOrdinal: 4 },
      })
    } finally {
      ledger.close()
    }
  })

  test("limited child resume signs a new generation derived grant without inheriting", () => {
    const clock = { value: 1_000 }
    const ledger = open(clock)
    try {
      const parent = enrollParent(ledger, clock, "child-resume-limited-parent")
      const source = grant(ledger, parent, CHILD_A, clock, "limited-correction")
      const child = enrollChild(ledger, parent, source, CHILD_A, clock, "limited-correction")
      const old = ledger.correction(child.taskID)
      if (!old.ok || old.value.grant === null) throw new Error("old derived grant missing")
      const paused = ledger.control({
        taskId: child.taskID,
        callerSessionId: PARENT,
        expectedVersion: child.version,
        operation: "pause",
      })
      if (!paused.ok) throw new Error(`${paused.code}: ${paused.detail}`)
      quiesce(ledger, paused.value.task, clock)
      const host = {
        intent: "resume-monitoring",
        mode: "limited-correction",
        deployment: "single-host-same-location",
        hostContractVersion: 1,
        hostBootID: "boot-child",
        hostIncarnation: "inc-child",
        hostRevision: 2,
        hostInboxFrontier: 3,
        hostInboxOrdinal: 4,
        hostInboxCoverage: "exact",
      }
      const prepared = prepareChildRebind(
        ledger,
        current(ledger, paused.value.task),
        current(ledger, parent),
        clock,
        host,
      )
      if (!prepared.ok) throw new Error(`${prepared.code}: ${prepared.detail}`)
      clock.value += 1
      const confirmed = confirmChildRebind(
        ledger,
        current(ledger, paused.value.task),
        current(ledger, parent),
        prepared.value,
        clock,
        host,
      )
      if (!confirmed.ok) throw new Error(`${confirmed.code}: ${confirmed.detail}`)
      expect(confirmed.value.task).toMatchObject({
        mode: "limited-correction",
        watchState: "active",
        generation: paused.value.task.generation + 1,
      })
      const newGrant = ledger.correction(child.taskID)
      if (!newGrant.ok || newGrant.value.grant === null) throw new Error("new derived grant missing")
      expect(newGrant.value.grant).toMatchObject({
        state: "granted",
        generation: paused.value.task.generation + 1,
      })
      expect(newGrant.value.grant.grantID).not.toBe(old.value.grant.grantID)
      expect(confirmed.value.audit.oldDerivedGrantID).toBe(old.value.grant.grantID)
      expect(confirmed.value.audit.newDerivedGrantID).toBe(newGrant.value.grant.grantID)
    } finally {
      ledger.close()
    }
  })

  test("child resume refuses an uncleared wait, a changed child fence and a second confirmation", () => {
    const clock = { value: 1_000 }
    const ledger = open(clock)
    try {
      const parent = enrollParent(ledger, clock, "child-resume-wait-parent")
      const source = grant(ledger, parent, CHILD_A, clock, "alert")
      const child = enrollChild(ledger, parent, source, CHILD_A, clock, "alert")
      const began = ledger.report({
        taskId: child.taskID,
        callerSessionId: CHILD_A,
        expectedVersion: child.version,
        reportId: "child-resume-wait-begin",
        kind: "begin",
        evidence: {},
      })
      if (!began.ok) throw new Error(`${began.code}: ${began.detail}`)
      const paused = ledger.control({
        taskId: child.taskID,
        callerSessionId: PARENT,
        expectedVersion: began.value.task.version,
        operation: "pause",
      })
      if (!paused.ok) throw new Error(`${paused.code}: ${paused.detail}`)
      quiesce(ledger, paused.value.task, clock)
      const reported = ledger.report({
        taskId: child.taskID,
        callerSessionId: CHILD_A,
        expectedVersion: paused.value.task.version,
        reportId: "child-resume-wait",
        kind: "waiting",
        evidence: {
          waitKind: "human",
          waitFor: "a reply",
          reason: "waiting for the user",
          reference: "wait-ref",
          waitID: "child-wait",
          waitUntil: 1,
        },
      })
      if (!reported.ok) throw new Error(`${reported.code}: ${reported.detail}`)
      const host = {
        intent: "resume-monitoring",
        mode: "alert",
        hostContractVersion: 1,
        hostBootID: "boot-child",
        hostIncarnation: "inc-child",
        hostRevision: 2,
        hostInboxFrontier: 3,
        hostInboxOrdinal: 4,
        hostInboxCoverage: "exact",
      }
      expect(
        prepareChildRebind(ledger, current(ledger, reported.value.task), current(ledger, parent), clock, host),
      ).toMatchObject({ ok: false, code: "invalid_transition" })
      const cleared = ledger.report({
        taskId: child.taskID,
        callerSessionId: CHILD_A,
        expectedVersion: reported.value.task.version,
        reportId: "child-resume-clear",
        kind: "progress",
        evidence: {
          summary: "reply arrived",
          reference: "clear-ref",
          clearsWaitID: "child-wait",
          clearEvidence: "the user replied",
        },
      })
      if (!cleared.ok) throw new Error(`${cleared.code}: ${cleared.detail}`)
      const prepared = prepareChildRebind(
        ledger,
        current(ledger, cleared.value.task),
        current(ledger, parent),
        clock,
        host,
      )
      if (!prepared.ok) throw new Error(`${prepared.code}: ${prepared.detail}`)
      clock.value += 1
      const changed = confirmChildRebind(
        ledger,
        current(ledger, cleared.value.task),
        current(ledger, parent),
        prepared.value,
        clock,
        { ...host, hostInboxOrdinal: 5 },
      )
      expect(changed).toMatchObject({ ok: false, code: "not_granted" })
      const raw = new Database(ledger.path)
      const row = raw
        .query("SELECT consumed_at FROM watch_delegated_recovery_challenges WHERE challenge = ?")
        .get(prepared.value.challenge) as { consumed_at: number | null }
      raw.close()
      expect(row.consumed_at).toBeNull()
      const confirmed = confirmChildRebind(
        ledger,
        current(ledger, cleared.value.task),
        current(ledger, parent),
        prepared.value,
        clock,
        host,
      )
      if (!confirmed.ok) throw new Error(`${confirmed.code}: ${confirmed.detail}`)
      expect(
        confirmChildRebind(
          ledger,
          current(ledger, cleared.value.task),
          current(ledger, parent),
          prepared.value,
          clock,
          host,
        ),
      ).toMatchObject({ ok: false, code: "grant_expired" })
    } finally {
      ledger.close()
    }
  })

  test("child resume keeps three real spent attempts and their episode rows", () => {
    const clock = { value: 1_000 }
    const ledger = open(clock)
    try {
      const parent = enrollParent(ledger, clock, "child-resume-budget-parent")
      const source = grant(ledger, parent, CHILD_A, clock, "limited-correction")
      const child = enrollChild(ledger, parent, source, CHILD_A, clock, "limited-correction")
      const began = ledger.report({
        taskId: child.taskID,
        callerSessionId: CHILD_A,
        expectedVersion: child.version,
        reportId: "child-resume-budget-begin",
        kind: "begin",
        evidence: {},
      })
      if (!began.ok) throw new Error(`${began.code}: ${began.detail}`)
      let task = began.value.task
      const policy = { observationMs: 10, windowMs: 10_000 }
      for (let index = 1; index <= 3; index += 1) {
        const reserved = ledger.reserveCorrection({
          taskId: task.taskID,
          callerSessionId: PARENT,
          ownerActivation: OLD_OWNER,
          expectedVersion: task.version,
          generation: task.generation,
          reservationId: `child-budget-${index}`,
          at: clock.value,
          policy,
        })
        if (!reserved.ok) throw new Error(`${reserved.code}: ${reserved.detail}`)
        task = reserved.value.task
        const aborted = ledger.abortCorrection({
          taskId: task.taskID,
          reservationId: `child-budget-${index}`,
          ownerActivation: OLD_OWNER,
          expectedVersion: task.version,
          generation: task.generation,
          at: clock.value,
        })
        if (!aborted.ok) throw new Error(`${aborted.code}: ${aborted.detail}`)
        clock.value += policy.observationMs + 1
      }
      expect(task.attemptsUsed).toBe(3)
      const before = ledger.correction(child.taskID)
      if (!before.ok) throw new Error(`${before.code}: ${before.detail}`)
      const attemptsBefore = before.value.attempts
      const paused = ledger.control({
        taskId: task.taskID,
        callerSessionId: PARENT,
        expectedVersion: task.version,
        operation: "pause",
      })
      if (!paused.ok) throw new Error(`${paused.code}: ${paused.detail}`)
      quiesce(ledger, paused.value.task, clock)
      const host = {
        intent: "resume-monitoring",
        mode: "limited-correction",
        deployment: "single-host-same-location",
        hostContractVersion: 1,
        hostBootID: "boot-child",
        hostIncarnation: "inc-child",
        hostRevision: 2,
        hostInboxFrontier: 3,
        hostInboxOrdinal: 4,
        hostInboxCoverage: "exact",
      }
      const prepared = prepareChildRebind(ledger, current(ledger, paused.value.task), current(ledger, parent), clock, host)
      if (!prepared.ok) throw new Error(`${prepared.code}: ${prepared.detail}`)
      clock.value += 1
      const confirmed = confirmChildRebind(
        ledger,
        current(ledger, paused.value.task),
        current(ledger, parent),
        prepared.value,
        clock,
        host,
      )
      if (!confirmed.ok) throw new Error(`${confirmed.code}: ${confirmed.detail}`)
      expect(confirmed.value.task.attemptsUsed).toBe(3)
      const after = ledger.correction(child.taskID)
      if (!after.ok) throw new Error(`${after.code}: ${after.detail}`)
      expect(after.value.attempts).toEqual(attemptsBefore)
      const fourth = ledger.reserveCorrection({
        taskId: child.taskID,
        callerSessionId: PARENT,
        ownerActivation: OLD_OWNER,
        expectedVersion: confirmed.value.task.version,
        generation: confirmed.value.task.generation,
        reservationId: "child-budget-4",
        at: clock.value + 1,
        policy,
      })
      expect(fourth).toMatchObject({ ok: false, code: "attempt_limit" })
    } finally {
      ledger.close()
    }
  })

  test("schema 14 refuses a changed identity and restores foreign key enforcement", () => {
    const clock = { value: 1_000 }
    const ledger = open(clock)
    const path = ledger.path
    try {
      enrollParent(ledger, clock, "schema-14-identity")
    } finally {
      ledger.close()
    }
    downgradeToSchema13(path)
    const raw = new Database(path)
    expect(() =>
      migrateSchema13To14(raw, {
        ledgerId: "foreign-ledger",
        canonicalPath: path,
        protocolVersion: 1,
      }),
    ).toThrow()
    const version = raw.query("SELECT value FROM meta WHERE key = 'schema_version'").get() as {
      value: string
    }
    const fk = raw.query("PRAGMA foreign_keys").get() as { foreign_keys?: number }
    const sql = raw
      .query("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'watch_delegated_recovery_challenges'")
      .get() as { sql: string }
    raw.close()
    expect(version.value).toBe("13")
    expect(fk.foreign_keys).toBe(1)
    expect(sql.sql).not.toContain("resume-monitoring")
  })

  test("schema 14 restores foreign key enforcement when the post-disable pragma read fails", () => {
    const clock = { value: 1_000 }
    const ledger = open(clock)
    const path = ledger.path
    const ledgerId = ledger.ledgerId
    let parentID = ""
    let cascadeAuditID = ""
    try {
      const setup = cascadedChild(ledger, clock)
      parentID = setup.parent.taskID
      const inspect = new Database(path)
      cascadeAuditID = (
        inspect.query("SELECT cascade_id FROM watch_parent_cascade_audit ORDER BY confirmed_at LIMIT 1").get() as {
          cascade_id: string
        }
      ).cascade_id
      inspect.close()
    } finally {
      ledger.close()
    }
    downgradeToSchema13(path)

    const broken = new Database(path)
    expect(() =>
      migrateSchema13To14(failFirstForeignKeysRead(broken), {
        ledgerId,
        canonicalPath: path,
        protocolVersion: 1,
      }),
    ).toThrow(/injected foreign_keys read failure/)
    const version = broken.query("SELECT value FROM meta WHERE key = 'schema_version'").get() as {
      value: string
    }
    const fk = broken.query("PRAGMA foreign_keys").get() as { foreign_keys?: number }
    const sql = broken
      .query("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'watch_delegated_recovery_challenges'")
      .get() as { sql: string }
    const audits = broken.query("SELECT cascade_id FROM watch_parent_cascade_audit").all()
    broken.close()
    expect(version.value).toBe("13")
    expect(fk.foreign_keys).toBe(1)
    expect(sql.sql).not.toContain("resume-monitoring")
    expect(audits).toEqual([{ cascade_id: cascadeAuditID }])

    // With the fault gone the same database completes the real 13→14 copy.
    const reopened = openWatchLedger({ path, busyTimeoutMs: 2_000, openAttempts: 20, now: () => clock.value })
    if (!reopened.ok) throw new Error(`${reopened.code}: ${reopened.detail}`)
    try {
      const inspect = new Database(path)
      const migrated = inspect.query("SELECT value FROM meta WHERE key = 'schema_version'").get() as {
        value: string
      }
      const migratedAudits = inspect.query("SELECT cascade_id FROM watch_parent_cascade_audit").all()
      inspect.close()
      expect(migrated.value).toBe("14")
      expect(migratedAudits).toEqual(audits)
      expect(reopened.ledger.show({ taskID: parentID, sessionID: PARENT })).toMatchObject({ ok: true })
    } finally {
      reopened.ledger.close()
    }
  })

  test("parent cascade resume activates the parent and keeps both paused children", () => {
    const clock = { value: 1_000 }
    const ledger = open(clock)
    try {
      const setup = pausedCascade(ledger, clock)
      const host = cascadeResumeHost()
      const prepared = prepareCascade(ledger, setup.parent, clock, {
        oldOwnerActivation: OLD_OWNER,
        newOwnerActivation: OLD_OWNER,
        oldGeneration: setup.parent.generation,
        expectedVersion: setup.parent.version,
        ...host,
      })
      if (!prepared.ok) throw new Error(`${prepared.code}: ${prepared.detail}`)
      expect(prepared.value).toMatchObject({ intent: "resume-monitoring", mode: "alert" })
      clock.value += 1
      const confirmed = confirmCascade(ledger, setup.parent, prepared.value, clock, {
        oldOwnerActivation: OLD_OWNER,
        newOwnerActivation: OLD_OWNER,
        oldGeneration: setup.parent.generation,
        expectedVersion: setup.parent.version,
        ...host,
      })
      if (!confirmed.ok) throw new Error(`${confirmed.code}: ${confirmed.detail}`)
      expect(confirmed.value.parent).toMatchObject({
        ownerActivation: OLD_OWNER,
        generation: setup.parent.generation + 1,
        version: setup.parent.version + 1,
        watchState: "active",
        mode: "alert",
      })
      for (const child of setup.children) {
        const after = current(ledger, child)
        expect(after).toMatchObject({
          ownerActivation: OLD_OWNER,
          generation: child.generation,
          version: child.version + 1,
          watchState: "paused",
        })
      }
      const grants = ledger.delegationGrantsFor(setup.parent.taskID)
      if (!grants.ok) throw new Error(`${grants.code}: ${grants.detail}`)
      expect(grants.value.every((grant) => grant.state === "revoked")).toBe(true)
      const raw = new Database(ledger.path)
      const audit = raw
        .query("SELECT intent, host_inbox_ordinal FROM watch_parent_cascade_audit ORDER BY confirmed_at DESC LIMIT 1")
        .get() as { intent: string; host_inbox_ordinal: number }
      raw.close()
      expect(audit).toEqual({ intent: "resume-monitoring", host_inbox_ordinal: 4 })
    } finally {
      ledger.close()
    }
  })

  test("same-owner active resume, same-owner transfer and an uncleared parent wait are refused", () => {
    const clock = { value: 1_000 }
    const ledger = open(clock)
    try {
      const activeParent = enrollParent(ledger, clock, "parent-resume-active")
      const activeSource = grant(ledger, activeParent, CHILD_A, clock, "alert")
      const activeChild = enrollChild(ledger, activeParent, activeSource, CHILD_A, clock, "alert")
      quiesce(ledger, activeParent, clock)
      const pausedChild = ledger.control({
        taskId: activeChild.taskID,
        callerSessionId: PARENT,
        expectedVersion: activeChild.version,
        operation: "pause",
      })
      if (!pausedChild.ok) throw new Error(`${pausedChild.code}: ${pausedChild.detail}`)
      quiesce(ledger, pausedChild.value.task, clock)
      const active = {
        oldOwnerActivation: OLD_OWNER,
        newOwnerActivation: OLD_OWNER,
        oldGeneration: activeParent.generation,
        expectedVersion: activeParent.version,
        ...cascadeResumeHost(),
      }
      expect(prepareCascade(ledger, activeParent, clock, active)).toMatchObject({
        ok: false,
        code: "invalid_input",
      })
      expect(
        prepareCascade(ledger, activeParent, clock, {
          ...active,
          intent: "transfer-only",
          hostContractVersion: undefined,
          hostBootID: undefined,
          hostIncarnation: undefined,
          hostRevision: undefined,
          hostInboxFrontier: undefined,
          hostInboxOrdinal: undefined,
          hostInboxCoverage: undefined,
        }),
      ).toMatchObject({ ok: false, code: "invalid_input" })

      const pausedForWait = ledger.control({
        taskId: activeParent.taskID,
        callerSessionId: PARENT,
        expectedVersion: activeParent.version,
        operation: "pause",
      })
      if (!pausedForWait.ok) throw new Error(`${pausedForWait.code}: ${pausedForWait.detail}`)
      const began = ledger.report({
        taskId: activeParent.taskID,
        callerSessionId: PARENT,
        expectedVersion: pausedForWait.value.task.version,
        reportId: "parent-resume-begin",
        kind: "begin",
        evidence: {},
      })
      if (!began.ok) throw new Error(`${began.code}: ${began.detail}`)
      const waiting = ledger.report({
        taskId: activeParent.taskID,
        callerSessionId: PARENT,
        expectedVersion: began.value.task.version,
        reportId: "parent-resume-wait",
        kind: "waiting",
        evidence: {
          waitKind: "human",
          waitFor: "a reply",
          reason: "waiting for the user",
          reference: "wait-ref",
          waitID: "parent-wait",
          waitUntil: 1,
        },
      })
      if (!waiting.ok) throw new Error(`${waiting.code}: ${waiting.detail}`)
      expect(
        prepareCascade(ledger, waiting.value.task, clock, {
          oldOwnerActivation: OLD_OWNER,
          newOwnerActivation: OLD_OWNER,
          oldGeneration: waiting.value.task.generation,
          expectedVersion: waiting.value.task.version,
          ...cascadeResumeHost(),
        }),
      ).toMatchObject({ ok: false, code: "invalid_transition" })
    } finally {
      ledger.close()
    }
  })

  test("parent cascade resume refuses a changed source or host and does not consume the challenge", () => {
    const clock = { value: 1_000 }
    const ledger = open(clock)
    try {
      const setup = pausedCascade(ledger, clock, [CHILD_A])
      const host = cascadeResumeHost()
      const prepared = prepareCascade(ledger, setup.parent, clock, {
        oldOwnerActivation: OLD_OWNER,
        newOwnerActivation: OLD_OWNER,
        oldGeneration: setup.parent.generation,
        expectedVersion: setup.parent.version,
        ...host,
      })
      if (!prepared.ok) throw new Error(`${prepared.code}: ${prepared.detail}`)
      clock.value += 1
      const wrongHost = confirmCascade(ledger, setup.parent, prepared.value, clock, {
        oldOwnerActivation: OLD_OWNER,
        newOwnerActivation: OLD_OWNER,
        oldGeneration: setup.parent.generation,
        expectedVersion: setup.parent.version,
        ...host,
        hostInboxOrdinal: 5,
      })
      expect(wrongHost).toMatchObject({ ok: false, code: "not_granted" })
      const raw = new Database(ledger.path)
      const unconsumed = raw
        .query("SELECT consumed_at FROM watch_parent_cascade_challenges WHERE challenge = ?")
        .get(prepared.value.challenge) as { consumed_at: number | null }
      raw.close()
      expect(unconsumed.consumed_at).toBeNull()
      expect(current(ledger, setup.parent).watchState).toBe("paused")

      const revoked = ledger.revokeDelegationGrant({
        parentTaskId: setup.parent.taskID,
        targetSessionId: CHILD_A,
        callerSessionId: PARENT,
        ownerActivation: OLD_OWNER,
        expectedVersion: setup.parent.version,
        at: clock.value,
      })
      if (!revoked.ok) throw new Error(`${revoked.code}: ${revoked.detail}`)
      const afterRevoke = confirmCascade(ledger, setup.parent, prepared.value, clock, {
        oldOwnerActivation: OLD_OWNER,
        newOwnerActivation: OLD_OWNER,
        oldGeneration: setup.parent.generation,
        expectedVersion: setup.parent.version,
        ...host,
      })
      expect(afterRevoke).toMatchObject({ ok: false, code: "stale_version" })
      const rawAgain = new Database(ledger.path)
      const stillUnconsumed = rawAgain
        .query("SELECT consumed_at FROM watch_parent_cascade_challenges WHERE challenge = ?")
        .get(prepared.value.challenge) as { consumed_at: number | null }
      rawAgain.close()
      expect(stillUnconsumed.consumed_at).toBeNull()
      expect(current(ledger, setup.parent)).toMatchObject({
        watchState: "paused",
        generation: setup.parent.generation,
        version: setup.parent.version,
      })
    } finally {
      ledger.close()
    }
  })

  test("cross-owner active parent cascade resume keeps the full reviewed baseline", () => {
    const clock = { value: 1_000 }
    const ledger = open(clock)
    try {
      const parent = enrollParent(ledger, clock, "parent-resume-cross-owner")
      const source = grant(ledger, parent, CHILD_A, clock, "alert")
      const child = enrollChild(ledger, parent, source, CHILD_A, clock, "alert")
      quiesce(ledger, parent, clock)
      quiesce(ledger, child, clock)
      const host = cascadeResumeHost()
      const prepared = prepareCascade(ledger, parent, clock, {
        oldOwnerActivation: OLD_OWNER,
        newOwnerActivation: NEW_OWNER,
        oldGeneration: parent.generation,
        expectedVersion: parent.version,
        ...host,
      })
      if (!prepared.ok) throw new Error(`${prepared.code}: ${prepared.detail}`)
      clock.value += 1
      const confirmed = confirmCascade(ledger, parent, prepared.value, clock, {
        oldOwnerActivation: OLD_OWNER,
        newOwnerActivation: NEW_OWNER,
        oldGeneration: parent.generation,
        expectedVersion: parent.version,
        ...host,
      })
      if (!confirmed.ok) throw new Error(`${confirmed.code}: ${confirmed.detail}`)
      expect(confirmed.value.parent).toMatchObject({
        ownerActivation: NEW_OWNER,
        generation: parent.generation + 1,
        watchState: "active",
      })
      expect(current(ledger, child)).toMatchObject({
        ownerActivation: OLD_OWNER,
        generation: child.generation,
        version: child.version + 1,
        watchState: "paused",
      })
    } finally {
      ledger.close()
    }
  })

  test("parent cascade resume preserves three real spent attempts and their episodes", () => {
    const clock = { value: 1_000 }
    const ledger = open(clock)
    try {
      const parent = enrollParent(ledger, clock, "parent-resume-budget")
      const source = grant(ledger, parent, CHILD_A, clock, "alert")
      const child = enrollChild(ledger, parent, source, CHILD_A, clock, "alert")
      const grantPrepared = ledger.prepareCorrectionGrant({
        taskId: parent.taskID,
        callerSessionId: PARENT,
        ownerActivation: OLD_OWNER,
        expectedVersion: parent.version,
        reviewSummary: WATCH_CORRECTION_TERMS,
        deployment: "single-host-same-location",
        at: clock.value,
      })
      if (!grantPrepared.ok) throw new Error(`${grantPrepared.code}: ${grantPrepared.detail}`)
      const grantConfirmed = ledger.confirmCorrectionGrant({
        challenge: grantPrepared.value.challenge,
        taskId: parent.taskID,
        callerSessionId: PARENT,
        ownerActivation: OLD_OWNER,
        expectedVersion: grantPrepared.value.expectedVersion,
        generation: grantPrepared.value.generation,
        termsDigest: grantPrepared.value.termsDigest,
        deployment: "single-host-same-location",
        at: clock.value,
      })
      if (!grantConfirmed.ok) throw new Error(`${grantConfirmed.code}: ${grantConfirmed.detail}`)
      const began = ledger.report({
        taskId: parent.taskID,
        callerSessionId: PARENT,
        expectedVersion: grantConfirmed.value.task.version,
        reportId: "parent-resume-budget-begin",
        kind: "begin",
        evidence: {},
      })
      if (!began.ok) throw new Error(`${began.code}: ${began.detail}`)
      let task = began.value.task
      const policy = { observationMs: 10, windowMs: 10_000 }
      for (let index = 1; index <= 3; index += 1) {
        const reserved = ledger.reserveCorrection({
          taskId: task.taskID,
          callerSessionId: PARENT,
          ownerActivation: OLD_OWNER,
          expectedVersion: task.version,
          generation: task.generation,
          reservationId: `parent-budget-${index}`,
          at: clock.value,
          policy,
        })
        if (!reserved.ok) throw new Error(`${reserved.code}: ${reserved.detail}`)
        task = reserved.value.task
        const aborted = ledger.abortCorrection({
          taskId: task.taskID,
          reservationId: `parent-budget-${index}`,
          ownerActivation: OLD_OWNER,
          expectedVersion: task.version,
          generation: task.generation,
          at: clock.value,
        })
        if (!aborted.ok) throw new Error(`${aborted.code}: ${aborted.detail}`)
        clock.value += policy.observationMs + 1
      }
      expect(task.attemptsUsed).toBe(3)
      const pause = (target: WatchTaskRecord): WatchTaskRecord => {
        const paused = ledger.control({
          taskId: target.taskID,
          callerSessionId: PARENT,
          expectedVersion: target.version,
          operation: "pause",
        })
        if (!paused.ok) throw new Error(`${paused.code}: ${paused.detail}`)
        quiesce(ledger, paused.value.task, clock)
        return paused.value.task
      }
      const pausedParent = pause(task)
      const pausedChild = pause(child)
      const attemptsBefore = ledger.correction(parent.taskID)
      if (!attemptsBefore.ok) throw new Error(`${attemptsBefore.code}: ${attemptsBefore.detail}`)
      const host = cascadeResumeHost()
      const prepared = prepareCascade(ledger, pausedParent, clock, {
        oldOwnerActivation: OLD_OWNER,
        newOwnerActivation: OLD_OWNER,
        oldGeneration: pausedParent.generation,
        expectedVersion: pausedParent.version,
        ...host,
        mode: "limited-correction",
        deployment: "single-host-same-location",
      })
      if (!prepared.ok) throw new Error(`${prepared.code}: ${prepared.detail}`)
      clock.value += 1
      const confirmed = confirmCascade(ledger, pausedParent, prepared.value, clock, {
        oldOwnerActivation: OLD_OWNER,
        newOwnerActivation: OLD_OWNER,
        oldGeneration: pausedParent.generation,
        expectedVersion: pausedParent.version,
        ...host,
        mode: "limited-correction",
        deployment: "single-host-same-location",
      })
      if (!confirmed.ok) throw new Error(`${confirmed.code}: ${confirmed.detail}`)
      expect(confirmed.value.parent.attemptsUsed).toBe(3)
      const attemptsAfter = ledger.correction(parent.taskID)
      if (!attemptsAfter.ok) throw new Error(`${attemptsAfter.code}: ${attemptsAfter.detail}`)
      expect(attemptsAfter.value.attempts).toEqual(attemptsBefore.value.attempts)
      expect(current(ledger, pausedChild).attemptsUsed).toBe(0)
      const fourth = ledger.reserveCorrection({
        taskId: parent.taskID,
        callerSessionId: PARENT,
        ownerActivation: OLD_OWNER,
        expectedVersion: confirmed.value.parent.version,
        generation: confirmed.value.parent.generation,
        reservationId: "parent-budget-4",
        at: clock.value + 1,
        policy,
      })
      expect(fourth).toMatchObject({ ok: false, code: "attempt_limit" })
    } finally {
      ledger.close()
    }
  })

  test("parent cascade confirm refuses intent mismatch in both directions before mutation", () => {
    for (const direction of ["resume-to-transfer", "transfer-to-resume"] as const) {
      const clock = { value: 1_000 }
      const ledger = open(clock)
      try {
        const setup = pausedCascade(ledger, clock, [CHILD_A], "limited-correction")
        const preparedIntent = direction === "resume-to-transfer" ? "resume-monitoring" : "transfer-only"
        const confirmIntent = direction === "resume-to-transfer" ? "transfer-only" : "resume-monitoring"
        const prepared = prepareCascade(ledger, setup.parent, clock, {
          oldOwnerActivation: OLD_OWNER,
          newOwnerActivation: NEW_OWNER,
          oldGeneration: setup.parent.generation,
          expectedVersion: setup.parent.version,
          mode: "limited-correction",
          intent: preparedIntent,
          deployment: "single-host-same-location",
          hostContractVersion: 1,
          hostBootID: "boot-parent",
          hostIncarnation: "inc-parent",
          hostRevision: 2,
          hostInboxFrontier: 3,
          hostInboxOrdinal: 4,
          hostInboxCoverage: "exact",
        })
        if (!prepared.ok) throw new Error(`${prepared.code}: ${prepared.detail}`)
        const beforeParent = current(ledger, setup.parent)
        const beforeChild = current(ledger, setup.children[0]!)
        const beforeGrants = ledger.delegationGrantsFor(setup.parent.taskID)
        if (!beforeGrants.ok) throw new Error(`${beforeGrants.code}: ${beforeGrants.detail}`)
        clock.value += 1
        const wrong = confirmCascade(ledger, setup.parent, prepared.value, clock, {
          oldOwnerActivation: OLD_OWNER,
          newOwnerActivation: NEW_OWNER,
          oldGeneration: setup.parent.generation,
          expectedVersion: setup.parent.version,
          mode: "limited-correction",
          intent: confirmIntent,
          deployment: "single-host-same-location",
          hostContractVersion: 1,
          hostBootID: "boot-parent",
          hostIncarnation: "inc-parent",
          hostRevision: 2,
          hostInboxFrontier: 3,
          hostInboxOrdinal: 4,
          hostInboxCoverage: "exact",
        })
        expect(wrong).toMatchObject({ ok: false, code: "grant_expired" })
        const raw = new Database(ledger.path)
        const unconsumed = raw
          .query("SELECT consumed_at FROM watch_parent_cascade_challenges WHERE challenge = ?")
          .get(prepared.value.challenge) as { consumed_at: number | null }
        raw.close()
        expect(unconsumed.consumed_at).toBeNull()
        expect(current(ledger, setup.parent)).toEqual(beforeParent)
        expect(current(ledger, setup.children[0]!)).toEqual(beforeChild)
        const afterGrants = ledger.delegationGrantsFor(setup.parent.taskID)
        if (!afterGrants.ok) throw new Error(`${afterGrants.code}: ${afterGrants.detail}`)
        expect(afterGrants.value).toEqual(beforeGrants.value)

        // The same canonical challenge still confirms with its requested intent.
        const correct = confirmCascade(ledger, setup.parent, prepared.value, clock, {
          oldOwnerActivation: OLD_OWNER,
          newOwnerActivation: NEW_OWNER,
          oldGeneration: setup.parent.generation,
          expectedVersion: setup.parent.version,
          mode: "limited-correction",
          intent: preparedIntent,
          deployment: "single-host-same-location",
          hostContractVersion: 1,
          hostBootID: "boot-parent",
          hostIncarnation: "inc-parent",
          hostRevision: 2,
          hostInboxFrontier: 3,
          hostInboxOrdinal: 4,
          hostInboxCoverage: "exact",
        })
        if (!correct.ok) throw new Error(`${correct.code}: ${correct.detail}`)
        expect(correct.value.parent.ownerActivation).toBe(NEW_OWNER)
        expect(correct.value.parent.watchState).toBe(
          preparedIntent === "resume-monitoring" ? "active" : "paused",
        )
      } finally {
        ledger.close()
      }
    }
  })

  test("cross-owner paused parent cascade resume keeps the paused children baseline", () => {
    const clock = { value: 1_000 }
    const ledger = open(clock)
    try {
      const parent = enrollParent(ledger, clock, "parent-resume-cross-owner-paused")
      const source = grant(ledger, parent, CHILD_A, clock, "alert")
      const child = enrollChild(ledger, parent, source, CHILD_A, clock, "alert")
      const pause = (target: WatchTaskRecord): WatchTaskRecord => {
        const paused = ledger.control({
          taskId: target.taskID,
          callerSessionId: PARENT,
          expectedVersion: target.version,
          operation: "pause",
        })
        if (!paused.ok) throw new Error(`${paused.code}: ${paused.detail}`)
        quiesce(ledger, paused.value.task, clock)
        return paused.value.task
      }
      const pausedParent = pause(parent)
      const pausedChild = pause(child)
      const host = cascadeResumeHost()
      const prepared = prepareCascade(ledger, pausedParent, clock, {
        oldOwnerActivation: OLD_OWNER,
        newOwnerActivation: NEW_OWNER,
        oldGeneration: pausedParent.generation,
        expectedVersion: pausedParent.version,
        ...host,
      })
      if (!prepared.ok) throw new Error(`${prepared.code}: ${prepared.detail}`)
      clock.value += 1
      const confirmed = confirmCascade(ledger, pausedParent, prepared.value, clock, {
        oldOwnerActivation: OLD_OWNER,
        newOwnerActivation: NEW_OWNER,
        oldGeneration: pausedParent.generation,
        expectedVersion: pausedParent.version,
        ...host,
      })
      if (!confirmed.ok) throw new Error(`${confirmed.code}: ${confirmed.detail}`)
      expect(confirmed.value.parent).toMatchObject({
        ownerActivation: NEW_OWNER,
        generation: pausedParent.generation + 1,
        watchState: "active",
      })
      expect(current(ledger, pausedChild)).toMatchObject({
        ownerActivation: OLD_OWNER,
        generation: pausedChild.generation,
        version: pausedChild.version + 1,
        watchState: "paused",
      })
    } finally {
      ledger.close()
    }
  })

  test("terminal child keeps its state and version through parent resume", () => {
    const clock = { value: 1_000 }
    const ledger = open(clock)
    try {
      const parent = enrollParent(ledger, clock, "parent-resume-terminal")
      const source = grant(ledger, parent, CHILD_A, clock, "alert")
      const child = enrollChild(ledger, parent, source, CHILD_A, clock, "alert")
      quiesce(ledger, parent, clock)
      quiesce(ledger, child, clock)
      const completed = ledger.report({
        taskId: child.taskID,
        callerSessionId: CHILD_A,
        expectedVersion: current(ledger, child).version,
        reportId: "parent-resume-terminal-completed",
        kind: "completed",
        evidence: { summary: "finished", reference: "terminal" },
      })
      if (!completed.ok) throw new Error(`${completed.code}: ${completed.detail}`)
      const terminal = current(ledger, child)
      const pausedParent = ledger.control({
        taskId: parent.taskID,
        callerSessionId: PARENT,
        expectedVersion: parent.version,
        operation: "pause",
      })
      if (!pausedParent.ok) throw new Error(`${pausedParent.code}: ${pausedParent.detail}`)
      quiesce(ledger, pausedParent.value.task, clock)
      const host = cascadeResumeHost()
      const prepared = prepareCascade(ledger, pausedParent.value.task, clock, {
        oldOwnerActivation: OLD_OWNER,
        newOwnerActivation: OLD_OWNER,
        oldGeneration: pausedParent.value.task.generation,
        expectedVersion: pausedParent.value.task.version,
        ...host,
      })
      if (!prepared.ok) throw new Error(`${prepared.code}: ${prepared.detail}`)
      clock.value += 1
      const confirmed = confirmCascade(ledger, pausedParent.value.task, prepared.value, clock, {
        oldOwnerActivation: OLD_OWNER,
        newOwnerActivation: OLD_OWNER,
        oldGeneration: pausedParent.value.task.generation,
        expectedVersion: pausedParent.value.task.version,
        ...host,
      })
      if (!confirmed.ok) throw new Error(`${confirmed.code}: ${confirmed.detail}`)
      const after = current(ledger, child)
      expect(after).toMatchObject({
        watchState: terminal.watchState,
        taskState: terminal.taskState,
        ownerActivation: terminal.ownerActivation,
        generation: terminal.generation,
        version: terminal.version,
      })
      expect(after.watchState).not.toBe("paused")
    } finally {
      ledger.close()
    }
  })

  test("limited parent resume signs a new canonical parent grant and revokes child grants", () => {
    const clock = { value: 1_000 }
    const ledger = open(clock)
    try {
      const parent = enrollParent(ledger, clock, "parent-resume-limited")
      const source = grant(ledger, parent, CHILD_A, clock, "limited-correction")
      const child = enrollChild(ledger, parent, source, CHILD_A, clock, "limited-correction")
      const pause = (task: WatchTaskRecord): WatchTaskRecord => {
        const paused = ledger.control({
          taskId: task.taskID,
          callerSessionId: PARENT,
          expectedVersion: task.version,
          operation: "pause",
        })
        if (!paused.ok) throw new Error(`${paused.code}: ${paused.detail}`)
        quiesce(ledger, paused.value.task, clock)
        return paused.value.task
      }
      const pausedParent = pause(parent)
      pause(child)
      const before = ledger.correction(child.taskID)
      if (!before.ok || before.value.grant === null) throw new Error("child grant missing")
      const prepared = prepareCascade(ledger, pausedParent, clock, {
        oldOwnerActivation: OLD_OWNER,
        newOwnerActivation: OLD_OWNER,
        oldGeneration: pausedParent.generation,
        expectedVersion: pausedParent.version,
        mode: "limited-correction",
        intent: "resume-monitoring",
        deployment: "single-host-same-location",
        hostContractVersion: 1,
        hostBootID: "boot-parent",
        hostIncarnation: "inc-parent",
        hostRevision: 2,
        hostInboxFrontier: 3,
        hostInboxOrdinal: 4,
        hostInboxCoverage: "exact",
      })
      if (!prepared.ok) throw new Error(`${prepared.code}: ${prepared.detail}`)
      clock.value += 1
      const confirmed = confirmCascade(ledger, pausedParent, prepared.value, clock, {
        oldOwnerActivation: OLD_OWNER,
        newOwnerActivation: OLD_OWNER,
        oldGeneration: pausedParent.generation,
        expectedVersion: pausedParent.version,
        mode: "limited-correction",
        intent: "resume-monitoring",
        deployment: "single-host-same-location",
        hostContractVersion: 1,
        hostBootID: "boot-parent",
        hostIncarnation: "inc-parent",
        hostRevision: 2,
        hostInboxFrontier: 3,
        hostInboxOrdinal: 4,
        hostInboxCoverage: "exact",
      })
      if (!confirmed.ok) throw new Error(`${confirmed.code}: ${confirmed.detail}`)
      expect(confirmed.value.parent).toMatchObject({
        generation: pausedParent.generation + 1,
        watchState: "active",
        mode: "limited-correction",
      })
      const parentGrant = ledger.correction(parent.taskID)
      if (!parentGrant.ok || parentGrant.value.grant === null) throw new Error("parent grant missing")
      expect(parentGrant.value.grant).toMatchObject({
        state: "granted",
        generation: pausedParent.generation + 1,
        mode: "limited-correction",
      })
      const childGrant = ledger.correction(child.taskID)
      if (!childGrant.ok || childGrant.value.grant === null) throw new Error("child grant missing")
      expect(childGrant.value.grant).toMatchObject({ state: "revoked" })
      expect(childGrant.value.grant.grantID).toBe(before.value.grant.grantID)
    } finally {
      ledger.close()
    }
  })

  for (const guard of GUARD_INDEXES) {
    test(`schema 13 refuses the ${guard.name} guard on another table`, () => {
      const clock = { value: 1_000 }
      const ledger = open(clock)
      const path = ledger.path
      const ledgerId = ledger.ledgerId
      let auditIDs: unknown[] = []
      try {
        cascadedChild(ledger, clock)
        const inspect = new Database(path)
        auditIDs = inspect.query("SELECT cascade_id FROM watch_parent_cascade_audit ORDER BY cascade_id").all()
        inspect.close()
      } finally {
        ledger.close()
      }
      downgradeToSchema13(path)
      const raw = new Database(path)
      raw.run(`DROP INDEX ${guard.name}`)
      raw.run(`CREATE INDEX ${guard.name} ON watch_tasks(task_id)`)
      const planted = raw.query("SELECT type, tbl_name, sql FROM sqlite_master WHERE name = ?").get(guard.name)
      expect(() =>
        migrateSchema13To14(raw, { ledgerId, canonicalPath: path, protocolVersion: 1 }),
      ).toThrow()
      const version = raw.query("SELECT value FROM meta WHERE key = 'schema_version'").get() as {
        value: string
      }
      const fk = raw.query("PRAGMA foreign_keys").get() as { foreign_keys?: number }
      const audits = raw.query("SELECT cascade_id FROM watch_parent_cascade_audit ORDER BY cascade_id").all()
      const kept = raw.query("SELECT type, tbl_name, sql FROM sqlite_master WHERE name = ?").get(guard.name)
      raw.close()
      expect(version.value).toBe("13")
      expect(fk.foreign_keys).toBe(1)
      expect(audits).toEqual(auditIDs)
      expect(kept).toEqual(planted)

      const refused = openWatchLedger({ path, busyTimeoutMs: 2_000, openAttempts: 1, now: () => clock.value })
      if (refused.ok) refused.ledger.close()
      expect(refused).toMatchObject({ ok: false, code: "unsupported_schema" })
      const still = new Database(path)
      const stillVersion = still.query("SELECT value FROM meta WHERE key = 'schema_version'").get() as {
        value: string
      }
      still.close()
      expect(stillVersion.value).toBe("13")
    })
  }

  test("schema 13 refuses a same-name guard with the wrong shape on its own table", () => {
    const clock = { value: 1_000 }
    const ledger = open(clock)
    const path = ledger.path
    const ledgerId = ledger.ledgerId
    let auditIDs: unknown[] = []
    try {
      cascadedChild(ledger, clock)
      const inspect = new Database(path)
      auditIDs = inspect.query("SELECT cascade_id FROM watch_parent_cascade_audit ORDER BY cascade_id").all()
      inspect.close()
    } finally {
      ledger.close()
    }
    downgradeToSchema13(path)
    const guard = GUARD_INDEXES[0]
    const raw = new Database(path)
    raw.run(`DROP INDEX ${guard.name}`)
    raw.run(`CREATE INDEX ${guard.name} ON ${guard.table}(${guard.column}) WHERE consumed_at IS NULL`)
    const planted = raw.query("SELECT type, tbl_name, sql FROM sqlite_master WHERE name = ?").get(guard.name)
    expect(() => migrateSchema13To14(raw, { ledgerId, canonicalPath: path, protocolVersion: 1 })).toThrow()
    const version = raw.query("SELECT value FROM meta WHERE key = 'schema_version'").get() as {
      value: string
    }
    const fk = raw.query("PRAGMA foreign_keys").get() as { foreign_keys?: number }
    const audits = raw.query("SELECT cascade_id FROM watch_parent_cascade_audit ORDER BY cascade_id").all()
    const kept = raw.query("SELECT type, tbl_name, sql FROM sqlite_master WHERE name = ?").get(guard.name)
    raw.close()
    expect(version.value).toBe("13")
    expect(fk.foreign_keys).toBe(1)
    expect(audits).toEqual(auditIDs)
    expect(kept).toEqual(planted)
  })

  test("schema 14 cold open refuses every broken canonical guard shape", () => {
    const clock = { value: 1_000 }
    const variants: ReadonlyArray<{
      readonly label: string
      readonly sql: ((guard: (typeof GUARD_INDEXES)[number]) => string) | null
    }> = [
      { label: "missing", sql: null },
      {
        label: "wrong-table",
        sql: (guard) => `CREATE INDEX ${guard.name} ON watch_tasks(task_id)`,
      },
      {
        label: "nonunique",
        sql: (guard) =>
          `CREATE INDEX ${guard.name} ON ${guard.table}(${guard.column}) WHERE consumed_at IS NULL`,
      },
      {
        label: "not-partial",
        sql: (guard) => `CREATE UNIQUE INDEX ${guard.name} ON ${guard.table}(${guard.column})`,
      },
      {
        label: "wrong-key",
        sql: (guard) =>
          `CREATE UNIQUE INDEX ${guard.name} ON ${guard.table}(challenge) WHERE consumed_at IS NULL`,
      },
      {
        label: "wrong-predicate",
        sql: (guard) =>
          `CREATE UNIQUE INDEX ${guard.name} ON ${guard.table}(${guard.column}) WHERE consumed_at IS NOT NULL`,
      },
      {
        label: "quoted-predicate-string",
        sql: (guard) =>
          `CREATE UNIQUE INDEX ${guard.name} ON ${guard.table}(${guard.column}) WHERE "consumed_at IS NULL"`,
      },
    ]
    for (const guard of GUARD_INDEXES) {
      for (const variant of variants) {
        const ledger = open(clock)
        const path = ledger.path
        try {
          enrollParent(ledger, clock, `guard-${guard.name}-${variant.label}`)
        } finally {
          ledger.close()
        }
        const raw = new Database(path)
        raw.run(`DROP INDEX ${guard.name}`)
        if (variant.sql !== null) raw.run(variant.sql(guard))
        raw.close()

        const opened = openWatchLedger({ path, busyTimeoutMs: 2_000, openAttempts: 1, now: () => clock.value })
        if (opened.ok) opened.ledger.close()
        expect(opened, `${guard.name}/${variant.label}`).toMatchObject({ ok: false, code: "corrupt" })
        const inspect = new Database(path)
        const version = inspect.query("SELECT value FROM meta WHERE key = 'schema_version'").get() as {
          value: string
        }
        inspect.close()
        expect(version.value, `${guard.name}/${variant.label}`).toBe("14")
      }
    }
  })

  test("schema 13 without the canonical guard indexes repairs them during 13→14", () => {
    const clock = { value: 1_000 }
    const ledger = open(clock)
    const path = ledger.path
    let auditIDs: unknown[] = []
    try {
      cascadedChild(ledger, clock)
      const inspect = new Database(path)
      auditIDs = inspect.query("SELECT cascade_id FROM watch_parent_cascade_audit ORDER BY cascade_id").all()
      inspect.close()
    } finally {
      ledger.close()
    }
    downgradeToSchema13(path)
    const raw = new Database(path)
    for (const guard of GUARD_INDEXES) raw.run(`DROP INDEX ${guard.name}`)
    raw.close()

    const reopened = openWatchLedger({ path, busyTimeoutMs: 2_000, openAttempts: 20, now: () => clock.value })
    if (!reopened.ok) throw new Error(`${reopened.code}: ${reopened.detail}`)
    try {
      const inspect = new Database(path)
      const version = inspect.query("SELECT value FROM meta WHERE key = 'schema_version'").get() as {
        value: string
      }
      expect(version.value).toBe("14")
      for (const guard of GUARD_INDEXES) {
        const row = inspect
          .query("SELECT type, tbl_name FROM sqlite_master WHERE name = ?")
          .get(guard.name) as { type: string; tbl_name: string }
        expect(row).toEqual({ type: "index", tbl_name: guard.table })
        const listed = inspect.query(`PRAGMA index_list(${guard.table})`).all() as Array<{
          name: string
          unique: number
          partial: number
        }>
        expect(listed.find((index) => index.name === guard.name)).toMatchObject({ unique: 1, partial: 1 })
        const columns = (inspect.query(`PRAGMA index_info(${guard.name})`).all() as Array<{ name: string }>).map(
          (column) => column.name,
        )
        expect(columns).toEqual([guard.column])
      }
      const audits = inspect.query("SELECT cascade_id FROM watch_parent_cascade_audit ORDER BY cascade_id").all()
      inspect.close()
      expect(audits).toEqual(auditIDs)
    } finally {
      reopened.ledger.close()
    }
  })

  test("child resume does not consume its challenge when the source grant is revoked", () => {
    const clock = { value: 1_000 }
    const ledger = open(clock)
    try {
      const parent = enrollParent(ledger, clock, "child-resume-revoke-parent")
      const source = grant(ledger, parent, CHILD_A, clock, "alert")
      const child = enrollChild(ledger, parent, source, CHILD_A, clock, "alert")
      const paused = ledger.control({
        taskId: child.taskID,
        callerSessionId: PARENT,
        expectedVersion: child.version,
        operation: "pause",
      })
      if (!paused.ok) throw new Error(`${paused.code}: ${paused.detail}`)
      quiesce(ledger, paused.value.task, clock)
      const host = {
        intent: "resume-monitoring",
        mode: "alert",
        hostContractVersion: 1,
        hostBootID: "boot-child",
        hostIncarnation: "inc-child",
        hostRevision: 2,
        hostInboxFrontier: 3,
        hostInboxOrdinal: 4,
        hostInboxCoverage: "exact",
      }
      const prepared = prepareChildRebind(
        ledger,
        current(ledger, paused.value.task),
        current(ledger, parent),
        clock,
        host,
      )
      if (!prepared.ok) throw new Error(`${prepared.code}: ${prepared.detail}`)
      const revoked = ledger.revokeDelegationGrant({
        parentTaskId: parent.taskID,
        targetSessionId: CHILD_A,
        callerSessionId: PARENT,
        ownerActivation: OLD_OWNER,
        expectedVersion: parent.version,
        at: clock.value,
      })
      if (!revoked.ok) throw new Error(`${revoked.code}: ${revoked.detail}`)
      clock.value += 1
      expect(
        confirmChildRebind(
          ledger,
          current(ledger, paused.value.task),
          current(ledger, parent),
          prepared.value,
          clock,
          host,
        ),
      ).toMatchObject({ ok: false, code: "not_granted" })
      const raw = new Database(ledger.path)
      const row = raw
        .query("SELECT consumed_at FROM watch_delegated_recovery_challenges WHERE challenge = ?")
        .get(prepared.value.challenge) as { consumed_at: number | null }
      raw.close()
      expect(row.consumed_at).toBeNull()
      expect(current(ledger, child).watchState).toBe("paused")
    } finally {
      ledger.close()
    }
  })

})
