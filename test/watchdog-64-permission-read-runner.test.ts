/**
 * Offline tests for the W8 real-run verdict and research artifact pin. No host
 * is started and no candidate artifact is executed here.
 *
 * The verdict tests deliberately pass the **complete** event array, including
 * invalid extras, so a future implementation cannot go green by selecting only
 * the open and close it wants.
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
const OTHER_KEY = "d".repeat(32)
const SESSION = "ses_w8_runner"
const DIRECTORY = "/tmp/opencode/w8-runner"
const BOOT = "boot-w8"
const INCARNATION = "inc-w8"

interface SnapshotOptions {
  readonly boot?: string
  readonly incarnation?: string
  readonly revision?: number
  readonly sessionID?: string
  readonly directory?: string
}

function snapshot(
  state: "unknown" | "pending",
  cursor: number,
  open: readonly { waitKey: string; openedAt: number; owner: "current" | "other" }[] = [],
  options: SnapshotOptions = {},
): SafeSnapshot {
  return decodePermissionSnapshot({
    contractVersion: 1,
    boot: options.boot ?? BOOT,
    incarnation: options.incarnation ?? INCARNATION,
    observedAt: 100,
    available: true,
    location: { directory: options.directory ?? DIRECTORY },
    sessionID: options.sessionID ?? SESSION,
    revision: options.revision ?? 0,
    permission: {
      cursor,
      state,
      open,
      coverage: { snapshot: "shared-database", stream: "process", unrecordedWriters: "unknown" },
    },
  })
}

interface JournalOptions {
  readonly boot?: string
  readonly incarnation?: string
  readonly sessionID?: string
  readonly waitKey?: string
}

function journal(ordinal: number, op: "open" | "close", options: JournalOptions = {}): SafeEvent {
  return decodePermissionEvent({
    boot: options.boot ?? BOOT,
    incarnation: options.incarnation ?? INCARNATION,
    cursor: { kind: "permission", ordinal },
    event: {
      type: "session.permission.journal",
      sessionID: options.sessionID ?? SESSION,
      ordinal,
      op,
      waitKey: options.waitKey ?? KEY,
      at: ordinal,
    },
  })
}

function garbled(): SafeEvent {
  return decodePermissionEvent({ not: "an event" })
}

function barrier(): SafeEvent {
  return decodePermissionEvent({
    boot: BOOT,
    incarnation: INCARNATION,
    cursor: { kind: "barrier", event: "session.moved" },
    event: {},
  })
}

function facts(overrides: Partial<W8ExperimentFacts> = {}): W8ExperimentFacts {
  return {
    portAvailable: true,
    requestedSessionID: SESSION,
    locationDirectory: DIRECTORY,
    initialSnapshot: snapshot("unknown", 1),
    pendingSnapshot: snapshot("pending", 2, [{ waitKey: KEY, openedAt: 2, owner: "current" }]),
    finalSnapshot: snapshot("unknown", 3),
    events: [journal(1, "open"), journal(2, "close")],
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
    expect(result.fold).toMatchObject({
      verdict: "unknown",
      state: "unknown",
      openKeys: [],
      closedKeys: [KEY],
      nextOrdinal: 3,
      issues: [],
      claimsClear: false,
    })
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
    const garbledSnapshot = decodePermissionSnapshot({ available: true })
    expect(garbledSnapshot.kind).toBe("garbled")
    const result = classifyPermissionReadExperiment(facts({ initialSnapshot: garbledSnapshot }))
    expect(result.verdict).toBe("blocked")
    expect(result.green).toBe(false)
    expect(result.claimsClear).toBe(false)
  })

  test("the full event array already proves an invalid extra event cannot be discarded", () => {
    const result = classifyPermissionReadExperiment(
      facts({ events: [journal(1, "open"), garbled(), journal(2, "close")] }),
    )
    expect(result.green).toBe(false)
    expect(result.verdict).toBe("mismatch")
    expect(result.fold?.verdict).toBe("invalid")
  })

  test("an out-of-order or ordinal-gap sequence is never green", () => {
    const gap = classifyPermissionReadExperiment(
      facts({ events: [journal(1, "open"), journal(3, "close")] }),
    )
    expect(gap.green).toBe(false)
    expect(gap.fold?.verdict).toBe("invalid")

    const reversed = classifyPermissionReadExperiment(
      facts({ events: [journal(2, "close"), journal(1, "open")] }),
    )
    expect(reversed.green).toBe(false)
    expect(reversed.fold?.verdict).toBe("invalid")
  })

  test("a barrier event is never green", () => {
    const result = classifyPermissionReadExperiment(
      facts({ events: [journal(1, "open"), barrier(), journal(2, "close")] }),
    )
    expect(result.green).toBe(false)
    expect(result.verdict).toBe("mismatch")
    expect(result.fold?.verdict).toBe("barrier")
  })

  test("an extra open, an extra open/close pair or a duplicate close is never green", () => {
    const extraOpen = classifyPermissionReadExperiment(
      facts({ events: [journal(1, "open"), journal(2, "close"), journal(3, "open")] }),
    )
    expect(extraOpen.green).toBe(false)

    const extraPair = classifyPermissionReadExperiment(
      facts({
        events: [
          journal(1, "open"),
          journal(2, "close"),
          journal(3, "open", { waitKey: OTHER_KEY }),
          journal(4, "close", { waitKey: OTHER_KEY }),
        ],
      }),
    )
    expect(extraPair.green).toBe(false)
    expect(extraPair.fold?.closedKeys).toEqual([KEY, OTHER_KEY])

    const duplicateClose = classifyPermissionReadExperiment(
      facts({ events: [journal(1, "open"), journal(2, "close"), journal(3, "close")] }),
    )
    expect(duplicateClose.green).toBe(false)
    expect(duplicateClose.fold?.verdict).toBe("invalid")
  })

  test("an event with the wrong boot, incarnation or session is never green", () => {
    for (const event of [
      journal(1, "open", { boot: "boot-other" }),
      journal(1, "open", { incarnation: "inc-other" }),
      journal(1, "open", { sessionID: "ses_other" }),
    ]) {
      const result = classifyPermissionReadExperiment(facts({ events: [event, journal(2, "close")] }))
      expect(result.green).toBe(false)
      expect(result.fold?.verdict).toBe("invalid")
    }
  })

  test("pending and final snapshots must share the initial boot and incarnation", () => {
    const wrongPendingBoot = classifyPermissionReadExperiment(
      facts({
        pendingSnapshot: snapshot(
          "pending",
          2,
          [{ waitKey: KEY, openedAt: 2, owner: "current" }],
          { boot: "boot-other" },
        ),
      }),
    )
    expect(wrongPendingBoot.verdict).toBe("mismatch")
    expect(wrongPendingBoot.reason).toContain("different boot")

    const wrongPendingIncarnation = classifyPermissionReadExperiment(
      facts({
        pendingSnapshot: snapshot(
          "pending",
          2,
          [{ waitKey: KEY, openedAt: 2, owner: "current" }],
          { incarnation: "inc-other" },
        ),
      }),
    )
    expect(wrongPendingIncarnation.verdict).toBe("mismatch")
    expect(wrongPendingIncarnation.reason).toContain("different incarnation")

    const wrongFinalBoot = classifyPermissionReadExperiment(
      facts({ finalSnapshot: snapshot("unknown", 3, [], { boot: "boot-other" }) }),
    )
    expect(wrongFinalBoot.verdict).toBe("mismatch")
    expect(wrongFinalBoot.reason).toContain("different boot")

    const wrongFinalIncarnation = classifyPermissionReadExperiment(
      facts({ finalSnapshot: snapshot("unknown", 3, [], { incarnation: "inc-other" }) }),
    )
    expect(wrongFinalIncarnation.verdict).toBe("mismatch")
    expect(wrongFinalIncarnation.reason).toContain("different incarnation")
  })

  test("revision may change between snapshots, but the directory identity cannot", () => {
    const result = classifyPermissionReadExperiment(
      facts({
        initialSnapshot: snapshot("unknown", 1, [], { revision: 0 }),
        pendingSnapshot: snapshot(
          "pending",
          2,
          [{ waitKey: KEY, openedAt: 2, owner: "current" }],
          { revision: 9 },
        ),
        finalSnapshot: snapshot("unknown", 3, [], { revision: 12 }),
      }),
    )
    expect(result.green).toBe(true)

    const higherRevision = decodePermissionSnapshot({
      contractVersion: 1,
      boot: BOOT,
      incarnation: INCARNATION,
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
    expect(classifyPermissionReadExperiment(facts({ initialSnapshot: higherRevision })).green).toBe(true)
  })

  test("wrong session, directory, pending cursor or final cursor is a mismatch", () => {
    expect(classifyPermissionReadExperiment(facts({ requestedSessionID: "ses_other" })).verdict).toBe("mismatch")
    expect(classifyPermissionReadExperiment(facts({ locationDirectory: "/other" })).verdict).toBe("mismatch")
    expect(
      classifyPermissionReadExperiment(
        facts({
          pendingSnapshot: snapshot("pending", 3, [{ waitKey: KEY, openedAt: 2, owner: "current" }]),
        }),
      ).verdict,
    ).toBe("mismatch")
    expect(
      classifyPermissionReadExperiment(facts({ finalSnapshot: snapshot("unknown", 4) })).verdict,
    ).toBe("mismatch")
  })

  test("wrong open/close key or pending/final state cannot pass", () => {
    const wrongKey = classifyPermissionReadExperiment(
      facts({
        events: [journal(1, "open", { waitKey: OTHER_KEY }), journal(2, "close", { waitKey: OTHER_KEY })],
      }),
    )
    expect(wrongKey.verdict).toBe("mismatch")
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

  test("error, end, overflow, abort and timeout stream states are red even with two valid events", () => {
    for (const streamStatus of ["ended", "overflow", "error", "aborted", "timed-out"] as const) {
      const result = classifyPermissionReadExperiment(facts({ streamStatus }))
      expect(result.verdict).toBe("failed")
      expect(result.green).toBe(false)
      expect(result.claimsClear).toBe(false)
      expect(result.fold).not.toBeNull()
    }
  })
})
