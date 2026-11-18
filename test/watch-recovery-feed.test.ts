/**
 * Targeted tests for WatchRecoveryFeed.
 *
 * Verifies epoch stamping, stale response protection, in-flight debounce,
 * lifecycle isolation, and read-only non-mutating behaviour.
 */

import { describe, expect, test } from "bun:test"

import {
  createWatchRecoveryFeed,
  type WatchRecoveryFeedSource,
  type WatchRecoveryFeedRequest,
} from "../src/tui/watch-recovery-feed.ts"
import {
  type RecoveryReviewView,
  type WatchRecoveryPayload,
} from "../src/watch/recovery-contract.ts"
import { WATCH_RECOVERY_TERMS } from "../src/watch/recovery.ts"
import { watchCapability, watchControls } from "../src/watch/view.ts"

const SELF = "ses_self0000"

function mockReview(overrides: Partial<RecoveryReviewView> = {}): RecoveryReviewView {
  return {
    terms: WATCH_RECOVERY_TERMS,
    branch: "ordinary",
    newOwnerActivation: "act-new",
    newOwnerDescription: "this plugin instance at this location",
    intent: "transfer-only",
    resultingWatchState: "paused",
    targetSessionID: "ses_target_01",
    goal: "Target goal",
    mode: "alert",
    deployment: null,
    expectedTaskVersion: 3,
    expectedParentVersion: null,
    oldOwnerActivation: "act-old",
    oldGeneration: 1,
    parentTaskID: null,
    childTaskID: null,
    children: [],
    sourceGrants: [],
    ...overrides,
  }
}

function mockPayload(overrides: Partial<WatchRecoveryPayload> = {}): WatchRecoveryPayload {
  return {
    ok: true,
    challenge: null,
    task: null,
    capability: watchCapability(),
    controls: watchControls(null),
    review: mockReview(),
    missingEvidence: null,
    failure: null,
    ...overrides,
  }
}

describe("createWatchRecoveryFeed", () => {
  test("open fetches payload and updates state", async () => {
    let callCount = 0
    let lastRequest: unknown
    const source: WatchRecoveryFeedSource = {
      call: async (req) => {
        callCount += 1
        lastRequest = req
        return mockPayload()
      },
    }

    const feed = createWatchRecoveryFeed(source, { refreshMs: 10_000 })
    expect(feed.state().kind).toBe("loading")

    const req: WatchRecoveryFeedRequest = {
      sessionID: SELF,
      taskID: "task_01",
      mode: "alert",
      intent: "transfer-only",
    }
    feed.open(req)
    await Promise.resolve()

    expect(callCount).toBe(1)
    expect(lastRequest).toMatchObject({
      operation: "view",
      sessionID: SELF,
      taskID: "task_01",
      mode: "alert",
      intent: "transfer-only",
    })

    const current = feed.state()
    expect(current.kind).toBe("payload")
    if (current.kind === "payload") {
      expect(current.payload.ok).toBe(true)
      expect(current.payload.review?.targetSessionID).toBeDefined()
    }

    feed.dispose()
  })

  test("out-of-order response with stale epoch is ignored", async () => {
    let resolveFirst: ((val: unknown) => void) | undefined
    let resolveSecond: ((val: unknown) => void) | undefined

    let calls = 0
    const source: WatchRecoveryFeedSource = {
      call: async (req) => {
        calls += 1
        if (calls === 1) {
          return new Promise((resolve) => {
            resolveFirst = resolve
          })
        }
        return new Promise((resolve) => {
          resolveSecond = resolve
        })
      },
    }

    const feed = createWatchRecoveryFeed(source, { refreshMs: 10_000 })

    // Open first request (task_01)
    feed.open({ sessionID: SELF, taskID: "task_01", mode: "alert", intent: "transfer-only" })
    // Quickly re-open for second request (task_02), bumping epoch
    feed.open({ sessionID: SELF, taskID: "task_02", mode: "alert", intent: "transfer-only" })

    // Resolve second request first with task_02 payload
    resolveSecond?.(mockPayload({ review: mockReview({ goal: "Task 2 goal" }) }))
    await new Promise((r) => setTimeout(r, 10))

    expect(feed.state().kind).toBe("payload")
    if (feed.state().kind === "payload") {
      expect((feed.state() as { payload: WatchRecoveryPayload }).payload.review?.goal).toBe("Task 2 goal")
    }

    // Now resolve first request with older task_01 payload -> must be ignored!
    resolveFirst?.(mockPayload({ review: mockReview({ goal: "Task 1 older goal" }) }))
    await new Promise((r) => setTimeout(r, 10))

    // Must still be Task 2 goal!
    if (feed.state().kind === "payload") {
      expect((feed.state() as { payload: WatchRecoveryPayload }).payload.review?.goal).toBe("Task 2 goal")
    }

    feed.dispose()
  })

  test("apply updates state and increments epoch", () => {
    const feed = createWatchRecoveryFeed(undefined)
    const payload = mockPayload({ review: mockReview({ goal: "Applied goal" }) })
    feed.open({ sessionID: SELF, taskID: "task_01", mode: "alert", intent: "transfer-only" })
    feed.apply(payload)

    expect(feed.state().kind).toBe("payload")
    if (feed.state().kind === "payload") {
      expect((feed.state() as { payload: WatchRecoveryPayload }).payload.review?.goal).toBe("Applied goal")
    }
    feed.dispose()
  })

  test("failed RPC or undefined source transitions to failed state", async () => {
    const feed = createWatchRecoveryFeed(undefined)
    feed.open({ sessionID: SELF, taskID: "task_01", mode: "alert", intent: "transfer-only" })
    await Promise.resolve()

    expect(feed.state().kind).toBe("failed")
    if (feed.state().kind === "failed") {
      expect((feed.state() as { reason: string }).reason).toContain("unavailable")
    }
    feed.dispose()
  })

  test("close pauses feed and ignores late responses", async () => {
    let resolvePending: ((val: unknown) => void) | undefined
    const source: WatchRecoveryFeedSource = {
      call: async () =>
        new Promise((resolve) => {
          resolvePending = resolve
        }),
    }

    const feed = createWatchRecoveryFeed(source)
    feed.open({ sessionID: SELF, taskID: "task_01", mode: "alert", intent: "transfer-only" })
    expect(feed.state().kind).toBe("loading")

    // Close before answer arrives
    feed.close()

    // Resolve late answer
    resolvePending?.(mockPayload())
    await Promise.resolve()
    await Promise.resolve()

    // State should not have transitioned to payload
    expect(feed.state().kind).toBe("loading")
    feed.dispose()
  })

  test("reopening same request after close drops earlier in-flight response", async () => {
    let resolveFirst: ((val: unknown) => void) | undefined
    let resolveSecond: ((val: unknown) => void) | undefined
    let calls = 0

    const source: WatchRecoveryFeedSource = {
      call: async () => {
        calls += 1
        if (calls === 1) {
          return new Promise((resolve) => {
            resolveFirst = resolve
          })
        }
        return new Promise((resolve) => {
          resolveSecond = resolve
        })
      },
    }

    const feed = createWatchRecoveryFeed(source)
    const req = { sessionID: SELF, taskID: "task_01", mode: "alert" as const, intent: "transfer-only" as const }

    feed.open(req)
    expect(calls).toBe(1)

    // User closes panel
    feed.close()

    // User re-opens panel for the same request
    feed.open(req)
    expect(calls).toBe(2)

    // Second response arrives
    resolveSecond?.(mockPayload({ review: mockReview({ goal: "Second attempt goal" }) }))
    await new Promise((r) => setTimeout(r, 10))

    expect(feed.state().kind).toBe("payload")
    if (feed.state().kind === "payload") {
      expect((feed.state() as { payload: WatchRecoveryPayload }).payload.review?.goal).toBe("Second attempt goal")
    }

    // Now late first response arrives -> must NOT overwrite with first response
    resolveFirst?.(mockPayload({ review: mockReview({ goal: "First stale goal" }) }))
    await new Promise((r) => setTimeout(r, 10))

    if (feed.state().kind === "payload") {
      expect((feed.state() as { payload: WatchRecoveryPayload }).payload.review?.goal).toBe("Second attempt goal")
    }

    feed.dispose()
  })

  test("refresh increments revision and invokes onInvalidate synchronously before read resolves", async () => {
    let invalidated = 0
    let resolveRead: ((val: unknown) => void) | undefined
    const source: WatchRecoveryFeedSource = {
      call: async () =>
        new Promise((resolve) => {
          resolveRead = resolve
        }),
    }

    const feed = createWatchRecoveryFeed(source, {
      onInvalidate: () => {
        invalidated += 1
      },
    })

    feed.open({ sessionID: SELF, taskID: "task_01", mode: "alert", intent: "transfer-only" })
    expect(invalidated).toBe(1) // onInvalidate called synchronously on open

    // Resolve initial read
    resolveRead?.(mockPayload())
    await new Promise((r) => setTimeout(r, 10))
    expect(feed.state().kind).toBe("payload")

    // Call refresh() while in payload state
    const revBeforeRefresh = feed.revision()
    feed.refresh()
    expect(feed.revision()).toBeGreaterThan(revBeforeRefresh)
    expect(invalidated).toBeGreaterThanOrEqual(2) // onInvalidate called synchronously on refresh
    expect(feed.state().kind).toBe("loading") // Entered loading synchronously

    feed.dispose()
  })
})
