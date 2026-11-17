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

    const startedEpoch = deps.epoch()
    const sessionID = panel.sessionID
    const expectedVersion = panel.expectedVersion
    const expectedParentVersion = panel.expectedParentVersion
    const mode = panel.mode
    const intent = panel.intent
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

    // Compare challenge parameters against reviewed facts
    const activeReview = panel.review
    if (activeReview) {
      const matchBranch = challenge.branch === activeReview.branch
      const matchMode = challenge.mode === activeReview.mode
      const matchIntent = challenge.intent === activeReview.intent
      const matchDeployment = challenge.deployment === activeReview.deployment
      const matchOldOwner =
        challenge.oldOwnerActivation === activeReview.oldOwnerActivation &&
        challenge.oldGeneration === activeReview.oldGeneration
      const matchNewOwner = challenge.newOwnerActivation === activeReview.newOwnerActivation
      const expectedTask =
        branch === "child-rebind"
          ? (activeReview.childTaskID ?? panel.childTaskID)
          : branch === "parent-cascade"
            ? (activeReview.parentTaskID ?? panel.parentTaskID)
            : panel.taskID
      const matchTaskID = expectedTask !== undefined ? challenge.taskID === expectedTask : true
      const matchExpectedVersion = challenge.expectedTaskVersion === activeReview.expectedTaskVersion
      const matchExpectedParentVersion =
        challenge.expectedParentVersion === activeReview.expectedParentVersion
      const matchChildren = challenge.children.length === activeReview.children.length
      const matchSources = challenge.sourceGrants.length === activeReview.sourceGrants.length

      if (
        !matchBranch ||
        !matchMode ||
        !matchIntent ||
        !matchDeployment ||
        !matchOldOwner ||
        !matchNewOwner ||
        !matchTaskID ||
        !matchExpectedVersion ||
        !matchExpectedParentVersion ||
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
    } else {
      if (
        challenge.branch !== branch ||
        challenge.expectedTaskVersion !== expectedVersion ||
        (expectedParentVersion !== undefined && challenge.expectedParentVersion !== expectedParentVersion) ||
        challenge.mode !== mode ||
        challenge.intent !== intent ||
        (mode === "limited-correction" && challenge.deployment !== "single-host-same-location")
      ) {
        port.toast(
          "Could not prepare responsibility recovery: the challenge parameters do not match the reviewed task.",
          "error",
        )
        pending = undefined
        preparedEpoch = undefined
        feed.refresh()
        return undefined
      }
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
    const panel = deps.panel()
    if (
      challenge === undefined ||
      preparedEpoch === undefined ||
      deps.epoch() !== preparedEpoch ||
      deps.isDisposed() ||
      !panel.open ||
      panel.sessionID === undefined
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

    if (
      challenge.expectedTaskVersion !== panel.expectedVersion ||
      (challenge.expectedParentVersion !== null &&
        challenge.expectedParentVersion !== panel.expectedParentVersion)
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
    const sessionID = panel.sessionID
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
