/**
 * Real host bridge tests for TuiPort's watchRecovery source.
 *
 * Verifies that createTuiPort correctly maps watchRecovery calls to
 * client.watchRecovery with location-bound RPC parameters, and bridges
 * to the real SQLite ledger-backed recovery RPC service.
 */

import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Plugin } from "@opencode/plugin/tui"
import { RGBA } from "@opentui/core"

import { createTuiPort, type WatchRecoveryCallRequest } from "../src/host/tui.ts"
import { openWatchLedger, type WatchLedger } from "../src/watch/ledger.ts"
import { createWatchApplication, type WatchApplication } from "../src/watch/service.ts"
import { watchRecoveryRpc } from "../src/watch/recovery-rpc.ts"
import type { SessionLookup, SessionRecord } from "../src/host/session.ts"
import type { WatchTaskRecord } from "../src/domain/watch.ts"

const scratch: string[] = []
afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const TARGET_SESSION = "ses_target_01"
const OLD_OWNER = "act-old-instance"
const NEW_OWNER = "act-new-instance"
const DIRECTORY = "/tmp/opencode/host-recovery-bridge"
const SCOPE = "project-bridge"

interface Harness {
  readonly ledger: WatchLedger
  readonly app: WatchApplication
  readonly sessions: SessionLookup
  readonly clock: { value: number }
  readonly close: () => void
}

function createHarness(): Harness {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "peers-host-recovery-")))
  scratch.push(dir)
  const path = join(dir, "watch-ledger.sqlite3")
  const clock = { value: 1_000 }
  const opened = openWatchLedger({ path, busyTimeoutMs: 2_000, openAttempts: 20, now: () => clock.value })
  if (!opened.ok) throw new Error(`${opened.code}: ${opened.detail}`)

  const sessions: SessionLookup = {
    async get(sessionID) {
      if (sessionID !== TARGET_SESSION) throw new Error("Session.NotFoundError")
      const session: SessionRecord = { id: TARGET_SESSION, directory: DIRECTORY, projectID: "proj" }
      return session
    },
    async prompt() {
      throw new Error("must not prompt")
    },
    async toolCalls() {
      throw new Error("must not read transcript")
    },
  }

  const app = createWatchApplication({
    ledgerPath: path,
    activationID: NEW_OWNER,
    now: () => clock.value,
    recoveryPort: () => ({
      async scope(sessionID) {
        return sessionID === TARGET_SESSION ? { directory: DIRECTORY, peerScope: SCOPE } : null
      },
    }),
  })

  return {
    ledger: opened.ledger,
    app,
    sessions,
    clock,
    close() {
      app.dispose()
      opened.ledger.close()
    },
  }
}

function seedTask(ledger: WatchLedger): WatchTaskRecord {
  const enrolled = ledger.enroll({
    requestId: "req-bridge-task",
    initiatorSessionId: TARGET_SESSION,
    targetSessionId: TARGET_SESSION,
    goal: "Ship recovery bridge in host",
    mode: "alert",
    ownerActivation: OLD_OWNER,
  })
  if (!enrolled.ok) throw new Error(`${enrolled.code}: ${enrolled.detail}`)

  const began = ledger.report({
    taskId: enrolled.value.task.taskID,
    callerSessionId: TARGET_SESSION,
    expectedVersion: enrolled.value.task.version,
    reportId: "rep-bridge-begin",
    kind: "begin",
    evidence: {},
  })
  if (!began.ok) throw new Error(`${began.code}: ${began.detail}`)
  return began.value.task
}

function quiesceTask(ledger: WatchLedger, task: WatchTaskRecord, clock: { value: number }): void {
  const began = ledger.beginExecutorStop({
    tasks: [{ taskID: task.taskID, generation: task.generation, ownerActivation: OLD_OWNER }],
    at: clock.value,
    inFlightAtStop: 0,
  })
  if (!began.ok) throw new Error(`${began.code}: ${began.detail}`)

  const completed = ledger.completeExecutorStop({
    taskID: task.taskID,
    generation: task.generation,
    ownerActivation: OLD_OWNER,
    at: clock.value,
    inFlightAtStop: 0,
  })
  if (!completed.ok) throw new Error(`${completed.code}: ${completed.detail}`)
}

function createMockContext(harness: Harness): {
  context: Plugin.Context
  rpcCalls: { name: string; input: unknown; options: unknown }[]
} {
  const rpcCalls: { name: string; input: unknown; options: unknown }[] = []

  const rpcClient = {
    watch: async () => ({}),
    watchGrant: async () => ({}),
    watchDelegation: async () => ({}),
    watchDelegationView: async () => ({}),
    watchRecovery: async (input: unknown, options: unknown) => {
      rpcCalls.push({ name: "watchRecovery", input, options })
      return watchRecoveryRpc(
        {
          enabled: true,
          watch: harness.app,
          sessions: harness.sessions,
          directory: DIRECTORY,
        },
        input,
      )
    },
    roster: async () => ({}),
    setScope: async () => ({}),
    events: { on: () => () => {} },
  }

  const context: Plugin.Context = ({
    location: "loc_bridge_01",
    theme: {
      text: {
        base: RGBA.fromHex("#cdd6f4"),
        muted: RGBA.fromHex("#7f849c"),
        feedback: { error: { base: RGBA.fromHex("#f38ba8") } },
      },
    },
    client: {
      rpc: () => rpcClient,
    },
    ui: {
      router: { current: () => ({ type: "session", sessionID: TARGET_SESSION }) },
      toast: { show: () => {} },
    },
    data: {
      session: { get: () => ({ location: { directory: DIRECTORY } }) },
      location: { default: () => "loc_default" },
    },
    keymap: { layer: () => {} },
  } as unknown) as Plugin.Context

  return { context, rpcCalls }
}

describe("TuiPort watchRecovery with real SQLite bridge", () => {
  test("createTuiPort provides typed watchRecovery source wired to client.watchRecovery", async () => {
    const h = createHarness()
    try {
      const task = seedTask(h.ledger)
      quiesceTask(h.ledger, task, h.clock)

      const { context, rpcCalls } = createMockContext(h)
      const port = createTuiPort(context)

      expect(port.watchRecovery).toBeDefined()

      // 1. View operation through port.watchRecovery
      const viewReq: WatchRecoveryCallRequest = {
        operation: "view",
        sessionID: TARGET_SESSION,
        branch: "ordinary",
        taskID: task.taskID,
        mode: "alert",
        intent: "transfer-only",
      }
      const viewAnswer = (await port.watchRecovery!.call(viewReq)) as Record<string, unknown>

      expect(rpcCalls).toHaveLength(1)
      expect(rpcCalls[0]?.name).toBe("watchRecovery")
      expect(rpcCalls[0]?.options).toMatchObject({ location: "loc_bridge_01" })
      expect(viewAnswer["ok"]).toBe(true)
      expect(viewAnswer["challenge"]).toBeNull()
      expect(viewAnswer["missingEvidence"]).toBeNull()
      const viewReview = viewAnswer["review"] as Record<string, unknown>
      expect(viewReview["newOwnerActivation"]).toBe(NEW_OWNER)
      expect(viewReview["resultingWatchState"]).toBe("active")

      // 2. Prepare operation through port.watchRecovery
      const prepReq: WatchRecoveryCallRequest = {
        operation: "prepare",
        sessionID: TARGET_SESSION,
        branch: "ordinary",
        taskID: task.taskID,
        expectedVersion: task.version,
        mode: "alert",
        intent: "transfer-only",
      }
      const prepAnswer = (await port.watchRecovery!.call(prepReq)) as Record<string, unknown>

      expect(rpcCalls).toHaveLength(2)
      expect(prepAnswer["ok"]).toBe(true)
      const prepChallenge = prepAnswer["challenge"] as Record<string, unknown>
      expect(prepChallenge).toBeDefined()
      expect(prepChallenge["challenge"]).toBeDefined()
      expect(prepChallenge["newOwnerActivation"]).toBe(NEW_OWNER)
      expect(prepChallenge["termsDigest"]).toBeDefined()

      // 3. Confirm operation through port.watchRecovery
      const confirmReq: WatchRecoveryCallRequest = {
        operation: "confirm",
        sessionID: TARGET_SESSION,
        branch: "ordinary",
        taskID: task.taskID,
        expectedVersion: task.version,
        mode: "alert",
        intent: "transfer-only",
        challenge: prepChallenge["challenge"] as string,
        termsDigest: prepChallenge["termsDigest"] as string,
      }
      const confirmAnswer = (await port.watchRecovery!.call(confirmReq)) as Record<string, unknown>

      expect(rpcCalls).toHaveLength(3)
      expect(confirmAnswer["ok"]).toBe(true)
      expect(confirmAnswer["challenge"]).toBeNull()
      const confirmedTask = confirmAnswer["task"] as Record<string, unknown>
      expect(confirmedTask["taskID"]).toBe(task.taskID)
      expect(confirmedTask["generation"]).toBe(task.generation + 1)
      expect(confirmedTask["ownership"]).toBe("this-instance")
    } finally {
      h.close()
    }
  })
})
