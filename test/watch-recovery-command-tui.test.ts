/**
 * Targeted tests for watch recovery command and dialog integration in TUI.
 *
 * Verifies that /peers-watch recovery and /peers-watch transfer open the
 * recovery dialog, pressing 'r' in the task pane opens recovery, closing
 * recovery restores the watch dialog, and disposing installWatch cleans up
 * the recovery feed and flow.
 */

import { describe, expect, test } from "bun:test"
import { testRender } from "@opentui/solid"

import { installWatch } from "../src/tui/watch-command.tsx"
import type { WatchRecoveryCallRequest, WatchRecoverySource } from "../src/tui/watch-recovery-flow.ts"
import {
  type RecoveryReviewView,
  type WatchRecoveryPayload,
} from "../src/watch/recovery-contract.ts"
import { WATCH_RECOVERY_TERMS } from "../src/watch/recovery.ts"
import { watchCapability, watchControls } from "../src/watch/view.ts"
import { ALERT_TRANSFER_ONLY_WAITS_INBOX_WARNING } from "../src/tui/watch-recovery.ts"
import { fakePort, payload, SELF } from "./tui-watch-fake.ts"

function mockReview(overrides: Partial<RecoveryReviewView> = {}): RecoveryReviewView {
  return {
    terms: WATCH_RECOVERY_TERMS,
    branch: "ordinary",
    newOwnerActivation: "act-new",
    newOwnerDescription: "this plugin instance at this location",
    intent: "transfer-only",
    resultingWatchState: "paused",
    targetSessionID: SELF,
    goal: "Target business task",
    mode: "limited-correction",
    deployment: "single-host-same-location",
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

function mockRecoveryPayload(overrides: Partial<WatchRecoveryPayload> = {}): WatchRecoveryPayload {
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

describe("watch command recovery integration", () => {
  test("/peers-watch recovery opens the recovery dialog", async () => {
    const recoveryCalls: WatchRecoveryCallRequest[] = []
    const recoverySource: WatchRecoverySource = {
      call: async (req) => {
        recoveryCalls.push(req)
        return mockRecoveryPayload()
      },
    }

    const fake = fakePort({
      read: async () => payload({ task: { ...payload().task!, taskID: "task_0001", targetSessionID: SELF } }),
    })

    const stop = installWatch(fake.port, { recovery: recoverySource })

    const command = fake.commands.find((c) => c.slash === "peers-watch")
    expect(command).toBeDefined()

    // Run /peers-watch recovery
    command?.run("recovery ordinary task_0001")
    await Promise.resolve()
    await Promise.resolve()

    expect(fake.dialogShows()).toBe(1)
    const render = fake.shown()
    expect(render).toBeDefined()

    const setup = await testRender(render!, { width: 140, height: 50 })
    await setup.flush()

    const text = () =>
      setup.captureCharFrame().replace(/[│─┌┐└┘├┤┬┴┼]+/g, " ").replace(/\s+/g, " ")

    const frame = text()
    expect(frame).toContain("Session watch — responsibility recovery")
    expect(frame).toContain("transfer-only (watch remains paused")

    stop()
  })

  test("/peers-watch transfer opens recovery dialog for ordinary branch", async () => {
    const recoverySource: WatchRecoverySource = {
      call: async () => mockRecoveryPayload(),
    }

    const fake = fakePort({
      read: async () => payload({ task: { ...payload().task!, taskID: "task_0001", targetSessionID: SELF } }),
    })

    const stop = installWatch(fake.port, { recovery: recoverySource })
    const command = fake.commands.find((c) => c.slash === "peers-watch")

    // Run /peers-watch transfer
    command?.run("transfer")
    await Promise.resolve()
    await Promise.resolve()

    expect(fake.dialogShows()).toBe(1)
    const render = fake.shown()
    expect(render).toBeDefined()

    const setup = await testRender(render!, { width: 140, height: 50 })
    await setup.flush()

    const frame = setup.captureCharFrame().replace(/[│─┌┐└┘├┤┬┴┼]+/g, " ").replace(/\s+/g, " ")
    expect(frame).toContain("Session watch — responsibility recovery")

    stop()
  })

  test("pressing 'r' in task pane opens recovery dialog", async () => {
    const recoverySource: WatchRecoverySource = {
      call: async () => mockRecoveryPayload(),
    }

    const fake = fakePort({
      read: async () => payload({ task: { ...payload().task!, taskID: "task_0001", targetSessionID: SELF } }),
    })

    const stop = installWatch(fake.port, { recovery: recoverySource })
    const command = fake.commands.find((c) => c.slash === "peers-watch")

    // Open main watch panel
    command?.run("")
    await Promise.resolve()
    await Promise.resolve()

    expect(fake.dialogShows()).toBe(1)
    let render = fake.shown()
    expect(render).toBeDefined()

    const setup = await testRender(render!, { width: 140, height: 50 })
    await setup.flush()

    let frame = setup.captureCharFrame().replace(/[│─┌┐└┘├┤┬┴┼]+/g, " ").replace(/\s+/g, " ")
    expect(frame).toContain("r: responsibility recovery")

    // Press 'r'
    setup.mockInput.pressKey("r")
    await setup.flush()
    await Promise.resolve()
    await Promise.resolve()

    // Dialog should now be showing recovery
    expect(fake.dialogShows()).toBe(2)
    render = fake.shown()
    const recoverySetup = await testRender(render!, { width: 140, height: 50 })
    await recoverySetup.flush()

    frame = recoverySetup.captureCharFrame().replace(/[│─┌┐└┘├┤┬┴┼]+/g, " ").replace(/\s+/g, " ")
    expect(frame).toContain("Session watch — responsibility recovery")

    stop()
  })

  test("closing recovery dialog with esc restores main watch dialog", async () => {
    const recoverySource: WatchRecoverySource = {
      call: async () => mockRecoveryPayload(),
    }

    const fake = fakePort({
      read: async () => payload({ task: { ...payload().task!, taskID: "task_0001", targetSessionID: SELF } }),
    })

    const stop = installWatch(fake.port, { recovery: recoverySource })
    const command = fake.commands.find((c) => c.slash === "peers-watch")

    // Open via recovery command
    command?.run("recovery ordinary task_0001")
    await Promise.resolve()
    await Promise.resolve()

    expect(fake.dialogShows()).toBe(1)
    const recoverySetup = await testRender(fake.shown()!, { width: 140, height: 50 })
    await recoverySetup.flush()

    // Press 'q' or escape in recovery dialog to close
    recoverySetup.mockInput.pressKey("q")
    await recoverySetup.flush()
    await Promise.resolve()

    // Main watch dialog restored
    expect(fake.dialogShows()).toBe(2)

    stop()
  })

  test("/peers-watch recovery cascade routes parentTaskID and rejects taskID", async () => {
    const recoveryCalls: WatchRecoveryCallRequest[] = []
    const recoverySource: WatchRecoverySource = {
      call: async (req) => {
        recoveryCalls.push(req)
        return mockRecoveryPayload({
          review: mockReview({
            branch: "parent-cascade",
            parentTaskID: "task_parent_99",
          }),
        })
      },
    }

    const fake = fakePort({
      read: async () => payload({ task: { ...payload().task!, taskID: "task_parent_99", targetSessionID: SELF } }),
    })

    const stop = installWatch(fake.port, { recovery: recoverySource })
    const command = fake.commands.find((c) => c.slash === "peers-watch")

    command?.run("recovery cascade task_parent_99")
    await Promise.resolve()
    await Promise.resolve()

    expect(fake.dialogShows()).toBe(1)
    expect(recoveryCalls.length).toBeGreaterThanOrEqual(1)
    const initialCall = recoveryCalls[0]!
    expect(initialCall.branch).toBe("parent-cascade")
    expect(initialCall.parentTaskID).toBe("task_parent_99")
    expect((initialCall as unknown as Record<string, unknown>)["taskID"]).toBeUndefined()
    expect((initialCall as unknown as Record<string, unknown>)["childTaskID"]).toBeUndefined()

    stop()
  })

  test("/peers-watch recovery child-rebind routes parentTaskID and childTaskID and rejects taskID", async () => {
    const recoveryCalls: WatchRecoveryCallRequest[] = []
    const recoverySource: WatchRecoverySource = {
      call: async (req) => {
        recoveryCalls.push(req)
        return mockRecoveryPayload({
          review: mockReview({
            branch: "child-rebind",
            parentTaskID: "task_parent_99",
            childTaskID: "task_child_88",
          }),
        })
      },
    }

    const fake = fakePort({
      read: async () => payload({ task: { ...payload().task!, taskID: "task_parent_99", targetSessionID: SELF } }),
    })

    const stop = installWatch(fake.port, { recovery: recoverySource })
    const command = fake.commands.find((c) => c.slash === "peers-watch")

    command?.run("recovery child-rebind task_parent_99 task_child_88")
    await Promise.resolve()
    await Promise.resolve()

    expect(fake.dialogShows()).toBe(1)
    expect(recoveryCalls.length).toBeGreaterThanOrEqual(1)
    const initialCall = recoveryCalls[0]!
    expect(initialCall.branch).toBe("child-rebind")
    expect(initialCall.parentTaskID).toBe("task_parent_99")
    expect(initialCall.childTaskID).toBe("task_child_88")
    expect((initialCall as unknown as Record<string, unknown>)["taskID"]).toBeUndefined()

    stop()
  })

  test("/peers-watch recovery with invalid branch is rejected with warning and does not open dialog", async () => {
    const fake = fakePort({
      read: async () => payload({ task: { ...payload().task!, taskID: "task_0001", targetSessionID: SELF } }),
    })

    const stop = installWatch(fake.port)
    const command = fake.commands.find((c) => c.slash === "peers-watch")

    command?.run("recovery nonexistent_branch_foo")
    await Promise.resolve()

    expect(fake.dialogShows()).toBe(0)
    expect(fake.toasts.some((t) => t.message.includes("Unknown recovery branch"))).toBe(true)

    stop()
  })

  test("installWatch with real render keys runs complete child-rebind view -> review -> prepare -> confirm flow", async () => {
    const recoveryCalls: WatchRecoveryCallRequest[] = []
    const rebindSourceGrant = {
      grantID: "grant_src_rebind",
      version: 2,
      targetSessionID: SELF,
      mode: "limited-correction" as const,
    }

    const recoverySource: WatchRecoverySource = {
      call: async (req) => {
        recoveryCalls.push(req)
        if (req.operation === "view") {
          return mockRecoveryPayload({
            review: mockReview({
              branch: "child-rebind",
              parentTaskID: "task_parent_99",
              childTaskID: "task_child_88",
              expectedTaskVersion: 2,
              expectedParentVersion: 5,
              sourceGrants: [rebindSourceGrant],
            }),
          })
        }
        if (req.operation === "prepare") {
          return mockRecoveryPayload({
            challenge: {
              challenge: "nonce-child-rebind-9988",
              branch: "child-rebind",
              taskID: "task_child_88",
              expectedTaskVersion: 2,
              expectedParentVersion: 5,
              oldOwnerActivation: "act-old",
              oldGeneration: 1,
              newOwnerActivation: "act-new",
              targetSessionID: SELF,
              directory: "/work/alpha",
              peerScope: "project-a",
              mode: "limited-correction",
              intent: "transfer-only",
              deployment: "single-host-same-location",
              parentTaskID: "task_parent_99",
              childTaskID: "task_child_88",
              sourceGrantID: "grant_src_rebind",
              sourceGrantVersion: 2,
              children: [],
              sourceGrants: [rebindSourceGrant],
              termsDigest: "terms-digest-rebind-9988",
              reviewSummary: "Delegated child recovery keeps the original child task, goal, target session and cumulative attempt budget. The new owner must be the current valid parent owner. A fresh one-hop parent identity, same location, known plugin scope and active source delegation grant must cover this exact child and mode. The old child executor must have a persisted quiescence proof for its owner and generation with no unresolved attempt; a pending, missing or timeout proof is safe pause only. The old source and derived grants are revoked, and a new derived grant is signed only from this review. No new child task, budget reset, model consent or force path exists.",
              expiresAt: Date.now() + 60_000,
            },
            review: mockReview({
              branch: "child-rebind",
              parentTaskID: "task_parent_99",
              childTaskID: "task_child_88",
              expectedTaskVersion: 2,
              expectedParentVersion: 5,
              sourceGrants: [rebindSourceGrant],
            }),
          })
        }
        if (req.operation === "confirm") {
          return mockRecoveryPayload({
            task: {
              taskID: "task_child_88",
              initiatorSessionID: SELF,
              targetSessionID: SELF,
              goal: "Target goal",
              mode: "limited-correction",
              watchState: "paused",
              taskState: "in-progress",
              version: 3,
              generation: 2,
              ownership: "this-instance",
              participation: "seen",
              attempts: { used: 0, limit: 3 },
              correction: {
                authorization: { mode: "limited-correction", state: "granted", deployment: "single-host-same-location", version: 1, reviewSummary: null, grantedAt: 2000 },
                actual: "unavailable",
                actualReason: "the watch is paused",
                attempts: { used: 0, limit: 3 },
                executionPolicy: "bounded-three-attempt",
                policy: { observationMs: 300000, windowMs: 1200000, windowStartedAt: null, windowEndsAt: null, nextAttemptAt: null },
                phase: "idle",
                pending: null,
                last: null,
                history: [],
                stop: { reason: "task-paused", missingEvidence: "the watch is paused" },
                gates: [
                  { gate: "task-active", ok: false, reason: "requires an active watch", observed: "paused", required: "an active watch" },
                ],
                businessCompleted: false,
                controls: { grant: { enabled: true, reason: null }, downgrade: { enabled: false, reason: null } },
              },
              pause: { kind: "manual", reason: "paused by the user; business execution is untouched" },
              lastReport: null,
              createdAt: 1000,
              updatedAt: 2000,
              completedAt: null,
              endedAt: null,
            },
          })
        }
        return mockRecoveryPayload()
      },
    }

    const fake = fakePort({
      read: async () => payload({ task: { ...payload().task!, taskID: "task_parent_99", targetSessionID: SELF } }),
    })

    const stop = installWatch(fake.port, { recovery: recoverySource })
    const command = fake.commands.find((c) => c.slash === "peers-watch")

    // Open child-rebind
    command?.run("recovery child-rebind task_parent_99 task_child_88")
    await Promise.resolve()
    await Promise.resolve()

    expect(fake.dialogShows()).toBe(1)
    const render = fake.shown()!
    const setup = await testRender(render, { width: 140, height: 50 })
    await setup.flush()

    // 1. Configure the reviewed limited-correction mode, then enter review.
    setup.mockInput.pressKey("c")
    await setup.flush()
    setup.mockInput.pressKey("m")
    await setup.flush()
    setup.mockInput.pressEnter()
    await setup.flush()

    let frame = setup.captureCharFrame().replace(/[│─┌┐└┘├┤┬┴┼]+/g, " ").replace(/\s+/g, " ")
    expect(frame).toContain("recovery review")
    expect(frame).toContain("Child task (main): task_child_88")
    expect(frame).toContain("Parent task: task_parent_99")
    expect(frame).toContain("Goal: Target business task")
    expect(frame).toContain("Mode: limited-correction")
    expect(frame).toContain("Correction grant: 3 permanent auto attempts/task.")
    expect(frame).not.toContain(ALERT_TRANSFER_ONLY_WAITS_INBOX_WARNING)
    expect(frame).not.toContain("target waits and host inbox state")

    // 2. Prepare with 'y'
    setup.mockInput.pressKey("y")
    await setup.flush()
    await Promise.resolve()
    await Promise.resolve()

    const prepareCall = recoveryCalls.find((c) => c.operation === "prepare")
    expect(prepareCall).toBeDefined()
    expect(prepareCall).toEqual({
      operation: "prepare",
      sessionID: SELF,
      branch: "child-rebind",
      parentTaskID: "task_parent_99",
      childTaskID: "task_child_88",
      expectedVersion: 2,
      expectedParentVersion: 5,
      mode: "limited-correction",
      intent: "transfer-only",
      deployment: "single-host-same-location",
    })
    expect((prepareCall as unknown as Record<string, unknown>)["taskID"]).toBeUndefined()

    // 3. Confirm stage
    frame = setup.captureCharFrame().replace(/[│─┌┐└┘├┤┬┴┼]+/g, " ").replace(/\s+/g, " ")
    expect(frame).toContain("recovery confirmation")
    expect(frame).toContain("terms-digest-rebind-9988")
    expect(frame).toContain("State: paused (watch remains paused; business work not resumed)")
    expect(frame).not.toContain(ALERT_TRANSFER_ONLY_WAITS_INBOX_WARNING)
    expect(frame).not.toContain("target waits and host inbox state")
    expect(frame).not.toContain("BLOCKED")
    expect(frame).not.toContain("nonce-child-rebind-9988")

    // Confirm with 'y'
    setup.mockInput.pressKey("y")
    await setup.flush()
    await Promise.resolve()
    await Promise.resolve()

    const confirmCall = recoveryCalls.find((c) => c.operation === "confirm")
    expect(confirmCall).toBeDefined()
    expect(confirmCall).toEqual({
      operation: "confirm",
      sessionID: SELF,
      branch: "child-rebind",
      parentTaskID: "task_parent_99",
      childTaskID: "task_child_88",
      expectedVersion: 2,
      expectedParentVersion: 5,
      mode: "limited-correction",
      intent: "transfer-only",
      deployment: "single-host-same-location",
      challenge: "nonce-child-rebind-9988",
      termsDigest: "terms-digest-rebind-9988",
    })
    expect((confirmCall as unknown as Record<string, unknown>)["taskID"]).toBeUndefined()

    const success = fake.toasts.find((t) => t.variant === "success")
    expect(success).toBeDefined()
    expect(success?.message).toContain("watch remains paused")
    expect(success?.message).not.toContain("watch remains active")

    stop()
  })

  test("compact terminal shows the alert transfer-only warning and keeps prepare unavailable", async () => {
    const recoveryCalls: WatchRecoveryCallRequest[] = []
    const recoverySource: WatchRecoverySource = {
      call: async (req) => {
        recoveryCalls.push(req)
        return mockRecoveryPayload({
          review: mockReview({
            branch: "ordinary",
            intent: "transfer-only",
            resultingWatchState: null,
            mode: "alert",
          }),
          missingEvidence: "a trusted wait-ownership proof that excludes a new pending wait",
        })
      },
    }

    const fake = fakePort({
      read: async () => payload({ task: { ...payload().task!, taskID: "task_0001", targetSessionID: SELF } }),
    })

    const stop = installWatch(fake.port, { recovery: recoverySource })
    const command = fake.commands.find((c) => c.slash === "peers-watch")

    command?.run("recovery ordinary task_0001")
    await Promise.resolve()
    await Promise.resolve()

    expect(fake.dialogShows()).toBe(1)
    const setup = await testRender(fake.shown()!, { width: 80, height: 30 })
    await setup.flush()

    // Review stage: warning is the first visible line, before the terms.
    setup.mockInput.pressKey("r")
    await setup.flush()
    let frame = setup
      .captureCharFrame()
      .replace(/[│─┌┐└┘├┤┬┴┼]+/g, " ")
      .replace(/\s+/g, " ")
    expect(frame).toContain("Branch: ordinary")
    expect(frame).toContain("Intent: transfer-only (blocked in this build: no trusted wait-ownership proof)")
    expect(frame).toContain("target wait")
    expect(frame).toContain("inbox state")
    expect(frame).toContain("not proven clear")
    expect(frame.indexOf("WARNING")).toBeLessThan(frame.indexOf("Branch:"))
    expect(frame).toContain("View is read-only")
    expect(frame).not.toContain("Challenge prepared for task:")

    // The service refuses alert transfer-only prepare; pressing 'y' must not
    // fabricate a challenge or advance to confirmation.
    setup.mockInput.pressKey("y")
    await setup.flush()
    await Promise.resolve()
    await Promise.resolve()
    frame = setup
      .captureCharFrame()
      .replace(/[│─┌┐└┘├┤┬┴┼]+/g, " ")
      .replace(/\s+/g, " ")
    expect(recoveryCalls.some((c) => c.operation === "prepare")).toBe(false)
    expect(recoveryCalls.some((c) => c.operation === "confirm")).toBe(false)
    expect(frame).not.toContain("recovery confirmation")
    expect(frame).not.toContain("Challenge prepared for task:")
    expect(frame).not.toContain("nonce-compact-1234")
    expect(frame).toContain("View is read-only")
    expect(fake.toasts.some((t) => t.variant === "success")).toBe(false)

    stop()
  })

  test("watchChanged event listener clears prepared challenge and resets confirm stage before deferred read resolves", async () => {
    let resolveDeferredView: ((val: unknown) => void) | undefined
    const recoveryCalls: WatchRecoveryCallRequest[] = []

    const recoverySource: WatchRecoverySource = {
      call: async (req) => {
        recoveryCalls.push(req)
        if (req.operation === "view") {
          // If deferred resolver exists, defer resolution
          if (resolveDeferredView) {
            return new Promise((resolve) => {
              resolveDeferredView = resolve
            })
          }
          return mockRecoveryPayload()
        }
        if (req.operation === "prepare") {
          return mockRecoveryPayload({
            challenge: {
              challenge: "nonce-event-race-111",
              branch: "ordinary",
              taskID: "task_0001",
              expectedTaskVersion: 3,
              expectedParentVersion: null,
              oldOwnerActivation: "act-old",
              oldGeneration: 1,
              newOwnerActivation: "act-new",
              targetSessionID: SELF,
              directory: "/work/alpha",
              peerScope: "project-a",
              mode: "limited-correction",
              intent: "transfer-only",
              deployment: "single-host-same-location",
              parentTaskID: null,
              childTaskID: null,
              sourceGrantID: null,
              sourceGrantVersion: null,
              children: [],
              sourceGrants: [],
              termsDigest: "digest-event-111",
              reviewSummary: WATCH_RECOVERY_TERMS,
              expiresAt: Date.now() + 60_000,
            },
          })
        }
        return mockRecoveryPayload()
      },
    }

    const fake = fakePort({
      read: async () => payload({ task: { ...payload().task!, taskID: "task_0001", targetSessionID: SELF } }),
    })

    const stop = installWatch(fake.port, { recovery: recoverySource })
    const command = fake.commands.find((c) => c.slash === "peers-watch")

    // Open recovery
    command?.run("recovery ordinary task_0001")
    await Promise.resolve()
    await Promise.resolve()

    const setup = await testRender(fake.shown()!, { width: 140, height: 50 })
    await setup.flush()

    // 1. Configure the reviewed limited-correction mode, then enter review.
    setup.mockInput.pressKey("c")
    await setup.flush()
    setup.mockInput.pressKey("m")
    await setup.flush()
    setup.mockInput.pressEnter()
    await setup.flush()

    // 2. Prepare challenge
    setup.mockInput.pressKey("y")
    await setup.flush()
    await Promise.resolve()
    await Promise.resolve()

    let frame = setup.captureCharFrame().replace(/[│─┌┐└┘├┤┬┴┼]+/g, " ").replace(/\s+/g, " ")
    expect(frame).toContain("recovery confirmation")

    // Now server emits watchChanged event while in confirm stage
    // Set up deferred view resolver so read is not yet resolved
    resolveDeferredView = () => {}
    fake.announce() // Triggers port.watch.onChange!
    await setup.flush()

    // Dialog must immediately drop back to inspect stage and clear confirm stage
    frame = setup.captureCharFrame().replace(/[│─┌┐└┘├┤┬┴┼]+/g, " ").replace(/\s+/g, " ")
    expect(frame).not.toContain("recovery confirmation")
    expect(frame).toContain("reading the recovery view…")

    // User attempts to press 'y' to confirm
    setup.mockInput.pressKey("y")
    await setup.flush()

    // Must be 0 confirm calls!
    const confirmCalls = recoveryCalls.filter((c) => c.operation === "confirm")
    expect(confirmCalls).toHaveLength(0)

    stop()
  })

  test("successful source-only change with same task version triggers watchChanged and clears confirm stage", async () => {
    let sourceVersion = 1
    const recoveryCalls: WatchRecoveryCallRequest[] = []

    const recoverySource: WatchRecoverySource = {
      call: async (req) => {
        recoveryCalls.push(req)
        if (req.operation === "view") {
          return mockRecoveryPayload({
            review: mockReview({
              branch: "parent-cascade",
              parentTaskID: "task_parent_01",
              sourceGrants: [
                { grantID: "g1", version: sourceVersion, targetSessionID: "ses_c1", mode: "alert" },
              ],
            }),
          })
        }
        if (req.operation === "prepare") {
          return mockRecoveryPayload({
            challenge: {
              challenge: "nonce-source-change-222",
              branch: "parent-cascade",
              taskID: "task_parent_01",
              expectedTaskVersion: 3,
              expectedParentVersion: null,
              oldOwnerActivation: "act-old",
              oldGeneration: 1,
              newOwnerActivation: "act-new",
              targetSessionID: SELF,
              directory: "/work/alpha",
              peerScope: "project-a",
              mode: "limited-correction",
              intent: "transfer-only",
              deployment: "single-host-same-location",
              parentTaskID: "task_parent_01",
              childTaskID: null,
              sourceGrantID: null,
              sourceGrantVersion: null,
              children: [],
              sourceGrants: [
                { grantID: "g1", version: 1, targetSessionID: "ses_c1", mode: "alert" },
              ],
              termsDigest: "digest-source-change-222",
              reviewSummary: "Parent cascade transfer keeps the parent and every affected child task, goal, target session, attempt budget and episode window. It requires a persisted quiescence proof for the parent and every child, with no unresolved attempt, and binds the complete child/source-grant set and versions. Confirmation atomically revokes the old source and derived grants, pauses the unchanged children, and gives the parent one explicit new owner. It does not grant the new parent any delegation source; that needs a separate controlled delegation grant. No force, new child task, budget reset or silent inheritance exists.",
              expiresAt: Date.now() + 60_000,
            },
          })
        }
        return mockRecoveryPayload()
      },
    }

    const fake = fakePort({
      read: async () => payload({ task: { ...payload().task!, taskID: "task_parent_01", targetSessionID: SELF } }),
    })

    const stop = installWatch(fake.port, { recovery: recoverySource })
    const command = fake.commands.find((c) => c.slash === "peers-watch")

    // Open cascade recovery
    command?.run("recovery cascade task_parent_01")
    await Promise.resolve()
    await Promise.resolve()

    const setup = await testRender(fake.shown()!, { width: 140, height: 50 })
    await setup.flush()

    // 1. Configure the reviewed limited-correction mode, then enter review.
    setup.mockInput.pressKey("c")
    await setup.flush()
    setup.mockInput.pressKey("m")
    await setup.flush()
    setup.mockInput.pressEnter()
    await setup.flush()

    // 2. Prepare challenge
    setup.mockInput.pressKey("y")
    await setup.flush()
    await Promise.resolve()
    await Promise.resolve()

    let frame = setup.captureCharFrame().replace(/[│─┌┐└┘├┤┬┴┼]+/g, " ").replace(/\s+/g, " ")
    expect(frame).toContain("recovery confirmation")

    // Server revokes source grant -> version changes from 1 to 2, task version unchanged
    sourceVersion = 2
    fake.announce() // watchChanged fires
    await setup.flush()
    await Promise.resolve()
    await Promise.resolve()

    // Confirm stage must have been cleared, reverted to inspect
    frame = setup.captureCharFrame().replace(/[│─┌┐└┘├┤┬┴┼]+/g, " ").replace(/\s+/g, " ")
    expect(frame).not.toContain("recovery confirmation")
    expect(frame).toContain("Session watch — responsibility recovery")

    // Pressing 'y' must NOT confirm
    setup.mockInput.pressKey("y")
    await setup.flush()

    const confirmCalls = recoveryCalls.filter((c) => c.operation === "confirm")
    expect(confirmCalls).toHaveLength(0)

    stop()
  })
})
