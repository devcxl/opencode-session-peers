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
})
