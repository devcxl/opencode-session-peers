/**
 * Pure tests for the #64 observation probe.
 *
 * They never start a host, a model or a live service: they pin the artifact
 * guard, the environment allowlist, the metadata-only wire projections, the
 * journal continuity rules and the RPC path. The real serve run is the parent's
 * separate, explicitly confirmed step.
 */

import { afterAll, describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  ARTIFACT_ENV,
  CONFIRM_ENV,
  WATCH64_ARTIFACT,
  artifactPathFrom,
  confirmationIssue,
  expectedDatabaseFilename,
  hashFile,
  hashMatches,
  normalizeVersionOutput,
  versionIssue,
} from "../scripts/research/watchdog/64/artifact.ts"
import { Checks } from "../scripts/research/watchdog/64/checks.ts"
import { InstanceLedger, stopOrThrow, type StopFacts } from "../scripts/research/watchdog/64/cleanup.ts"
import { verifiedCoverage, type CoverageClaim } from "../scripts/research/watchdog/64/coverage.ts"
import {
  KEEP_SCRATCH_ENV,
  PROBE_LOG_ENV,
  probeBaseEnvironment,
  probeEnvironment,
  scenariosFromValue,
  versionEnvironment,
} from "../scripts/research/watchdog/64/environment.ts"
import { movePayload } from "../scripts/research/watchdog/64/host-api.ts"
import probePlugin from "../scripts/research/watchdog/64/probe-plugin/index.ts"
import { parseProbeLog, parseProbeLogEntry } from "../scripts/research/watchdog/64/probe-log.ts"
import { probeRpcUrl } from "../scripts/research/watchdog/64/rpc.ts"
import {
  CONTRACT_VERSION,
  JOURNAL_COLUMNS,
  containsSentinel,
  eventOrderIssue,
  journalIntegrityIssue,
  journalRowIssue,
  metadataColumnsIssue,
  projectClose,
  projectEvent,
  projectEventMetadata,
  projectHello,
  projectRead,
  projectSnapshot,
  projectStart,
  type JournalRowView,
} from "../scripts/research/watchdog/64/probe-plugin/protocol.ts"

const SENTINEL = "WATCH64_TEST_SENTINEL_DO_NOT_LEAK"

function availableSnapshot(): Record<string, unknown> {
  return {
    contractVersion: 1,
    boot: "boot-a",
    incarnation: "incarnation-a",
    observedAt: 1_700_000_000_000,
    available: true,
    location: { directory: "/tmp/watchdog-64/project-a" },
    sessionID: "ses_watchdog64_test",
    execution: {
      state: "idle",
      claimed: false,
      lastBusyAt: null,
      lastIdleAt: null,
      outcome: null,
    },
    forms: [],
    retry: null,
    inbox: {
      cursor: 7,
      ordinal: 1,
      items: [{ id: "msg_1", type: "user", delivery: "queue" }],
    },
    cursor: { revision: 0, inbox: 7 },
    coverage: { execution: "exact", forms: "exact", retry: "exact", inbox: "exact" },
  }
}

function journalEvent(overrides?: {
  seq?: number
  op?: string
  eventID?: string
  inboxID?: string | null
  inboxType?: string | null
  delivery?: string | null
  cursor?: unknown
  event?: Record<string, unknown>
}): Record<string, unknown> {
  const seq = overrides?.seq ?? 8
  const op = overrides?.op ?? "enqueue"
  return {
    boot: "boot-a",
    incarnation: "incarnation-a",
    cursor: overrides?.cursor ?? { kind: "durable", seq },
    event: overrides?.event ?? {
      type: "session.observation.journal",
      sessionID: "ses_watchdog64_test",
      seq,
      eventID: overrides?.eventID ?? `evt_${op}_${seq}`,
      op,
      inboxID: overrides?.inboxID === undefined ? "msg_1" : overrides.inboxID,
      inboxType: overrides?.inboxType === undefined ? "user" : overrides.inboxType,
      delivery: overrides?.delivery === undefined ? "queue" : overrides.delivery,
    },
  }
}

function journalMetadata(overrides?: {
  seq?: number
  op?: string
  eventID?: string
  inboxID?: string | null
  inboxType?: string | null
  delivery?: string | null
  cursor?: unknown
}): Record<string, unknown> {
  const seq = overrides?.seq ?? 8
  const op = overrides?.op ?? "enqueue"
  const eventID = overrides?.eventID ?? `evt_${op}_${seq}`
  return {
    boot: "boot-a",
    incarnation: "incarnation-a",
    cursor: overrides?.cursor ?? { kind: "durable", seq },
    type: "session.observation.journal",
    eventID,
    journal: {
      type: "session.observation.journal",
      sessionID: "ses_watchdog64_test",
      seq,
      eventID,
      op,
      inboxID: overrides?.inboxID === undefined ? "msg_1" : overrides.inboxID,
      inboxType: overrides?.inboxType === undefined ? "user" : overrides.inboxType,
      delivery: overrides?.delivery === undefined ? "queue" : overrides.delivery,
    },
  }
}

const rows: readonly JournalRowView[] = [
  {
    ordinal: 1,
    seq: 5,
    event_id: "evt_1",
    op: "enqueue",
    inbox_id: "msg_1",
    inbox_type: "user",
    delivery: "steer",
  },
  {
    ordinal: 2,
    seq: 6,
    event_id: "evt_2",
    op: "delivery",
    inbox_id: "msg_1",
    inbox_type: "user",
    delivery: "queue",
  },
  {
    ordinal: 3,
    seq: 7,
    event_id: "evt_3",
    op: "cancel",
    inbox_id: "msg_1",
    inbox_type: "user",
    delivery: "queue",
  },
]

const scratchDir = mkdtempSync(join(tmpdir(), "watchdog-64-probe-test-"))
afterAll(() => rmSync(scratchDir, { recursive: true, force: true }))

describe("artifact guard", () => {
  test("requires explicit confirmation", () => {
    expect(confirmationIssue({})).toContain(CONFIRM_ENV)
    expect(confirmationIssue({ [CONFIRM_ENV]: "0" })).toBeDefined()
    expect(confirmationIssue({ [CONFIRM_ENV]: "1" })).toBeUndefined()
  })

  test("accepts only the approved bytes and version", () => {
    expect(hashMatches(WATCH64_ARTIFACT.sha256)).toBe(true)
    expect(hashMatches(WATCH64_ARTIFACT.sha256.toUpperCase())).toBe(true)
    expect(hashMatches("0".repeat(64))).toBe(false)
    expect(versionIssue(WATCH64_ARTIFACT.versionOutput)).toBeUndefined()
    expect(versionIssue("opencode v2.3.0-watchdog-location.1")).toBeDefined()
    expect(normalizeVersionOutput("\r\n opencode v2.3.0-watchdog-lifecycle.1 \r\n")).toBe(
      WATCH64_ARTIFACT.versionOutput,
    )
  })

  test("defaults to the absolute candidate and rejects relative overrides", () => {
    expect(artifactPathFrom({})).toEqual({ path: WATCH64_ARTIFACT.absolutePath })
    expect(artifactPathFrom({ [ARTIFACT_ENV]: "relative/opencode" })).toEqual({
      issue: `${ARTIFACT_ENV} must be an absolute path`,
    })
    expect(artifactPathFrom({ [ARTIFACT_ENV]: "/opt/opencode" })).toEqual({ path: "/opt/opencode" })
  })

  test("the channel-suffixed database name is pinned", () => {
    expect(expectedDatabaseFilename()).toBe("opencode-watchdog-lifecycle.db")
  })

  test("streams the SHA-256 of a real file", async () => {
    const path = join(scratchDir, "abc.bin")
    writeFileSync(path, "abc")
    expect(await hashFile(path)).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad")
  })
})

describe("environment allowlist", () => {
  test("drops OPENCODE, provider credentials and user state", () => {
    const env = probeEnvironment(
      {
        PATH: "/usr/bin",
        HOME: "/home/person",
        LANG: "en_US.UTF-8",
        LC_ALL: "en_US.UTF-8",
        TZ: "Asia/Shanghai",
        OPENCODE_SERVER_PASSWORD: "live-password",
        OPENCODE_CONFIG: "/home/person/live.json",
        ANTHROPIC_API_KEY: "secret",
        OPENAI_API_KEY: "secret",
        GEMINI_API_KEY: "secret",
        SESSION_PEERS_WATCH_STATE_DIR: "/home/person/.state",
      },
      "/tmp/watchdog-64/scratch",
      "/tmp/watchdog-64/scratch/probe.jsonl",
    )
    expect(Object.keys(env).sort()).toEqual([PROBE_LOG_ENV, "HOME", "LANG", "LC_ALL", "PATH", "TMPDIR", "TZ"].sort())
    expect(JSON.stringify(env)).not.toContain("secret")
    expect(JSON.stringify(env)).not.toContain("live-password")
    expect(env["HOME"]).toBe("/tmp/watchdog-64/scratch/home")
    expect(env["TMPDIR"]).toBe("/tmp/watchdog-64/scratch/tmp")
    expect(env[PROBE_LOG_ENV]).toBe("/tmp/watchdog-64/scratch/probe.jsonl")
    expect(Object.keys(probeBaseEnvironment({ PATH: "/bin" }, "/tmp/watchdog-64/base")).sort()).toEqual(
      ["HOME", "LANG", "LC_ALL", "PATH", "TMPDIR", "TZ"].sort(),
    )
  })

  test("scenario selection defaults to the zero-prompt core run", () => {
    expect([...scenariosFromValue(undefined)]).toEqual(["core"])
    expect([...scenariosFromValue("core")]).toEqual(["core"])
    expect([...scenariosFromValue("journal")]).toEqual(["journal"])
    expect([...scenariosFromValue("typed")]).toEqual(["typed"])
    expect([...scenariosFromValue("all")]).toEqual(["core", "journal", "typed"])
    expect(() => scenariosFromValue("everything")).toThrow()
    expect(KEEP_SCRATCH_ENV).toBe("WATCH64_KEEP_SCRATCH")
  })
})

describe("snapshot projection", () => {
  test("accepts the contract-1 available shape", () => {
    const projected = projectSnapshot(availableSnapshot())
    expect(projected.ok).toBe(true)
    if (projected.ok) {
      expect(projected.value.contractVersion).toBe(CONTRACT_VERSION)
      expect(projected.value.available).toBe(true)
    }
  })

  test("accepts the unavailable shape", () => {
    const projected = projectSnapshot({
      contractVersion: 1,
      boot: "boot-a",
      incarnation: "incarnation-a",
      observedAt: 1,
      available: false,
      reason: "session-missing",
    })
    expect(projected).toMatchObject({ ok: true, value: { available: false, reason: "session-missing" } })
  })

  test("rejects a contract mismatch, bad coverage and negative counters", () => {
    const version = { ...availableSnapshot(), contractVersion: 2 }
    expect(projectSnapshot(version)).toMatchObject({ ok: false, issue: { code: "contract-version" } })

    const coverage = availableSnapshot()
    coverage["coverage"] = { execution: "exact", forms: "exact", retry: "exact", inbox: "maybe" }
    expect(projectSnapshot(coverage).ok).toBe(false)

    const cursor = availableSnapshot()
    cursor["inbox"] = { cursor: -1, ordinal: 1, items: [] }
    expect(projectSnapshot(cursor).ok).toBe(false)

    const forms = availableSnapshot()
    forms["forms"] = [{ id: "form_1", sessionID: "ses_1", status: "answered" }]
    expect(projectSnapshot(forms).ok).toBe(false)
  })
})

describe("event projection", () => {
  test("keeps journal metadata with the allowlist", () => {
    const projected = projectEvent(journalEvent())
    expect(projected.ok).toBe(true)
    if (!projected.ok) return
    expect(projected.value.journal).toEqual({
      type: "session.observation.journal",
      sessionID: "ses_watchdog64_test",
      seq: 8,
      eventID: "evt_enqueue_8",
      op: "enqueue",
      inboxID: "msg_1",
      inboxType: "user",
      delivery: "queue",
    })
    expect(containsSentinel(projected.value, SENTINEL)).toBe(false)
  })

  test("requires a durable cursor that equals the journal seq", () => {
    expect(projectEvent(journalEvent({ cursor: { kind: "durable", seq: 9 } })).ok).toBe(false)
    expect(projectEvent(journalEvent({ cursor: { kind: "transition", revision: 1 } })).ok).toBe(false)
  })

  test("requires moved/deleted rows to arrive as barriers", () => {
    const moved = projectEvent(
      journalEvent({
        op: "moved",
        inboxID: null,
        inboxType: null,
        delivery: null,
        cursor: { kind: "barrier", event: "session.moved" },
        event: {
          type: "session.observation.journal",
          sessionID: "ses_watchdog64_test",
          seq: 8,
          eventID: "evt_moved_8",
          op: "moved",
          inboxID: null,
          inboxType: null,
          delivery: null,
        },
      }),
    )
    expect(moved.ok).toBe(true)
    if (moved.ok) expect(moved.value.cursor).toEqual({ kind: "barrier", event: "session.moved" })
    expect(
      projectEvent(
        journalEvent({
          op: "moved",
          inboxID: null,
          inboxType: null,
          delivery: null,
        }),
      ).ok,
    ).toBe(false)
  })

  test("drops payloads from ordinary transition events too", () => {
    const projected = projectEvent({
      boot: "boot-a",
      incarnation: "incarnation-a",
      cursor: { kind: "transition", revision: 1 },
      event: {
        type: "session.renamed",
        id: "evt_renamed",
        data: { title: SENTINEL, sessionID: "ses_watchdog64_test" },
      },
    })
    expect(projected.ok).toBe(true)
    if (projected.ok) {
      expect(projected.value.type).toBe("session.renamed")
      expect(projected.value.eventID).toBe("evt_renamed")
      expect(containsSentinel(projected.value, SENTINEL)).toBe(false)
    }
  })

  test("rejects unknown cursor kinds and barrier/type mismatches", () => {
    expect(
      projectEvent({
        boot: "b",
        incarnation: "i",
        cursor: { kind: "live" },
        event: { type: "session.renamed" },
      }).ok,
    ).toBe(false)
    expect(
      projectEvent({
        boot: "b",
        incarnation: "i",
        cursor: { kind: "barrier", event: "session.deleted" },
        event: { type: "session.moved" },
      }).ok,
    ).toBe(false)
  })
})

describe("metadata event boundary", () => {
  test("accepts the flattened metadata the plugin actually returns", () => {
    const projected = projectEventMetadata(journalMetadata())
    expect(projected.ok).toBe(true)
    if (projected.ok) {
      expect(projected.value.journal?.op).toBe("enqueue")
      expect(projected.value.eventID).toBe("evt_enqueue_8")
      expect(containsSentinel(projected.value, SENTINEL)).toBe(false)
    }
  })

  test("rejects a raw host event at the metadata boundary", () => {
    const projected = projectEventMetadata(journalEvent())
    expect(projected).toMatchObject({ ok: false, issue: { code: "keys" } })
  })

  test("rejects payload/extra keys and cursor/journal mismatches", () => {
    const withPayload = { ...journalMetadata(), data: { text: SENTINEL } }
    expect(projectEventMetadata(withPayload)).toMatchObject({ ok: false, issue: { code: "keys" } })

    expect(
      projectEventMetadata(journalMetadata({ cursor: { kind: "durable", seq: 9 } })),
    ).toMatchObject({ ok: false, issue: { code: "cursor" } })

    const moved = journalMetadata({
      op: "moved",
      inboxID: null,
      inboxType: null,
      delivery: null,
      cursor: { kind: "barrier", event: "session.moved" },
    })
    expect(projectEventMetadata(moved).ok).toBe(true)
    expect(
      projectEventMetadata({ ...moved, cursor: { kind: "durable", seq: 8 } }),
    ).toMatchObject({ ok: false, issue: { code: "cursor" } })

    expect(
      projectEventMetadata(journalMetadata({ op: "unknown" })),
    ).toMatchObject({ ok: false })
  })
})

describe("probe RPC result projections", () => {
  test("start carries a projected snapshot", () => {
    const projected = projectStart({
      observationID: "obs_1",
      started: true,
      abortedBefore: false,
      snapshot: { ok: true, value: availableSnapshot() },
    })
    expect(projected.ok).toBe(true)
    if (projected.ok && projected.value.started) {
      expect(projected.value.snapshot.ok).toBe(true)
    }
  })

  test("start failure and read/close shapes are strict", () => {
    expect(
      projectStart({
        observationID: "obs_1",
        started: false,
        error: { tag: "Error", reason: "nope" },
      }),
    ).toMatchObject({ ok: true, value: { started: false } })

    const read = projectRead({
      events: [journalMetadata()],
      next: 1,
      count: 1,
      done: false,
      closed: false,
      returned: false,
      error: null,
    })
    expect(read.ok).toBe(true)
    if (read.ok) expect(read.value.events).toHaveLength(1)

    expect(
      projectClose({ closed: true, already: false, error: null }),
    ).toEqual({ ok: true, value: { closed: true, already: false, error: null } })

    expect(
      projectHello({ pluginID: "p", version: "v", channel: "c", directory: "/a", pid: 1 }),
    ).toMatchObject({ ok: true, value: { directory: "/a" } })
  })
})

describe("journal continuity", () => {
  test("accepts a complete metadata journal and its head", () => {
    expect(journalIntegrityIssue(rows, { ordinal: 3, seq: 7, version: 1 })).toBeNull()
    expect(journalIntegrityIssue([], null)).toBeNull()
  })

  test("rejects gaps, duplicate ids, a bad head and orphaned heads", () => {
    expect(journalIntegrityIssue([rows[0]!, rows[2]!], { ordinal: 3, seq: 7, version: 1 })).toMatchObject({
      code: "ordinal",
    })
    expect(
      journalIntegrityIssue(
        [rows[0]!, { ...rows[1]!, event_id: rows[0]!.event_id }],
        { ordinal: 2, seq: 6, version: 1 },
      ),
    ).toMatchObject({ code: "event-id" })
    expect(journalIntegrityIssue(rows, { ordinal: 2, seq: 6, version: 1 })).toMatchObject({ code: "head" })
    expect(journalIntegrityIssue(rows, { ordinal: 3, seq: 7, version: 2 })).toMatchObject({ code: "head" })
    expect(journalIntegrityIssue([], { ordinal: 1, seq: 1, version: 1 })).toMatchObject({ code: "head" })
    expect(journalIntegrityIssue(rows, null)).toMatchObject({ code: "head" })
  })

  test("rejects non-monotonic seq and payload columns", () => {
    expect(
      journalIntegrityIssue(
        [rows[0]!, { ...rows[1]!, seq: rows[0]!.seq }],
        { ordinal: 2, seq: rows[0]!.seq, version: 1 },
      ),
    ).toMatchObject({ code: "seq" })
    expect(metadataColumnsIssue([...JOURNAL_COLUMNS])).toBeNull()
    expect(metadataColumnsIssue([...JOURNAL_COLUMNS, "payload"])).toMatchObject({ code: "columns" })
    expect(metadataColumnsIssue(JOURNAL_COLUMNS.slice(1))).toMatchObject({ code: "columns" })
  })

  test("compares observed journal events with persisted rows", () => {
    const event = projectEvent(journalEvent({ seq: 5, op: "enqueue", eventID: "evt_1", delivery: "steer" }))
    expect(event.ok).toBe(true)
    if (event.ok) {
      expect(journalRowIssue(rows[0]!, event.value)).toBeNull()
    }
    const mismatched = projectEvent(
      journalEvent({ seq: 6, eventID: "evt_2", op: "enqueue", delivery: "queue" }),
    )
    expect(mismatched.ok).toBe(true)
    if (mismatched.ok) expect(journalRowIssue(rows[1]!, mismatched.value)).toMatchObject({ code: "op" })
  })

  test("orders durable rows strictly and accepts moved/deleted barriers", () => {
    const first = projectEvent(journalEvent({ seq: 8, op: "enqueue" }))
    const second = projectEvent(journalEvent({ seq: 9, op: "delivery" }))
    expect(first.ok && second.ok).toBe(true)
    if (!first.ok || !second.ok) return
    expect(eventOrderIssue([first.value, second.value])).toBeNull()
    expect(eventOrderIssue([second.value, first.value])).toMatchObject({ code: "seq" })

    const moved = projectEvent(
      journalEvent({
        op: "moved",
        inboxID: null,
        inboxType: null,
        delivery: null,
        cursor: { kind: "barrier", event: "session.moved" },
        event: {
          type: "session.observation.journal",
          sessionID: "ses_watchdog64_test",
          seq: 10,
          eventID: "evt_moved_10",
          op: "moved",
          inboxID: null,
          inboxType: null,
          delivery: null,
        },
      }),
    )
    expect(moved.ok).toBe(true)
    if (moved.ok) expect(eventOrderIssue([first.value, moved.value])).toBeNull()
  })

  test("detects sentinels in nested values but not in absent payloads", () => {
    expect(containsSentinel({ a: [{ b: SENTINEL }] }, SENTINEL)).toBe(true)
    expect(containsSentinel({ a: [{ b: "safe" }] }, SENTINEL)).toBe(false)
    expect(containsSentinel({ a: 1 }, "")).toBe(false)
  })
})

describe("RPC path and probe log", () => {
  test("builds a location-scoped RPC URL", () => {
    const url = probeRpcUrl("http://127.0.0.1:1234", "session-peers.watchdog-64.probe.v1", "hello", "/tmp/a b")
    expect(url.pathname).toBe("/api/rpc/session-peers.watchdog-64.probe.v1/hello")
    expect(url.searchParams.get("location[directory]")).toBe("/tmp/a b")
    expect(probeRpcUrl("http://127.0.0.1:1/", "x", "y", "/z").pathname).toBe("/api/rpc/x/y")
  })

  test("parses only bounded lifecycle lines", () => {
    const entries = parseProbeLog(
      [
        JSON.stringify({ at: 1, kind: "setup", pluginID: "p1", directory: "/a", version: "v" }),
        JSON.stringify({ at: 2, kind: "observe-open", pluginID: "p1", directory: "/a", snapshot: { available: true } }),
        JSON.stringify({ at: 3, kind: "cleanup", pluginID: "p1", directory: "/a", observations: 2 }),
        "not json",
        JSON.stringify({ at: 4 }),
      ].join("\n"),
    )
    expect(entries.map((entry) => entry.kind)).toEqual(["setup", "observe-open", "cleanup"])
    expect(entries[1]?.available).toBe(true)
    expect(entries[2]?.observations).toBe(2)
    expect(parseProbeLogEntry({ at: 1, kind: "setup", error: { tag: "E", reason: SENTINEL } })?.detail ?? "").toContain(
      "E",
    )
  })
})

describe("check ledger", () => {
  test("records every comparison without throwing", () => {
    const checks = new Checks()
    expect(checks.equal("same", { a: 1 }, { a: 1 })).toBe(true)
    expect(checks.equal("different", 1, 2)).toBe(false)
    expect(checks.add("ok", true)).toBe(true)
    expect(checks.failed.map((entry) => entry.name)).toEqual(["different"])
  })
})

describe("version preflight environment", () => {
  test("drops host configuration and provider credentials", () => {
    const env = versionEnvironment({
      PATH: "/usr/bin",
      LANG: "en_US.UTF-8",
      LC_ALL: "en_US.UTF-8",
      TZ: "UTC",
      OPENCODE_CONFIG: "/live/config.json",
      OPENCODE_SERVER_PASSWORD: "live-password",
      ANTHROPIC_API_KEY: "secret",
      OPENAI_API_KEY: "secret",
    })
    expect(Object.keys(env).sort()).toEqual(["LANG", "LC_ALL", "PATH", "TZ"].sort())
    expect(JSON.stringify(env)).not.toContain("secret")
    expect(JSON.stringify(env)).not.toContain("live-password")
    expect(JSON.stringify(env)).not.toContain("OPENCODE")
  })
})

const stopFacts = (stopped: boolean, portClosed: boolean, observed = "test"): StopFacts => ({
  stopped,
  portClosed,
  observed,
})

describe("stop ledger", () => {
  test("a failed stop stays tracked and blocks the next phase", async () => {
    const calls: string[] = []
    const ledger = new InstanceLedger<{ id: string }>(async (handle) => {
      calls.push(handle.id)
      return stopFacts(false, true, "still alive")
    })
    const phaseOne = { id: "phase-1" }
    ledger.add("phase-1", phaseOne)
    const stopped = await ledger.stop(phaseOne)
    expect(stopped.confirmed).toBe(false)
    let phaseTwoStarted = false
    if (stopped.confirmed) phaseTwoStarted = true
    expect(phaseTwoStarted).toBe(false)
    expect(ledger.unconfirmed.map((record) => record.handle.id)).toEqual(["phase-1"])
    expect(calls).toEqual(["phase-1"])
  })

  test("a failed phase stop throws before the next phase can start", async () => {
    const ledger = new InstanceLedger<{ id: string }>(async () => stopFacts(false, true, "still alive"))
    const handle = { id: "phase-1" }
    ledger.add("phase-1", handle)
    let phaseTwoStarted = false
    let failed = false
    try {
      await stopOrThrow(ledger, handle, "phase-1")
      phaseTwoStarted = true
    } catch (error) {
      failed = true
      expect(error instanceof Error ? error.message : "").toContain("did not stop")
    }
    expect(failed).toBe(true)
    expect(phaseTwoStarted).toBe(false)
    expect(ledger.unconfirmed.map((record) => record.handle.id)).toEqual(["phase-1"])
  })

  test("a stop throw is unconfirmed and never marks the handle clean", async () => {
    const ledger = new InstanceLedger<{ id: string }>(async () => {
      throw new Error("stop boom")
    })
    const handle = { id: "phase-1" }
    ledger.add("phase-1", handle)
    const stopped = await ledger.stop(handle)
    expect(stopped).toMatchObject({ confirmed: false, tracked: true })
    expect(stopped.facts.observed).toContain("boom")
    expect(ledger.unconfirmed.map((record) => record.handle.id)).toEqual(["phase-1"])
  })

  test("a live port is not a confirmed stop", async () => {
    const ledger = new InstanceLedger<{ id: string }>(async () => stopFacts(true, false, "port open"))
    const handle = { id: "phase-1" }
    ledger.add("phase-1", handle)
    expect((await ledger.stop(handle)).confirmed).toBe(false)
    expect(ledger.unconfirmed).toHaveLength(1)
  })

  test("an untracked handle is refused without calling stop", async () => {
    const calls: string[] = []
    const ledger = new InstanceLedger<{ id: string }>(async (handle) => {
      calls.push(handle.id)
      return stopFacts(true, true)
    })
    const result = await ledger.stop({ id: "not-started-by-this-run" })
    expect(result).toMatchObject({ confirmed: false, tracked: false })
    expect(calls).toEqual([])
    expect(ledger.records).toHaveLength(0)
  })

  test("the final cleanup retries only tracked, unconfirmed handles", async () => {
    let attempts = 0
    const ledger = new InstanceLedger<{ id: string }>(async () => {
      attempts++
      return attempts === 1 ? stopFacts(false, true, "alive") : stopFacts(true, true, "gone")
    })
    const handle = { id: "phase-1" }
    ledger.add("phase-1", handle)
    expect((await ledger.stop(handle)).confirmed).toBe(false)
    const final = await ledger.stopUnconfirmed()
    expect(final.confirmed).toBe(true)
    expect(attempts).toBe(2)
    expect(ledger.unconfirmed).toHaveLength(0)
  })

  test("a confirmed handle is not stopped twice", async () => {
    let calls = 0
    const ledger = new InstanceLedger<{ id: string }>(async () => {
      calls++
      return stopFacts(true, true)
    })
    const handle = { id: "phase-1" }
    ledger.add("phase-1", handle)
    expect((await ledger.stop(handle)).confirmed).toBe(true)
    expect((await ledger.stop(handle)).confirmed).toBe(true)
    expect(calls).toBe(1)
  })
})

describe("verified coverage", () => {
  const claims: readonly CoverageClaim[] = [
    { name: "core claim", group: "core", prefixes: ["core."], requires: ["core.required"] },
    { name: "journal claim", group: "journal", prefixes: ["journal."] },
    { name: "isolation claim", group: "isolation", prefixes: ["iso."], requires: ["iso.required"] },
  ]

  test("requires a completed group, no failed prefix and all required checks", () => {
    const green = [
      { name: "core.required", ok: true },
      { name: "iso.required", ok: true },
    ]
    expect(verifiedCoverage(claims, new Set(["core", "isolation"]), green)).toEqual([
      "core claim",
      "isolation claim",
    ])
    expect(verifiedCoverage(claims, new Set(["isolation"]), green)).toEqual(["isolation claim"])
    expect(
      verifiedCoverage(claims, new Set(["core", "isolation"]), [...green, { name: "core.other", ok: false }]),
    ).toEqual(["isolation claim"])
    expect(verifiedCoverage(claims, new Set(["core", "isolation"]), [{ name: "iso.required", ok: true }])).toEqual([
      "isolation claim",
    ])
  })
})

describe("probe plugin per-location identity", () => {
  test("two setups keep independent hello and cleanup identities", async () => {
    const logPath = join(scratchDir, "two-setup.jsonl")
    rmSync(logPath, { force: true })
    const previous = process.env[PROBE_LOG_ENV]
    process.env[PROBE_LOG_ENV] = logPath
    try {
      interface Registration {
        readonly directory: string
        readonly handlers: Readonly<Record<string, (input: unknown) => Promise<unknown>>>
      }
      const registrations: Registration[] = []
      const emptyEvents = (): AsyncIterable<unknown> => ({
        async *[Symbol.asyncIterator]() {},
      })
      const context = (directory: string) => ({
        app: { version: WATCH64_ARTIFACT.version, channel: WATCH64_ARTIFACT.channel },
        location: { directory },
        session: {
          observe: async () => ({ snapshot: {}, events: emptyEvents(), close: async () => undefined }),
        },
        rpc: {
          register: async (_definition: unknown, handlers: Registration["handlers"]) => {
            registrations.push({ directory, handlers })
            return {}
          },
        },
      })
      const cleanupA = await probePlugin.setup(context("/tmp/probe-a"))
      const cleanupB = await probePlugin.setup(context("/tmp/probe-b"))
      expect(registrations.map((registration) => registration.directory)).toEqual([
        "/tmp/probe-a",
        "/tmp/probe-b",
      ])
      const helloA = projectHello(await registrations[0]!.handlers["hello"]!({}))
      const helloB = projectHello(await registrations[1]!.handlers["hello"]!({}))
      expect(helloA.ok).toBe(true)
      expect(helloB.ok).toBe(true)
      if (!helloA.ok || !helloB.ok) return
      expect(helloA.value.directory).toBe("/tmp/probe-a")
      expect(helloB.value.directory).toBe("/tmp/probe-b")
      expect(helloA.value.pluginID).not.toBe(helloB.value.pluginID)
      expect(helloA.value.version).toBe(WATCH64_ARTIFACT.version)
      expect(helloB.value.channel).toBe(WATCH64_ARTIFACT.channel)

      await cleanupA()
      const afterA = parseProbeLog(readFileSync(logPath, "utf8"))
      expect(afterA.find((entry) => entry.kind === "cleanup" && entry.pluginID === helloA.value.pluginID)?.directory).toBe(
        "/tmp/probe-a",
      )
      await cleanupB()
      const afterB = parseProbeLog(readFileSync(logPath, "utf8"))
      expect(afterB.find((entry) => entry.kind === "cleanup" && entry.pluginID === helloB.value.pluginID)?.directory).toBe(
        "/tmp/probe-b",
      )
    } finally {
      if (previous === undefined) delete process.env[PROBE_LOG_ENV]
      else process.env[PROBE_LOG_ENV] = previous
      rmSync(logPath, { force: true })
    }
  })
})

describe("probe plugin read composition", () => {
  test("raw host event -> plugin drain -> registered read -> external projectRead", async () => {
    const logPath = join(scratchDir, "composition.jsonl")
    rmSync(logPath, { force: true })
    const previous = process.env[PROBE_LOG_ENV]
    process.env[PROBE_LOG_ENV] = logPath
    try {
      interface Registration {
        readonly handlers: Readonly<Record<string, (input: unknown) => Promise<unknown>>>
      }
      let registration: Registration | undefined
      const rawJournal = journalEvent()
      const rawTransition = {
        boot: "boot-a",
        incarnation: "incarnation-a",
        cursor: { kind: "transition", revision: 1 },
        event: {
          type: "session.renamed",
          id: "evt_renamed",
          data: { title: SENTINEL, sessionID: "ses_watchdog64_test" },
        },
      }
      const context = {
        app: { version: WATCH64_ARTIFACT.version, channel: WATCH64_ARTIFACT.channel },
        location: { directory: "/tmp/probe-composition" },
        session: {
          observe: async () => ({
            snapshot: availableSnapshot(),
            events: (async function* () {
              yield rawJournal
              yield rawTransition
            })(),
            close: async () => undefined,
          }),
        },
        rpc: {
          register: async (_definition: unknown, handlers: Registration["handlers"]) => {
            registration = { handlers }
            return {}
          },
        },
      }
      const cleanup = await probePlugin.setup(context)
      expect(registration).toBeDefined()
      if (registration === undefined) return
      const started = projectStart(
        await registration.handlers["start"]!({ sessionID: "ses_watchdog64_test", mode: "iterate" }),
      )
      expect(started.ok).toBe(true)
      if (!started.ok || !started.value.started) return
      let read: unknown
      let projected: ReturnType<typeof projectRead> | undefined
      for (let attempt = 0; attempt < 50; attempt++) {
        read = await registration.handlers["read"]!({
          observationID: started.value.observationID,
          after: 0,
        })
        projected = projectRead(read)
        if (projected.ok && projected.value.events.length >= 2) break
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      expect(projected === undefined ? "no read" : projected.ok ? null : projected.issue.detail).toBeNull()
      if (projected === undefined || !projected.ok) return
      expect(projected.value.events).toHaveLength(2)
      expect(projected.value.events[0]?.journal?.op).toBe("enqueue")
      expect(projected.value.events[1]?.type).toBe("session.renamed")
      expect(projected.value.events[1]?.journal).toBeNull()
      expect(containsSentinel(read, SENTINEL)).toBe(false)
      await registration.handlers["close"]!({ observationID: started.value.observationID })
      await cleanup()
    } finally {
      if (previous === undefined) delete process.env[PROBE_LOG_ENV]
      else process.env[PROBE_LOG_ENV] = previous
      rmSync(logPath, { force: true })
    }
  })
})

describe("probe plugin static boundary", () => {
  test("the in-host plugin never opens the DB and never prompts", () => {
    const source = readFileSync(join(import.meta.dir, "..", "scripts", "research", "watchdog", "64", "probe-plugin", "index.ts"), "utf8")
    expect(source).not.toContain("bun:sqlite")
    expect(source).not.toContain("new Database")
    expect(source).not.toContain(".prompt(")
    expect(source).toContain("ctx.session.observe")
  })

  test("the harness only admits a non-resuming input in the journal group", () => {
    const core = readFileSync(
      join(import.meta.dir, "..", "scripts", "research", "watchdog", "64", "scenarios-core.ts"),
      "utf8",
    )
    const journal = readFileSync(
      join(import.meta.dir, "..", "scripts", "research", "watchdog", "64", "scenarios-journal.ts"),
      "utf8",
    )
    expect(journal).toContain("resume: false")
    expect(core).not.toContain("resume: true")
    expect(journal).not.toContain("resume: true")
    const runner = readFileSync(
      join(import.meta.dir, "..", "scripts", "research", "watchdog", "64", "run-probe.ts"),
      "utf8",
    )
    expect(runner).toContain("WATCH64_PROBE_CONFIRM")
    expect(runner).toContain("confirmationIssue(process.env)")
  })

  test("the core move scenario keeps its source placement and never admits a user prompt", () => {
    const core = readFileSync(
      join(import.meta.dir, "..", "scripts", "research", "watchdog", "64", "scenarios-core.ts"),
      "utf8",
    )
    const support = readFileSync(
      join(import.meta.dir, "..", "scripts", "research", "watchdog", "64", "scenario-support.ts"),
      "utf8",
    )
    expect(core).not.toContain("removeDirectory")
    expect(core).not.toContain("rmSync")
    expect(support).not.toContain("removeDirectory")
    expect(core).not.toContain(".prompt(")
    expect(core).toContain("ctx.api.move(created.id, ctx.projectB)")
    expect(core).toContain("move.controlEnqueue")
    expect(core).toContain("move.controlDeliver")
    expect(movePayload("/tmp/project-b")).toEqual({ directory: "/tmp/project-b" })

    const typed = readFileSync(
      join(import.meta.dir, "..", "scripts", "research", "watchdog", "64", "scenarios-typed.ts"),
      "utf8",
    )
    expect(typed).not.toContain(".prompt(")
    expect(typed).not.toContain("api.prompt")
    expect(typed).not.toContain("api.generate")
    expect(typed).not.toContain("api.interrupt")
  })

  test("the journal metadata allowlist has no payload-shaped column", () => {
    const forbidden = ["payload", "text", "content", "data", "prompt", "answer", "error", "goal"]
    for (const column of JOURNAL_COLUMNS) expect(forbidden).not.toContain(column)
  })
})
