/**
 * The controlled responsibility recovery flow behind the recovery dialog.
 *
 * The challenge nonce is kept strictly in this controller's closure, never in
 * Solid signals, props, view state, logs, tools or events. `prepare` happens
 * only after the user has reviewed the terms and target; `confirm` consumes the
 * stored challenge without auto-retry. Every response is checked against the
 * panel epoch and session before it can toast, refresh or store a challenge.
 *
 * Mismatches fail closed with generic nonce-safe errors.
 */

import type { TuiPort, WatchRecoveryCallRequest, WatchRecoverySource } from "../host/tui.ts"
import type { WatchMode } from "../domain/watch.ts"
import {
  readWatchRecoveryPayload,
  type RecoveryBranch,
  type RecoveryCascadeChildView,
  type RecoveryChallengeView,
  type RecoveryReviewView,
  type RecoverySourceGrantView,
} from "../watch/recovery-contract.ts"
import { WATCH_RECOVERY_TERMS, type RecoveryIntent } from "../watch/recovery.ts"
import {
  WATCH_DELEGATED_RECOVERY_TERMS,
  WATCH_PARENT_CASCADE_TERMS,
} from "../watch/delegation-recovery.ts"
import type { WatchRecoveryFeed } from "./watch-recovery-feed.ts"

export type { WatchRecoveryCallRequest, WatchRecoverySource }

const KNOWN_FAILURE_CODES = new Set([
  "E_WATCH_STALE",
  "E_WATCH_DENIED",
  "E_WATCH_UNAVAILABLE",
  "E_WATCH_INVALID",
  "E_WATCH_LIMIT",
  "E_WATCH_CONFLICT",
  "E_WATCH_NOT_FOUND",
  "E_WATCH_DISABLED",
  "E_WATCH_UNSUPPORTED",
])

export function safeFailureCode(code: unknown): string | undefined {
  if (typeof code === "string" && KNOWN_FAILURE_CODES.has(code)) {
    return code
  }
  return undefined
}

export interface RecoveryFlowDeps {
  readonly port: TuiPort
  readonly recoverySource?: WatchRecoverySource
  readonly feed: WatchRecoveryFeed
  readonly isDisposed: () => boolean
  readonly panel: () => {
    readonly sessionID: string | undefined
    readonly branch: RecoveryBranch
    readonly taskID?: string | undefined
    readonly parentTaskID?: string | undefined
    readonly childTaskID?: string | undefined
    readonly expectedVersion: number | undefined
    readonly expectedParentVersion?: number | undefined
    readonly mode: WatchMode
    readonly intent: RecoveryIntent
    readonly open: boolean
    readonly review?: RecoveryReviewView | null
  }
  readonly epoch: () => number
  readonly now?: () => number
}

export interface PreparedRecoveryChallengeSafeView {
  readonly branch: RecoveryBranch
  readonly taskID: string
  readonly targetSessionID: string
  readonly mode: WatchMode
  readonly intent: RecoveryIntent
  readonly deployment: "single-host-same-location" | null
  readonly expectedTaskVersion: number
  readonly expectedParentVersion: number | null
  readonly oldOwnerActivation: string
  readonly oldGeneration: number
  readonly newOwnerActivation: string
  readonly termsDigest: string
  readonly reviewSummary: string
  readonly expiresAt: number
  readonly resultingWatchState: "active" | "paused" | null
  readonly children: readonly RecoveryCascadeChildView[]
  readonly sourceGrants: readonly RecoverySourceGrantView[]
  readonly childrenCount: number
  readonly sourceGrantsCount: number
}

export interface RecoveryFlow {
  prepare(): Promise<PreparedRecoveryChallengeSafeView | undefined>
  confirm(): Promise<void>
  cancel(): void
  clear(): void
}

function canonicalChildKey(c: RecoveryCascadeChildView): string {
  return JSON.stringify([
    c.taskID,
    c.targetSessionID,
    c.ownerActivation,
    c.generation,
    c.version,
    c.watchState,
    c.taskState,
    c.stopClosedAt,
    c.sourceGrantID,
    c.sourceGrantVersion,
    c.sourceGrantState,
    c.derivedGrantID,
    c.derivedGrantVersion,
    c.derivedGrantState,
    c.goal,
  ])
}

function canonicalSourceGrantKey(g: RecoverySourceGrantView): string {
  return JSON.stringify([g.grantID, g.version, g.targetSessionID, g.mode])
}

export function matchCascadeChildren(
  a: readonly RecoveryCascadeChildView[],
  b: readonly RecoveryCascadeChildView[],
): boolean {
  if (a.length !== b.length) return false
  const sortedA = [...a].map(canonicalChildKey).sort()
  const sortedB = [...b].map(canonicalChildKey).sort()
  for (let i = 0; i < sortedA.length; i++) {
    if (sortedA[i] !== sortedB[i]) return false
  }
  return true
}

export function matchSourceGrants(
  a: readonly RecoverySourceGrantView[],
  b: readonly RecoverySourceGrantView[],
): boolean {
  if (a.length !== b.length) return false
  const sortedA = [...a].map(canonicalSourceGrantKey).sort()
  const sortedB = [...b].map(canonicalSourceGrantKey).sort()
  for (let i = 0; i < sortedA.length; i++) {
    if (sortedA[i] !== sortedB[i]) return false
  }
  return true
}

export function createRecoveryFlow(deps: RecoveryFlowDeps): RecoveryFlow {
  const { port, feed } = deps
  let flowToken = 0
  let pending: RecoveryChallengeView | undefined
  let preparedEpoch: number | undefined
  let inFlight = false

  const cancel = (): void => {
    pending = undefined
    preparedEpoch = undefined
    flowToken += 1
  }

  const clear = (): void => {
    pending = undefined
    preparedEpoch = undefined
    flowToken += 1
  }

  const getSource = (): WatchRecoverySource | undefined => {
    return deps.recoverySource ?? port.watchRecovery
  }

  const stillCurrent = (startedEpoch: number, sessionID: string): boolean => {
    const panel = deps.panel()
    const current = port.currentSession()
    return (
      !deps.isDisposed() &&
      deps.epoch() === startedEpoch &&
      panel.open &&
      panel.sessionID === sessionID &&
      current.sessionID === sessionID
    )
  }

  const canonicalTermsFor = (branch: RecoveryBranch): string => {
    switch (branch) {
      case "child-rebind":
        return WATCH_DELEGATED_RECOVERY_TERMS
      case "parent-cascade":
        return WATCH_PARENT_CASCADE_TERMS
      case "ordinary":
      default:
        return WATCH_RECOVERY_TERMS
    }
  }

  const prepare = async (): Promise<PreparedRecoveryChallengeSafeView | undefined> => {
    if (inFlight) return undefined
    const panel = deps.panel()
    if (
      deps.isDisposed() ||
      !panel.open ||
      panel.sessionID === undefined ||
      panel.expectedVersion === undefined
    ) {
      return undefined
    }

    const source = getSource()
    if (source === undefined) {
      port.toast("Responsibility recovery is unavailable in this build.", "warning")
      return undefined
    }

    const branch = panel.branch
    const sessionID = panel.sessionID
    const expectedVersion = panel.expectedVersion
    const expectedParentVersion = panel.expectedParentVersion
    const mode = panel.mode
    const intent = panel.intent

    if (branch === "ordinary" && !panel.taskID) {
      port.toast("Ordinary recovery requires a task ID.", "warning")
      return undefined
    }
    if (
      branch === "child-rebind" &&
      (!panel.parentTaskID || !panel.childTaskID || panel.expectedParentVersion === undefined)
    ) {
      port.toast("Child rebind requires parentTaskID, childTaskID, and expectedParentVersion.", "warning")
      return undefined
    }
    if (branch === "parent-cascade" && !panel.parentTaskID) {
      port.toast("Parent cascade requires a parentTaskID.", "warning")
      return undefined
    }

    // Feed and review precondition checks before calling RPC
    const initialFeedState = deps.feed.state()
    if (
      initialFeedState.kind !== "payload" ||
      !initialFeedState.payload.ok ||
      initialFeedState.payload.failure !== null ||
      initialFeedState.payload.missingEvidence !== null
    ) {
      port.toast(
        "Could not prepare responsibility recovery: the recovery view is not currently available or missing evidence.",
        "warning",
      )
      return undefined
    }

    const activeReview = panel.review ?? initialFeedState.payload.review
    if (activeReview === null || activeReview === undefined) {
      port.toast(
        "Could not prepare responsibility recovery: no active recovery review exists for this task.",
        "warning",
      )
      return undefined
    }

    // Verify selection matches active review
    if (
      activeReview.branch !== branch ||
      activeReview.mode !== mode ||
      activeReview.intent !== intent ||
      activeReview.deployment !== (mode === "limited-correction" ? "single-host-same-location" : null)
    ) {
      port.toast(
        "Could not prepare responsibility recovery: selection does not match reviewed task parameters.",
        "warning",
      )
      return undefined
    }

    const startedEpoch = deps.epoch()
    const callToken = ++flowToken

    inFlight = true
    let answer: unknown
    try {
      answer = await source.call({
        operation: "prepare",
        sessionID,
        branch,
        mode,
        intent,
        expectedVersion,
        ...(branch === "ordinary" ? { taskID: panel.taskID } : {}),
        ...(branch === "child-rebind"
          ? {
              parentTaskID: panel.parentTaskID,
              childTaskID: panel.childTaskID,
              expectedParentVersion: panel.expectedParentVersion,
            }
          : {}),
        ...(branch === "parent-cascade" ? { parentTaskID: panel.parentTaskID } : {}),
        ...(mode === "limited-correction" ? { deployment: "single-host-same-location" } : {}),
      })
    } catch {
      inFlight = false
      if (flowToken !== callToken || !stillCurrent(startedEpoch, sessionID)) return undefined
      port.toast(
        "Could not prepare responsibility recovery: the request failed; re-read the task before trying again.",
        "error",
      )
      feed.refresh()
      return undefined
    } finally {
      inFlight = false
    }

    if (flowToken !== callToken || !stillCurrent(startedEpoch, sessionID)) return undefined
    if (
      deps.panel().expectedVersion !== expectedVersion ||
      deps.panel().expectedParentVersion !== expectedParentVersion
    ) {
      pending = undefined
      preparedEpoch = undefined
      feed.refresh()
      return undefined
    }

    const payload = readWatchRecoveryPayload(answer)
    if (payload === undefined) {
      port.toast(
        "Could not prepare responsibility recovery: the answer was not understood.",
        "error",
      )
      pending = undefined
      preparedEpoch = undefined
      feed.refresh()
      return undefined
    }

    if (!payload.ok || payload.failure !== null || payload.challenge === null) {
      const code = safeFailureCode(payload.failure?.code)
      port.toast(
        code
          ? `Could not prepare responsibility recovery: ${code}.`
          : "Could not prepare responsibility recovery: the transfer was refused.",
        "error",
      )
      pending = undefined
      preparedEpoch = undefined
      feed.refresh()
      return undefined
    }

    const challenge = payload.challenge

    // Compare challenge parameters against reviewed facts with post-await freshness
    const currentPanel = deps.panel()
    const currentFeedState = deps.feed.state()
    if (
      currentFeedState.kind !== "payload" ||
      !currentFeedState.payload.ok ||
      currentFeedState.payload.failure !== null ||
      currentFeedState.payload.missingEvidence !== null
    ) {
      port.toast(
        "Could not prepare responsibility recovery: the recovery view changed or is no longer available.",
        "error",
      )
      pending = undefined
      preparedEpoch = undefined
      feed.refresh()
      return undefined
    }

    const currentReview =
      currentPanel.review ?? currentFeedState.payload.review
    if (!currentReview) {
      port.toast(
        "Could not prepare responsibility recovery: the reviewed task is no longer available.",
        "error",
      )
      pending = undefined
      preparedEpoch = undefined
      feed.refresh()
      return undefined
    }

    // Verify pre-await activeReview matches post-await currentReview; if review changed, drop challenge
    const matchReviewedIdentity =
      currentReview.branch === activeReview.branch &&
      currentReview.mode === activeReview.mode &&
      currentReview.intent === activeReview.intent &&
      currentReview.deployment === activeReview.deployment &&
      currentReview.oldOwnerActivation === activeReview.oldOwnerActivation &&
      currentReview.oldGeneration === activeReview.oldGeneration &&
      currentReview.newOwnerActivation === activeReview.newOwnerActivation &&
      currentReview.targetSessionID === activeReview.targetSessionID &&
      currentReview.expectedTaskVersion === activeReview.expectedTaskVersion &&
      currentReview.expectedParentVersion === activeReview.expectedParentVersion &&
      currentReview.parentTaskID === activeReview.parentTaskID &&
      currentReview.childTaskID === activeReview.childTaskID &&
      matchCascadeChildren(currentReview.children, activeReview.children) &&
      matchSourceGrants(currentReview.sourceGrants, activeReview.sourceGrants)

    if (!matchReviewedIdentity) {
      port.toast(
        "Could not prepare responsibility recovery: the reviewed task facts or grants changed during prepare; review again before confirming.",
        "error",
      )
      pending = undefined
      preparedEpoch = undefined
      feed.refresh()
      return undefined
    }

    const matchBranch = challenge.branch === currentReview.branch
    const matchMode = challenge.mode === currentReview.mode
    const matchIntent = challenge.intent === currentReview.intent
    const matchDeployment = challenge.deployment === currentReview.deployment
    const matchOldOwner =
      challenge.oldOwnerActivation === currentReview.oldOwnerActivation &&
      challenge.oldGeneration === currentReview.oldGeneration
    const matchNewOwner = challenge.newOwnerActivation === currentReview.newOwnerActivation
    const matchTargetSession = challenge.targetSessionID === currentReview.targetSessionID
    const expectedTask =
      branch === "child-rebind"
        ? (currentReview.childTaskID ?? currentPanel.childTaskID)
        : branch === "parent-cascade"
          ? (currentReview.parentTaskID ?? currentPanel.parentTaskID)
          : currentPanel.taskID
    const matchTaskID = expectedTask !== undefined ? challenge.taskID === expectedTask : true
    const matchExpectedVersion = challenge.expectedTaskVersion === currentReview.expectedTaskVersion
    const matchExpectedParentVersion =
      challenge.expectedParentVersion === currentReview.expectedParentVersion
    const matchParentTask = challenge.parentTaskID === currentReview.parentTaskID
    const matchChildTask = challenge.childTaskID === currentReview.childTaskID
    const matchChildren = matchCascadeChildren(challenge.children, currentReview.children)
    const matchSources = matchSourceGrants(challenge.sourceGrants, currentReview.sourceGrants)

    if (branch === "child-rebind") {
      const targetChildSession = challenge.targetSessionID
      const matchingGrant = currentReview.sourceGrants.find(
        (g) =>
          g.grantID === challenge.sourceGrantID &&
          g.version === challenge.sourceGrantVersion &&
          g.targetSessionID === targetChildSession,
      )
      if (!matchingGrant) {
        port.toast(
          "Could not prepare responsibility recovery: the child challenge source grant does not match reviewed grants.",
          "error",
        )
        pending = undefined
        preparedEpoch = undefined
        feed.refresh()
        return undefined
      }
    }

    if (
      !matchBranch ||
      !matchMode ||
      !matchIntent ||
      !matchDeployment ||
      !matchOldOwner ||
      !matchNewOwner ||
      !matchTargetSession ||
      !matchTaskID ||
      !matchExpectedVersion ||
      !matchExpectedParentVersion ||
      !matchParentTask ||
      !matchChildTask ||
      !matchChildren ||
      !matchSources
    ) {
      port.toast(
        "Could not prepare responsibility recovery: the challenge does not match the reviewed task facts or collection.",
        "error",
      )
      pending = undefined
      preparedEpoch = undefined
      feed.refresh()
      return undefined
    }

    const canonicalTerms = canonicalTermsFor(branch)
    if (challenge.reviewSummary !== canonicalTerms) {
      port.toast(
        "Could not prepare responsibility recovery: the challenge review summary does not match canonical terms.",
        "error",
      )
      pending = undefined
      preparedEpoch = undefined
      feed.refresh()
      return undefined
    }

    pending = challenge
    preparedEpoch = startedEpoch
    return {
      branch: challenge.branch,
      taskID: challenge.taskID,
      targetSessionID: challenge.targetSessionID,
      mode: challenge.mode,
      intent: challenge.intent,
      deployment: challenge.deployment,
      expectedTaskVersion: challenge.expectedTaskVersion,
      expectedParentVersion: challenge.expectedParentVersion,
      oldOwnerActivation: challenge.oldOwnerActivation,
      oldGeneration: challenge.oldGeneration,
      newOwnerActivation: challenge.newOwnerActivation,
      termsDigest: challenge.termsDigest,
      reviewSummary: challenge.reviewSummary,
      expiresAt: challenge.expiresAt,
      resultingWatchState: activeReview?.resultingWatchState ?? (payload.task?.watchState === "active" ? "active" : "paused"),
      children: challenge.children,
      sourceGrants: challenge.sourceGrants,
      childrenCount: challenge.children.length,
      sourceGrantsCount: challenge.sourceGrants.length,
    }
  }

  const confirm = async (): Promise<void> => {
    if (inFlight) return
    const challenge = pending
    const currentPanel = deps.panel()
    if (
      challenge === undefined ||
      preparedEpoch === undefined ||
      deps.epoch() !== preparedEpoch ||
      deps.isDisposed() ||
      !currentPanel.open ||
      currentPanel.sessionID === undefined
    ) {
      pending = undefined
      preparedEpoch = undefined
      return
    }

    // Expiry check against real clock
    const now = deps.now ? deps.now() : Date.now()
    if (now >= challenge.expiresAt) {
      pending = undefined
      preparedEpoch = undefined
      port.toast(
        "Could not confirm responsibility recovery: the challenge has expired; review and prepare again.",
        "error",
      )
      feed.refresh()
      return
    }

    // Feed status check: must be active payload without failure or missing facts
    const feedState = deps.feed.state()
    if (
      feedState.kind !== "payload" ||
      !feedState.payload.ok ||
      feedState.payload.failure !== null ||
      feedState.payload.missingEvidence !== null
    ) {
      pending = undefined
      preparedEpoch = undefined
      port.toast(
        "Could not confirm responsibility recovery: the recovery view is not available or missing required facts.",
        "error",
      )
      feed.refresh()
      return
    }

    // Verify challenge against current active review before confirming
    const currentReview = currentPanel.review ?? feedState.payload.review
    if (!currentReview) {
      pending = undefined
      preparedEpoch = undefined
      port.toast(
        "Could not confirm responsibility recovery: no active recovery review exists.",
        "error",
      )
      feed.refresh()
      return
    }

    const matchBranch = challenge.branch === currentReview.branch
    const matchMode = challenge.mode === currentReview.mode
    const matchIntent = challenge.intent === currentReview.intent
    const matchDeployment = challenge.deployment === currentReview.deployment
    const matchOldOwner =
      challenge.oldOwnerActivation === currentReview.oldOwnerActivation &&
      challenge.oldGeneration === currentReview.oldGeneration
    const matchNewOwner = challenge.newOwnerActivation === currentReview.newOwnerActivation
    const matchTargetSession = challenge.targetSessionID === currentReview.targetSessionID
    const expectedTask =
      challenge.branch === "child-rebind"
        ? (currentReview.childTaskID ?? currentPanel.childTaskID)
        : challenge.branch === "parent-cascade"
          ? (currentReview.parentTaskID ?? currentPanel.parentTaskID)
          : currentPanel.taskID
    const matchTaskID = expectedTask !== undefined ? challenge.taskID === expectedTask : true
    const matchExpectedVersion = challenge.expectedTaskVersion === currentReview.expectedTaskVersion
    const matchExpectedParentVersion =
      challenge.expectedParentVersion === currentReview.expectedParentVersion
    const matchParentTask = challenge.parentTaskID === currentReview.parentTaskID
    const matchChildTask = challenge.childTaskID === currentReview.childTaskID
    const matchChildren = matchCascadeChildren(challenge.children, currentReview.children)
    const matchSources = matchSourceGrants(challenge.sourceGrants, currentReview.sourceGrants)

    if (challenge.branch === "child-rebind") {
      const targetChildSession = challenge.targetSessionID
      const matchingGrant = currentReview.sourceGrants.find(
        (g) =>
          g.grantID === challenge.sourceGrantID &&
          g.version === challenge.sourceGrantVersion &&
          g.targetSessionID === targetChildSession,
      )
      if (!matchingGrant) {
        pending = undefined
        preparedEpoch = undefined
        port.toast(
          "Could not confirm responsibility recovery: the child challenge source grant does not match reviewed grants.",
          "error",
        )
        feed.refresh()
        return
      }
    }

    if (
      !matchBranch ||
      !matchMode ||
      !matchIntent ||
      !matchDeployment ||
      !matchOldOwner ||
      !matchNewOwner ||
      !matchTargetSession ||
      !matchTaskID ||
      !matchExpectedVersion ||
      !matchExpectedParentVersion ||
      !matchParentTask ||
      !matchChildTask ||
      !matchChildren ||
      !matchSources
    ) {
      pending = undefined
      preparedEpoch = undefined
      port.toast(
        "Could not confirm responsibility recovery: the task facts, grants or collection changed; review and prepare again.",
        "error",
      )
      feed.refresh()
      return
    }

    if (
      challenge.expectedTaskVersion !== currentPanel.expectedVersion ||
      (challenge.expectedParentVersion !== null &&
        challenge.expectedParentVersion !== currentPanel.expectedParentVersion)
    ) {
      pending = undefined
      preparedEpoch = undefined
      port.toast(
        "Could not confirm responsibility recovery: the task version changed.",
        "error",
      )
      feed.refresh()
      return
    }

    const source = getSource()
    if (source === undefined) return

    const startedEpoch = deps.epoch()
    const sessionID = currentPanel.sessionID
    const branch = challenge.branch

    // One-time pre-consumption of local nonce BEFORE the await!
    const challengeToConfirm = challenge
    pending = undefined
    preparedEpoch = undefined
    flowToken += 1

    inFlight = true
    let answer: unknown
    try {
      answer = await source.call({
        operation: "confirm",
        sessionID,
        branch,
        expectedVersion: challengeToConfirm.expectedTaskVersion,
        mode: challengeToConfirm.mode,
        intent: challengeToConfirm.intent,
        challenge: challengeToConfirm.challenge,
        termsDigest: challengeToConfirm.termsDigest,
        ...(branch === "ordinary" ? { taskID: challengeToConfirm.taskID } : {}),
        ...(branch === "parent-cascade"
          ? { parentTaskID: challengeToConfirm.parentTaskID ?? challengeToConfirm.taskID }
          : {}),
        ...(branch === "child-rebind"
          ? {
              parentTaskID: challengeToConfirm.parentTaskID!,
              childTaskID: challengeToConfirm.childTaskID ?? challengeToConfirm.taskID,
              expectedParentVersion: challengeToConfirm.expectedParentVersion!,
            }
          : {}),
        ...(challengeToConfirm.mode === "limited-correction" && challengeToConfirm.deployment !== null
          ? { deployment: challengeToConfirm.deployment }
          : {}),
      })
    } catch {
      inFlight = false
      if (!stillCurrent(startedEpoch, sessionID)) return
      port.toast(
        "Could not confirm responsibility recovery: the confirmation request failed; no retry was attempted.",
        "error",
      )
      feed.refresh()
      return
    } finally {
      inFlight = false
    }

    if (!stillCurrent(startedEpoch, sessionID)) return

    const payload = readWatchRecoveryPayload(answer)
    if (payload === undefined) {
      port.toast(
        "Could not confirm responsibility recovery: the answer was not understood.",
        "error",
      )
      feed.refresh()
      return
    }

    if (!payload.ok || payload.failure !== null) {
      const code = safeFailureCode(payload.failure?.code)
      port.toast(
        code
          ? `Could not confirm responsibility recovery: ${code}.`
          : "Could not confirm responsibility recovery: the transfer was refused.",
        "error",
      )
      feed.refresh()
      return
    }

    feed.refresh()
    const resultingState = payload.task?.watchState ?? "paused"
    if (resultingState === "active") {
      port.toast(
        "Responsibility recovery completed; watch remains active for supervision. Check task status.",
        "success",
      )
    } else {
      port.toast(
        "Responsibility recovery completed; watch remains paused. Check task status.",
        "success",
      )
    }
  }

  return {
    prepare,
    confirm,
    cancel,
    clear,
  }
}
