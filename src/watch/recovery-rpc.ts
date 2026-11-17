/**
 * The controlled responsibility-recovery channel.
 *
 * It is a sibling of `watchGrant`, separate from the model-facing `watch` tool
 * and the `/peers-watch` command. The external request carries only the user's
 * choices; the new owner is this plugin instance, and location/scope/host facts
 * come from the service's fresh ports. Only `prepare` returns the raw challenge.
 */

import type { SessionLookup } from "../host/session.ts"
import { sessionAtLocation } from "./access.ts"
import type { WatchApplication, WatchRecoveryOutcome } from "./service.ts"
import { watchCapability, watchControls } from "./view.ts"
import type {
  RecoveryChallengeView,
  WatchRecoveryPayload,
} from "./recovery-contract.ts"
import type { RecoveryIntent } from "./recovery.ts"
import type { WatchMode } from "../domain/watch.ts"

export interface WatchRecoveryRpcDeps {
  readonly enabled: boolean
  readonly watch?: WatchApplication
  readonly sessions: SessionLookup
  readonly directory: string
  /** Fresh location/scope read; used again after each awaited caller check. */
  readonly scopeFor?: (
    sessionID: string,
  ) => Promise<{ readonly directory: string; readonly peerScope: string } | null>
}

export async function watchRecoveryRpc(
  deps: WatchRecoveryRpcDeps,
  input: unknown,
): Promise<WatchRecoveryPayload> {
  const request = readRequest(input)
  if (!request.ok) return failure("E_WATCH_INVALID", request.reason)
  if (!deps.enabled || deps.watch === undefined) {
    return failure("E_WATCH_DISABLED", "Session peers is disabled by configuration.")
  }
  const inScope = async (): Promise<boolean> => {
    if (!(await sessionAtLocation(deps.sessions, request.value.sessionID, deps.directory))) {
      return false
    }
    if (deps.scopeFor === undefined) return true
    const scope = await deps.scopeFor(request.value.sessionID)
    return scope !== null && scope.directory === deps.directory
  }
  if (!(await inScope())) {
    return failure(
      "E_WATCH_NOT_FOUND",
      `This location does not serve session "${request.value.sessionID}".`,
    )
  }
  // Re-read the caller's location/scope after the awaits above; a session can
  // move between checks, and this is also the fresh one-hop foundation for the
  // delegated source/child branch.
  if (!(await inScope())) {
    return failure(
      "E_WATCH_NOT_FOUND",
      `This location does not serve session "${request.value.sessionID}".`,
    )
  }
  const watch = deps.watch
  if (watch.isClosing()) {
    return failure("E_WATCH_UNAVAILABLE", "The watch application is closing; no recovery action was taken.")
  }
  switch (request.value.operation) {
    case "view":
      return payload(
        await watch.viewRecovery({
          callerSessionID: request.value.sessionID,
          taskID: request.value.taskID,
          mode: request.value.mode,
          intent: request.value.intent,
          ...(request.value.deployment === undefined ? {} : { deployment: request.value.deployment }),
        }),
      )
    case "prepare":
      if (request.value.expectedVersion === undefined) {
        return failure("E_WATCH_INVALID", "prepare needs expectedVersion")
      }
      return payload(
        await watch.prepareRecovery({
          callerSessionID: request.value.sessionID,
          taskID: request.value.taskID,
          expectedVersion: request.value.expectedVersion,
          mode: request.value.mode,
          intent: request.value.intent,
          ...(request.value.deployment === undefined ? {} : { deployment: request.value.deployment }),
        }),
      )
    case "confirm":
      if (
        request.value.expectedVersion === undefined ||
        request.value.challenge === undefined ||
        request.value.termsDigest === undefined
      ) {
        return failure("E_WATCH_INVALID", "confirm needs expectedVersion, challenge and termsDigest")
      }
      return payload(
        await watch.confirmRecovery({
          callerSessionID: request.value.sessionID,
          taskID: request.value.taskID,
          expectedVersion: request.value.expectedVersion,
          challenge: request.value.challenge,
          termsDigest: request.value.termsDigest,
          mode: request.value.mode,
          intent: request.value.intent,
          ...(request.value.deployment === undefined ? {} : { deployment: request.value.deployment }),
        }),
      )
  }
}

interface Request {
  readonly operation: "view" | "prepare" | "confirm"
  readonly sessionID: string
  readonly taskID: string
  readonly expectedVersion?: number
  readonly mode: WatchMode
  readonly intent: RecoveryIntent
  readonly deployment?: "single-host-same-location"
  readonly challenge?: string
  readonly termsDigest?: string
}

type Parsed = { readonly ok: true; readonly value: Request } | { readonly ok: false; readonly reason: string }

function readRequest(input: unknown): Parsed {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return { ok: false, reason: "the watchRecovery method needs an object" }
  }
  const record = input as Record<string, unknown>
  const operation = record["operation"]
  if (operation !== "view" && operation !== "prepare" && operation !== "confirm") {
    return { ok: false, reason: "operation must be view, prepare or confirm" }
  }
  const allowed =
    operation === "view"
      ? new Set(["operation", "sessionID", "taskID", "mode", "intent", "deployment"])
      : operation === "prepare"
        ? new Set([
            "operation",
            "sessionID",
            "taskID",
            "expectedVersion",
            "mode",
            "intent",
            "deployment",
          ])
        : new Set([
            "operation",
            "sessionID",
            "taskID",
            "expectedVersion",
            "mode",
            "intent",
            "deployment",
            "challenge",
            "termsDigest",
          ])
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) {
      return { ok: false, reason: `watchRecovery.${key} is not valid for ${operation}` }
    }
  }
  const sessionID = readString(record["sessionID"])
  const taskID = readString(record["taskID"])
  if (sessionID === undefined || taskID === undefined) {
    return { ok: false, reason: "sessionID and taskID must be non-empty strings" }
  }
  const mode = record["mode"]
  if (mode !== "alert" && mode !== "limited-correction") {
    return { ok: false, reason: "mode must be alert or limited-correction" }
  }
  const intent = record["intent"]
  if (intent !== "transfer-only" && intent !== "resume-monitoring") {
    return { ok: false, reason: "intent must be transfer-only or resume-monitoring" }
  }
  const deployment = record["deployment"]
  if (deployment !== undefined && deployment !== "single-host-same-location") {
    return { ok: false, reason: "deployment must be single-host-same-location" }
  }
  if (mode === "limited-correction" && deployment !== "single-host-same-location") {
    return { ok: false, reason: "limited recovery needs the explicit single-host-same-location deployment declaration" }
  }
  if (mode === "alert" && deployment !== undefined) {
    return { ok: false, reason: "alert recovery has no deployment declaration" }
  }
  const expectedVersion = record["expectedVersion"]
  if (
    expectedVersion !== undefined &&
    (typeof expectedVersion !== "number" ||
      !Number.isSafeInteger(expectedVersion) ||
      expectedVersion < 1)
  ) {
    return { ok: false, reason: "expectedVersion must be a positive integer" }
  }
  const challenge = record["challenge"]
  if (challenge !== undefined && (typeof challenge !== "string" || challenge.trim().length === 0)) {
    return { ok: false, reason: "challenge must be a non-empty string" }
  }
  const termsDigest = record["termsDigest"]
  if (termsDigest !== undefined && (typeof termsDigest !== "string" || termsDigest.trim().length === 0)) {
    return { ok: false, reason: "termsDigest must be a non-empty string" }
  }
  if (operation === "prepare" && expectedVersion === undefined) {
    return { ok: false, reason: "prepare needs expectedVersion" }
  }
  if (operation === "confirm") {
    if (expectedVersion === undefined || challenge === undefined || termsDigest === undefined) {
      return { ok: false, reason: "confirm needs expectedVersion, challenge and termsDigest" }
    }
  }
  return {
    ok: true,
    value: {
      operation,
      sessionID,
      taskID,
      mode,
      intent,
      ...(expectedVersion === undefined ? {} : { expectedVersion }),
      ...(deployment === undefined ? {} : { deployment }),
      ...(challenge === undefined ? {} : { challenge }),
      ...(termsDigest === undefined ? {} : { termsDigest }),
    },
  }
}

function payload(outcome: WatchRecoveryOutcome): WatchRecoveryPayload {
  return {
    ok: outcome.ok,
    challenge: outcome.challenge === null ? null : challengeView(outcome.challenge),
    task: outcome.task,
    capability: outcome.capability,
    controls: outcome.controls,
    review: outcome.review,
    missingEvidence: outcome.missingEvidence,
    failure:
      outcome.failure === null
        ? null
        : {
            code: outcome.failure.code,
            reason: outcome.failure.reason,
            detail: outcome.failure.detail ?? null,
          },
  }
}

function challengeView(record: {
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
  readonly deployment?: "single-host-same-location"
  readonly termsDigest: string
  readonly reviewSummary: string
  readonly expiresAt: number
}): RecoveryChallengeView {
  return {
    challenge: record.challenge,
    branch: "ordinary",
    taskID: record.taskID,
    expectedTaskVersion: record.expectedTaskVersion,
    expectedParentVersion: null,
    oldOwnerActivation: record.oldOwnerActivation,
    oldGeneration: record.oldGeneration,
    newOwnerActivation: record.newOwnerActivation,
    targetSessionID: record.targetSessionID,
    directory: record.directory,
    peerScope: record.peerScope,
    mode: record.mode,
    intent: record.intent,
    deployment: record.deployment ?? null,
    parentTaskID: null,
    childTaskID: null,
    sourceGrantID: null,
    sourceGrantVersion: null,
    children: [],
    sourceGrants: [],
    termsDigest: record.termsDigest,
    reviewSummary: record.reviewSummary,
    expiresAt: record.expiresAt,
  }
}

function failure(
  code: "E_WATCH_INVALID" | "E_WATCH_DISABLED" | "E_WATCH_NOT_FOUND" | "E_WATCH_UNAVAILABLE",
  reason: string,
): WatchRecoveryPayload {
  return {
    ok: false,
    challenge: null,
    task: null,
    capability: watchCapability(),
    controls: watchControls(null),
    review: null,
    missingEvidence: null,
    failure: { code, reason, detail: null },
  }
}

function readString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return trimmed.length === 0 ? undefined : trimmed
}
