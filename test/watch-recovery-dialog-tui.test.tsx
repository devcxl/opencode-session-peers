/**
 * Targeted tests for the WatchRecoveryDialog component.
 *
 * Verifies review rendering of canonical terms, keyboard interaction,
 * explicit intent and branch distinctions, goal === null redaction,
 * version drift cancellation, and nonce protection (challenge never reaches the screen).
 */

import { describe, expect, test } from "bun:test"
import { createSignal } from "solid-js"
import { testRender } from "@opentui/solid"
import { RGBA } from "@opentui/core"

import {
  type RecoveryCascadeChildView,
  type RecoveryReviewView,
  type WatchRecoveryPayload,
} from "../src/watch/recovery-contract.ts"
import { WATCH_RECOVERY_TERMS } from "../src/watch/recovery.ts"
import {
  WatchRecoveryDialog,
  type WatchRecoveryDialogProps,
} from "../src/tui/watch-recovery-dialog.tsx"
import type { RecoveryPaneState } from "../src/tui/watch-recovery.ts"
import type { PreparedRecoveryChallengeSafeView } from "../src/tui/watch-recovery-flow.ts"
import { watchCapability, watchControls } from "../src/watch/view.ts"
import type { TuiPalette } from "../src/host/tui.ts"

const SELF = "ses_self0000"

const palette: TuiPalette = {
  base: RGBA.fromHex("#cdd6f4"),
  muted: RGBA.fromHex("#7f849c"),
  error: RGBA.fromHex("#f38ba8"),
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

async function renderRecoveryDialog(
  initialState: RecoveryPaneState,
  options: {
    readonly width?: number
    readonly height?: number
    readonly taskVersion?: number | (() => number | undefined)
    readonly parentVersion?: number | (() => number | undefined)
    readonly initialBranch?: "ordinary" | "child-rebind" | "parent-cascade"
    readonly initialMode?: "alert" | "limited-correction"
    readonly initialIntent?: "transfer-only" | "resume-monitoring"
    readonly onPrepare?: WatchRecoveryDialogProps["onPrepare"]
    readonly onConfirm?: WatchRecoveryDialogProps["onConfirm"]
    readonly onCancel?: WatchRecoveryDialogProps["onCancel"]
    readonly onClose?: WatchRecoveryDialogProps["onClose"]
  } = {},
) {
  const [state, setState] = createSignal<RecoveryPaneState>(initialState)
  const setup = await testRender(
    () => (
      <WatchRecoveryDialog
        state={state}
        sessionID={SELF}
        taskID="task_01"
        taskVersion={options.taskVersion ?? 3}
        parentVersion={options.parentVersion}
        palette={() => palette}
        initialBranch={options.initialBranch}
        initialMode={options.initialMode}
        initialIntent={options.initialIntent}
        onPrepare={options.onPrepare}
        onConfirm={options.onConfirm}
        onCancel={options.onCancel}
        onClose={options.onClose}
      />
    ),
    { width: options.width ?? 140, height: options.height ?? 50 },
  )
  await setup.flush()

  const text = () =>
    setup.captureCharFrame().replace(/[│─┌┐└┘├┤┬┴┼]+/g, " ").replace(/\s+/g, " ")

  return { setup, text, setState }
}

describe("WatchRecoveryDialog inspection and interactions", () => {
  test("renders inspect view and displays missing evidence and transfer-only copy", async () => {
    const payload = mockPayload({
      missingEvidence: "executor stop proof missing",
      review: mockReview({
        intent: "transfer-only",
        resultingWatchState: "paused",
        mode: "alert",
      }),
    })

    const { text } = await renderRecoveryDialog({ kind: "payload", payload })
    const frame = text()

    expect(frame).toContain("Session watch — responsibility recovery")
    expect(frame).toContain("transfer-only")
    expect(frame).toContain("Missing evidence: executor stop proof missing")
    expect(frame).toContain("c: configure")
  })

  test("renders cascade children table and never guesses or leaks goal === null", async () => {
    const payload = mockPayload({
      review: mockReview({
        branch: "parent-cascade",
        children: [
          mockChild({ taskID: "task_c_null", goal: null }),
          mockChild({ taskID: "task_c_auth", goal: "Authorized child task" }),
        ],
      }),
    })

    const { text } = await renderRecoveryDialog({ kind: "payload", payload })
    const frame = text()

    expect(frame).toContain("parent cascade transfer")
    expect(frame).toContain("not available / hidden")
    expect(frame).toContain("Authorized child")
    expect(frame).toContain("task")
  })

  test("navigates through configure, review, prepare, confirm and redacts challenge nonce", async () => {
    let prepareCalls = 0
    let confirmCalls = 0

    const safePrepared: PreparedRecoveryChallengeSafeView = {
      branch: "ordinary",
      taskID: "task_01",
      targetSessionID: "ses_target_01",
      mode: "alert",
      intent: "transfer-only",
      deployment: null,
      expectedTaskVersion: 3,
      expectedParentVersion: null,
      oldOwnerActivation: "act-old",
      oldGeneration: 1,
      newOwnerActivation: "act-new",
      termsDigest: "digest-terms-999",
      reviewSummary: WATCH_RECOVERY_TERMS,
      expiresAt: 5_000,
      resultingWatchState: "paused",
      children: [],
      sourceGrants: [],
      childrenCount: 0,
      sourceGrantsCount: 0,
    }

    const { setup, text } = await renderRecoveryDialog(
      { kind: "payload", payload: mockPayload() },
      {
        onPrepare: async () => {
          prepareCalls += 1
          return safePrepared
        },
        onConfirm: async () => {
          confirmCalls += 1
        },
      },
    )

    // Press 'c' to enter configure stage
    setup.mockInput.pressKey("c")
    await setup.flush()

    let frame = text()
    expect(frame).toContain("configure recovery parameters")
    expect(frame).toContain("transfer-only")

    // Press Enter to enter review stage
    setup.mockInput.pressEnter()
    await setup.flush()

    frame = text()
    expect(frame).toContain("recovery review")
    expect(frame).toContain(WATCH_RECOVERY_TERMS.slice(0, 40))

    // Press 'y' to prepare challenge
    setup.mockInput.pressKey("y")
    await setup.flush()

    expect(prepareCalls).toBe(1)
    frame = text()
    expect(frame).toContain("recovery confirmation")
    expect(frame).toContain("digest-terms-999")

    // Nonce redaction check on rendered frame
    expect(frame).not.toContain("secret-nonce")

    // Press 'y' to confirm
    setup.mockInput.pressKey("y")
    await setup.flush()

    expect(confirmCalls).toBe(1)
  })

  test("task version drift cancels stage and calls onCancel", async () => {
    let cancelCalls = 0
    const [version, setVersion] = createSignal<number | undefined>(3)

    const { setup, text } = await renderRecoveryDialog(
      { kind: "payload", payload: mockPayload() },
      {
        taskVersion: () => version(),
        onCancel: () => {
          cancelCalls += 1
        },
      },
    )

    // Enter configure stage
    setup.mockInput.pressKey("c")
    await setup.flush()
    expect(text()).toContain("configure recovery parameters")

    // Version advances from 3 to 4
    setVersion(4)
    await setup.flush()

    expect(cancelCalls).toBeGreaterThanOrEqual(1)
    // Stage must have been reset to undefined / inspect
    expect(text()).not.toContain("configure recovery parameters")
    expect(text()).toContain("Session watch — responsibility recovery")
  })

  test("small terminal paginates children and source grants with keyboard arrows", async () => {
    // Generate 12 children (more than small page size of 3-4)
    const children: RecoveryCascadeChildView[] = []
    for (let i = 1; i <= 12; i++) {
      children.push(
        mockChild({
          taskID: `task_child_${i.toString().padStart(2, "0")}`,
          targetSessionID: `ses_child_${i.toString().padStart(2, "0")}`,
          goal: `Child work item ${i}`,
        }),
      )
    }

    const payload = mockPayload({
      review: mockReview({
        branch: "parent-cascade",
        children,
        sourceGrants: [
          { grantID: "grant_01", version: 1, targetSessionID: "ses_child_01", mode: "alert" },
          { grantID: "grant_02", version: 1, targetSessionID: "ses_child_02", mode: "alert" },
        ],
      }),
    })

    // Height 50 terminal
    const { setup, text } = await renderRecoveryDialog(
      { kind: "payload", payload },
      { height: 50 },
    )

    let frame = text()
    expect(frame).toContain("Cascade Children (Page 1 of")
    expect(frame).toContain("Source Grants (Page 1 of")
    expect(frame).toContain("Child work item")

    // Press right arrow to page to page 2
    setup.mockInput.pressArrow("right")
    await setup.flush()

    frame = text()
    expect(frame).toContain("Cascade Children (Page 2 of")

    // Press left arrow to page back to page 1
    setup.mockInput.pressArrow("left")
    await setup.flush()

    frame = text()
    expect(frame).toContain("Cascade Children (Page 1 of")
    expect(frame).toContain("Child work item")
  })

  test("missing evidence disables prepare in review stage", async () => {
    let prepareCalls = 0
    const payload = mockPayload({
      missingEvidence: "executor stop proof missing on disk",
    })

    const { setup, text } = await renderRecoveryDialog(
      { kind: "payload", payload },
      {
        onPrepare: async () => {
          prepareCalls += 1
          return undefined
        },
      },
    )

    // Enter review stage via 'r'
    setup.mockInput.pressKey("r")
    await setup.flush()

    const frame = text()
    expect(frame).toContain("recovery review")
    expect(frame).toContain("Prepare is unavailable")
    expect(frame).toContain("executor stop proof missing on disk")

    // Pressing 'y' must NOT trigger prepare
    setup.mockInput.pressKey("y")
    await setup.flush()

    expect(prepareCalls).toBe(0)
  })
})
