/**
 * Delegated recovery service guards for stable but contradictory fresh ports:
 * a missing parent fact or a session/scope directory disagreement must not be
 * accepted merely because two reads agree.
 */

import { afterEach, describe, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import type { WatchTaskRecord } from "../src/domain/watch.ts"
import { openWatchLedger, type WatchLedger } from "../src/watch/ledger.ts"
import {
  createWatchApplication,
  type WatchApplication,
  type WatchRecoveryPort,
} from "../src/watch/service.ts"
import type { RecoveryEvidence } from "../src/watch/recovery-evidence.ts"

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

const PARENT = "ses_parent"
const CHILD = "ses_child"
const DIRECTORY = "/tmp/opencode/branch-service"
const SCOPE = "project-a"
const OLD_OWNER = "act-old"
const NEW_OWNER = "act-new"

interface Seed {
  readonly ledger: WatchLedger
  readonly app: WatchApplication
  readonly parent: WatchTaskRecord
  readonly child: WatchTaskRecord
  readonly facts: {
    parent: { parentID: string | null; directory: string } | null
    child: { parentID: string | null; directory: string } | null
  }
  readonly close: () => void
}

function open(clock: { value: number }): { ledger: WatchLedger; path: string } {
  const directory = mkdtempSync(join(tmpdir(), "session-peers-branch-service-"))
  scratch.push(directory)
  const path = join(directory, "watch-ledger.sqlite3")
  const opened = openWatchLedger({ path, busyTimeoutMs: 2_000, openAttempts: 20, now: () => clock.value })
  if (!opened.ok) throw new Error(`${opened.code}: ${opened.detail}`)
  return { ledger: opened.ledger, path }
}

function enrollParent(ledger: WatchLedger, requestId = "branch-parent"): WatchTaskRecord {
  const enrolled = ledger.enroll({
    requestId,
    initiatorSessionId: PARENT,
    targetSessionId: PARENT,
    goal: "ship the parent",
    mode: "alert",
    ownerActivation: OLD_OWNER,
  })
  if (!enrolled.ok) throw new Error(`${enrolled.code}: ${enrolled.detail}`)
  return enrolled.value.task
}

function grant(ledger: WatchLedger, parent: WatchTaskRecord, clock: { value: number }): { grantID: string; version: number } {
  const prepared = ledger.prepareDelegationGrant({
    taskId: parent.taskID,
    callerSessionId: PARENT,
    ownerActivation: OLD_OWNER,
    expectedVersion: parent.version,
    targetSessionId: CHILD,
    mode: "limited-correction",
    scopeDirectory: DIRECTORY,
    scopePeerScope: SCOPE,
    deployment: "single-host-same-location",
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
    deployment: "single-host-same-location",
    at: clock.value + 1,
  })
  if (!confirmed.ok) throw new Error(`${confirmed.code}: ${confirmed.detail}`)
  return confirmed.value.grant
}

function enrollChild(
  ledger: WatchLedger,
  parent: WatchTaskRecord,
  source: { grantID: string; version: number },
  clock: { value: number },
): WatchTaskRecord {
  const enrolled = ledger.delegatedEnroll({
    requestId: "branch-child",
    initiatorSessionId: PARENT,
    targetSessionId: CHILD,
    parentTaskId: parent.taskID,
    goal: "deliver the child",
    mode: "limited-correction",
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

function quiesce(ledger: WatchLedger, task: WatchTaskRecord, clock: { value: number }, owner = OLD_OWNER): void {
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

function cascade(ledger: WatchLedger, parent: WatchTaskRecord, child: WatchTaskRecord, clock: { value: number }): WatchTaskRecord {
  const prepared = ledger.prepareParentCascade({
    parentTaskId: parent.taskID,
    callerSessionId: PARENT,
    oldOwnerActivation: OLD_OWNER,
    oldGeneration: parent.generation,
    expectedVersion: parent.version,
    newOwnerActivation: NEW_OWNER,
    targetSessionId: PARENT,
    directory: DIRECTORY,
    peerScope: SCOPE,
    mode: "alert",
    intent: "transfer-only",
    at: clock.value,
  })
  if (!prepared.ok) throw new Error(`${prepared.code}: ${prepared.detail}`)
  clock.value += 1
  const confirmed = ledger.confirmParentCascade({
    parentTaskId: parent.taskID,
    callerSessionId: PARENT,
    oldOwnerActivation: OLD_OWNER,
    oldGeneration: parent.generation,
    expectedVersion: parent.version,
    newOwnerActivation: NEW_OWNER,
    targetSessionId: PARENT,
    directory: DIRECTORY,
    peerScope: SCOPE,
    mode: "alert",
    intent: "transfer-only",
    challenge: prepared.value.challenge,
    termsDigest: prepared.value.termsDigest,
    at: clock.value,
  })
  if (!confirmed.ok) throw new Error(`${confirmed.code}: ${confirmed.detail}`)
  return current(ledger, child)
}

function newSource(ledger: WatchLedger, parent: WatchTaskRecord, clock: { value: number }): { grantID: string; version: number } {
  const prepared = ledger.prepareDelegationGrant({
    taskId: parent.taskID,
    callerSessionId: PARENT,
    ownerActivation: NEW_OWNER,
    expectedVersion: parent.version,
    targetSessionId: CHILD,
    mode: "limited-correction",
    scopeDirectory: DIRECTORY,
    scopePeerScope: SCOPE,
    deployment: "single-host-same-location",
    at: clock.value,
  })
  if (!prepared.ok) throw new Error(`${prepared.code}: ${prepared.detail}`)
  const confirmed = ledger.confirmDelegationGrant({
    challenge: prepared.value.challenge,
    taskId: parent.taskID,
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
  return confirmed.value.grant
}

function harness(
  seed: (ledger: WatchLedger, clock: { value: number }) => { parent: WatchTaskRecord; child: WatchTaskRecord },
  clock: { value: number },
  options: { readonly evidence?: RecoveryEvidence } = {},
): Seed {
  const { ledger, path } = open(clock)
  const seeded = seed(ledger, clock)
  const facts: Seed["facts"] = {
    parent: { parentID: null, directory: DIRECTORY },
    child: { parentID: PARENT, directory: DIRECTORY },
  }
  const port: WatchRecoveryPort = {
    async scope(sessionID) {
      return sessionID === PARENT || sessionID === CHILD
        ? { directory: DIRECTORY, peerScope: SCOPE, version: "scope-v1" }
        : null
    },
    async sessionFacts(sessionID) {
      if (sessionID === PARENT) return facts.parent
      if (sessionID === CHILD) return facts.child
      return null
    },
    ...(options.evidence === undefined ? {} : { async evidence() { return options.evidence! } }),
  }
  const app = createWatchApplication({
    ledgerPath: path,
    activationID: NEW_OWNER,
    now: () => clock.value,
    recoveryPort: () => port,
  })
  return {
    ledger,
    app,
    parent: current(ledger, seeded.parent),
    child: current(ledger, seeded.child),
    facts,
    close() {
      app.dispose()
      ledger.close()
      rmSync(join(path, ".."), { recursive: true, force: true })
    },
  }
}

function cascadeSeedFn(ledger: WatchLedger, clock: { value: number }): { parent: WatchTaskRecord; child: WatchTaskRecord } {
  const parent = enrollParent(ledger)
  const source = grant(ledger, parent, clock)
  const child = enrollChild(ledger, parent, source, clock)
  quiesce(ledger, parent, clock)
  quiesce(ledger, child, clock)
  return { parent, child }
}

function rebindSeed(ledger: WatchLedger, clock: { value: number }): { parent: WatchTaskRecord; child: WatchTaskRecord } {
  const parent = enrollParent(ledger)
  const source = grant(ledger, parent, clock)
  const child = enrollChild(ledger, parent, source, clock)
  quiesce(ledger, parent, clock)
  quiesce(ledger, child, clock)
  const pausedChild = cascade(ledger, current(ledger, parent), child, clock)
  const newParent = current(ledger, parent)
  newSource(ledger, newParent, clock)
  return { parent: newParent, child: pausedChild }
}

describeService("delegated recovery service evidence", () => {
  test("cascade refuses stable null/contradictory session facts without consuming", async () => {
    const clock = { value: 1_000 }
    const seed = harness(cascadeSeedFn, clock)
    try {
      seed.facts.parent = null
      const view = await seed.app.viewParentCascade({
        callerSessionID: PARENT,
        parentTaskID: seed.parent.taskID,
        expectedParentVersion: seed.parent.version,
        mode: "alert",
        intent: "transfer-only",
      })
      expect(view.missingEvidence).toContain("parent session")
      const prepared = await seed.app.prepareParentCascade({
        callerSessionID: PARENT,
        parentTaskID: seed.parent.taskID,
        expectedVersion: seed.parent.version,
        mode: "alert",
        intent: "transfer-only",
      })
      expect(prepared).toMatchObject({ ok: false, challenge: null })
      expect(current(seed.ledger, seed.parent).ownerActivation).toBe(OLD_OWNER)

      seed.facts.parent = { parentID: null, directory: "/tmp/opencode/other" }
      const wrongParentDir = await seed.app.prepareParentCascade({
        callerSessionID: PARENT,
        parentTaskID: seed.parent.taskID,
        expectedVersion: seed.parent.version,
        mode: "alert",
        intent: "transfer-only",
      })
      expect(wrongParentDir).toMatchObject({ ok: false, challenge: null })

      seed.facts.parent = { parentID: null, directory: DIRECTORY }
      seed.facts.child = { parentID: PARENT, directory: "/tmp/opencode/other" }
      const wrongChildDir = await seed.app.prepareParentCascade({
        callerSessionID: PARENT,
        parentTaskID: seed.parent.taskID,
        expectedVersion: seed.parent.version,
        mode: "alert",
        intent: "transfer-only",
      })
      expect(wrongChildDir).toMatchObject({ ok: false, challenge: null })
      expect(current(seed.ledger, seed.parent).ownerActivation).toBe(OLD_OWNER)

      seed.facts.parent = { parentID: "ses_grandparent", directory: DIRECTORY }
      seed.facts.child = { parentID: PARENT, directory: DIRECTORY }
      const nestedParent = await seed.app.prepareParentCascade({
        callerSessionID: PARENT,
        parentTaskID: seed.parent.taskID,
        expectedVersion: seed.parent.version,
        mode: "alert",
        intent: "transfer-only",
      })
      expect(nestedParent.ok).toBe(true)
    } finally {
      seed.close()
    }
  })

  test("child-rebind refuses stable null/contradictory session facts and a later confirm", async () => {
    const clock = { value: 1_000 }
    const seed = harness(rebindSeed, clock)
    try {
      seed.facts.parent = null
      const view = await seed.app.viewDelegatedRecovery({
        callerSessionID: PARENT,
        parentTaskID: seed.parent.taskID,
        childTaskID: seed.child.taskID,
        expectedChildVersion: seed.child.version,
        expectedParentVersion: seed.parent.version,
        mode: "alert",
        intent: "transfer-only",
      })
      expect(view.missingEvidence).toContain("parent session")
      const prepared = await seed.app.prepareDelegatedRecovery({
        callerSessionID: PARENT,
        parentTaskID: seed.parent.taskID,
        childTaskID: seed.child.taskID,
        expectedVersion: seed.child.version,
        expectedParentVersion: seed.parent.version,
        mode: "alert",
        intent: "transfer-only",
      })
      expect(prepared).toMatchObject({ ok: false, challenge: null })
      expect(current(seed.ledger, seed.child).ownerActivation).toBe(OLD_OWNER)

      seed.facts.parent = { parentID: null, directory: DIRECTORY }
      seed.facts.child = { parentID: PARENT, directory: "/tmp/opencode/other" }
      const wrongChildDir = await seed.app.prepareDelegatedRecovery({
        callerSessionID: PARENT,
        parentTaskID: seed.parent.taskID,
        childTaskID: seed.child.taskID,
        expectedVersion: seed.child.version,
        expectedParentVersion: seed.parent.version,
        mode: "alert",
        intent: "transfer-only",
      })
      expect(wrongChildDir).toMatchObject({ ok: false, challenge: null })

      seed.facts.child = { parentID: PARENT, directory: DIRECTORY }
      const ready = await seed.app.prepareDelegatedRecovery({
        callerSessionID: PARENT,
        parentTaskID: seed.parent.taskID,
        childTaskID: seed.child.taskID,
        expectedVersion: seed.child.version,
        expectedParentVersion: seed.parent.version,
        mode: "alert",
        intent: "transfer-only",
      })
      if (!ready.ok || ready.challenge === null) throw new Error(JSON.stringify(ready.failure))
      seed.facts.parent = null
      const confirm = await seed.app.confirmDelegatedRecovery({
        callerSessionID: PARENT,
        parentTaskID: seed.parent.taskID,
        childTaskID: seed.child.taskID,
        expectedVersion: seed.child.version,
        expectedParentVersion: seed.parent.version,
        challenge: ready.challenge.challenge,
        termsDigest: ready.challenge.termsDigest,
        mode: "alert",
        intent: "transfer-only",
      })
      expect(confirm).toMatchObject({ ok: false, challenge: null })
      expect(current(seed.ledger, seed.child).ownerActivation).toBe(OLD_OWNER)

      seed.facts.parent = { parentID: "ses_grandparent", directory: DIRECTORY }
      seed.facts.child = { parentID: PARENT, directory: DIRECTORY }
      const nestedParent = await seed.app.prepareDelegatedRecovery({
        callerSessionID: PARENT,
        parentTaskID: seed.parent.taskID,
        childTaskID: seed.child.taskID,
        expectedVersion: seed.child.version,
        expectedParentVersion: seed.parent.version,
        mode: "alert",
        intent: "transfer-only",
      })
      expect(nestedParent.ok).toBe(true)
    } finally {
      seed.close()
    }
  })

  test("limited child/cascade refuses missing fresh waits without a challenge", async () => {
    const missing: RecoveryEvidence = { kind: "missing", reason: "permission-pending", detail: null }
    const clock = { value: 1_000 }
    const childSeed = harness(rebindSeed, clock, { evidence: missing })
    try {
      const prepared = await childSeed.app.prepareDelegatedRecovery({
        callerSessionID: PARENT,
        parentTaskID: childSeed.parent.taskID,
        childTaskID: childSeed.child.taskID,
        expectedVersion: childSeed.child.version,
        expectedParentVersion: childSeed.parent.version,
        mode: "limited-correction",
        intent: "transfer-only",
        deployment: "single-host-same-location",
      })
      expect(prepared).toMatchObject({
        ok: false,
        challenge: null,
        missingEvidence: "permission-pending",
        failure: { code: "E_WATCH_UNSUPPORTED" },
      })
      expect(current(childSeed.ledger, childSeed.child).ownerActivation).toBe(OLD_OWNER)
    } finally {
      childSeed.close()
    }

    const cascadeSeed = harness(cascadeSeedFn, clock, { evidence: missing })
    try {
      const prepared = await cascadeSeed.app.prepareParentCascade({
        callerSessionID: PARENT,
        parentTaskID: cascadeSeed.parent.taskID,
        expectedVersion: cascadeSeed.parent.version,
        mode: "limited-correction",
        intent: "transfer-only",
        deployment: "single-host-same-location",
      })
      expect(prepared).toMatchObject({ ok: false, challenge: null, missingEvidence: "fresh recovery evidence: permission-pending" })
      expect(current(cascadeSeed.ledger, cascadeSeed.parent).ownerActivation).toBe(OLD_OWNER)
    } finally {
      cascadeSeed.close()
    }
  })
  test("child resume without fresh evidence is typed and creates no challenge", async () => {
    const clock = { value: 1_000 }
    const seed = harness(rebindSeed, clock, {
      evidence: { kind: "missing", reason: "permission-pending", detail: null },
    })
    try {
      const prepared = await seed.app.prepareDelegatedRecovery({
        callerSessionID: PARENT,
        parentTaskID: seed.parent.taskID,
        childTaskID: seed.child.taskID,
        expectedVersion: seed.child.version,
        expectedParentVersion: seed.parent.version,
        mode: "alert",
        intent: "resume-monitoring",
      })
      expect(prepared).toMatchObject({
        ok: false,
        challenge: null,
        missingEvidence: "permission-pending",
        failure: { code: "E_WATCH_UNSUPPORTED" },
      })
      expect(current(seed.ledger, seed.child).watchState).toBe("paused")
    } finally {
      seed.close()
    }
  })

  test("cross-owner child resume over the service activates the child only", async () => {
    const clock = { value: 1_000 }
    const stable = {
      kind: "stable" as const,
      sessionID: CHILD,
      observedAt: 999,
      directory: DIRECTORY,
      contractVersion: 1 as const,
      boot: "boot-child",
      incarnation: "inc-child",
      revision: 2,
      inboxCursor: 3,
      inboxOrdinal: 4,
      coverage: { execution: "exact" as const, forms: "exact" as const, retry: "exact" as const, inbox: "exact" as const },
      execution: { state: "idle" as const, claimed: false, lastBusyAt: 900, lastIdleAt: 950, outcome: "succeeded" as const },
    }
    const seed = harness(rebindSeed, clock, { evidence: stable })
    try {
      const parentBefore = current(seed.ledger, seed.parent)
      const prepared = await seed.app.prepareDelegatedRecovery({
        callerSessionID: PARENT,
        parentTaskID: seed.parent.taskID,
        childTaskID: seed.child.taskID,
        expectedVersion: seed.child.version,
        expectedParentVersion: seed.parent.version,
        mode: "alert",
        intent: "resume-monitoring",
      })
      if (!prepared.ok || prepared.challenge === null) throw new Error(JSON.stringify(prepared.failure))
      const confirmed = await seed.app.confirmDelegatedRecovery({
        callerSessionID: PARENT,
        parentTaskID: seed.parent.taskID,
        childTaskID: seed.child.taskID,
        expectedVersion: seed.child.version,
        expectedParentVersion: seed.parent.version,
        challenge: prepared.challenge.challenge,
        termsDigest: prepared.challenge.termsDigest,
        mode: "alert",
        intent: "resume-monitoring",
      })
      if (!confirmed.ok) throw new Error(JSON.stringify(confirmed.failure))
      expect(current(seed.ledger, seed.child)).toMatchObject({
        ownerActivation: NEW_OWNER,
        generation: seed.child.generation + 1,
        watchState: "active",
      })
      expect(current(seed.ledger, seed.parent)).toEqual(parentBefore)
    } finally {
      seed.close()
    }
  })

})
