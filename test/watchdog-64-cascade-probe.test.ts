/**
 * W4 offline parent-cascade tracer.
 *
 * The fake host supplies only transport/session facts. The watch application,
 * ledger, delegation authority, task-stop coordinator, recovery RPC, parent
 * cascade ledger and candidate collector are the committed modules. The real
 * public child create is the parent's real run; this test pins the payload and
 * the actual parent-cascade/child-rebind composition.
 */

import { afterAll, describe, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { verifiedCoverage, type CoverageClaim } from "../scripts/research/watchdog/64/coverage.ts"
import { PROBE_LOG_ENV } from "../scripts/research/watchdog/64/environment.ts"
import { sessionCreatePayload } from "../scripts/research/watchdog/64/host-api.ts"
import { captureWaitTask } from "../scripts/research/watchdog/64/wait-facts.ts"
import {
  captureSnapshotSummaries,
} from "../scripts/research/watchdog/64/safe-facts.ts"
import { WATCH_RPC_ID } from "../scripts/research/watchdog/64/watch-plugin/protocol.ts"
import { setupWatchProbe } from "../scripts/research/watchdog/64/watch-plugin/index.ts"
import { fakeHost } from "./fake-host.ts"

const PARENT = "ses_w4_parent"
const A = "ses_w4_child_a"
const B = "ses_w4_child_b"
const GOAL = "W4 parent cascade probe"
const LOCATION = "/tmp/opencode/watch64-cascade-fake"
const scratch = mkdtempSync(join(tmpdir(), "watch64-cascade-probe-"))
const prior = {
  state: process.env["XDG_STATE_HOME"],
  home: process.env["HOME"],
  override: process.env["SESSION_PEERS_WATCH_STATE_DIR"],
  log: process.env[PROBE_LOG_ENV],
}

afterAll(() => {
  if (prior.state === undefined) delete process.env["XDG_STATE_HOME"]
  else process.env["XDG_STATE_HOME"] = prior.state
  if (prior.home === undefined) delete process.env["HOME"]
  else process.env["HOME"] = prior.home
  if (prior.override === undefined) delete process.env["SESSION_PEERS_WATCH_STATE_DIR"]
  else process.env["SESSION_PEERS_WATCH_STATE_DIR"] = prior.override
  if (prior.log === undefined) delete process.env[PROBE_LOG_ENV]
  else process.env[PROBE_LOG_ENV] = prior.log
  rmSync(scratch, { recursive: true, force: true })
})

function snapshot(sessionID: string): Record<string, unknown> {
  return {
    contractVersion: 1,
    boot: "boot-w4",
    incarnation: "incarnation-w4",
    observedAt: 1_000_000,
    available: true,
    location: { directory: LOCATION },
    sessionID,
    execution: {
      state: "idle",
      claimed: false,
      lastBusyAt: null,
      lastIdleAt: null,
      outcome: null,
    },
    forms: [],
    retry: null,
    inbox: { cursor: 3, ordinal: 1, items: [] },
    cursor: { revision: 0, inbox: 3 },
    coverage: { execution: "exact", forms: "exact", retry: "exact", inbox: "exact" },
  }
}

const record = (value: unknown): Record<string, unknown> => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("expected object")
  return value as Record<string, unknown>
}
const subrecord = (value: unknown): Record<string, unknown> => record(value)

const sqlite = new Database(":memory:")
const sqliteVersion = (sqlite.query("SELECT sqlite_version() AS version").get() as { version: string }).version
sqlite.close()
const canUseWatchLedger = (() => {
  const parts = sqliteVersion.split(".").map((part) => Number(part))
  const required = [3, 51, 3]
  for (let index = 0; index < required.length; index += 1) {
    const actual = parts[index] ?? 0
    if (actual !== required[index]) return actual > required[index]!
  }
  return true
})()

function setState(name: string): void {
  process.env["XDG_STATE_HOME"] = join(scratch, name)
  process.env["HOME"] = join(scratch, "home")
  delete process.env["SESSION_PEERS_WATCH_STATE_DIR"]
  process.env[PROBE_LOG_ENV] = join(scratch, `${name}.jsonl`)
}

async function startHarness(
  name: string,
  observation?: (input: { readonly sessionID: string }) => Promise<{
    snapshot: unknown
    close: () => Promise<void>
  }>,
) {
  setState(name)
  const host = fakeHost({
    appVersion: "2.3.0-watchdog-lifecycle.1",
    now: 1_000_000,
    location: LOCATION,
    sessions: [{ id: PARENT }, { id: A, parentID: PARENT }, { id: B, parentID: PARENT }],
    observation:
      observation ??
      (async (input) => ({ snapshot: snapshot(input.sessionID), close: async () => undefined })),
  })
  ;(host.context.app as { name: string }).name = "cli"
  const cleanup = await setupWatchProbe(host.context, { sqliteVersion: "3.53.4" })
  const surface = host.rpcs.find((candidate) => candidate.id === WATCH_RPC_ID)
  if (surface === undefined) throw new Error("the cascade probe did not register its private RPC")
  const enrolled = record(
    await surface.call("enroll", {
      callerSessionID: PARENT,
      targetSessionID: PARENT,
      requestID: `w4-${name}-parent`,
      goal: GOAL,
      mode: "alert",
    }),
  )
  const parentTask = captureWaitTask(subrecord(subrecord(enrolled["outcome"])["task"]))
  if (parentTask === null) throw new Error("parent enroll returned no task")
  return { host, surface, cleanup, parentTask, logPath: process.env[PROBE_LOG_ENV]! }
}

async function delegationGrant(
  surface: { call(method: string, input: unknown): Promise<unknown> },
  parentTask: NonNullable<ReturnType<typeof captureWaitTask>>,
  parentVersion: number,
  targetSessionID: string,
) {
  const prepared = record(
    await surface.call("delegation", {
      operation: "prepare",
      sessionID: PARENT,
      parentTaskID: parentTask.taskID,
      expectedVersion: parentVersion,
      targetSessionID,
      mode: "alert",
    }),
  )
  expect(prepared["delegationOk"]).toBe(true)
  const challenge = subrecord(prepared["challenge"])
  const confirmed = record(
    await surface.call("delegation", {
      operation: "confirm",
      sessionID: PARENT,
      parentTaskID: parentTask.taskID,
      expectedVersion: parentVersion,
      targetSessionID,
      mode: "alert",
      challenge: challenge["challenge"],
      generation: challenge["generation"],
      termsDigest: challenge["termsDigest"],
      scopeDirectory: challenge["scopeDirectory"],
      scopePeerScope: challenge["scopePeerScope"],
    }),
  )
  expect(confirmed["delegationOk"]).toBe(true)
  return subrecord(confirmed["grant"])
}

async function delegateChild(
  surface: { call(method: string, input: unknown): Promise<unknown> },
  parentTask: NonNullable<ReturnType<typeof captureWaitTask>>,
  targetSessionID: string,
  label: string,
) {
  const response = record(
    await surface.call("delegate", {
      callerSessionID: PARENT,
      parentTaskID: parentTask.taskID,
      targetSessionID,
      requestID: `w4-${label}-delegate`,
      goal: GOAL,
      mode: "alert",
      expectedVersion: parentTask.version,
    }),
  )
  const outcome = subrecord(response["outcome"])
  expect(outcome["ok"]).toBe(true)
  const task = captureWaitTask(outcome["task"])
  if (task === null) throw new Error(`${label} delegate returned no task`)
  return task
}

async function pauseTask(
  surface: { call(method: string, input: unknown): Promise<unknown> },
  taskID: string,
  expectedVersion: number,
) {
  const response = record(
    await surface.call("pauseAndAwait", { callerSessionID: PARENT, taskID, expectedVersion }),
  )
  const outcome = subrecord(response["outcome"])
  expect(outcome["ok"]).toBe(true)
  return { response, outcome, stop: response["stop"] === null ? null : subrecord(response["stop"]) }
}

async function childViewTask(
  surface: { call(method: string, input: unknown): Promise<unknown> },
  parentTaskID: string,
  targetSessionID: string,
) {
  const view = record(
    await surface.call("delegation", { operation: "view", sessionID: PARENT, parentTaskID }),
  )
  const payload = subrecord(view["view"])
  const entry = (payload["children"] as readonly unknown[])
    .map(subrecord)
    .find((child) => child["targetSessionID"] === targetSessionID)
  const task = entry === undefined ? null : captureWaitTask(subrecord(entry["task"]))
  if (task === null) throw new Error(`no authorized view for ${targetSessionID}`)
  return task
}

async function cascade(
  surface: { call(method: string, input: unknown): Promise<unknown> },
  parentTaskID: string,
  operation: "view" | "prepare" | "confirm",
  expectedVersion: number,
  extra: Readonly<Record<string, unknown>> = {},
) {
  return record(
    await surface.call("cascadeRecovery", {
      operation,
      sessionID: PARENT,
      parentTaskID,
      mode: "alert",
      intent: "resume-monitoring",
      expectedVersion,
      ...extra,
    }),
  )
}

function cascadeChild(children: unknown, taskID: string): Record<string, unknown> {
  const rows = Array.isArray(children) ? children.map(subrecord) : []
  const child = rows.find((entry) => entry["taskID"] === taskID)
  if (child === undefined) throw new Error(`cascade inspection has no child ${taskID}`)
  return child
}

describe("public cascade payloads", () => {
  test("the child create payload remains a parentID-only one-hop request", () => {
    expect(sessionCreatePayload({ parentID: PARENT, title: "child" })).toEqual({
      title: "child",
      parentID: PARENT,
    })
  })

  test("a missing or failed required check cannot complete a claim", () => {
    const claims: readonly CoverageClaim[] = [
      { name: "probe claim", group: "cascade", prefixes: ["probe."], requires: ["probe.required"] },
    ]
    expect(verifiedCoverage(claims, new Set(["cascade"]), [{ name: "probe.other", ok: true }])).toEqual([])
    expect(verifiedCoverage(claims, new Set(["cascade"]), [{ name: "probe.required", ok: false }])).toEqual([])
    expect(verifiedCoverage(claims, new Set(["cascade"]), [{ name: "probe.required", ok: true }])).toEqual([
      "probe claim",
    ])
  })
})

describe("W4 actual-module parent cascade", () => {
  const w4 = canUseWatchLedger ? test : test.skip

  w4("cascades a two-child parent, re-grants A, rebinds it and fences a retried B duty", async () => {
    const h = await startHarness("positive")
    try {
      const grantA = await delegationGrant(h.surface, h.parentTask, h.parentTask.version, A)
      const grantB = await delegationGrant(h.surface, h.parentTask, h.parentTask.version, B)
      const taskA = await delegateChild(h.surface, h.parentTask, A, "a")
      const taskB = await delegateChild(h.surface, h.parentTask, B, "b")

      const pausedAStop = await pauseTask(h.surface, taskA.taskID, taskA.version)
      expect(pausedAStop.stop).toMatchObject({
        barrier: "stored",
        drained: true,
        timedOut: false,
        quiesced: true,
      })
      const pausedBStop = await pauseTask(h.surface, taskB.taskID, taskB.version)
      expect(pausedBStop.stop).toMatchObject({
        barrier: "stored",
        drained: true,
        timedOut: false,
        quiesced: true,
      })
      const pausedA = await childViewTask(h.surface, h.parentTask.taskID, A)
      const pausedB = await childViewTask(h.surface, h.parentTask.taskID, B)
      expect(pausedA.watchState).toBe("paused")
      expect(pausedB.watchState).toBe("paused")
      const parentPaused = await pauseTask(h.surface, h.parentTask.taskID, h.parentTask.version)
      expect(parentPaused.stop).toMatchObject({ barrier: "stored", drained: true, timedOut: false, quiesced: true })
      const pausedParent = captureWaitTask(subrecord(parentPaused.outcome["task"]))
      expect(pausedParent?.watchState).toBe("paused")
      const parentVersion = pausedParent!.version

      // Wrong caller and stale parent version do not consume a cascade challenge.
      const wrongCaller = record(
        await h.surface.call("cascadeRecovery", {
          operation: "prepare",
          sessionID: A,
          parentTaskID: h.parentTask.taskID,
          mode: "alert",
          intent: "resume-monitoring",
          expectedVersion: parentVersion,
        }),
      )
      expect(subrecord(wrongCaller["payload"])["ok"]).toBe(false)
      expect(wrongCaller["challenge"]).toBeNull()
      const stale = await cascade(h.surface, h.parentTask.taskID, "prepare", parentVersion + 1)
      expect(subrecord(stale["payload"])["ok"]).toBe(false)
      expect(stale["challenge"]).toBeNull()
      const foreignParent = record(
        await h.surface.call("cascadeRecovery", {
          operation: "prepare",
          sessionID: PARENT,
          parentTaskID: "tsk_w4_foreign",
          mode: "alert",
          intent: "resume-monitoring",
          expectedVersion: parentVersion,
        }),
      )
      expect(subrecord(foreignParent["payload"])["ok"]).toBe(false)
      expect(foreignParent["challenge"]).toBeNull()

      const view = await cascade(h.surface, h.parentTask.taskID, "view", parentVersion)
      const viewPayload = subrecord(view["payload"])
      expect(viewPayload["ok"]).toBe(true)
      const viewReview = subrecord(viewPayload["review"])
      expect(viewReview["branch"]).toBe("parent-cascade")
      expect(viewReview["parentTaskID"]).toBe(h.parentTask.taskID)
      expect((viewReview["children"] as readonly unknown[]).length).toBe(2)
      expect(view["challenge"]).toBeNull()

      const prepared = await cascade(h.surface, h.parentTask.taskID, "prepare", parentVersion)
      const preparedPayload = subrecord(prepared["payload"])
      expect(preparedPayload["ok"]).toBe(true)
      const challenge = prepared["challenge"] as string
      const termsDigest = prepared["termsDigest"] as string
      expect(challenge.length).toBeGreaterThan(0)
      const prepareReview = subrecord(preparedPayload["review"])
      expect((prepareReview["sourceGrants"] as readonly unknown[]).length).toBe(2)

      const confirmed = await cascade(h.surface, h.parentTask.taskID, "confirm", parentVersion, {
        challenge,
        termsDigest,
      })
      const confirmedPayload = subrecord(confirmed["payload"])
      expect(confirmedPayload["ok"]).toBe(true)
      const confirmedParent = captureWaitTask(subrecord(confirmedPayload["task"]))
      expect(confirmedParent).toMatchObject({
        watchState: "active",
        generation: h.parentTask.generation + 1,
        version: parentVersion + 1,
      })
      expect(confirmed["challenge"]).toBeNull()
      expect(subrecord(confirmed["oldFinalizer"])["quiesced"]).toBe(false)

      const inspection = record(
        await h.surface.call("inspectCascade", {
          sessionID: PARENT,
          parentTaskID: h.parentTask.taskID,
        }),
      )
      const confirmedA = cascadeChild(inspection["children"], taskA.taskID)
      const confirmedB = cascadeChild(inspection["children"], taskB.taskID)
      expect(confirmedA).toMatchObject({ watchState: "paused", version: pausedA.version + 1 })
      expect(confirmedB).toMatchObject({ watchState: "paused", version: pausedB.version + 1 })
      expect(inspection["available"]).toBe(true)
      const audit = subrecord(inspection["audit"])
      expect(audit["intent"]).toBe("resume-monitoring")
      expect(audit["newGeneration"]).toBe(h.parentTask.generation + 1)
      expect((inspection["children"] as readonly unknown[]).length).toBe(2)
      const grantsAfter = (inspection["grants"] as readonly unknown[]).map(subrecord)
      expect(grantsAfter.filter((grant) => grant["state"] === "revoked").length).toBe(2)
      expect(grantsAfter.filter((grant) => grant["state"] === "granted").length).toBe(0)
      for (const [grant, target] of [
        [grantA, A],
        [grantB, B],
      ] as const) {
        const after = grantsAfter.find((entry) => entry["grantID"] === grant["grantID"])
        expect(after).toMatchObject({
          state: "revoked",
          version: (grant["version"] as number) + 1,
          targetSessionID: target,
        })
      }

      // inspectCascade is gated by the actual delegation view before SQL.
      const wrongCallerInspect = record(
        await h.surface.call("inspectCascade", { sessionID: A, parentTaskID: h.parentTask.taskID }),
      )
      expect(wrongCallerInspect).toMatchObject({
        available: false,
        view: null,
        audit: null,
        children: [],
        grants: [],
      })
      const foreignInspect = record(
        await h.surface.call("inspectCascade", {
          sessionID: PARENT,
          parentTaskID: "tsk_w4_foreign",
        }),
      )
      expect(foreignInspect).toMatchObject({
        available: false,
        view: null,
        audit: null,
        children: [],
        grants: [],
      })

      // Fresh scoped grant to A only; B keeps its paused binding.
      const grantA2 = await delegationGrant(
        h.surface,
        h.parentTask,
        confirmedParent!.version,
        A,
      )
      expect(grantA2).toMatchObject({
        state: "granted",
        targetSessionID: A,
        mode: "alert",
        generation: confirmedParent!.generation,
        scopeDirectory: LOCATION,
      })

      const rebindPrepare = record(
        await h.surface.call("childRecovery", {
          operation: "prepare",
          sessionID: PARENT,
          parentTaskID: h.parentTask.taskID,
          childTaskID: taskA.taskID,
          mode: "alert",
          intent: "resume-monitoring",
          expectedVersion: Number(confirmedA["version"]),
          expectedParentVersion: confirmedParent!.version,
        }),
      )
      const rebindPayload = subrecord(rebindPrepare["payload"])
      expect(rebindPayload["ok"]).toBe(true)
      const rebindChallenge = rebindPrepare["challenge"] as string
      const rebindTerms = rebindPrepare["termsDigest"] as string
      const rebindReview = subrecord(rebindPayload["review"])
      const rebindSource = (rebindReview["sourceGrants"] as readonly unknown[]).map(subrecord)[0]
      expect(rebindSource?.["grantID"]).toBe(grantA2["grantID"])
      expect(rebindSource?.["version"]).toBe(grantA2["version"])
      const rebindConfirmed = record(
        await h.surface.call("childRecovery", {
          operation: "confirm",
          sessionID: PARENT,
          parentTaskID: h.parentTask.taskID,
          childTaskID: taskA.taskID,
          mode: "alert",
          intent: "resume-monitoring",
          expectedVersion: rebindReview["expectedTaskVersion"],
          expectedParentVersion: confirmedParent!.version,
          challenge: rebindChallenge,
          termsDigest: rebindTerms,
        }),
      )
      const rebindConfirmedPayload = subrecord(rebindConfirmed["payload"])
      expect(rebindConfirmedPayload["ok"]).toBe(true)
      const rebindTask = captureWaitTask(subrecord(rebindConfirmedPayload["task"]))
      expect(rebindTask).toMatchObject({
        watchState: "active",
        generation: (confirmedA["generation"] as number) + 1,
        version: (confirmedA["version"] as number) + 1,
        attemptsUsed: 0,
      })
      const afterRebind = record(
        await h.surface.call("inspectCascade", {
          sessionID: PARENT,
          parentTaskID: h.parentTask.taskID,
        }),
      )
      const afterRebindA = cascadeChild(afterRebind["children"], taskA.taskID)
      const afterRebindB = cascadeChild(afterRebind["children"], taskB.taskID)
      expect(afterRebindA).toMatchObject({
        watchState: "active",
        generation: (confirmedA["generation"] as number) + 1,
        version: (confirmedA["version"] as number) + 1,
      })
      expect(afterRebindB).toMatchObject({
        watchState: "paused",
        generation: confirmedB["generation"],
        version: confirmedB["version"],
      })
      const parentAfterRebind = record(
        await h.surface.call("show", { sessionID: PARENT, taskID: h.parentTask.taskID }),
      )
      expect(
        captureWaitTask(subrecord(subrecord(parentAfterRebind["outcome"])["task"])),
      ).toMatchObject({
        watchState: "active",
        generation: confirmedParent!.generation,
        version: confirmedParent!.version,
      })

      // Retry a pause duty on already-paused B; the parent source grant to B is fenced.
      const retryPause = await pauseTask(h.surface, taskB.taskID, Number(confirmedB["version"]))
      expect(retryPause.stop?.["drained"]).toBe(true)
      expect(retryPause.stop?.["timedOut"]).toBe(false)
      expect(retryPause.stop?.["quiesced"]).toBe(true)
      const fenced = record(
        await h.surface.call("delegation", {
          operation: "prepare",
          sessionID: PARENT,
          parentTaskID: h.parentTask.taskID,
          expectedVersion: confirmedParent!.version,
          targetSessionID: B,
          mode: "alert",
        }),
      )
      expect(fenced["delegationOk"]).toBe(false)
      expect(fenced["challenge"]).toBeNull()
      expect(subrecord(fenced["failure"])["code"]).toBeTruthy()
      const finalInspection = record(
        await h.surface.call("inspectCascade", {
          sessionID: PARENT,
          parentTaskID: h.parentTask.taskID,
        }),
      )
      const finalGrantA = (finalInspection["grants"] as readonly unknown[])
        .map(subrecord)
        .find((grant) => grant["grantID"] === grantA2["grantID"])
      expect(finalGrantA).toMatchObject({
        state: "granted",
        version: grantA2["version"],
        targetSessionID: A,
      })
      const finalB = cascadeChild(finalInspection["children"], taskB.taskID)
      expect(finalB).toMatchObject({ watchState: "paused", version: confirmedB["version"] })
      const finalGrants = (finalInspection["grants"] as readonly unknown[]).map(subrecord)
      expect(
        finalGrants.filter((grant) => grant["targetSessionID"] === B && grant["state"] === "granted")
          .length,
      ).toBe(0)
      const diagnostics = record(await h.surface.call("diagnostics", {}))
      expect(diagnostics["deliverySends"]).toBe(0)
      expect(h.host.prompts).toEqual([])
      expect(h.host.generations).toEqual([])
      expect(h.host.interrupts).toEqual([])
      const logText = readFileSync(h.logPath, "utf8")
      expect(logText).not.toContain(GOAL)
      expect(logText).not.toContain(challenge)
      expect(logText).not.toContain(rebindChallenge)
      const callReports = [view, prepared, confirmed, rebindPrepare, rebindConfirmed]
      for (const call of callReports) {
        const snapshots = captureSnapshotSummaries(call["snapshots"])
        expect(snapshots.length).toBe(2)
        expect(snapshots.every((entry) => entry.kind === "available" && entry.inboxCount === 0)).toBe(true)
        expect(call["reads"]).toMatchObject({ snapshots: 2, permissions: 2, asks: 2 })
      }
    } finally {
      await h.cleanup()
    }
  })

  w4("an unknown parent snapshot refuses cascade prepare without a challenge", async () => {
    const h = await startHarness("unknown", async () => ({
      snapshot: { kind: "unknown", reason: "invalid-shape" },
      close: async () => undefined,
    }))
    try {
      const grantA = await delegationGrant(h.surface, h.parentTask, h.parentTask.version, A)
      expect(grantA["state"]).toBe("granted")
      const taskA = await delegateChild(h.surface, h.parentTask, A, "unknown-a")
      await pauseTask(h.surface, h.parentTask.taskID, h.parentTask.version)
      await pauseTask(h.surface, taskA.taskID, taskA.version)
      const prepared = await cascade(h.surface, h.parentTask.taskID, "prepare", h.parentTask.version + 1)
      expect(subrecord(prepared["payload"])["ok"]).toBe(false)
      expect(prepared["challenge"]).toBeNull()
      const shown = record(
        await h.surface.call("show", { sessionID: PARENT, taskID: h.parentTask.taskID }),
      )
      expect(subrecord(subrecord(shown["outcome"])["task"])["watchState"]).toBe("paused")
    } finally {
      await h.cleanup()
    }
  })

  test("the W4 runner refuses to start without confirmation", () => {
    const runner = join(import.meta.dir, "..", "scripts", "research", "watchdog", "64", "run-cascade-probe.ts")
    const result = spawnSync(process.execPath, [runner], {
      encoding: "utf8",
      timeout: 15_000,
      env: { ...process.env, WATCH64_PROBE_CONFIRM: "" },
    })
    expect(result.status).toBe(2)
    expect(result.stderr).toContain("WATCH64_PROBE_CONFIRM")
  })
})
