/**
 * W2 offline tracer.
 *
 * The public HTTP payload/path helpers are pure and tested without a server.
 * The private plugin test uses the existing fake host only for the transport /
 * session fixture; the watch application, ledger, task-stop coordinator,
 * recovery RPC, candidate evidence factory and collector are the committed
 * modules. The real permission/form HTTP matrix is the parent's real run.
 */

import { afterAll, describe, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { Checks } from "../scripts/research/watchdog/64/checks.ts"
import { PROBE_LOG_ENV } from "../scripts/research/watchdog/64/environment.ts"
import {
  createHostApi,
  formCollectionPath,
  formCreatePayload,
  formItemPath,
  formReplyPath,
  formReplyPayload,
  HostApiParseError,
  permissionCollectionPath,
  permissionCreatePayload,
  permissionItemPath,
  permissionReplyPath,
  permissionReplyPayload,
  sessionPermissionsPath,
  sessionPermissionsPayload,
} from "../scripts/research/watchdog/64/host-api.ts"
import { captureRecoveryFacts, captureSnapshotSummaries } from "../scripts/research/watchdog/64/safe-facts.ts"
import {
  captureInspection,
  containsAnyNonce,
  recoveryAttemptDecision,
  redactNonces,
} from "../scripts/research/watchdog/64/wait-facts.ts"
import { WATCH_RPC_ID } from "../scripts/research/watchdog/64/watch-plugin/protocol.ts"
import { setupWatchProbe } from "../scripts/research/watchdog/64/watch-plugin/index.ts"
import { fakeHost } from "./fake-host.ts"

const INITIATOR = "ses_watch64_wait_initiator"
const TARGET = "ses_watch64_wait_target"
const GOAL = "W2 pending-clear probe"
const LOCATION = "/tmp/opencode/watch64-wait-fake"
const scratch = mkdtempSync(join(tmpdir(), "watch64-wait-probe-"))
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

function snapshot(sessionID: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    contractVersion: 1,
    boot: "boot-w2",
    incarnation: "incarnation-w2",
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
    ...overrides,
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

interface HarnessOptions {
  readonly observation?: (input: {
    readonly sessionID: string
  }) => Promise<{ snapshot: unknown; close: () => Promise<void> }>
  readonly permissions?: Readonly<Record<string, readonly { id: string; action: string; resources: readonly string[] }[]>>
}

async function startHarness(options: HarnessOptions, name: string) {
  setState(name)
  const host = fakeHost({
    appVersion: "2.3.0-watchdog-lifecycle.1",
    now: 1_000_000,
    location: LOCATION,
    sessions: [{ id: INITIATOR }, { id: TARGET }],
    ...(options.observation === undefined ? {} : { observation: options.observation }),
    ...(options.permissions === undefined ? {} : { permissions: options.permissions }),
  })
  ;(host.context.app as { name: string }).name = "cli"
  const cleanup = await setupWatchProbe(host.context, { sqliteVersion: "3.53.4" })
  const surface = host.rpcs.find((candidate) => candidate.id === WATCH_RPC_ID)
  if (surface === undefined) throw new Error("the private watch probe did not register")
  const enrolled = record(
    await surface.call("enroll", {
      callerSessionID: INITIATOR,
      targetSessionID: INITIATOR,
      requestID: `w2-${name}-enroll`,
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
  return { host, surface, cleanup, task, paused, pausedTask, logPath: process.env[PROBE_LOG_ENV]! }
}

function prepareRequest(h: { task: Record<string, unknown>; pausedTask: Record<string, unknown> }) {
  return {
    operation: "prepare",
    sessionID: INITIATOR,
    taskID: h.task["taskID"],
    mode: "alert",
    intent: "resume-monitoring",
    expectedVersion: h.pausedTask["version"],
  }
}

function factsOf(call: Record<string, unknown>) {
  return captureRecoveryFacts({
    payload: call["payload"],
    evidence: call["evidence"],
    evidenceMissing: call["evidenceMissing"],
    portAvailable: call["portAvailable"],
    reads: call["reads"],
    runtime: { appName: "cli", appVersion: "2.3.0-watchdog-lifecycle.1", platform: process.platform, arch: process.arch },
  })
}

describe("W2 public host payloads", () => {
  test("permission and form routes are the frozen public paths", () => {
    expect(sessionPermissionsPath("ses_1")).toBe("/api/session/ses_1")
    expect(permissionCollectionPath("ses_1")).toBe("/api/session/ses_1/permission")
    expect(permissionItemPath("ses_1", "per_1")).toBe("/api/session/ses_1/permission/per_1")
    expect(permissionReplyPath("ses_1", "per_1")).toBe("/api/session/ses_1/permission/per_1/reply")
    expect(formCollectionPath("ses_1")).toBe("/api/session/ses_1/form")
    expect(formItemPath("ses_1", "frm_1")).toBe("/api/session/ses_1/form/frm_1")
    expect(formReplyPath("ses_1", "frm_1")).toBe("/api/session/ses_1/form/frm_1/reply")
  })

  test("the payloads are metadata-only and never a model request", () => {
    const rule = { action: "watchdog64.wait-probe", resource: "*", effect: "ask" as const }
    expect(sessionPermissionsPayload([rule])).toEqual({ permissions: [rule] })
    expect(permissionCreatePayload({ action: "a", resources: ["r"] })).toEqual({ action: "a", resources: ["r"] })
    expect(permissionReplyPayload("reject")).toEqual({ decision: "reject" })
    expect(
      formCreatePayload({ title: "t", fields: [{ key: "k", type: "string", title: "T" }] }),
    ).toEqual({ title: "t", fields: [{ key: "k", type: "string", title: "T" }] })
    expect(formReplyPayload({ note: "clear" })).toEqual({ answer: { note: "clear" } })
    const serialized = JSON.stringify([
      sessionPermissionsPayload([rule]),
      permissionCreatePayload({ action: "a", resources: ["r"] }),
      permissionReplyPayload("once"),
      formCreatePayload({ title: "t", fields: [{ key: "k", type: "string", title: "T" }] }),
      formReplyPayload({ note: "clear" }),
    ])
    expect(serialized).not.toContain("prompt")
    expect(serialized).not.toContain("generate")
    expect(serialized).not.toContain("interrupt")
    expect(serialized).not.toContain("steer")
  })

  test("a first-attempt success is not a failed stale retry", () => {
    const ledger = new Checks()
    const decision = recoveryAttemptDecision({ ok: true, stale: false, attempt: 0, maxAttempts: 2 })
    if (decision === "succeeded") ledger.equal("probe.confirm", true, true)
    expect(ledger.failed).toEqual([])
    expect(decision).toBe("succeeded")
    expect(recoveryAttemptDecision({ ok: false, stale: true, attempt: 0, maxAttempts: 2 })).toBe("retry")
    expect(recoveryAttemptDecision({ ok: false, stale: true, attempt: 1, maxAttempts: 2 })).toBe("failed")
    expect(recoveryAttemptDecision({ ok: false, stale: false, attempt: 0, maxAttempts: 2 })).toBe("failed")
    const runner = readFileSync(
      join(import.meta.dir, "..", "scripts", "research", "watchdog", "64", "run-wait-probe.ts"),
      "utf8",
    )
    expect(runner).not.toContain(".staleRetry")
    expect(runner).toContain("staleRetries")
  })

  test("an unavailable inspection is unknown, never pending=false", () => {
    const task = {
      taskID: "tsk_w2",
      version: 1,
      generation: 1,
      watchState: "paused",
      taskState: "not-started",
      attempts: { used: 0, limit: 3 },
    }
    const unavailable = captureInspection({
      ok: true,
      outcome: { ok: true, task },
      inspection: { available: false, pendingReview: false, expiresAt: null, ownerActivation: null },
    })
    expect(unavailable.available).toBe(false)
    expect(unavailable.pendingReview).toBeNull()
    const missing = captureInspection({ ok: true, outcome: { ok: true, task }, inspection: null })
    expect(missing.available).toBe(false)
    expect(missing.pendingReview).toBeNull()
    const pending = captureInspection({
      ok: true,
      outcome: { ok: true, task },
      inspection: { available: true, pendingReview: true, expiresAt: 1, ownerActivation: "act_w2" },
    })
    expect(pending.available).toBe(true)
    expect(pending.pendingReview).toBe(true)
    expect(pending.ownerActivation).toBe("act_w2")
  })

  test("nonce literals are detected and redacted only in memory", () => {
    const nonce = "123e4567-e89b-12d3-a456-426614174000"
    expect(containsAnyNonce(`text ${nonce} text`, [nonce])).toBe(true)
    expect(containsAnyNonce("no nonce here", [nonce])).toBe(false)
    expect(redactNonces(`text ${nonce} text`, [nonce])).toBe("text [REDACTED] text")
    expect(redactNonces("no nonce here", [nonce])).toBe("no nonce here")
  })

  test("an invalid JSON body never echoes its excerpt", async () => {
    const fakeFetch = (async () =>
      new Response("SECRET-BODY{not-json", { status: 200 })) as unknown as typeof fetch
    const api = createHostApi("http://127.0.0.1:9", "password", fakeFetch)
    try {
      await api.listPermissions("ses_w2", "/tmp")
      throw new Error("expected HostApiParseError")
    } catch (error) {
      expect(error).toBeInstanceOf(HostApiParseError)
      expect(String((error as Error).message)).toContain("invalid JSON")
      expect(String((error as Error).message)).not.toContain("SECRET")
    }
  })
})

describe("W2 actual-module composition", () => {
  const w2 = canUseWatchLedger ? test : test.skip

  w2("inspection reads the actual ledger challenge and task binding", async () => {
    const h = await startHarness(
      { observation: async (input) => ({ snapshot: snapshot(input.sessionID), close: async () => undefined }) },
      "inspection",
    )
    try {
      const before = record(
        await h.surface.call("inspect", { sessionID: INITIATOR, taskID: h.task["taskID"] }),
      )
      expect(before["ok"]).toBe(true)
      const beforeInspection = subrecord(before["inspection"])
      expect(beforeInspection["available"]).toBe(true)
      expect(beforeInspection["pendingReview"]).toBe(false)
      expect(subrecord(subrecord(before["outcome"])["task"])["watchState"]).toBe("paused")

      const prepared = record(await h.surface.call("recovery", prepareRequest(h)))
      expect(subrecord(prepared["payload"])["ok"]).toBe(true)
      const challenge = prepared["challenge"] as string
      const termsDigest = prepared["termsDigest"] as string

      const during = record(
        await h.surface.call("inspect", { sessionID: INITIATOR, taskID: h.task["taskID"] }),
      )
      const duringInspection = subrecord(during["inspection"])
      expect(duringInspection["pendingReview"]).toBe(true)
      expect(String(duringInspection["ownerActivation"] ?? "").length).toBeGreaterThan(0)
      expect(JSON.stringify(duringInspection)).not.toContain(challenge)

      const confirmed = record(
        await h.surface.call("recovery", {
          ...prepareRequest(h),
          operation: "confirm",
          expectedVersion: subrecord(subrecord(prepared["payload"])["task"])["version"],
          challenge,
          termsDigest,
        }),
      )
      expect(subrecord(confirmed["payload"])["ok"]).toBe(true)
      const after = record(
        await h.surface.call("inspect", { sessionID: INITIATOR, taskID: h.task["taskID"] }),
      )
      expect(subrecord(after["inspection"])["pendingReview"]).toBe(false)
      const afterTask = subrecord(subrecord(after["outcome"])["task"])
      expect(afterTask["watchState"]).toBe("active")
      expect(afterTask["generation"]).toBe((h.pausedTask["generation"] as number) + 1)
    } finally {
      await h.cleanup()
    }
  })

  w2("a pending permission refuses view/prepare with no challenge", async () => {
    const h = await startHarness(
      {
        observation: async (input) => ({ snapshot: snapshot(input.sessionID), close: async () => undefined }),
        permissions: {
          [INITIATOR]: [{ id: "per_w2_pending", action: "watchdog64.wait-probe", resources: [LOCATION] }],
        },
      },
      "permission-pending",
    )
    try {
      const view = record(
        await h.surface.call("recovery", {
          operation: "view",
          sessionID: INITIATOR,
          taskID: h.task["taskID"],
          mode: "alert",
          intent: "resume-monitoring",
        }),
      )
      expect(subrecord(view["payload"])["missingEvidence"]).toBe("permission-pending")
      expect(view["challenge"]).toBeNull()

      const prepared = record(await h.surface.call("recovery", prepareRequest(h)))
      const payload = subrecord(prepared["payload"])
      expect(payload["ok"]).toBe(false)
      expect(payload["missingEvidence"]).toBe("permission-pending")
      expect(payload["failure"]).toMatchObject({ code: "E_WATCH_UNSUPPORTED" })
      expect(prepared["challenge"]).toBeNull()
      expect(prepared["portAvailable"]).toBe(true)
      expect(prepared["reads"]).toMatchObject({ snapshots: 2, permissions: 2, asks: 2 })
      const facts = factsOf(prepared)
      expect(facts.evidenceMissing).toBe("permission-pending")
      const snapshots = captureSnapshotSummaries(prepared["snapshots"])
      expect(snapshots.length).toBe(2)
      expect(snapshots.every((entry) => entry.kind === "available")).toBe(true)

      const shown = record(await h.surface.call("show", { sessionID: INITIATOR, taskID: h.task["taskID"] }))
      const task = subrecord(subrecord(shown["outcome"])["task"])
      expect(task["watchState"]).toBe("paused")
      expect(task["version"]).toBe(h.pausedTask["version"])
      expect(task["generation"]).toBe(h.pausedTask["generation"])
      expect(subrecord(task["attempts"])["used"]).toBe(0)
      const diagnostics = record(await h.surface.call("diagnostics", {}))
      expect(diagnostics["deliverySends"]).toBe(0)
      expect(h.host.prompts).toEqual([])
      expect(h.host.generations).toEqual([])
      expect(h.host.interrupts).toEqual([])
      expect(readFileSync(h.logPath, "utf8")).not.toContain(GOAL)
    } finally {
      await h.cleanup()
    }
  })

  w2("a fresh form pending pair fails, then the cleared pair resumes", async () => {
    let opens = 0
    const h = await startHarness(
      {
        observation: async (input) => {
          opens += 1
          const pending = opens <= 2
          return {
            snapshot: snapshot(
              input.sessionID,
              pending
                ? { forms: [{ id: "frm_w2_pending", sessionID: input.sessionID, status: "pending" }] }
                : {},
            ),
            close: async () => undefined,
          }
        },
      },
      "form-pending-clear",
    )
    try {
      const first = record(await h.surface.call("recovery", prepareRequest(h)))
      const firstPayload = subrecord(first["payload"])
      expect(firstPayload["ok"]).toBe(false)
      expect(firstPayload["missingEvidence"]).toBe("forms-pending")
      expect(first["challenge"]).toBeNull()
      expect(first["reads"]).toMatchObject({ snapshots: 2, permissions: 2, asks: 2 })
      const firstSnapshots = captureSnapshotSummaries(first["snapshots"])
      expect(firstSnapshots.length).toBe(2)
      expect(firstSnapshots.every((entry) => entry.formsCount === 1)).toBe(true)

      const second = record(await h.surface.call("recovery", prepareRequest(h)))
      const secondPayload = subrecord(second["payload"])
      expect(secondPayload["ok"]).toBe(true)
      const challenge = second["challenge"] as string
      const termsDigest = second["termsDigest"] as string
      expect(challenge.length).toBeGreaterThan(0)
      const secondSnapshots = captureSnapshotSummaries(second["snapshots"])
      expect(secondSnapshots.length).toBe(2)
      expect(secondSnapshots.every((entry) => entry.formsCount === 0)).toBe(true)

      const confirmed = record(
        await h.surface.call("recovery", {
          ...prepareRequest(h),
          operation: "confirm",
          expectedVersion: subrecord(subrecord(second["payload"])["task"])["version"],
          challenge,
          termsDigest,
        }),
      )
      const confirmPayload = subrecord(confirmed["payload"])
      expect(confirmPayload["ok"]).toBe(true)
      const task = subrecord(confirmPayload["task"])
      expect(task["generation"]).toBe((h.pausedTask["generation"] as number) + 1)
      expect(task["watchState"]).toBe("active")
    } finally {
      await h.cleanup()
    }
  })

  test("the W2 runner refuses to start without confirmation", () => {
    const runner = join(import.meta.dir, "..", "scripts", "research", "watchdog", "64", "run-wait-probe.ts")
    const result = spawnSync(process.execPath, [runner], {
      encoding: "utf8",
      timeout: 15_000,
      env: { ...process.env, WATCH64_PROBE_CONFIRM: "" },
    })
    expect(result.status).toBe(2)
    expect(result.stderr).toContain("WATCH64_PROBE_CONFIRM")
  })
})
