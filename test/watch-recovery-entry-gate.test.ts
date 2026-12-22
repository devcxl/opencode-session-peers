/**
 * Real plugin entry gate plus ledger-only auxiliary coverage.
 *
 * The actual plugin entry refuses alert transfer-only prepare for both parent
 * cascade and child rebind. The positive cascade/source/rebind mechanics below
 * then run directly on the ledger to preserve downstream source and rebind
 * coverage; they are not an end-to-end service/entry success and are labelled
 * accordingly in the test title.
 */

import { afterEach, describe, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import plugin from "../src/index.ts"
import { WATCH_STATE_DIR_ENV } from "../src/host/watch.ts"
import {
  readWatchDelegationGrantPayload,
  readWatchRecoveryPayload,
} from "../src/rpc.ts"
import { openWatchLedger, type WatchLedger } from "../src/watch/ledger.ts"
import { fakeHost, type FakeHost } from "./fake-host.ts"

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
const describeEntry = safeRuntime ? describe : describe.skip

const scratch: string[] = []
afterEach(() => {
  for (const directory of scratch.splice(0)) rmSync(directory, { recursive: true, force: true })
})

const PARENT = "ses_parent"
const CHILD = "ses_child"
const DIRECTORY = "/tmp/opencode/delegated-recovery-entry"

function stateDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "session-peers-delegated-recovery-entry-"))
  scratch.push(directory)
  return directory
}

interface Loaded {
  readonly host: FakeHost
  readonly rpc: NonNullable<FakeHost["rpcs"][number]>
  readonly unload: () => Promise<void>
}

async function loaded(state: string, caller = PARENT): Promise<Loaded> {
  const host = fakeHost({
    options: {
      watch: {
        idleMs: 1_000,
        runningSilentMs: 5_000,
        waitOverdueMs: 60_000,
        tickMs: 250,
        correctionObservationMs: 300_000,
        correctionWindowMs: 1_200_000,
      },
    },
    caller,
    location: DIRECTORY,
    appVersion: "2.3.0-watchdog-lifecycle.1",
    sessions: [
      { id: PARENT, directory: DIRECTORY },
      { id: CHILD, parentID: PARENT, directory: DIRECTORY },
    ],
  })
  const previous = process.env[WATCH_STATE_DIR_ENV]
  process.env[WATCH_STATE_DIR_ENV] = state
  let dispose: (() => Promise<void> | void) | undefined
  try {
    dispose = await plugin.setup(host.context)
  } finally {
    if (previous === undefined) delete process.env[WATCH_STATE_DIR_ENV]
    else process.env[WATCH_STATE_DIR_ENV] = previous
  }
  const rpc = host.rpcs[0]
  if (rpc === undefined) throw new Error("the plugin registered no RPC surface")
  return { host, rpc, async unload() { await dispose?.() } }
}

function watchDetails(result: Awaited<ReturnType<FakeHost["call"]>>): Record<string, unknown> {
  return (result.details as Record<string, unknown>).watch as Record<string, unknown>
}

async function enrollParent(host: FakeHost): Promise<{ taskID: string; version: number }> {
  const result = await host.call(
    "peers",
    { action: "watch", watch: { operation: "enroll", requestId: "delegated-recovery-parent", goal: "Ship the parent" } },
    PARENT,
  )
  const task = watchDetails(result).task as Record<string, unknown> | null
  if (task === null) throw new Error("parent enrollment failed")
  return { taskID: task["taskID"] as string, version: task["version"] as number }
}

async function delegate(
  loadedInstance: Loaded,
  parentTaskID: string,
  expectedVersion: number,
): Promise<{ childTaskID: string }> {
  const preparedRaw = await loadedInstance.rpc.call("watchDelegation", {
    operation: "prepare",
    sessionID: PARENT,
    parentTaskID,
    expectedVersion,
    targetSessionID: CHILD,
    mode: "limited-correction",
    deployment: "single-host-same-location",
  })
  const prepared = readWatchDelegationGrantPayload(preparedRaw)
  if (prepared === undefined || prepared.challenge === null) throw new Error("delegation prepare failed")
  const confirmedRaw = await loadedInstance.rpc.call("watchDelegation", {
    operation: "confirm",
    sessionID: PARENT,
    parentTaskID,
    expectedVersion: prepared.challenge.expectedVersion,
    generation: prepared.challenge.generation,
    targetSessionID: prepared.challenge.targetSessionID,
    mode: prepared.challenge.mode,
    scopeDirectory: prepared.challenge.scopeDirectory,
    scopePeerScope: prepared.challenge.scopePeerScope,
    termsDigest: prepared.challenge.termsDigest,
    challenge: prepared.challenge.challenge,
    deployment: "single-host-same-location",
  })
  const confirmed = readWatchDelegationGrantPayload(confirmedRaw)
  if (confirmed === undefined || confirmed.grant === null) throw new Error(`delegation confirm failed: ${JSON.stringify(confirmedRaw)}`)

  const enrolled = await loadedInstance.host.call(
    "peers",
    {
      action: "watch",
      watch: {
        operation: "delegate",
        taskID: parentTaskID,
        targetSessionID: CHILD,
        requestId: "delegated-recovery-child",
        goal: "Deliver the child",
        mode: "limited-correction",
        expectedVersion,
      },
    },
    PARENT,
  )
  const delegated = watchDetails(enrolled).task as Record<string, unknown> | null
  if (delegated === null) throw new Error("child delegation failed")
  return { childTaskID: delegated["taskID"] as string }
}

function show(ledger: WatchLedger, taskID: string) {
  const shown = ledger.show({ taskID, sessionID: PARENT })
  if (!shown.ok || shown.value === null) throw new Error("task missing")
  return shown.value
}

async function waitFor(predicate: () => boolean, timeoutMs = 1_000): Promise<void> {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error("condition was not reached")
    await new Promise((resolve) => setTimeout(resolve, 1))
  }
}

function deferred(): { readonly promise: Promise<void>; readonly resolve: () => void } {
  let release!: () => void
  const promise = new Promise<void>((resolve) => {
    release = resolve
  })
  return { promise, resolve: release }
}

function quiesce(ledger: WatchLedger, taskID: string, generation: number, owner: string, at: number): void {
  const began = ledger.beginExecutorStop({
    tasks: [{ taskID, generation, ownerActivation: owner }],
    at,
    inFlightAtStop: 0,
  })
  if (!began.ok) throw new Error(`${began.code}: ${began.detail}`)
  const completed = ledger.completeExecutorStop({
    taskID,
    generation,
    ownerActivation: owner,
    at,
    inFlightAtStop: 0,
  })
  if (!completed.ok) throw new Error(`${completed.code}: ${completed.detail}`)
}

describeEntry("delegated recovery entry", () => {
  test("entry refuses alert transfer-only cascade/rebind; ledger-only cascade and child rebind keep identity and budget", async () => {
    const state = stateDirectory()
    const oldInstance = await loaded(state)
    const newInstance = await loaded(state)
    const path = join(state, "watch-ledger.sqlite3")
    const ledger = openWatchLedger({ path, busyTimeoutMs: 2_000, openAttempts: 20, now: () => oldInstance.host.now() })
    if (!ledger.ok) throw new Error(`${ledger.code}: ${ledger.detail}`)
    try {
      const parent = await enrollParent(oldInstance.host)
      const { childTaskID } = await delegate(oldInstance, parent.taskID, parent.version)
      const unreadyCascadeRaw = await newInstance.rpc.call("watchRecovery", {
        operation: "view",
        branch: "parent-cascade",
        sessionID: PARENT,
        parentTaskID: parent.taskID,
        mode: "alert",
        intent: "transfer-only",
      })
      const unreadyCascade = readWatchRecoveryPayload(unreadyCascadeRaw)
      expect(unreadyCascade?.review?.children[0]?.stopClosedAt).toBeNull()
      expect(unreadyCascade?.missingEvidence).toContain("quiescence")

      const unreadyChildRaw = await newInstance.rpc.call("watchRecovery", {
        operation: "view",
        branch: "child-rebind",
        sessionID: PARENT,
        parentTaskID: parent.taskID,
        childTaskID,
        mode: "alert",
        intent: "transfer-only",
      })
      const unreadyChild = readWatchRecoveryPayload(unreadyChildRaw)
      expect(unreadyChild?.review?.goal).toBeNull()
      expect(unreadyChild?.task).toBeNull()

      const parentTask = show(ledger.ledger, parent.taskID)
      const childTask = show(ledger.ledger, childTaskID)
      quiesce(ledger.ledger, parentTask.taskID, parentTask.generation, parentTask.ownerActivation, oldInstance.host.now())
      quiesce(ledger.ledger, childTask.taskID, childTask.generation, childTask.ownerActivation, oldInstance.host.now())

      const viewRaw = await newInstance.rpc.call("watchRecovery", {
        operation: "view",
        branch: "parent-cascade",
        sessionID: PARENT,
        parentTaskID: parentTask.taskID,
        mode: "alert",
        intent: "transfer-only",
      })
      const view = readWatchRecoveryPayload(viewRaw)
      if (view === undefined || view.review === null) throw new Error("cascade view not understood")
      expect(view.review).toMatchObject({
        branch: "parent-cascade",
        parentTaskID: parentTask.taskID,
        childTaskID: null,
        children: [{ taskID: childTask.taskID, goal: null }],
      })
      expect(view.challenge).toBeNull()

      const refusedRaw = await newInstance.rpc.call("watchRecovery", {
        operation: "prepare",
        branch: "parent-cascade",
        sessionID: PARENT,
        parentTaskID: parentTask.taskID,
        expectedVersion: parentTask.version,
        mode: "alert",
        intent: "transfer-only",
      })
      const refused = readWatchRecoveryPayload(refusedRaw)
      expect(refused).toMatchObject({
        ok: false,
        challenge: null,
        failure: { code: "E_WATCH_UNSUPPORTED" },
      })
      expect(refused?.missingEvidence).toContain("trusted wait-ownership proof")
      expect(show(ledger.ledger, parentTask.taskID).ownerActivation).toBe(parentTask.ownerActivation)

      // The service gate is closed. Continue through the ledger-only transfer so
      // the downstream delegation-source and child-rebind coverage still runs.
      const link = ledger.ledger.delegatedTaskLink(childTask.taskID)
      if (!link.ok || link.value === null) throw new Error(`delegated link missing: ${!link.ok ? link.code : "null"}`)
      const ledgerPrepared = ledger.ledger.prepareParentCascade({
        parentTaskId: parentTask.taskID,
        callerSessionId: PARENT,
        oldOwnerActivation: parentTask.ownerActivation,
        oldGeneration: parentTask.generation,
        expectedVersion: parentTask.version,
        newOwnerActivation: view.review.newOwnerActivation,
        targetSessionId: parentTask.targetSessionID,
        directory: link.value.verifiedDirectory,
        peerScope: link.value.verifiedScope,
        mode: "alert",
        intent: "transfer-only",
        at: newInstance.host.now(),
      })
      if (!ledgerPrepared.ok) throw new Error(`${ledgerPrepared.code}: ${ledgerPrepared.detail}`)
      const nonce = ledgerPrepared.value.challenge
      expect(ledgerPrepared.value.children[0]?.stopClosedAt).toBeTypeOf("number")
      expect(JSON.stringify(view)).not.toContain(nonce)
      const ledgerConfirmed = ledger.ledger.confirmParentCascade({
        parentTaskId: parentTask.taskID,
        callerSessionId: PARENT,
        oldOwnerActivation: parentTask.ownerActivation,
        oldGeneration: parentTask.generation,
        expectedVersion: parentTask.version,
        newOwnerActivation: view.review.newOwnerActivation,
        targetSessionId: parentTask.targetSessionID,
        directory: link.value.verifiedDirectory,
        peerScope: link.value.verifiedScope,
        mode: "alert",
        intent: "transfer-only",
        challenge: nonce,
        termsDigest: ledgerPrepared.value.termsDigest,
        at: newInstance.host.now() + 1,
      })
      if (!ledgerConfirmed.ok) throw new Error(`${ledgerConfirmed.code}: ${ledgerConfirmed.detail}`)
      const newParentTask = show(ledger.ledger, parentTask.taskID)
      expect(newParentTask.generation).toBe(parentTask.generation + 1)
      const newParentOwner = newParentTask.ownerActivation
      expect(newParentOwner).not.toBe(parentTask.ownerActivation)

      // The new parent needs its own explicit delegation source.
      const sourcePreparedRaw = await newInstance.rpc.call("watchDelegation", {
        operation: "prepare",
        sessionID: PARENT,
        parentTaskID: parentTask.taskID,
        expectedVersion: newParentTask.version,
        targetSessionID: CHILD,
        mode: "limited-correction",
        deployment: "single-host-same-location",
      })
      const sourcePrepared = readWatchDelegationGrantPayload(sourcePreparedRaw)
      if (sourcePrepared === undefined || sourcePrepared.challenge === null) throw new Error("new source prepare failed")
      const sourceConfirmedRaw = await newInstance.rpc.call("watchDelegation", {
        operation: "confirm",
        sessionID: PARENT,
        parentTaskID: parentTask.taskID,
        expectedVersion: sourcePrepared.challenge.expectedVersion,
        generation: sourcePrepared.challenge.generation,
        targetSessionID: sourcePrepared.challenge.targetSessionID,
        mode: sourcePrepared.challenge.mode,
        scopeDirectory: sourcePrepared.challenge.scopeDirectory,
        scopePeerScope: sourcePrepared.challenge.scopePeerScope,
        termsDigest: sourcePrepared.challenge.termsDigest,
        challenge: sourcePrepared.challenge.challenge,
        deployment: "single-host-same-location",
      })
      const sourceConfirmed = readWatchDelegationGrantPayload(sourceConfirmedRaw)
      if (sourceConfirmed === undefined || sourceConfirmed.grant === null) {
        throw new Error(`new source confirm failed: ${JSON.stringify(sourceConfirmedRaw)}`)
      }

      const pausedChild = show(ledger.ledger, childTask.taskID)
      const childViewRaw = await newInstance.rpc.call("watchRecovery", {
        operation: "view",
        branch: "child-rebind",
        sessionID: PARENT,
        parentTaskID: parentTask.taskID,
        childTaskID: childTask.taskID,
        mode: "alert",
        intent: "transfer-only",
      })
      const childView = readWatchRecoveryPayload(childViewRaw)
      expect(childView?.review).toMatchObject({
        branch: "child-rebind",
        parentTaskID: parentTask.taskID,
        childTaskID: childTask.taskID,
        sourceGrants: [{ targetSessionID: CHILD }],
      })
      expect(childView?.challenge).toBeNull()

      expect(childView?.missingEvidence).toContain("trusted wait-ownership proof")
      const childRefusedRaw = await newInstance.rpc.call("watchRecovery", {
        operation: "prepare",
        branch: "child-rebind",
        sessionID: PARENT,
        parentTaskID: parentTask.taskID,
        childTaskID: childTask.taskID,
        expectedVersion: pausedChild.version,
        expectedParentVersion: newParentTask.version,
        mode: "alert",
        intent: "transfer-only",
      })
      const childRefused = readWatchRecoveryPayload(childRefusedRaw)
      expect(childRefused).toMatchObject({
        ok: false,
        challenge: null,
        failure: { code: "E_WATCH_UNSUPPORTED" },
      })
      expect(childRefused?.missingEvidence).toContain("trusted wait-ownership proof")
      expect(show(ledger.ledger, childTask.taskID).ownerActivation).toBe(pausedChild.ownerActivation)

      const childLink = ledger.ledger.delegatedTaskLink(childTask.taskID)
      if (!childLink.ok || childLink.value === null) {
        throw new Error(`child delegated link missing: ${!childLink.ok ? childLink.code : "null"}`)
      }
      const childPrepared = ledger.ledger.prepareDelegatedRecovery({
        taskId: childTask.taskID,
        callerSessionId: PARENT,
        oldOwnerActivation: pausedChild.ownerActivation,
        oldGeneration: pausedChild.generation,
        expectedVersion: pausedChild.version,
        expectedParentVersion: newParentTask.version,
        newOwnerActivation: newParentTask.ownerActivation,
        targetSessionId: childTask.targetSessionID,
        directory: childLink.value.verifiedDirectory,
        peerScope: childLink.value.verifiedScope,
        mode: "alert",
        intent: "transfer-only",
        at: newInstance.host.now(),
      })
      if (!childPrepared.ok) throw new Error(`${childPrepared.code}: ${childPrepared.detail}`)
      expect(childPrepared.value).toMatchObject({
        parentTaskID: parentTask.taskID,
        taskID: childTask.taskID,
        mode: "alert",
        intent: "transfer-only",
      })
      expect(childPrepared.value.sourceGrantMode).toBe("limited-correction")
      const childConfirmed = ledger.ledger.confirmDelegatedRecovery({
        taskId: childTask.taskID,
        callerSessionId: PARENT,
        oldOwnerActivation: pausedChild.ownerActivation,
        oldGeneration: pausedChild.generation,
        expectedVersion: pausedChild.version,
        expectedParentVersion: newParentTask.version,
        newOwnerActivation: newParentTask.ownerActivation,
        targetSessionId: childTask.targetSessionID,
        directory: childLink.value.verifiedDirectory,
        peerScope: childLink.value.verifiedScope,
        mode: "alert",
        intent: "transfer-only",
        challenge: childPrepared.value.challenge,
        termsDigest: childPrepared.value.termsDigest,
        at: newInstance.host.now() + 1,
      })
      if (!childConfirmed.ok) throw new Error(`${childConfirmed.code}: ${childConfirmed.detail}`)
      expect(show(ledger.ledger, childTask.taskID)).toMatchObject({
        ownerActivation: newParentOwner,
        generation: pausedChild.generation + 1,
        watchState: "paused",
      })

      for (const host of [oldInstance.host, newInstance.host]) {
        expect(host.prompts).toEqual([])
        expect(host.generations).toEqual([])
        expect(host.interrupts).toEqual([])
      }
      const raw = new Database(path)
      const auditRows = raw.query("SELECT * FROM watch_delegated_recovery_audit").all()
      const cascadeRows = raw.query("SELECT * FROM watch_parent_cascade_challenges").all()
      raw.close()
      expect(JSON.stringify(auditRows)).not.toContain(nonce)
      expect(JSON.stringify(cascadeRows)).toContain(nonce)
    } finally {
      await newInstance.unload()
      await oldInstance.unload()
      ledger.ledger.close()
    }
  })

  test("ordinary recovery keeps a delegated child goal hidden in view, prepare and confirm", async () => {
    const state = stateDirectory()
    const instance = await loaded(state)
    const path = join(state, "watch-ledger.sqlite3")
    const opened = openWatchLedger({ path, busyTimeoutMs: 2_000, openAttempts: 20, now: () => instance.host.now() })
    if (!opened.ok) throw new Error(`${opened.code}: ${opened.detail}`)
    const ledger = opened.ledger
    const countRows = (table: string): number => {
      const raw = new Database(path, { readonly: true })
      try {
        return (raw.query(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n
      } finally {
        raw.close()
      }
    }
    try {
      const parent = await enrollParent(instance.host)
      const selfView = readWatchRecoveryPayload(
        await instance.rpc.call("watchRecovery", {
          operation: "view",
          branch: "ordinary",
          sessionID: PARENT,
          taskID: parent.taskID,
          mode: "alert",
          intent: "transfer-only",
        }),
      )
      expect(selfView?.task?.goal).toBe("Ship the parent")
      expect(selfView?.review?.goal).toBe("Ship the parent")

      const { childTaskID } = await delegate(instance, parent.taskID, parent.version)
      const parentTask = show(ledger, parent.taskID)
      const childBefore = show(ledger, childTaskID)
      const parentView = readWatchRecoveryPayload(
        await instance.rpc.call("watchRecovery", {
          operation: "view",
          branch: "ordinary",
          sessionID: PARENT,
          taskID: parent.taskID,
          mode: "alert",
          intent: "transfer-only",
        }),
      )
      expect(parentView?.task).toBeNull()
      expect(parentView?.review?.goal).toBe("Ship the parent")

      const unreadyView = readWatchRecoveryPayload(
        await instance.rpc.call("watchRecovery", {
          operation: "view",
          branch: "ordinary",
          sessionID: PARENT,
          taskID: childTaskID,
          mode: "alert",
          intent: "transfer-only",
        }),
      )
      expect(unreadyView).toMatchObject({ ok: true, task: null, challenge: null, failure: null })
      expect(unreadyView?.review?.goal).toBeNull()
      expect(unreadyView?.review?.targetSessionID).toBe(CHILD)
      expect(unreadyView?.review?.expectedTaskVersion).toBe(childBefore.version)
      expect(unreadyView?.missingEvidence).toContain("delegated child")

      const unreadyPrepare = readWatchRecoveryPayload(
        await instance.rpc.call("watchRecovery", {
          operation: "prepare",
          branch: "ordinary",
          sessionID: PARENT,
          taskID: childTaskID,
          expectedVersion: childBefore.version,
          mode: "alert",
          intent: "transfer-only",
        }),
      )
      expect(unreadyPrepare).toMatchObject({
        ok: false,
        task: null,
        challenge: null,
        failure: { code: "E_WATCH_INVALID_TRANSITION" },
      })
      expect(unreadyPrepare?.review?.goal).toBeNull()
      expect(unreadyPrepare?.missingEvidence).toContain("delegated child")
      expect(countRows("watch_recovery_challenges")).toBe(0)

      const revokedRaw = await instance.rpc.call("watchDelegation", {
        operation: "revoke",
        sessionID: PARENT,
        parentTaskID: parentTask.taskID,
        targetSessionID: CHILD,
        expectedVersion: parentTask.version,
      })
      const revoked = readWatchDelegationGrantPayload(revokedRaw)
      expect(revoked?.ok).toBe(true)

      const staleView = readWatchRecoveryPayload(
        await instance.rpc.call("watchRecovery", {
          operation: "view",
          branch: "ordinary",
          sessionID: PARENT,
          taskID: childTaskID,
          mode: "alert",
          intent: "transfer-only",
        }),
      )
      expect(staleView).toMatchObject({ ok: true, task: null, challenge: null, failure: null })
      expect(staleView?.review?.goal).toBeNull()
      expect(staleView?.missingEvidence).toContain("delegated child")

      const stalePrepare = readWatchRecoveryPayload(
        await instance.rpc.call("watchRecovery", {
          operation: "prepare",
          branch: "ordinary",
          sessionID: PARENT,
          taskID: childTaskID,
          expectedVersion: childBefore.version,
          mode: "alert",
          intent: "transfer-only",
        }),
      )
      expect(stalePrepare).toMatchObject({
        ok: false,
        task: null,
        challenge: null,
        failure: { code: "E_WATCH_INVALID_TRANSITION" },
      })
      expect(stalePrepare?.review?.goal).toBeNull()

      // A dummy challenge proves the ordinary refusal does not consume or
      // mutate anything; it is not a real delegated token.
      const dummyConfirm = readWatchRecoveryPayload(
        await instance.rpc.call("watchRecovery", {
          operation: "confirm",
          branch: "ordinary",
          sessionID: PARENT,
          taskID: childTaskID,
          expectedVersion: childBefore.version,
          challenge: "ordinary-delegated-child-dummy-challenge",
          termsDigest: "ordinary-delegated-child-dummy-digest",
          mode: "alert",
          intent: "transfer-only",
        }),
      )
      expect(dummyConfirm).toMatchObject({
        ok: false,
        task: null,
        challenge: null,
        failure: { code: "E_WATCH_INVALID_TRANSITION" },
      })
      expect(dummyConfirm?.review?.goal).toBeNull()
      expect(dummyConfirm?.missingEvidence).toContain("delegated child")
      expect(countRows("watch_recovery_challenges")).toBe(0)
      expect(countRows("watch_recovery_audit")).toBe(0)
      expect(countRows("watch_delegated_recovery_challenges")).toBe(0)
      expect(countRows("watch_delegated_recovery_audit")).toBe(0)
      expect(show(ledger, childTaskID)).toMatchObject({
        taskID: childTaskID,
        version: childBefore.version,
        generation: childBefore.generation,
        ownerActivation: childBefore.ownerActivation,
        watchState: childBefore.watchState,
        taskState: childBefore.taskState,
        attemptsUsed: childBefore.attemptsUsed,
      })
      expect(instance.host.prompts).toEqual([])
      expect(instance.host.generations).toEqual([])
      expect(instance.host.interrupts).toEqual([])
    } finally {
      await instance.unload()
      ledger.close()
    }
  })

  test("ambiguous branch fields and stale UI confirm are refused before mutation", async () => {
    const state = stateDirectory()
    const instance = await loaded(state)
    try {
      const parent = await enrollParent(instance.host)
      const ambiguous = await instance.rpc.call("watchRecovery", {
        operation: "view",
        branch: "child-rebind",
        sessionID: PARENT,
        taskID: parent.taskID,
        parentTaskID: parent.taskID,
        childTaskID: parent.taskID,
        mode: "alert",
        intent: "transfer-only",
      })
      const parsed = readWatchRecoveryPayload(ambiguous)
      expect(parsed).toMatchObject({ ok: false, failure: { code: "E_WATCH_INVALID" } })
      const unknownBranch = await instance.rpc.call("watchRecovery", {
        operation: "view",
        branch: "typo",
        sessionID: PARENT,
        taskID: parent.taskID,
        mode: "alert",
        intent: "transfer-only",
      })
      expect(readWatchRecoveryPayload(unknownBranch)).toMatchObject({
        ok: false,
        failure: { code: "E_WATCH_INVALID" },
      })
      const revoked = await instance.rpc.call("watchRecovery", {
        operation: "confirm",
        branch: "ordinary",
        sessionID: PARENT,
        taskID: parent.taskID,
        expectedVersion: parent.version,
        challenge: "not-a-real-challenge",
        termsDigest: "digest",
        mode: "alert",
        intent: "transfer-only",
      })
      expect(readWatchRecoveryPayload(revoked)).toMatchObject({ ok: false, challenge: null })
    } finally {
      await instance.unload()
    }
  })

  test("one-hop, source and closing changes during cascade prepare refuse without issuing a challenge", async () => {
    const state = stateDirectory()
    const oldInstance = await loaded(state)
    const newInstance = await loaded(state)
    const path = join(state, "watch-ledger.sqlite3")
    const opened = openWatchLedger({ path, busyTimeoutMs: 2_000, openAttempts: 20, now: () => oldInstance.host.now() })
    if (!opened.ok) throw new Error(`${opened.code}: ${opened.detail}`)
    const ledger = opened.ledger
    let newInstanceClosed = false
    try {
      const parent = await enrollParent(oldInstance.host)
      const { childTaskID } = await delegate(oldInstance, parent.taskID, parent.version)
      const parentTask = show(ledger, parent.taskID)
      const childTask = show(ledger, childTaskID)
      quiesce(ledger, parentTask.taskID, parentTask.generation, parentTask.ownerActivation, oldInstance.host.now())
      quiesce(ledger, childTask.taskID, childTask.generation, childTask.ownerActivation, oldInstance.host.now())

      const baseOne = newInstance.host.lookups.filter((id) => id === CHILD).length
      const gateOne = deferred()
      newInstance.host.setSessionGate(CHILD, gateOne.promise)
      const pendingOne = newInstance.rpc.call("watchRecovery", {
        operation: "prepare",
        branch: "parent-cascade",
        sessionID: PARENT,
        parentTaskID: parentTask.taskID,
        expectedVersion: parentTask.version,
        mode: "alert",
        intent: "transfer-only",
      })
      await waitFor(() => newInstance.host.lookups.filter((id) => id === CHILD).length > baseOne)
      newInstance.host.setSession({ id: CHILD, parentID: "ses_other_parent", directory: DIRECTORY })
      gateOne.resolve()
      const oneHop = readWatchRecoveryPayload(await pendingOne)
      expect(oneHop).toMatchObject({ ok: false, challenge: null })
      expect(show(ledger, parentTask.taskID).ownerActivation).toBe(parentTask.ownerActivation)
      let raw = new Database(path)
      expect((raw.query("SELECT COUNT(*) AS n FROM watch_parent_cascade_challenges").get() as { n: number }).n).toBe(0)
      raw.close()

      newInstance.host.setSession({ id: CHILD, parentID: PARENT, directory: DIRECTORY })
      const grant = ledger.delegationGrantsFor(parentTask.taskID)
      if (!grant.ok) throw new Error(grant.code)
      const active = grant.value.find((entry) => entry.state === "granted")
      if (active === undefined) throw new Error("active source grant missing")
      const baseTwo = newInstance.host.lookups.filter((id) => id === CHILD).length
      const gateTwo = deferred()
      newInstance.host.setSessionGate(CHILD, gateTwo.promise)
      const pendingTwo = newInstance.rpc.call("watchRecovery", {
        operation: "prepare",
        branch: "parent-cascade",
        sessionID: PARENT,
        parentTaskID: parentTask.taskID,
        expectedVersion: show(ledger, parentTask.taskID).version,
        mode: "alert",
        intent: "transfer-only",
      })
      await waitFor(() => newInstance.host.lookups.filter((id) => id === CHILD).length > baseTwo)
      const revoked = ledger.revokeDelegationGrant({
        parentTaskId: parentTask.taskID,
        targetSessionId: CHILD,
        callerSessionId: PARENT,
        ownerActivation: parentTask.ownerActivation,
        expectedVersion: show(ledger, parentTask.taskID).version,
        at: oldInstance.host.now(),
      })
      expect(revoked.ok).toBe(true)
      gateTwo.resolve()
      const sourceChanged = readWatchRecoveryPayload(await pendingTwo)
      expect(sourceChanged).toMatchObject({ ok: false, challenge: null })
      expect(show(ledger, parentTask.taskID).ownerActivation).toBe(parentTask.ownerActivation)

      const baseThree = newInstance.host.lookups.filter((id) => id === CHILD).length
      const gateThree = deferred()
      newInstance.host.setSessionGate(CHILD, gateThree.promise)
      const pendingThree = newInstance.rpc.call("watchRecovery", {
        operation: "prepare",
        branch: "parent-cascade",
        sessionID: PARENT,
        parentTaskID: parentTask.taskID,
        expectedVersion: show(ledger, parentTask.taskID).version,
        mode: "alert",
        intent: "transfer-only",
      })
      await waitFor(() => newInstance.host.lookups.filter((id) => id === CHILD).length > baseThree)
      const unloading = newInstance.unload()
      newInstanceClosed = true
      gateThree.resolve()
      const closing = readWatchRecoveryPayload(await pendingThree)
      expect(closing).toMatchObject({ ok: false, challenge: null, failure: { code: "E_WATCH_UNAVAILABLE" } })
      await unloading
    } finally {
      if (!newInstanceClosed) await newInstance.unload()
      await oldInstance.unload()
      ledger.close()
    }
  })
})
