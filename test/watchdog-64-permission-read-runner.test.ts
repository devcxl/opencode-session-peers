/**
 * Offline tests for the W8 real-run verdict and research artifact pin. No host
 * is started and no candidate artifact is executed here.
 */

import { describe, expect, test } from "bun:test"

import {
  PERMISSION_READ_ARTIFACT,
  FROZEN_LIFECYCLE_SHA256,
  permissionHashMatches,
  permissionVersionIssue,
} from "../scripts/research/watchdog-64/permission-read-artifact.ts"
import {
  decodePermissionEvent,
  decodePermissionSnapshot,
  type SafeEvent,
  type SafeSnapshot,
} from "../scripts/research/watchdog-64/permission-read-contract.ts"
import { initialVerdict } from "../scripts/research/watchdog-64/permission-read-facts.ts"
import {
  classifyPermissionReadExperiment,
  type W8ExperimentFacts,
} from "../scripts/research/watchdog-64/permission-read-verdict.ts"

const KEY = "c".repeat(32)
const SESSION = "ses_w8_runner"
const DIRECTORY = "/tmp/opencode/w8-runner"

function snapshot(state: "unknown" | "pending", cursor: number, open: readonly { waitKey: string; openedAt: number; owner: "current" | "other" }[] = []): SafeSnapshot {
  return decodePermissionSnapshot({
    contractVersion: 1,
    boot: "boot-w8",
    incarnation: "inc-w8",
    observedAt: 100,
    available: true,
    location: { directory: DIRECTORY },
    sessionID: SESSION,
    revision: 0,
    permission: {
      cursor,
      state,
      open,
      coverage: { snapshot: "shared-database", stream: "process", unrecordedWriters: "unknown" },
    },
  })
}

function journal(ordinal: number, op: "open" | "close"): SafeEvent {
  return decodePermissionEvent({
    boot: "boot-w8",
    incarnation: "inc-w8",
    cursor: { kind: "permission", ordinal },
    event: {
      type: "session.permission.journal",
      sessionID: SESSION,
      ordinal,
      op,
      waitKey: KEY,
      at: ordinal,
    },
  })
}

function facts(overrides: Partial<W8ExperimentFacts> = {}): W8ExperimentFacts {
  return {
    portAvailable: true,
    requestedSessionID: SESSION,
    locationDirectory: DIRECTORY,
    initialSnapshot: snapshot("unknown", 1),
    openEvent: journal(1, "open"),
    pendingSnapshot: snapshot("pending", 2, [{ waitKey: KEY, openedAt: 2, owner: "current" }]),
    closeEvent: journal(2, "close"),
    finalSnapshot: snapshot("unknown", 3),
    streamStatus: "closed",
    failure: null,
    ...overrides,
  }
}

describe("the W8 research artifact pin", () => {
  test("the .3 path, hash, version and channel are fixed", () => {
    expect(PERMISSION_READ_ARTIFACT.absolutePath.startsWith("/")).toBe(true)
    expect(PERMISSION_READ_ARTIFACT.absolutePath).toContain("dist-watchdog-lifecycle-permission-v3-w5")
    expect(PERMISSION_READ_ARTIFACT.sha256).toBe(
      "d32a1fd3f4958e164fdc2d7038b074c0f07482fc01108f2f378d7f0aefd85cb4",
    )
    expect(PERMISSION_READ_ARTIFACT.version).toBe("2.3.0-watchdog-lifecycle-permission.3")
    expect(PERMISSION_READ_ARTIFACT.channel).toBe("watchdog-lifecycle-permission3")
    expect(FROZEN_LIFECYCLE_SHA256).toBe(
      "2cf91390578f758cb767e29a55dbfea5506d79c9d1f8053a7c94bec8bae8b203",
    )
  })

  test("only the exact version and hash match", () => {
    expect(permissionVersionIssue(PERMISSION_READ_ARTIFACT.versionOutput)).toBeUndefined()
    expect(permissionVersionIssue("opencode v2.3.0-watchdog-lifecycle.1")).toContain("expected")
    expect(permissionHashMatches(PERMISSION_READ_ARTIFACT.sha256)).toBe(true)
    expect(permissionHashMatches(FROZEN_LIFECYCLE_SHA256)).toBe(false)
  })
})

describe("the W8 real-run verdict", () => {
  test("initial empty journal is unknown, and a complete open/pending/close/unknown run is green", () => {
    const initial = initialVerdict(facts().initialSnapshot!)
    expect(initial.verdict).toBe("initial-unknown")
    expect(initial.claimsClear).toBe(false)
    const result = classifyPermissionReadExperiment(facts())
    expect(result.verdict).toBe("verified-recorded-permission-metadata")
    expect(result.green).toBe(true)
    expect(result.recordedOnly).toBe(true)
    expect(result.claimsClear).toBe(false)
  })

  test("an empty journal stays unknown, never clear or trusted", () => {
    const initial = initialVerdict(facts().initialSnapshot!)
    expect(initial.state).toBe("unknown")
    expect(initial.verdict).toBe("initial-unknown")
    expect(initial.claimsClear).toBe(false)
    expect(initial.openKeys).toEqual([])
    expect(initial.nextOrdinal).toBe(1)
  })

  test("a garbled initial snapshot is blocked, not green", () => {
    const garbled = decodePermissionSnapshot({ available: true })
    expect(garbled.kind).toBe("garbled")
    const result = classifyPermissionReadExperiment(facts({ initialSnapshot: garbled }))
    expect(result.verdict).toBe("blocked")
    expect(result.green).toBe(false)
    expect(result.claimsClear).toBe(false)
  })

  test("location identity is the directory string only, not revision or extra fields", () => {
    const higherRevision = decodePermissionSnapshot({
      contractVersion: 1,
      boot: "boot-w8",
      incarnation: "inc-w8",
      observedAt: 100,
      available: true,
      location: { directory: DIRECTORY, projectID: "prj_ignored" },
      sessionID: SESSION,
      revision: 7,
      permission: {
        cursor: 1,
        state: "unknown",
        open: [],
        coverage: { snapshot: "shared-database", stream: "none", unrecordedWriters: "unknown" },
      },
    })
    expect(higherRevision.kind).toBe("available")
    expect(higherRevision).not.toHaveProperty("projectID")
    const result = classifyPermissionReadExperiment(
      facts({
        initialSnapshot: higherRevision,
        pendingSnapshot: snapshot("pending", 2, [{ waitKey: KEY, openedAt: 2, owner: "current" }]),
        finalSnapshot: snapshot("unknown", 3),
      }),
    )
    expect(result.green).toBe(true)
    expect(classifyPermissionReadExperiment(facts({ locationDirectory: "/other" })).verdict).toBe("mismatch")
  })

  test("wrong session or directory is a mismatch, not green", () => {
    expect(classifyPermissionReadExperiment(facts({ requestedSessionID: "ses_other" })).verdict).toBe("mismatch")
    expect(classifyPermissionReadExperiment(facts({ locationDirectory: "/other" })).verdict).toBe("mismatch")
  })

  test("missing port or unavailable initial snapshot is blocked", () => {
    expect(classifyPermissionReadExperiment(facts({ portAvailable: false })).verdict).toBe("blocked")
    const unavailable = decodePermissionSnapshot({
      contractVersion: 1,
      boot: "b",
      incarnation: "i",
      observedAt: 1,
      available: false,
      reason: "unsupported",
    })
    expect(classifyPermissionReadExperiment(facts({ initialSnapshot: unavailable })).verdict).toBe("blocked")
  })

  test("error, end, overflow, abort and timeout stream states are red", () => {
    for (const streamStatus of ["ended", "overflow", "error", "aborted", "timed-out"] as const) {
      const result = classifyPermissionReadExperiment(facts({ streamStatus }))
      expect(result.verdict).toBe("failed")
      expect(result.green).toBe(false)
      expect(result.claimsClear).toBe(false)
    }
  })

  test("wrong open/close ordinal, key, incarnation or pending/final state cannot pass", () => {
    const wrongOpen = decodePermissionEvent({
      boot: "boot-w8",
      incarnation: "inc-w8",
      cursor: { kind: "permission", ordinal: 2 },
      event: { type: "session.permission.journal", sessionID: SESSION, ordinal: 2, op: "open", waitKey: KEY, at: 2 },
    })
    expect(classifyPermissionReadExperiment(facts({ openEvent: wrongOpen })).verdict).toBe("mismatch")
    const wrongKey = decodePermissionEvent({
      boot: "boot-w8",
      incarnation: "inc-w8",
      cursor: { kind: "permission", ordinal: 1 },
      event: {
        type: "session.permission.journal",
        sessionID: SESSION,
        ordinal: 1,
        op: "open",
        waitKey: "d".repeat(32),
        at: 1,
      },
    })
    expect(classifyPermissionReadExperiment(facts({ openEvent: wrongKey })).verdict).toBe("mismatch")
    expect(classifyPermissionReadExperiment(facts({ closeEvent: journal(3, "close") })).verdict).toBe("mismatch")
    expect(
      classifyPermissionReadExperiment(facts({ pendingSnapshot: snapshot("unknown", 2) })).verdict,
    ).toBe("mismatch")
    expect(
      classifyPermissionReadExperiment(
        facts({ finalSnapshot: snapshot("pending", 3, [{ waitKey: KEY, openedAt: 3, owner: "current" }]) }),
      ).verdict,
    ).toBe("mismatch")
    expect(classifyPermissionReadExperiment(facts({ failure: "rpc failed" })).verdict).toBe("failed")
  })
})
