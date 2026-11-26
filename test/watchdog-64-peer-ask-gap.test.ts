/**
 * Offline research probe: a reply record does not prove the peer waiter exited.
 *
 * These tests use the real `waitForReply` and the real
 * `collectRecoveryEvidence`, but only a shared in-memory store and a synthetic
 * idle snapshot. No host, server, model, credential or production tuple is
 * involved. The first reply read belongs to the waiter and is held by a
 * Deferred; the collector's own two reply reads must still see the legal reply.
 */

import { describe, expect, test } from "bun:test"

import { waitForReply } from "../src/ask/handshake.ts"
import type { AskRecord, ReplyRecord } from "../src/domain/types.ts"
import type { SessionObservationAvailable } from "../src/host/observation.ts"
import type { RecordStore, StoredRecord } from "../src/host/storage.ts"
import {
  collectRecoveryEvidence,
  type RecoveryEvidenceSource,
} from "../src/watch/recovery-evidence.ts"

const SESSION = "ses_w10_peer_ask"
const PEER = "ses_w10_peer"
const ASK_ID = "ask_w10_peer"
const DIRECTORY = "/tmp/opencode/peer-ask-gap-synthetic"
const EXPIRES_AT = Date.now() + 60_000

interface Deferred {
  readonly promise: Promise<void>
  release(): void
}

function deferred(): Deferred {
  let release!: () => void
  const promise = new Promise<void>((resolve) => {
    release = resolve
  })
  return { promise, release }
}

function snapshot(observedAt = 1_000): SessionObservationAvailable {
  return {
    kind: "available",
    contractVersion: 1,
    boot: "boot-1",
    incarnation: "inc-1",
    observedAt,
    location: { directory: DIRECTORY },
    sessionID: SESSION,
    execution: {
      state: "idle",
      claimed: false,
      lastBusyAt: 900,
      lastIdleAt: 950,
      outcome: "succeeded",
    },
    forms: [],
    retry: null,
    inbox: { cursor: 3, ordinal: 2, items: [] },
    cursor: { revision: 5, inbox: 3 },
    coverage: { execution: "exact", forms: "exact", retry: "exact", inbox: "exact" },
  }
}

function ask(expiresAt = EXPIRES_AT): StoredRecord<AskRecord> {
  return {
    id: ASK_ID,
    value: {
      askID: ASK_ID,
      askerSessionID: SESSION,
      askerInstanceID: "instance-w10",
      askerTitle: "asker",
      targetSessionID: PEER,
      question: "peer question",
      createdAt: 900,
      expiresAt,
    },
  }
}

function reply(overrides: Partial<ReplyRecord> = {}): ReplyRecord {
  return {
    askID: ASK_ID,
    fromSessionID: PEER,
    fromTitle: "peer",
    text: "answer",
    ...overrides,
  }
}

function staticAskStore(record: StoredRecord<AskRecord>): RecordStore<AskRecord> {
  return {
    async list() {
      return [record]
    },
    async read(id) {
      return id === record.id ? record.value : undefined
    },
    async write() {},
    async remove() {},
  }
}

function staticReplyStore(value: ReplyRecord | undefined): RecordStore<ReplyRecord> {
  return {
    async read(id) {
      return id === ASK_ID ? value : undefined
    },
    async write() {},
    async remove() {},
    async list() {
      return value === undefined ? [] : [{ id: ASK_ID, value }]
    },
  }
}

function source(
  asks: RecordStore<AskRecord>,
  replies: RecordStore<ReplyRecord>,
): RecoveryEvidenceSource {
  return {
    observation: {
      async read() {
        return snapshot()
      },
      diagnostics: () => ({
        pending: 0,
        active: 0,
        opens: 2,
        closes: 2,
        quarantined: null,
      }),
    },
    permissions: {
      async list() {
        return []
      },
    },
    asks,
    replies,
  }
}

describe("peer ask / recovery evidence gap", () => {
  test(
    "collector reports a replied/stable ask while the waiter's first reply read is still blocked",
    async () => {
      let held = false
      let reads = 0
      let current: ReplyRecord | undefined
      const firstReadStarted = deferred()
      const firstReadGate = deferred()
      const replies: RecordStore<ReplyRecord> = {
        async read(id) {
          reads += 1
          if (!held) {
            held = true
            firstReadStarted.release()
            // Hold only the waiter's own first read. The collector's later
            // reads are independent and must observe the written reply.
            await firstReadGate.promise
          }
          return id === ASK_ID ? current : undefined
        },
        async write(id, value) {
          if (id === ASK_ID) current = value
        },
        async remove(id) {
          if (id === ASK_ID) current = undefined
        },
        async list() {
          return current === undefined ? [] : [{ id: ASK_ID, value: current }]
        },
      }
      const sourceWithSharedReplies = source(staticAskStore(ask()), replies)

      let waiterSettled = false
      const controller = new AbortController()
      const waiter = waitForReply({
        replies,
        askID: ASK_ID,
        expiresAt: EXPIRES_AT,
        pollMs: 20,
        signal: controller.signal,
      }).then((result) => {
        waiterSettled = true
        return result
      })

      try {
        await firstReadStarted.promise
        expect(reads).toBe(1)
        expect(waiterSettled).toBe(false)

        await replies.write(ASK_ID, reply())

        // All host evidence is deliberately synthetic stable/idle. The collector
        // sees the legal reply on both of its own reply reads and treats the ask
        // as replied. If it ever required proof that the waiter exited, this
        // stable result would fail.
        const evidence = await collectRecoveryEvidence(sourceWithSharedReplies, SESSION, {
          now: () => 1_100,
          timeoutMs: 1_000,
        })
        expect(evidence).toMatchObject({
          kind: "stable",
          sessionID: SESSION,
          directory: DIRECTORY,
        })
        expect(reads).toBe(3)
        expect(waiterSettled).toBe(false)
      } finally {
        controller.abort()
        firstReadGate.release()
      }

      const result = await waiter
      expect(result).toEqual({ kind: "replied", reply: reply() })
      expect(waiterSettled).toBe(true)
    },
    5_000,
  )

  test("an expired ask with no reply stays ask-pending", async () => {
    const result = await collectRecoveryEvidence(
      source(staticAskStore(ask(500)), staticReplyStore(undefined)),
      SESSION,
      { now: () => 1_100 },
    )
    expect(result).toMatchObject({ kind: "missing", reason: "ask-pending" })
  })

  test("a reply with a wrong identity is ask-unknown", async () => {
    const result = await collectRecoveryEvidence(
      source(staticAskStore(ask()), staticReplyStore(reply({ fromSessionID: "ses_wrong_peer" }))),
      SESSION,
      { now: () => 1_100 },
    )
    expect(result).toMatchObject({ kind: "missing", reason: "ask-unknown" })
  })
})
