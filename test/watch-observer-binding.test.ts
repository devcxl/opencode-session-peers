/**
 * A late sample from an old owner/generation must not write facts or resolve
 * alerts after the task binding changed during an await.
 */

import { describe, expect, test } from "bun:test"

import type { WatchTaskRecord } from "../src/domain/watch.ts"
import type { WatchConfig } from "../src/config.ts"
import type { AskRecord, ReplyRecord, SessionID } from "../src/domain/types.ts"
import type { EventSource, HostEvent } from "../src/host/events.ts"
import type { PermissionLookup } from "../src/host/permission.ts"
import type { Scheduler } from "../src/host/scheduler.ts"
import type { SessionLookup, SessionRecord } from "../src/host/session.ts"
import type { RecordStore } from "../src/host/storage.ts"
import { createWatchObserver } from "../src/watch/observe.ts"
import type { WatchApplication } from "../src/watch/service.ts"

const TARGET = "ses_target" as SessionID
const DIRECTORY = "/tmp/opencode/observer-binding"

function task(overrides: Partial<WatchTaskRecord> = {}): WatchTaskRecord {
  return {
    taskID: "task-1",
    initiatorSessionID: TARGET,
    targetSessionID: TARGET,
    goal: "stay bound",
    mode: "alert",
    watchState: "active",
    taskState: "in-progress",
    version: 1,
    generation: 1,
    attemptsUsed: 0,
    ownerActivation: "act-old",
    reportedWaits: [],
    createdAt: 1_000,
    updatedAt: 1_000,
    ...overrides,
  }
}

function emptyStore<T>(): RecordStore<T> {
  return {
    read: async () => undefined,
    write: async () => {},
    remove: async () => {},
    list: async () => [],
  }
}

function config(): WatchConfig {
  return {
    idleMs: 2_000,
    runningSilentMs: 10_000,
    waitOverdueMs: 60_000,
    tickMs: 1_000,
    correctionObservationMs: 300_000,
    correctionWindowMs: 1_200_000,
  }
}

describe("observer binding", () => {
  test("a failed sample after the task changed generation does not resolve the new binding's alerts", async () => {
    let current = task()
    const resolved: string[] = []
    const store = {
      liveTasks: () => [current],
      upsertAlert: () => ({ alert: {} as never, created: false, escalated: false }),
      resolveAlert: (input: { readonly taskId: string; readonly dedupeKey: string }) => {
        resolved.push(input.dedupeKey)
        return false
      },
    } as unknown as WatchApplication

    let tick: (() => void | Promise<void>) | undefined
    const scheduler: Scheduler = {
      now: () => 5_000,
      every: (_intervalMs, callback) => {
        tick = callback
        return { dispose() {} }
      },
    }

    let sessionCalls = 0
    let rejectSecond!: (error: Error) => void
    const second = new Promise<SessionRecord>((_resolve, reject) => {
      rejectSecond = reject
    })
    const sessions = {
      async get(): Promise<SessionRecord> {
        sessionCalls += 1
        if (sessionCalls === 1) {
          return { id: TARGET, directory: DIRECTORY, projectID: "proj" }
        }
        return second
      },
      prompt: async () => {},
      toolCalls: async () => [],
    } as unknown as SessionLookup
    const permissions: PermissionLookup = { list: async () => [] }
    const events: EventSource = {
      subscribe: ({ signal }) =>
        (async function* (): AsyncIterable<HostEvent> {
          await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }))
        })(),
    }

    const observer = createWatchObserver({
      config: config(),
      directory: DIRECTORY,
      sessions,
      permissions,
      events,
      scheduler,
      store,
      asks: emptyStore<AskRecord>(),
      replies: emptyStore<ReplyRecord>(),
      warn: () => {},
    })
    try {
      observer.start()
      expect(tick).toBeDefined()
      const running = Promise.resolve(tick?.())
      while (sessionCalls < 2) await new Promise((resolve) => setTimeout(resolve, 1))

      // Transfer/reload commits a new owner + generation while the old sample
      // is still waiting for its session lookup.
      current = task({ version: 2, generation: 2, ownerActivation: "act-new" })
      rejectSecond(new Error("Session.NotFoundError"))
      await running
      await observer.settleTask("task-1")

      expect(resolved).toEqual([])
    } finally {
      observer.dispose()
    }
  })
})
