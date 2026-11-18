/**
 * The stable recovery contract shape: one sibling input with explicit branches,
 * backward-compatible ordinary defaults, and a reader that never invents a
 * challenge or child content.
 */

import { describe, expect, test } from "bun:test"

import {
  readWatchRecoveryPayload,
  watchRecoveryRpcMethod,
  type RecoveryCascadeChildView,
  type RecoveryReviewView,
} from "../src/watch/recovery-contract.ts"
import { watchCapability, watchControls } from "../src/watch/view.ts"

function child(overrides: Partial<RecoveryCascadeChildView> = {}): RecoveryCascadeChildView {
  return {
    taskID: "task-child",
    targetSessionID: "ses_child",
    ownerActivation: "act-old",
    generation: 1,
    version: 3,
    watchState: "paused",
    taskState: "in-progress",
    stopClosedAt: 1_000,
    sourceGrantID: "grant-old",
    sourceGrantVersion: 1,
    sourceGrantState: "granted",
    derivedGrantID: "derived-old",
    derivedGrantVersion: 1,
    derivedGrantState: "granted",
    goal: null,
    ...overrides,
  }
}

function review(overrides: Partial<RecoveryReviewView> = {}): RecoveryReviewView {
  return {
    terms: "terms",
    branch: "ordinary",
    newOwnerActivation: "act-new",
    newOwnerDescription: "this plugin instance at this location",
    intent: "transfer-only",
    resultingWatchState: "paused",
    targetSessionID: "ses_parent",
    goal: "parent goal",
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

function payload(reviewValue: RecoveryReviewView) {
  return {
    ok: true,
    challenge: null,
    task: null,
    capability: watchCapability(),
    controls: watchControls(null),
    review: reviewValue,
    missingEvidence: null,
    failure: null,
  }
}

describe("recovery contract", () => {
  test("the input exposes one branch discriminator and no model authority fields", () => {
    const properties = watchRecoveryRpcMethod.input.properties
    expect(properties).toMatchObject({
      operation: { enum: ["view", "prepare", "confirm"] },
      branch: { enum: ["ordinary", "child-rebind", "parent-cascade"] },
      parentTaskID: { type: "string" },
      childTaskID: { type: "string" },
      expectedParentVersion: { type: "integer" },
    })
    expect(watchRecoveryRpcMethod.input.required).toEqual(["operation", "sessionID", "mode", "intent"])
    expect(watchRecoveryRpcMethod.input.additionalProperties).toBe(false)
  })

  test("ordinary review keeps its old shape and defaults the branch", () => {
    const legacy = review()
    const parsed = readWatchRecoveryPayload(payload(legacy))
    expect(parsed).toBeDefined()
    expect(parsed?.review).toMatchObject({
      branch: "ordinary",
      parentTaskID: null,
      childTaskID: null,
      expectedParentVersion: null,
      children: [],
      sourceGrants: [],
    })
  })

  test("child-rebind and cascade reviews carry bounded explicit sets", () => {
    const childReview = readWatchRecoveryPayload(
      payload(
        review({
          branch: "child-rebind",
          parentTaskID: "task-parent",
          childTaskID: "task-child",
          expectedParentVersion: 4,
          sourceGrants: [
            { grantID: "grant-new", version: 2, targetSessionID: "ses_child", mode: "limited-correction" },
          ],
        }),
      ),
    )
    expect(childReview?.review).toMatchObject({
      branch: "child-rebind",
      parentTaskID: "task-parent",
      childTaskID: "task-child",
      expectedParentVersion: 4,
      children: [],
    })

    const cascadeReview = readWatchRecoveryPayload(
      payload(
        review({
          branch: "parent-cascade",
          parentTaskID: "task-parent",
          children: [child(), child({ taskID: "task-child-2", goal: null })],
          sourceGrants: [
            { grantID: "grant-a", version: 1, targetSessionID: "ses_child", mode: "limited-correction" },
            { grantID: "grant-b", version: 1, targetSessionID: "ses_child-2", mode: "alert" },
          ],
        }),
      ),
    )
    expect(cascadeReview?.review?.children).toHaveLength(2)
    expect(cascadeReview?.review?.sourceGrants).toHaveLength(2)
    expect(cascadeReview?.review?.children[0]?.goal).toBeNull()
  })

  test("explicit unknown branches and inconsistent branch fields are rejected", () => {
    const unknown = { ...review(), branch: "typo" as never }
    expect(readWatchRecoveryPayload(payload(unknown))).toBeUndefined()
    const nullBranch = { ...review(), branch: null as never }
    expect(readWatchRecoveryPayload(payload(nullBranch))).toBeUndefined()

    expect(
      readWatchRecoveryPayload(
        payload(review({ branch: "child-rebind", parentTaskID: "task-parent", childTaskID: null })),
      ),
    ).toBeUndefined()
    expect(
      readWatchRecoveryPayload(
        payload(
          review({
            branch: "child-rebind",
            parentTaskID: "task-parent",
            childTaskID: "task-child",
            expectedParentVersion: null,
          }),
        ),
      ),
    ).toBeUndefined()
    expect(
      readWatchRecoveryPayload(payload(review({ parentTaskID: "task-parent" }))),
    ).toBeUndefined()
    expect(
      readWatchRecoveryPayload(
        payload(
          review({
            branch: "parent-cascade",
            parentTaskID: "task-parent",
            childTaskID: "task-child",
            children: [],
            sourceGrants: [],
          }),
        ),
      ),
    ).toBeUndefined()

    const partial = child({ derivedGrantVersion: null })
    const partialReview = readWatchRecoveryPayload(
      payload(
        review({
          branch: "parent-cascade",
          parentTaskID: "task-parent",
          children: [partial],
          sourceGrants: [],
        }),
      ),
    )
    expect(partialReview).toBeUndefined()
  })

  test("challenge reader also enforces branch ids and derived pairs", () => {
    const base = {
      challenge: "nonce",
      branch: "ordinary",
      taskID: "task-child",
      expectedTaskVersion: 3,
      expectedParentVersion: null,
      oldOwnerActivation: "act-old",
      oldGeneration: 1,
      newOwnerActivation: "act-new",
      targetSessionID: "ses_child",
      directory: "/tmp/project",
      peerScope: "scope",
      mode: "alert",
      intent: "transfer-only",
      deployment: null,
      parentTaskID: null,
      childTaskID: null,
      sourceGrantID: null,
      sourceGrantVersion: null,
      children: [],
      sourceGrants: [],
      termsDigest: "digest",
      reviewSummary: "terms",
      expiresAt: 2_000,
    }
    const valid = { ...payload(review()), challenge: base }
    expect(readWatchRecoveryPayload(valid)).toBeDefined()
    expect(
      readWatchRecoveryPayload({
        ...valid,
        challenge: { ...base, branch: "child-rebind", parentTaskID: "task-parent", childTaskID: "task-child" },
      }),
    ).toBeUndefined()
    expect(
      readWatchRecoveryPayload({
        ...valid,
        challenge: {
          ...base,
          branch: "parent-cascade",
          parentTaskID: "task-parent",
          taskID: "task-child",
        },
      }),
    ).toBeUndefined()
  })

  test("nullable proof and redacted goal are explicit, not fake facts", () => {
    const parsed = readWatchRecoveryPayload(
      payload(
        review({
          branch: "parent-cascade",
          parentTaskID: "task-parent",
          goal: null,
          children: [child({ stopClosedAt: null, goal: null })],
          sourceGrants: [],
        }),
      ),
    )
    expect(parsed?.review).toMatchObject({
      goal: null,
      children: [{ stopClosedAt: null, goal: null }],
    })
    const invalid = child({ stopClosedAt: -1 })
    expect(
      readWatchRecoveryPayload(
        payload(
          review({
            branch: "parent-cascade",
            parentTaskID: "task-parent",
            children: [invalid],
            sourceGrants: [],
          }),
        ),
      ),
    ).toBeUndefined()
  })
})
