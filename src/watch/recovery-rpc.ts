/**
 * The controlled responsibility-recovery channel.
 *
 * One sibling surface carries ordinary transfer, delegated child rebind and
 * parent cascade. The external request carries only user choices and the
 * explicit branch; the new owner, fresh one-hop facts, source set and host
 * fence are injected by this plugin instance. Only prepare returns a challenge.
 */

import type { SessionLookup } from "../host/session.ts"
import { sessionAtLocation } from "./access.ts"
import type { WatchApplication, WatchRecoveryOutcome } from "./service.ts"
import { watchCapability, watchControls } from "./view.ts"
import type {
  RecoveryBranch,
  RecoveryCascadeChildView,
  RecoveryChallengeView,
  WatchRecoveryPayload,
} from "./recovery-contract.ts"
import type { RecoveryIntent } from "./recovery.ts"
import type { WatchMode } from "../domain/watch.ts"
import type {
  DelegatedRecoveryChallengeRecord,
  ParentCascadeChallengeRecord,
  RecoveryChallengeRecord,
} from "./ledger.ts"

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
  if (!(await inScope()) || !(await inScope())) {
    return failure(
      "E_WATCH_NOT_FOUND",
      `This location does not serve session "${request.value.sessionID}".`,
    )
  }
  const watch = deps.watch
  if (watch.isClosing()) {
    return failure("E_WATCH_UNAVAILABLE", "The watch application is closing; no recovery action was taken.")
  }
  const value = request.value
  switch (value.operation) {
    case "view":
      return payload(await dispatchView(watch, value), value.branch)
    case "prepare":
      if (value.expectedVersion === undefined) {
        return failure("E_WATCH_INVALID", "prepare needs expectedVersion")
      }
      if (value.branch === "child-rebind" && value.expectedParentVersion === undefined) {
        return failure("E_WATCH_INVALID", "child-rebind prepare needs expectedParentVersion")
      }
      return payload(await dispatchPrepare(watch, value), value.branch)
    case "confirm":
      if (
        value.expectedVersion === undefined ||
        value.challenge === undefined ||
        value.termsDigest === undefined
      ) {
        return failure("E_WATCH_INVALID", "confirm needs expectedVersion, challenge and termsDigest")
      }
      if (value.branch === "child-rebind" && value.expectedParentVersion === undefined) {
        return failure("E_WATCH_INVALID", "child-rebind confirm needs expectedParentVersion")
      }
      return payload(await dispatchConfirm(watch, value), value.branch)
  }
}

interface RequestBase {
  readonly operation: "view" | "prepare" | "confirm"
  readonly sessionID: string
  readonly mode: WatchMode
  readonly intent: RecoveryIntent
  readonly deployment?: "single-host-same-location"
  readonly expectedVersion?: number
  readonly expectedParentVersion?: number
  readonly challenge?: string
  readonly termsDigest?: string
}

interface OrdinaryRequest extends RequestBase {
  readonly branch: "ordinary"
  readonly taskID: string
}

interface ChildRequest extends RequestBase {
  readonly branch: "child-rebind"
  readonly parentTaskID: string
  readonly childTaskID: string
}

interface CascadeRequest extends RequestBase {
  readonly branch: "parent-cascade"
  readonly parentTaskID: string
}

type Request = OrdinaryRequest | ChildRequest | CascadeRequest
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
  const branchValue = record["branch"]
  if (
    branchValue !== undefined &&
    branchValue !== "ordinary" &&
    branchValue !== "child-rebind" &&
    branchValue !== "parent-cascade"
  ) {
    return { ok: false, reason: "branch must be ordinary, child-rebind or parent-cascade" }
  }
  const branch: RecoveryBranch = branchValue === undefined ? "ordinary" : branchValue
  const common = ["operation", "sessionID", "mode", "intent", "deployment"]
  const allowed =
    branch === "ordinary"
      ? new Set([...common, "branch", "taskID", "expectedVersion", ...(operation === "confirm" ? ["challenge", "termsDigest"] : [])])
      : branch === "child-rebind"
        ? new Set([
            ...common,
            "branch",
            "parentTaskID",
            "childTaskID",
            "expectedVersion",
            "expectedParentVersion",
            ...(operation === "confirm" ? ["challenge", "termsDigest"] : []),
          ])
        : new Set([
            ...common,
            "branch",
            "parentTaskID",
            "expectedVersion",
            ...(operation === "confirm" ? ["challenge", "termsDigest"] : []),
          ])
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) {
      return { ok: false, reason: `watchRecovery.${key} is not valid for ${branch}.${operation}` }
    }
  }
  const sessionID = readString(record["sessionID"])
  if (sessionID === undefined) return { ok: false, reason: "sessionID must be a non-empty string" }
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
  const deploymentValue: "single-host-same-location" | undefined =
    deployment === "single-host-same-location" ? "single-host-same-location" : undefined
  const expectedVersion = readPositive(record["expectedVersion"])
  if (record["expectedVersion"] !== undefined && expectedVersion === undefined) {
    return { ok: false, reason: "expectedVersion must be a positive integer" }
  }
  const expectedParentVersion = readPositive(record["expectedParentVersion"])
  if (record["expectedParentVersion"] !== undefined && expectedParentVersion === undefined) {
    return { ok: false, reason: "expectedParentVersion must be a positive integer" }
  }
  const challenge = readString(record["challenge"])
  const termsDigest = readString(record["termsDigest"])
  if (operation !== "confirm" && (record["challenge"] !== undefined || record["termsDigest"] !== undefined)) {
    return { ok: false, reason: "challenge and termsDigest are only valid for confirm" }
  }
  if (operation === "prepare" && expectedVersion === undefined) {
    return { ok: false, reason: "prepare needs expectedVersion" }
  }
  if (operation === "confirm" && (expectedVersion === undefined || challenge === undefined || termsDigest === undefined)) {
    return { ok: false, reason: "confirm needs expectedVersion, challenge and termsDigest" }
  }
  const base = {
    operation,
    sessionID,
    mode,
    intent,
    ...(deploymentValue === undefined ? {} : { deployment: deploymentValue }),
    ...(expectedVersion === undefined ? {} : { expectedVersion }),
    ...(expectedParentVersion === undefined ? {} : { expectedParentVersion }),
    ...(challenge === undefined ? {} : { challenge }),
    ...(termsDigest === undefined ? {} : { termsDigest }),
  } as const
  if (branch === "ordinary") {
    const taskID = readString(record["taskID"])
    if (taskID === undefined) return { ok: false, reason: "ordinary needs taskID" }
    if (record["parentTaskID"] !== undefined || record["childTaskID"] !== undefined) {
      return { ok: false, reason: "ordinary does not accept parentTaskID or childTaskID" }
    }
    if (expectedParentVersion !== undefined) {
      return { ok: false, reason: "ordinary does not accept expectedParentVersion" }
    }
    return { ok: true, value: { ...base, branch: "ordinary", taskID } }
  }
  if (branch === "child-rebind") {
    const parentTaskID = readString(record["parentTaskID"])
    const childTaskID = readString(record["childTaskID"])
    if (parentTaskID === undefined || childTaskID === undefined) {
      return { ok: false, reason: "child-rebind needs parentTaskID and childTaskID" }
    }
    if (record["taskID"] !== undefined) return { ok: false, reason: "child-rebind does not accept taskID" }
    if (operation !== "view" && expectedParentVersion === undefined) {
      return { ok: false, reason: "child-rebind prepare/confirm needs expectedParentVersion" }
    }
    return { ok: true, value: { ...base, branch: "child-rebind", parentTaskID, childTaskID } }
  }
  const parentTaskID = readString(record["parentTaskID"])
  if (parentTaskID === undefined) return { ok: false, reason: "parent-cascade needs parentTaskID" }
  if (record["taskID"] !== undefined || record["childTaskID"] !== undefined) {
    return { ok: false, reason: "parent-cascade does not accept taskID or childTaskID" }
  }
  if (expectedParentVersion !== undefined) {
    return { ok: false, reason: "parent-cascade does not accept expectedParentVersion" }
  }
  return { ok: true, value: { ...base, branch: "parent-cascade", parentTaskID } }
}

function dispatchView(watch: WatchApplication, value: Request): Promise<WatchRecoveryOutcome> {
  if (value.branch === "ordinary") {
    return watch.viewRecovery({
      callerSessionID: value.sessionID,
      taskID: value.taskID,
      mode: value.mode,
      intent: value.intent,
      ...(value.deployment === undefined ? {} : { deployment: value.deployment }),
    })
  }
  if (value.branch === "child-rebind") {
    return watch.viewDelegatedRecovery({
      callerSessionID: value.sessionID,
      parentTaskID: value.parentTaskID,
      childTaskID: value.childTaskID,
      ...(value.expectedVersion === undefined ? {} : { expectedChildVersion: value.expectedVersion }),
      ...(value.expectedParentVersion === undefined
        ? {}
        : { expectedParentVersion: value.expectedParentVersion }),
      mode: value.mode,
      intent: value.intent,
      ...(value.deployment === undefined ? {} : { deployment: value.deployment }),
    })
  }
  return watch.viewParentCascade({
    callerSessionID: value.sessionID,
    parentTaskID: value.parentTaskID,
    ...(value.expectedVersion === undefined ? {} : { expectedParentVersion: value.expectedVersion }),
    mode: value.mode,
    intent: value.intent,
    ...(value.deployment === undefined ? {} : { deployment: value.deployment }),
  })
}

function dispatchPrepare(watch: WatchApplication, value: Request): Promise<WatchRecoveryOutcome> {
  if (value.expectedVersion === undefined) throw new Error("prepare version missing")
  if (value.branch === "ordinary") {
    return watch.prepareRecovery({
      callerSessionID: value.sessionID,
      taskID: value.taskID,
      expectedVersion: value.expectedVersion,
      mode: value.mode,
      intent: value.intent,
      ...(value.deployment === undefined ? {} : { deployment: value.deployment }),
    })
  }
  if (value.branch === "child-rebind") {
    if (value.expectedParentVersion === undefined) throw new Error("child parent version missing")
    return watch.prepareDelegatedRecovery({
      callerSessionID: value.sessionID,
      parentTaskID: value.parentTaskID,
      childTaskID: value.childTaskID,
      expectedVersion: value.expectedVersion,
      expectedParentVersion: value.expectedParentVersion,
      mode: value.mode,
      intent: value.intent,
      ...(value.deployment === undefined ? {} : { deployment: value.deployment }),
    })
  }
  return watch.prepareParentCascade({
    callerSessionID: value.sessionID,
    parentTaskID: value.parentTaskID,
    expectedVersion: value.expectedVersion,
    mode: value.mode,
    intent: value.intent,
    ...(value.deployment === undefined ? {} : { deployment: value.deployment }),
  })
}

function dispatchConfirm(watch: WatchApplication, value: Request): Promise<WatchRecoveryOutcome> {
  if (
    value.expectedVersion === undefined ||
    value.challenge === undefined ||
    value.termsDigest === undefined
  ) {
    throw new Error("confirm fields missing")
  }
  if (value.branch === "ordinary") {
    return watch.confirmRecovery({
      callerSessionID: value.sessionID,
      taskID: value.taskID,
      expectedVersion: value.expectedVersion,
      challenge: value.challenge,
      termsDigest: value.termsDigest,
      mode: value.mode,
      intent: value.intent,
      ...(value.deployment === undefined ? {} : { deployment: value.deployment }),
    })
  }
  if (value.branch === "child-rebind") {
    if (value.expectedParentVersion === undefined) throw new Error("child parent version missing")
    return watch.confirmDelegatedRecovery({
      callerSessionID: value.sessionID,
      parentTaskID: value.parentTaskID,
      childTaskID: value.childTaskID,
      expectedVersion: value.expectedVersion,
      expectedParentVersion: value.expectedParentVersion,
      challenge: value.challenge,
      termsDigest: value.termsDigest,
      mode: value.mode,
      intent: value.intent,
      ...(value.deployment === undefined ? {} : { deployment: value.deployment }),
    })
  }
  return watch.confirmParentCascade({
    callerSessionID: value.sessionID,
    parentTaskID: value.parentTaskID,
    expectedVersion: value.expectedVersion,
    challenge: value.challenge,
    termsDigest: value.termsDigest,
    mode: value.mode,
    intent: value.intent,
    ...(value.deployment === undefined ? {} : { deployment: value.deployment }),
  })
}

function payload(outcome: WatchRecoveryOutcome, branch: RecoveryBranch): WatchRecoveryPayload {
  return {
    ok: outcome.ok,
    challenge: outcome.challenge === null ? null : challengeView(outcome.challenge, branch),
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

function challengeView(
  record: WatchRecoveryOutcome["challenge"] & {},
  branch: RecoveryBranch,
): RecoveryChallengeView {
  if (branch === "child-rebind") {
    const value = record as DelegatedRecoveryChallengeRecord
    return {
      challenge: value.challenge,
      branch,
      taskID: value.taskID,
      expectedTaskVersion: value.expectedTaskVersion,
      expectedParentVersion: value.expectedParentVersion,
      oldOwnerActivation: value.oldOwnerActivation,
      oldGeneration: value.oldGeneration,
      newOwnerActivation: value.newOwnerActivation,
      targetSessionID: value.targetSessionID,
      directory: value.directory,
      peerScope: value.peerScope,
      mode: value.mode,
      intent: value.intent,
      deployment: value.deployment ?? null,
      parentTaskID: value.parentTaskID,
      childTaskID: value.taskID,
      sourceGrantID: value.sourceGrantID,
      sourceGrantVersion: value.sourceGrantVersion,
      children: [],
      sourceGrants: [
        {
          grantID: value.sourceGrantID,
          version: value.sourceGrantVersion,
          targetSessionID: value.targetSessionID,
          mode: value.sourceGrantMode,
        },
      ],
      termsDigest: value.termsDigest,
      reviewSummary: value.reviewSummary,
      expiresAt: value.expiresAt,
    }
  }
  if (branch === "parent-cascade") {
    const value = record as ParentCascadeChallengeRecord
    return {
      challenge: value.challenge,
      branch,
      taskID: value.parentTaskID,
      expectedTaskVersion: value.expectedParentVersion,
      expectedParentVersion: null,
      oldOwnerActivation: value.oldOwnerActivation,
      oldGeneration: value.oldGeneration,
      newOwnerActivation: value.newOwnerActivation,
      targetSessionID: value.targetSessionID,
      directory: value.directory,
      peerScope: value.peerScope,
      mode: value.mode,
      intent: value.intent,
      deployment: value.deployment ?? null,
      parentTaskID: value.parentTaskID,
      childTaskID: null,
      sourceGrantID: null,
      sourceGrantVersion: null,
      children: value.children.map((child) => cascadeChildView(child)),
      sourceGrants: value.sourceGrants,
      termsDigest: value.termsDigest,
      reviewSummary: value.reviewSummary,
      expiresAt: value.expiresAt,
    }
  }
  const value = record as RecoveryChallengeRecord
  return {
    challenge: value.challenge,
    branch: "ordinary",
    taskID: value.taskID,
    expectedTaskVersion: value.expectedTaskVersion,
    expectedParentVersion: null,
    oldOwnerActivation: value.oldOwnerActivation,
    oldGeneration: value.oldGeneration,
    newOwnerActivation: value.newOwnerActivation,
    targetSessionID: value.targetSessionID,
    directory: value.directory,
    peerScope: value.peerScope,
    mode: value.mode,
    intent: value.intent,
    deployment: value.deployment ?? null,
    parentTaskID: null,
    childTaskID: null,
    sourceGrantID: null,
    sourceGrantVersion: null,
    children: [],
    sourceGrants: [],
    termsDigest: value.termsDigest,
    reviewSummary: value.reviewSummary,
    expiresAt: value.expiresAt,
  }
}

function cascadeChildView(child: {
  readonly taskID: string
  readonly targetSessionID: string
  readonly ownerActivation: string
  readonly generation: number
  readonly version: number
  readonly watchState: "active" | "paused" | "ended"
  readonly taskState: "not-started" | "in-progress" | "waiting" | "blocked" | "completed"
  readonly stopClosedAt: number | null
  readonly sourceGrantID: string
  readonly sourceGrantVersion: number
  readonly sourceGrantState: "granted" | "revoked"
  readonly derivedGrantID: string | null
  readonly derivedGrantVersion: number | null
  readonly derivedGrantState: "granted" | "revoked" | null
}): RecoveryCascadeChildView {
  return {
    taskID: child.taskID,
    targetSessionID: child.targetSessionID,
    ownerActivation: child.ownerActivation,
    generation: child.generation,
    version: child.version,
    watchState: child.watchState,
    taskState: child.taskState,
    stopClosedAt: child.stopClosedAt,
    sourceGrantID: child.sourceGrantID,
    sourceGrantVersion: child.sourceGrantVersion,
    sourceGrantState: child.sourceGrantState,
    derivedGrantID: child.derivedGrantID,
    derivedGrantVersion: child.derivedGrantVersion,
    derivedGrantState: child.derivedGrantState,
    goal: null,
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

function readPositive(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 ? value : undefined
}
