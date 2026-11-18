import { describe, expect, test } from "bun:test"

import { createHost } from "../src/host/index.ts"
import {
  createRecoveryEvidencePort,
  recoveryEvidencePortWithVerifiedTuples,
} from "../src/watch/recovery-evidence-port.ts"
import { fakeHost } from "./fake-host.ts"

const SESSION = "ses_evidence_port"
const DIRECTORY = "/tmp/opencode/evidence-port"
const CANDIDATE = "2.3.0-watchdog-lifecycle.1"

function harness(permissionsPending = false) {
  let opens = 0
  let closes = 0
  const fake = fakeHost({
    appVersion: CANDIDATE,
    sessions: [SESSION],
    location: DIRECTORY,
    permissions: permissionsPending
      ? { [SESSION]: [{ id: "permission-1", action: "read", resources: [] }] }
      : {},
    async observation({ sessionID }) {
      opens += 1
      return {
        snapshot: {
          contractVersion: 1,
          boot: "boot-port",
          incarnation: "incarnation-port",
          observedAt: 1_000,
          available: true,
          location: { directory: DIRECTORY },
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
          inbox: { cursor: 3, ordinal: 2, items: [] },
          cursor: { revision: 1, inbox: 3 },
          coverage: { execution: "exact", forms: "exact", retry: "exact", inbox: "exact" },
        },
        async close() { closes += 1 },
      }
    },
  })
  const host = createHost(fake.context)
  if (host.sessionObservation === undefined) throw new Error("missing fake observation port")
  return {
    options: {
      runtime: { ...host.runtime, appName: "cli", platform: "linux", arch: "x64" },
      source: {
        observation: host.sessionObservation,
        permissions: host.permissions,
        asks: host.storage.asks,
        replies: host.storage.replies,
      },
      now: () => 1_000,
    },
    counts: () => ({ opens, closes }),
    fake,
  }
}

describe("recovery evidence runtime gate", () => {
  test("production stays closed for stock, correction-only and candidate tuples", () => {
    const h = harness()
    for (const appVersion of ["2.3.0", "2.3.0-watchdog-location.1", CANDIDATE, "unknown"]) {
      expect(createRecoveryEvidencePort({
        ...h.options,
        runtime: { ...h.options.runtime, appVersion },
      })).toBeUndefined()
    }
    expect(h.counts()).toEqual({ opens: 0, closes: 0 })
  })

  test("the source-level candidate factory requires exact runtime and a real port", () => {
    const h = harness()
    const candidate = recoveryEvidencePortWithVerifiedTuples([`cli/${CANDIDATE}/linux/x64`])
    for (const runtime of [
      { ...h.options.runtime, appName: "other" },
      { ...h.options.runtime, appName: "opencode" },
      { ...h.options.runtime, appVersion: `${CANDIDATE}-other` },
      { ...h.options.runtime, platform: "darwin" },
      { ...h.options.runtime, arch: "arm64" },
    ]) {
      expect(candidate({ ...h.options, runtime })).toBeUndefined()
    }
    expect(candidate({ ...h.options, source: undefined })).toBeUndefined()
    expect(recoveryEvidencePortWithVerifiedTuples([`${CANDIDATE}/linux/x64`])(h.options))
      .toBeUndefined()
    expect(h.counts()).toEqual({ opens: 0, closes: 0 })
  })

  test("an isolated candidate uses the real adapter and fresh collector on every call", async () => {
    const h = harness()
    const candidate = recoveryEvidencePortWithVerifiedTuples([`cli/${CANDIDATE}/linux/x64`])
    const port = candidate(h.options)
    if (port === undefined) throw new Error("candidate port missing")
    for (let call = 0; call < 2; call += 1) {
      expect(await port({ sessionID: SESSION, taskID: "task-port" })).toMatchObject({
        kind: "stable",
        directory: DIRECTORY,
        inboxCursor: 3,
        inboxOrdinal: 2,
      })
    }
    expect(h.counts()).toEqual({ opens: 4, closes: 4 })
    expect(h.fake.prompts).toEqual([])
    expect(h.fake.generations).toEqual([])
    expect(h.fake.interrupts).toEqual([])

    const waiting = harness(true)
    const waitingPort = candidate(waiting.options)
    if (waitingPort === undefined) throw new Error("candidate port missing")
    expect(await waitingPort({ sessionID: SESSION, taskID: "task-port" })).toMatchObject({
      kind: "missing",
      reason: "permission-pending",
    })
    expect(waiting.counts()).toEqual({ opens: 2, closes: 2 })
    // The isolated factory cannot mutate the production whitelist.
    expect(createRecoveryEvidencePort(h.options)).toBeUndefined()
  })
})
