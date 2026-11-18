/**
 * W1 real-module composition tracer.
 *
 * The private watch plugin imports the actual host ports and watchdog modules.
 * This test uses the existing fake host only for the transport/session fixture;
 * the watch application, observer, executor, task-stop coordinator, recovery
 * RPC, ledger and S1 port are the committed modules. It does not start a serve
 * or a model turn.
 */

import { afterAll, describe, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { PROBE_LOG_ENV } from "../scripts/research/watchdog-64/environment.ts"
import { WATCH_RPC_ID } from "../scripts/research/watchdog-64/watch-plugin/protocol.ts"
import { setupWatchProbe } from "../scripts/research/watchdog-64/watch-plugin/index.ts"
import { fakeHost } from "./fake-host.ts"

const INITIATOR = "ses_watch64_watch_initiator"
const TARGET = "ses_watch64_watch_target"
const GOAL = "W1 ordinary watch goal"
const LOCATION = "/tmp/opencode/watch64-watch-fake"
const scratch = mkdtempSync(join(tmpdir(), "watch64-watch-probe-"))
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
    boot: "boot-w1",
    incarnation: "incarnation-w1",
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

function record(value: unknown): Record<string, unknown> {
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

async function startHarness(appVersion: string, withObservation: boolean, name: string) {
  setState(name)
  const host = fakeHost({
    appVersion,
    now: 1_000_000,
    location: LOCATION,
    sessions: [{ id: INITIATOR }, { id: TARGET }],
    ...(withObservation
      ? {
          observation: async (input: { readonly sessionID: string }) => ({
            snapshot: snapshot(input.sessionID),
            close: async () => undefined,
          }),
        }
      : {}),
  })
  const cleanup = await setupWatchProbe(host.context, { sqliteVersion: "3.53.4" })
  const surface = host.rpcs.find((candidate) => candidate.id === WATCH_RPC_ID)
  if (surface === undefined) throw new Error("the watch probe did not register its private RPC")
  const enrolled = record(
    await surface.call("enroll", {
      callerSessionID: INITIATOR,
      targetSessionID: INITIATOR,
      requestID: `w1-${name}-enroll`,
      goal: GOAL,
      mode: "alert",
    }),
  )
  const task = subrecord(subrecord(enrolled["outcome"])["task"])
  const paused = record(
    await surface.call("pauseAndAwait", {
      callerSessionID: INITIATOR,
      taskID: task["taskID"],
      expectedVersion: task["version"],
    }),
  )
  const pausedTask = subrecord(subrecord(paused["outcome"])["task"])
  return { host, surface, cleanup, task, paused, pausedTask }
}

describe("W1 actual host + actual modules composition", () => {
  const w1 = canUseWatchLedger ? test : test.skip
  w1(
    "ordinary pause reaches quiesced and the candidate fresh port drives typed resume",
    async () => {
      if (process.platform !== "linux" || process.arch !== "x64")
        throw new Error("the W1 candidate tuple is linux/x64; this host is not")
      process.env["XDG_STATE_HOME"] = join(scratch, "state")
      process.env["HOME"] = join(scratch, "home")
      delete process.env["SESSION_PEERS_WATCH_STATE_DIR"]
      process.env[PROBE_LOG_ENV] = join(scratch, "watch-probe.jsonl")

      const host = fakeHost({
        appVersion: "2.3.0-watchdog-lifecycle.1",
        now: 1_000_000,
        location: LOCATION,
        sessions: [{ id: INITIATOR }, { id: TARGET }],
        observation: async (input) => ({
          snapshot: snapshot(input.sessionID),
          close: async () => undefined,
        }),
      })
      const cleanup = await setupWatchProbe(host.context, { sqliteVersion: "3.53.4" })
      try {
        const surface = host.rpcs.find((candidate) => candidate.id === WATCH_RPC_ID)
        expect(surface).toBeDefined()
        if (surface === undefined) return

        const hello = record(await surface.call("hello"))
        expect(hello).toMatchObject({ ok: true, version: "2.3.0-watchdog-lifecycle.1", directory: LOCATION })
        const activationID = hello["activationID"] as string

        const enrolled = record(await surface.call("enroll", {
          callerSessionID: INITIATOR,
          targetSessionID: INITIATOR,
          requestID: "w1-enroll",
          goal: GOAL,
          mode: "alert",
        }))
        expect(enrolled).toMatchObject({ ok: true, outcome: { ok: true, created: true } })
        const enrolledOutcome = subrecord(enrolled["outcome"])
        const task = subrecord(enrolledOutcome["task"])
        expect(task).toMatchObject({ initiatorSessionID: INITIATOR, targetSessionID: INITIATOR, watchState: "active" })
        const taskID = task["taskID"] as string
        const version = task["version"] as number

        const paused = record(await surface.call("pauseAndAwait", {
          callerSessionID: INITIATOR,
          taskID,
          expectedVersion: version,
        }))
        const pausedOutcome = subrecord(paused["outcome"])
        expect(pausedOutcome).toMatchObject({ ok: true })
        const pausedTask = subrecord(pausedOutcome["task"])
        const pausedGeneration = pausedTask["generation"] as number
        const pausedVersion = pausedTask["version"] as number
        const pausedAttempts = subrecord(pausedTask["attempts"])
        expect(pausedTask["taskState"]).toBe("not-started")
        expect(pausedTask["watchState"]).toBe("paused")
        expect(pausedTask["ownership"]).toBe("this-instance")
        expect(pausedAttempts["used"]).toBe(0)
        const stop = subrecord(paused["stop"])
        expect(stop).toMatchObject({ barrier: "stored", drained: true, timedOut: false, quiesced: true })

        const view = record(await surface.call("recovery", {
          operation: "view",
          sessionID: INITIATOR,
          taskID,
          mode: "alert",
          intent: "resume-monitoring",
        }))
        expect(view).toMatchObject({ ok: true, operation: "view", challenge: null })
        expect(subrecord(view["payload"])).toMatchObject({ ok: true })

        const prepare = record(await surface.call("recovery", {
          operation: "prepare",
          sessionID: INITIATOR,
          taskID,
          mode: "alert",
          intent: "resume-monitoring",
          expectedVersion: pausedTask["version"],
        }))
        expect(prepare).toMatchObject({ ok: true, operation: "prepare" })
        const preparePayload = subrecord(prepare["payload"])
        expect(preparePayload).toMatchObject({ ok: true, task: { watchState: "paused" } })
        const challenge = prepare["challenge"] as string
        const termsDigest = prepare["termsDigest"] as string
        expect(challenge.length).toBeGreaterThan(0)
        expect(termsDigest.length).toBeGreaterThan(0)
        const prepareEvidence = subrecord(prepare["evidence"])
        expect(prepareEvidence).toMatchObject({ kind: "stable", directory: LOCATION, executionState: "idle" })
        expect(prepare["reads"]).toMatchObject({ snapshots: 2, permissions: 2, asks: 2 })

        const confirm = record(await surface.call("recovery", {
          operation: "confirm",
          sessionID: INITIATOR,
          taskID,
          mode: "alert",
          intent: "resume-monitoring",
          expectedVersion: subrecord(preparePayload["task"])["version"],
          challenge,
          termsDigest,
        }))
        expect(confirm).toMatchObject({ ok: true, operation: "confirm", challenge: null, termsDigest: null })
        const confirmPayload = subrecord(confirm["payload"])
        expect(confirmPayload).toMatchObject({ ok: true })
        const confirmTask = subrecord(confirmPayload["task"])
        expect(confirmTask["generation"]).toBe(pausedGeneration + 1)
        expect(confirmTask["version"]).toBe(pausedVersion + 1)
        expect(confirmTask["taskID"]).toBe(taskID)
        expect(confirmTask["targetSessionID"]).toBe(INITIATOR)
        expect(confirmTask["ownership"]).toBe("this-instance")
        expect(confirmTask["taskState"]).toBe("not-started")
        expect(confirmTask["watchState"]).toBe("active")
        expect(subrecord(confirmTask["attempts"])["used"]).toBe(pausedAttempts["used"])
        const confirmReview = subrecord(confirmPayload["review"])
        expect(confirmReview["oldOwnerActivation"]).toBe(activationID)
        expect(confirmReview["newOwnerActivation"]).toBe(activationID)
        expect(confirm["reads"]).toMatchObject({ snapshots: 2, permissions: 2, asks: 2 })
        const observerBefore = confirm["observerBefore"]
        const observerAfter = confirm["observerAfter"]
        for (const observation of [observerBefore, observerAfter]) {
          if (observation !== null) expect(subrecord(observation)["state"]).toBe("unknown")
        }
        const confirmEvidence = subrecord(confirm["evidence"])
        expect(confirmEvidence).toMatchObject({ kind: "stable" })
        expect(confirmEvidence["inboxCursor"]).toBe(prepareEvidence["inboxCursor"])
        expect(confirmEvidence["inboxOrdinal"]).toBe(prepareEvidence["inboxOrdinal"])
        const oldFinalizer = subrecord(confirm["oldFinalizer"])
        expect(oldFinalizer["quiesced"]).toBe(false)
        expect(String(oldFinalizer["reason"]).length).toBeGreaterThan(0)
        expect(confirm["challenge"]).toBeNull()
        expect(confirm["termsDigest"]).toBeNull()

        const diagnostics = record(await surface.call("diagnostics", {}))
        expect(diagnostics["ok"]).toBe(true)
        expect(diagnostics["deliverySends"]).toBe(0)
        expect(diagnostics["counts"]).toMatchObject({ snapshots: 6, permissions: 6, asks: 6 })

        expect(host.prompts).toEqual([])
        expect(host.generations).toEqual([])
        expect(host.interrupts).toEqual([])
        expect(JSON.stringify({ enrolled, paused, view, prepare, confirm, diagnostics })).not.toContain(GOAL)
        expect(readFileSync(process.env[PROBE_LOG_ENV]!, "utf8")).not.toContain(GOAL)
      } finally {
        await cleanup()
      }
    },
    20_000,
  )

  w1("an unknown runtime tuple does not authorize candidate evidence", async () => {
    const h = await startHarness("2.3.0-watchdog-location.1", true, "runtime-mismatch")
    try {
      const prepared = record(
        await h.surface.call("recovery", {
          operation: "prepare",
          sessionID: INITIATOR,
          taskID: h.task["taskID"],
          mode: "alert",
          intent: "resume-monitoring",
          expectedVersion: h.pausedTask["version"],
        }),
      )
      const payload = subrecord(prepared["payload"])
      expect(payload["ok"]).toBe(false)
      expect(String(payload["missingEvidence"] ?? "").length).toBeGreaterThan(0)
      expect(prepared["challenge"]).toBeNull()
      expect(prepared["termsDigest"]).toBeNull()
    } finally {
      await h.cleanup()
    }
  })

  w1("a missing typed observation port is not an empty snapshot", async () => {
    const h = await startHarness("2.3.0-watchdog-lifecycle.1", false, "missing-port")
    try {
      const prepared = record(
        await h.surface.call("recovery", {
          operation: "prepare",
          sessionID: INITIATOR,
          taskID: h.task["taskID"],
          mode: "alert",
          intent: "resume-monitoring",
          expectedVersion: h.pausedTask["version"],
        }),
      )
      const payload = subrecord(prepared["payload"])
      expect(payload["ok"]).toBe(false)
      expect(String(payload["missingEvidence"] ?? "").length).toBeGreaterThan(0)
      expect(prepared["challenge"]).toBeNull()
    } finally {
      await h.cleanup()
    }
  })

  w1("an unknown stop is not reported as quiesced", async () => {
    const h = await startHarness("2.3.0-watchdog-lifecycle.1", false, "stop-unknown")
    try {
      const result = record(
        await h.surface.call("pauseAndAwait", {
          callerSessionID: INITIATOR,
          taskID: "tsk_w1_unknown",
          expectedVersion: 1,
        }),
      )
      expect(subrecord(result["outcome"])["ok"]).toBe(false)
      expect(result["stop"]).toBeNull()
    } finally {
      await h.cleanup()
    }
  })

  test("the runner refuses to start without confirmation", () => {
    const runner = join(import.meta.dir, "..", "scripts", "research", "watchdog-64", "run-watch-probe.ts")
    const result = spawnSync(process.execPath, [runner], {
      encoding: "utf8",
      timeout: 15_000,
      env: { ...process.env, WATCH64_PROBE_CONFIRM: "" },
    })
    expect(result.status).toBe(2)
    expect(result.stderr).toContain("WATCH64_PROBE_CONFIRM")
  })
})
