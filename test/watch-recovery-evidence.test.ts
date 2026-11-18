/**
 * Fresh recovery evidence: two host snapshots around two independent
 * permission/ask reads. These are typed facts, never a caller `trusted` flag.
 */

import { describe, expect, test } from "bun:test"

import type { AskRecord, ReplyRecord } from "../src/domain/types.ts"
import type {
  SessionObservationAvailable,
  SessionObservationEvidence,
  SessionObservationPort,
} from "../src/host/observation.ts"
import type { PermissionLookup, PermissionRequestRecord } from "../src/host/permission.ts"
import type { RecordStore, StoredRecord } from "../src/host/storage.ts"
import { collectRecoveryEvidence } from "../src/watch/recovery-evidence.ts"

const SESSION = "ses_evidence"

function snapshot(overrides: Partial<SessionObservationAvailable> = {}): SessionObservationAvailable {
  return {
    kind: "available",
    contractVersion: 1,
    boot: "boot-1",
    incarnation: "inc-1",
    observedAt: 1_000,
    location: { directory: "/tmp/project" },
    sessionID: SESSION,
    execution: { state: "idle", claimed: false, lastBusyAt: 900, lastIdleAt: 950, outcome: "succeeded" },
    forms: [],
    retry: null,
    inbox: { cursor: 3, ordinal: 2, items: [] },
    cursor: { revision: 5, inbox: 3 },
    coverage: { execution: "exact", forms: "exact", retry: "exact", inbox: "exact" },
    ...overrides,
  }
}

interface Harness {
  readonly source: {
    readonly observation: SessionObservationPort
    readonly permissions: PermissionLookup
    readonly asks: RecordStore<AskRecord>
    readonly replies: RecordStore<ReplyRecord>
  }
  readonly observations: SessionObservationEvidence[]
  readonly permissionRounds: Array<readonly PermissionRequestRecord[] | Error>
  readonly askRounds: Array<readonly StoredRecord<AskRecord>[] | Error>
  readonly replyReads: Map<string, ReplyRecord | Error>
  readonly calls: { observations: number; permissions: number; asks: number; replies: number }
}

function harness(options: {
  readonly observations?: readonly SessionObservationEvidence[]
  readonly permissions?: readonly (readonly PermissionRequestRecord[] | Error)[]
  readonly asks?: readonly (readonly StoredRecord<AskRecord>[] | Error)[]
  readonly replies?: ReadonlyMap<string, ReplyRecord | Error>
} = {}): Harness {
  const observations = [...(options.observations ?? [snapshot(), snapshot()])]
  const permissionRounds = [...(options.permissions ?? [[], []])]
  const askRounds = [...(options.asks ?? [[], []])]
  const replyReads = new Map(options.replies ?? [])
  const calls = { observations: 0, permissions: 0, asks: 0, replies: 0 }
  const observation: SessionObservationPort = {
    async read() {
      calls.observations += 1
      return observations.shift() ?? snapshot()
    },
    diagnostics: () => ({ pending: 0, active: 0, opens: calls.observations, closes: calls.observations, quarantined: null }),
  }
  const permissions: PermissionLookup = {
    async list() {
      calls.permissions += 1
      const next = permissionRounds.shift() ?? []
      if (next instanceof Error) throw next
      return next
    },
  }
  const asks: RecordStore<AskRecord> = {
    async list() {
      calls.asks += 1
      const next = askRounds.shift() ?? []
      if (next instanceof Error) throw next
      return next
    },
    async read() { return undefined },
    async write() {},
    async remove() {},
  }
  const replies: RecordStore<ReplyRecord> = {
    async read(id) {
      calls.replies += 1
      const value = replyReads.get(id)
      if (value instanceof Error) throw value
      return value
    },
    async list() { return [] },
    async write() {},
    async remove() {},
  }
  return { source: { observation, permissions, asks, replies }, observations, permissionRounds, askRounds, replyReads, calls }
}

const ask = (id: string): StoredRecord<AskRecord> => ({
  id,
  value: {
    askID: id,
    askerSessionID: SESSION,
    askerInstanceID: "instance-a",
    askerTitle: "asker",
    targetSessionID: "ses_peer",
    question: "question",
    createdAt: 900,
    expiresAt: 2_000,
  },
})

describe("recovery evidence", () => {
  test("stable evidence uses two snapshots and two independent permission/ask reads", async () => {
    const h = harness()
    const result = await collectRecoveryEvidence(h.source, SESSION, { now: () => 1_100 })
    expect(result).toMatchObject({
      kind: "stable",
      sessionID: SESSION,
      directory: "/tmp/project",
      boot: "boot-1",
      incarnation: "inc-1",
      revision: 5,
      inboxCursor: 3,
      inboxOrdinal: 2,
      contractVersion: 1,
    })
    expect(h.calls).toEqual({ observations: 2, permissions: 2, asks: 2, replies: 0 })
  })

  test("permission pending/unknown wins over an otherwise clear snapshot", async () => {
    const pending = harness({ permissions: [[], [{ id: "p1", action: "read", resources: [] }]] })
    expect(await collectRecoveryEvidence(pending.source, SESSION, { now: () => 1_100 })).toMatchObject({
      kind: "missing",
      reason: "permission-pending",
    })
    const unknown = harness({ permissions: [[], new Error("permission unavailable")] })
    expect(await collectRecoveryEvidence(unknown.source, SESSION, { now: () => 1_100 })).toMatchObject({
      kind: "missing",
      reason: "permission-unknown",
    })
  })

  test("ask pending/unknown and a changed ask set are refused", async () => {
    const pending = harness({ asks: [[ask("ask-1")], [ask("ask-1")]] })
    expect(await collectRecoveryEvidence(pending.source, SESSION, { now: () => 1_100 })).toMatchObject({
      kind: "missing",
      reason: "ask-pending",
    })
    const unknown = harness({
      asks: [[ask("ask-1")], [ask("ask-1")]],
      replies: new Map([["ask-1", new Error("reply read failed")]]),
    })
    expect(await collectRecoveryEvidence(unknown.source, SESSION, { now: () => 1_100 })).toMatchObject({
      kind: "missing",
      reason: "ask-unknown",
    })
    const changed = harness({ asks: [[ask("ask-1")], [ask("ask-2")]] })
    expect(await collectRecoveryEvidence(changed.source, SESSION, { now: () => 1_100 })).toMatchObject({
      kind: "missing",
      reason: "ask-set-changed",
    })
  })

  test("a replied ask is clear, while a same-revision form/retry/inbox change is refused", async () => {
    const replied = harness({
      asks: [[ask("ask-1")], [ask("ask-1")]],
      replies: new Map([["ask-1", {
        askID: "ask-1",
        fromSessionID: "ses_peer",
        fromTitle: "peer",
        text: "reply",
      }]]),
    })
    expect(await collectRecoveryEvidence(replied.source, SESSION, { now: () => 1_100 })).toMatchObject({
      kind: "stable",
    })

    const formChanged = harness({
      observations: [snapshot(), snapshot({ forms: [{ id: "form-1", sessionID: SESSION, status: "pending" }] })],
    })
    expect(await collectRecoveryEvidence(formChanged.source, SESSION, { now: () => 1_100 })).toMatchObject({
      kind: "missing",
      reason: "forms-pending",
    })
    const inboxChanged = harness({
      observations: [snapshot(), snapshot({ inbox: { cursor: 3, ordinal: 2, items: [{ id: "i1", type: "user", delivery: "queue" }] } })],
    })
    expect(await collectRecoveryEvidence(inboxChanged.source, SESSION, { now: () => 1_100 })).toMatchObject({
      kind: "missing",
      reason: "inbox-pending",
    })
    const retryChanged = harness({
      observations: [snapshot(), snapshot({ retry: { attempt: 1, at: 900, errorType: "provider" } })],
    })
    expect(await collectRecoveryEvidence(retryChanged.source, SESSION, { now: () => 1_100 })).toMatchObject({
      kind: "missing",
      reason: "retry-active",
    })
  })

  test("boot/incarnation/cursor/ordinal/location/time mismatches are missing facts", async () => {
    const cases: Array<[string, readonly SessionObservationEvidence[]]> = [
      ["boot", [snapshot(), snapshot({ boot: "boot-2" })]],
      ["incarnation", [snapshot(), snapshot({ incarnation: "inc-2" })]],
      ["cursor", [snapshot(), snapshot({ cursor: { revision: 6, inbox: 3 } })]],
      ["ordinal", [snapshot(), snapshot({ inbox: { cursor: 3, ordinal: 3, items: [] } })]],
      ["location", [snapshot(), snapshot({ location: { directory: "/tmp/other" } })]],
      ["future", [snapshot(), snapshot({ observedAt: 2_000 })]],
      ["backwards", [snapshot({ observedAt: 1_000 }), snapshot({ observedAt: 900 })]],
    ]
    for (const [name, observations] of cases) {
      const h = harness({ observations })
      const result = await collectRecoveryEvidence(h.source, SESSION, { now: () => 1_100 })
      expect(result, name).toMatchObject({ kind: "missing" })
    }
  })

  test("unavailable/unknown/live coverage/execution are refused", async () => {
    const unknown = harness({
      observations: [{ kind: "unknown", reason: "busy" }, { kind: "unknown", reason: "busy" }],
    })
    expect(await collectRecoveryEvidence(unknown.source, SESSION, { now: () => 1_100 })).toMatchObject({
      kind: "missing",
      reason: "snapshot-unknown",
    })
    const unavailable = harness({
      observations: [
        { kind: "unavailable", contractVersion: 1, boot: "b", incarnation: "i", observedAt: 1, reason: "unsupported" },
        { kind: "unavailable", contractVersion: 1, boot: "b", incarnation: "i", observedAt: 1, reason: "unsupported" },
      ],
    })
    expect(await collectRecoveryEvidence(unavailable.source, SESSION, { now: () => 1_100 })).toMatchObject({
      kind: "missing",
      reason: "snapshot-unavailable",
    })
    const live = harness({
      observations: [snapshot({ coverage: { execution: "exact", forms: "exact", retry: "exact", inbox: "live" } }), snapshot({ coverage: { execution: "exact", forms: "exact", retry: "exact", inbox: "live" } })],
    })
    expect(await collectRecoveryEvidence(live.source, SESSION, { now: () => 1_100 })).toMatchObject({
      kind: "missing",
      reason: "coverage-not-exact",
    })
    const running = harness({
      observations: [
        snapshot({ execution: { state: "running", claimed: true, lastBusyAt: 1_000, lastIdleAt: null, outcome: null } }),
        snapshot({ execution: { state: "running", claimed: true, lastBusyAt: 1_000, lastIdleAt: null, outcome: null } }),
      ],
    })
    expect(await collectRecoveryEvidence(running.source, SESSION, { now: () => 1_100 })).toMatchObject({
      kind: "missing",
      reason: "execution-not-idle",
    })
  })
})
