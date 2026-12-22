/**
 * Targeted tests for watch recovery content generation and formatting.
 *
 * Verifies view representations for ordinary, child-rebind, and parent-cascade
 * branches, ensuring goal === null is never leaked or guessed, missing evidence
 * is explicitly surfaced, intent distinctions are exact, and read-only invariants hold.
 */

import { describe, expect, test } from "bun:test"

import {
  type RecoveryCascadeChildView,
  type RecoveryReviewView,
  type WatchRecoveryPayload,
} from "../src/watch/recovery-contract.ts"
import { WATCH_RECOVERY_TERMS } from "../src/watch/recovery.ts"
import {
  ALERT_TRANSFER_ONLY_WAITS_INBOX_WARNING,
  watchRecoveryContent,
  RECOVERY_CASCADE_COLUMNS,
} from "../src/tui/watch-recovery.ts"
import { watchCapability, watchControls } from "../src/watch/view.ts"

const SELF = "ses_self0000"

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
    goal: "Target business task goal",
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

describe("watchRecoveryContent view generation", () => {
  test("loading state returns loading notice", () => {
    const content = watchRecoveryContent({
      state: { kind: "loading" },
      sessionID: SELF,
    })
    expect(content.title).toBe("Session watch — recovery")
    expect(content.contextLines).toContain("reading the recovery view…")
    expect(content.noteTone).toBe("muted")
    expect(content.rows).toHaveLength(0)
  })

  test("failed state returns error notice with reason", () => {
    const content = watchRecoveryContent({
      state: { kind: "failed", reason: "Connection to host failed" },
      sessionID: SELF,
    })
    expect(content.title).toBe("Session watch — recovery unavailable")
    expect(content.notes).toContain("Connection to host failed")
    expect(content.noteTone).toBe("error")
  })

  test("payload with ok: false shows failure code, reason, and no prompt note", () => {
    const content = watchRecoveryContent({
      state: {
        kind: "payload",
        payload: mockPayload({
          ok: false,
          failure: { code: "E_WATCH_UNAVAILABLE", reason: "Old executor not quiesced", detail: null },
          missingEvidence: "executor stop proof missing for gen 1",
        }),
      },
      sessionID: SELF,
    })
    expect(content.title).toBe("Session watch — recovery unavailable")
    expect(content.notes.some((n) => n.includes("E_WATCH_UNAVAILABLE: Old executor not quiesced"))).toBe(true)
    expect(content.notes.some((n) => n.includes("No prompt, model generation or interrupt was sent."))).toBe(true)
    expect(content.missingEvidence).toBe("executor stop proof missing for gen 1")
    expect(content.noteTone).toBe("error")
  })

  test("limited transfer-only view preserves paused state", () => {
    const payload = mockPayload({
      review: mockReview({
        branch: "ordinary",
        intent: "transfer-only",
        resultingWatchState: "paused",
        mode: "limited-correction",
        deployment: "single-host-same-location",
      }),
    })
    const content = watchRecoveryContent({
      state: { kind: "payload", payload },
      sessionID: SELF,
    })
    expect(content.title).toBe("Session watch — responsibility recovery")
    expect(content.contextLines.some((l) => l.includes("branch: ordinary transfer"))).toBe(true)
    expect(content.contextLines.some((l) => l.includes("transfer-only (watch remains paused"))).toBe(true)
    expect(content.contextLines.some((l) => l.includes("mode: limited-correction"))).toBe(true)
    expect(content.notes.some((n) => n.includes("3 cumulative attempts"))).toBe(true)
    expect(content.notes.some((n) => n.includes("Resulting watch state: paused"))).toBe(true)
  })

  test("limited transfer-only view with active task reflects active supervision", () => {
    const payload = mockPayload({
      review: mockReview({
        branch: "ordinary",
        intent: "transfer-only",
        resultingWatchState: "active",
        mode: "limited-correction",
        deployment: "single-host-same-location",
      }),
    })
    const content = watchRecoveryContent({
      state: { kind: "payload", payload },
      sessionID: SELF,
    })
    expect(content.contextLines.some((l) => l.includes("transfer-only (watch remains active for supervision"))).toBe(true)
    expect(content.notes.some((n) => n.includes("Resulting watch state: active"))).toBe(true)
  })

  test("alert transfer-only review discloses unchecked waits and refuses without claiming a pause", () => {
    const payload = mockPayload({
      review: mockReview({
        branch: "ordinary",
        intent: "transfer-only",
        resultingWatchState: null,
        mode: "alert",
      }),
      missingEvidence: "requires a trusted wait-ownership proof that excludes a new pending wait",
    })
    const content = watchRecoveryContent({
      state: { kind: "payload", payload },
      sessionID: SELF,
    })
    const disclosure = content.notes.find((n) => n.includes("target waits and host inbox state"))
    expect(disclosure).toBe(ALERT_TRANSFER_ONLY_WAITS_INBOX_WARNING)
    expect(disclosure).not.toContain("Missing evidence")
    expect(
      content.contextLines.some((l) =>
        l.includes("transfer-only (blocked: no trusted wait-ownership proof; watch state unchanged)"),
      ),
    ).toBe(true)
    expect(content.notes.some((n) => n.includes("Alert transfer-only is refused"))).toBe(true)
    expect(content.notes.some((n) => n.includes("Resulting watch state: unchanged by this review"))).toBe(true)
    expect(
      content.notes.some((n) =>
        n.includes("a previously prepared challenge is also not confirmable"),
      ),
    ).toBe(true)
    expect(content.notes.some((n) => n.includes("no transfer was prepared or confirmed"))).toBe(false)
    expect(content.notes.some((n) => n.includes("Resulting watch state: paused"))).toBe(false)
    expect(content.missingEvidence).toContain("trusted wait-ownership proof")
    expect(content.unavailable).toBe(true)
  })

  test("wait and inbox disclosure does not apply to limited correction or resume-monitoring", () => {
    const limited = watchRecoveryContent({
      state: {
        kind: "payload",
        payload: mockPayload({
          review: mockReview({ mode: "limited-correction", intent: "transfer-only" }),
        }),
      },
      sessionID: SELF,
    })
    expect(limited.notes.join("\n")).not.toContain("target waits and host inbox state")
    expect(limited.notes.join("\n")).toContain("Limited correction requires single-host-same-location")

    const resume = watchRecoveryContent({
      state: {
        kind: "payload",
        payload: mockPayload({
          review: mockReview({ mode: "alert", intent: "resume-monitoring" }),
        }),
      },
      sessionID: SELF,
    })
    expect(resume.notes.join("\n")).not.toContain("target waits and host inbox state")
    expect(resume.notes.join("\n")).toContain("Resume-monitoring requires a verified new observation baseline")
  })

  test("resume-monitoring shows clear notice that it is unsupported due to missing baseline", () => {
    const payload = mockPayload({
      review: mockReview({
        branch: "ordinary",
        intent: "resume-monitoring",
        resultingWatchState: "active",
      }),
    })
    const content = watchRecoveryContent({
      state: { kind: "payload", payload },
      sessionID: SELF,
    })
    expect(content.contextLines.some((l) => l.includes("resume-monitoring (unsupported in this build"))).toBe(true)
  })

  test("parent-cascade shows children table and never guesses or leaks goal when goal is null", () => {
    const childWithNullGoal = mockChild({ taskID: "task_c1", goal: null })
    const childWithGoal = mockChild({ taskID: "task_c2", goal: "Authorized private work" })
    const payload = mockPayload({
      review: mockReview({
        branch: "parent-cascade",
        parentTaskID: "task_parent_01",
        children: [childWithNullGoal, childWithGoal],
        sourceGrants: [
          { grantID: "grant_src_01", version: 2, targetSessionID: "ses_child_01", mode: "alert" },
        ],
      }),
    })
    const content = watchRecoveryContent({
      state: { kind: "payload", payload },
      sessionID: SELF,
    })
    expect(content.columns).toEqual(RECOVERY_CASCADE_COLUMNS)
    expect(content.rows).toHaveLength(2)

    // First child: goal is null -> must be explicitly "(not available / hidden)", not empty string
    const row1 = content.rows[0]!
    expect(row1[1]!.text).toBe("(not available / hidden)")
    expect(row1[1]!.text).not.toBe("")

    // Second child: goal is present
    const row2 = content.rows[1]!
    expect(row2[1]!.text).toBe("Authorized private work")

    // Context lines note cascade count
    expect(content.contextLines.some((l) => l.includes("children: 2"))).toBe(true)
    expect(content.notes.some((n) => n.includes("Child task_c1 goal is not available / hidden"))).toBe(true)
  })

  test("child-rebind shows parent and child relationship and derived grant details", () => {
    const payload = mockPayload({
      review: mockReview({
        branch: "child-rebind",
        parentTaskID: "task_p01",
        childTaskID: "task_c01",
        expectedTaskVersion: 3,
        expectedParentVersion: 5,
        sourceGrants: [
          { grantID: "grant_p_to_c", version: 1, targetSessionID: "ses_child_01", mode: "alert" },
        ],
      }),
    })
    const content = watchRecoveryContent({
      state: { kind: "payload", payload },
      sessionID: SELF,
    })
    expect(content.contextLines.some((l) => l.includes("parent task: task_p01 (v5)"))).toBe(true)
    expect(content.contextLines.some((l) => l.includes("child task: task_c01 (v3)"))).toBe(true)
  })

  test("quiescence distinguishes stopClosedAt null (no closure proof) from 0 (valid epoch)", () => {
    const childNullStop = mockChild({ taskID: "c_null_stop", stopClosedAt: null })
    const childZeroStop = mockChild({ taskID: "c_zero_stop", stopClosedAt: 0 })
    const payload = mockPayload({
      review: mockReview({
        branch: "parent-cascade",
        children: [childNullStop, childZeroStop],
      }),
    })
    const content = watchRecoveryContent({
      state: { kind: "payload", payload },
      sessionID: SELF,
    })
    const rowNull = content.rows[0]!
    const rowZero = content.rows[1]!
    expect(rowNull[4]!.text).toBe("no closure proof")
    expect(rowZero[4]!.text).toContain("closed 1970-01-01")
  })

  test("review with goal === null renders goal as (not available / hidden)", () => {
    const payload = mockPayload({
      review: mockReview({
        goal: null,
      }),
    })
    const content = watchRecoveryContent({
      state: { kind: "payload", payload },
      sessionID: SELF,
    })
    expect(content.contextLines.some((l) => l.includes("goal: (not available / hidden)"))).toBe(true)
  })
})
