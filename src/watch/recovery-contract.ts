/**
 * The controlled responsibility-recovery RPC contract.
 *
 * One sibling surface carries three explicitly named branches:
 * ordinary transfer, delegated child same-task rebind, and parent cascade.
 * The external request carries only the user's choices and branch identity;
 * the new owner, fresh one-hop facts, source set and host fence are injected
 * by this plugin instance. A raw challenge appears only in prepare.
 */

import type {
  WatchCapability,
  WatchControls,
  WatchMode,
  WatchTaskView,
  WatchedTaskState,
  WatchState,
} from "../domain/watch.ts"
import type { WatchFailureView } from "./contract.ts"
import type { RecoveryIntent } from "./recovery.ts"
import {
  capabilitySchema,
  controlsSchema,
  failureSchema,
  readWatchCapabilityView,
  readWatchControlsView,
  readWatchFailureView,
  readWatchTaskView,
  watchTaskSchema,
} from "./contract.ts"

export const WATCH_RECOVERY_UNAVAILABLE_REASON =
  "Responsibility recovery is a controlled transfer of the same task, not a resume and not a force takeover. It requires a persisted quiescence proof from the old executor, no unresolved attempt, the exact current task binding and an explicitly named new owner. Resume-monitoring needs a verified new observation baseline that this build does not have; limited correction needs a verified host observation runtime; alert transfer-only needs a trusted wait-ownership proof that this build does not have. The model-facing resume/transfer operations remain unavailable."

export type RecoveryBranch = "ordinary" | "child-rebind" | "parent-cascade"

export const RECOVERY_CHILD_LIMIT = 64
export const RECOVERY_SOURCE_GRANT_LIMIT = 64

export interface RecoveryCascadeChildView {
  readonly taskID: string
  readonly targetSessionID: string
  readonly ownerActivation: string
  readonly generation: number
  readonly version: number
  readonly watchState: WatchState
  readonly taskState: WatchedTaskState
  /** Null means no persisted closure; zero is a real epoch timestamp. */
  readonly stopClosedAt: number | null
  readonly sourceGrantID: string
  readonly sourceGrantVersion: number
  readonly sourceGrantState: "granted" | "revoked"
  readonly derivedGrantID: string | null
  readonly derivedGrantVersion: number | null
  readonly derivedGrantState: "granted" | "revoked" | null
  /** Only present when this caller is authorized to see the child's content. */
  readonly goal: string | null
}

export interface RecoverySourceGrantView {
  readonly grantID: string
  readonly version: number
  readonly targetSessionID: string
  readonly mode: WatchMode
}

export interface RecoveryReviewView {
  readonly terms: string
  readonly branch: RecoveryBranch
  readonly newOwnerActivation: string
  readonly newOwnerDescription: string
  readonly intent: RecoveryIntent
  readonly resultingWatchState: "active" | "paused" | null
  readonly targetSessionID: string
  /** Null means this caller may not see the child's content. */
  readonly goal: string | null
  readonly mode: WatchMode
  readonly deployment: "single-host-same-location" | null
  readonly expectedTaskVersion: number
  readonly expectedParentVersion: number | null
  readonly oldOwnerActivation: string
  readonly oldGeneration: number
  readonly parentTaskID: string | null
  readonly childTaskID: string | null
  readonly children: readonly RecoveryCascadeChildView[]
  readonly sourceGrants: readonly RecoverySourceGrantView[]
}

export interface RecoveryChallengeView {
  readonly challenge: string
  readonly branch: RecoveryBranch
  /** Primary task: ordinary task, rebinding child, or cascading parent. */
  readonly taskID: string
  readonly expectedTaskVersion: number
  readonly expectedParentVersion: number | null
  readonly oldOwnerActivation: string
  readonly oldGeneration: number
  readonly newOwnerActivation: string
  readonly targetSessionID: string
  readonly directory: string
  readonly peerScope: string
  readonly mode: WatchMode
  readonly intent: RecoveryIntent
  readonly deployment: "single-host-same-location" | null
  readonly parentTaskID: string | null
  readonly childTaskID: string | null
  readonly sourceGrantID: string | null
  readonly sourceGrantVersion: number | null
  readonly children: readonly RecoveryCascadeChildView[]
  readonly sourceGrants: readonly RecoverySourceGrantView[]
  readonly termsDigest: string
  readonly reviewSummary: string
  readonly expiresAt: number
}

export interface WatchRecoveryPayload {
  readonly ok: boolean
  readonly challenge: RecoveryChallengeView | null
  /** Primary task view: ordinary task, rebinding child, or cascading parent. */
  readonly task: WatchTaskView | null
  readonly capability: WatchCapability
  readonly controls: WatchControls
  readonly review: RecoveryReviewView | null
  readonly missingEvidence: string | null
  readonly failure: WatchFailureView | null
}

const sourceGrantSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    grantID: { type: "string", minLength: 1 },
    version: { type: "integer", minimum: 1 },
    targetSessionID: { type: "string", minLength: 1 },
    mode: { type: "string", enum: ["alert", "limited-correction"] },
  },
  required: ["grantID", "version", "targetSessionID", "mode"],
} as const

const cascadeChildSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    taskID: { type: "string", minLength: 1 },
    targetSessionID: { type: "string", minLength: 1 },
    ownerActivation: { type: "string", minLength: 1 },
    generation: { type: "integer", minimum: 1 },
    version: { type: "integer", minimum: 1 },
    watchState: { type: "string", enum: ["active", "paused", "ended"] },
    taskState: {
      type: "string",
      enum: ["not-started", "in-progress", "waiting", "blocked", "completed"],
    },
    stopClosedAt: { type: ["integer", "null"], minimum: 0 },
    sourceGrantID: { type: "string", minLength: 1 },
    sourceGrantVersion: { type: "integer", minimum: 1 },
    sourceGrantState: { type: "string", enum: ["granted", "revoked"] },
    derivedGrantID: { type: ["string", "null"] },
    derivedGrantVersion: { type: ["integer", "null"] },
    derivedGrantState: { type: ["string", "null"], enum: ["granted", "revoked", null] },
    goal: { type: ["string", "null"] },
  },
  required: [
    "taskID",
    "targetSessionID",
    "ownerActivation",
    "generation",
    "version",
    "watchState",
    "taskState",
    "stopClosedAt",
    "sourceGrantID",
    "sourceGrantVersion",
    "sourceGrantState",
    "derivedGrantID",
    "derivedGrantVersion",
    "derivedGrantState",
    "goal",
  ],
} as const

const reviewSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    terms: { type: "string" },
    branch: { type: "string", enum: ["ordinary", "child-rebind", "parent-cascade"] },
    newOwnerActivation: { type: "string", minLength: 1 },
    newOwnerDescription: { type: "string", minLength: 1 },
    intent: { type: "string", enum: ["transfer-only", "resume-monitoring"] },
    resultingWatchState: { type: ["string", "null"], enum: ["active", "paused", null] },
    targetSessionID: { type: "string", minLength: 1 },
    goal: { type: ["string", "null"] },
    mode: { type: "string", enum: ["alert", "limited-correction"] },
    deployment: { type: ["string", "null"], enum: ["single-host-same-location", null] },
    expectedTaskVersion: { type: "integer", minimum: 1 },
    expectedParentVersion: { type: ["integer", "null"], minimum: 1 },
    oldOwnerActivation: { type: "string", minLength: 1 },
    oldGeneration: { type: "integer", minimum: 1 },
    parentTaskID: { type: ["string", "null"] },
    childTaskID: { type: ["string", "null"] },
    children: { type: "array", items: cascadeChildSchema, maxItems: RECOVERY_CHILD_LIMIT },
    sourceGrants: { type: "array", items: sourceGrantSchema, maxItems: RECOVERY_SOURCE_GRANT_LIMIT },
  },
  required: [
    "terms",
    "branch",
    "newOwnerActivation",
    "newOwnerDescription",
    "intent",
    "resultingWatchState",
    "targetSessionID",
    "goal",
    "mode",
    "deployment",
    "expectedTaskVersion",
    "expectedParentVersion",
    "oldOwnerActivation",
    "oldGeneration",
    "parentTaskID",
    "childTaskID",
    "children",
    "sourceGrants",
  ],
} as const

const challengeSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    challenge: { type: "string", minLength: 1 },
    branch: { type: "string", enum: ["ordinary", "child-rebind", "parent-cascade"] },
    taskID: { type: "string", minLength: 1 },
    expectedTaskVersion: { type: "integer", minimum: 1 },
    expectedParentVersion: { type: ["integer", "null"], minimum: 1 },
    oldOwnerActivation: { type: "string", minLength: 1 },
    oldGeneration: { type: "integer", minimum: 1 },
    newOwnerActivation: { type: "string", minLength: 1 },
    targetSessionID: { type: "string", minLength: 1 },
    directory: { type: "string", minLength: 1 },
    peerScope: { type: "string", minLength: 1 },
    mode: { type: "string", enum: ["alert", "limited-correction"] },
    intent: { type: "string", enum: ["transfer-only", "resume-monitoring"] },
    deployment: { type: ["string", "null"], enum: ["single-host-same-location", null] },
    parentTaskID: { type: ["string", "null"] },
    childTaskID: { type: ["string", "null"] },
    sourceGrantID: { type: ["string", "null"] },
    sourceGrantVersion: { type: ["integer", "null"] },
    children: { type: "array", items: cascadeChildSchema, maxItems: RECOVERY_CHILD_LIMIT },
    sourceGrants: { type: "array", items: sourceGrantSchema, maxItems: RECOVERY_SOURCE_GRANT_LIMIT },
    termsDigest: { type: "string", minLength: 1 },
    reviewSummary: { type: "string" },
    expiresAt: { type: "integer", minimum: 0 },
  },
  required: [
    "challenge",
    "branch",
    "taskID",
    "expectedTaskVersion",
    "expectedParentVersion",
    "oldOwnerActivation",
    "oldGeneration",
    "newOwnerActivation",
    "targetSessionID",
    "directory",
    "peerScope",
    "mode",
    "intent",
    "deployment",
    "parentTaskID",
    "childTaskID",
    "sourceGrantID",
    "sourceGrantVersion",
    "children",
    "sourceGrants",
    "termsDigest",
    "reviewSummary",
    "expiresAt",
  ],
} as const

export const watchRecoveryRpcMethod = {
  input: {
    type: "object",
    additionalProperties: false,
    properties: {
      operation: { type: "string", enum: ["view", "prepare", "confirm"] },
      branch: { type: "string", enum: ["ordinary", "child-rebind", "parent-cascade"] },
      sessionID: { type: "string", minLength: 1 },
      taskID: { type: "string", minLength: 1 },
      parentTaskID: { type: "string", minLength: 1 },
      childTaskID: { type: "string", minLength: 1 },
      expectedVersion: { type: "integer", minimum: 1 },
      expectedParentVersion: { type: "integer", minimum: 1 },
      mode: { type: "string", enum: ["alert", "limited-correction"] },
      intent: { type: "string", enum: ["transfer-only", "resume-monitoring"] },
      deployment: { type: "string", enum: ["single-host-same-location"] },
      challenge: { type: "string", minLength: 1 },
      termsDigest: { type: "string", minLength: 1 },
    },
    required: ["operation", "sessionID", "mode", "intent"],
  },
  output: {
    type: "object",
    additionalProperties: false,
    properties: {
      ok: { type: "boolean" },
      challenge: { ...challengeSchema, type: ["object", "null"] },
      task: { ...watchTaskSchema, type: ["object", "null"] },
      capability: capabilitySchema,
      controls: controlsSchema,
      review: { ...reviewSchema, type: ["object", "null"] },
      missingEvidence: { type: ["string", "null"] },
      failure: { ...failureSchema, type: ["object", "null"] },
    },
    required: ["ok", "challenge", "task", "capability", "controls", "review", "missingEvidence", "failure"],
  },
} as const

export function readWatchRecoveryPayload(value: unknown): WatchRecoveryPayload | undefined {
  const record = asRecord(value)
  if (record === undefined) return undefined
  const ok = record["ok"]
  const challenge = record["challenge"] === null ? null : readChallenge(record["challenge"])
  const task = record["task"] === null ? null : readWatchTaskView(record["task"])
  const capability = readWatchCapabilityView(record["capability"])
  const controls = readWatchControlsView(record["controls"])
  const review = record["review"] === null ? null : readReview(record["review"])
  const missingEvidence = record["missingEvidence"]
  const failure = record["failure"] === null ? null : readWatchFailureView(record["failure"])
  if (typeof ok !== "boolean" || challenge === undefined || task === undefined) return undefined
  if (capability === undefined || controls === undefined || review === undefined) return undefined
  if (missingEvidence !== null && typeof missingEvidence !== "string") return undefined
  if (failure === undefined) return undefined
  return { ok, challenge, task, capability, controls, review, missingEvidence, failure }
}

function readBranch(value: unknown): RecoveryBranch | undefined {
  if (value === undefined) return "ordinary"
  if (value === "ordinary" || value === "child-rebind" || value === "parent-cascade") {
    return value
  }
  return undefined
}

function readReview(value: unknown): RecoveryReviewView | undefined {
  const record = asRecord(value)
  if (record === undefined) return undefined
  const branch = readBranch(record["branch"])
  if (branch === undefined) return undefined
  const terms = record["terms"]
  const newOwnerActivation = record["newOwnerActivation"]
  const newOwnerDescription = record["newOwnerDescription"]
  const intent = record["intent"]
  const resultingWatchState = record["resultingWatchState"]
  const targetSessionID = record["targetSessionID"]
  const goal = record["goal"]
  const mode = record["mode"]
  const deployment = record["deployment"]
  const expectedTaskVersion = record["expectedTaskVersion"]
  const expectedParentVersion = record["expectedParentVersion"] ?? null
  const oldOwnerActivation = record["oldOwnerActivation"]
  const oldGeneration = record["oldGeneration"]
  const parentTaskID = record["parentTaskID"] ?? null
  const childTaskID = record["childTaskID"] ?? null
  const children = readCascadeChildren(record["children"] ?? [])
  const sourceGrants = readSourceGrants(record["sourceGrants"] ?? [])
  if (typeof terms !== "string" || typeof newOwnerActivation !== "string") return undefined
  if (typeof newOwnerDescription !== "string" || typeof targetSessionID !== "string") return undefined
  if (intent !== "transfer-only" && intent !== "resume-monitoring") return undefined
  if (resultingWatchState !== "active" && resultingWatchState !== "paused" && resultingWatchState !== null) {
    return undefined
  }
  if (goal !== null && typeof goal !== "string") return undefined
  if (mode !== "alert" && mode !== "limited-correction") return undefined
  if (deployment !== "single-host-same-location" && deployment !== null) return undefined
  if (!isPositiveInteger(expectedTaskVersion) || typeof oldOwnerActivation !== "string") return undefined
  if (!isPositiveInteger(oldGeneration)) return undefined
  if (expectedParentVersion !== null && !isPositiveInteger(expectedParentVersion)) return undefined
  if (parentTaskID !== null && typeof parentTaskID !== "string") return undefined
  if (childTaskID !== null && typeof childTaskID !== "string") return undefined
  if (children === undefined || sourceGrants === undefined) return undefined
  if (!branchConsistent(branch, parentTaskID, childTaskID, expectedParentVersion, children, sourceGrants, null, null)) {
    return undefined
  }
  return {
    terms,
    branch,
    newOwnerActivation,
    newOwnerDescription,
    intent,
    resultingWatchState,
    targetSessionID,
    goal,
    mode,
    deployment,
    expectedTaskVersion,
    expectedParentVersion,
    oldOwnerActivation,
    oldGeneration,
    parentTaskID,
    childTaskID,
    children,
    sourceGrants,
  }
}

function readChallenge(value: unknown): RecoveryChallengeView | undefined {
  const record = asRecord(value)
  if (record === undefined) return undefined
  const branch = readBranch(record["branch"])
  if (branch === undefined) return undefined
  const challenge = record["challenge"]
  const taskID = record["taskID"]
  const expectedTaskVersion = record["expectedTaskVersion"]
  const expectedParentVersion = record["expectedParentVersion"] ?? null
  const oldOwnerActivation = record["oldOwnerActivation"]
  const oldGeneration = record["oldGeneration"]
  const newOwnerActivation = record["newOwnerActivation"]
  const targetSessionID = record["targetSessionID"]
  const directory = record["directory"]
  const peerScope = record["peerScope"]
  const mode = record["mode"]
  const intent = record["intent"]
  const deployment = record["deployment"]
  const parentTaskID = record["parentTaskID"] ?? null
  const childTaskID = record["childTaskID"] ?? null
  const sourceGrantID = record["sourceGrantID"] ?? null
  const sourceGrantVersion = record["sourceGrantVersion"] ?? null
  const children = readCascadeChildren(record["children"] ?? [])
  const sourceGrants = readSourceGrants(record["sourceGrants"] ?? [])
  const termsDigest = record["termsDigest"]
  const reviewSummary = record["reviewSummary"]
  const expiresAt = record["expiresAt"]
  if (typeof challenge !== "string" || typeof taskID !== "string") return undefined
  if (!isPositiveInteger(expectedTaskVersion) || typeof oldOwnerActivation !== "string") return undefined
  if (!isPositiveInteger(oldGeneration) || typeof newOwnerActivation !== "string") return undefined
  if (typeof targetSessionID !== "string" || typeof directory !== "string") return undefined
  if (typeof peerScope !== "string" || (mode !== "alert" && mode !== "limited-correction")) return undefined
  if (intent !== "transfer-only" && intent !== "resume-monitoring") return undefined
  if (deployment !== "single-host-same-location" && deployment !== null) return undefined
  if (expectedParentVersion !== null && !isPositiveInteger(expectedParentVersion)) return undefined
  if (parentTaskID !== null && typeof parentTaskID !== "string") return undefined
  if (childTaskID !== null && typeof childTaskID !== "string") return undefined
  if (sourceGrantID !== null && typeof sourceGrantID !== "string") return undefined
  if (sourceGrantVersion !== null && !isPositiveInteger(sourceGrantVersion)) return undefined
  if (children === undefined || sourceGrants === undefined) return undefined
  if (typeof termsDigest !== "string" || typeof reviewSummary !== "string") return undefined
  if (typeof expiresAt !== "number" || !Number.isSafeInteger(expiresAt) || expiresAt < 0) return undefined
  if (
    !branchConsistent(
      branch,
      parentTaskID,
      childTaskID,
      expectedParentVersion,
      children,
      sourceGrants,
      taskID,
      sourceGrantID === null || sourceGrantVersion === null
        ? null
        : { grantID: sourceGrantID, version: sourceGrantVersion },
    )
  ) {
    return undefined
  }
  return {
    challenge,
    branch,
    taskID,
    expectedTaskVersion,
    expectedParentVersion,
    oldOwnerActivation,
    oldGeneration,
    newOwnerActivation,
    targetSessionID,
    directory,
    peerScope,
    mode,
    intent,
    deployment,
    parentTaskID,
    childTaskID,
    sourceGrantID,
    sourceGrantVersion,
    children,
    sourceGrants,
    termsDigest,
    reviewSummary,
    expiresAt,
  }
}

function readCascadeChildren(value: unknown): readonly RecoveryCascadeChildView[] | undefined {
  if (!Array.isArray(value) || value.length > RECOVERY_CHILD_LIMIT) return undefined
  const children: RecoveryCascadeChildView[] = []
  for (const candidate of value) {
    const record = asRecord(candidate)
    if (record === undefined) return undefined
    const taskID = record["taskID"]
    const targetSessionID = record["targetSessionID"]
    const ownerActivation = record["ownerActivation"]
    const generation = record["generation"]
    const version = record["version"]
    const watchState = record["watchState"]
    const taskState = record["taskState"]
    const stopClosedAt = record["stopClosedAt"]
    const sourceGrantID = record["sourceGrantID"]
    const sourceGrantVersion = record["sourceGrantVersion"]
    const sourceGrantState = record["sourceGrantState"]
    const derivedGrantID = record["derivedGrantID"]
    const derivedGrantVersion = record["derivedGrantVersion"]
    const derivedGrantState = record["derivedGrantState"]
    const goal = record["goal"]
    if (typeof taskID !== "string" || typeof targetSessionID !== "string") return undefined
    if (typeof ownerActivation !== "string" || !isPositiveInteger(generation)) return undefined
    if (!isPositiveInteger(version)) return undefined
    if (watchState !== "active" && watchState !== "paused" && watchState !== "ended") return undefined
    if (
      taskState !== "not-started" &&
      taskState !== "in-progress" &&
      taskState !== "waiting" &&
      taskState !== "blocked" &&
      taskState !== "completed"
    ) {
      return undefined
    }
    if (
      stopClosedAt !== null &&
      (typeof stopClosedAt !== "number" || !Number.isSafeInteger(stopClosedAt) || stopClosedAt < 0)
    ) {
      return undefined
    }
    if (typeof sourceGrantID !== "string" || !isPositiveInteger(sourceGrantVersion)) return undefined
    if (sourceGrantState !== "granted" && sourceGrantState !== "revoked") return undefined
    const derivedAllNull =
      derivedGrantID === null && derivedGrantVersion === null && derivedGrantState === null
    const derivedAllPresent =
      typeof derivedGrantID === "string" &&
      isPositiveInteger(derivedGrantVersion) &&
      (derivedGrantState === "granted" || derivedGrantState === "revoked")
    if (!derivedAllNull && !derivedAllPresent) return undefined
    if (goal !== null && typeof goal !== "string") return undefined
    children.push({
      taskID,
      targetSessionID,
      ownerActivation,
      generation,
      version,
      watchState,
      taskState,
      stopClosedAt,
      sourceGrantID,
      sourceGrantVersion,
      sourceGrantState,
      derivedGrantID,
      derivedGrantVersion,
      derivedGrantState,
      goal,
    })
  }
  return children
}

function readSourceGrants(value: unknown): readonly RecoverySourceGrantView[] | undefined {
  if (!Array.isArray(value) || value.length > RECOVERY_SOURCE_GRANT_LIMIT) return undefined
  const grants: RecoverySourceGrantView[] = []
  for (const candidate of value) {
    const record = asRecord(candidate)
    if (record === undefined) return undefined
    const grantID = record["grantID"]
    const version = record["version"]
    const targetSessionID = record["targetSessionID"]
    const mode = record["mode"]
    if (typeof grantID !== "string" || !isPositiveInteger(version)) return undefined
    if (typeof targetSessionID !== "string") return undefined
    if (mode !== "alert" && mode !== "limited-correction") return undefined
    grants.push({ grantID, version, targetSessionID, mode })
  }
  return grants
}

function branchConsistent(
  branch: RecoveryBranch,
  parentTaskID: string | null,
  childTaskID: string | null,
  expectedParentVersion: number | null,
  children: readonly RecoveryCascadeChildView[],
  sourceGrants: readonly RecoverySourceGrantView[],
  taskID: string | null,
  sourceGrant: { readonly grantID: string; readonly version: number } | null,
): boolean {
  if (branch === "ordinary") {
    return (
      parentTaskID === null &&
      childTaskID === null &&
      expectedParentVersion === null &&
      children.length === 0 &&
      sourceGrants.length === 0 &&
      sourceGrant === null
    )
  }
  if (branch === "child-rebind") {
    return (
      parentTaskID !== null &&
      childTaskID !== null &&
      expectedParentVersion !== null &&
      (taskID === null || taskID === childTaskID) &&
      children.length === 0 &&
      sourceGrants.length <= 1 &&
      (sourceGrant === null ||
        sourceGrants.length === 0 ||
        sourceGrants[0]?.grantID === sourceGrant.grantID)
    )
  }
  return (
    parentTaskID !== null &&
    childTaskID === null &&
    expectedParentVersion === null &&
    (taskID === null || taskID === parentTaskID) &&
    sourceGrant === null
  )
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}
