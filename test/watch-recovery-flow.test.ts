/**
 * Targeted tests for WatchRecoveryFlow.
 *
 * Verifies exact RPC inputs for view/prepare/confirm, nonce redaction,
 * challenge invalidation on version drift/close, terms digest verification,
 * debounce on in-flight requests, and zero auto-retry on failure.
 */

import { describe, expect, test } from "bun:test"

import {
  type RecoveryBranch,
  type RecoveryCascadeChildView,
  type RecoveryChallengeView,
  type RecoveryReviewView,
  type WatchRecoveryPayload,
} from "../src/watch/recovery-contract.ts"
import { WATCH_RECOVERY_TERMS } from "../src/watch/recovery.ts"
import {
  WATCH_DELEGATED_RECOVERY_TERMS,
  WATCH_PARENT_CASCADE_TERMS,
} from "../src/watch/delegation-recovery.ts"
import {
  createRecoveryFlow,
  matchCascadeChildren,
  matchSourceGrants,
  type RecoveryFlow,
  type WatchRecoveryCallRequest,
  type WatchRecoverySource,
} from "../src/tui/watch-recovery-flow.ts"
import { createWatchRecoveryFeed } from "../src/tui/watch-recovery-feed.ts"
import { watchCapability, watchControls } from "../src/watch/view.ts"
import type { TuiPort } from "../src/host/tui.ts"
import { RGBA } from "@opentui/core"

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

function mockChallenge(overrides: Partial<RecoveryChallengeView> = {}): RecoveryChallengeView {
  return {
    challenge: "secret-nonce-12345",
    branch: "ordinary",
    taskID: "task_01",
    expectedTaskVersion: 3,
    expectedParentVersion: null,
    oldOwnerActivation: "act-old",
    oldGeneration: 1,
    newOwnerActivation: "act-new",
    targetSessionID: "ses_target_01",
    directory: "/work/alpha",
    peerScope: "project-a",
    mode: "alert",
    intent: "transfer-only",
    deployment: null,
    parentTaskID: null,
    childTaskID: null,
    sourceGrantID: null,
    sourceGrantVersion: null,
    children: [],
    sourceGrants: [],
    termsDigest: "digest-terms-abc",
    reviewSummary: WATCH_RECOVERY_TERMS,
    expiresAt: 5_000,
    ...overrides,
  }
}

function mockChild(overrides: Partial<RecoveryCascadeChildView> = {}): RecoveryCascadeChildView {
  return {
    taskID: "task_child_01",
    targetSessionID: "ses_child_01",
    ownerActivation: "act-old",
    generation: 1,
    version: 3,
    watchState: "paused",
    taskState: "in-progress",
    stopClosedAt: 1_000,
    sourceGrantID: "grant_src_01",
    sourceGrantVersion: 2,
    sourceGrantState: "granted",
    derivedGrantID: "grant_der_01",
    derivedGrantVersion: 1,
    derivedGrantState: "granted",
    goal: null,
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

interface Harness {
  readonly flow: RecoveryFlow
  readonly feed: ReturnType<typeof createWatchRecoveryFeed>
  readonly calls: WatchRecoveryCallRequest[]
  readonly toasts: { message: string; variant?: string }[]
  readonly setOpen: (open: boolean) => void
  readonly setExpectedVersion: (v: number | undefined) => void
  readonly setExpectedParentVersion: (v: number | undefined) => void
  readonly setBranch: (branch: RecoveryBranch) => void
  readonly setReview: (r: RecoveryReviewView | null) => void
  readonly nextEpoch: () => void
  readonly setClock: (t: number) => void
  readonly dispose: () => void
}

function setupHarness(options: {
  readonly onCall?: (req: WatchRecoveryCallRequest) => Promise<unknown>
  readonly branch?: RecoveryBranch
  readonly taskID?: string
  readonly parentTaskID?: string
  readonly childTaskID?: string
  readonly expectedVersion?: number
  readonly expectedParentVersion?: number
  readonly review?: RecoveryReviewView | null
  readonly now?: () => number
} = {}): Harness {
  const calls: WatchRecoveryCallRequest[] = []
  const toasts: { message: string; variant?: string }[] = []

  let open = true
  let branch = options.branch ?? "ordinary"
  let taskID = options.taskID ?? "task_01"
  let parentTaskID = options.parentTaskID
  let childTaskID = options.childTaskID
  let expectedVersion: number | undefined = options.expectedVersion ?? 3
  let expectedParentVersion: number | undefined =
    options.expectedParentVersion !== undefined
      ? options.expectedParentVersion
      : branch === "child-rebind"
        ? 5
        : undefined
  const defaultSourceGrants =
    branch === "child-rebind"
      ? [
          {
            grantID: "grant_src_default",
            version: 1,
            targetSessionID: "ses_target_01",
            mode: "alert" as const,
          },
        ]
      : []

  let review: RecoveryReviewView | null =
    options.review !== undefined
      ? options.review
      : mockReview({
          branch,
          expectedTaskVersion: expectedVersion,
          expectedParentVersion: expectedParentVersion ?? null,
          parentTaskID: parentTaskID ?? (branch !== "ordinary" ? "task_parent_01" : null),
          childTaskID: childTaskID ?? (branch === "child-rebind" ? "task_child_01" : null),
          sourceGrants: defaultSourceGrants,
        })
  let epoch = 1
  let disposed = false
  let clockTime = 1_000

  const recoverySource: WatchRecoverySource = {
    call: async (req) => {
      calls.push(req)
      if (options.onCall) return options.onCall(req)
      if (req.operation === "prepare") {
        return mockPayload({
          challenge: mockChallenge({
            branch: req.branch ?? "ordinary",
            taskID:
              req.branch === "child-rebind"
                ? (req.childTaskID ?? "task_child_01")
                : req.branch === "parent-cascade"
                  ? (req.parentTaskID ?? "task_parent_01")
                  : (req.taskID ?? "task_01"),
            expectedTaskVersion: req.expectedVersion ?? 3,
            expectedParentVersion: req.expectedParentVersion ?? null,
            parentTaskID: req.parentTaskID ?? null,
            childTaskID: req.childTaskID ?? null,
            sourceGrantID: req.branch === "child-rebind" ? "grant_src_default" : null,
            sourceGrantVersion: req.branch === "child-rebind" ? 1 : null,
            sourceGrants: req.branch === "child-rebind" ? defaultSourceGrants : [],
            mode: req.mode,
            intent: req.intent,
            reviewSummary:
              req.branch === "child-rebind"
                ? WATCH_DELEGATED_RECOVERY_TERMS
                : req.branch === "parent-cascade"
                  ? WATCH_PARENT_CASCADE_TERMS
                  : WATCH_RECOVERY_TERMS,
          }),
        })
      }
      return mockPayload()
    },
  }

  const port: TuiPort = {
    palette: () => ({
      base: RGBA.fromHex("#cdd6f4"),
      muted: RGBA.fromHex("#7f849c"),
      error: RGBA.fromHex("#f38ba8"),
    }),
    roster: { read: async () => ({}), onChange: () => () => {} },
    watch: { read: async () => ({}), call: async () => ({}), onChange: () => () => {} },
    watchGrant: { call: async () => ({}) },
    setScope: async () => ({}),
    toast: (message, variant) => {
      toasts.push({ message, variant })
    },
    currentSession: () => ({ sessionID: SELF, directory: "/work/alpha" }),
    command: () => {},
    dialog: { show: () => {}, set: () => {} },
  }

  const feed = createWatchRecoveryFeed(recoverySource)
  feed.apply(mockPayload({ review: review ?? mockReview() }))

  const flow = createRecoveryFlow({
    port,
    recoverySource,
    feed,
    isDisposed: () => disposed,
    panel: () => ({
      sessionID: SELF,
      branch,
      taskID,
      parentTaskID,
      childTaskID,
      expectedVersion,
      expectedParentVersion,
      mode: "alert",
      intent: "transfer-only",
      open,
      review,
    }),
    epoch: () => epoch,
    now: () => (options.now ? options.now() : clockTime),
  })

  return {
    flow,
    feed,
    calls,
    toasts,
    setOpen: (val) => {
      open = val
    },
    setExpectedVersion: (v) => {
      expectedVersion = v
    },
    setExpectedParentVersion: (v) => {
      expectedParentVersion = v
    },
    setBranch: (b) => {
      branch = b
    },
    setReview: (r) => {
      review = r
      if (r !== null) feed.apply(mockPayload({ review: r }))
    },
    nextEpoch: () => {
      epoch += 1
    },
    setClock: (t) => {
      clockTime = t
    },
    dispose: () => {
      disposed = true
      feed.dispose()
      flow.clear()
    },
  }
}

describe("WatchRecoveryFlow prepare and confirm", () => {
  test("ordinary prepare sends exact fields and returns sanitized view with no challenge string", async () => {
    const h = setupHarness({ branch: "ordinary", taskID: "task_01", expectedVersion: 3 })
    const prepared = await h.flow.prepare()

    expect(prepared).toBeDefined()
    expect(prepared?.branch).toBe("ordinary")
    expect(prepared?.taskID).toBe("task_01")
    expect(prepared?.expectedTaskVersion).toBe(3)
    expect(prepared?.mode).toBe("alert")
    expect(prepared?.intent).toBe("transfer-only")
    expect(prepared?.termsDigest).toBe("digest-terms-abc")
    expect(prepared?.reviewSummary).toBe(WATCH_RECOVERY_TERMS)

    // Redaction check: challenge secret string is NOT in the prepared safe view
    expect((prepared as unknown as Record<string, unknown>)["challenge"]).toBeUndefined()
    expect(JSON.stringify(prepared)).not.toContain("secret-nonce-12345")

    // Exact RPC check
    expect(h.calls).toHaveLength(1)
    expect(h.calls[0]).toEqual({
      operation: "prepare",
      sessionID: SELF,
      branch: "ordinary",
      taskID: "task_01",
      expectedVersion: 3,
      mode: "alert",
      intent: "transfer-only",
    })

    h.dispose()
  })

  test("confirm sends only challenge, termsDigest and exact bound parameters", async () => {
    const h = setupHarness({ branch: "ordinary", taskID: "task_01", expectedVersion: 3 })
    await h.flow.prepare()

    expect(h.calls).toHaveLength(1)

    await h.flow.confirm()

    expect(h.calls).toHaveLength(2)
    const confirmReq = h.calls[1]!
    expect(confirmReq).toEqual({
      operation: "confirm",
      sessionID: SELF,
      branch: "ordinary",
      taskID: "task_01",
      expectedVersion: 3,
      mode: "alert",
      intent: "transfer-only",
      challenge: "secret-nonce-12345",
      termsDigest: "digest-terms-abc",
    })

    // Strict non-sending of forbidden fields
    const keys = Object.keys(confirmReq)
    expect(keys).not.toContain("children")
    expect(keys).not.toContain("sourceGrants")
    expect(keys).not.toContain("newOwner")
    expect(keys).not.toContain("newOwnerActivation")
    expect(keys).not.toContain("location")
    expect(keys).not.toContain("scope")
    expect(keys).not.toContain("generation")
    expect(keys).not.toContain("hostFence")
    expect(keys).not.toContain("confirm")

    expect(h.toasts.some((t) => t.variant === "success")).toBe(true)

    h.dispose()
  })

  test("child-rebind prepare sends parentTaskID, childTaskID, expectedParentVersion and rejects taskID", async () => {
    const h = setupHarness({
      branch: "child-rebind",
      parentTaskID: "task_parent",
      childTaskID: "task_child",
      expectedVersion: 2,
      expectedParentVersion: 5,
    })
    const prepared = await h.flow.prepare()

    expect(prepared).toBeDefined()
    expect(prepared?.branch).toBe("child-rebind")
    expect(prepared?.reviewSummary).toBe(WATCH_DELEGATED_RECOVERY_TERMS)

    expect(h.calls).toHaveLength(1)
    expect(h.calls[0]).toEqual({
      operation: "prepare",
      sessionID: SELF,
      branch: "child-rebind",
      parentTaskID: "task_parent",
      childTaskID: "task_child",
      expectedVersion: 2,
      expectedParentVersion: 5,
      mode: "alert",
      intent: "transfer-only",
    })
    expect((h.calls[0] as unknown as Record<string, unknown>)["taskID"]).toBeUndefined()

    h.dispose()
  })

  test("parent-cascade prepare sends parentTaskID and rejects childTaskID and taskID", async () => {
    const h = setupHarness({
      branch: "parent-cascade",
      parentTaskID: "task_parent_01",
      expectedVersion: 4,
    })
    const prepared = await h.flow.prepare()

    expect(prepared).toBeDefined()
    expect(prepared?.branch).toBe("parent-cascade")
    expect(prepared?.reviewSummary).toBe(WATCH_PARENT_CASCADE_TERMS)

    expect(h.calls).toHaveLength(1)
    expect(h.calls[0]).toEqual({
      operation: "prepare",
      sessionID: SELF,
      branch: "parent-cascade",
      parentTaskID: "task_parent_01",
      expectedVersion: 4,
      mode: "alert",
      intent: "transfer-only",
    })
    expect((h.calls[0] as unknown as Record<string, unknown>)["taskID"]).toBeUndefined()
    expect((h.calls[0] as unknown as Record<string, unknown>)["childTaskID"]).toBeUndefined()

    h.dispose()
  })

  test("version drift before confirm invalidates pending challenge", async () => {
    const h = setupHarness({ branch: "ordinary", taskID: "task_01", expectedVersion: 3 })
    await h.flow.prepare()
    expect(h.calls).toHaveLength(1)

    // Version advances from 3 to 4
    h.setExpectedVersion(4)

    // Confirm must fail closed and NOT send confirmation RPC
    await h.flow.confirm()

    expect(h.calls).toHaveLength(1) // Still only prepare!
    expect(h.toasts.some((t) => t.message.includes("version changed"))).toBe(true)

    h.dispose()
  })

  test("epoch advance or close clears challenge and drops late answers", async () => {
    const h = setupHarness({ branch: "ordinary", taskID: "task_01", expectedVersion: 3 })
    await h.flow.prepare()
    expect(h.calls).toHaveLength(1)

    // Dialog closes or epoch changes
    h.nextEpoch()

    // Confirm is refused
    await h.flow.confirm()
    expect(h.calls).toHaveLength(1)

    h.dispose()
  })

  test("confirm error toasts safe code, refreshes feed, and never auto-retries", async () => {
    let confirmAttempts = 0
    const h = setupHarness({
      branch: "ordinary",
      taskID: "task_01",
      expectedVersion: 3,
      onCall: async (req) => {
        if (req.operation === "prepare") {
          return mockPayload({
            challenge: mockChallenge({
              taskID: "task_01",
              expectedTaskVersion: 3,
              reviewSummary: WATCH_RECOVERY_TERMS,
            }),
          })
        }
        if (req.operation === "confirm") {
          confirmAttempts += 1
          return mockPayload({
            ok: false,
            failure: { code: "E_WATCH_STALE", reason: "task version has moved", detail: null },
          })
        }
        return mockPayload()
      },
    })

    await h.flow.prepare()
    await h.flow.confirm()

    expect(confirmAttempts).toBe(1) // Only one call, no automatic retry!
    expect(h.toasts.some((t) => t.message.includes("E_WATCH_STALE"))).toBe(true)

    // A second confirm call has nothing pending and does nothing
    await h.flow.confirm()
    expect(confirmAttempts).toBe(1)

    h.dispose()
  })

  test("delayed prepare arriving after cancel is dropped by flowToken", async () => {
    let resolvePrepare: ((val: unknown) => void) | undefined
    const h = setupHarness({
      branch: "ordinary",
      taskID: "task_01",
      expectedVersion: 3,
      onCall: async (req) => {
        if (req.operation === "prepare") {
          return new Promise((resolve) => {
            resolvePrepare = resolve
          })
        }
        return mockPayload()
      },
    })

    const preparePromise = h.flow.prepare()

    // User cancels or reconfigures while prepare is in-flight
    h.flow.cancel()

    // Now late prepare arrives
    resolvePrepare?.(
      mockPayload({
        challenge: mockChallenge({
          taskID: "task_01",
          expectedTaskVersion: 3,
          reviewSummary: WATCH_RECOVERY_TERMS,
        }),
      }),
    )

    const preparedResult = await preparePromise
    expect(preparedResult).toBeUndefined()

    // Confirm must have nothing pending
    await h.flow.confirm()
    // No confirm call should have been made
    expect(h.calls.filter((c) => c.operation === "confirm")).toHaveLength(0)

    h.dispose()
  })

  test("challenge expiry before confirm rejects confirmation with safe toast", async () => {
    const h = setupHarness({
      branch: "ordinary",
      taskID: "task_01",
      expectedVersion: 3,
      onCall: async (req) => {
        if (req.operation === "prepare") {
          return mockPayload({
            challenge: mockChallenge({
              taskID: "task_01",
              expectedTaskVersion: 3,
              reviewSummary: WATCH_RECOVERY_TERMS,
              expiresAt: 5_000,
            }),
          })
        }
        return mockPayload()
      },
    })

    h.setClock(1_000)
    const prep = await h.flow.prepare()
    expect(prep).toBeDefined()

    // Advance clock past expiration
    h.setClock(6_000)

    // Confirm is attempted after expiry
    await h.flow.confirm()

    // Challenge must be dropped, confirm RPC must NOT be sent
    expect(h.calls.filter((c) => c.operation === "confirm")).toHaveLength(0)
    expect(h.toasts.some((t) => t.message.includes("challenge has expired"))).toBe(true)

    h.dispose()
  })

  test("challenge binding mismatch with review rejects prepare", async () => {
    const reviewed = mockReview({
      branch: "ordinary",
      expectedTaskVersion: 3,
      oldOwnerActivation: "act-original-owner",
    })

    const h = setupHarness({
      branch: "ordinary",
      taskID: "task_01",
      expectedVersion: 3,
      review: reviewed,
      onCall: async () => {
        return mockPayload({
          challenge: mockChallenge({
            taskID: "task_01",
            expectedTaskVersion: 3,
            oldOwnerActivation: "act-attacker-fake-owner", // MISMATCH!
            reviewSummary: WATCH_RECOVERY_TERMS,
          }),
        })
      },
    })

    const prep = await h.flow.prepare()
    expect(prep).toBeUndefined()
    expect(h.toasts.some((t) => t.message.includes("does not match the reviewed task facts"))).toBe(true)

    h.dispose()
  })

  test("confirm consumes local challenge before network call so network failure cannot be retried", async () => {
    let confirmAttempts = 0
    const h = setupHarness({
      branch: "ordinary",
      taskID: "task_01",
      expectedVersion: 3,
      onCall: async (req) => {
        if (req.operation === "prepare") {
          return mockPayload({
            challenge: mockChallenge({
              taskID: "task_01",
              expectedTaskVersion: 3,
              reviewSummary: WATCH_RECOVERY_TERMS,
            }),
          })
        }
        if (req.operation === "confirm") {
          confirmAttempts += 1
          throw new Error("Network timeout")
        }
        return mockPayload()
      },
    })

    await h.flow.prepare()

    // First confirm fails with network error
    await h.flow.confirm()
    expect(confirmAttempts).toBe(1)
    expect(h.toasts.some((t) => t.message.includes("confirmation request failed"))).toBe(true)

    // Second confirm attempt must NOT send RPC because nonce was consumed before the await
    await h.flow.confirm()
    expect(confirmAttempts).toBe(1)

    h.dispose()
  })

  test("same count child replaced in prepare response rejects prepare", async () => {
    const reviewed = mockReview({
      branch: "parent-cascade",
      parentTaskID: "task_parent_01",
      children: [mockChild({ taskID: "child_01" })],
    })

    const h = setupHarness({
      branch: "parent-cascade",
      parentTaskID: "task_parent_01",
      review: reviewed,
      onCall: async () => {
        return mockPayload({
          challenge: mockChallenge({
            branch: "parent-cascade",
            parentTaskID: "task_parent_01",
            taskID: "task_parent_01",
            children: [mockChild({ taskID: "child_substitute_99" })], // MISMATCH child ID!
            reviewSummary: WATCH_PARENT_CASCADE_TERMS,
          }),
        })
      },
    })

    const prep = await h.flow.prepare()
    expect(prep).toBeUndefined()
    expect(h.toasts.some((t) => t.message.includes("does not match the reviewed task facts or collection"))).toBe(true)

    h.dispose()
  })

  test("source grant version changed in prepare response rejects prepare", async () => {
    const reviewed = mockReview({
      branch: "parent-cascade",
      parentTaskID: "task_parent_01",
      sourceGrants: [{ grantID: "g1", version: 1, targetSessionID: "ses_c1", mode: "alert" }],
    })

    const h = setupHarness({
      branch: "parent-cascade",
      parentTaskID: "task_parent_01",
      review: reviewed,
      onCall: async () => {
        return mockPayload({
          challenge: mockChallenge({
            branch: "parent-cascade",
            parentTaskID: "task_parent_01",
            taskID: "task_parent_01",
            sourceGrants: [{ grantID: "g1", version: 2, targetSessionID: "ses_c1", mode: "alert" }], // MISMATCH version!
            reviewSummary: WATCH_PARENT_CASCADE_TERMS,
          }),
        })
      },
    })

    const prep = await h.flow.prepare()
    expect(prep).toBeUndefined()
    expect(h.toasts.some((t) => t.message.includes("does not match the reviewed task facts or collection"))).toBe(true)

    h.dispose()
  })

  test("re-ordered children list with identical items matches and prepares successfully", async () => {
    const childA = mockChild({ taskID: "child_a" })
    const childB = mockChild({ taskID: "child_b" })

    const reviewed = mockReview({
      branch: "parent-cascade",
      parentTaskID: "task_parent_01",
      children: [childA, childB],
    })

    const h = setupHarness({
      branch: "parent-cascade",
      parentTaskID: "task_parent_01",
      review: reviewed,
      onCall: async () => {
        return mockPayload({
          challenge: mockChallenge({
            branch: "parent-cascade",
            parentTaskID: "task_parent_01",
            taskID: "task_parent_01",
            children: [childB, childA], // REORDERED identical items
            reviewSummary: WATCH_PARENT_CASCADE_TERMS,
          }),
        })
      },
    })

    const prep = await h.flow.prepare()
    expect(prep).toBeDefined()
    expect(prep?.branch).toBe("parent-cascade")

    h.dispose()
  })

  test("source grant revoked on server between prepare and confirm rejects confirm", async () => {
    const initialGrant = { grantID: "g1", version: 1, targetSessionID: "ses_c1", mode: "alert" as const }
    const reviewed = mockReview({
      branch: "parent-cascade",
      parentTaskID: "task_parent_01",
      sourceGrants: [initialGrant],
    })

    const h = setupHarness({
      branch: "parent-cascade",
      parentTaskID: "task_parent_01",
      review: reviewed,
      onCall: async (req) => {
        if (req.operation === "prepare") {
          return mockPayload({
            challenge: mockChallenge({
              branch: "parent-cascade",
              parentTaskID: "task_parent_01",
              taskID: "task_parent_01",
              sourceGrants: [initialGrant],
              reviewSummary: WATCH_PARENT_CASCADE_TERMS,
            }),
          })
        }
        return mockPayload()
      },
    })

    await h.flow.prepare()
    expect(h.calls).toHaveLength(1)

    // Grant is revoked on server -> version changes from 1 to 2, task version stays unchanged
    const updatedReview = mockReview({
      branch: "parent-cascade",
      parentTaskID: "task_parent_01",
      sourceGrants: [{ grantID: "g1", version: 2, targetSessionID: "ses_c1", mode: "alert" }],
    })
    h.setReview(updatedReview)

    // Confirm must fail closed without sending confirm RPC
    await h.flow.confirm()
    expect(h.calls.filter((c) => c.operation === "confirm")).toHaveLength(0)
    expect(h.toasts.some((t) => t.message.includes("task facts, grants or collection changed"))).toBe(true)

    h.dispose()
  })

  test("new missingEvidence arriving between prepare and confirm rejects confirm", async () => {
    const h = setupHarness({
      branch: "ordinary",
      taskID: "task_01",
      onCall: async (req) => {
        if (req.operation === "prepare") {
          return mockPayload({
            challenge: mockChallenge({
              taskID: "task_01",
              reviewSummary: WATCH_RECOVERY_TERMS,
            }),
          })
        }
        return mockPayload()
      },
    })

    await h.flow.prepare()
    expect(h.calls).toHaveLength(1)

    // Feed updates with missingEvidence on disk
    h.feed.apply(
      mockPayload({
        missingEvidence: "executor stop proof unconfirmed",
      }),
    )

    // Confirm must fail closed without sending confirm RPC
    await h.flow.confirm()
    expect(h.calls.filter((c) => c.operation === "confirm")).toHaveLength(0)
    expect(h.toasts.some((t) => t.message.includes("not available or missing required facts"))).toBe(true)

    h.dispose()
  })

  test("feed read failure between prepare and confirm rejects confirm without sending confirm RPC", async () => {
    let failRead = false
    const h = setupHarness({
      branch: "ordinary",
      taskID: "task_01",
      onCall: async (req) => {
        if (req.operation === "prepare") {
          return mockPayload({
            challenge: mockChallenge({
              taskID: "task_01",
              reviewSummary: WATCH_RECOVERY_TERMS,
            }),
          })
        }
        if (req.operation === "view" && failRead) {
          throw new Error("RPC network failure")
        }
        return mockPayload()
      },
    })

    h.feed.open({ sessionID: SELF, taskID: "task_01", mode: "alert", intent: "transfer-only" })
    await new Promise((r) => setTimeout(r, 10))
    await h.flow.prepare()
    expect(h.calls.filter((c) => c.operation === "prepare")).toHaveLength(1)

    // Trigger feed read failure
    failRead = true
    h.feed.refresh()
    await new Promise((r) => setTimeout(r, 10))

    // Confirm must fail closed
    await h.flow.confirm()
    expect(h.calls.filter((c) => c.operation === "confirm")).toHaveLength(0)
    expect(h.toasts.some((t) => t.message.includes("not available or missing required facts"))).toBe(true)

    h.dispose()
  })

  test("matchCascadeChildren strictly distinguishes null goal from empty string", () => {
    const childWithNullGoal = mockChild({ taskID: "c1", goal: null })
    const childWithEmptyGoal = mockChild({ taskID: "c1", goal: "" })

    expect(matchCascadeChildren([childWithNullGoal], [childWithEmptyGoal])).toBe(false)
  })

  test("matchCascadeChildren prevents delimiter collision with fixed tuple serialization", () => {
    // Delimiter collision test: [a|b, c] vs [a, b|c]
    const childA = mockChild({ taskID: "a|b", targetSessionID: "c" })
    const childB = mockChild({ taskID: "a", targetSessionID: "b|c" })

    expect(matchCascadeChildren([childA], [childB])).toBe(false)
  })

  test("matchSourceGrants verifies sorting order-independence and detects version mismatch", () => {
    const grantA = { grantID: "g1", version: 1, targetSessionID: "s1", mode: "alert" as const }
    const grantB = { grantID: "g2", version: 1, targetSessionID: "s2", mode: "alert" as const }

    expect(matchSourceGrants([grantA, grantB], [grantB, grantA])).toBe(true)

    const grantBAlt = { ...grantB, version: 2 }
    expect(matchSourceGrants([grantA, grantB], [grantA, grantBAlt])).toBe(false)
  })

  test("prepare before source.call strictly requires feed.payload ok without failure or missing facts and non-null review", async () => {
    // 1. Missing review: review is null -> prepare must return undefined without calling source.call
    const hNoReview = setupHarness({
      branch: "ordinary",
      taskID: "task_01",
      review: null,
    })
    // Feed state has review = null
    hNoReview.feed.apply(mockPayload({ review: null }))

    const prep1 = await hNoReview.flow.prepare()
    expect(prep1).toBeUndefined()
    expect(hNoReview.calls.filter((c) => c.operation === "prepare")).toHaveLength(0)
    hNoReview.dispose()

    // 2. Feed payload has failure !== null (even if ok: true) -> 0 prepare calls
    const hFailure = setupHarness({
      branch: "ordinary",
      taskID: "task_01",
    })
    hFailure.feed.apply(
      mockPayload({
        ok: true,
        failure: { code: "E_WATCH_UNAVAILABLE", reason: "Host runtime unverified", detail: null },
      }),
    )

    const prep2 = await hFailure.flow.prepare()
    expect(prep2).toBeUndefined()
    expect(hFailure.calls.filter((c) => c.operation === "prepare")).toHaveLength(0)
    hFailure.dispose()

    // 3. Feed payload has missingEvidence !== null -> 0 prepare calls
    const hMissing = setupHarness({
      branch: "ordinary",
      taskID: "task_01",
    })
    hMissing.feed.apply(
      mockPayload({
        missingEvidence: "executor quiescence proof missing",
      }),
    )

    const prep3 = await hMissing.flow.prepare()
    expect(prep3).toBeUndefined()
    expect(hMissing.calls.filter((c) => c.operation === "prepare")).toHaveLength(0)
    hMissing.dispose()
  })

  test("confirm strictly requires payload.failure === null and non-null review (ok: true with failure or missing review results in 0 confirm calls)", async () => {
    // Prepare succeeds initially
    const h = setupHarness({
      branch: "ordinary",
      taskID: "task_01",
      onCall: async (req) => {
        if (req.operation === "prepare") {
          return mockPayload({
            challenge: mockChallenge({
              taskID: "task_01",
              reviewSummary: WATCH_RECOVERY_TERMS,
            }),
          })
        }
        return mockPayload()
      },
    })

    await h.flow.prepare()
    expect(h.calls.filter((c) => c.operation === "prepare")).toHaveLength(1)

    // Feed updates with ok: true BUT failure !== null
    h.feed.apply(
      mockPayload({
        ok: true,
        failure: { code: "E_WATCH_STALE", reason: "Task was modified", detail: null },
      }),
    )

    // Confirm must fail closed and NOT send confirm RPC
    await h.flow.confirm()
    expect(h.calls.filter((c) => c.operation === "confirm")).toHaveLength(0)
    expect(h.toasts.some((t) => t.message.includes("not available or missing required facts"))).toBe(true)

    h.dispose()
  })

  test("child-rebind challenge sourceGrantID and version must match single reviewed source grant entry, otherwise discarded", async () => {
    const singleReviewedGrant = {
      grantID: "grant_src_expected",
      version: 3,
      targetSessionID: "ses_child_01",
      mode: "alert" as const,
    }

    const reviewed = mockReview({
      branch: "child-rebind",
      parentTaskID: "task_parent_01",
      childTaskID: "task_child_01",
      targetSessionID: "ses_child_01",
      expectedTaskVersion: 3,
      expectedParentVersion: 5,
      sourceGrants: [singleReviewedGrant],
    })

    // 1. When challenge has mismatched sourceGrantID
    const hMismatchedID = setupHarness({
      branch: "child-rebind",
      parentTaskID: "task_parent_01",
      childTaskID: "task_child_01",
      expectedVersion: 3,
      expectedParentVersion: 5,
      review: reviewed,
      onCall: async () => {
        return mockPayload({
          review: reviewed,
          challenge: mockChallenge({
            branch: "child-rebind",
            taskID: "task_child_01",
            parentTaskID: "task_parent_01",
            childTaskID: "task_child_01",
            targetSessionID: "ses_child_01",
            expectedTaskVersion: 3,
            expectedParentVersion: 5,
            sourceGrantID: "grant_DIFFERENT_MOCK", // MISMATCHED ID
            sourceGrantVersion: 3,
            sourceGrants: [{ grantID: "grant_DIFFERENT_MOCK", version: 3, targetSessionID: "ses_child_01", mode: "alert" }],
            reviewSummary: WATCH_DELEGATED_RECOVERY_TERMS,
          }),
        })
      },
    })

    const prepMismatchID = await hMismatchedID.flow.prepare()
    expect(prepMismatchID).toBeUndefined()
    expect(hMismatchedID.toasts.some((t) => t.message.includes("source grant does not match"))).toBe(true)
    hMismatchedID.dispose()

    // 2. When challenge has mismatched sourceGrantVersion
    const hMismatchedVer = setupHarness({
      branch: "child-rebind",
      parentTaskID: "task_parent_01",
      childTaskID: "task_child_01",
      expectedVersion: 3,
      expectedParentVersion: 5,
      review: reviewed,
      onCall: async () => {
        return mockPayload({
          review: reviewed,
          challenge: mockChallenge({
            branch: "child-rebind",
            taskID: "task_child_01",
            parentTaskID: "task_parent_01",
            childTaskID: "task_child_01",
            targetSessionID: "ses_child_01",
            expectedTaskVersion: 3,
            expectedParentVersion: 5,
            sourceGrantID: "grant_src_expected",
            sourceGrantVersion: 99, // MISMATCHED VERSION
            sourceGrants: [{ grantID: "grant_src_expected", version: 99, targetSessionID: "ses_child_01", mode: "alert" }],
            reviewSummary: WATCH_DELEGATED_RECOVERY_TERMS,
          }),
        })
      },
    })

    const prepMismatchVer = await hMismatchedVer.flow.prepare()
    expect(prepMismatchVer).toBeUndefined()
    expect(hMismatchedVer.toasts.some((t) => t.message.includes("source grant does not match"))).toBe(true)
    hMismatchedVer.dispose()
  })

  test("deferred prepare drops challenge when current review changes before await returns (fail-closed freshness)", async () => {
    let resolvePrepare: ((val: unknown) => void) | undefined
    const grantV1 = { grantID: "g1", version: 1, targetSessionID: "ses_child_01", mode: "alert" as const }
    const initialReview = mockReview({
      branch: "parent-cascade",
      parentTaskID: "task_parent_01",
      expectedTaskVersion: 3,
      sourceGrants: [grantV1],
    })

    const h = setupHarness({
      branch: "parent-cascade",
      parentTaskID: "task_parent_01",
      expectedVersion: 3,
      review: initialReview,
      onCall: async (req) => {
        if (req.operation === "prepare") {
          return new Promise((resolve) => {
            resolvePrepare = resolve
          })
        }
        return mockPayload({ review: initialReview })
      },
    })

    // Start prepare with initialReview (grant version 1)
    const prepPromise = h.flow.prepare()

    // While prepare is in-flight, review changes on server: source grant version changes from 1 to 2
    // (task version remains unchanged at 3, NO onInvalidate callback called)
    const grantV2 = { grantID: "g1", version: 2, targetSessionID: "ses_child_01", mode: "alert" as const }
    const updatedReview = mockReview({
      branch: "parent-cascade",
      parentTaskID: "task_parent_01",
      expectedTaskVersion: 3,
      sourceGrants: [grantV2],
    })
    h.setReview(updatedReview)

    // Now deferred prepare resolves with challenge generated for the old review (grant version 1)
    resolvePrepare?.(
      mockPayload({
        review: initialReview,
        challenge: mockChallenge({
          branch: "parent-cascade",
          taskID: "task_parent_01",
          parentTaskID: "task_parent_01",
          expectedTaskVersion: 3,
          sourceGrants: [grantV1],
          reviewSummary: WATCH_PARENT_CASCADE_TERMS,
        }),
      }),
    )

    const preparedResult = await prepPromise
    // Must be undefined (0 safePrepared) because review changed post-await!
    expect(preparedResult).toBeUndefined()
    expect(
      h.toasts.some((t) =>
        t.message.includes("reviewed task facts or grants changed during prepare"),
      ),
    ).toBe(true)

    // And confirm must have 0 confirm calls
    await h.flow.confirm()
    expect(h.calls.filter((c) => c.operation === "confirm")).toHaveLength(0)

    h.dispose()
  })
})
