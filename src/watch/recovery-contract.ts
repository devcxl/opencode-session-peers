/**
 * The controlled responsibility-recovery RPC contract.
 *
 * This is a sibling of `watchGrant`/`watchDelegation`, not a widening of the
 * model tool. The external request carries only the user's choices; the new
 * owner, fresh location/scope and host fence are injected by this plugin
 * instance. The raw challenge appears only in the prepare response and the
 * private closure; view and normal watch surfaces never carry it.
 */

import type {
  WatchCapability,
  WatchControls,
  WatchMode,
  WatchTaskView,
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
  "Responsibility recovery is a controlled transfer of the same task, not a resume and not a force takeover. It requires a persisted quiescence proof from the old executor, no unresolved attempt, the exact current task binding and an explicitly named new owner. Resume-monitoring needs a verified new observation baseline that this build does not have; limited correction needs a verified host observation runtime. The model-facing resume/transfer operations remain unavailable."

export interface RecoveryReviewView {
  readonly terms: string
  readonly newOwnerActivation: string
  readonly newOwnerDescription: string
  readonly intent: RecoveryIntent
  readonly resultingWatchState: "active" | "paused" | null
  readonly targetSessionID: string
  readonly goal: string
  readonly mode: WatchMode
  readonly deployment: "single-host-same-location" | null
  readonly expectedTaskVersion: number
  readonly oldOwnerActivation: string
  readonly oldGeneration: number
}

export interface RecoveryChallengeView {
  readonly challenge: string
  readonly taskID: string
  readonly expectedTaskVersion: number
  readonly oldOwnerActivation: string
  readonly oldGeneration: number
  readonly newOwnerActivation: string
  readonly targetSessionID: string
  readonly directory: string
  readonly peerScope: string
  readonly mode: WatchMode
  readonly intent: RecoveryIntent
  readonly deployment: "single-host-same-location" | null
  readonly termsDigest: string
  readonly reviewSummary: string
  readonly expiresAt: number
}

export interface WatchRecoveryPayload {
  readonly ok: boolean
  readonly challenge: RecoveryChallengeView | null
  readonly task: WatchTaskView | null
  readonly capability: WatchCapability
  readonly controls: WatchControls
  readonly review: RecoveryReviewView | null
  readonly missingEvidence: string | null
  readonly failure: WatchFailureView | null
}

const reviewSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    terms: { type: "string" },
    newOwnerActivation: { type: "string", minLength: 1 },
    newOwnerDescription: { type: "string", minLength: 1 },
    intent: { type: "string", enum: ["transfer-only", "resume-monitoring"] },
    resultingWatchState: { type: ["string", "null"], enum: ["active", "paused", null] },
    targetSessionID: { type: "string", minLength: 1 },
    goal: { type: "string" },
    mode: { type: "string", enum: ["alert", "limited-correction"] },
    deployment: { type: ["string", "null"], enum: ["single-host-same-location", null] },
    expectedTaskVersion: { type: "integer", minimum: 1 },
    oldOwnerActivation: { type: "string", minLength: 1 },
    oldGeneration: { type: "integer", minimum: 1 },
  },
  required: [
    "terms",
    "newOwnerActivation",
    "newOwnerDescription",
    "intent",
    "resultingWatchState",
    "targetSessionID",
    "goal",
    "mode",
    "deployment",
    "expectedTaskVersion",
    "oldOwnerActivation",
    "oldGeneration",
  ],
} as const

const challengeSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    challenge: { type: "string", minLength: 1 },
    taskID: { type: "string", minLength: 1 },
    expectedTaskVersion: { type: "integer", minimum: 1 },
    oldOwnerActivation: { type: "string", minLength: 1 },
    oldGeneration: { type: "integer", minimum: 1 },
    newOwnerActivation: { type: "string", minLength: 1 },
    targetSessionID: { type: "string", minLength: 1 },
    directory: { type: "string", minLength: 1 },
    peerScope: { type: "string", minLength: 1 },
    mode: { type: "string", enum: ["alert", "limited-correction"] },
    intent: { type: "string", enum: ["transfer-only", "resume-monitoring"] },
    deployment: { type: ["string", "null"], enum: ["single-host-same-location", null] },
    termsDigest: { type: "string", minLength: 1 },
    reviewSummary: { type: "string" },
    expiresAt: { type: "integer", minimum: 0 },
  },
  required: [
    "challenge",
    "taskID",
    "expectedTaskVersion",
    "oldOwnerActivation",
    "oldGeneration",
    "newOwnerActivation",
    "targetSessionID",
    "directory",
    "peerScope",
    "mode",
    "intent",
    "deployment",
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
      sessionID: { type: "string", minLength: 1 },
      taskID: { type: "string", minLength: 1 },
      expectedVersion: { type: "integer", minimum: 1 },
      mode: { type: "string", enum: ["alert", "limited-correction"] },
      intent: { type: "string", enum: ["transfer-only", "resume-monitoring"] },
      deployment: { type: "string", enum: ["single-host-same-location"] },
      challenge: { type: "string", minLength: 1 },
      termsDigest: { type: "string", minLength: 1 },
    },
    required: ["operation", "sessionID", "taskID", "mode", "intent"],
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
    required: [
      "ok",
      "challenge",
      "task",
      "capability",
      "controls",
      "review",
      "missingEvidence",
      "failure",
    ],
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

function readReview(value: unknown): RecoveryReviewView | undefined {
  const record = asRecord(value)
  if (record === undefined) return undefined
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
  const oldOwnerActivation = record["oldOwnerActivation"]
  const oldGeneration = record["oldGeneration"]
  if (typeof terms !== "string" || typeof newOwnerActivation !== "string") return undefined
  if (typeof newOwnerDescription !== "string" || typeof targetSessionID !== "string") return undefined
  if (intent !== "transfer-only" && intent !== "resume-monitoring") return undefined
  if (resultingWatchState !== "active" && resultingWatchState !== "paused" && resultingWatchState !== null) {
    return undefined
  }
  if (typeof goal !== "string" || (mode !== "alert" && mode !== "limited-correction")) return undefined
  if (deployment !== "single-host-same-location" && deployment !== null) return undefined
  if (!isPositiveInteger(expectedTaskVersion) || typeof oldOwnerActivation !== "string") return undefined
  if (!isPositiveInteger(oldGeneration)) return undefined
  return {
    terms,
    newOwnerActivation,
    newOwnerDescription,
    intent,
    resultingWatchState,
    targetSessionID,
    goal,
    mode,
    deployment,
    expectedTaskVersion,
    oldOwnerActivation,
    oldGeneration,
  }
}

function readChallenge(value: unknown): RecoveryChallengeView | undefined {
  const record = asRecord(value)
  if (record === undefined) return undefined
  const challenge = record["challenge"]
  const taskID = record["taskID"]
  const expectedTaskVersion = record["expectedTaskVersion"]
  const oldOwnerActivation = record["oldOwnerActivation"]
  const oldGeneration = record["oldGeneration"]
  const newOwnerActivation = record["newOwnerActivation"]
  const targetSessionID = record["targetSessionID"]
  const directory = record["directory"]
  const peerScope = record["peerScope"]
  const mode = record["mode"]
  const intent = record["intent"]
  const deployment = record["deployment"]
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
  if (typeof termsDigest !== "string" || typeof reviewSummary !== "string") return undefined
  if (typeof expiresAt !== "number" || !Number.isSafeInteger(expiresAt) || expiresAt < 0) return undefined
  return {
    challenge,
    taskID,
    expectedTaskVersion,
    oldOwnerActivation,
    oldGeneration,
    newOwnerActivation,
    targetSessionID,
    directory,
    peerScope,
    mode,
    intent,
    deployment,
    termsDigest,
    reviewSummary,
    expiresAt,
  }
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}
