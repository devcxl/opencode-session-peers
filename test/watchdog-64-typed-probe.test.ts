/**
 * Real plugin composition for the typed S1 probe.
 *
 * The probe plugin's `typedRead` handler imports and runs the committed
 * `src/host/observation.ts` module. This test does not duplicate that decoder:
 * it drives the real plugin setup with a fake `ctx.session.observe` and checks
 * the evidence/diagnostics the production port returns.
 */

import { afterAll, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { WATCH64_ARTIFACT } from "../scripts/research/watchdog/64/artifact.ts"
import { PROBE_LOG_ENV } from "../scripts/research/watchdog/64/environment.ts"
import probePlugin from "../scripts/research/watchdog/64/probe-plugin/index.ts"

const REQUESTED = "ses_watchdog64_typed"
const OBSERVED = "/tmp/opencode/typed-observed-real"

function snapshot(): Record<string, unknown> {
  return {
    contractVersion: 1,
    boot: "boot-a",
    incarnation: "incarnation-a",
    observedAt: 1_000,
    available: true,
    location: { directory: OBSERVED },
    sessionID: REQUESTED,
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

const scratch = mkdtempSync(join(tmpdir(), "watch64-typed-probe-"))
afterAll(() => rmSync(scratch, { recursive: true, force: true }))

describe("typed probe plugin composition", () => {
  test("real setup -> typedRead -> production sessionObservation -> observe fixture", async () => {
    const logPath = join(scratch, "probe.jsonl")
    const previous = process.env[PROBE_LOG_ENV]
    process.env[PROBE_LOG_ENV] = logPath
    try {
      interface Registration {
        readonly handlers: Readonly<Record<string, (input: unknown) => Promise<unknown>>>
      }
      const registrations: Registration[] = []
      let opens = 0
      let closes = 0
      let eventsRead = false
      const context = {
        app: { version: WATCH64_ARTIFACT.version, channel: WATCH64_ARTIFACT.channel },
        location: { directory: "/tmp/opencode/typed-probe-scope" },
        session: {
          observe: async () => {
            opens += 1
            return {
              snapshot: snapshot(),
              get events(): never {
                eventsRead = true
                throw new Error("the typed read must not consume events")
              },
              close: async () => {
                closes += 1
              },
            }
          },
        },
        rpc: {
          register: async (_definition: unknown, handlers: Registration["handlers"]) => {
            registrations.push({ handlers })
            return {}
          },
        },
      }
      const cleanup = await probePlugin.setup(context)
      const handlers = registrations[0]?.handlers
      expect(handlers).toBeDefined()
      if (handlers === undefined) return
      const result = await handlers["typedRead"]!({ sessionID: REQUESTED })
      expect(result).toMatchObject({
        ok: true,
        evidence: {
          kind: "available",
          contractVersion: 1,
          sessionID: REQUESTED,
          location: { directory: OBSERVED },
          coverage: { execution: "exact", forms: "exact", retry: "exact", inbox: "exact" },
        },
        diagnostics: {
          pending: 0,
          active: 0,
          opens: 1,
          closes: 1,
          quarantined: null,
        },
      })
      expect(opens).toBe(1)
      expect(closes).toBe(1)
      expect(eventsRead).toBe(false)
      await cleanup()
    } finally {
      if (previous === undefined) delete process.env[PROBE_LOG_ENV]
      else process.env[PROBE_LOG_ENV] = previous
    }
  })
})
