/**
 * W3 offline child-delegation tracer.
 *
 * The fake host supplies only transport/session facts. The watch application,
 * ledger, delegation authority, task-stop coordinator, recovery RPC, candidate
 * evidence factory and collector are the committed modules. The real public
 * child create is the parent's real run; this test pins the payload and the
 * actual one-hop/delegation/child-rebind composition.
 */

import { afterAll, describe, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { PROBE_LOG_ENV } from "../scripts/research/watchdog/64/environment.ts"
import { captureSnapshotSummaries } from "../scripts/research/watchdog/64/safe-facts.ts"
import {
  captureChildInspection,
  captureWaitTask,
} from "../scripts/research/watchdog/64/wait-facts.ts"
import { sessionCreatePayload } from "../scripts/research/watchdog/64/host-api.ts"
import { WATCH_RPC_ID } from "../scripts/research/watchdog/64/watch-plugin/protocol.ts"
import { setupWatchProbe } from "../scripts/research/watchdog/64/watch-plugin/index.ts"
import { fakeHost } from "./fake-host.ts"

const PARENT = "ses_w3_parent"
const CHILD = "ses_w3_child"
const GOAL = "W3 child delegation probe"
const LOCATION = "/tmp/opencode/watch64-child-fake"
const scratch = mkdtempSync(join(tmpdir(), "watch64-child-probe-"))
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
    boot: "boot-w3",
    incarnation: "incarnation-w3",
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
  options: { readonly childParentID?: string | null } = {},
) {
  setState(name)
  const childSession =
    options.childParentID === null
      ? { id: CHILD }
      : { id: CHILD, parentID: options.childParentID ?? PARENT }
  const host = fakeHost({
    appVersion: "2.3.0-watchdog-lifecycle.1",
    now: 1_000_000,
    location: LOCATION,
    sessions: [{ id: PARENT }, childSession],
    observation: async (input) => ({ snapshot: snapshot(input.sessionID), close: async () => undefined }),
  })
  ;(host.context.app as { name: string }).name = "cli"
  const cleanup = await setupWatchProbe(host.context, { sqliteVersion: "3.53.4" })
  const surface = host.rpcs.find((candidate) => candidate.id === WATCH_RPC_ID)
  if (surface === undefined) throw new Error("the child probe did not register its private RPC")
  const enrolled = record(
    await surface.call("enroll", {
      callerSessionID: PARENT,
      targetSessionID: PARENT,
      requestID: `w3-${name}-parent`,
      goal: GOAL,
      mode: "alert",
    }),
  )
  const parentTask = captureWaitTask(subrecord(subrecord(enrolled["outcome"])["task"]))
  if (parentTask === null) throw new Error("parent enroll returned no task")
  return { host, surface, cleanup, parentTask, logPath: process.env[PROBE_LOG_ENV]! }
}

async function prepareDelegation(
  surface: { call(method: string, input: unknown): Promise<unknown> },
  parentTask: NonNullable<ReturnType<typeof captureWaitTask>>,
) {
  const response = record(
    await surface.call("delegation", {
      operation: "prepare",
      sessionID: PARENT,
      parentTaskID: parentTask.taskID,
      expectedVersion: parentTask.version,
      targetSessionID: CHILD,
      mode: "alert",
    }),
  )
  const challenge = response["challenge"] === null ? null : subrecord(response["challenge"])
  return { response, challenge }
}

async function confirmDelegation(
  surface: { call(method: string, input: unknown): Promise<unknown> },
  parentTask: NonNullable<ReturnType<typeof captureWaitTask>>,
  challenge: Record<string, unknown>,
) {
  return record(
    await surface.call("delegation", {
      operation: "confirm",
      sessionID: PARENT,
      parentTaskID: parentTask.taskID,
      expectedVersion: parentTask.version,
      targetSessionID: CHILD,
      mode: "alert",
      challenge: challenge["challenge"],
      generation: challenge["generation"],
      termsDigest: challenge["termsDigest"],
      scopeDirectory: challenge["scopeDirectory"],
      scopePeerScope: challenge["scopePeerScope"],
    }),
  )
}

async function delegateChild(
  surface: { call(method: string, input: unknown): Promise<unknown> },
  parentTask: NonNullable<ReturnType<typeof captureWaitTask>>,
) {
  const response = record(
    await surface.call("delegate", {
      callerSessionID: PARENT,
      parentTaskID: parentTask.taskID,
      targetSessionID: CHILD,
      requestID: "w3-child-delegate",
      goal: GOAL,
      mode: "alert",
      expectedVersion: parentTask.version,
    }),
  )
  const outcome = subrecord(response["outcome"])
  const task = captureWaitTask(outcome["task"])
  if (task === null) throw new Error("delegate returned no child task")
  return { response, outcome, task }
}

async function pauseChild(
  surface: { call(method: string, input: unknown): Promise<unknown> },
  parentTaskID: string,
  childTask: NonNullable<ReturnType<typeof captureWaitTask>>,
) {
  const response = record(
    await surface.call("pauseAndAwait", {
      callerSessionID: PARENT,
      taskID: childTask.taskID,
      expectedVersion: childTask.version,
    }),
  )
  const outcome = subrecord(response["outcome"])
  const view = record(
    await surface.call("delegation", { operation: "view", sessionID: PARENT, parentTaskID }),
  )
  const viewPayload = subrecord(view["view"])
  const childView = (viewPayload["children"] as readonly unknown[])
    .map(subrecord)
    .find((entry) => entry["taskID"] === childTask.taskID)
  const task = childView === undefined ? null : captureWaitTask(subrecord(childView["task"]))
  if (task === null) throw new Error("child pause returned no authorized child view")
  return { response, outcome, task, stop: response["stop"] === null ? null : subrecord(response["stop"]) }
}

function childRecoveryRequest(
  operation: "view" | "prepare" | "confirm",
  parentTaskID: string,
  childTaskID: string,
  extra: Readonly<Record<string, unknown>> = {},
) {
  return {
    operation,
    sessionID: PARENT,
    parentTaskID,
    childTaskID,
    mode: "alert",
    intent: "resume-monitoring",
    ...extra,
  }
}

describe("W3 public child create payload", () => {
  test("a parentID payload creates a one-hop child without a location", () => {
    expect(sessionCreatePayload({ parentID: PARENT, title: "child" })).toEqual({
      title: "child",
      parentID: PARENT,
    })
    expect(sessionCreatePayload({ directory: LOCATION, title: "root" })).toEqual({
      title: "root",
      location: { directory: LOCATION },
    })
  })

  test("an unavailable child inspection is unknown, never pending=false", () => {
    const inspection = captureChildInspection({
      ok: true,
      child: null,
      binding: { available: false },
      inspection: { available: false, pendingReview: false, ownerMatches: false },
    })
    expect(inspection.available).toBe(false)
    expect(inspection.pendingReview).toBeNull()
    expect(inspection.ownerMatches).toBeNull()
    expect(inspection.binding.available).toBe(false)
  })
})

describe("W3 actual-module child composition", () => {
  const w3 = canUseWatchLedger ? test : test.skip

  w3("delegates a real one-hop child, pauses it and resumes the child binding", async () => {
    const h = await startHarness("positive")
    try {
      const prepared = await prepareDelegation(h.surface, h.parentTask)
      expect(prepared.response["delegationOk"]).toBe(true)
      expect(prepared.response["ok"]).toBe(true)
      if (prepared.challenge === null) throw new Error("no delegation challenge")
      expect(prepared.challenge["targetSessionID"]).toBe(CHILD)
      expect(prepared.challenge["parentTaskID"]).toBe(h.parentTask.taskID)

      const confirmed = await confirmDelegation(h.surface, h.parentTask, prepared.challenge)
      expect(confirmed["delegationOk"]).toBe(true)
      const grant = subrecord(confirmed["grant"])
      expect(grant).toMatchObject({
        state: "granted",
        targetSessionID: CHILD,
        mode: "alert",
        parentTaskID: h.parentTask.taskID,
        parentSessionID: PARENT,
      })

      const delegated = await delegateChild(h.surface, h.parentTask)
      expect(delegated.outcome["ok"]).toBe(true)
      expect(delegated.outcome["created"]).toBe(true)
      expect(delegated.task).toMatchObject({
        watchState: "active",
        taskState: "not-started",
        attemptsUsed: 0,
      })

      const paused = await pauseChild(h.surface, h.parentTask.taskID, delegated.task)
      expect(paused.stop).toMatchObject({
        barrier: "stored",
        drained: true,
        timedOut: false,
        quiesced: true,
      })
      expect(paused.task.watchState).toBe("paused")

      // inspectChild is gated by the actual delegation view: an incorrect
      // caller or parent gets no child binding, source grant or pending bit.
      const wrongCallerInspectResponse = record(
        await h.surface.call("inspectChild", {
          sessionID: CHILD,
          parentTaskID: h.parentTask.taskID,
          childTaskID: delegated.task.taskID,
        }),
      )
      const wrongCallerInspect = captureChildInspection(wrongCallerInspectResponse)
      expect(wrongCallerInspectResponse["view"]).toBeNull()
      expect(wrongCallerInspect).toMatchObject({
        available: false,
        pendingReview: null,
        ownerMatches: null,
        sourceGrantID: null,
      })
      expect(wrongCallerInspect.binding.available).toBe(false)
      const foreignInspectResponse = record(
        await h.surface.call("inspectChild", {
          sessionID: PARENT,
          parentTaskID: "tsk_w3_foreign",
          childTaskID: delegated.task.taskID,
        }),
      )
      const foreignInspect = captureChildInspection(foreignInspectResponse)
      expect(foreignInspectResponse["view"]).toBeNull()
      expect(foreignInspect).toMatchObject({
        available: false,
        pendingReview: null,
        sourceGrantID: null,
      })
      expect(foreignInspect.binding.available).toBe(false)

      // Wrong caller is refused before any challenge is issued.
      const wrongCaller = record(
        await h.surface.call(
          "childRecovery",
          childRecoveryRequest("prepare", h.parentTask.taskID, delegated.task.taskID, {
            sessionID: CHILD,
            expectedVersion: paused.task.version,
            expectedParentVersion: h.parentTask.version,
          }),
        ),
      )
      expect(subrecord(wrongCaller["payload"])["ok"]).toBe(false)
      expect(wrongCaller["challenge"]).toBeNull()

      // A stale parent version is refused too.
      const wrongParent = record(
        await h.surface.call(
          "childRecovery",
          childRecoveryRequest("prepare", h.parentTask.taskID, delegated.task.taskID, {
            expectedVersion: paused.task.version,
            expectedParentVersion: h.parentTask.version + 1,
          }),
        ),
      )
      expect(subrecord(wrongParent["payload"])["ok"]).toBe(false)
      expect(wrongParent["challenge"]).toBeNull()

      const view = record(
        await h.surface.call(
          "childRecovery",
          childRecoveryRequest("view", h.parentTask.taskID, delegated.task.taskID),
        ),
      )
      const viewPayload = subrecord(view["payload"])
      expect(viewPayload["ok"]).toBe(true)
      const review = subrecord(viewPayload["review"])
      expect(review).toMatchObject({
        branch: "child-rebind",
        parentTaskID: h.parentTask.taskID,
        childTaskID: delegated.task.taskID,
        expectedParentVersion: h.parentTask.version,
      })

      const preparedChild = record(
        await h.surface.call(
          "childRecovery",
          childRecoveryRequest("prepare", h.parentTask.taskID, delegated.task.taskID, {
            expectedVersion: paused.task.version,
            expectedParentVersion: h.parentTask.version,
          }),
        ),
      )
      const childPayload = subrecord(preparedChild["payload"])
      expect(childPayload["ok"]).toBe(true)
      const childReview = subrecord(childPayload["review"])
      expect(childReview["branch"]).toBe("child-rebind")
      expect(childReview["expectedParentVersion"]).toBe(h.parentTask.version)
      const sourceGrants = childReview["sourceGrants"] as readonly Record<string, unknown>[]
      expect(sourceGrants[0]).toMatchObject({
        grantID: grant["grantID"],
        version: grant["version"],
        targetSessionID: CHILD,
        mode: "alert",
      })
      const challenge = preparedChild["challenge"] as string
      const termsDigest = preparedChild["termsDigest"] as string
      expect(challenge.length).toBeGreaterThan(0)
      expect(termsDigest.length).toBeGreaterThan(0)

      // Even with a real prepared challenge, a wrong caller sees no pending
      // bit, source grant id or child binding.
      const wrongCallerAfterPrepare = captureChildInspection(
        await h.surface.call("inspectChild", {
          sessionID: CHILD,
          parentTaskID: h.parentTask.taskID,
          childTaskID: delegated.task.taskID,
        }),
      )
      expect(wrongCallerAfterPrepare.available).toBe(false)
      expect(wrongCallerAfterPrepare.pendingReview).toBeNull()
      expect(wrongCallerAfterPrepare.sourceGrantID).toBeNull()
      expect(wrongCallerAfterPrepare.binding.available).toBe(false)

      const inspection = captureChildInspection(
        await h.surface.call("inspectChild", {
          sessionID: PARENT,
          parentTaskID: h.parentTask.taskID,
          childTaskID: delegated.task.taskID,
        }),
      )
      expect(inspection).toMatchObject({
        available: true,
        pendingReview: true,
        ownerMatches: true,
        sourceGrantID: grant["grantID"],
        intent: "resume-monitoring",
      })
      expect(inspection.child?.watchState).toBe("paused")

      const confirmedChild = record(
        await h.surface.call(
          "childRecovery",
          childRecoveryRequest("confirm", h.parentTask.taskID, delegated.task.taskID, {
            expectedVersion: childReview["expectedTaskVersion"],
            expectedParentVersion: h.parentTask.version,
            challenge,
            termsDigest,
          }),
        ),
      )
      const childConfirmedPayload = subrecord(confirmedChild["payload"])
      expect(childConfirmedPayload["ok"]).toBe(true)
      const resumed = captureWaitTask(subrecord(childConfirmedPayload["task"]))
      expect(resumed).toMatchObject({
        watchState: "active",
        generation: delegated.task.generation + 1,
        version: paused.task.version + 1,
        attemptsUsed: 0,
      })
      expect(subrecord(confirmedChild["oldFinalizer"])["quiesced"]).toBe(false)
      for (const observation of [confirmedChild["observerBefore"], confirmedChild["observerAfter"]]) {
        if (observation !== null) expect(subrecord(observation)["state"]).toBe("unknown")
      }

      const afterInspection = captureChildInspection(
        await h.surface.call("inspectChild", {
          sessionID: PARENT,
          parentTaskID: h.parentTask.taskID,
          childTaskID: delegated.task.taskID,
        }),
      )
      expect(afterInspection).toMatchObject({ available: true, pendingReview: false })

      const parentAfter = record(
        await h.surface.call("show", { sessionID: PARENT, taskID: h.parentTask.taskID }),
      )
      const parentTaskAfter = captureWaitTask(subrecord(subrecord(parentAfter["outcome"])["task"]))
      expect(parentTaskAfter).toMatchObject({
        watchState: "active",
        version: h.parentTask.version,
        generation: h.parentTask.generation,
        attemptsUsed: 0,
      })

      const parentView = record(
        await h.surface.call("delegation", {
          operation: "view",
          sessionID: PARENT,
          parentTaskID: h.parentTask.taskID,
        }),
      )
      const parentViewPayload = subrecord(parentView["view"])
      const grantAfter = subrecord((parentViewPayload["grants"] as readonly unknown[])[0])
      expect(grantAfter).toMatchObject({
        grantID: grant["grantID"],
        version: grant["version"],
        state: "granted",
        targetSessionID: CHILD,
      })
      expect((parentViewPayload["children"] as readonly unknown[]).length).toBe(1)

      const diagnostics = record(await h.surface.call("diagnostics", {}))
      expect(diagnostics["deliverySends"]).toBe(0)
      const childCalls = [view, preparedChild, confirmedChild]
      for (const call of childCalls) {
        const snapshots = captureSnapshotSummaries(call["snapshots"])
        expect(snapshots.length).toBe(2)
        expect(snapshots.every((entry) => entry.kind === "available" && entry.inboxCount === 0)).toBe(true)
        expect(call["reads"]).toMatchObject({ snapshots: 2, permissions: 2, asks: 2 })
      }

      expect(h.host.prompts).toEqual([])
      expect(h.host.generations).toEqual([])
      expect(h.host.interrupts).toEqual([])
      const logText = readFileSync(h.logPath, "utf8")
      expect(logText).not.toContain(GOAL)
      expect(logText).not.toContain(challenge)
      expect(logText).not.toContain(prepared.challenge["challenge"] as string)
      const reportFacts = {
        view: subrecord(view["payload"]),
        prepare: subrecord(preparedChild["payload"]),
        confirm: subrecord(confirmedChild["payload"]),
        inspection,
      }
      expect(JSON.stringify(reportFacts)).not.toContain(challenge)
      expect(JSON.stringify(reportFacts)).not.toContain(prepared.challenge["challenge"] as string)
      expect(JSON.stringify(reportFacts)).not.toContain(GOAL)
    } finally {
      await h.cleanup()
    }
  })

  w3("a non-direct child is refused by the actual delegation gate", async () => {
    const h = await startHarness("foreign-child", { childParentID: "ses_w3_foreign" })
    try {
      const prepared = await prepareDelegation(h.surface, h.parentTask)
      expect(prepared.response["delegationOk"]).toBe(false)
      expect(prepared.response["challenge"]).toBeNull()
      expect(String(subrecord(prepared.response["failure"])["code"]).length).toBeGreaterThan(0)
      const view = record(
        await h.surface.call("delegation", {
          operation: "view",
          sessionID: PARENT,
          parentTaskID: h.parentTask.taskID,
        }),
      )
      const viewPayload = subrecord(view["view"])
      expect((viewPayload["children"] as readonly unknown[]).length).toBe(0)
      const diagnostics = record(await h.surface.call("diagnostics", {}))
      expect(diagnostics["deliverySends"]).toBe(0)
    } finally {
      await h.cleanup()
    }
  })

  test("the W3 runner refuses to start without confirmation", () => {
    const runner = join(import.meta.dir, "..", "scripts", "research", "watchdog", "64", "run-child-probe.ts")
    const result = spawnSync(process.execPath, [runner], {
      encoding: "utf8",
      timeout: 15_000,
      env: { ...process.env, WATCH64_PROBE_CONFIRM: "" },
    })
    expect(result.status).toBe(2)
    expect(result.stderr).toContain("WATCH64_PROBE_CONFIRM")
  })

  w3("revoking the source grant refuses the prepared child confirm", async () => {
    const h = await startHarness("source-revoke")
    try {
      const prepared = await prepareDelegation(h.surface, h.parentTask)
      if (prepared.challenge === null) throw new Error("no delegation challenge")
      const confirmed = await confirmDelegation(h.surface, h.parentTask, prepared.challenge)
      expect(confirmed["delegationOk"]).toBe(true)
      const delegated = await delegateChild(h.surface, h.parentTask)
      const paused = await pauseChild(h.surface, h.parentTask.taskID, delegated.task)

      const preparedChild = record(
        await h.surface.call(
          "childRecovery",
          childRecoveryRequest("prepare", h.parentTask.taskID, delegated.task.taskID, {
            expectedVersion: paused.task.version,
            expectedParentVersion: h.parentTask.version,
          }),
        ),
      )
      const childPayload = subrecord(preparedChild["payload"])
      expect(childPayload["ok"]).toBe(true)
      const challenge = preparedChild["challenge"] as string
      const termsDigest = preparedChild["termsDigest"] as string
      const childReview = subrecord(childPayload["review"])

      const revoked = record(
        await h.surface.call("delegation", {
          operation: "revoke",
          sessionID: PARENT,
          parentTaskID: h.parentTask.taskID,
          expectedVersion: h.parentTask.version,
          targetSessionID: CHILD,
        }),
      )
      expect(revoked["delegationOk"]).toBe(true)
      expect(subrecord(revoked["grant"])["state"]).toBe("revoked")

      const refused = record(
        await h.surface.call(
          "childRecovery",
          childRecoveryRequest("confirm", h.parentTask.taskID, delegated.task.taskID, {
            expectedVersion: childReview["expectedTaskVersion"],
            expectedParentVersion: h.parentTask.version,
            challenge,
            termsDigest,
          }),
        ),
      )
      expect(subrecord(refused["payload"])["ok"]).toBe(false)
      expect(refused["challenge"]).toBeNull()
      const inspectionResponse = record(
        await h.surface.call("inspectChild", {
          sessionID: PARENT,
          parentTaskID: h.parentTask.taskID,
          childTaskID: delegated.task.taskID,
        }),
      )
      const inspection = captureChildInspection(inspectionResponse)
      expect(inspection.available).toBe(true)
      expect(inspection.pendingReview).toBe(true)
      expect(inspection.binding.available).toBe(true)
      const revokedView = subrecord(inspectionResponse["view"])
      const revokedGrant = subrecord((revokedView["grants"] as readonly unknown[])[0])
      expect(revokedGrant["state"]).toBe("revoked")
      expect((revokedView["children"] as readonly unknown[]).length).toBe(1)
      expect(inspection.binding.watchState).toBe("paused")
      expect(inspection.binding.generation).toBe(delegated.task.generation)
      const diagnostics = record(await h.surface.call("diagnostics", {}))
      expect(diagnostics["deliverySends"]).toBe(0)
    } finally {
      await h.cleanup()
    }
  })
})
