/**
 * A real observer after a responsibility transfer: old owner facts are not a
 * new baseline, a late old sample cannot overwrite the new binding, and paused
 * work is not sampled.
 */

import { afterEach, describe, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { createHost } from "../src/host/index.ts"
import { openWatchLedger, type WatchLedger } from "../src/watch/ledger.ts"
import { createWatchObserver, type WatchObserver } from "../src/watch/observe.ts"
import { createWatchApplication, type WatchApplication } from "../src/watch/service.ts"
import { CALLER_SESSION_ID, fakeHost } from "./fake-host.ts"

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
const describeObserver = safeRuntime ? describe : describe.skip

const scratch: string[] = []
afterEach(() => {
  for (const directory of scratch.splice(0)) rmSync(directory, { recursive: true, force: true })
})

const WATCH_OPTIONS = {
  idleMs: 2_000,
  runningSilentMs: 10_000,
  waitOverdueMs: 60_000,
  tickMs: 1_000,
  correctionObservationMs: 5 * 60_000,
  correctionWindowMs: 20 * 60_000,
}

const OLD_OWNER = "act-old"
const NEW_OWNER = "act-new"
const SCOPE = "default"

interface Harness {
  readonly app: WatchApplication
  readonly observer: WatchObserver
  readonly ledger: WatchLedger
  readonly authority: NonNullable<ReturnType<WatchApplication["correctionAuthority"]>>
  readonly host: ReturnType<typeof fakeHost>
  readonly location: string
  readonly close: () => void
}

function harness(): Harness {
  const state = mkdtempSync(join(tmpdir(), "session-peers-recovery-observer-"))
  scratch.push(state)
  const host = fakeHost()
  const ports = createHost(host.context)
  const location = ports.location.directory
  const path = join(state, "watch-ledger.sqlite3")
  const opened = openWatchLedger({ path, busyTimeoutMs: 2_000, openAttempts: 20, now: () => ports.scheduler.now() })
  if (!opened.ok) throw new Error(`${opened.code}: ${opened.detail}`)
  let observer: WatchObserver | undefined
  const app = createWatchApplication({
    ledgerPath: path,
    activationID: OLD_OWNER,
    runtime: { appName: "opencode", appVersion: "2.3.0", platform: "linux", arch: "x64" },
    now: () => ports.scheduler.now(),
    observationFor: (taskID) => observer?.observationFor(taskID) ?? null,
  })
  const authority = app.correctionAuthority()
  if (authority === undefined) throw new Error(`no correction authority: ${app.status().reason ?? "unknown"}`)
  observer = createWatchObserver({
    config: WATCH_OPTIONS,
    directory: location,
    sessions: ports.sessions,
    permissions: ports.permissions,
    events: ports.events,
    scheduler: ports.scheduler,
    store: app,
    asks: ports.storage.asks,
    replies: ports.storage.replies,
    warn: () => {},
  })
  observer.start()
  return {
    app,
    observer,
    ledger: opened.ledger,
    authority,
    host,
    location,
    close() {
      observer?.dispose()
      app.dispose()
      opened.ledger.close()
    },
  }
}

function settle(host: ReturnType<typeof fakeHost>, at: number): void {
  host.emit("session.created", { sessionID: CALLER_SESSION_ID }, at)
  host.emit("session.execution.started", { sessionID: CALLER_SESSION_ID }, at)
  host.emit("session.execution.succeeded", { sessionID: CALLER_SESSION_ID }, at)
  host.setBusy(CALLER_SESSION_ID, at)
  host.setIdle(CALLER_SESSION_ID, at)
}

function enroll(app: WatchApplication): { taskID: string; version: number; generation: number } {
  const enrolled = app.enroll({
    callerSessionID: CALLER_SESSION_ID,
    requestID: "recovery-observer-task",
    goal: "observe the recovered task",
  })
  if (!enrolled.ok || enrolled.task === null) throw new Error(JSON.stringify(enrolled.failure))
  const taskID = enrolled.task.taskID
  const began = app.report({
    callerSessionID: CALLER_SESSION_ID,
    taskID,
    expectedVersion: enrolled.task.version,
    reportID: "recovery-observer-begin",
    kind: "begin",
    evidence: {},
  })
  if (!began.ok || began.task === null) throw new Error(JSON.stringify(began.failure))
  return { taskID, version: began.task.version, generation: began.task.generation }
}

function quiesce(h: Harness, taskID: string, generation: number): void {
  const began = h.authority.beginExecutorStop({
    tasks: [{ taskID, generation, ownerActivation: OLD_OWNER }],
    at: h.host.now(),
    inFlightAtStop: 0,
  })
  if (!began.ok) throw new Error(`${began.code}: ${began.detail}`)
  const completed = h.authority.completeExecutorStop({
    taskID,
    generation,
    ownerActivation: OLD_OWNER,
    at: h.host.now(),
    inFlightAtStop: 0,
  })
  if (!completed.ok) throw new Error(`${completed.code}: ${completed.detail}`)
}

function transfer(
  h: Harness,
  taskID: string,
  expectedVersion: number,
  generation: number,
  mode: "alert" | "limited-correction" = "alert",
): void {
  const prepared = h.ledger.prepareRecovery({
    taskId: taskID,
    callerSessionId: CALLER_SESSION_ID,
    oldOwnerActivation: OLD_OWNER,
    oldGeneration: generation,
    expectedVersion,
    newOwnerActivation: NEW_OWNER,
    targetSessionId: CALLER_SESSION_ID,
    directory: h.location,
    peerScope: SCOPE,
    mode,
    intent: "transfer-only",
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
    at: h.host.now(),
  })
  if (!prepared.ok) throw new Error(`${prepared.code}: ${prepared.detail}`)
  const confirmed = h.ledger.confirmRecovery({
    challenge: prepared.value.challenge,
    taskId: taskID,
    callerSessionId: CALLER_SESSION_ID,
    oldOwnerActivation: OLD_OWNER,
    oldGeneration: generation,
    expectedVersion,
    newOwnerActivation: NEW_OWNER,
    targetSessionId: CALLER_SESSION_ID,
    directory: h.location,
    peerScope: SCOPE,
    mode,
    intent: "transfer-only",
    termsDigest: prepared.value.termsDigest,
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
    at: h.host.now() + 1,
  })
  if (!confirmed.ok) throw new Error(`${confirmed.code}: ${confirmed.detail}`)
}

function readyIdle(h: Harness, taskID: string): void {
  const observation = h.observer.observationFor(taskID)
  expect(observation).toMatchObject({ state: "idle-candidate", trusted: true })
}

describeObserver("recovery observer binding", () => {
  test("transfer discards old ready facts; a late old sample cannot seed the new owner", async () => {
    const h = harness()
    try {
      settle(h.host, h.host.now())
      await new Promise((resolve) => setTimeout(resolve, 0))
      const task = enroll(h.app)
      await h.host.advance(1_000)
      await h.host.advance(1_000)
      readyIdle(h, task.taskID)

      let release!: () => void
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      h.host.setSessionGetGate(gate)
      const advancing = h.host.advance(1_000)
      await new Promise((resolve) => setTimeout(resolve, 0))

      quiesce(h, task.taskID, task.generation)
      transfer(h, task.taskID, task.version, task.generation)
      release()
      await advancing

      // The old observation is not usable after the owner/generation change.
      expect(h.observer.observationFor(task.taskID)).toBeNull()

      await h.host.advance(1_000)
      const fresh = h.observer.observationFor(task.taskID)
      expect(fresh).not.toBeNull()
      expect(fresh?.state).not.toBe("idle-candidate")
      expect(fresh?.trusted).toBe(false)
      expect(fresh?.state).toBe("unknown")
    } finally {
      h.close()
    }
  })

  test("paused transfer is not sampled and has no ready correction authority", async () => {
    const h = harness()
    try {
      settle(h.host, h.host.now())
      await new Promise((resolve) => setTimeout(resolve, 0))
      const task = enroll(h.app)
      await h.host.advance(1_000)
      await h.host.advance(1_000)
      readyIdle(h, task.taskID)

      const current = h.app.show({ sessionID: CALLER_SESSION_ID, taskID: task.taskID })
      if (!current.ok || current.task === null) throw new Error(JSON.stringify(current.failure))
      const paused = h.app.control({
        callerSessionID: CALLER_SESSION_ID,
        taskID: task.taskID,
        expectedVersion: current.task.version,
        operation: "pause",
      })
      if (!paused.ok || paused.task === null) throw new Error(JSON.stringify(paused.failure))
      quiesce(h, task.taskID, task.generation)
      transfer(h, task.taskID, paused.task.version, task.generation)

      await h.host.advance(1_000)
      expect(h.observer.observationFor(task.taskID)).toBeNull()
      expect(await h.observer.refresh(task.taskID)).toBeNull()
      const shown = h.ledger.show({ taskID: task.taskID, sessionID: CALLER_SESSION_ID })
      expect(shown).toMatchObject({ ok: true, value: { watchState: "paused", ownerActivation: NEW_OWNER } })
    } finally {
      h.close()
    }
  })
})
